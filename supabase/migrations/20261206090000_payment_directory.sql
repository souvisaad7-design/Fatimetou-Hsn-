-- =====================================================================
-- «الأعضاء والدفع»: قائمة واحدة لكل الأعضاء والمنتسبين (البوابة + موقع الجمعية)
-- مع تأكيد الدفع لكل شهر، وإعادة إرسال رسالة الدفع لمن لم يدفع.
--  - منتسبو البوابة: «دفع» تلقائياً إذا كان له دفع مؤكد في البوابة لذلك الشهر.
--  - أعضاء موقع الجمعية: اللجنة تضع «دفع» يدوياً (جدول sms_payment_marks).
--  - إعادة الإرسال: تُجهَّز دفعة رسائل جديدة لمن تختارهم اللجنة، ثم تُرسل عبر الدالة الموجودة (resume_broadcast).
-- لا يغيّر أي جدول موجود ولا يحذف شيئاً.
-- =====================================================================

create table if not exists public.sms_payment_marks (
  phone text not null check (phone ~ '^[234][0-9]{7}$'),
  month text not null check (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  marked_by uuid,
  marked_at timestamptz not null default now(),
  primary key (phone, month)
);
alter table public.sms_payment_marks enable row level security;
revoke all on public.sms_payment_marks from anon, authenticated;
grant select on public.sms_payment_marks to authenticated;
drop policy if exists sms_payment_marks_read on public.sms_payment_marks;
create policy sms_payment_marks_read on public.sms_payment_marks for select to authenticated using (public.is_admin());

-- قراءة أعضاء موقع الجمعية مباشرة (نفس دالة الربط التي يستعملها إرسال SMS للجميع)
create extension if not exists http with schema extensions;

alter table public.sms_broadcasts add column if not exists purpose text check (purpose is null or purpose in ('all', 'payment'));

create or replace function public.assoc_member_list() returns table (name text, phone text)
language plpgsql security definer set search_path = public, extensions as $$
declare
  cfg json := public.assoc_link_config();
  hdrs extensions.http_header[];
  r extensions.http_response;
begin
  if cfg->>'url' is null or cfg->>'key' is null or cfg->>'secret' is null then return; end if;
  hdrs := array[('apikey', cfg->>'key')::extensions.http_header];
  if (cfg->>'key') like 'eyJ%' then hdrs := hdrs || ('Authorization', 'Bearer ' || (cfg->>'key'))::extensions.http_header; end if;
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT', '20');
  r := extensions.http(('POST', (cfg->>'url') || '/rest/v1/rpc/portal_member_phones', hdrs, 'application/json',
                        json_build_object('p_secret', cfg->>'secret')::text)::extensions.http_request);
  if r.status <> 200 then return; end if;
  return query
    select left(nullif(trim(x->>'name'), ''), 160), right(regexp_replace(coalesce(x->>'phone', ''), '\D', '', 'g'), 8)
      from json_array_elements(r.content::json) x;
exception when others then
  return;   -- إن تعذّر الاتصال نكتفي بالأرقام المحفوظة من الإرسالات السابقة
end $$;
revoke execute on function public.assoc_member_list() from public, anon, authenticated;

/** القائمة الكاملة لشهر معيّن (للجنة فقط) */
create or replace function public.sms_payment_directory(p_month text) returns json
language plpgsql volatile security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'ليست لديك صلاحية'; end if;
  if p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then raise exception 'شهر غير صحيح'; end if;
  return coalesce((
    with portal as (
      select distinct on (m.phone) m.phone, m.full_name as name, 'portal'::text as source,
             exists (select 1 from public.payments p where p.member_id = m.id and p.month = p_month and p.status = 'confirmed') as portal_paid
        from public.members m
       where m.status = 'approved' and m.phone ~ '^[234][0-9]{7}$'
       order by m.phone, m.created_at
    ), assoc_raw as (
      -- أولاً القائمة الحالية من موقع الجمعية، ثم أرقام الإرسالات السابقة (احتياط)
      select a.phone, a.name, 0 as prio, now() as at from public.assoc_member_list() a
      union all
      select s.phone, s.recipient_name, 1, s.created_at from public.sms_messages s
       where s.kind = 'broadcast' and s.source = 'association'
    ), assoc as (
      select distinct on (r.phone) r.phone, r.name, 'association'::text as source, false as portal_paid
        from assoc_raw r
       where r.phone ~ '^[234][0-9]{7}$'
         and not exists (select 1 from portal x where x.phone = r.phone)
       order by r.phone, r.prio, (r.name is null), r.at desc
    ), everyone as (
      select * from portal union all select * from assoc
    ), last_sms as (
      select distinct on (s.phone) s.phone, s.status, coalesce(s.sent_at, s.created_at) as at
        from public.sms_messages s
       where s.kind in ('broadcast', 'reminder')
         and (s.month = p_month or to_char(s.created_at, 'YYYY-MM') = p_month)
       order by s.phone, s.created_at desc
    )
    select json_agg(json_build_object(
             'phone', e.phone, 'name', e.name, 'source', e.source,
             'portal_paid', e.portal_paid,
             'marked', (k.phone is not null),
             'marked_at', k.marked_at,
             'sms_status', l.status, 'sms_at', l.at
           ) order by e.name nulls last, e.phone)
      from everyone e
      left join public.sms_payment_marks k on k.phone = e.phone and k.month = p_month
      left join last_sms l on l.phone = e.phone
  ), '[]'::json);
end $$;
revoke execute on function public.sms_payment_directory(text) from public, anon;
grant execute on function public.sms_payment_directory(text) to authenticated;

/** وضع/إزالة «دفع» لأرقام في شهر معيّن (للجنة فقط) */
create or replace function public.sms_mark_paid(p_phones text[], p_month text, p_paid boolean) returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  if not public.is_admin() then raise exception 'ليست لديك صلاحية'; end if;
  if p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then raise exception 'شهر غير صحيح'; end if;
  if coalesce(array_length(p_phones, 1), 0) > 2000 then raise exception 'عدد كبير جداً'; end if;
  if p_paid then
    insert into public.sms_payment_marks (phone, month, marked_by)
    select distinct x, p_month, auth.uid() from unnest(p_phones) x where x ~ '^[234][0-9]{7}$'
    on conflict (phone, month) do nothing;
  else
    delete from public.sms_payment_marks where month = p_month and phone = any (p_phones);
  end if;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.sms_mark_paid(text[], text, boolean) from public, anon;
grant execute on function public.sms_mark_paid(text[], text, boolean) to authenticated;

/** تجهيز رسائل دفع لأرقام مختارة (لمن لم يدفع)؛ الإرسال الفعلي عبر resume_broadcast. يرجع رقم الدفعة. */
create or replace function public.sms_queue_payment_reminder(p_phones text[], p_month text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  b uuid;
  tpl text := (select template from public.sms_settings where id);
  n integer;
begin
  if not public.is_admin() then raise exception 'ليست لديك صلاحية'; end if;
  if p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then raise exception 'شهر غير صحيح'; end if;
  if coalesce(array_length(p_phones, 1), 0) = 0 then raise exception 'لم تختر أي رقم'; end if;
  if array_length(p_phones, 1) > 2000 then raise exception 'عدد كبير جداً'; end if;
  if coalesce(tpl, '') = '' then raise exception 'نص الرسالة غير مضبوط في إعدادات SMS'; end if;

  insert into public.sms_broadcasts (total, created_by, purpose) values (0, auth.uid(), 'payment') returning id into b;

  insert into public.sms_messages (kind, broadcast_id, phone, network, recipient_name, source, body, created_by)
  select 'broadcast', b, x.phone,
         case left(x.phone, 1) when '2' then 'Chinguitel' when '3' then 'Mattel' when '4' then 'Mauritel' end,
         x.name, x.source,
         left(replace(replace(replace(tpl, '{اسم_المنتسب}', coalesce(nullif(x.name, ''), 'العضو')), '{name}', coalesce(nullif(x.name, ''), 'العضو')),
              '{الشهر}', public.public_month_label(p_month)), 700),
         auth.uid()
    from (
      select distinct on (d->>'phone') d->>'phone' as phone, d->>'name' as name, d->>'source' as source
        from json_array_elements(public.sms_payment_directory(p_month)) d
       where d->>'phone' = any (p_phones)
         and not (d->>'portal_paid')::boolean and not (d->>'marked')::boolean   -- لا نرسل لمن دفع
    ) x
  on conflict do nothing;
  get diagnostics n = row_count;
  if n = 0 then
    delete from public.sms_broadcasts where id = b;
    raise exception 'كل الأرقام المختارة مسجّلة «دفع»، لا توجد رسائل لإرسالها';
  end if;
  update public.sms_broadcasts
     set total = n,
         portal_count = (select count(*) from public.sms_messages where broadcast_id = b and source = 'portal'),
         association_count = (select count(*) from public.sms_messages where broadcast_id = b and source = 'association')
   where id = b;
  return b;
end $$;
revoke execute on function public.sms_queue_payment_reminder(text[], text) from public, anon;
grant execute on function public.sms_queue_payment_reminder(text[], text) to authenticated;

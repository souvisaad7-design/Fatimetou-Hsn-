-- =====================================================================
-- «كود الربط»: يُشغَّل مرة واحدة في قاعدة بيانات موقع الجمعية (SQL Editor).
-- يسمح لبوابة الانتساب بقراءة الأسماء وأرقام الهواتف فقط (للرسائل)، وفقط مع «رمز الربط» السري.
-- لا يعدّل ولا يحذف أي شيء من بيانات موقع الجمعية.
-- في آخره يظهر «رمز الربط»: انسخه والصقه في لوحة إدارة البوابة ← SMS ← «رسالة لجميع الأعضاء والمنتسبين».
-- لتغيير الرمز لاحقاً: شغّل الجزء الأخير فقط (3) من جديد، ثم الصق الرمز الجديد في اللوحة.
-- =====================================================================

-- 1) جدول صغير يحفظ بصمة رمز الربط (وليس الرمز نفسه)
create extension if not exists pgcrypto with schema extensions;
create table if not exists public.portal_link_secret (
  id boolean primary key default true check (id),
  secret_hash text not null,
  created_at timestamptz not null default now()
);
alter table public.portal_link_secret enable row level security;
revoke all on public.portal_link_secret from anon, authenticated;

-- 2) دالة تعيد الاسم والهاتف لأعضاء الجمعية وحسابات الموقع (مع رمز الربط فقط)
create or replace function public.portal_member_phones(p_secret text)
returns table (name text, phone text)
language plpgsql stable security definer set search_path = public, extensions as $$
begin
  if p_secret is null or not exists (
    select 1 from public.portal_link_secret s where s.id and s.secret_hash = encode(extensions.digest(p_secret, 'sha256'), 'hex')
  ) then
    raise exception 'unauthorized';
  end if;
  return query
    select x.n, x.p from (
      select am.name::text as n, am.phone::text as p from public.association_members am
      union all
      select u.full_name::text, u.phone::text from public.users u
       where coalesce(lower(u.approval_status::text), '') not in ('rejected', 'refused', 'مرفوض')
    ) x
    where x.p is not null and trim(x.p) <> '';
end $$;
revoke all on function public.portal_member_phones(text) from public;
grant execute on function public.portal_member_phones(text) to anon, authenticated;

-- 3) إنشاء رمز الربط (يظهر مرة واحدة: انسخه)
with s as (select encode(extensions.gen_random_bytes(24), 'hex') as v),
ins as (
  insert into public.portal_link_secret (id, secret_hash)
  select true, encode(extensions.digest(v, 'sha256'), 'hex') from s
  on conflict (id) do update set secret_hash = excluded.secret_hash, created_at = now()
  returning 1
)
select v as "رمز الربط — انسخه والصقه في لوحة الإدارة" from s, ins;

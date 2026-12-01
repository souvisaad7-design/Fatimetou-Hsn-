-- =====================================================================
-- رسالة SMS لجميع الأعضاء والمنتسبين:
--  المنتسبون المعتمدون في البوابة + أعضاء موقع الجمعية (association_members + users) من قاعدة موقع الجمعية.
--  الربط بقاعدة موقع الجمعية: رابطها ومفتاحها العام ورمز ربط سري (مشفّرة في Vault)،
--  وهناك دالة في قاعدة الموقع لا تعيد الأسماء والأرقام إلا مع رمز الربط.
--  كل رقم تصله رسالة واحدة فقط في كل إرسال (فهرس فريد).
-- =====================================================================
alter table public.sms_messages drop constraint if exists sms_messages_kind_check;
alter table public.sms_messages add constraint sms_messages_kind_check check (kind in ('reminder', 'test', 'broadcast'));
alter table public.sms_messages add column if not exists broadcast_id uuid;
alter table public.sms_messages add column if not exists recipient_name text check (recipient_name is null or char_length(recipient_name) <= 160);
alter table public.sms_messages add column if not exists source text check (source is null or source in ('portal', 'association'));
create unique index if not exists sms_one_broadcast_per_phone on public.sms_messages (broadcast_id, phone) where kind = 'broadcast';

create table if not exists public.sms_broadcasts (
  id uuid primary key default gen_random_uuid(),
  total integer not null default 0,
  portal_count integer not null default 0,
  association_count integer not null default 0,
  status text not null default 'sending' check (status in ('sending', 'done')),
  created_by uuid,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
alter table public.sms_broadcasts enable row level security;
revoke all on public.sms_broadcasts from anon, authenticated;
grant select on public.sms_broadcasts to authenticated;
drop policy if exists sms_broadcasts_read on public.sms_broadcasts;
create policy sms_broadcasts_read on public.sms_broadcasts for select to authenticated using (public.is_admin());

alter table public.sms_settings add column if not exists assoc_url text check (assoc_url is null or assoc_url ~ '^https://[a-z0-9]+\.supabase\.co$');
alter table public.sms_settings add column if not exists assoc_connected_at timestamptz;

/** اللجنة تربط قاعدة موقع الجمعية (المفتاح العام + رمز الربط يُحفظان مشفّرين) */
create or replace function public.assoc_set_link(p_url text, p_key text, p_secret text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'ليست لديك صلاحية'; end if;
  p_url := regexp_replace(lower(trim(coalesce(p_url, ''))), '/+$', '');
  p_key := regexp_replace(coalesce(p_key, ''), '\s', '', 'g');
  p_secret := regexp_replace(coalesce(p_secret, ''), '\s', '', 'g');
  if p_url !~ '^https://[a-z0-9]+\.supabase\.co$' then raise exception 'رابط قاعدة الموقع مثل https://xxxx.supabase.co'; end if;
  if char_length(p_key) < 20 or p_key !~ '^[A-Za-z0-9._-]+$' then raise exception 'المفتاح العام (anon / publishable) غير صحيح'; end if;
  if p_secret !~ '^[a-f0-9]{48}$' then raise exception 'رمز الربط غير صحيح: انسخه كما ظهر في قاعدة الموقع (48 حرفاً)'; end if;
  perform public.vault_upsert('assoc_key', p_key, 'Association site anon key');
  perform public.vault_upsert('assoc_secret', p_secret, 'Association site link secret');
  update public.sms_settings set assoc_url = p_url, assoc_connected_at = now(), updated_by = auth.uid(), updated_at = now() where id;
end $$;
revoke execute on function public.assoc_set_link(text, text, text) from public, anon;
grant execute on function public.assoc_set_link(text, text, text) to authenticated;

/** للخادم فقط */
create or replace function public.assoc_link_config() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'url', (select assoc_url from public.sms_settings where id),
    'key', (select decrypted_secret from vault.decrypted_secrets where name = 'assoc_key'),
    'secret', (select decrypted_secret from vault.decrypted_secrets where name = 'assoc_secret')
  )
$$;
revoke execute on function public.assoc_link_config() from public, anon, authenticated;
grant execute on function public.assoc_link_config() to service_role;

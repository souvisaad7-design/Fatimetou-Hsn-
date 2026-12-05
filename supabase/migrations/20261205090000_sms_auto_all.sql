-- =====================================================================
-- التذكير الشهري التلقائي لجميع الأعضاء والمنتسبين:
--  auto_scope = 'unpaid' (كما كان: المنتسبون المعتمدون الذين لم يدفعوا)
--  auto_scope = 'all'    (المنتسبون الذين لم يدفعوا + كل أعضاء موقع الجمعية، رسالة واحدة لكل رقم)
-- المهمة المجدولة الحالية (كل ساعة) هي التي ترسل؛ وتكمل الإرسال تلقائياً في الساعات التالية إن كان العدد كبيراً.
-- =====================================================================
alter table public.sms_settings add column if not exists auto_scope text not null default 'unpaid' check (auto_scope in ('unpaid', 'all'));
alter table public.sms_broadcasts add column if not exists month text check (month is null or month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');
alter table public.sms_broadcasts add column if not exists auto boolean not null default false;
create unique index if not exists sms_one_auto_broadcast_per_month on public.sms_broadcasts (month) where auto;

create or replace function public.set_sms_auto_scope(p_scope text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'ليست لديك صلاحية'; end if;
  if p_scope not in ('unpaid', 'all') then raise exception 'خيار غير صحيح'; end if;
  update public.sms_settings set auto_scope = p_scope, updated_at = now(), updated_by = auth.uid() where id;
end $$;
revoke execute on function public.set_sms_auto_scope(text) from public, anon;
grant execute on function public.set_sms_auto_scope(text) to authenticated;

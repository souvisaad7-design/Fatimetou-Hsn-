/**
 * «الأعضاء والدفع» بلا أي تعديل على قاعدة البيانات:
 *  - القائمة: منتسبو البوابة (members + payments) + أعضاء موقع الجمعية من سجل «رسالة للجميع» (sms_messages).
 *  - تأكيد الدفع لأعضاء موقع الجمعية: يُحفظ في صفحة مخفية غير منشورة (site_pages، slug = paid-YYYY-MM)
 *    لا يقرؤها إلا أعضاء اللجنة (RLS: published or is_admin) ولا تظهر في البوابة.
 *  - الإرسال: رسالة لكل رقم عبر دالة SMS الموجودة.
 * عند تفعيل دوال قاعدة البيانات (sms_payment_directory) تستعمل الصفحة تلك الدوال بدل هذا الملف.
 */
import { supabase } from "../../services/supabase";

export interface Person {
  phone: string;
  name: string | null;
  source: "portal" | "association" | "added";
  portal_paid: boolean;
  marked: boolean;
  marked_at: string | null;
  sms_status: "pending" | "sent" | "failed" | null;
  sms_at: string | null;
}

export const MARKS_PREFIX = "paid-";
const slugOf = (month: string) => `${MARKS_PREFIX}${month}`;
const PHONE = /^[234]\d{7}$/;
const local8 = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-8);

async function all<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

interface MarksPage { id: string | null; phones: Set<string>; updated_at: string | null }
async function readMarks(month: string): Promise<MarksPage> {
  const { data, error } = await supabase.from("site_pages").select("id, body_ar, body_fr, updated_at").eq("slug", slugOf(month)).maybeSingle();
  if (error) throw new Error(error.message);
  const phones = new Set(`${data?.body_ar ?? ""},${data?.body_fr ?? ""}`.split(/[,\s]+/).filter((p) => PHONE.test(p)));
  return { id: data?.id ?? null, phones, updated_at: data?.updated_at ?? null };
}

async function writeMarks(month: string, page: MarksPage) {
  const list = [...page.phones].sort();
  const half = Math.ceil(list.length / 2);
  // body_ar و body_fr حدّ كل منهما 20000 حرف (≈ 2200 رقم لكل منهما)
  const { error } = await supabase.rpc("save_site_page", { p: {
    id: page.id ?? "", slug: slugOf(month), title_ar: `سجل الدفع ${month}`, title_fr: "",
    body_ar: list.slice(0, half).join(","), body_fr: list.slice(half).join(","), sort: 9999, published: false,
  } });
  if (error) throw new Error(error.message);
}

export async function loadDirectoryLite(month: string): Promise<Person[]> {
  const start = `${month}-01T00:00:00Z`;
  const [y, m] = month.split("-").map(Number);
  const end = new Date(Date.UTC(y, m, 1)).toISOString();

  const [members, payments, assoc, recent, marks, registry] = await Promise.all([
    all<{ id: string; full_name: string | null; phone: string | null; created_at: string }>((a, b) =>
      supabase.from("members").select("id, full_name, phone, created_at").eq("status", "approved").order("created_at").range(a, b)),
    all<{ member_id: string }>((a, b) => supabase.from("payments").select("member_id").eq("month", month).eq("status", "confirmed").range(a, b)),
    all<{ phone: string; recipient_name: string | null; created_at: string }>((a, b) =>
      supabase.from("sms_messages").select("phone, recipient_name, created_at").eq("kind", "broadcast").eq("source", "association").order("created_at", { ascending: false }).range(a, b)),
    all<{ phone: string; status: Person["sms_status"]; created_at: string; sent_at: string | null }>((a, b) =>
      supabase.from("sms_messages").select("phone, status, created_at, sent_at").in("kind", ["broadcast", "reminder", "test"])
        .gte("created_at", start).lt("created_at", end).order("created_at", { ascending: false }).range(a, b)),
    readMarks(month),
    readRegistry(),
  ]);

  const paidIds = new Set(payments.map((p) => p.member_id));
  const lastSms = new Map<string, { status: Person["sms_status"]; at: string }>();
  for (const r of recent) if (!lastSms.has(r.phone)) lastSms.set(r.phone, { status: r.status, at: r.sent_at ?? r.created_at });

  const people = new Map<string, Person>();
  const add = (phone: string, name: string | null, source: Person["source"], portalPaid: boolean) => {
    if (!PHONE.test(phone) || people.has(phone)) return;
    const s = lastSms.get(phone);
    people.set(phone, { phone, name: name?.trim() || null, source, portal_paid: portalPaid, marked: marks.phones.has(phone), marked_at: null, sms_status: s?.status ?? null, sms_at: s?.at ?? null });
  };
  for (const mb of members) add(local8(mb.phone), mb.full_name, "portal", paidIds.has(mb.id));
  for (const a of assoc) add(a.phone, a.recipient_name, "association", false);
  for (const r of registry.list) add(r.p, r.n, "added", false);

  return [...people.values()].sort((a, b) => (a.name ?? "￿").localeCompare(b.name ?? "￿", "ar") || a.phone.localeCompare(b.phone));
}

/** وضع/إزالة «دفع»: نقرأ أحدث نسخة قبل الحفظ مباشرة حتى لا نمسح ما وضعه عضو آخر في اللجنة */
export async function markPaidLite(month: string, phones: string[], paid: boolean) {
  const page = await readMarks(month);
  for (const p of phones) if (PHONE.test(p)) { if (paid) page.phones.add(p); else page.phones.delete(p); }
  await writeMarks(month, page);
}

/* ============ «إضافة عضو»: أعضاء تضيفهم اللجنة من لوحة الإدارة ============
 * يُحفظون في صفحة مخفية غير منشورة (slug = paid-registry) لا يقرؤها إلا أعضاء اللجنة.
 * يظهرون في «الأعضاء والدفع»، وتصلهم الرسالة الشهرية (من سكربت GitHub) ورسائل الدفع.
 */
export interface AddedMember { n: string; p: string; nni?: string; note?: string; at: string }
const REGISTRY = `${MARKS_PREFIX}registry`;

export async function readRegistry(): Promise<{ id: string | null; list: AddedMember[] }> {
  const { data, error } = await supabase.from("site_pages").select("id, body_ar, body_fr").eq("slug", REGISTRY).maybeSingle();
  if (error) throw new Error(error.message);
  const parse = (t: string | null | undefined): AddedMember[] => { try { const v = JSON.parse(t || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };
  return { id: data?.id ?? null, list: [...parse(data?.body_ar), ...parse(data?.body_fr)].filter((m) => m && PHONE.test(m.p)) };
}

async function writeRegistry(id: string | null, list: AddedMember[]) {
  // نوزّع القائمة على الحقلين (20000 حرف لكل منهما)
  let cut = list.length;
  while (cut > 0 && JSON.stringify(list.slice(0, cut)).length > 19500) cut--;
  const ar = JSON.stringify(list.slice(0, cut)), fr = JSON.stringify(list.slice(cut));
  if (fr.length > 19500) throw new Error("القائمة امتلأت (حوالي 900 عضو). تواصل مع المطوّر لتوسيعها.");
  const { error } = await supabase.rpc("save_site_page", { p: {
    id: id ?? "", slug: REGISTRY, title_ar: "سجل الأعضاء المضافين", title_fr: "", body_ar: ar, body_fr: fr === "[]" ? "" : fr, sort: 9999, published: false,
  } });
  if (error) throw new Error(error.message);
}

/** إضافة عضو أو تعديله (حسب الرقم القديم) */
export async function saveAddedMember(m: Omit<AddedMember, "at">, oldPhone?: string) {
  const reg = await readRegistry();
  const phone = local8(m.p);
  if (!PHONE.test(phone)) throw new Error("رقم غير صحيح: 8 أرقام تبدأ بـ 2 أو 3 أو 4");
  if (reg.list.some((x) => x.p === phone && x.p !== oldPhone)) throw new Error("هذا الرقم مضاف من قبل");
  const entry: AddedMember = { n: m.n.trim().slice(0, 80), p: phone, ...(m.nni ? { nni: m.nni.replace(/\D/g, "").slice(0, 10) } : {}), ...(m.note?.trim() ? { note: m.note.trim().slice(0, 200) } : {}), at: new Date().toISOString() };
  const list = oldPhone ? reg.list.map((x) => (x.p === oldPhone ? { ...entry, at: x.at } : x)) : [...reg.list, entry];
  await writeRegistry(reg.id, list);
}

export async function removeAddedMember(phone: string) {
  const reg = await readRegistry();
  await writeRegistry(reg.id, reg.list.filter((x) => x.p !== phone));
}

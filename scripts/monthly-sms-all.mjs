/**
 * الإرسال الشهري التلقائي: رسالة SMS لجميع الأعضاء والمنتسبين (البوابة + موقع الجمعية، رسالة واحدة لكل رقم).
 * يشغّله GitHub Actions كل شهر (.github/workflows/monthly-sms-all.yml).
 * يدخل بحساب عضو في اللجنة (ADMIN_PHONE / ADMIN_PASSWORD من أسرار GitHub)، ثم يستدعي دالة الخادم sms-reminders
 * تماماً كما يفعل زر «إرسال الرسالة للجميع» في لوحة الإدارة، ويكمل الإرسال حتى النهاية.
 * MODE=preview يعرض الأعداد فقط دون إرسال.
 * لا يطبع أي رقم هاتف في السجل.
 */
const SUPABASE_URL = "https://ddgqbyktpkrgewxrnrdf.supabase.co";
const PUBLISHABLE_KEY = "sb_publishable_KzrQa_UxyZqpG5oeBSYc3Q__WdnoIQz"; // مفتاح عام (موجود في كود الموقع)
// تحويل الأرقام العربية/الفارسية (٠-٩ / ۰-۹) إلى أرقام لاتينية قبل أي شيء
const latin = (v) => String(v ?? "").replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x6F0));
const phone = latin(process.env.ADMIN_PHONE).replace(/\D/g, "").slice(-8);
const rawPassword = process.env.ADMIN_PASSWORD ?? "";
const password = rawPassword.replace(/^[\s\u200e\u200f\u202a-\u202e\ufeff]+|[\s\u200e\u200f\u202a-\u202e\ufeff]+$/g, "");
const mode = (process.env.MODE || "send").trim();
const force = process.env.FORCE === "true";

function fail(msg) { console.error(`❌ ${msg}`); process.exit(1); }
if (!/^[234]\d{7}$/.test(phone) || !password) fail("أضف ADMIN_PHONE و ADMIN_PASSWORD في أسرار GitHub (Settings ← Secrets and variables ← Actions).");

async function tryLogin(pw) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST", headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email: `${phone}@members.awnwasanad.app`, password: pw }),
  });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}
// نجرّب كلمة المرور بعد إزالة المسافات الزائدة، ثم كما هي بالضبط وبالأرقام اللاتينية
let attempt = null;
for (const pw of [...new Set([password, rawPassword, latin(password)])].filter(Boolean)) {
  attempt = await tryLogin(pw);
  if (attempt.ok && attempt.data.access_token) break;
}
const session = attempt?.data ?? {};
if (!attempt?.ok || !session.access_token) {
  // تلميح آمن للتشخيص: لا يكشف الرقم ولا كلمة المرور
  console.error(`ℹ️ الرقم المستعمل: ${phone.length} أرقام، ينتهي بـ ••${phone.slice(-2)} — طول كلمة المرور: ${password.length} حرفاً`);
  fail(`تعذّر الدخول بحساب اللجنة: ${session.error_description ?? session.msg ?? attempt?.status}`);
}
console.log("✅ تم الدخول بحساب اللجنة");

async function call(body) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/sms-reminders`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) fail(`${body.action}: ${data.error ?? res.status}`);
  return data;
}

/** الأعضاء المضافون من لوحة الإدارة («إضافة عضو»): نرسل لمن لم تصله رسالة هذا الشهر */
async function sendAdded() {
  const h = { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${session.access_token}` };
  const r = await fetch(`${SUPABASE_URL}/rest/v1/site_pages?select=body_ar,body_fr&slug=eq.paid-registry`, { headers: h });
  if (!r.ok) return;
  const row = (await r.json())[0];
  const parse = (t) => { try { const v = JSON.parse(t || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };
  const added = [...parse(row?.body_ar), ...parse(row?.body_fr)].filter((m) => /^[234]\d{7}$/.test(m?.p ?? ""));
  if (!added.length) return;
  const since = `${new Date().toISOString().slice(0, 7)}-01T00:00:00Z`;
  const m = await fetch(`${SUPABASE_URL}/rest/v1/sms_messages?select=phone&status=eq.sent&kind=in.(broadcast,test)&created_at=gte.${since}&limit=20000`, { headers: h });
  const done = new Set(m.ok ? (await m.json()).map((x) => x.phone) : []);
  const todo = added.filter((x) => !done.has(x.p));
  let ok = 0, bad = 0;
  for (const x of todo) {
    try { const res = await call({ action: "test", phone: x.p, name: x.n }); if (res.ok) ok++; else bad++; } catch { bad++; }
  }
  console.log(`👥 الأعضاء المضافون من اللوحة: ${added.length} — أُرسل الآن ${ok}${bad ? `، لم تصل ${bad}` : ""}، ووصلتهم من قبل ${added.length - todo.length}`);
}

const a = await call({ action: "audience" });
console.log(`📊 المستلمون بلا تكرار: ${a.total} (منتسبو البوابة: ${a.portal}، إضافيون من موقع الجمعية: ${a.association} من ${a.assocTotal})`);
if (a.assocError) console.log(`⚠️ قاعدة موقع الجمعية: ${a.assocError}`);
if (mode === "preview") { console.log("ℹ️ وضع المعاينة: لم تُرسل أي رسالة."); process.exit(0); }
if (!a.total) fail("لا يوجد مستلمون.");

// منع التكرار: إن وُجد إرسال للجميع في هذا الشهر نكمله بدل إرسال جديد (إلا مع FORCE)
const month = new Date().toISOString().slice(0, 7);
let id, sent = 0, failed = 0, remaining = 0;
// آخر «رسالة للجميع» (نتجاهل رسائل الدفع المرسلة لأشخاص محددين من صفحة «الأعضاء والدفع»)
let last = a.last, lastRemaining = a.lastRemaining;
{
  const h = { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${session.access_token}` };
  const r = await fetch(`${SUPABASE_URL}/rest/v1/sms_broadcasts?select=id,created_at,status&or=(purpose.is.null,purpose.eq.all)&order=created_at.desc&limit=1`, { headers: h });
  if (r.ok) {
    last = (await r.json())[0] ?? null;
    lastRemaining = 0;
    if (last && last.status !== "done") {
      const c = await fetch(`${SUPABASE_URL}/rest/v1/sms_messages?select=id&broadcast_id=eq.${last.id}&status=eq.pending`, { method: "HEAD", headers: { ...h, Prefer: "count=exact" } });
      lastRemaining = Number((c.headers.get("content-range") ?? "").split("/")[1]) || 0;
    }
  }
}
if (last && String(last.created_at).slice(0, 7) === month && !force) {
  if (!lastRemaining) { console.log(`ℹ️ أُرسلت رسالة للجميع هذا الشهر (${last.created_at.slice(0, 10)}) واكتملت.`); await sendAdded(); process.exit(0); }
  id = last.id;
  console.log(`↻ نكمل إرسال هذا الشهر (بقي ${lastRemaining})`);
  ({ sent, failed, remaining } = await call({ action: "resume_broadcast", id }));
} else {
  const r = await call({ action: "broadcast_all", confirm: true, ignoreAssocError: true });
  ({ id, sent, failed, remaining } = r);
  console.log(`📨 بدأ الإرسال إلى ${r.total}`);
}
for (let i = 0; remaining > 0 && i < 40; i++) {
  const r = await call({ action: "resume_broadcast", id });
  sent += r.sent; failed += r.failed; remaining = r.remaining;
  console.log(`… أُرسلت ${sent}، فشلت ${failed}، بقي ${remaining}`);
}
await sendAdded();
console.log(`🏁 انتهى: وصلت ${sent}، لم تصل ${failed}، بقي ${remaining}. التفاصيل في لوحة الإدارة ← SMS ← تقرير الإرسال.`);

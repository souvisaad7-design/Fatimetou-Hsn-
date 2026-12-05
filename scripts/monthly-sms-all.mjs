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
const phone = (process.env.ADMIN_PHONE ?? "").replace(/\D/g, "").slice(-8);
const password = process.env.ADMIN_PASSWORD ?? "";
const mode = (process.env.MODE || "send").trim();
const force = process.env.FORCE === "true";

function fail(msg) { console.error(`❌ ${msg}`); process.exit(1); }
if (!/^[234]\d{7}$/.test(phone) || !password) fail("أضف ADMIN_PHONE و ADMIN_PASSWORD في أسرار GitHub (Settings ← Secrets and variables ← Actions).");

const login = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
  method: "POST", headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
  body: JSON.stringify({ email: `${phone}@members.awnwasanad.app`, password }),
});
const session = await login.json().catch(() => ({}));
if (!login.ok || !session.access_token) fail(`تعذّر الدخول بحساب اللجنة: ${session.error_description ?? session.msg ?? login.status}`);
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

const a = await call({ action: "audience" });
console.log(`📊 المستلمون بلا تكرار: ${a.total} (منتسبو البوابة: ${a.portal}، إضافيون من موقع الجمعية: ${a.association} من ${a.assocTotal})`);
if (a.assocError) console.log(`⚠️ قاعدة موقع الجمعية: ${a.assocError}`);
if (mode === "preview") { console.log("ℹ️ وضع المعاينة: لم تُرسل أي رسالة."); process.exit(0); }
if (!a.total) fail("لا يوجد مستلمون.");

// منع التكرار: إن وُجد إرسال للجميع في هذا الشهر نكمله بدل إرسال جديد (إلا مع FORCE)
const month = new Date().toISOString().slice(0, 7);
let id, sent = 0, failed = 0, remaining = 0;
if (a.last && String(a.last.created_at).slice(0, 7) === month && !force) {
  if (!a.lastRemaining) { console.log(`ℹ️ أُرسلت رسالة للجميع هذا الشهر (${a.last.created_at.slice(0, 10)}) واكتملت. لا شيء جديد.`); process.exit(0); }
  id = a.last.id;
  console.log(`↻ نكمل إرسال هذا الشهر (بقي ${a.lastRemaining})`);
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
console.log(`🏁 انتهى: وصلت ${sent}، لم تصل ${failed}، بقي ${remaining}. التفاصيل في لوحة الإدارة ← SMS ← تقرير الإرسال.`);

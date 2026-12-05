/**
 * التذكير برسوم الانتساب عبر SMS — جمعية عون وسند الخيرية.
 * يعمل على الخادم فقط؛ مفاتيح مزوّد الرسائل في متغيرات البيئة (Supabase → Edge Functions → Secrets)، لا في الواجهة ولا في GitHub.
 *
 * من يستدعيها:
 *  - المهمة المجدولة (pg_cron كل ساعة) مع الترويسة x-cron-secret (سرّ عشوائي محفوظ مشفّراً في Supabase Vault) → action: "scheduled"
 *    ترسل فقط إذا كان الإرسال التلقائي مفعّلاً، وحلّ يوم الإرسال وساعته، ولم تُكمَل دفعة هذا الشهر.
 *    auto_scope = "all": التذكير يصل لكل الأعضاء والمنتسبين (البوابة + موقع الجمعية) عدا من دفع هذا الشهر، ويُكمَل في الساعات التالية.
 *  - لوحة الإدارة بحساب عضو في اللجنة (JWT) → status | test | run | retry | audience | broadcast_all | resume_broadcast
 *    (رسالة لجميع الأعضاء والمنتسبين: المنتسبون المعتمدون + أعضاء موقع الجمعية من قاعدتها، رسالة واحدة لكل رقم)
 *
 * منع التكرار: الدالة sms_claim_reminders في قاعدة البيانات «تحجز» رسالة واحدة لكل منتسب عن كل شهر
 * (فهرس فريد)، ولا تُرسَل إلا الرسائل المحجوزة حديثاً. إعادة التشغيل لا ترسل شيئاً مكرراً.
 *
 * المزوّد (SMS_PROVIDER):
 *  chinguisoft: CHINGUISOFT_CAMPAIGN_KEY, CHINGUISOFT_CAMPAIGN_TOKEN (Chinguisoft SMS Campaign API — موريتل وماتل وشنقيتل)
 *              أو يُدخلهما المسؤول من لوحة الإدارة فيُحفظان مشفّرين في Supabase Vault (sms_set_chinguisoft).
 *              ملاحظة: نص الرسالة هو القالب المضبوط في حساب Chinguisoft نفسه؛ الـ API لا يقبل نصاً حراً.
 *  twilio  : TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM (رقم أو Messaging Service SID يبدأ بـ MG)
 *  infobip : INFOBIP_BASE_URL (مثل xxxxx.api.infobip.com), INFOBIP_API_KEY, INFOBIP_FROM (اختياري)
 *  http    : مزوّد محلي عام — SMS_HTTP_URL, SMS_HTTP_AUTH (قيمة ترويسة Authorization، اختياري),
 *            SMS_HTTP_BODY (قالب JSON فيه {to} و{to_local} و{text})، SMS_HTTP_SENDER (اختياري، يُستبدل به {sender})
 *  غير مضبوط: لا يُرسَل شيء، وتُسجَّل الرسالة «فشلت» مع السبب.
 */
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.45.4";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

const env = (k: string) => (Deno.env.get(k) ?? "").trim();
const SUPABASE_URL = env("SUPABASE_URL");
const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const ANON_KEY = env("SUPABASE_ANON_KEY");
const BATCH_LIMIT = 300;
const TZ = "Africa/Nouakchott"; // = UTC

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);
const networkOf = (phone: string) => ({ "2": "Chinguitel", "3": "Mattel", "4": "Mauritel" } as Record<string, string>)[phone[0]] ?? null;
const validPhone = (p: string) => /^[234][0-9]{7}$/.test(p);
const MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const fill = (tpl: string, name: string, month: string) =>
  tpl.replaceAll("{اسم_المنتسب}", name).replaceAll("{name}", name).replaceAll("{الشهر}", monthLabel(month)).slice(0, 700);

/* ======================= مزوّدو الرسائل ======================= */
type SendResult = { ok: true; id?: string } | { ok: false; error: string };
type Provider = { name: string; configured: boolean; send: (phone: string, text: string) => Promise<SendResult> };

async function withTimeout(p: Promise<Response>, ms = 20000): Promise<Response> {
  return await Promise.race([p, new Promise<Response>((_, rej) => setTimeout(() => rej(new Error("انتهت مهلة الاتصال بالمزوّد")), ms))]);
}
const errText = async (res: Response) => `HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`;

/** Chinguisoft SMS Campaign API — https://chinguisoft.com/sms/campaign/guide (POST /api/sms/campaign/{key}، الترويسة Campaign-token) */
function chinguisoftProvider(key: string, token: string): Provider {
  const name = "chinguisoft", lang = env("CHINGUISOFT_LANG") || "ar";
  const reasons: Record<number, string> = {
    401: "مفتاح أو رمز الحملة غير صحيح",
    402: "رفض المزوّد الإرسال",
    422: "بيانات غير مقبولة",
    429: "طلبات كثيرة، أعد المحاولة بعد قليل",
    503: "الخدمة غير متاحة حالياً",
  };
  return {
    name, configured: Boolean(key && token),
    async send(phone, _text) {
      const call = () => withTimeout(fetch(`https://chinguisoft.com/api/sms/campaign/${encodeURIComponent(key)}`, {
        method: "POST",
        headers: { "Campaign-token": token, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ phone, lang, reference: 0 }),
      }));
      let res = await call();
      if (res.status === 429) { await sleep(2500); res = await call(); } // محاولة واحدة بعد التمهّل
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        return { ok: true, id: data?.balance !== undefined ? `balance:${data.balance}` : undefined };
      }
      // نعرض سبب Chinguisoft الحقيقي (قد يأتي 402 لأسباب مختلفة: الرصيد أو نص الحملة غير مضبوط)
      const raw = (await res.text().catch(() => "")).slice(0, 300);
      let reason = "";
      try {
        const j = JSON.parse(raw);
        reason = String(j.error ?? j.message ?? "");
        if (j.balance !== undefined) reason += ` (الرصيد: ${j.balance})`;
      } catch { reason = raw; }
      const known: Array<[RegExp, string]> = [
        [/message required/i, "نص رسالة الحملة غير مضبوط في حساب Chinguisoft — اطلب منهم ضبط نص حملة awn"],
        [/payment required/i, "الرصيد غير كافٍ، يلزم شحن الحساب"],
        [/unauthorized/i, "مفتاح أو رمز الحملة غير صحيح (انتبه للأحرف الكبيرة والصغيرة)"],
        [/too many/i, "طلبات كثيرة، أعد المحاولة بعد قليل"],
        [/unavailable/i, "الخدمة غير متاحة حالياً"],
        [/regex|phone/i, "رقم الهاتف غير مقبول"],
      ];
      const label = known.find(([re]) => re.test(reason))?.[1] ?? reasons[res.status] ?? "خطأ من المزوّد";
      return { ok: false, error: `Chinguisoft (${res.status}): ${label} — ${reason}`.slice(0, 480) };
    },
  };
}

/** المزوّد: من متغيرات البيئة (Secrets) إن وُجدت، وإلا من المفاتيح المحفوظة مشفّرة في Vault من لوحة الإدارة */
async function loadProvider(db: SupabaseClient): Promise<Provider> {
  const fromEnv = providerFromEnv();
  if (fromEnv.configured) return fromEnv;
  const { data } = await db.rpc("sms_provider_config");
  if (data?.provider === "chinguisoft" && data.chinguisoft_key && data.chinguisoft_token) {
    return chinguisoftProvider(String(data.chinguisoft_key), String(data.chinguisoft_token));
  }
  return fromEnv;
}

function providerFromEnv(): Provider {
  const name = env("SMS_PROVIDER").toLowerCase();
  const intl = (phone: string) => `+222${phone}`;

  if (name === "chinguisoft") return chinguisoftProvider(env("CHINGUISOFT_CAMPAIGN_KEY"), env("CHINGUISOFT_CAMPAIGN_TOKEN"));

  if (name === "twilio") {
    const sid = env("TWILIO_ACCOUNT_SID"), token = env("TWILIO_AUTH_TOKEN"), from = env("TWILIO_FROM");
    return {
      name, configured: Boolean(sid && token && from),
      async send(phone, text) {
        const form = new URLSearchParams({ To: intl(phone), Body: text });
        form.set(from.startsWith("MG") ? "MessagingServiceSid" : "From", from);
        const res = await withTimeout(fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
          method: "POST", body: form,
          headers: { Authorization: `Basic ${btoa(`${sid}:${token}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
        }));
        if (!res.ok) return { ok: false, error: await errText(res) };
        const data = await res.json();
        return data.status === "failed" || data.status === "undelivered" ? { ok: false, error: data.error_message ?? data.status } : { ok: true, id: data.sid };
      },
    };
  }

  if (name === "infobip") {
    const base = env("INFOBIP_BASE_URL").replace(/^https?:\/\//, "").replace(/\/$/, ""), key = env("INFOBIP_API_KEY"), from = env("INFOBIP_FROM");
    return {
      name, configured: Boolean(base && key),
      async send(phone, text) {
        const res = await withTimeout(fetch(`https://${base}/sms/2/text/advanced`, {
          method: "POST",
          headers: { Authorization: `App ${key}`, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ messages: [{ destinations: [{ to: `222${phone}` }], text, ...(from ? { from } : {}) }] }),
        }));
        if (!res.ok) return { ok: false, error: await errText(res) };
        const data = await res.json();
        const msg = data.messages?.[0];
        const group = msg?.status?.groupName;
        return group === "REJECTED" || group === "UNDELIVERABLE" ? { ok: false, error: msg?.status?.description ?? group } : { ok: true, id: msg?.messageId };
      },
    };
  }

  if (name === "http") {
    const url = env("SMS_HTTP_URL"), auth = env("SMS_HTTP_AUTH"), tpl = env("SMS_HTTP_BODY"), sender = env("SMS_HTTP_SENDER");
    return {
      name, configured: Boolean(url && tpl),
      async send(phone, text) {
        const esc = (v: string) => JSON.stringify(v).slice(1, -1);
        const body = tpl.replaceAll("{to}", esc(intl(phone))).replaceAll("{to_local}", esc(phone)).replaceAll("{text}", esc(text)).replaceAll("{sender}", esc(sender));
        const res = await withTimeout(fetch(url, {
          method: "POST", body,
          headers: { "Content-Type": "application/json", Accept: "application/json", ...(auth ? { Authorization: auth } : {}) },
        }));
        if (!res.ok) return { ok: false, error: await errText(res) };
        const raw = await res.text();
        let id: string | undefined;
        try { const d = JSON.parse(raw); id = String(d.id ?? d.message_id ?? d.messageId ?? "") || undefined; } catch { /* نص عادي */ }
        return { ok: true, id };
      },
    };
  }

  return { name: name || "none", configured: false, send: async () => ({ ok: false, error: "لم يُضبط مزوّد الرسائل بعد (SMS_PROVIDER)" }) };
}

/* ======================= الإرسال والتسجيل ======================= */
async function deliver(db: SupabaseClient, provider: Provider, row: { id: string; phone: string; body: string; attempts: number }) {
  let result: SendResult;
  try {
    result = provider.configured ? await provider.send(row.phone, row.body) : { ok: false, error: "لم يُضبط مزوّد الرسائل بعد (SMS_PROVIDER)" };
  } catch (err) {
    result = { ok: false, error: (err as Error).message || "خطأ غير معروف" };
  }
  const patch = result.ok
    ? { status: "sent", provider: provider.name, provider_message_id: result.id ?? null, error: null, sent_at: new Date().toISOString(), attempts: row.attempts + 1 }
    : { status: "failed", provider: provider.name, error: result.error.slice(0, 500), attempts: row.attempts + 1 };
  const { error } = await db.from("sms_messages").update(patch).eq("id", row.id);
  if (error) console.error("تعذّر تحديث حالة الرسالة", row.id, error.message);
  return result.ok;
}

/** دفعة تذكيرات الشهر: تحجز الرسائل غير المرسلة بعد (بلا تكرار) ثم ترسلها */
async function runMonth(db: SupabaseClient, provider: Provider, month: string) {
  const { data: claimed, error } = await db.rpc("sms_claim_reminders", { p_month: month, p_limit: BATCH_LIMIT });
  if (error) throw new Error(`تعذّر تجهيز الرسائل: ${error.message}`);
  const rows = (claimed ?? []) as Array<{ id: string; phone: string; body: string; attempts: number }>;
  let sent = 0, failed = 0;
  for (const row of rows) {
    if (await deliver(db, provider, row)) sent++; else failed++;
    await sleep(provider.name === "chinguisoft" ? 400 : 150);
  }
  const done = rows.length < BATCH_LIMIT; // أقل من الحد = لم يبقَ أحد لهذا الشهر
  const summary = { month, claimed: rows.length, sent, failed, provider: provider.name, done, at: new Date().toISOString() };
  await db.from("sms_settings").update({ last_run_at: summary.at, last_run_summary: summary, ...(done ? { last_run_month: month } : {}) }).eq("id", true);
  return summary;
}

/* ======================= رسالة لجميع الأعضاء والمنتسبين ======================= */
type Recipient = { phone: string; name: string; source: "portal" | "association" };
const local8 = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-8);

/** المستلمون: المنتسبون المعتمدون في البوابة + أعضاء موقع الجمعية (بلا تكرار: رسالة واحدة لكل رقم) */
async function loadAudience(db: SupabaseClient, opts: { unpaidMonth?: string } = {}) {
  const seen = new Map<string, Recipient>();
  const { data: members, error } = await db.from("members").select("id, full_name, phone").eq("status", "approved");
  if (error) throw new Error(`تعذّر قراءة المنتسبين: ${error.message}`);
  // للتذكير الشهري: لا نذكّر منتسباً دفع هذا الشهر (دفعة مؤكدة أو قيد التأكيد)
  const paid = new Set<string>();
  if (opts.unpaidMonth) {
    const { data: pays } = await db.from("payments").select("member_id").eq("month", opts.unpaidMonth).in("status", ["confirmed", "pending"]);
    for (const p of pays ?? []) paid.add(String(p.member_id));
  }
  const paidPhones = new Set<string>();
  for (const m of members ?? []) {
    if (paid.has(String(m.id))) { paidPhones.add(local8(m.phone)); continue; }
    const p = local8(m.phone);
    if (validPhone(p) && !seen.has(p)) seen.set(p, { phone: p, name: String(m.full_name ?? "").slice(0, 160), source: "portal" });
  }
  const portal = seen.size;

  let association = 0, assocTotal = 0, assocError: string | null = null, assocLinked = false;
  const { data: cfg } = await db.rpc("assoc_link_config");
  if (cfg?.url && cfg?.key && cfg?.secret) {
    assocLinked = true;
    try {
      const key = String(cfg.key);
      const headers: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
      if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
      const res = await withTimeout(fetch(`${cfg.url}/rest/v1/rpc/portal_member_phones`, { method: "POST", headers, body: JSON.stringify({ p_secret: cfg.secret }) }));
      const text = await res.text();
      if (!res.ok) {
        assocError = /unauthorized|رمز/i.test(text) ? "رمز الربط لا يطابق ما في قاعدة موقع الجمعية"
          : /could not find|PGRST202|does not exist/i.test(text) ? "لم يُنشأ كود الربط في قاعدة موقع الجمعية بعد"
          : `قاعدة موقع الجمعية ردّت بخطأ (${res.status}): ${text.slice(0, 160)}`;
      } else {
        const rows = JSON.parse(text) as Array<{ name: string | null; phone: string | null }>;
        assocTotal = rows.length;
        for (const r of rows) {
          const p = local8(r.phone);
          if (validPhone(p) && !seen.has(p) && !paidPhones.has(p)) { seen.set(p, { phone: p, name: String(r.name ?? "").slice(0, 160), source: "association" }); association++; }
        }
      }
    } catch (e) {
      assocError = `تعذّر الاتصال بقاعدة موقع الجمعية: ${(e as Error).message}`;
    }
  }
  return { list: [...seen.values()], portal, association, assocTotal, assocLinked, assocError };
}

/** إرسال الرسائل المنتظرة في دفعة جماعية (ضمن وقت محدد؛ ما يبقى يُكمَل بزر «متابعة الإرسال») */
async function sendBroadcast(db: SupabaseClient, provider: Provider, id: string) {
  const started = Date.now();
  let sent = 0, failed = 0;
  while (Date.now() - started < 110_000) {
    const { data: rows, error } = await db.from("sms_messages").select("id, phone, body, attempts")
      .eq("broadcast_id", id).eq("kind", "broadcast").eq("status", "pending").limit(50);
    if (error) throw new Error(error.message);
    if (!rows?.length) break;
    for (const row of rows) {
      if (Date.now() - started >= 110_000) break;
      if (await deliver(db, provider, row)) sent++; else failed++;
      await sleep(provider.name === "chinguisoft" ? 400 : 150);
    }
  }
  const { count: remaining } = await db.from("sms_messages").select("id", { count: "exact", head: true })
    .eq("broadcast_id", id).eq("kind", "broadcast").eq("status", "pending");
  if (!remaining) await db.from("sms_broadcasts").update({ status: "done", finished_at: new Date().toISOString() }).eq("id", id);
  return { id, sent, failed, remaining: remaining ?? 0 };
}

/** التذكير الشهري التلقائي لجميع الأعضاء والمنتسبين (auto_scope = all) */
async function runMonthAll(db: SupabaseClient, provider: Provider, month: string, template: string) {
  const { data: existing } = await db.from("sms_broadcasts").select("id, status").eq("auto", true).eq("month", month).maybeSingle();
  let id = existing?.id as string | undefined;
  let total = 0;
  if (!id) {
    const a = await loadAudience(db, { unpaidMonth: month });
    if (a.assocError) console.error("قاعدة موقع الجمعية:", a.assocError); // نرسل لمن نستطيع (المنتسبين) ونسجّل السبب
    const { data: b, error } = await db.from("sms_broadcasts")
      .insert({ total: a.list.length, portal_count: a.portal, association_count: a.association, month, auto: true }).select("id").single();
    if (error) {
      if (error.code === "23505") return { skipped: "دفعة هذا الشهر قيد الإنشاء" };
      throw new Error(error.message);
    }
    id = b.id as string;
    total = a.list.length;
    const rows = a.list.map((r) => ({
      kind: "broadcast", broadcast_id: id, phone: r.phone, network: networkOf(r.phone), recipient_name: r.name || null, source: r.source,
      body: fill(template, r.name || "العضو", month),
    }));
    for (let i = 0; i < rows.length; i += 500) {
      const { error: insErr } = await db.from("sms_messages").insert(rows.slice(i, i + 500));
      if (insErr) throw new Error(`تعذّر تجهيز الرسائل: ${insErr.message}`);
    }
  }
  const r = await sendBroadcast(db, provider, id);
  const summary = { month, scope: "all", total, ...r, provider: provider.name, done: r.remaining === 0, at: new Date().toISOString() };
  await db.from("sms_settings").update({ last_run_at: summary.at, last_run_summary: summary, ...(summary.done ? { last_run_month: month } : {}) }).eq("id", true);
  return summary;
}

/** هل المستخدم صاحب الطلب عضو في اللجنة؟ (من حسابه في قاعدة البيانات) */
async function adminUser(req: Request): Promise<string | null> {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const userDb = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data: user } = await userDb.auth.getUser();
  if (!user?.user) return null;
  const { data: isAdmin } = await userDb.rpc("is_admin");
  return isAdmin === true ? user.user.id : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "طريقة غير مسموحة" }, 405);
  if (!SUPABASE_URL || !SERVICE_KEY) return json({ error: "إعدادات الخادم ناقصة" }, 500);

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* بلا جسم */ }
  const action = String(body.action ?? "");
  const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
  const provider = await loadProvider(db);

  try {
    /* ---------- المهمة المجدولة ---------- */
    if (action === "scheduled") {
      // السرّ يُقارَن داخل قاعدة البيانات (Vault) ولا يظهر في الكود ولا في GitHub
      const { data: okSecret } = await db.rpc("sms_check_cron_secret", { p_secret: req.headers.get("x-cron-secret") ?? "" });
      if (okSecret !== true) return json({ error: "غير مصرّح" }, 401);
      const { data: s } = await db.from("sms_settings").select("*").eq("id", true).single();
      const now = new Date(); // نواكشوط = UTC
      const month = monthOf(now);
      if (!s?.enabled) return json({ skipped: "الإرسال التلقائي معطّل" });
      if (now.getUTCDate() < s.send_day || (now.getUTCDate() === s.send_day && now.getUTCHours() < s.send_hour)) return json({ skipped: "لم يحن موعد الإرسال" });
      if (s.last_run_month === month) return json({ skipped: "أُرسلت تذكيرات هذا الشهر" });
      if (!provider.configured) {
        await db.from("sms_settings").update({ last_run_at: now.toISOString(), last_run_summary: { month, error: "لم يُضبط مزوّد الرسائل بعد", at: now.toISOString() } }).eq("id", true);
        return json({ skipped: "لم يُضبط مزوّد الرسائل بعد" });
      }
      return json(s.auto_scope === "all" ? await runMonthAll(db, provider, month, s.template ?? "") : await runMonth(db, provider, month));
    }

    /* ---------- طلبات لوحة الإدارة (اللجنة فقط) ---------- */
    const userId = await adminUser(req);
    if (!userId) return json({ error: "هذه الخدمة لأعضاء اللجنة فقط" }, 403);

    if (action === "status") {
      const { data: cron } = await db.rpc("sms_cron_status");
      return json({ provider: provider.name, configured: provider.configured, fixedTemplate: provider.name === "chinguisoft", cron: cron ?? null, timezone: TZ, month: monthOf() });
    }

    if (action === "test") {
      const phone = String(body.phone ?? "").replace(/\D/g, "").replace(/^222(?=\d{8}$)/, "");
      if (!validPhone(phone)) return json({ error: "رقم غير صحيح: 8 أرقام تبدأ بـ 2 أو 3 أو 4" }, 400);
      const { data: s } = await db.from("sms_settings").select("template").eq("id", true).single();
      const name = String(body.name ?? "").trim().slice(0, 60) || "المنتسب";
      const text = String(body.text ?? "").trim() ? String(body.text).trim().slice(0, 700) : fill(s?.template ?? "", name, monthOf());
      const { data: row, error } = await db.from("sms_messages")
        .insert({ kind: "test", phone, network: networkOf(phone), body: text, created_by: userId })
        .select("id, phone, body, attempts").single();
      if (error) throw new Error(error.message);
      const ok = await deliver(db, provider, row);
      const { data: saved } = await db.from("sms_messages").select("*").eq("id", row.id).single();
      return json({ ok, message: saved });
    }

    if (action === "run") {
      if (body.confirm !== true) return json({ error: "يلزم تأكيد صريح للإرسال الجماعي" }, 400);
      if (!provider.configured) return json({ error: "لم يُضبط مزوّد الرسائل بعد" }, 400);
      return json(await runMonth(db, provider, monthOf()));
    }

    if (action === "audience") {
      const a = await loadAudience(db);
      const { data: last } = await db.from("sms_broadcasts").select("*").order("created_at", { ascending: false }).limit(1).maybeSingle();
      let lastRemaining = 0;
      if (last && last.status !== "done") {
        const { count } = await db.from("sms_messages").select("id", { count: "exact", head: true }).eq("broadcast_id", last.id).eq("status", "pending");
        lastRemaining = count ?? 0;
      }
      return json({ total: a.list.length, portal: a.portal, association: a.association, assocTotal: a.assocTotal, assocLinked: a.assocLinked, assocError: a.assocError, last, lastRemaining });
    }

    if (action === "broadcast_all") {
      if (body.confirm !== true) return json({ error: "يلزم تأكيد صريح للإرسال الجماعي" }, 400);
      if (!provider.configured) return json({ error: "لم يُضبط مزوّد الرسائل بعد" }, 400);
      const a = await loadAudience(db);
      if (a.assocError && body.ignoreAssocError !== true) return json({ error: a.assocError }, 400);
      if (!a.list.length) return json({ error: "لا يوجد مستلمون" }, 400);
      const { data: s } = await db.from("sms_settings").select("template").eq("id", true).single();
      const { data: b, error: bErr } = await db.from("sms_broadcasts")
        .insert({ total: a.list.length, portal_count: a.portal, association_count: a.association, created_by: userId }).select("id").single();
      if (bErr) throw new Error(bErr.message);
      const rows = a.list.map((r) => ({
        kind: "broadcast", broadcast_id: b.id, phone: r.phone, network: networkOf(r.phone), recipient_name: r.name || null, source: r.source,
        body: fill(s?.template ?? "", r.name || "العضو", monthOf()), created_by: userId,
      }));
      for (let i = 0; i < rows.length; i += 500) {
        const { error } = await db.from("sms_messages").insert(rows.slice(i, i + 500));
        if (error) throw new Error(`تعذّر تجهيز الرسائل: ${error.message}`);
      }
      return json({ total: rows.length, ...(await sendBroadcast(db, provider, b.id)) });
    }

    if (action === "resume_broadcast") {
      if (!provider.configured) return json({ error: "لم يُضبط مزوّد الرسائل بعد" }, 400);
      const id = String(body.id ?? "");
      if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: "دفعة غير صحيحة" }, 400);
      return json(await sendBroadcast(db, provider, id));
    }

    if (action === "retry") {
      const id = String(body.id ?? "");
      const { data: row } = await db.from("sms_messages").select("id, phone, body, attempts, status").eq("id", id).maybeSingle();
      if (!row) return json({ error: "الرسالة غير موجودة" }, 404);
      if (row.status === "sent") return json({ error: "أُرسلت هذه الرسالة من قبل" }, 400);
      const ok = await deliver(db, provider, row);
      return json({ ok });
    }

    return json({ error: "طلب غير معروف" }, 400);
  } catch (err) {
    console.error(err);
    return json({ error: (err as Error).message || "خطأ في الخادم" }, 500);
  }
});

/**
 * يطبّق ملفات SQL المذكورة في supabase/apply-next.txt على مشروع البوابة عبر Supabase Management API.
 * التوكن من سرّ GitHub (SUPABASE_ACCESS_TOKEN) ولا يُطبع أبداً.
 */
import { readFileSync } from "node:fs";

const REF = "ddgqbyktpkrgewxrnrdf";
const token = (process.env.SUPABASE_ACCESS_TOKEN ?? "").trim();
const fail = (m) => { console.error(`❌ ${m}`); process.exit(1); };
if (!token) fail("أضف SUPABASE_ACCESS_TOKEN في أسرار GitHub.");

const files = readFileSync("supabase/apply-next.txt", "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
if (!files.length) { console.log("ℹ️ لا توجد ملفات للتطبيق."); process.exit(0); }

const api = (path, body) => fetch(`https://api.supabase.com/v1/projects/${REF}${path}`, {
  method: body ? "POST" : "GET",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: body ? JSON.stringify(body) : undefined,
});

const probe = await api("");
if (probe.status === 401) fail("التوكن غير صحيح أو منتهي.");
if (probe.status === 403 || probe.status === 404) fail("هذا التوكن من حساب Supabase لا يملك مشروع البوابة (ddgqbyk…). أنشئه من الحساب الذي فيه المشروع.");
if (!probe.ok) fail(`Supabase ردّ بخطأ ${probe.status}`);
console.log(`✅ تم الاتصال بمشروع: ${(await probe.json()).name ?? REF}`);

for (const f of files) {
  if (!/^supabase\/migrations\/[\w.-]+\.sql$/.test(f)) fail(`مسار غير مسموح: ${f}`);
  const res = await api("/database/query", { query: readFileSync(f, "utf8") });
  const text = await res.text();
  if (!res.ok) fail(`${f}: ${text.slice(0, 400)}`);
  console.log(`✅ طُبّق: ${f}`);
}
console.log("🏁 انتهى.");

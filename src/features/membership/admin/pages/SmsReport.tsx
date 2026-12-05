/**
 * «تقرير الإرسال»: من وصلته الرسالة ومن لم تصله، لكل إرسال (رسالة للجميع أو تذكيرات شهر).
 * يقرأ سجل الرسائل (للجنة فقط عبر RLS)، ويسمح بإعادة إرسال الفاشلة وتنزيل التقرير.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useToast } from "../../../../shared/toast";
import { supabase, errorMessage } from "../../services/supabase";
import { monthLabel } from "../../lib/format";
import { Badge, Button, Card, Empty } from "../../ui";

interface Row {
  id: string;
  kind: "reminder" | "test" | "broadcast";
  member_id: string | null;
  recipient_name: string | null;
  source: "portal" | "association" | null;
  month: string | null;
  phone: string;
  network: string | null;
  status: "pending" | "sent" | "failed";
  error: string | null;
  attempts: number;
  created_at: string;
  sent_at: string | null;
}
interface Broadcast { id: string; total: number; created_at: string; status: string; month?: string | null; auto?: boolean; purpose?: string | null }
type Batch = { key: string; label: string; filter: { broadcast_id?: string; month?: string } };

const STATUS = {
  sent: { label: "وصلت ✓", tone: "ok" as const },
  failed: { label: "لم تصل ✗", tone: "bad" as const },
  pending: { label: "قيد الانتظار", tone: "warn" as const },
};
const NETWORK: Record<string, string> = { Chinguitel: "شنقيتل", Mattel: "ماتل", Mauritel: "موريتل" };
const SOURCE: Record<string, string> = { portal: "منتسب البوابة", association: "عضو موقع الجمعية" };
const dateTime = (iso: string) => new Date(iso).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });

export function SmsReport({ memberName, onRetry }: {
  memberName: (id: string | null) => string | undefined;
  onRetry: (id: string) => Promise<{ ok: boolean }>;
}) {
  const toast = useToast();
  const [batches, setBatches] = useState<Batch[]>([]);
  const [batch, setBatch] = useState<string>("");
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<"" | Row["status"]>("");
  const [q, setQ] = useState("");
  const [retrying, setRetrying] = useState<{ done: number; total: number } | null>(null);

  // قائمة عمليات الإرسال: الرسائل للجميع + تذكيرات كل شهر
  const loadBatches = useCallback(async () => {
    const [b, m] = await Promise.all([
      supabase.from("sms_broadcasts").select("*").order("created_at", { ascending: false }).limit(30),
      supabase.from("sms_messages").select("month").eq("kind", "reminder").not("month", "is", null).order("month", { ascending: false }).limit(1000),
    ]);
    const list: Batch[] = [];
    for (const x of (b.data ?? []) as Broadcast[]) {
      list.push({ key: `b:${x.id}`, label: `${x.purpose === "payment" ? "رسالة دفع (لمن لم يدفع)" : "رسالة للجميع"} — ${dateTime(x.created_at)} (${x.total})${x.auto ? " · تلقائية" : ""}`, filter: { broadcast_id: x.id } });
    }
    const months = [...new Set(((m.data ?? []) as Array<{ month: string }>).map((r) => r.month))];
    for (const mo of months) list.push({ key: `m:${mo}`, label: `تذكيرات ${monthLabel(mo)}`, filter: { month: mo } });
    setBatches(list);
    setBatch((cur) => cur || list[0]?.key || "");
  }, []);

  const loadRows = useCallback(async () => {
    const sel = batches.find((x) => x.key === batch);
    if (!sel) { setRows([]); return; }
    setLoading(true);
    try {
      const all: Row[] = [];
      for (let from = 0; from < 10000; from += 1000) {
        let query = supabase.from("sms_messages")
          .select("id, kind, member_id, recipient_name, source, month, phone, network, status, error, attempts, created_at, sent_at")
          .order("created_at", { ascending: true }).range(from, from + 999);
        query = sel.filter.broadcast_id ? query.eq("broadcast_id", sel.filter.broadcast_id) : query.eq("kind", "reminder").eq("month", sel.filter.month!);
        const { data, error } = await query;
        if (error) throw error;
        all.push(...((data ?? []) as Row[]));
        if (!data || data.length < 1000) break;
      }
      setRows(all);
    } catch (err) {
      toast(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [batch, batches, toast]);

  useEffect(() => { void loadBatches(); }, [loadBatches]);
  useEffect(() => { void loadRows(); }, [loadRows]);

  const nameOf = useCallback((r: Row) => memberName(r.member_id) ?? r.recipient_name ?? "—", [memberName]);
  const counts = useMemo(() => ({
    all: rows.length,
    sent: rows.filter((r) => r.status === "sent").length,
    failed: rows.filter((r) => r.status === "failed").length,
    pending: rows.filter((r) => r.status === "pending").length,
  }), [rows]);
  const shown = useMemo(() => {
    const n = q.trim().toLowerCase().replace(/\s+/g, "");
    return rows.filter((r) => (!filter || r.status === filter) && (!n || r.phone.includes(n) || nameOf(r).toLowerCase().replace(/\s+/g, "").includes(n)));
  }, [rows, filter, q, nameOf]);
  // أسباب الفشل الأكثر تكراراً
  const reasons = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of rows) if (r.status === "failed") {
      const key = (r.error ?? "سبب غير معروف").replace(/ — .*$/, "").slice(0, 120);
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  }, [rows]);

  const retryAll = async () => {
    const failed = rows.filter((r) => r.status === "failed");
    if (!failed.length) return;
    if (!window.confirm(`إعادة إرسال ${failed.length} رسالة لم تصل؟`)) return;
    setRetrying({ done: 0, total: failed.length });
    let ok = 0;
    for (let i = 0; i < failed.length; i++) {
      try { if ((await onRetry(failed[i].id)).ok) ok++; } catch { /* نكمل */ }
      setRetrying({ done: i + 1, total: failed.length });
    }
    setRetrying(null);
    toast(`وصلت ${ok} من ${failed.length} في إعادة الإرسال`);
    await loadRows();
  };

  const exportCsv = () => {
    const head = ["الاسم", "الهاتف", "المصدر", "الشبكة", "الحالة", "السبب", "الوقت"];
    const lines = shown.map((r) => [nameOf(r), r.phone, r.source ? SOURCE[r.source] : r.member_id ? SOURCE.portal : "", r.network ? NETWORK[r.network] ?? r.network : "",
      STATUS[r.status].label, r.error ?? "", dateTime(r.sent_at ?? r.created_at)]);
    const csv = "﻿" + [head, ...lines].map((l) => l.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `sms-report-${new Date().toISOString().slice(0, 10)}.csv` });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  };

  return (
    <Card title="تقرير الإرسال: من وصلته الرسالة ومن لم تصله" actions={<Button small variant="ghost" icon="retry" disabled={loading} onClick={() => { void loadBatches(); void loadRows(); }}>تحديث</Button>}>
      {batches.length === 0 ? <Empty icon="inbox" title="لا توجد عمليات إرسال بعد" /> : (
        <>
          <div className="ad-toolbar">
            <select value={batch} onChange={(e) => { setBatch(e.target.value); setFilter(""); setQ(""); }} aria-label="اختر عملية الإرسال" className="sr-select">
              {batches.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}
            </select>
          </div>

          <div className="sr-stats">
            {([["", "الكل", counts.all, ""], ["sent", "وصلت", counts.sent, "is-ok"], ["failed", "لم تصل", counts.failed, "is-bad"], ["pending", "قيد الانتظار", counts.pending, "is-warn"]] as const).map(([v, label, n, cls]) => (
              <button key={v || "all"} type="button" className={`sr-stat ${cls}${filter === v ? " is-active" : ""}`} onClick={() => setFilter(v)}>
                <strong className="num">{n}</strong><span>{label}</span>
                {v && counts.all > 0 && <small className="num">{Math.round((n / counts.all) * 100)}%</small>}
              </button>
            ))}
          </div>

          {reasons.length > 0 && (
            <div className="sr-reasons">
              <b>أسباب عدم الوصول:</b>
              <ul>{reasons.map(([r, n]) => <li key={r}><span className="num">{n}</span> — {r}</li>)}</ul>
            </div>
          )}

          <div className="ad-toolbar ad-mt">
            <input className="ad-search-input sr-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="🔍 ابحث بالاسم أو الرقم" />
            {counts.failed > 0 && (
              <Button variant="pink" icon="retry" disabled={!!retrying} onClick={() => void retryAll()}>
                {retrying ? `جارٍ إعادة الإرسال ${retrying.done}/${retrying.total}` : `إعادة إرسال التي لم تصل (${counts.failed})`}
              </Button>
            )}
            <Button variant="ghost" icon="download" disabled={!shown.length} onClick={exportCsv}>تنزيل التقرير (Excel)</Button>
          </div>

          {loading ? <div className="app-message" aria-busy="true"><span className="app-spinner" aria-hidden="true" /></div>
            : shown.length === 0 ? <Empty icon="inbox" title="لا توجد أرقام في هذا التصنيف" /> : (
            <div className="ui-table-wrap">
              <table className="ui-table">
                <thead><tr><th>الاسم</th><th>الهاتف</th><th>المصدر</th><th>الشبكة</th><th>الحالة</th><th>السبب</th><th /></tr></thead>
                <tbody>
                  {shown.slice(0, 500).map((r) => (
                    <tr key={r.id}>
                      <td>{nameOf(r)}</td>
                      <td className="num" dir="ltr">{r.phone}</td>
                      <td className="ad-small">{r.source ? SOURCE[r.source] : r.member_id ? SOURCE.portal : "—"}</td>
                      <td className="ad-small">{r.network ? NETWORK[r.network] ?? r.network : "—"}</td>
                      <td><Badge tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Badge>{r.attempts > 1 && <span className="ad-muted ad-small num"> ×{r.attempts}</span>}</td>
                      <td className="ad-muted ad-small">{r.error ?? ""}</td>
                      <td>{r.status !== "sent" && <Button small variant="ghost" icon="retry" onClick={async () => { const res = await onRetry(r.id); toast(res.ok ? "وصلت ✓" : "لم تصل مرة أخرى"); await loadRows(); }}>إعادة</Button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {shown.length > 500 && <p className="ad-muted ad-small">يُعرض أول 500 رقم؛ نزّل التقرير لرؤية الجميع.</p>}
          <p className="ad-muted ad-small">«وصلت» تعني أن شركة الرسائل (Chinguisoft) قبلت الرسالة وأرسلتها إلى الشبكة. «لم تصل» مع السبب، ويمكن إعادة إرسالها.</p>
        </>
      )}
    </Card>
  );
}

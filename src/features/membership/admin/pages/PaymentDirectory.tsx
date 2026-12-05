/**
 * «الأعضاء والدفع»: كل الأعضاء والمنتسبين (بوابة الانتساب + موقع الجمعية) في قائمة واحدة لكل شهر.
 * اللجنة تضع «دفع ✓» لمن دفع، وتعيد إرسال رسالة الدفع لمن لم يدفع.
 * القراءة والكتابة عبر دوال آمنة في قاعدة البيانات (للجنة فقط)، والإرسال عبر دالة SMS على الخادم.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useToast } from "../../../../shared/toast";
import { supabase, errorMessage } from "../../services/supabase";
import { currentMonth, lastMonths, monthLabel } from "../../lib/format";
import { Badge, Button, Card, Empty } from "../../ui";
import { callServer } from "./SmsAdmin";
import { loadDirectoryLite, markPaidLite, readRegistry, removeAddedMember, type Person } from "./paymentDirectoryLite";
import { AddMemberModal } from "./AddMemberModal";

const paidOf = (p: Person) => p.portal_paid || p.marked;
const SOURCE = { portal: "بوابة الانتساب", association: "موقع الجمعية", added: "عضو مُضاف" } as const;
const SMS = { sent: { label: "وصلت ✓", tone: "ok" }, failed: { label: "لم تصل ✗", tone: "bad" }, pending: { label: "قيد الإرسال", tone: "warn" } } as const;

export function PaymentDirectory() {
  const toast = useToast();
  const [month, setMonth] = useState(currentMonth());
  const [people, setPeople] = useState<Person[]>([]);
  const [loading, setLoading] = useState(false);
  const [missing, setMissing] = useState(false);
  const [filter, setFilter] = useState<"" | "paid" | "unpaid">("");
  const [source, setSource] = useState<"" | Person["source"]>("");
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<Person | "new" | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data, error } = await supabase.rpc("sms_payment_directory", { p_month: month });
      if (error) {
        if (!/sms_payment_directory|PGRST202|could not find/i.test(error.message)) throw error;
        // دوال قاعدة البيانات غير مفعّلة: نستعمل الطريقة التي لا تحتاج أي تعديل
        setMissing(true);
        setPeople(await loadDirectoryLite(month));
        return;
      }
      setMissing(false);
      const list = (data ?? []) as Person[];
      const known = new Set(list.map((x) => x.phone));
      const reg = await readRegistry().catch(() => ({ list: [] as Array<{ n: string; p: string }> }));
      for (const r of reg.list) if (!known.has(r.p)) list.push({ phone: r.p, name: r.n, source: "added", portal_paid: false, marked: false, marked_at: null, sms_status: null, sms_at: null });
      setPeople(list);
    } catch (err) {
      toast(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [month, toast]);
  useEffect(() => { setPicked(new Set()); void load(); }, [load]);
  useEffect(() => { const h = () => void load(); window.addEventListener("awn:paydir-reload", h); return () => window.removeEventListener("awn:paydir-reload", h); }, [load]);

  const counts = useMemo(() => {
    const paid = people.filter(paidOf).length;
    return { all: people.length, paid, unpaid: people.length - paid };
  }, [people]);

  const shown = useMemo(() => {
    const n = q.trim().toLowerCase().replace(/\s+/g, "");
    return people.filter((p) =>
      (!filter || (filter === "paid") === paidOf(p)) &&
      (!source || p.source === source) &&
      (!n || p.phone.includes(n) || (p.name ?? "").toLowerCase().replace(/\s+/g, "").includes(n)));
  }, [people, filter, source, q]);

  const pickedList = useMemo(() => people.filter((p) => picked.has(p.phone)), [people, picked]);
  const pickedUnpaid = pickedList.filter((p) => !paidOf(p));
  const pickedMarkable = pickedList.filter((p) => !p.portal_paid);
  const togglePick = (phone: string) => setPicked((s) => { const x = new Set(s); if (x.has(phone)) x.delete(phone); else x.add(phone); return x; });
  const allShownPicked = shown.length > 0 && shown.every((p) => picked.has(p.phone));
  const pickAllShown = () => setPicked((s) => {
    const x = new Set(s);
    if (allShownPicked) shown.forEach((p) => x.delete(p.phone)); else shown.forEach((p) => x.add(p.phone));
    return x;
  });

  const mark = async (phones: string[], paid: boolean) => {
    if (!phones.length) return;
    setBusy(paid ? "mark" : "unmark");
    try {
      if (missing) await markPaidLite(month, phones, paid);
      else {
        const { error } = await supabase.rpc("sms_mark_paid", { p_phones: phones, p_month: month, p_paid: paid });
        if (error) throw error;
      }
      toast(paid ? `تم تأكيد الدفع لـ ${phones.length}` : `أُزيل تأكيد الدفع عن ${phones.length}`);
      setPeople((list) => list.map((p) => phones.includes(p.phone) ? { ...p, marked: paid, marked_at: paid ? new Date().toISOString() : null } : p));
      setPicked(new Set());
    } catch (err) {
      toast(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const remind = async (targets: Person[]) => {
    const phones = targets.filter((p) => !paidOf(p)).map((p) => p.phone);
    if (!phones.length) { toast("كل المختارين دفعوا، لا حاجة للرسالة"); return; }
    if (!window.confirm(`إرسال رسالة الدفع (${monthLabel(month)}) إلى ${phones.length} رقم لم يدفع؟`)) return;
    setBusy(`0/${phones.length}`);
    try {
      let sent = 0, failed = 0, remaining = 0;
      if (missing) {
        // رسالة لكل رقم عبر دالة SMS الموجودة
        for (const ph of phones) {
          const who = people.find((x) => x.phone === ph);
          try { const r = await callServer<{ ok: boolean }>({ action: "test", phone: ph, name: who?.name ?? "" }); if (r.ok) sent++; else failed++; }
          catch { failed++; }
          setBusy(`${sent + failed}/${phones.length}`);
        }
      } else {
        const { data: id, error } = await supabase.rpc("sms_queue_payment_reminder", { p_phones: phones, p_month: month });
        if (error) throw error;
        remaining = phones.length;
        for (let i = 0; remaining > 0 && i < 40; i++) {
          const r = await callServer<{ sent: number; failed: number; remaining: number }>({ action: "resume_broadcast", id });
          sent += r.sent; failed += r.failed; remaining = r.remaining;
          setBusy(`${sent + failed}/${phones.length}`);
        }
      }
      toast(`وصلت ${sent}${failed ? `، لم تصل ${failed}` : ""}${remaining ? `، بقي ${remaining}` : ""}`);
      setPicked(new Set());
      await load();
    } catch (err) {
      toast(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const exportCsv = () => {
    const head = ["الاسم", "الهاتف", "المصدر", "الدفع", "آخر رسالة"];
    const lines = shown.map((p) => [p.name ?? "", p.phone, SOURCE[p.source], paidOf(p) ? "دفع" : "لم يدفع", p.sms_status ? SMS[p.sms_status].label : ""]);
    const csv = "﻿" + [head, ...lines].map((l) => l.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `members-payments-${month}.csv` });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  };

  return (
    <Card title="الأعضاء والدفع: بوابة الانتساب + موقع الجمعية"
      actions={<Button small variant="ghost" icon="retry" disabled={loading} onClick={() => void load()}>تحديث</Button>}>
      <div className="ad-toolbar">
        <select className="sr-select" value={month} onChange={(e) => setMonth(e.target.value)} aria-label="الشهر">
          {lastMonths(12).reverse().map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
        </select>
        <select className="sr-select" value={source} onChange={(e) => setSource(e.target.value as typeof source)} aria-label="المصدر">
          <option value="">كل المصادر</option>
          <option value="portal">بوابة الانتساب</option>
          <option value="association">موقع الجمعية</option>
          <option value="added">أعضاء مُضافون</option>
        </select>
      </div>

      <div className="sr-stats pd-stats">
        {([["", "الكل", counts.all, ""], ["paid", "دفعوا", counts.paid, "is-ok"], ["unpaid", "لم يدفعوا", counts.unpaid, "is-bad"]] as const).map(([v, label, n, cls]) => (
          <button key={v || "all"} type="button" className={`sr-stat ${cls}${filter === v ? " is-active" : ""}`} onClick={() => setFilter(v)}>
            <strong className="num">{n}</strong><span>{label}</span>
            {v && counts.all > 0 && <small className="num">{Math.round((n / counts.all) * 100)}%</small>}
          </button>
        ))}
      </div>

      <div className="ad-toolbar ad-mt">
        <input className="ad-search-input sr-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="🔍 ابحث بالاسم أو الرقم" />
        {counts.unpaid > 0 && !picked.size && (
          <Button variant="pink" icon="phone" disabled={!!busy} onClick={() => void remind(people.filter((p) => !paidOf(p) && (!source || p.source === source)))}>
            {busy && busy.includes("/") ? `جارٍ الإرسال ${busy}` : `رسالة دفع لكل من لم يدفع (${people.filter((p) => !paidOf(p) && (!source || p.source === source)).length})`}
          </Button>
        )}
        <Button variant="ghost" icon="plus" onClick={() => setEditing("new")}>إضافة عضو</Button>
        <Button variant="ghost" icon="download" disabled={!shown.length} onClick={exportCsv}>تنزيل (Excel)</Button>
      </div>
      {editing && <AddMemberModal member={editing === "new" ? undefined : { n: editing.name ?? "", p: editing.phone }} onClose={(saved) => { setEditing(null); if (saved) void load(); }} />}

      {picked.size > 0 && (
        <div className="pd-bulk">
          <b>المحدَّدون: <span className="num">{picked.size}</span></b>
          <Button small icon="check" disabled={!!busy || !pickedMarkable.some((p) => !p.marked)} onClick={() => void mark(pickedMarkable.filter((p) => !p.marked).map((p) => p.phone), true)}>تأكيد الدفع</Button>
          <Button small variant="pink" icon="phone" disabled={!!busy || !pickedUnpaid.length} onClick={() => void remind(pickedUnpaid)}>
            {busy && busy.includes("/") ? `جارٍ الإرسال ${busy}` : `إرسال رسالة دفع (${pickedUnpaid.length})`}
          </Button>
          <Button small variant="ghost" disabled={!!busy || !pickedMarkable.some((p) => p.marked)} onClick={() => void mark(pickedMarkable.filter((p) => p.marked).map((p) => p.phone), false)}>إلغاء تأكيد الدفع</Button>
          <Button small variant="ghost" icon="close" onClick={() => setPicked(new Set())}>إلغاء التحديد</Button>
        </div>
      )}

      {loading ? <div className="app-message" aria-busy="true"><span className="app-spinner" aria-hidden="true" /></div>
        : shown.length === 0 ? <Empty icon="users" title="لا توجد أرقام في هذا التصنيف" /> : (
        <div className="ui-table-wrap">
          <table className="ui-table pd-table">
            <thead>
              <tr>
                <th><input type="checkbox" checked={allShownPicked} onChange={pickAllShown} aria-label="تحديد الكل" /></th>
                <th>الاسم</th><th>الهاتف</th><th>المصدر</th><th>الدفع ({monthLabel(month)})</th><th>آخر رسالة</th><th />
              </tr>
            </thead>
            <tbody>
              {shown.slice(0, 600).map((p) => (
                <tr key={p.phone} className={paidOf(p) ? "pd-paid" : undefined}>
                  <td className="pd-pick"><input type="checkbox" checked={picked.has(p.phone)} onChange={() => togglePick(p.phone)} aria-label={`تحديد ${p.name ?? p.phone}`} /></td>
                  <td className="pd-name">{p.name || "—"}</td>
                  <td className="num pd-phone" dir="ltr">{p.phone}</td>
                  <td className="ad-small pd-src">{SOURCE[p.source]}</td>
                  <td className="pd-pay">
                    {p.portal_paid ? <Badge tone="ok">دفع ✓ (البوابة)</Badge>
                      : p.marked ? <Badge tone="ok">دفع ✓</Badge>
                      : <Badge tone="bad">لم يدفع</Badge>}
                  </td>
                  <td className="pd-sms">{p.sms_status ? <Badge tone={SMS[p.sms_status].tone}>{SMS[p.sms_status].label}</Badge> : <span className="ad-muted ad-small">—</span>}</td>
                  <td className="pd-actions">
                    {!p.portal_paid && (p.marked
                      ? <Button small variant="ghost" disabled={!!busy} onClick={() => void mark([p.phone], false)}>إلغاء الدفع</Button>
                      : <Button small icon="check" disabled={!!busy} onClick={() => void mark([p.phone], true)}>دفع</Button>)}
                    {!paidOf(p) && <Button small variant="ghost" icon="phone" disabled={!!busy} onClick={() => void remind([p])}>رسالة</Button>}
                    {p.source === "added" && <Button small variant="ghost" icon="edit" disabled={!!busy} onClick={() => setEditing(p)}>تعديل</Button>}
                    {p.source === "added" && <Button small variant="ghost" icon="close" disabled={!!busy} onClick={async () => {
                      if (!window.confirm(`حذف العضو ${p.name ?? p.phone} من القائمة؟`)) return;
                      try { await removeAddedMember(p.phone); toast("تم الحذف"); await load(); } catch (err) { toast(errorMessage(err)); }
                    }}>حذف</Button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {shown.length > 600 && <p className="ad-muted ad-small">يُعرض أول 600 رقم؛ استعمل البحث أو نزّل القائمة.</p>}
      <p className="ad-muted ad-small">
        منتسبو البوابة يظهرون «دفع» تلقائياً عند تأكيد دفعهم في «الانتساب الشهري». أعضاء موقع الجمعية تضع لهم «دفع» من هنا.
        رسالة الدفع لا تُرسل أبداً لمن عليه «دفع ✓».
      </p>
    </Card>
  );
}

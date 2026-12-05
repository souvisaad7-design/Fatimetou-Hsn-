/**
 * «الأعضاء»: لائحة أعضاء الجمعية (غير منتسبي البوابة):
 *  - الأعضاء الذين تضيفهم اللجنة من «إضافة عضو» (تعديل وحذف)
 *  - أعضاء موقع الجمعية (من قائمة آخر «رسالة للجميع»)
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useToast } from "../../../../shared/toast";
import { errorMessage } from "../../services/supabase";
import { Badge, Button, Card, Empty } from "../../ui";
import { readRegistry, removeAddedMember, loadDirectoryLite, type AddedMember, type Person } from "./paymentDirectoryLite";
import { AddMemberModal } from "./AddMemberModal";

type Row = { phone: string; name: string; kind: "added" | "association"; nni?: string; note?: string; at?: string };
const dateOnly = (iso?: string) => (iso ? new Date(iso).toLocaleDateString("fr-FR") : "");

export function AssocMembers() {
  const toast = useToast();
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"" | Row["kind"]>("");
  const [editing, setEditing] = useState<{ n: string; p: string } | "new" | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [reg, all] = await Promise.all([readRegistry(), loadDirectoryLite(new Date().toISOString().slice(0, 7)).catch(() => [] as Person[])]);
      const added: Row[] = reg.list.map((m: AddedMember) => ({ phone: m.p, name: m.n, kind: "added", nni: m.nni, note: m.note, at: m.at }));
      const seen = new Set(added.map((r) => r.phone));
      const assoc: Row[] = all.filter((p) => p.source === "association" && !seen.has(p.phone)).map((p) => ({ phone: p.phone, name: p.name ?? "", kind: "association" }));
      setRows([...added.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "")), ...assoc]);
    } catch (err) {
      toast(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [toast]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { const h = () => void load(); window.addEventListener("awn:paydir-reload", h); return () => window.removeEventListener("awn:paydir-reload", h); }, [load]);

  const counts = useMemo(() => ({ all: rows.length, added: rows.filter((r) => r.kind === "added").length, association: rows.filter((r) => r.kind === "association").length }), [rows]);
  const shown = useMemo(() => {
    const n = q.trim().toLowerCase().replace(/\s+/g, "");
    return rows.filter((r) => (!kind || r.kind === kind) && (!n || r.phone.includes(n) || r.name.toLowerCase().replace(/\s+/g, "").includes(n) || (r.nni ?? "").includes(n)));
  }, [rows, q, kind]);

  const exportCsv = () => {
    const head = ["الاسم", "الهاتف", "النوع", "الرقم الوطني", "ملاحظات", "تاريخ الإضافة"];
    const lines = shown.map((r) => [r.name, r.phone, r.kind === "added" ? "عضو مُضاف" : "موقع الجمعية", r.nni ?? "", r.note ?? "", dateOnly(r.at)]);
    const csv = "﻿" + [head, ...lines].map((l) => l.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `members-${new Date().toISOString().slice(0, 10)}.csv` });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  };

  return (
    <Card title="لائحة الأعضاء" actions={<Button small variant="ghost" icon="retry" disabled={loading} onClick={() => void load()}>تحديث</Button>}>
      <div className="sr-stats pd-stats">
        {([["", "كل الأعضاء", counts.all], ["added", "أُضيفوا من اللوحة", counts.added], ["association", "من موقع الجمعية", counts.association]] as const).map(([v, label, n]) => (
          <button key={v || "all"} type="button" className={`sr-stat${kind === v ? " is-active" : ""}`} onClick={() => setKind(v)}>
            <strong className="num">{n}</strong><span>{label}</span>
          </button>
        ))}
      </div>

      <div className="ad-toolbar ad-mt">
        <input className="ad-search-input sr-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="🔍 ابحث بالاسم أو الرقم" />
        <Button icon="plus" onClick={() => setEditing("new")}>إضافة عضو</Button>
        <Button variant="ghost" icon="download" disabled={!shown.length} onClick={exportCsv}>تنزيل (Excel)</Button>
      </div>
      {editing && <AddMemberModal member={editing === "new" ? undefined : editing} onClose={(saved) => { setEditing(null); if (saved) void load(); }} />}

      {loading ? <div className="app-message" aria-busy="true"><span className="app-spinner" aria-hidden="true" /></div>
        : shown.length === 0 ? <Empty icon="users" title={rows.length ? "لا توجد نتائج" : "لا يوجد أعضاء بعد — اضغط «إضافة عضو»"} /> : (
        <div className="ui-table-wrap">
          <table className="ui-table pd-table am-table">
            <thead><tr><th>الاسم</th><th>الهاتف</th><th>النوع</th><th>ملاحظات</th><th /></tr></thead>
            <tbody>
              {shown.slice(0, 800).map((r) => (
                <tr key={r.phone}>
                  <td className="pd-name">{r.name || "—"}{r.nni && <small className="ad-muted num"> · {r.nni}</small>}</td>
                  <td className="num pd-phone" dir="ltr"><a href={`tel:+222${r.phone}`}>{r.phone}</a></td>
                  <td className="pd-pay">{r.kind === "added" ? <Badge tone="brand">عضو مُضاف</Badge> : <Badge>موقع الجمعية</Badge>}</td>
                  <td className="ad-muted ad-small pd-src">{[r.note, r.at && `أُضيف ${dateOnly(r.at)}`].filter(Boolean).join(" · ")}</td>
                  <td className="pd-actions">
                    {r.kind === "added" && <>
                      <Button small variant="ghost" icon="edit" onClick={() => setEditing({ n: r.name, p: r.phone })}>تعديل</Button>
                      <Button small variant="ghost" icon="close" onClick={async () => {
                        if (!window.confirm(`حذف العضو ${r.name || r.phone}؟`)) return;
                        try { await removeAddedMember(r.phone); toast("تم الحذف"); await load(); } catch (err) { toast(errorMessage(err)); }
                      }}>حذف</Button>
                    </>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="ad-muted ad-small">الدفع ورسائل التذكير لكل الأعضاء في صفحة «الأعضاء والدفع». أعضاء موقع الجمعية يُعدَّلون من موقع الجمعية نفسه.</p>
    </Card>
  );
}

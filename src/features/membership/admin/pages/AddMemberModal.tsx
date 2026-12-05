/** «إضافة عضو» (عضو في الجمعية، غير منتسب البوابة): الاسم والهاتف، ويظهر في «الأعضاء والدفع» وتصله الرسائل */
import { useState, type FormEvent } from "react";
import { useToast } from "../../../../shared/toast";
import { useDb } from "../../hooks/useDb";
import { validateName, validateNni, validatePhone } from "../../lib/validation";
import { Button, Field, Modal } from "../../ui";
import { readRegistry, saveAddedMember, type AddedMember } from "./paymentDirectoryLite";

export function AddMemberModal({ member, onClose }: { member?: { n: string; p: string }; onClose: (saved: boolean) => void }) {
  const db = useDb();
  const toast = useToast();
  const [f, setF] = useState({ n: member?.n ?? "", p: member?.p ?? "", nni: "", note: "" });
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const [saving, setSaving] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((v) => ({ ...v, [k]: e.target.value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const phone = f.p.replace(/\D/g, "").replace(/^222(?=\d{8}$)/, "");
    const errs = { n: validateName(f.n), p: validatePhone(phone), nni: f.nni ? validateNni(f.nni) : null };
    const portal = db.members.find((m) => m.phone === phone && m.status !== "rejected");
    if (!errs.p && portal) errs.p = `هذا الرقم مسجّل كمنتسب في البوابة (${portal.fullName})`;
    setErrors(errs);
    if (Object.values(errs).some(Boolean)) return;
    setSaving(true);
    try {
      await saveAddedMember({ n: f.n, p: phone, nni: f.nni || undefined, note: f.note || undefined } as Omit<AddedMember, "at">, member?.p);
      toast(member ? "تم حفظ التعديل" : `تمت إضافة العضو ${f.n.trim()}`);
      onClose(true);
    } catch (err) {
      setErrors({ n: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  // ملء الرقم الوطني والملاحظة عند التعديل
  useState(() => {
    if (member) void readRegistry().then((r) => { const x = r.list.find((m) => m.p === member.p); if (x) setF((v) => ({ ...v, nni: x.nni ?? "", note: x.note ?? "" })); }).catch(() => {});
  });

  return (
    <Modal title={member ? `تعديل: ${member.n || member.p}` : "إضافة عضو"} onClose={() => onClose(false)}>
      <form className="ui-form" onSubmit={submit} noValidate>
        <Field label="الاسم الكامل" error={errors.n} full>{(id, d) => <input id={id} aria-describedby={d} value={f.n} onChange={set("n")} />}</Field>
        <Field label="الهاتف" error={errors.p}>{(id, d) => <input id={id} aria-describedby={d} value={f.p} onChange={set("p")} inputMode="tel" dir="ltr" />}</Field>
        <Field label="الرقم الوطني" optional error={errors.nni}>{(id, d) => <input id={id} aria-describedby={d} value={f.nni} onChange={set("nni")} inputMode="numeric" dir="ltr" />}</Field>
        <Field label="ملاحظات" optional full>{(id) => <textarea id={id} value={f.note} onChange={set("note")} />}</Field>
        <p className="ad-muted ad-small ui-field--full">يظهر العضو في «الأعضاء والدفع»، وتصله الرسالة الشهرية ورسائل الدفع.</p>
        <div className="ui-field--full"><Button type="submit" block disabled={saving}>{saving ? "جارٍ الحفظ…" : member ? "حفظ" : "إضافة العضو"}</Button></div>
      </form>
    </Modal>
  );
}

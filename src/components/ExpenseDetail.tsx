import { useState } from 'react';
import { Ban, PencilLine } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useLive } from '../lib/live';
import { dateTime, groupDigits, methodLabel, money } from '../lib/format';
import { can, kassaSources } from '../lib/perms';
import { EXPENSE_CATEGORIES } from '../lib/expenses';
import type { Expense } from '../lib/types';
import { Alert, Button, Field, Input, Modal, Segmented, Select, Textarea, cx, useToast } from './ui';

const categoryLabel = (c: string) => EXPENSE_CATEGORIES.find((x) => x.value === c)?.label ?? c;
const digitsInput = (value: string) => { const d = value.replace(/\D/g, '').slice(0, 11); return d ? groupDigits(Number(d)) : ''; };

/**
 * One expense (rasxod): its details, and for whoever may cancel expenses also "Tahrirlash" (sum, kassa, category,
 * note) and "Bekor qilish". `startEditing` opens it straight on the edit form (from Monitoring).
 */
export function ExpenseDetail({ expense, onClose, onSaved, startEditing = false }: {
  expense: Expense; onClose: () => void; onSaved?: (e: Expense) => void; startEditing?: boolean;
}) {
  const { user } = useAuth();
  const canVoid = can(user, 'expenses.void');
  const allowed = kassaSources(user);
  const { bump } = useLive();
  const toast = useToast();
  const [voiding, setVoiding] = useState(false);
  const [editing, setEditing] = useState(startEditing && canVoid && !expense.voided_at);
  const [form, setForm] = useState({ amount: groupDigits(expense.amount), source: expense.source, category: expense.category as string, note: expense.note || '' });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function startEdit() {
    setForm({ amount: groupDigits(expense.amount), source: expense.source, category: expense.category, note: expense.note || '' });
    setFields({}); setError(null); setEditing(true);
  }

  async function doVoid() {
    if (reason.trim().length < 3) { setError('Sababini yozing'); return; }
    setBusy(true);
    try {
      await api(`/expenses/${expense.id}/void`, { method: 'POST', body: { reason: reason.trim() } });
      toast({ tone: 'success', title: 'Rasxod bekor qilindi' });
      bump();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function doEdit() {
    setBusy(true); setError(null); setFields({});
    try {
      const res = await api<{ expense: Expense | null }>(`/expenses/${expense.id}`, {
        method: 'PATCH',
        body: { amount: Number(form.amount.replace(/\D/g, '')) || 0, source: form.source, category: form.category, note: form.note.trim() },
      });
      if (!res.expense) { toast({ tone: 'success', title: 'Hech narsa oʻzgarmadi' }); setEditing(false); if (startEditing) onClose(); return; }
      toast({ tone: 'success', title: 'Rasxod tahrirlandi', description: `${categoryLabel(res.expense.category)} · ${money(res.expense.amount)} · ${methodLabel(res.expense.source)}` });
      bump();
      setEditing(false);
      if (onSaved) onSaved(res.expense); else onClose();
    } catch (e) {
      if (e instanceof ApiError && e.fields) setFields(e.fields);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const rows: Array<[string, string]> = [
    ['Toifa', categoryLabel(expense.category)],
    ['Hisob', methodLabel(expense.source)],
    ['Vaqt', dateTime(expense.spent_at)],
    ['Kiritgan', expense.created_by_name],
    ['Izoh', expense.note || '—'],
  ];
  if (expense.edited_at) rows.push(['Tahrirlagan', `${expense.edited_by_name || '—'}, ${dateTime(expense.edited_at)}`]);
  if (expense.voided_at) rows.push(['Bekor qilgan', expense.voided_by_name || '—'], ['Sabab', expense.void_reason || '—']);
  // A kassa opened to this person; the one the expense is in always shows, so it is never silently moved.
  const sources = (['cash', 'card'] as const).filter((s) => allowed.includes(s) || s === expense.source);

  return (
    <Modal open onClose={() => !busy && onClose()} title="Rasxod" size="sm"
      footer={editing ? (
        <><Button onClick={() => (startEditing ? onClose() : setEditing(false))}>{startEditing ? 'Bekor' : 'Ortga'}</Button><Button variant="primary" loading={busy} onClick={doEdit} icon={<PencilLine className="size-4" />}>Saqlash</Button></>
      ) : voiding ? (
        <><Button onClick={() => setVoiding(false)}>Ortga</Button><Button variant="danger" loading={busy} onClick={doVoid} icon={<Ban className="size-4" />}>Bekor qilishni tasdiqlash</Button></>
      ) : (
        <>
          {!expense.voided_at && canVoid && <Button variant="ghost" className="text-danger hover:text-danger sm:mr-auto" onClick={() => setVoiding(true)} icon={<Ban className="size-4" />}>Bekor qilish</Button>}
          {!expense.voided_at && canVoid && <Button icon={<PencilLine className="size-4" />} onClick={startEdit}>Tahrirlash</Button>}
          <Button onClick={onClose} data-autofocus>Yopish</Button>
        </>
      )}>
      <div className="mb-4 rounded-xl border border-line bg-surface-2 px-4 py-4 text-center">
        <div className="text-xs text-ink-3">Summa</div>
        <div className={cx('mt-1 text-[28px] font-semibold tracking-tight text-ink num', expense.voided_at && 'line-through opacity-60')}>{money(expense.amount)}</div>
      </div>
      {editing ? (
        <div className="space-y-3">
          {error && !Object.keys(fields).length && <Alert>{error}</Alert>}
          <Field label="Summa" required error={fields.amount}>
            <div className="relative">
              <Input inputMode="numeric" value={form.amount} onChange={(e) => setForm((f) => ({ ...f, amount: digitsInput(e.target.value) }))}
                className="h-11 pr-14 text-base font-semibold num" invalid={Boolean(fields.amount)} autoComplete="off" />
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">soʻm</span>
            </div>
          </Field>
          <Field label="Qayerdan toʻlandi" required error={fields.source}>
            <Segmented className="flex w-full" value={form.source} onChange={(source) => setForm((f) => ({ ...f, source }))}
              options={sources.map((s) => ({ value: s, label: s === 'cash' ? '1-kassa · Naqd' : '2-kassa · Karta' }))} />
          </Field>
          <Field label="Toifa" required error={fields.category}>
            <Select value={form.category} onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))} className="w-full">
              {EXPENSE_CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </Select>
          </Field>
          <Field label="Izoh" error={fields.note} hint={form.category === 'boshqa' ? 'Majburiy' : 'Ixtiyoriy'}>
            <Textarea value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} rows={2} className="text-base" invalid={Boolean(fields.note)} />
          </Field>
          <p className="text-xs text-ink-3">Kassa qoldiqlari darhol yangilanadi. Telegramga nima nimaga oʻzgargani haqida xabar boradi.</p>
        </div>
      ) : voiding ? (
        <div className="space-y-3">
          <Alert tone="warn">Bekor qilingan rasxod balansdan chiqariladi, lekin tarixda saqlanadi.</Alert>
          <Field label="Sabab" required error={error || undefined}>
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Masalan: ikki marta yozilgan" invalid={Boolean(error)} />
          </Field>
        </div>
      ) : (
        <dl className="divide-y divide-line">
          {rows.map(([k, v]) => (
            <div key={k} className="flex items-start justify-between gap-4 py-2.5 text-sm"><dt className="text-ink-3">{k}</dt><dd className="text-right text-ink">{v}</dd></div>
          ))}
        </dl>
      )}
    </Modal>
  );
}

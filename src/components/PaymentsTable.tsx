import { useEffect, useState } from 'react';
import { Ban, ChevronRight, PencilLine, Printer } from 'lucide-react';
import { printPaymentLabel } from '../lib/print';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useLive } from '../lib/live';
import { dateTime, groupDigits, methodColor, methodLabel, money, relativeDay } from '../lib/format';
import { useEntryMethods } from '../lib/methods';
import { href } from '../lib/router';
import type { Payment } from '../lib/types';
import { Alert, Avatar, Badge, Button, Field, Input, MethodBadge, Modal, Textarea, cx, td, th, useToast } from './ui';
import { can } from '../lib/perms';

export function PaymentsTable({ items, showDate = true, compact = false, list = false, openId, onOpened }: {
  items: Payment[]; showDate?: boolean; compact?: boolean; list?: boolean;
  /** Opens this payment's details at once (a tapped notification); onOpened runs once it is shown. */
  openId?: string | null; onOpened?: () => void;
}) {
  const [selected, setSelected] = useState<Payment | null>(null);
  useEffect(() => {
    const hit = openId ? items.find((p) => p.id === openId) : undefined;
    if (hit) { setSelected(hit); onOpened?.(); }
  }, [openId, items]);
  return (
    <>
      {/* Desktop */}
      <div className={cx('hidden overflow-x-auto scrollbar-thin', !list && 'md:block')}>
        <table className="w-full">
          <thead className="border-b border-line bg-surface-2/60">
            <tr>
              <th className={th}>{showDate ? 'Sana va vaqt' : 'Vaqt'}</th>
              <th className={th}>Mijoz</th>
              <th className={th}>Turi</th>
              <th className={cx(th, 'text-right')}>Reys</th>
              <th className={cx(th, 'text-right')}>Summa</th>
              <th className={th}>Kiritgan</th>
              {!compact && <th className={th}>Izoh</th>}
              <th className="w-8" />
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {items.map((p) => (
              <tr key={p.id} onClick={() => setSelected(p)} className={cx('group cursor-pointer transition-colors hover:bg-surface-2/70', p.voided_at && 'opacity-55')}>
                <td className={cx(td, 'text-ink-2 num')}>{showDate ? relativeDay(p.paid_at) : relativeDay(p.paid_at).split(', ').pop()}</td>
                <td className={td}>
                  <div className="font-medium num">{p.client_code}</div>
                  {p.client_name && <div className="max-w-[180px] truncate text-xs text-ink-3">{p.client_name}</div>}
                </td>
                <td className={td}><MethodBadge method={p.method} /></td>
                <td className={cx(td, 'text-right text-ink-2 num')}>{p.trips ? p.trips : '—'}</td>
                <td className={cx(td, 'text-right font-semibold num', p.voided_at && 'line-through')}>{money(p.amount)}</td>
                <td className={td}>
                  <div className="flex items-center gap-2">
                    <Avatar name={p.created_by_name} size="sm" />
                    <span className="max-w-[140px] truncate text-ink-2">{p.created_by_name}</span>
                  </div>
                </td>
                {!compact && (
                  <td className={cx(td, 'max-w-[260px] truncate text-ink-3')}>
                    {p.voided_at ? <Badge tone="danger"><Ban className="size-3" />Bekor qilingan</Badge> : p.note || (p.order_nos?.length ? null : '—')}
                    {p.order_nos?.length ? <div className="truncate text-xs text-ink-2 num">№ {p.order_nos.join(', ')}</div> : null}
                  </td>
                )}
                <td className="pr-3 text-ink-3"><ChevronRight className="size-4 opacity-0 transition-opacity group-hover:opacity-100" /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Mobile */}
      <ul className={cx('divide-y divide-line', !list && 'md:hidden')}>
        {items.map((p) => (
          <li key={p.id}>
            <button onClick={() => setSelected(p)} className={cx('flex w-full items-center gap-3 px-4 py-3 text-left active:bg-surface-2', p.voided_at && 'opacity-55')}>
              <span className="size-2 shrink-0 rounded-full" style={{ background: methodColor(p.method) }} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="shrink-0 text-sm font-medium text-ink num">{p.client_code}</span>
                  {p.client_name && <span className="truncate text-xs text-ink-3">{p.client_name}</span>}
                </div>
                <div className="mt-0.5 truncate text-xs text-ink-3">{relativeDay(p.paid_at)} · {p.created_by_name}{p.trips ? <> · <span className="font-medium text-ink-2">{p.trips} reys</span></> : null}</div>
                {p.order_nos?.length ? <div className="mt-0.5 truncate text-xs text-ink-2 num">№ {p.order_nos.join(', ')}</div> : null}
              </div>
              <div className="shrink-0 text-right">
                <div className={cx('text-sm font-semibold text-ink num', p.voided_at && 'line-through')}>{money(p.amount)}</div>
                <div className="text-xs text-ink-3">{p.voided_at ? 'Bekor qilingan' : methodLabel(p.method)}</div>
              </div>
            </button>
          </li>
        ))}
      </ul>

      <PaymentDetail payment={selected} onClose={() => setSelected(null)} onSaved={setSelected} />
    </>
  );
}

/** One payment's details; with `startEditing` it opens straight on the edit form (from Monitoring) and closes after saving. */
export function PaymentDetail({ payment, onClose, onSaved, startEditing = false }: { payment: Payment | null; onClose: () => void; onSaved?: (p: Payment) => void; startEditing?: boolean }) {
  const { user } = useAuth();
  const { bump } = useLive();
  const toast = useToast();
  const cardMethods = useEntryMethods();
  const [voiding, setVoiding] = useState(false);
  const [editing, setEditing] = useState(startEditing && !!payment && can(user, 'payments.void') && !payment.voided_at);
  const [form, setForm] = useState({
    clientCode: payment?.client_code ?? '', amount: payment ? groupDigits(payment.amount) : '', method: (payment?.method ?? 'cash') as string,
    trips: payment?.trips == null ? '' : String(payment.trips), note: payment?.note ?? '',
  });
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const close = () => { setVoiding(false); setEditing(false); setFieldErrors({}); setReason(''); setError(null); onClose(); };

  function startEdit() {
    if (!payment) return;
    setForm({
      clientCode: payment.client_code, amount: groupDigits(payment.amount), method: payment.method,
      trips: payment.trips == null ? '' : String(payment.trips), note: payment.note || '',
    });
    setFieldErrors({}); setError(null); setEditing(true);
  }

  async function doEdit() {
    if (!payment) return;
    setBusy(true); setError(null); setFieldErrors({});
    try {
      const res = await api<{ payment: Payment | null; changed: string[] }>(`/payments/${payment.id}`, {
        method: 'PATCH',
        body: {
          clientCode: form.clientCode, amount: Number(form.amount.replace(/\D/g, '')) || 0, method: form.method,
          trips: form.trips === '' ? null : Number(form.trips), note: form.note,
        },
      });
      if (!res.payment) { toast({ tone: 'success', title: 'Hech narsa oʻzgarmadi' }); setEditing(false); if (startEditing) close(); return; }
      toast({ tone: 'success', title: 'Toʻlov tahrirlandi', description: `${res.payment.client_code} · ${money(res.payment.amount)} · ${methodLabel(res.payment.method)}` });
      bump();
      setEditing(false);
      if (onSaved && !startEditing) onSaved(res.payment); else close();
    } catch (e) {
      if (e instanceof ApiError && e.fields) setFieldErrors(e.fields);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function doVoid() {
    if (!payment) return;
    if (reason.trim().length < 3) return setError('Bekor qilish sababini yozing');
    setBusy(true);
    try {
      await api(`/payments/${payment.id}/void`, { method: 'POST', body: { reason } });
      toast({ tone: 'success', title: 'Operatsiya bekor qilindi', description: `${payment.client_code} · ${money(payment.amount)}` });
      bump();
      close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!payment) return null;
  const rows: Array<[string, React.ReactNode]> = [
    ['Mijoz ID', <a key="c" href={href('clients', { id: payment.client_code })} className="font-medium underline-offset-2 hover:underline num">{payment.client_code}</a>],
    ['Mijoz ismi', payment.client_name || '—'],
    ['Toʻlov turi', <MethodBadge key="m" method={payment.method} />],
    ['Reyslar soni', payment.trips ? `${payment.trips} ta` : '—'],
    ...(payment.order_nos?.length ? [['Buyurtma №', <span key="o" className="num">{payment.order_nos.join(', ')}</span>] as [string, React.ReactNode]] : []),
    ['Sana va vaqt', dateTime(payment.paid_at)],
    ['Kiritgan ishchi', payment.created_by_name],
    ['Izoh', payment.note || '—'],
  ];
  if (payment.edited_at) rows.push(['Tahrirlagan', `${payment.edited_by_name || '—'}, ${dateTime(payment.edited_at)}`]);
  if (payment.is_legacy) rows.push(['Manba', payment.created_by_name === 'Excel hisobot' ? 'Excel hisobotdan yuklangan' : 'Eski tizimdan koʻchirilgan']);
  if (payment.voided_at) {
    rows.push(['Bekor qilgan', `${payment.voided_by_name || '—'}, ${dateTime(payment.voided_at)}`]);
    rows.push(['Sabab', payment.void_reason || '—']);
  }

  return (
    <Modal open onClose={close} title="Operatsiya tafsilotlari"
      footer={
        editing ? (
          <>
            <Button onClick={() => (startEditing ? close() : setEditing(false))}>{startEditing ? 'Bekor' : 'Ortga'}</Button>
            <Button variant="primary" loading={busy} onClick={doEdit} icon={<PencilLine className="size-4" />}>Saqlash</Button>
          </>
        ) : voiding ? (
          <>
            <Button onClick={() => setVoiding(false)}>Ortga</Button>
            <Button variant="danger" loading={busy} onClick={doVoid} icon={<Ban className="size-4" />}>Bekor qilishni tasdiqlash</Button>
          </>
        ) : (
          <>
            {can(user, 'payments.void') && !payment.voided_at && (
              <Button variant="ghost" className="text-danger hover:text-danger sm:mr-auto" onClick={() => setVoiding(true)} icon={<Ban className="size-4" />}>Bekor qilish</Button>
            )}
            {can(user, 'payments.void') && !payment.voided_at && (
              <Button icon={<PencilLine className="size-4" />} onClick={startEdit}>Tahrirlash</Button>
            )}
            <Button icon={<Printer className="size-4" />} onClick={() => printPaymentLabel(payment)}>Yorliq (76×130)</Button>
            <Button onClick={close} data-autofocus>Yopish</Button>
          </>
        )
      }>
      <div className="mb-4 rounded-xl border border-line bg-surface-2 px-4 py-4 text-center">
        <div className="text-xs text-ink-3">Summa</div>
        <div className={cx('mt-1 text-[28px] font-semibold tracking-tight text-ink num', payment.voided_at && 'line-through opacity-60')}>{money(payment.amount)}</div>
        {payment.voided_at && <Badge tone="danger" className="mt-2"><Ban className="size-3" />Bekor qilingan</Badge>}
      </div>
      {editing ? (
        <div className="space-y-3">
          {error && !Object.keys(fieldErrors).length && <Alert>{error}</Alert>}
          <Field label="Toʻlov turi" required error={fieldErrors.method}>
            <div role="radiogroup" aria-label="Toʻlov turi" className="flex flex-wrap gap-2">
              {[{ value: 'cash', label: 'Naqd', color: methodColor('cash') }, ...cardMethods, ...(payment.method !== 'cash' && !cardMethods.some((m) => m.value === payment.method) ? [{ value: payment.method, label: methodLabel(payment.method), color: methodColor(payment.method) }] : [])].map((m) => {
                const active = form.method === m.value;
                return (
                  <button key={m.value} type="button" role="radio" aria-checked={active} onClick={() => setForm((f) => ({ ...f, method: m.value }))}
                    className={cx('h-10 flex-1 rounded-lg border px-3 text-sm font-medium transition-colors',
                      active ? 'border-transparent text-ink ring-2' : 'border-line bg-surface text-ink-2 hover:bg-surface-2')}
                    style={active ? { background: `color-mix(in srgb, ${m.color} 12%, var(--surface))`, ['--tw-ring-color' as string]: m.color } : undefined}>
                    {m.label}
                  </button>
                );
              })}
            </div>
          </Field>
          <Field label="Summa" required error={fieldErrors.amount}>
            <div className="relative">
              <Input inputMode="numeric" value={form.amount} invalid={Boolean(fieldErrors.amount)} autoComplete="off" className="h-11 pr-14 text-base font-semibold num"
                onChange={(e) => { const d = e.target.value.replace(/\D/g, '').slice(0, 11); setForm((f) => ({ ...f, amount: d ? groupDigits(Number(d)) : '' })); }} />
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">soʻm</span>
            </div>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Mijoz ID" required error={fieldErrors.clientCode}>
              <Input value={form.clientCode} invalid={Boolean(fieldErrors.clientCode)} autoComplete="off" autoCapitalize="characters" spellCheck={false} className="h-11 text-base num"
                onChange={(e) => setForm((f) => ({ ...f, clientCode: e.target.value.toUpperCase() }))} />
            </Field>
            <Field label="Reyslar soni" error={fieldErrors.trips}>
              <Input inputMode="numeric" value={form.trips} invalid={Boolean(fieldErrors.trips)} className="h-11 text-base num"
                onChange={(e) => setForm((f) => ({ ...f, trips: e.target.value.replace(/\D/g, '').slice(0, 3) }))} />
            </Field>
          </div>
          <Field label="Izoh">
            <Textarea value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} className="text-base" />
          </Field>
          <p className="text-xs text-ink-3">Kassa qoldiqlari va hisobotlar darhol yangilanadi. Telegramga nima nimaga oʻzgargani haqida xabar boradi.</p>
        </div>
      ) : voiding ? (
        <div className="space-y-3">
          <Alert tone="warn">Bekor qilingan operatsiya hisobotlardan chiqariladi, lekin tarixda saqlanib qoladi.</Alert>
          <Field label="Sabab" required error={error || undefined}>
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Masalan: summa xato kiritilgan" invalid={Boolean(error)} />
          </Field>
        </div>
      ) : (
        <dl className="divide-y divide-line">
          {rows.map(([k, v]) => (
            <div key={k} className="flex items-start justify-between gap-4 py-2.5 text-sm">
              <dt className="text-ink-3">{k}</dt>
              <dd className="text-right text-ink">{v}</dd>
            </div>
          ))}
        </dl>
      )}
    </Modal>
  );
}

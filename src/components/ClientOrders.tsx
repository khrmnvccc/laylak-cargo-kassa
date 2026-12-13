import { useEffect, useRef, useState } from 'react';
import { BadgeCheck, CircleAlert, Loader2, PackageCheck, Search, Wallet } from 'lucide-react';
import { api } from '../lib/api';
import { useApi, useLive } from '../lib/live';
import { formatDate, methodLabel, money, todayTashkent } from '../lib/format';
import type { Order } from '../lib/types';
import { TransportTag } from './KassaTrips';
import { Alert, Badge, Button, EmptyState, Input, Modal, cx, useToast } from './ui';

/** An order still in the warehouse; "noted" = its number is written on a kassa payment that is not linked to it. */
type StockOrder = Order & { noted_paid_at: string | null; noted_paid_by: string | null };
interface ClientStock {
  code: string;
  client: { code: string; full_name: string | null; phone: string | null } | null;
  items: StockOrder[];
  issued: { n: number; last: string | null };
}

const isPaid = (o: StockOrder) => Boolean(o.payment_id || o.prepaid_at || o.noted_paid_at);
const daysIn = (received: string) => Math.max(0, Math.round((Date.parse(todayTashkent()) - Date.parse(received)) / 86_400_000));

/**
 * "Mijozga berish": type a client ID, see every trip of theirs still in the warehouse — the ones still to be
 * paid and the paid ones — and mark the ticked ones handed over at once.
 * onPay opens "Toʻlov kiritish" with the client and the owed order numbers filled in.
 */
export function ClientOrders({ open, onClose, initialCode = '', onPay }: {
  open: boolean; onClose: () => void; initialCode?: string; onPay?: (code: string, orderNos: string[]) => void;
}) {
  const { bump } = useLive();
  const toast = useToast();
  const [code, setCode] = useState(initialCode);
  const [debounced, setDebounced] = useState(initialCode.trim());
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (open) { setCode(initialCode); setDebounced(initialCode.trim()); } }, [open, initialCode]);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(code.trim()), 300);
    return () => clearTimeout(id);
  }, [code]);
  useEffect(() => { if (open && !initialCode) setTimeout(() => inputRef.current?.focus(), 50); }, [open, initialCode]);

  const valid = /^[A-Z0-9 -]{3,40}$/i.test(debounced) && /\d{3,}/.test(debounced);
  const res = useApi<ClientStock>(open && valid ? `/orders/client/${encodeURIComponent(debounced)}` : null, undefined, { keep: true });
  const data = valid && res.data ? res.data : null;
  const items = data?.items || [];
  const owed = items.filter((o) => !isPaid(o));
  const paid = items.filter(isPaid);

  // The paid ones are ticked by themselves; an owed one only by hand.
  const listKey = items.map((o) => o.id).join(',');
  useEffect(() => { setPicked(new Set(paid.map((o) => o.id))); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [listKey]);

  const chosen = items.filter((o) => picked.has(o.id));
  const chosenOwed = chosen.filter((o) => !isPaid(o));
  const sum = (list: StockOrder[]) => list.reduce((n, o) => n + Number(o.amount), 0);
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const toggleGroup = (list: StockOrder[]) => setPicked((p) => {
    const n = new Set(p);
    const all = list.every((o) => n.has(o.id));
    for (const o of list) if (all) n.delete(o.id); else n.add(o.id);
    return n;
  });

  async function issue() {
    setSaving(true);
    try {
      const r = await api<{ issued: number; sitePaid?: number; sitePayments?: number }>('/orders/issue', { method: 'POST', body: { ids: chosen.map((o) => o.id) } });
      toast({ tone: 'success', title: `${data?.code}: ${r.issued} ta reys mijozga berildi`,
        description: r.sitePaid ? `laylak.top orqali toʻlangan ${r.sitePayments} tasi kassaga tushdi: ${money(r.sitePaid)} (karta)` : undefined });
      setConfirming(false);
      bump();
      res.reload();
    } catch (e) {
      toast({ tone: 'error', title: 'Saqlanmadi', description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const name = data?.client?.full_name || items.find((o) => o.client_name)?.client_name || '';
  const phone = data?.client?.phone || items.find((o) => o.phone)?.phone || '';

  return (
    <>
      <Modal open={open && !confirming} onClose={onClose} size="lg" title="Mijozga berish"
        description="Mijoz ID sini yozing: omborda turgan hamma reyslari chiqadi"
        footer={data && items.length > 0 ? (
          <div className="flex w-full flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 text-[13px] text-ink-2">
              <b className="text-ink num">{chosen.length} ta</b> tanlandi · <b className="text-ink num">{money(sum(chosen))}</b>
            </span>
            <Button onClick={onClose}>Yopish</Button>
            <Button variant="primary" icon={<PackageCheck className="size-4" />} disabled={!chosen.length} onClick={() => setConfirming(true)}>Berildi</Button>
          </div>
        ) : <Button onClick={onClose}>Yopish</Button>}>
        <div className="space-y-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
            <Input ref={inputRef} value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="Mijoz ID, masalan 106457" autoComplete="off"
              inputMode="text" className="h-11 pl-9 text-base font-semibold num" aria-label="Mijoz ID" />
            {res.loading && valid && <Loader2 className="absolute right-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-ink-3" />}
          </div>

          {!valid ? (
            <p className="px-1 text-[13px] text-ink-3">ID raqamini toʻliq yozing (harflari shart emas: SSS-106457 va 106457 bir xil).</p>
          ) : res.error ? <Alert>{res.error}</Alert> : !data ? null : (
            <>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-lg bg-surface-2 px-3 py-2 text-[13px]">
                <b className="text-sm text-ink num">{data.code}</b>
                {name && <span className="text-ink">{name}</span>}
                {phone && <span className="text-ink-3 num">{phone}</span>}
                <span className="ml-auto text-ink-2">Omborda <b className="text-ink num">{items.length} ta</b> reys</span>
              </div>
              {!items.length ? (
                <EmptyState title="Omborda reys yoʻq"
                  description={data.issued.n ? `Bu mijozga ${data.issued.n} ta reys berilgan, oxirgisi ${formatDate(String(data.issued.last).slice(0, 10))}.` : 'Bu ID boʻyicha buyurtma topilmadi.'} />
              ) : (
                <>
                  {owed.length > 0 && (
                    <Group title="Toʻlanishi kerak" tone="warn" list={owed} picked={picked} onToggle={toggle} onToggleAll={() => toggleGroup(owed)}
                      action={onPay && (
                        <Button size="sm" icon={<Wallet className="size-4" />}
                          onClick={() => onPay(data.code, owed.map((o) => (o.order_no || '').replace(/\D/g, '')).filter((n) => /^\d{6}$/.test(n)))}>
                          Toʻlov kiritish
                        </Button>
                      )} />
                  )}
                  {paid.length > 0 && <Group title="Toʻlangan" tone="success" list={paid} picked={picked} onToggle={toggle} onToggleAll={() => toggleGroup(paid)} />}
                  {data.issued.n > 0 && <p className="px-1 text-xs text-ink-3">Oldin berilgan: {data.issued.n} ta reys (Buyurtmalar → “Berilgan”).</p>}
                </>
              )}
            </>
          )}
        </div>
      </Modal>

      <Modal open={confirming} onClose={() => setConfirming(false)} size="sm" title={`${chosen.length} ta reysni berish`}
        description={`${data?.code || ''}${name ? ` · ${name}` : ''} · ${money(sum(chosen))}`}
        footer={<><Button onClick={() => setConfirming(false)}>Orqaga</Button>
          <Button variant="primary" loading={saving} icon={<PackageCheck className="size-4" />} onClick={() => void issue()}>Mijozga berildi</Button></>}>
        <p className="text-sm text-ink-2">Tanlangan reyslar “Berilgan” boʻladi va ombordan chiqadi.</p>
        {chosenOwed.length > 0 && (
          <div className="mt-3"><Alert tone="warn">{chosenOwed.length} tasi hali toʻlanmagan ({money(sum(chosenOwed))}). Ular toʻlovsiz beriladi, kassaga pul qoʻshilmaydi.</Alert></div>
        )}
      </Modal>
    </>
  );
}

function Group({ title, tone, list, picked, onToggle, onToggleAll, action }: {
  title: string; tone: 'warn' | 'success'; list: StockOrder[]; picked: Set<string>; onToggle: (id: string) => void; onToggleAll: () => void; action?: React.ReactNode;
}) {
  const all = list.every((o) => picked.has(o.id));
  const total = list.reduce((n, o) => n + Number(o.amount), 0);
  return (
    <section className="overflow-hidden rounded-xl border border-line">
      <header className={cx('flex items-center gap-2 border-b border-line px-3 py-2', tone === 'warn' ? 'bg-warn-soft' : 'bg-success-soft')}>
        <input type="checkbox" className="size-4 shrink-0 accent-[var(--primary)]" checked={all} onChange={onToggleAll} aria-label={`${title}: hammasini tanlash`} />
        {tone === 'warn' ? <CircleAlert className="size-4 shrink-0 text-warn" /> : <BadgeCheck className="size-4 shrink-0 text-success" />}
        <span className="min-w-0 flex-1 text-sm font-semibold text-ink">{title} <span className="font-normal text-ink-2 num">· {list.length} ta · {money(total)}</span></span>
        {action}
      </header>
      <ul className="divide-y divide-line">
        {list.map((o) => (
          <li key={o.id}>
            <label className={cx('flex cursor-pointer items-center gap-3 px-3 py-2.5', picked.has(o.id) ? 'bg-surface-2' : 'hover:bg-surface-2')}>
              <input type="checkbox" className="size-4 shrink-0 accent-[var(--primary)]" checked={picked.has(o.id)} onChange={() => onToggle(o.id)} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-sm font-medium text-ink num"><TransportTag value={o.transport} />{o.order_no ? `№${o.order_no}` : o.scan_code}</div>
                <div className="text-xs leading-snug text-ink-3 num">
                  {[o.places ? `${o.places} joy` : '', o.weight ? `${o.weight} kg` : '', formatDate(o.received_at), `${daysIn(o.received_at)} kun omborda`].filter(Boolean).join(' · ')}
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <span className="text-sm font-semibold text-ink num">{money(o.amount)}</span>
                <PaidWhere o={o} />
              </div>
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}

function PaidWhere({ o }: { o: StockOrder }) {
  if (o.payment_id) return <Badge tone="success">{methodLabel(o.paid_method!)}</Badge>;
  if (o.prepaid_at) return <Badge tone="success">{o.prepaid_by_name === 'laylak.top' ? 'laylak.top' : 'Oldin toʻlangan'}</Badge>;
  if (o.noted_paid_at) return <Badge tone="success">Kassada</Badge>;
  return <Badge tone="warn">Toʻlanmagan</Badge>;
}

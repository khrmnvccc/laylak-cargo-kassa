import { BadgeCheck, CircleAlert, Loader2, PackageCheck } from 'lucide-react';
import { formatDate, money, todayTashkent } from '../lib/format';
import type { Order } from '../lib/types';
import { Badge, Button, cx } from './ui';

/** An order still in the warehouse; "noted" = its number is written on a kassa payment that is not linked to it. */
export type StockOrder = Order & { noted_paid_at: string | null; noted_paid_by: string | null };

export const isPaidOrder = (o: StockOrder) => Boolean(o.payment_id || o.prepaid_at || o.noted_paid_at);
/** Paid on laylak.top: its money comes into the kassa (as card) the day it is handed over. */
export const isSitePaid = (o: StockOrder) => !o.payment_id && Boolean(o.prepaid_at) && o.prepaid_by_name === 'laylak.top';
const daysIn = (received: string) => Math.max(0, Math.round((Date.parse(todayTashkent()) - Date.parse(received)) / 86_400_000));
/** Avto and Avia in their own colours, so the two are told apart at a glance. */
const TRANSPORT_COLOR: Record<string, string> = { avto: '#7c3aed', avia: '#0284c7' };
export function TransportTag({ value, className }: { value: string | null | undefined; className?: string }) {
  if (!value) return null;
  const color = TRANSPORT_COLOR[value.trim().toLowerCase()] || 'var(--ink-3)';
  return (
    <span className={cx('inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-[11px] font-bold uppercase tracking-wide', className)}
      style={{ color, background: `color-mix(in srgb, ${color} 14%, transparent)` }}>{value}</span>
  );
}
const sum = (list: StockOrder[]) => list.reduce((n, o) => n + Number(o.amount), 0);

/**
 * "Toʻlov kiritish": the client's trips in the warehouse, big, right under the ID. Ticking the owed ones fills
 * the sum; then cash or card is chosen and saved as usual. Ticked paid ones (laylak.top) are handed over with it.
 */
export function KassaTrips({ code, items, loading, picked, onToggle, onToggleAll, canIssue, handOver, onHandOver, onIssuePaidOnly, issuing }: {
  code: string;
  items: StockOrder[];
  loading: boolean;
  picked: Set<string>;
  onToggle: (id: string) => void;
  onToggleAll: (list: StockOrder[]) => void;
  canIssue: boolean;
  handOver: boolean;
  onHandOver: (v: boolean) => void;
  onIssuePaidOnly: () => void;
  issuing: boolean;
}) {
  const owed = items.filter((o) => !isPaidOrder(o));
  const paid = items.filter(isPaidOrder);
  const chosenOwed = owed.filter((o) => picked.has(o.id));
  const chosenPaid = paid.filter((o) => picked.has(o.id));
  const chosenSite = chosenPaid.filter(isSitePaid);

  if (!items.length) {
    return loading ? (
      <div className="flex items-center gap-2 rounded-xl border border-line px-4 py-3 text-sm text-ink-3"><Loader2 className="size-4 animate-spin" />{code}: reyslar qidirilmoqda…</div>
    ) : null;
  }

  return (
    <section className="space-y-2.5 rounded-2xl border-2 border-[var(--primary)] bg-surface p-3 anim-fade sm:p-4" aria-label="Ombordagi reyslar">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-base font-semibold text-ink">Ombordagi reyslar · <span className="num">{code}</span></h3>
        <span className="text-[13px] text-ink-2">
          <b className="text-ink num">{items.length} ta</b>
          {owed.length > 0 && <> · toʻlanmagan <b className="text-warn num">{owed.length} ta, {money(sum(owed))}</b></>}
        </span>
        {loading && <Loader2 className="size-4 animate-spin text-ink-3" />}
      </header>

      {owed.length > 0 && (
        <Group title="Toʻlanmagan" tone="warn" list={owed} picked={picked} onToggle={onToggle} onToggleAll={() => onToggleAll(owed)} selectable />
      )}
      {paid.length > 0 && (
        <Group title="Toʻlangan (olib ketilmagan)" tone="success" list={paid} picked={picked} onToggle={onToggle} onToggleAll={() => onToggleAll(paid)} selectable={canIssue}
          note={paid.some(isSitePaid) ? 'laylak.top orqali toʻlanganlar mijoz olib ketgan kuni kassaga karta boʻlib tushadi' : undefined} />
      )}

      {(chosenOwed.length > 0 || chosenPaid.length > 0) && (
        <div className="space-y-2 rounded-xl bg-surface-2 px-3 py-2.5 text-[13px]">
          {chosenOwed.length > 0 && (
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="text-ink-2">Hozir toʻlanadi: <b className="text-ink num">{chosenOwed.length} ta reys</b></span>
              <b className="text-lg text-ink num">{money(sum(chosenOwed))}</b>
            </div>
          )}
          {chosenSite.length > 0 && (
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="text-ink-2">laylak.top orqali toʻlangan, berilganda kassaga (karta): <b className="text-ink num">{chosenSite.length} ta</b></span>
              <b className="text-ink num">{money(sum(chosenSite))}</b>
            </div>
          )}
          {canIssue && chosenOwed.length > 0 && (
            <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-ink">
              <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={handOver} onChange={(e) => onHandOver(e.target.checked)} />
              Saqlanganda tanlanganlar mijozga “Berildi” boʻladi
            </label>
          )}
          {chosenOwed.length === 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 text-ink-3">Toʻlanmagan reys tanlanmagan, faqat berish mumkin.</span>
              <Button type="button" variant="primary" size="sm" loading={issuing} icon={<PackageCheck className="size-4" />} onClick={onIssuePaidOnly}>
                {chosenPaid.length} ta reys berildi
              </Button>
            </div>
          ) : <p className="text-ink-3">Endi pastda toʻlov turini (naqd yoki karta) tanlab saqlang.</p>}
        </div>
      )}
    </section>
  );
}

function Group({ title, tone, list, picked, onToggle, onToggleAll, selectable, note }: {
  title: string; tone: 'warn' | 'success'; list: StockOrder[]; picked: Set<string>; onToggle: (id: string) => void; onToggleAll: () => void; selectable: boolean; note?: string;
}) {
  const all = list.every((o) => picked.has(o.id));
  return (
    <div className="overflow-hidden rounded-xl border border-line">
      <label className={cx('flex items-center gap-2.5 border-b border-line px-3 py-2', tone === 'warn' ? 'bg-warn-soft' : 'bg-success-soft', selectable && 'cursor-pointer')}>
        {selectable && <input type="checkbox" className="size-5 shrink-0 accent-[var(--primary)]" checked={all} onChange={onToggleAll} aria-label={`${title}: hammasini tanlash`} />}
        {tone === 'warn' ? <CircleAlert className="size-4 shrink-0 text-warn" /> : <BadgeCheck className="size-4 shrink-0 text-success" />}
        <span className="min-w-0 flex-1 text-sm font-semibold text-ink">{title} <span className="font-normal text-ink-2 num">· {list.length} ta · {money(sum(list))}</span></span>
        {selectable && <span className="hidden text-xs text-ink-3 sm:inline">hammasini tanlash</span>}
      </label>
      {note && <p className="border-b border-line px-3 py-1.5 text-xs text-ink-3">{note}</p>}
      <ul className="max-h-[360px] divide-y divide-line overflow-y-auto">
        {list.map((o) => {
          const on = picked.has(o.id);
          const body = (
            <>
              {selectable && <input type="checkbox" className="size-5 shrink-0 accent-[var(--primary)]" checked={on} onChange={() => onToggle(o.id)} />}
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[15px] font-semibold text-ink num"><TransportTag value={o.transport} />{o.order_no ? `№${o.order_no}` : o.scan_code}</div>
                <div className="text-xs leading-snug text-ink-3 num">
                  {[o.places ? `${o.places} joy` : '', o.weight ? `${o.weight} kg` : '', `kelgan ${formatDate(o.received_at)}`, `${daysIn(o.received_at)} kun`].filter(Boolean).join(' · ')}
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <span className="text-base font-semibold text-ink num">{money(o.amount)}</span>
                <PaidWhere o={o} />
              </div>
            </>
          );
          return (
            <li key={o.id}>
              {selectable ? (
                <label className={cx('flex cursor-pointer items-center gap-3 px-3 py-2.5', on ? 'bg-surface-2' : 'hover:bg-surface-2')}>{body}</label>
              ) : <div className="flex items-center gap-3 px-3 py-2.5">{body}</div>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function PaidWhere({ o }: { o: StockOrder }) {
  if (o.payment_id) return <Badge tone="success">Kassada</Badge>;
  if (o.prepaid_at) return <Badge tone="success">{o.prepaid_by_name === 'laylak.top' ? 'laylak.top' : 'Oldin toʻlangan'}</Badge>;
  if (o.noted_paid_at) return <Badge tone="success">Kassada</Badge>;
  return <Badge tone="warn">Toʻlanmagan</Badge>;
}

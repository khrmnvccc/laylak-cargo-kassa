import { useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useApi } from '../lib/live';
import { addDays, formatDate, groupDigits, money, todayTashkent, weekday } from '../lib/format';
import type { PaymentList, Summary } from '../lib/types';
import { PaymentsTable } from '../components/PaymentsTable';
import { PrintButton } from '../components/PrintButton';
import { useAuth } from '../lib/auth';
import { printDailyReport } from '../lib/reports';
import { PhoneRow, Avatar, Button, Card, CardHeader, EmptyState, ErrorState, IconButton, Input, MethodCells, MethodHeads, MethodStatCards, PageHeader, SkeletonRows, StatCard, cx, td, th } from '../components/ui';
import { DatePicker } from '../components/Pickers';

export default function DailyReport({ params }: { params: URLSearchParams }) {
  const { user } = useAuth();
  const today = todayTashkent();
  const [date, setDate] = useState(() => params.get('date') || today);
  const [cardOpen, setCardOpen] = useState(false);
  const summary = useApi<Summary>('/summary', { from: date, to: date });
  const list = useApi<PaymentList>('/payments', { from: date, to: date, limit: 500 });
  const t = summary.data?.totals;
  const p = summary.data?.previous;

  return (
    <>
      <PageHeader
        title="Kunlik hisobot"
        subtitle={<><span className="text-ink-2">{weekday(date)}</span>, {formatDate(date)}</>}
        collapse
        filters={<>
          <div className="flex items-center gap-1 rounded-lg border border-line bg-surface p-0.5 shadow-soft">
            <IconButton label="Oldingi kun" className="size-8" onClick={() => setDate(addDays(date, -1))}><ChevronLeft className="size-4" /></IconButton>
            <DatePicker value={date} max={today} onChange={setDate} className="h-8 border-0 shadow-none" />
            <IconButton label="Keyingi kun" className="size-8 disabled:opacity-40" disabled={date >= today} onClick={() => setDate(addDays(date, 1))}><ChevronRight className="size-4" /></IconButton>
          </div>
          {date !== today && <Button onClick={() => setDate(today)}>Bugun</Button>}
        </>}
        actions={<>
          <PrintButton run={() => printDailyReport(date, user.full_name)} />
        </>}
      />

      {summary.error && !summary.data ? <Card><ErrorState message={summary.error} onRetry={summary.reload} /></Card> : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
            <div className="col-span-2 xl:col-span-1"><StatCard label="Jami tushum" value={t?.total || 0} previous={p?.total} hint="oldingi kunga nisbatan" loading={summary.loading} /></div>
            <MethodStatCards t={t} p={p} loading={summary.loading} />
            <div className="col-span-2 xl:col-span-1"><StatCard label="Operatsiyalar" value={t?.count || 0} previous={p?.count} format={groupDigits} loading={summary.loading} hint={t ? `${t.clients || 0} ta mijoz` : undefined} /></div>
          </div>

          <Card className="mt-4" padded={false}>
            <div className="px-4 pt-4 sm:px-5"><CardHeader title="Ishchilar kesimida" subtitle="Har bir xodim kiritgan tushum" /></div>
            {summary.loading ? <SkeletonRows rows={3} cols={5} /> : !summary.data?.byWorker.length ? (
              <EmptyState title="Bu kunda operatsiya yoʻq" />
            ) : (<>
              <div className="divide-y divide-line border-t border-line sm:hidden">
                {summary.data.byWorker.map((w) => (
                  <PhoneRow key={w.id} lead={<Avatar name={w.name} size="sm" />} title={w.name} sub={`${w.count} ta operatsiya`} total={w.total} row={w} />
                ))}
                <PhoneRow bold title="Jami" sub={`${t?.count ?? 0} ta operatsiya`} total={t?.total ?? 0} row={t} />
              </div>
              <div className="hidden overflow-x-auto scrollbar-thin sm:block">
                <table className="w-full">
                  <thead className="border-y border-line bg-surface-2/60">
                    <tr>
                      <th className={th}>Ishchi</th>
                      <th className={cx(th, 'text-right')}>Operatsiya</th>
                      <MethodHeads open={cardOpen} onToggle={() => setCardOpen((o) => !o)} />
                      <th className={cx(th, 'text-right')}>Jami</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {summary.data.byWorker.map((w) => (
                      <tr key={w.id}>
                        <td className={td}><div className="flex items-center gap-2.5"><Avatar name={w.name} size="sm" />{w.name}</div></td>
                        <td className={cx(td, 'text-right num text-ink-2')}>{w.count}</td>
                        <MethodCells row={w} open={cardOpen} />
                        <td className={cx(td, 'text-right font-semibold num')}>{money(w.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="border-t-2 border-line bg-surface-2/60">
                    <tr>
                      <td className={cx(td, 'font-semibold')}>Jami</td>
                      <td className={cx(td, 'text-right font-semibold num')}>{t?.count}</td>
                      <MethodCells row={t} open={cardOpen} bold />
                      <td className={cx(td, 'text-right font-semibold num')}>{money(t?.total)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </>)}
          </Card>

          <Card className="mt-4" padded={false}>
            <div className="px-4 pb-3 pt-4 sm:px-5">
              <h3 className="text-[15px] font-semibold tracking-tight text-ink">Kun davomidagi operatsiyalar</h3>
              <p className="mt-0.5 text-[13px] text-ink-3">{list.data ? `${list.data.count} ta faol operatsiya` : ' '}</p>
            </div>
            <div className="border-t border-line">
              {list.loading ? <SkeletonRows rows={5} /> : !list.data?.items.length ? <EmptyState title="Operatsiya yoʻq" /> : <PaymentsTable items={list.data.items} showDate={false} />}
            </div>
          </Card>
        </>
      )}
    </>
  );
}

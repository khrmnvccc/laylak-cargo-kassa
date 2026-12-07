import { Fragment, useState } from 'react';
import { Ban, ChevronLeft, ChevronRight, CircleOff, FileSpreadsheet, Minus, Plus, Scale, Upload, Wallet } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { printBalance } from '../lib/reports';
import { useCardMethods, useFold } from '../lib/methods';
import { PrintButton } from '../components/PrintButton';
import { FileMonthBar } from '../components/FileMonth';
import { ImportKassa } from '../components/ImportKassa';
import { useApi, useLive } from '../lib/live';
import { monthTitle, setFileMonth } from '../lib/fileMonth';
import { addDays, formatDate, groupDigits, methodColor, methodLabel, money, nowMs, rangeLabel, startOfMonth, timeOf, todayTashkent, weekday } from '../lib/format';
import { downloadKassaBook } from '../lib/excel';
import { can, kassaSources } from '../lib/perms';
import { EXPENSE_CATEGORIES } from '../lib/expenses';
import type { BalanceMonth, BalanceReport, Expense, ExpenseCategory, SourceBalance } from '../lib/types';
import { ExpenseDetail } from '../components/ExpenseDetail';
import { DatePicker, TimePicker } from '../components/Pickers';
import {
  Alert, Badge, Button, Card, CardHeader, EmptyState, ErrorState, Field, IconButton, Input, MethodBadge, Modal, PageHeader, Segmented, Select,
  SkeletonRows, Textarea, cx, td, th, useToast,
} from '../components/ui';

export { EXPENSE_CATEGORIES };
const ACCOUNTS = [
  { value: 'cash', label: '1-kassa · Naqd', color: 'var(--cash)', hint: 'Hozirgi qoldiq' },
  { value: 'card', label: '2-kassa · Karta', color: 'var(--card)', hint: 'Karta + Yandex + Pochta' },
] as const;
const accountLabel = (s: string) => (s === 'cash' ? '1-kassa · Naqd' : '2-kassa · Karta');

const categoryLabel = (c: string) => EXPENSE_CATEGORIES.find((x) => x.value === c)?.label ?? c;

const signed = (n: number) => (n > 0 ? `+${money(n)}` : n < 0 ? `−${money(-n)}` : money(0));
const parseDigits = (text: string) => Number(text.replace(/\D/g, '') || 0);
const digitsInput = (value: string) => { const d = value.replace(/\D/g, '').slice(0, 11); return d ? groupDigits(Number(d)) : ''; };

export default function Balance() {
  const { user } = useAuth();
  // The owner decides on the Ishchilar page who sees 1-kassa (naqd), 2-kassa (karta) or both.
  const allowed = kassaSources(user);
  const accounts = ACCOUNTS.filter((a) => allowed.includes(a.value));
  const both = accounts.length === 2;
  const today = todayTashkent();
  const [date, setDate] = useState(today);
  const { data, error, loading, reload } = useApi<BalanceReport>('/balance', { date }, { keep: true });
  // The 14-day table always ends today, so picking one of its days does not shift the list.
  const todays = useApi<BalanceReport>(date === today ? null : '/balance', { date: today }, { keep: true });
  const recent = (date === today ? data : todays.data || data)?.recent;
  const [openDay, setOpenDay] = useState<string | null>(null);
  const [modal, setModal] = useState<'expense' | 'adjust' | 'import' | 'month' | 'zero' | Expense | null>(null);
  const [draft, setDraft] = useState<ExpenseDraft | null>(null);
  // A page left open overnight moves on to the new day instead of staying on yesterday.
  const [shownToday, setShownToday] = useState(today);
  if (shownToday !== today) { setShownToday(today); if (date === shownToday) setDate(today); }

  const sources = data?.sources || [];
  const fold = useFold();
  const extras = useCardMethods().filter((m) => m.value !== 'card').map((m) => m.label);
  const sum = (k: keyof Omit<SourceBalance, 'source'>) => sources.reduce((s, r) => s + Number(r[k]), 0);
  const isToday = date === today;
  const activeExpenses = data?.expenses.filter((e) => !e.voided_at) || [];
  const expenseTotal = activeExpenses.reduce((s, e) => s + e.amount, 0);

  return (
    <>
      <PageHeader
        title="Kassa balansi"
        subtitle={both ? '1-kassa (naqd) va 2-kassa (karta): qancha pul borligi, kunlik rasxodlar' : `${accounts[0]?.label ?? 'Kassa'}: qancha pul borligi, kunlik rasxodlar`}
        collapse
        actions={<>
          {can(user, 'kassa.import') && <Button icon={<Upload className="size-4" />} onClick={() => setModal('import')}>Daftarni yuklash</Button>}
          <Button icon={<FileSpreadsheet className="size-4" />} onClick={() => setModal('month')}>Kassa Excel</Button>
          <PrintButton disabled={!data} run={() => data && printBalance(data, user.full_name)} />
          {can(user, 'kassa.adjust') && <Button icon={<Scale className="size-4" />} onClick={() => setModal('adjust')}>Qoldiqni tuzatish</Button>}
          {user.role === 'owner' && <Button icon={<CircleOff className="size-4" />} onClick={() => setModal('zero')}>Kassani 0 qilish</Button>}
          {can(user, 'expenses.create') && <Button variant="primary" icon={<Minus className="size-4" />} onClick={() => setModal('expense')}>Rasxod qoʻshish</Button>}
        </>}
      />

      {error && !data ? <Card><ErrorState message={error} onRetry={reload} /></Card> : (
        <>
          <section aria-label="Hozirgi qoldiq">
            <div className="grid gap-3 sm:gap-4 lg:grid-cols-[1.2fr_2fr]">
              <Card className="anim-rise flex flex-col justify-between">
                <div className="flex items-center gap-2 text-[13px] font-medium text-ink-2"><Wallet className="size-4" />{both ? 'Hozir jami pul' : 'Hozir kassada'}</div>
                {loading && !data ? <div className="skeleton mt-3 h-9 w-2/3" /> : (
                  <div className={cx('mt-2 text-[32px] font-semibold leading-tight tracking-tight num', sum('current') < 0 ? 'text-danger' : 'text-ink')}>{money(sum('current'))}</div>
                )}
                <p className="mt-2 text-xs leading-relaxed text-ink-3">Barcha tushumlar − rasxodlar ± tuzatishlar. Bekor qilingan yozuvlar hisobga olinmaydi.</p>
              </Card>
              <div className={cx('grid gap-3 sm:gap-4', both ? 'grid-cols-2' : 'grid-cols-1')}>
                {accounts.map((m) => {
                  const row = sources.find((s) => s.source === m.value);
                  return (
                    <Card key={m.value} className="anim-rise">
                      <div className="flex items-center gap-2 text-[13px] font-medium text-ink-2">
                        <span className="size-2 rounded-full" style={{ background: m.color }} />{m.label}
                      </div>
                      {loading && !data ? <div className="skeleton mt-3 h-7 w-3/4" /> : (
                        <div className={cx('mt-1.5 text-base font-semibold tracking-tight num min-[400px]:text-lg sm:text-2xl', (row?.current || 0) < 0 ? 'text-danger' : 'text-ink')}>{money(row?.current || 0)}</div>
                      )}
                      <div className="mt-1 text-xs text-ink-3">{m.hint}</div>
                    </Card>
                  );
                })}
              </div>
            </div>
          </section>

          <Card className={cx('mt-4 transition-opacity', loading && data && 'opacity-60')} padded={false}>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-4 sm:px-5">
              <div>
                <h3 className="text-[15px] font-semibold tracking-tight text-ink">Kunlik harakat</h3>
                <p className="mt-0.5 text-[13px] text-ink-3">{weekday(date)}, {formatDate(date)}{isToday ? ' · bugun' : ''}</p>
              </div>
              <div className="flex items-center gap-1">
                <IconButton label="Oldingi kun" onClick={() => setDate(addDays(date, -1))}><ChevronLeft className="size-4" /></IconButton>
                <DatePicker value={date} max={today} onChange={setDate} className="h-9" />
                <IconButton label="Keyingi kun" disabled={isToday} onClick={() => setDate(addDays(date, 1))} className="disabled:opacity-40"><ChevronRight className="size-4" /></IconButton>
                {!isToday && <Button size="sm" variant="ghost" onClick={() => setDate(today)}>Bugun</Button>}
              </div>
            </div>
            {data && (
              <ul className="mt-3 divide-y divide-line border-t border-line sm:hidden">
                {sources.map((r) => (
                  <li key={r.source} className="px-4 py-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="flex items-center gap-2 text-sm font-medium"><span className="size-2 rounded-full" style={{ background: methodColor(r.source) }} />{accountLabel(r.source)}</span>
                      <span className={cx('text-sm font-semibold num', r.closing < 0 && 'text-danger')}>{money(r.closing)}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-ink-3 num">
                      <span>Boshida {money(r.opening)}</span>
                      {r.income > 0 && <span className="text-up">+{money(r.income)}</span>}
                      {r.expense > 0 && <span className="text-down">−{money(r.expense)}</span>}
                      {r.adjustment !== 0 && <span>tuzatish {signed(r.adjustment)}</span>}
                    </div>
                  </li>
                ))}
                <li className="flex items-center justify-between gap-3 bg-surface-2/60 px-4 py-3 text-sm font-semibold">
                  <span>Jami</span><span className="num">{money(sum('closing'))}</span>
                </li>
              </ul>
            )}
            <div className={cx('mt-3 overflow-x-auto scrollbar-thin border-t border-line', data && 'hidden sm:block')}>
              {loading && !data ? <SkeletonRows rows={4} cols={6} /> : (
                <table className="w-full">
                  <thead className="border-b border-line bg-surface-2/60">
                    <tr>
                      <th className={th}>Hisob</th>
                      <th className={cx(th, 'text-right')}>Kun boshida</th>
                      <th className={cx(th, 'text-right')}>Tushum (+)</th>
                      <th className={cx(th, 'text-right')}>Rasxod (−)</th>
                      <th className={cx(th, 'text-right')}>Tuzatish</th>
                      <th className={cx(th, 'text-right')}>Kun oxirida</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {sources.map((r) => (
                      <tr key={r.source}>
                        <td className={td}>
                          <span className="flex items-center gap-2 font-medium"><span className="size-2 rounded-full" style={{ background: methodColor(r.source) }} />{accountLabel(r.source)}</span>
                          {r.source === 'card' && extras.length > 0 && <span className="ml-4 block text-xs text-ink-3">{extras.join(' va ')} ham shu yerga</span>}
                        </td>
                        <td className={cx(td, 'text-right text-ink-2 num')}>{money(r.opening)}</td>
                        <td className={cx(td, 'text-right num', r.income ? 'text-up' : 'text-ink-3')}>
                          {r.income ? `+${money(r.income)}` : '—'}
                          {r.source === 'card' && extras.length > 0 && (r.income_yandex > 0 || r.income_pochta > 0) && (() => {
                            // A method the owner hid here stays inside plain Karta.
                            const f = fold({ card: r.income - r.income_yandex - r.income_pochta, yandex: r.income_yandex, pochta: r.income_pochta })!;
                            return (
                              <span className="block text-xs text-ink-3">
                                {[['Karta', f.card], ['Yandex', f.yandex], ['Pochta', f.pochta]].filter(([, v]) => Number(v) > 0).map(([k, v]) => `${k} ${money(Number(v))}`).join(' · ')}
                              </span>
                            );
                          })()}
                        </td>
                        <td className={cx(td, 'text-right num', r.expense ? 'text-down' : 'text-ink-3')}>{r.expense ? `−${money(r.expense)}` : '—'}</td>
                        <td className={cx(td, 'text-right num', r.adjustment ? 'text-ink' : 'text-ink-3')}>{r.adjustment ? signed(r.adjustment) : '—'}</td>
                        <td className={cx(td, 'text-right font-semibold num', r.closing < 0 && 'text-danger')}>{money(r.closing)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="border-t border-line-strong bg-surface-2/60">
                    <tr>
                      <td className={cx(td, 'font-semibold')}>Jami</td>
                      <td className={cx(td, 'text-right font-semibold num')}>{money(sum('opening'))}</td>
                      <td className={cx(td, 'text-right font-semibold text-up num')}>+{money(sum('income'))}</td>
                      <td className={cx(td, 'text-right font-semibold num', sum('expense') ? 'text-down' : 'text-ink-3')}>{sum('expense') ? `−${money(sum('expense'))}` : money(0)}</td>
                      <td className={cx(td, 'text-right font-semibold num')}>{signed(sum('adjustment'))}</td>
                      <td className={cx(td, 'text-right font-semibold num')}>{money(sum('closing'))}</td>
                    </tr>
                  </tfoot>
                </table>
              )}
            </div>
          </Card>

          <div className="mt-4 grid items-start gap-4 xl:grid-cols-2">
            <Card padded={false}>
              <div className="flex items-start justify-between gap-3 px-4 pt-4 sm:px-5">
                <div>
                  <h3 className="text-[15px] font-semibold tracking-tight text-ink">Kunlik rasxod</h3>
                  <p className="mt-0.5 text-[13px] text-ink-3 num">{data ? `${activeExpenses.length} ta · jami ${money(expenseTotal)}` : ' '}</p>
                </div>
                {can(user, 'expenses.create') && <Button size="sm" icon={<Plus className="size-4" />} onClick={() => setModal('expense')}>Qoʻshish</Button>}
              </div>
              <div className="mt-3 border-t border-line">
                {loading && !data ? <SkeletonRows rows={3} cols={3} /> : !data?.expenses.length ? (
                  <EmptyState title="Bu kunda rasxod yoʻq" description="Kassadan yoki kartadan pul chiqsa, shu yerga yozing." />
                ) : (
                  <ul className="divide-y divide-line">
                    {data.expenses.map((e) => (
                      <li key={e.id}>
                        <button type="button" onClick={() => setModal(e)} className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-2 sm:px-5">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium text-ink">{categoryLabel(e.category)}</span>
                              <MethodBadge method={e.source} />
                              {e.voided_at && <Badge tone="danger"><Ban className="size-3" />Bekor qilingan</Badge>}
                            </div>
                            <div className="mt-0.5 truncate text-xs text-ink-3">{timeOf(e.spent_at)} · {e.created_by_name}{e.note ? ` · ${e.note}` : ''}</div>
                          </div>
                          <span className={cx('text-sm font-semibold num', e.voided_at ? 'text-ink-3 line-through' : 'text-down')}>−{money(e.amount)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {!!data?.adjustments.length && (
                  <div className="border-t border-line px-4 py-3 sm:px-5">
                    <div className="mb-2 text-xs font-medium text-ink-3">Qoldiq tuzatishlari</div>
                    <ul className="space-y-1.5">
                      {data.adjustments.map((a) => (
                        <li key={a.id} className="flex items-center justify-between gap-3 text-sm">
                          <span className="min-w-0 truncate text-ink-2">{timeOf(a.at)} · {accountLabel(a.source)} · {a.note} · {a.created_by_name}</span>
                          <span className="font-medium text-ink num">{signed(a.amount)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </Card>

            <Card padded={false}>
              <div className="px-4 pt-4 sm:px-5"><CardHeader title="Oxirgi 14 kun" subtitle={both ? 'Ikkala kassa boʻyicha tushum va rasxod' : `${accounts[0]?.label ?? ''} boʻyicha tushum va rasxod`} /></div>
              <div className="overflow-x-auto scrollbar-thin border-t border-line">
                {loading && !data ? <SkeletonRows rows={6} cols={4} /> : (
                  <table className="w-full">
                    <thead className="border-b border-line bg-surface-2/60">
                      <tr>
                        <th className={th}>Kun</th>
                        <th className={cx(th, 'text-right')}>Tushum</th>
                        <th className={cx(th, 'hidden text-right sm:table-cell')}>Rasxod</th>
                        <th className={cx(th, 'hidden text-right sm:table-cell xl:hidden 2xl:table-cell')}>Sof</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {recent?.map((d) => (
                        <Fragment key={d.day}>
                        <tr onClick={() => { setDate(d.day); setOpenDay((o) => (o === d.day ? null : d.day)); }} aria-expanded={openDay === d.day}
                          className={cx('cursor-pointer transition-colors hover:bg-surface-2', d.day === date && 'bg-surface-2')}>
                          <td className={td}>
                            <ChevronRight className={cx('mr-1 inline size-3.5 text-ink-3 transition-transform', openDay === d.day && 'rotate-90')} />
                            {formatDate(d.day, false)} <span className="text-ink-3">{weekday(d.day, true)}</span>
                          </td>
                          <td className={cx(td, 'text-right num', !d.income && 'text-ink-3')}>
                            {money(d.income)}
                            {d.expense > 0 && <span className="block text-xs text-down sm:hidden">−{money(d.expense)}</span>}
                          </td>
                          <td className={cx(td, 'hidden text-right num sm:table-cell', d.expense ? 'text-down' : 'text-ink-3')}>{d.expense ? `−${money(d.expense)}` : money(0)}</td>
                          <td className={cx(td, 'hidden text-right font-medium num sm:table-cell xl:hidden 2xl:table-cell', d.income - d.expense < 0 && 'text-danger')}>{signed(d.income - d.expense)}</td>
                        </tr>
                        {openDay === d.day && (
                          <tr className="bg-surface-2/60">
                            <td colSpan={4} className="px-4 pb-3 pt-1 sm:px-5">
                              <DaySplit day={d} allowed={allowed} />
                            </td>
                          </tr>
                        )}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </Card>
          </div>
        </>
      )}

      {modal === 'expense' && <ExpenseForm allowed={allowed} draft={draft} onClose={() => { setModal(null); setDraft(null); }} onFailed={(d) => { setDraft(d); setModal('expense'); }} />}
      {modal === 'month' && <MonthExport allowed={allowed} onClose={() => setModal(null)} />}
      {modal === 'import' && <ImportKassa allowed={allowed} categoryLabel={categoryLabel} onClose={() => setModal(null)} />}
      {modal === 'zero' && <ZeroKassa sources={sources} both={both} onClose={() => setModal(null)} />}
      {modal === 'adjust' && <AdjustForm allowed={allowed} sources={sources} onClose={() => setModal(null)} />}
      {modal && typeof modal === 'object' && <ExpenseDetail expense={modal} onClose={() => setModal(null)} onSaved={setModal} />}
    </>
  );
}

/** One day of the 14-day table opened up: how the takings split between cash and card. */
function DaySplit({ day, allowed }: { day: BalanceReport['recent'][number]; allowed: Array<'cash' | 'card'> }) {
  const f = useFold()({ card: day.card_income, yandex: day.yandex_income, pochta: day.pochta_income })!;
  const shown = useCardMethods().map((m) => m.value as string);
  const parts = [
    { label: 'Naqd', amount: day.cash_income, color: 'var(--cash)', src: 'cash', key: 'cash' },
    { label: 'Karta', amount: f.card, color: methodColor('card'), src: 'card', key: 'card' },
    { label: 'Yandex', amount: f.yandex, color: methodColor('yandex'), src: 'card', key: 'yandex' },
    { label: 'Pochta', amount: f.pochta, color: methodColor('pochta'), src: 'card', key: 'pochta' },
  ].filter((p) => allowed.includes(p.src as 'cash' | 'card') && (p.key === 'cash' || shown.includes(p.key)));
  const card = day.card_income + day.yandex_income + day.pochta_income;
  return (
    <div className="space-y-2 text-sm">
      <div className={cx('grid grid-cols-2 gap-2', parts.length > 2 && 'sm:grid-cols-4')}>
        {parts.map((p) => (
          <div key={p.label} className="rounded-lg border border-line bg-surface px-3 py-2">
            <div className="flex items-center gap-1.5 text-xs text-ink-3"><span className="size-2 rounded-full" style={{ background: p.color }} />{p.label}</div>
            <div className={cx('font-semibold num', !p.amount && 'text-ink-3')}>{money(p.amount)}</div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs text-ink-2">
        <span>Jami tushum: <b className="text-ink num">{money(day.income)}</b>{allowed.length === 2 && <> · naqd <b className="text-ink num">{money(day.cash_income)}</b> · kartaga <b className="text-ink num">{money(card)}</b></>}</span>
        {day.expense > 0 && <span>Rasxod: <b className="text-down num">−{money(day.expense)}</b>{allowed.length === 2 && <> · naqd <b className="text-ink num">{money(day.cash_expense)}</b> · karta <b className="text-ink num">{money(day.card_expense)}</b></>} · sof <b className="text-ink num">{signed(day.income - day.expense)}</b></span>}
      </div>
    </div>
  );
}

const nowTime = () => new Date(nowMs() + 5 * 3600_000).toISOString().slice(11, 16);

type ExpenseDraft = {
  amountText: string; source: 'cash' | 'card'; category: ExpenseCategory | ''; note: string; day: string; time: string;
  errors?: Record<string, string>;
};

// Saving closes the form at once and sends in the background, so a slow connection never holds the
// screen; if the server refuses or cannot be reached, the form comes back with everything still filled in.
function ExpenseForm({ allowed, draft, onClose, onFailed }: { allowed: Array<'cash' | 'card'>; draft: ExpenseDraft | null; onClose: () => void; onFailed: (d: ExpenseDraft) => void }) {
  const { bump } = useLive();
  const toast = useToast();
  const today = todayTashkent();
  const [amountText, setAmountText] = useState(draft?.amountText ?? '');
  const [source, setSource] = useState<'cash' | 'card'>(draft?.source ?? allowed[0] ?? 'cash');
  const [category, setCategory] = useState<ExpenseCategory | ''>(draft?.category ?? '');
  const [note, setNote] = useState(draft?.note ?? '');
  const [day, setDay] = useState(draft?.day ?? today);
  const [time, setTime] = useState(draft?.time ?? nowTime());
  const [errors, setErrors] = useState<Record<string, string>>(draft?.errors ?? {});

  function save() {
    const amount = parseDigits(amountText);
    const local: Record<string, string> = {};
    if (!amount) local.amount = 'Summani kiriting';
    if (!category) local.category = 'Toifani tanlang';
    if (category === 'boshqa' && note.trim().length < 3) local.note = '“Boshqa” uchun izoh yozing';
    if (!day) local.at = 'Sanani kiriting';
    else if (day > today) local.at = 'Kelajakdagi sana kiritib boʻlmaydi';
    setErrors(local);
    if (Object.keys(local).length) return;
    // Today with a time still ahead (a typo, or the form left open past midnight) is saved as now.
    const at = day === today && time > nowTime() ? nowTime() : (time || '12:00');
    const values: ExpenseDraft = { amountText, source, category, note, day, time };
    const label = `${categoryLabel(category)} · ${money(amount)} · ${methodLabel(source)}`;
    onClose();
    api('/expenses', { method: 'POST', body: { amount, source, category, note: note.trim(), spentAt: new Date(`${day}T${at}:00+05:00`).toISOString() } })
      .then(() => {
        toast({ tone: 'success', title: 'Rasxod yozildi', description: day === today ? label : `${formatDate(day)} · ${label}` });
        bump();
      })
      .catch((e) => {
        toast({ tone: 'error', title: 'Rasxod saqlanmadi', description: (e as Error).message });
        onFailed({ ...values, errors: e instanceof ApiError && e.fields ? e.fields : {} });
      });
  }

  return (
    <Modal open onClose={onClose} title="Rasxod qoʻshish" description="Kassadan yoki kartadan chiqqan pul"
      footer={<><Button onClick={onClose}>Bekor</Button><Button variant="primary" onClick={save}>Saqlash</Button></>}>
      <div className="space-y-4">
        <Field label="Summa" required htmlFor="ex-amount" error={errors.amount}>
          <div className="relative">
            <Input id="ex-amount" inputMode="numeric" value={amountText} onChange={(e) => setAmountText(digitsInput(e.target.value))} placeholder="0"
              className="h-12 pr-14 text-xl font-semibold num" invalid={Boolean(errors.amount)} autoComplete="off" autoFocus />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">soʻm</span>
          </div>
        </Field>
        <Field label="Qayerdan toʻlandi" required error={errors.source}>
          <Segmented className="flex w-full" value={source} onChange={setSource}
            options={[{ value: 'cash' as const, label: '1-kassa · Naqd' }, { value: 'card' as const, label: '2-kassa · Karta' }].filter((o) => allowed.includes(o.value))} />
        </Field>
        <Field label="Toifa" required htmlFor="ex-cat" error={errors.category}>
          <Select id="ex-cat" value={category} onChange={(e) => setCategory(e.target.value as ExpenseCategory)} className="w-full">
            <option value="">Tanlang…</option>
            {EXPENSE_CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </Select>
        </Field>
        <Field label="Izoh" htmlFor="ex-note" error={errors.note} hint={category === 'boshqa' ? 'Majburiy' : 'Ixtiyoriy'}>
          <Textarea id="ex-note" value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="Masalan: 200 ta paket" invalid={Boolean(errors.note)} />
        </Field>
        <Field label="Sana va vaqt" htmlFor="ex-day" error={errors.at}>
          <div className="flex flex-wrap items-center gap-2">
            <DatePicker id="ex-day" value={day} max={today} onChange={setDay} invalid={Boolean(errors.at)} />
            <TimePicker id="ex-time" value={time} onChange={setTime} />
            <Button size="sm" variant={day === today ? 'primary' : 'ghost'} onClick={() => setDay(today)}>Bugun</Button>
            <Button size="sm" variant={day === addDays(today, -1) ? 'primary' : 'ghost'} onClick={() => setDay(addDays(today, -1))}>Kecha</Button>
          </div>
        </Field>
      </div>
    </Modal>
  );
}

function MonthExport({ allowed, onClose }: { allowed: Array<'cash' | 'card'>; onClose: () => void }) {
  const toast = useToast();
  const today = todayTashkent();
  const lastMonthEnd = addDays(startOfMonth(today), -1);
  const quick = [
    { label: 'Shu oy', from: startOfMonth(today), to: today },
    { label: 'Oʻtgan oy', from: startOfMonth(lastMonthEnd), to: lastMonthEnd },
    { label: 'Oxirgi 30 kun', from: addDays(today, -29), to: today },
  ];
  // After "Kassani 0 qilish" this month's books start on that day.
  const zero = useApi<{ start: KassaStart | null }>('/kassa/start').data?.start?.date;
  const zeroDay = zero && zero > startOfMonth(today) && zero <= today ? zero : null;
  if (zeroDay) quick.unshift({ label: `${Number(zeroDay.slice(8))}-dan (0 qilingan)`, from: zeroDay, to: today });
  const [from, setFrom] = useState(quick[0].from);
  const [to, setTo] = useState(today);
  const [seenZero, setSeenZero] = useState<string | null>(null);
  if (zeroDay && seenZero !== zeroDay) { setSeenZero(zeroDay); if (from === startOfMonth(today)) setFrom(zeroDay); }
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState<'cash' | 'card'>(allowed[0] ?? 'cash');
  const valid = Boolean(from && to && from <= to && to <= today);

  async function download() {
    setBusy(true);
    try {
      await downloadKassaBook(await api<BalanceMonth>('/balance/month', { query: { from, to } }), source, categoryLabel);
      onClose();
    } catch (e) {
      toast({ tone: 'error', title: 'Excel tayyorlanmadi', description: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={() => !busy && onClose()} title="Kassa (Excel)" size="sm"
      description="Sizning Excel daftaringiz koʻrinishida: sana, bor boʻlgan summa, tushgan, ishlatilgan, qolgan summa va izoh."
      footer={<><Button onClick={onClose} disabled={busy}>Bekor</Button><Button variant="primary" loading={busy} disabled={!valid} onClick={download} icon={<FileSpreadsheet className="size-4" />}>Yuklab olish</Button></>}>
      <div className="space-y-4">
        {allowed.length > 1 && (
          <Field label="Qaysi kassa">
            <Segmented className="flex w-full" value={source} onChange={setSource}
              options={[{ value: 'cash' as const, label: '1-kassa · Naqd' }, { value: 'card' as const, label: '2-kassa · Karta' }]} />
          </Field>
        )}
        <div className="flex flex-wrap gap-1.5">
          {quick.map((q) => (
            <Button key={q.label} size="sm" variant={q.from === from && q.to === to ? 'primary' : 'ghost'} onClick={() => { setFrom(q.from); setTo(q.to); }}>{q.label}</Button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Qaysi kundan" htmlFor="xl-from">
            <DatePicker id="xl-from" value={from} max={today} onChange={setFrom} className="w-full" />
          </Field>
          <Field label="Qaysi kungacha" htmlFor="xl-to" error={from && to && from > to ? 'Boshlanish sanasidan oldin boʻlmasin' : undefined}>
            <DatePicker id="xl-to" value={to} min={from} max={today} onChange={setTo} className="w-full" />
          </Field>
        </div>
        <p className="text-xs text-ink-3">{valid ? rangeLabel(from, to) : 'Sanalarni tanlang'}. Birinchi kunning “bor boʻlgan summa”si — oʻsha kun boshidagi qoldiq.</p>
        <FileMonthBar files={[source === 'cash' ? 'kassa_naxt' : 'kassa_karta']} />
      </div>
    </Modal>
  );
}

interface KassaStart { date: string; at: string; mode: 'now' | 'day'; by: string | null }

/**
 * "Kassani 0 qilish" (owner): both kassas start again from 0. Nothing is deleted: one correction per kassa
 * brings the balance to 0, and the Excel files (site and evening report) start from that day.
 */
function ZeroKassa({ sources, both, onClose }: { sources: SourceBalance[]; both: boolean; onClose: () => void }) {
  const { bump } = useLive();
  const toast = useToast();
  const today = todayTashkent();
  const [mode, setMode] = useState<'now' | 'day'>('now');
  const [day, setDay] = useState(today);
  const [busy, setBusy] = useState(false);
  const last = useApi<{ start: KassaStart | null }>('/kassa/start').data?.start;

  async function save() {
    setBusy(true);
    try {
      const date = mode === 'day' ? day : today;
      await api('/kassa/zero', { method: 'POST', body: { confirm: true, mode, date } });
      setFileMonth(date.slice(0, 7));
      toast({ tone: 'success', title: 'Kassa 0 qilindi', description: `Hisob ${formatDate(date)} dan boshlanadi. Hech narsa oʻchmadi.` });
      bump();
      onClose();
    } catch (e) {
      toast({ tone: 'error', title: 'Bajarilmadi', description: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={() => !busy && onClose()} title="Kassani 0 qilish" size="sm"
      description="1-kassa va 2-kassa qoldigʻi 0 boʻladi. Eski toʻlov va rasxodlar oʻchmaydi."
      footer={<><Button onClick={onClose} disabled={busy}>Bekor</Button><Button variant="primary" loading={busy} onClick={save} icon={<CircleOff className="size-4" />}>0 qilish</Button></>}>
      <div className="space-y-4">
        {both && (
          <div className="space-y-1.5 rounded-lg border border-line bg-surface-2 px-3 py-2.5 text-sm">
            {sources.map((s) => (
              <div key={s.source} className="flex items-center justify-between">
                <span className="text-ink-3">{accountLabel(s.source)}</span>
                <span className="font-semibold text-ink num">{money(s.current)}</span>
              </div>
            ))}
          </div>
        )}
        <Segmented className="flex w-full" value={mode} onChange={setMode}
          options={[{ value: 'now' as const, label: 'Hozir' }, { value: 'day' as const, label: 'Kun boshidan' }]} />
        {mode === 'day' ? (
          <Field label="Qaysi kun boshida 0 boʻlsin" htmlFor="zero-day" hint="Shu kungi toʻlov va rasxodlar yangi hisobga kiradi">
            <DatePicker id="zero-day" value={day} max={today} onChange={setDay} className="w-full" />
          </Field>
        ) : (
          <p className="text-sm text-ink-2">Hozir kassada bor pul 0 boʻladi. Bundan keyingi toʻlov va rasxodlar yangi hisobga yoziladi.</p>
        )}
        <Alert tone="warn">
          Excel fayllar ({monthTitle((mode === 'day' ? day : today).slice(0, 7))} nomi bilan) va kechki hisobotdagi fayllar shu kundan boshlanadi.
          Masalan, 4-dekabrda bossangiz, 10-dekabrdagi hisobot 4-dekabrdan boshlanadi.
        </Alert>
        {last && <p className="text-xs text-ink-3">Oxirgi marta: {formatDate(last.date)}{last.by ? ` · ${last.by}` : ''}</p>}
      </div>
    </Modal>
  );
}

function AdjustForm({ allowed, sources, onClose }: { allowed: Array<'cash' | 'card'>; sources: SourceBalance[]; onClose: () => void }) {
  const { bump } = useLive();
  const toast = useToast();
  const [source, setSource] = useState<'cash' | 'card'>(allowed[0] ?? 'cash');
  const [mode, setMode] = useState<'actual' | 'plus' | 'minus'>('actual');
  const [amountText, setAmountText] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const current = sources.find((s) => s.source === source)?.current || 0;
  const value = parseDigits(amountText);
  const delta = mode === 'actual' ? value - current : mode === 'plus' ? value : -value;

  async function save() {
    const local: Record<string, string> = {};
    if (!amountText) local.amount = 'Summani kiriting';
    else if (!delta) local.amount = mode === 'actual' ? 'Qoldiq allaqachon shu summaga teng' : 'Summani kiriting';
    if (note.trim().length < 3) local.note = 'Sababini yozing';
    setErrors(local);
    if (Object.keys(local).length) return;
    setBusy(true);
    try {
      await api('/adjustments', { method: 'POST', body: { source, amount: delta, note: note.trim() } });
      toast({ tone: 'success', title: 'Qoldiq tuzatildi', description: `${accountLabel(source)} · ${signed(delta)}` });
      bump();
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.fields) setErrors(e.fields);
      toast({ tone: 'error', title: 'Saqlanmadi', description: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={() => !busy && onClose()} title="Qoldiqni tuzatish" description="Boshlangʻich qoldiq, sanoqdagi farq yoki olib chiqilgan pul"
      footer={<><Button onClick={onClose} disabled={busy}>Bekor</Button><Button variant="primary" loading={busy} onClick={save}>Saqlash</Button></>}>
      <div className="space-y-4">
        <Field label="Hisob" required htmlFor="adj-src">
          <Select id="adj-src" value={source} onChange={(e) => setSource(e.target.value as 'cash' | 'card')} className="w-full">
            {allowed.includes('cash') && <option value="cash">1-kassa · Naqd</option>}
            {allowed.includes('card') && <option value="card">2-kassa · Karta (Yandex va Pochta bilan)</option>}
          </Select>
        </Field>
        <div className="flex items-center justify-between rounded-lg border border-line bg-surface-2 px-3 py-2.5 text-sm">
          <span className="text-ink-3">Tizimdagi qoldiq</span>
          <span className="font-semibold text-ink num">{money(current)}</span>
        </div>
        <Segmented className="flex w-full" value={mode} onChange={(m) => { setMode(m); setErrors({}); }}
          options={[{ value: 'actual', label: 'Haqiqiy summa' }, { value: 'plus', label: 'Qoʻshish' }, { value: 'minus', label: 'Ayirish' }]} />
        <Field label={mode === 'actual' ? 'Sanab chiqilgan haqiqiy summa' : 'Summa'} required htmlFor="adj-amount" error={errors.amount}
          hint={mode === 'actual' && amountText ? <>Farq: <span className="font-medium text-ink num">{signed(delta)}</span> tuzatish sifatida yoziladi</> : undefined}>
          <div className="relative">
            <Input id="adj-amount" inputMode="numeric" value={amountText} onChange={(e) => setAmountText(digitsInput(e.target.value))} placeholder="0"
              className="h-12 pr-14 text-xl font-semibold num" invalid={Boolean(errors.amount)} autoComplete="off" />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">soʻm</span>
          </div>
        </Field>
        <Field label="Sabab" required htmlFor="adj-note" error={errors.note}>
          <Textarea id="adj-note" value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="Masalan: boshlangʻich qoldiq, kechki sanoq" invalid={Boolean(errors.note)} />
        </Field>
        <Alert tone="warn">Tuzatishni oʻchirib boʻlmaydi. Xato boʻlsa, teskari summali yangi tuzatish kiriting.</Alert>
      </div>
    </Modal>
  );
}

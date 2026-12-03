import { useEffect, useState } from 'react';
import { OPERATIONS_PAGE_SIZE } from '../lib/prefetch';
import { ChevronDown, ChevronLeft, ChevronRight, Download, Filter, Search, Upload, X } from 'lucide-react';
import { api } from '../lib/api';
import { useApi } from '../lib/live';
import { useCardMethods } from '../lib/methods';
import { cardTotal, methodLabel, money, rangeLabel } from '../lib/format';
import { downloadOtchyotXlsx } from '../lib/excel';
import type { Method, Payment, PaymentList, Summary } from '../lib/types';
import { DateRangePicker, presetRange, type Range } from '../components/DateRange';
import { PaymentsTable } from '../components/PaymentsTable';
import { ImportPayments } from '../components/ImportPayments';
import { PrintButton } from '../components/PrintButton';
import { FileMonthChip } from '../components/FileMonth';
import { useAuth } from '../lib/auth';
import { printOperations } from '../lib/reports';
import { Button, Card, CardBreakdown, EmptyState, ErrorState, IconButton, Input, PageHeader, Segmented, Select, SkeletonRows, cx, useToast } from '../components/ui';
import { can } from '../lib/perms';

const PAGE_SIZE = OPERATIONS_PAGE_SIZE;

export default function Operations({ params }: { params: URLSearchParams }) {
  const toast = useToast();
  const { user } = useAuth();
  const [range, setRange] = useState<Range>(() => presetRange(params.get('client') ? '30d' : '7d'));
  const [method, setMethod] = useState<'all' | 'card_all' | Method>('all');
  const cardMethods = useCardMethods();
  const [cardOpen, setCardOpen] = useState(false);
  const [worker, setWorker] = useState('');
  const [status, setStatus] = useState<'active' | 'voided' | 'all'>('active');
  const [search, setSearch] = useState(params.get('client') || '');
  const [debounced, setDebounced] = useState(search);
  const [page, setPage] = useState(0);
  // Filtr: a client's payments over all time, by their ID or by one of their order numbers (Buyurtma №).
  const [filterOpen, setFilterOpen] = useState(false);
  const [findBy, setFindBy] = useState<'order' | 'client'>('order');
  const [findText, setFindText] = useState('');
  const [find, setFind] = useState<{ by: 'order' | 'client'; value: string } | null>(null);
  const applyFind = () => {
    const value = findBy === 'order' ? findText.replace(/[\s#№]/g, '') : findText.trim().toUpperCase();
    setFind(value ? { by: findBy, value } : null);
    setFilterOpen(false);
  };
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  // A tapped payment notification comes here as ?payment=<id> and opens that payment.
  const [openId, setOpenId] = useState(params.get('payment'));
  useEffect(() => { if (params.get('payment')) setOpenId(params.get('payment')); }, [params]);
  const opened = () => { setOpenId(null); window.history.replaceState(null, '', '#/operations'); };

  useEffect(() => {
    const id = setTimeout(() => setDebounced(search.trim()), 300);
    return () => clearTimeout(id);
  }, [search]);
  useEffect(() => setPage(0), [range.from, range.to, method, worker, status, debounced, find?.by, find?.value]);

  const filters = {
    ...range,
    method: method === 'all' ? undefined : method,
    worker: worker || undefined,
    status,
    q: debounced || undefined,
    findBy: find?.by,
    find: find?.value,
  };
  const { data, error, loading, reload } = useApi<PaymentList>('/payments', { ...filters, limit: PAGE_SIZE, offset: page * PAGE_SIZE });
  const workers = useApi<Summary>('/summary', range);
  const workerOptions = (workers.data?.byWorker || []).filter((w) => !w.id.startsWith('legacy:'));
  const pages = data ? Math.max(1, Math.ceil(data.count / PAGE_SIZE)) : 1;

  async function exportXlsx() {
    setExporting(true);
    try {
      const all: Payment[] = [];
      for (let offset = 0; ; offset += 500) {
        const chunk = await api<PaymentList>('/payments', { query: { ...filters, limit: 500, offset } });
        all.push(...chunk.items);
        if (chunk.items.length < 500) break;
      }
      await downloadOtchyotXlsx(all);
    } catch (e) {
      toast({ tone: 'error', title: 'Eksport qilinmadi', description: (e as Error).message });
    } finally {
      setExporting(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Operatsiyalar"
        subtitle="Barcha kirimlar tarixi"
        collapse
        actions={<>
          {can(user, 'payments.import') && <Button icon={<Upload className="size-4" />} onClick={() => setImporting(true)}>Hisobotni yuklash</Button>}
          <Button icon={<Download className="size-4" />} loading={exporting} onClick={exportXlsx} disabled={!data?.count}>Excel</Button>
          <FileMonthChip files={['otchyot']} />
          <PrintButton disabled={!data?.count} run={() => printOperations(filters, [method === 'card_all' ? 'Karta (hammasi)' : method !== 'all' && methodLabel(method), status === 'voided' ? 'bekor qilinganlar' : status === 'all' ? 'faol va bekor qilinganlar' : '', debounced && `qidiruv: ${debounced}`].filter(Boolean).join(' · '), user.full_name)} />
        </>}
      />
      {importing && <ImportPayments onClose={() => setImporting(false)} />}

      <Card padded={false}>
        <div className="flex flex-col gap-3 border-b border-line p-3 sm:p-4 xl:flex-row xl:flex-wrap xl:items-center">
          <div className="relative flex-1 xl:min-w-[260px] xl:max-w-md">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="ID, mijoz ismi, izoh yoki ishchi boʻyicha qidirish" className="h-9 pl-9 pr-9" />
            {search && (
              <IconButton label="Tozalash" className="absolute right-0.5 top-1/2 size-8 -translate-y-1/2" onClick={() => setSearch('')}><X className="size-4" /></IconButton>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 xl:ml-auto">
            <Button size="sm" icon={<Filter className="size-4" />} onClick={() => { setFilterOpen((o) => !o); if (find) { setFindBy(find.by); setFindText(find.value); } }}
              aria-expanded={filterOpen} className={cx('h-9', find && 'ring-2 ring-[var(--primary)]')}>Filtr</Button>
            {!find && <DateRangePicker value={range} onChange={setRange} />}
            <Segmented value={method === 'cash' || method === 'all' ? method : 'card_all'} onChange={setMethod}
              options={[{ value: 'all', label: 'Hammasi' }, { value: 'cash', label: 'Naqd' }, { value: 'card_all', label: 'Karta' }]} />
            {method !== 'all' && method !== 'cash' && cardMethods.length > 1 && (
              <Segmented value={method} onChange={setMethod}
                options={[{ value: 'card_all', label: 'Barchasi' }, ...cardMethods.map((m) => ({ value: m.value, label: m.label }))]} />
            )}
            <Select value={worker} onChange={(e) => setWorker(e.target.value)} className="w-auto min-w-[150px]" aria-label="Ishchi">
              <option value="">Barcha ishchilar</option>
              {workerOptions.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </Select>
            <Select value={status} onChange={(e) => setStatus(e.target.value as typeof status)} className="w-auto" aria-label="Holat">
              <option value="active">Faol</option>
              <option value="voided">Bekor qilingan</option>
              <option value="all">Hammasi</option>
            </Select>
          </div>
        </div>

        {filterOpen && (
          <form className="anim-rise flex flex-col gap-2 border-b border-line bg-surface-2 p-3 sm:flex-row sm:items-center sm:p-4"
            onSubmit={(e) => { e.preventDefault(); applyFind(); }}>
            <Segmented value={findBy} onChange={(v) => { setFindBy(v); setFindText(''); }}
              options={[{ value: 'order', label: 'Buyurtma №' }, { value: 'client', label: 'Mijoz ID' }]} />
            <Input autoFocus value={findText} inputMode={findBy === 'order' ? 'numeric' : 'text'} autoComplete="off" spellCheck={false}
              onChange={(e) => setFindText(findBy === 'order' ? e.target.value.replace(/[^\d\s#№]/g, '').slice(0, 30) : e.target.value.toUpperCase().slice(0, 40))}
              placeholder={findBy === 'order' ? 'Masalan: 108949' : 'Masalan: SSS-102847'} className="h-9 sm:max-w-xs num" />
            <div className="flex gap-2">
              <Button type="submit" variant="primary" size="sm" className="h-9" disabled={!findText.trim()}>Koʻrsatish</Button>
              {find && <Button size="sm" className="h-9" onClick={() => { setFind(null); setFindText(''); setFilterOpen(false); }}>Filtrni olib tashlash</Button>}
            </div>
            <div className="text-xs text-ink-3 sm:ml-auto">Shu mijozning butun davrdagi barcha toʻlovlari chiqadi</div>
          </form>
        )}
        {find && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2 text-sm sm:px-4">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[color-mix(in_srgb,var(--primary)_12%,var(--surface))] px-3 py-1 font-medium text-ink">
              {find.by === 'order' ? `Buyurtma № ${find.value}` : `Mijoz ID ${find.value}`}
              <button type="button" aria-label="Filtrni olib tashlash" onClick={() => { setFind(null); setFindText(''); }} className="text-ink-3 hover:text-ink"><X className="size-3.5" /></button>
            </span>
            <span className="text-ink-3">
              {!data ? '' : find.by === 'order'
                ? (data.found?.length ? `Mijoz: ${data.found.join(', ')} · butun davr` : 'Bu buyurtma raqami hech bir toʻlovda yoki buyurtmada topilmadi')
                : 'Butun davr'}
            </span>
          </div>
        )}

        <div className="grid grid-cols-2 gap-px border-b border-line bg-line lg:grid-cols-5">
          {[
            ['Operatsiyalar', data ? String(data.count) : '—', ''],
            ['Reyslar', data ? `${Number(data.trips ?? 0)} ta` : '—', ''],
            ['Jami', data ? money(data.total) : '—', 'max-lg:col-span-2'],
            ['Naqd', data ? money(data.cash) : '—', ''],
          ].map(([k, v, span]) => (
            <div key={k} className={cx('bg-surface px-4 py-3', span)}>
              <div className="text-xs text-ink-3">{k}</div>
              <div className="mt-0.5 text-sm font-semibold text-ink num">{v}</div>
            </div>
          ))}
          <button type="button" onClick={() => setCardOpen((o) => !o)} aria-expanded={cardOpen} className="bg-surface px-4 py-3 text-left hover:bg-surface-2">
            <div className="flex items-center gap-1 text-xs text-ink-3">Karta<ChevronDown className={cx('size-3.5 transition-transform', cardOpen && 'rotate-180')} /></div>
            <div className="mt-0.5 text-sm font-semibold text-ink num">{data ? money(cardTotal(data)) : '—'}</div>
          </button>
        </div>
        {cardOpen && <div className="border-b border-line p-3"><CardBreakdown t={data} /></div>}

        {error && !data ? <ErrorState message={error} onRetry={reload} /> : loading ? <SkeletonRows rows={8} cols={6} /> : !data?.items.length ? (
          <EmptyState title="Operatsiya topilmadi" description={find ? 'Bu filtrga mos toʻlov yoʻq.' : `${rangeLabel(range.from, range.to)} oraligʻida filtrlarga mos toʻlov yoʻq.`} />
        ) : (
          <>
            <PaymentsTable items={data.items} openId={openId} onOpened={opened} />
            <div className="flex items-center justify-between border-t border-line px-4 py-3 text-sm text-ink-3">
              <span className="num">{page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, data.count)} / {data.count}</span>
              <div className="flex items-center gap-1">
                <IconButton label="Oldingi sahifa" disabled={page === 0} onClick={() => setPage((p) => p - 1)} className="disabled:opacity-40"><ChevronLeft className="size-4" /></IconButton>
                <span className="px-2 num">{page + 1} / {pages}</span>
                <IconButton label="Keyingi sahifa" disabled={page + 1 >= pages} onClick={() => setPage((p) => p + 1)} className="disabled:opacity-40"><ChevronRight className="size-4" /></IconButton>
              </div>
            </div>
          </>
        )}
      </Card>
    </>
  );
}

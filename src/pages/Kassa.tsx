import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Banknote, CheckCircle2, Coins, ChevronDown, FileSpreadsheet, ImagePlus, Printer, CreditCard, Loader2, Mail, Navigation, ReceiptText, Save, UserCheck, UserPlus, X } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi, useLive } from '../lib/live';
import { CARD_METHODS, PAY_GROUPS, cardTotal, dateTime, isCardMethod, groupDigits, methodLabel, money, nowIso, nowMs, timeOf, todayTashkent } from '../lib/format';
import type { Method, Payment, PaymentList, Summary } from '../lib/types';
import { PaymentsTable } from '../components/PaymentsTable';
import { ReceiptImport } from '../components/ReceiptImport';
import { printPaymentLabel } from '../lib/print';
import { TELEGRAM_MISS, photoDataUrl } from '../lib/photo';
import { useEntryMethods } from '../lib/methods';
import { useEntrySettings } from '../lib/entry';
import { MAX_ORDER_NOS, ORDER_NO_RE } from '../lib/entryConfig';
import { Alert, Button, Card, CardBreakdown, CardHeader, EmptyState, Field, Input, MethodBadge, Modal, PageHeader, SkeletonRows, Textarea, cx, useToast } from '../components/ui';
import { can } from '../lib/perms';
import { DateTimePicker } from '../components/Pickers';
import { ImportOrders } from '../components/ImportOrders';
import { KassaTrips, isPaidOrder, type StockOrder } from '../components/KassaTrips';
import { bookmarkText, clearBookmarkText } from '../lib/bookmarklet';

interface ClientInfo { client: { code: string; full_name: string | null }; stats: { total: number; count: number } }
const METHOD_ICONS = { cash: Banknote, card: CreditCard, yandex: Navigation, pochta: Mail };

type Errors = Partial<Record<'clientCode' | 'clientName' | 'amount' | 'method' | 'cashPart' | 'paidAt' | 'note' | 'photos' | 'trips' | 'orderNos', string>>;
const MAX_PHOTOS = 4;

/** What the kassa knows about an order number: brought in by the admin panel bookmark, and whether it is still owed. */
interface OrderInfo {
  no: string;
  status: 'unpaid' | 'paid' | 'prepaid' | 'missing';
  order?: { clientCode: string; code: string; clientName: string | null; amount: number; weight: number | null; places: number | null; transport: string | null };
  paidAt?: string;
  paidBy?: string | null;
}

function nowLocalInput(): string {
  const d = new Date(nowMs() + 5 * 3600_000);
  return d.toISOString().slice(0, 16);
}

export default function Kassa() {
  const { user } = useAuth();
  const { bump } = useLive();
  const toast = useToast();
  const today = todayTashkent();

  // "Mijozga berish" sends the client and the owed order numbers here: #/kassa?client=106457&orders=111111,222222
  const [prefill] = useState(() => {
    const p = new URLSearchParams(window.location.hash.split('?')[1] || '');
    return { client: (p.get('client') || '').toUpperCase().slice(0, 40), orders: (p.get('orders') || '').split(',').filter((n) => /^\d{6}$/.test(n)) };
  });
  const [clientCode, setClientCode] = useState(prefill.client);
  const [clientName, setClientName] = useState('');
  const [amountText, setAmountText] = useState('');
  const [method, setMethod] = useState<Method>('cash');
  // Aralash: part in cash, the rest by card; saved as two payments.
  const [mixed, setMixed] = useState(false);
  const [cashText, setCashText] = useState('');
  // Yandex / Pochta only when the owner has them switched on for payment entry.
  const entryMethods = useEntryMethods();
  // The owner decides in Sozlamalar whether the orders picture is required.
  const { photoRequired, orderNosRequired } = useEntrySettings();
  if (method !== 'cash' && !entryMethods.some((m) => m.value === method)) setMethod('card');
  const [cardOpen, setCardOpen] = useState(false);
  const [note, setNote] = useState('');
  // "Reyslar soni" for the daily report (otchyot) Excel; 1 unless the client brought more.
  const [trips, setTrips] = useState(prefill.orders.length > 1 ? String(Math.min(prefill.orders.length, MAX_ORDER_NOS)) : '1');
  // One six-digit order number (Buyurtma №) for each trip; the boxes follow "Reyslar soni".
  const [orderNos, setOrderNos] = useState<string[]>(prefill.orders.length ? prefill.orders.slice(0, MAX_ORDER_NOS) : ['']);
  const orderRefs = useRef<Array<HTMLInputElement | null>>([]);
  const tripCount = /^\d{1,3}$/.test(trips) ? Number(trips) : 0;
  const boxCount = Math.min(tripCount, MAX_ORDER_NOS);
  const filledOrderNos = orderNos.slice(0, boxCount).map((n) => n.trim()).filter(Boolean);
  // Each full order number is looked up once: how much it costs and whether it is paid.
  const [orderInfo, setOrderInfo] = useState<Record<string, OrderInfo>>({});
  // The sum was put there from the orders (not typed), so it follows them as numbers are added or removed.
  const amountAuto = useRef(false);
  // The admin panel bookmark opens this page with the new trip's orders.
  const canImport = can(user, 'orders.manage');
  const [importText] = useState(() => (canImport ? bookmarkText() : null));
  const [importing, setImporting] = useState(Boolean(importText));
  const [photos, setPhotos] = useState<string[]>([]);
  const [photoBusy, setPhotoBusy] = useState(false);
  const photoInput = useRef<HTMLInputElement>(null);
  const [customTime, setCustomTime] = useState(false);
  const [paidAtLocal, setPaidAtLocal] = useState(nowLocalInput);
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastSaved, setLastSaved] = useState<Payment | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [autoLabel, setAutoLabel] = useState(() => { try { return localStorage.getItem('lk-auto-label') === '1'; } catch { return false; } });
  const toggleAutoLabel = (on: boolean) => { setAutoLabel(on); try { localStorage.setItem('lk-auto-label', on ? '1' : '0'); } catch { /* ignore */ } };
  const [lookup, setLookup] = useState<{ state: 'idle' | 'loading' | 'found' | 'new'; info?: ClientInfo }>({ state: 'idle' });
  const [now, setNow] = useState(nowIso);
  const codeRef = useRef<HTMLInputElement>(null);
  // The client's trips still in the warehouse, shown big under the ID: tick the ones paid now, then cash or card.
  const canGive = can(user, 'orders.manage');
  const stockCode = (lookup.state === 'found' || lookup.state === 'new') && /\d{3,}/.test(clientCode.trim().toUpperCase()) ? clientCode.trim().toUpperCase() : '';
  const stock = useApi<{ code: string; items: StockOrder[] }>(stockCode ? `/orders/client/${encodeURIComponent(stockCode)}` : null);
  const stockItems = stock.data && stockCode ? stock.data.items : [];
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [handOver, setHandOver] = useState(true);
  const [issuingPaid, setIssuingPaid] = useState(false);
  useEffect(() => setPicked(new Set()), [stockCode]);
  const pickedOwed = stockItems.filter((o) => picked.has(o.id) && !isPaidOrder(o));
  const pickedPaid = stockItems.filter((o) => picked.has(o.id) && isPaidOrder(o));
  const pickMode = pickedOwed.length > 0;
  // While the client's trips are listed, they are ticked there: the number boxes below stay hidden unless asked for.
  const [manualNos, setManualNos] = useState(false);
  useEffect(() => setManualNos(false), [stockCode]);
  const listMode = stockItems.length > 0 && !manualNos;
  const pickedSum = pickedOwed.reduce((n, o) => n + Number(o.amount), 0);
  const togglePick = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const togglePickAll = (list: StockOrder[]) => setPicked((p) => {
    const n = new Set(p); const all = list.every((o) => n.has(o.id));
    for (const o of list) if (all) n.delete(o.id); else n.add(o.id);
    return n;
  });
  // Ticked trips fill the sum, the trip count and their order numbers.
  const pickKey = pickedOwed.map((o) => o.id).join(',');
  useEffect(() => {
    if (!pickKey) return;
    amountAuto.current = true;
    setAmountText(groupDigits(pickedSum));
    setTrips(String(pickedOwed.length));
    const nos = pickedOwed.map((o) => (o.order_no || '').replace(/\D/g, '')).map((n) => (/^\d{6}$/.test(n) ? n : ''));
    setOrderNos(nos.slice(0, MAX_ORDER_NOS));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickKey]);
  useEffect(() => {
    if (!listMode || pickKey) return;
    setOrderNos(['']); setTrips('1');
    if (amountAuto.current) { amountAuto.current = false; setAmountText(''); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listMode, pickKey]);
  async function issuePaidOnly() {
    setIssuingPaid(true);
    try {
      const r = await api<{ issued: number; sitePaid?: number; sitePayments?: number }>('/orders/issue', { method: 'POST', body: { ids: pickedPaid.map((o) => o.id) } });
      toast({ tone: 'success', title: `${normalizedCode}: ${r.issued} ta reys mijozga berildi`,
        description: r.sitePaid ? `laylak.top orqali toʻlangan ${r.sitePayments} tasi kassaga tushdi: ${money(r.sitePaid)} (karta)` : undefined });
      setPicked(new Set());
      stock.reload();
      bump();
    } catch (e) {
      toast({ tone: 'error', title: 'Saqlanmadi', description: (e as Error).message });
    } finally {
      setIssuingPaid(false);
    }
  }
  useEffect(() => {
    if (prefill.client && window.location.hash.includes('client=')) window.history.replaceState(null, '', '#/kassa');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const amount = Number(amountText.replace(/\D/g, '')) || 0;
  const cashPart = Number(cashText.replace(/\D/g, '')) || 0;
  const normalizedCode = clientCode.trim().toUpperCase();

  useEffect(() => {
    const id = setInterval(() => setNow(nowIso()), 15_000);
    return () => clearInterval(id);
  }, []);

  // Look up the client as the ID is typed. A scanner types very fast, so the state is only replaced when it
  // really changes: a new object on every key makes React stop with "Maximum update depth exceeded".
  useEffect(() => {
    if (!normalizedCode || !/^[A-Z0-9-]{1,40}$/.test(normalizedCode)) { setLookup((l) => (l.state === 'idle' ? l : { state: 'idle' })); return; }
    setLookup((l) => (l.state === 'loading' ? l : { state: 'loading' }));
    const timer = setTimeout(async () => {
      try {
        const info = await api<ClientInfo>(`/clients/${encodeURIComponent(normalizedCode)}`);
        setLookup({ state: 'found', info });
        if (info.client.full_name) setClientName((name) => name || info.client.full_name || '');
      } catch (e) {
        setLookup(e instanceof ApiError && e.status === 404 ? { state: 'new' } : { state: 'idle' });
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [normalizedCode]);

  async function addPhotos(files: Iterable<File>) {
    const list = [...files].filter((f) => f.type.startsWith('image/')).slice(0, MAX_PHOTOS);
    if (!list.length) return;
    setPhotoBusy(true);
    try {
      const urls = await Promise.all(list.map((f) => photoDataUrl(f)));
      setPhotos((prev) => [...prev, ...urls].slice(0, MAX_PHOTOS));
      setErrors((e) => ({ ...e, photos: undefined }));
    } catch (e) {
      setErrors((prev) => ({ ...prev, photos: (e as Error).message }));
    } finally {
      setPhotoBusy(false);
    }
  }

  // A screenshot copied to the clipboard can be pasted straight into the form (Ctrl+V).
  useEffect(() => {
    const onPaste = (ev: ClipboardEvent) => {
      if (receiptOpen) return;
      const files = [...(ev.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
      if (files.length) { ev.preventDefault(); void addPhotos(files); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [receiptOpen]);

  const toLook = filledOrderNos.filter((n) => ORDER_NO_RE.test(n) && !orderInfo[n]).join(',');
  useEffect(() => {
    if (!toLook) return;
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const { items } = await api<{ items: OrderInfo[] }>('/orders/lookup', { query: { nos: toLook } });
        if (live) setOrderInfo((all) => ({ ...all, ...Object.fromEntries(items.map((i) => [i.no, i])) }));
      } catch { /* the boxes simply show nothing */ }
    }, 200);
    return () => { live = false; clearTimeout(timer); };
  }, [toLook]);
  const typedOrders = filledOrderNos.map((n) => orderInfo[n]).filter((i): i is OrderInfo => Boolean(i));
  const owedOrders = typedOrders.filter((i) => i.status === 'unpaid' && i.order);
  const owedSum = owedOrders.reduce((sum, i) => sum + i.order!.amount, 0);
  const orderClients = [...new Set(typedOrders.filter((i) => i.order).map((i) => i.order!.clientCode))];
  const otherClient = normalizedCode && orderClients.find((c) => c !== normalizedCode && c !== normalizedCode.replace(/^.*?(\d{3,})$/, '$1'));
  // An empty ID and sum are filled in from the orders; a sum typed by hand is left alone.
  useEffect(() => {
    if (!clientCode && orderClients.length === 1) setClientCode(orderClients[0]);
    if (pickMode) return;
    if (amountAuto.current || !amountText) {
      amountAuto.current = owedSum > 0;
      setAmountText(owedSum ? groupDigits(owedSum) : '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owedSum, orderClients.join(',')]);

  const seesReports = can(user, 'reports.view');
  const todaySummary = useApi<Summary>(seesReports ? '/summary' : null, { from: today, to: today });
  const mine = useApi<PaymentList>('/payments', { from: today, to: today, worker: user.id, limit: 20 });

  function setOrderNo(i: number, value: string) {
    // A pasted list ("108949, 122943 …") fills this box and the ones after it.
    const found = value.match(/\d{6}/g);
    if (found && found.length > 1) {
      setOrderNos((list) => { const next = [...list]; found.slice(0, boxCount - i).forEach((n, k) => { next[i + k] = n; }); return next; });
      orderRefs.current[Math.min(i + found.length, boxCount - 1)]?.focus();
    } else {
      const digits = value.replace(/\D/g, '').slice(0, 6);
      setOrderNos((list) => { const next = [...list]; next[i] = digits; return next; });
      // A scanner or quick typing moves on to the next box by itself.
      if (digits.length === 6 && i + 1 < boxCount && !orderNos[i + 1]) orderRefs.current[i + 1]?.focus();
    }
    setErrors((er) => (er.orderNos ? { ...er, orderNos: undefined } : er));
  }

  function validate(): Errors {
    const e: Errors = {};
    if (!normalizedCode) e.clientCode = 'Mijoz ID raqamini kiriting';
    else if (!/^[A-Z0-9-]{1,40}$/.test(normalizedCode)) e.clientCode = 'ID faqat harf, raqam va “-” dan iborat boʻlsin';
    if (!amount) e.amount = 'Toʻlov summasini kiriting';
    else if (amount > 10_000_000_000) e.amount = 'Summa juda katta';
    if (clientName.length > 80) e.clientName = 'Ism juda uzun';
    if (note.length > 500) e.note = 'Izoh 500 belgidan oshmasin';
    if (mixed && amount && !(cashPart > 0 && cashPart < amount)) e.cashPart = 'Naqd qismi umumiy summadan kichik boʻlsin';
    if (!/^\d{1,3}$/.test(trips)) e.trips = 'Reyslar sonini kiriting';
    if (photoRequired && !photos.length) e.photos = 'Buyurtmalar rasmini yuklang';
    if (!e.trips) {
      if (filledOrderNos.some((n) => !ORDER_NO_RE.test(n))) e.orderNos = 'Buyurtma raqami 6 ta raqamdan iborat boʻlsin';
      else if (new Set(filledOrderNos).size !== filledOrderNos.length) e.orderNos = 'Bir xil buyurtma raqami ikki marta yozilgan';
      else if (listMode && !pickMode && orderNosRequired) e.orderNos = 'Toʻlanadigan reysni yuqoridagi roʻyxatdan belgilang';
      else if (orderNosRequired && !pickMode && filledOrderNos.length < tripCount) {
        e.orderNos = tripCount === 1 ? 'Buyurtma raqamini kiriting' : `${tripCount} ta buyurtma raqamini kiriting (${filledOrderNos.length} tasi yozilgan)`;
      }
    }
    if (customTime) {
      const t = Date.parse(`${paidAtLocal}:00+05:00`);
      if (!Number.isFinite(t)) e.paidAt = 'Sana va vaqtni toʻgʻri kiriting';
      else if (t > nowMs() + 60_000) e.paidAt = 'Kelajakdagi vaqtni kiritib boʻlmaydi';
    }
    return e;
  }

  function onSubmit(ev: FormEvent) {
    ev.preventDefault();
    setFormError(null);
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length) return;
    setConfirming(true);
  }

  async function save() {
    setSaving(true);
    setFormError(null);
    try {
      const { payment, telegram, handedOver, sitePaid } = await api<{ payment: Payment; telegram?: 'queued' | 'off'; handedOver?: number; sitePaid?: number }>('/payments', {
        method: 'POST',
        body: {
          clientCode: normalizedCode,
          clientName: clientName.trim(),
          amount,
          method,
          cashPart: mixed ? cashPart : undefined,
          note: note.trim(),
          trips: Number(trips),
          orderNos: filledOrderNos,
          orderIds: pickedOwed.map((o) => o.id),
          handOver: canGive && pickMode && handOver ? [...pickedOwed, ...pickedPaid].map((o) => o.id) : [],
          paidAt: customTime ? new Date(`${paidAtLocal}:00+05:00`).toISOString() : undefined,
          photos,
        },
      });
      setConfirming(false);
      setLastSaved(payment);
      if (autoLabel) printPaymentLabel(payment);
      toast({ tone: 'success', title: 'Toʻlov saqlandi', description: mixed
        ? `${payment.client_code} · naqd ${money(cashPart)} + ${methodLabel(method).toLowerCase()} ${money(amount - cashPart)}`
        : `${payment.client_code} · ${money(payment.amount)} · ${methodLabel(payment.method)}` });
      if (handedOver) toast({ tone: 'success', title: `${handedOver} ta reys mijozga berildi`, description: sitePaid ? `laylak.top orqali toʻlanganlari kassaga tushdi: ${money(sitePaid)} (karta)` : undefined });
      if (telegram === 'off') toast({ tone: 'error', title: photos.length ? 'Rasm adminga yuborilmadi' : 'Xabar adminga yuborilmadi', description: TELEGRAM_MISS[telegram] });
      setClientCode(''); setClientName(''); setAmountText(''); setCashText(''); setMixed(false); if (mixed) setMethod('cash'); setNote(''); setTrips('1'); setOrderNos(['']); setOrderInfo({}); amountAuto.current = false; setPhotos([]); setErrors({}); setCustomTime(false);
      setLookup({ state: 'idle' });
      setPicked(new Set());
      bump();
      setTimeout(() => codeRef.current?.focus(), 50);
    } catch (e) {
      setConfirming(false);
      if (e instanceof ApiError && e.fields) setErrors(e.fields as Errors);
      setFormError((e as Error).message);
      toast({ tone: 'error', title: 'Toʻlov saqlanmadi', description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const t = todaySummary.data?.totals;

  return (
    <>
      <PageHeader title="Toʻlov kiritish" subtitle="Saqlangan toʻlov barcha xodimlarga darhol koʻrinadi."
        actions={(
          <div className="flex w-full gap-2 sm:w-auto">
            {canImport && <Button className="flex-1 sm:flex-none" icon={<FileSpreadsheet className="size-4" />} onClick={() => setImporting(true)}>Buyurtmalarni yuklash</Button>}
            <Button className="flex-1 sm:flex-none" icon={<ReceiptText className="size-4" />} onClick={() => setReceiptOpen(true)}>Chek orqali</Button>
          </div>
        )} />
      {canImport && (
        <ImportOrders open={importing} text={importText} onClose={() => {
          setImporting(false); clearBookmarkText(); setOrderInfo({});
          if (window.location.hash.includes('import=')) window.history.replaceState(null, '', '#/kassa');
        }} />
      )}
      <ReceiptImport open={receiptOpen} onClose={() => setReceiptOpen(false)} onSaved={(list) => { if (list.length === 1) setLastSaved(list[0]); bump(); }} />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px]">
        <Card>
          <form onSubmit={onSubmit} noValidate className="space-y-4 sm:space-y-5">
            {lastSaved && (
              <div className="flex items-start gap-3 rounded-xl border border-[color-mix(in_srgb,var(--success)_25%,transparent)] bg-success-soft px-4 py-3 anim-rise">
                <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success" />
                <div className="min-w-0 flex-1 text-sm">
                  <div className="font-medium text-ink">Toʻlov muvaffaqiyatli saqlandi</div>
                  <div className="mt-0.5 text-ink-2 num">
                    {lastSaved.client_code}{lastSaved.client_name ? ` · ${lastSaved.client_name}` : ''} · {money(lastSaved.amount)} · {methodLabel(lastSaved.method)} · {timeOf(lastSaved.paid_at)}
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1.5">
                  <Button size="sm" icon={<Printer className="size-4" />} onClick={() => printPaymentLabel(lastSaved)}>Yorliq</Button>
                  <button type="button" className="text-xs font-medium text-ink-3 hover:text-ink" onClick={() => setLastSaved(null)}>Yopish</button>
                </div>
              </div>
            )}
            {formError && <Alert>{formError}</Alert>}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Mijoz ID raqami" required htmlFor="clientCode" error={errors.clientCode}
                hint={lookup.state === 'loading' ? <span className="inline-flex items-center gap-1"><Loader2 className="size-3 animate-spin" />Qidirilmoqda…</span>
                  : lookup.state === 'found' ? <span className="inline-flex items-center gap-1 text-success"><UserCheck className="size-3.5" />Mavjud mijoz · {lookup.info!.stats.count} ta toʻlov · {money(lookup.info!.stats.total)}</span>
                  : lookup.state === 'new' ? <span className="inline-flex items-center gap-1"><UserPlus className="size-3.5" />Yangi mijoz sifatida qoʻshiladi</span> : 'Masalan: LC-1024'}>
                <Input id="clientCode" ref={codeRef} value={clientCode} onChange={(e) => setClientCode(e.target.value.toUpperCase())} invalid={Boolean(errors.clientCode)}
                  placeholder="ID" autoComplete="off" autoCapitalize="characters" spellCheck={false} className="h-11 text-base font-medium num" autoFocus />
              </Field>
              <Field label="Mijoz ismi" htmlFor="clientName" error={errors.clientName} hint="Ixtiyoriy">
                <Input id="clientName" value={clientName} onChange={(e) => setClientName(e.target.value)} invalid={Boolean(errors.clientName)} placeholder="Ism familiya" className="h-11" />
              </Field>
            </div>
            {stockCode && (
              <>
              <KassaTrips code={stockCode} items={stockItems} loading={stock.loading} picked={picked} onToggle={togglePick} onToggleAll={togglePickAll}
                canIssue={canGive} handOver={handOver} onHandOver={setHandOver} onIssuePaidOnly={() => void issuePaidOnly()} issuing={issuingPaid} />
              {listMode && errors.orderNos && <div className="-mt-2 px-1 text-sm font-medium text-danger">{errors.orderNos}</div>}
              {listMode && !pickMode && (
                <button type="button" className="-mt-2 px-1 text-xs font-medium text-ink-3 underline-offset-2 hover:text-ink hover:underline" onClick={() => setManualNos(true)}>
                  Reys roʻyxatda yoʻqmi? Buyurtma raqamini qoʻlda yozish
                </button>
              )}
              </>
            )}

            <Field label="Toʻlov summasi" required htmlFor="amount" error={errors.amount}>
              <div className="relative">
                <Input id="amount" inputMode="numeric" value={amountText} invalid={Boolean(errors.amount)}
                  onChange={(e) => { const digits = e.target.value.replace(/\D/g, '').slice(0, 11); amountAuto.current = false; setAmountText(digits ? groupDigits(Number(digits)) : ''); }}
                  placeholder="0" className="h-12 pr-16 text-xl font-semibold tracking-tight num sm:h-14 sm:text-2xl" autoComplete="off" />
                <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm font-medium text-ink-3">soʻm</span>
              </div>
            </Field>

            <Field label="Toʻlov turi" required error={errors.method}>
              <div role="radiogroup" aria-label="Toʻlov turi" className="grid grid-cols-3 gap-2">
                {[...PAY_GROUPS, { value: 'mixed', label: 'Aralash', color: 'var(--ink-2)' }].map((m) => {
                  const Icon = m.value === 'cash' ? Banknote : m.value === 'card' ? CreditCard : Coins;
                  const active = m.value === 'mixed' ? mixed : !mixed && (m.value === 'cash' ? method === 'cash' : isCardMethod(method));
                  const pick = () => {
                    if (m.value === 'mixed') { setMixed(true); if (method === 'cash') setMethod('card'); return; }
                    setMixed(false); setErrors((er) => ({ ...er, cashPart: undefined }));
                    if (!(m.value === 'cash' ? method === 'cash' : isCardMethod(method))) setMethod(m.value as Method);
                  };
                  return (
                    <button key={m.value} type="button" role="radio" aria-checked={active} onClick={() => !active && pick()}
                      className={cx('flex h-11 items-center justify-center gap-2 rounded-lg border text-base font-medium transition-colors sm:h-12',
                        active ? 'border-transparent text-ink ring-2' : 'border-line bg-surface text-ink-2 hover:bg-surface-2')}
                      style={active ? { background: `color-mix(in srgb, ${m.color} 12%, var(--surface))`, ['--tw-ring-color' as string]: m.color } : undefined}>
                      <Icon className="size-4" style={{ color: m.color }} />{m.label}
                    </button>
                  );
                })}
              </div>
              {mixed && (
                <div className="anim-rise mt-2 grid grid-cols-2 gap-2 rounded-lg border border-line bg-surface-2 p-2">
                  <label className="block">
                    <span className="mb-1 flex items-center gap-1.5 px-1 text-xs text-ink-3"><Banknote className="size-3.5" style={{ color: 'var(--cash)' }} />Naqd qismi</span>
                    <Input inputMode="numeric" value={cashText} invalid={Boolean(errors.cashPart)} placeholder="0" autoComplete="off" className="h-10 font-semibold num"
                      onChange={(e) => { const d = e.target.value.replace(/\D/g, '').slice(0, 11); setCashText(d ? groupDigits(Number(d)) : ''); }} />
                  </label>
                  <div>
                    <span className="mb-1 flex items-center gap-1.5 px-1 text-xs text-ink-3"><CreditCard className="size-3.5" style={{ color: 'var(--card)' }} />Karta qismi</span>
                    <div className="flex h-10 items-center rounded-lg border border-line bg-surface px-3 text-base font-semibold text-ink num sm:text-sm">
                      {amount && cashPart < amount ? money(amount - cashPart) : '—'}
                    </div>
                  </div>
                  <div className={cx('col-span-2 px-1 text-xs', errors.cashPart ? 'text-danger' : 'text-ink-3')}>
                    {errors.cashPart || 'Umumiy summadan naqd berilganini yozing, qolgani karta boʻlib saqlanadi.'}
                  </div>
                </div>
              )}
              {isCardMethod(method) && entryMethods.length > 1 && (
                <div className="anim-rise mt-2 rounded-lg border border-line bg-surface-2 p-2">
                  <div className="mb-1.5 px-1 text-xs text-ink-3">Karta orqali qanday keldi?</div>
                  <div role="radiogroup" aria-label="Karta turi" className={cx('grid gap-1.5', entryMethods.length === 3 ? 'grid-cols-3' : 'grid-cols-2')}>
                    {entryMethods.map((m) => {
                      const Icon = METHOD_ICONS[m.value];
                      const active = method === m.value;
                      return (
                        <button key={m.value} type="button" role="radio" aria-checked={active} onClick={() => setMethod(m.value)}
                          className={cx('flex h-10 items-center justify-center gap-1.5 rounded-md border text-sm font-medium transition-colors',
                            active ? 'border-transparent bg-surface text-ink ring-2' : 'border-transparent text-ink-2 hover:bg-surface')}
                          style={active ? { ['--tw-ring-color' as string]: m.color } : undefined}>
                          <Icon className="size-3.5" style={{ color: m.color }} />{m.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </Field>

            <Field label="Buyurtmalar rasmi" required={photoRequired} error={errors.photos}
              hint={photoRequired ? 'Mijozning buyurtmalari koʻringan skrinshot. Saqlangach adminga Telegram orqali yuboriladi. Ctrl+V bilan ham qoʻyish mumkin'
                : 'Ixtiyoriy. Rasm qoʻshsangiz adminga Telegram orqali yuboriladi'}>
              <input ref={photoInput} type="file" accept="image/*" multiple hidden
                onChange={(e) => { if (e.target.files) void addPhotos(e.target.files); e.target.value = ''; }} />
              <div className="flex flex-wrap gap-2">
                {photos.map((src, i) => (
                  <div key={i} className="relative size-20 overflow-hidden sm:size-24 rounded-lg border border-line bg-surface-2">
                    <img src={src} alt={`Rasm ${i + 1}`} className="size-full object-cover" />
                    <button type="button" aria-label="Rasmni olib tashlash" onClick={() => setPhotos((p) => p.filter((_, k) => k !== i))}
                      className="absolute right-1 top-1 grid size-6 place-items-center rounded-full bg-[color-mix(in_srgb,var(--ink)_70%,transparent)] text-surface">
                      <X className="size-3.5" />
                    </button>
                  </div>
                ))}
                {photos.length < MAX_PHOTOS && (
                  <button type="button" onClick={() => photoInput.current?.click()} disabled={photoBusy}
                    className={cx('flex items-center justify-center gap-2 rounded-lg border border-dashed px-4 text-sm font-medium transition-colors',
                      photos.length ? 'size-20 flex-col sm:size-24' : 'h-14 w-full sm:h-24', errors.photos ? 'border-danger text-danger' : 'border-line text-ink-2 hover:bg-surface-2')}>
                    {photoBusy ? <Loader2 className="size-5 animate-spin" /> : <ImagePlus className="size-5" />}
                    {photos.length ? 'Yana' : 'Rasm yuklash'}
                  </button>
                )}
              </div>
            </Field>

            {/* Trips ticked in the list above carry their own count and order numbers, so these boxes are not shown then. */}
            <div className={cx('grid gap-3 sm:gap-4', !pickMode && !listMode && 'grid-cols-[5.5rem_minmax(0,1fr)] sm:grid-cols-[8rem_1fr]')}>
              {!pickMode && !listMode && (
                <Field label="Reyslar soni" htmlFor="trips" error={errors.trips}>
                  <Input id="trips" inputMode="numeric" value={trips} onChange={(e) => setTrips(e.target.value.replace(/\D/g, '').slice(0, 3))} invalid={Boolean(errors.trips)} className="num" />
                </Field>
              )}
              <Field label="Izoh" htmlFor="note" error={errors.note} hint="Ixtiyoriy">
                <Textarea id="note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Masalan: 3 ta posilka" rows={2} invalid={Boolean(errors.note)} />
              </Field>
            </div>

            {boxCount > 0 && !pickMode && !listMode && (
              <Field label={boxCount === 1 ? 'Buyurtma raqami' : `Buyurtma raqamlari · ${boxCount} ta`} required={orderNosRequired} error={errors.orderNos}
                hint={orderNosRequired ? 'Har bir reys uchun 6 xonali buyurtma raqami. Hammasi yozilmasa toʻlov saqlanmaydi'
                  : 'Ixtiyoriy. Har bir reys uchun 6 xonali buyurtma raqami'}>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                  {Array.from({ length: boxCount }, (_, i) => {
                    const v = orderNos[i] ?? '';
                    const bad = Boolean(errors.orderNos) && (v ? !ORDER_NO_RE.test(v) : orderNosRequired);
                    return (
                      <div key={i}>
                        <label className="relative block">
                          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-ink-3">№</span>
                          <Input ref={(el) => { orderRefs.current[i] = el; }} inputMode="numeric" value={v} invalid={bad} autoComplete="off"
                            aria-label={`${i + 1}-reys buyurtma raqami`} placeholder={boxCount > 1 ? `${i + 1}-reys` : '000000'}
                            onChange={(e) => setOrderNo(i, e.target.value)} className="h-10 pl-8 font-medium tracking-wider num" />
                        </label>
                        {ORDER_NO_RE.test(v) && <OrderLine info={orderInfo[v]} />}
                      </div>
                    );
                  })}
                </div>
                {owedOrders.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line bg-surface-2 px-3 py-2 text-sm">
                    <span className="text-ink-2">{owedOrders.length === 1 ? 'Toʻlashi kerak' : `${owedOrders.length} ta buyurtma, jami`}</span>
                    <b className="text-base text-ink num">{money(owedSum)}</b>
                    {amount !== owedSum && (
                      <button type="button" className="ml-auto text-xs font-medium text-primary hover:underline"
                        onClick={() => { amountAuto.current = true; setAmountText(groupDigits(owedSum)); setErrors((er) => ({ ...er, amount: undefined })); }}>
                        Summaga yozish
                      </button>
                    )}
                  </div>
                )}
                {otherClient && <div className="mt-1 text-xs text-warn">Diqqat: bu buyurtma boshqa mijozniki ({otherClient}), Mijoz ID ni tekshiring</div>}
                {tripCount > MAX_ORDER_NOS && <div className="mt-1 text-xs text-danger">Bir toʻlovda {MAX_ORDER_NOS} tadan koʻp reys boʻlsa, toʻlovni boʻlib kiriting</div>}
              </Field>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Sana va vaqt" error={errors.paidAt}
                hint={can(user, 'payments.backdate') ? (customTime ? 'Oʻtgan sanani kiritish' : 'Saqlash vaqtida avtomatik qoʻyiladi') : 'Server vaqti boʻyicha avtomatik qoʻyiladi'}>
                {customTime ? (
                  <DateTimePicker value={paidAtLocal} max={nowLocalInput()} onChange={setPaidAtLocal} invalid={Boolean(errors.paidAt)} />
                ) : (
                  <div className="flex h-10 items-center justify-between rounded-lg border border-line bg-surface-2 px-3 text-sm text-ink-2">
                    <span className="num">{dateTime(now)}</span>
                    {can(user, 'payments.backdate') && (
                      <button type="button" className="text-xs font-medium text-ink hover:underline" onClick={() => { setPaidAtLocal(nowLocalInput()); setCustomTime(true); }}>Oʻzgartirish</button>
                    )}
                  </div>
                )}
              </Field>
              <Field label="Operatsiyani kiritgan ishchi" className="hidden sm:block">
                <div className="flex h-10 items-center rounded-lg border border-line bg-surface-2 px-3 text-sm text-ink-2">{user.full_name}</div>
              </Field>
            </div>

            <div className="flex flex-col-reverse gap-3 border-t border-line pt-4 sm:flex-row sm:pt-5 sm:items-center sm:justify-between">
              <label className="flex cursor-pointer items-center gap-2 text-sm text-ink-2">
                <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={autoLabel} onChange={(e) => toggleAutoLabel(e.target.checked)} />
                Saqlagach yorliqni chop etish (76×130)
              </label>
              <Button type="submit" variant="primary" size="lg" icon={<Save className="size-4" />} className="sm:min-w-[200px]">Toʻlovni saqlash</Button>
            </div>
          </form>
        </Card>

        <div className="space-y-4">
          {seesReports && (
            <Card>
              <CardHeader title="Bugungi kassa" subtitle="Barcha xodimlar boʻyicha" />
              {todaySummary.loading ? <div className="skeleton h-24" /> : (
                <div className="space-y-3">
                  <div>
                    <div className="text-xs text-ink-3">Jami tushum</div>
                    <div className="text-2xl font-semibold tracking-tight text-ink num">{money(t?.total || 0)}</div>
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-sm">
                    <Mini label="Naqd" value={money(t?.cash || 0)} color="var(--cash)" />
                    <button type="button" onClick={() => setCardOpen((o) => !o)} aria-expanded={cardOpen} className="text-left">
                      <Mini label="Karta" value={money(cardTotal(t))} color="var(--card)" open={cardOpen} />
                    </button>
                  </div>
                  {cardOpen && <CardBreakdown t={t} />}
                  <div className="text-xs text-ink-3">{t?.count || 0} ta operatsiya</div>
                </div>
              )}
            </Card>
          )}
          <Card padded={false}>
            <div className="px-4 pb-3 pt-4 sm:px-5">
              <h3 className="text-[15px] font-semibold tracking-tight text-ink">Siz bugun kiritganlar</h3>
              <p className="mt-0.5 text-[13px] text-ink-3 num">{mine.data ? `${mine.data.count} ta · ${money(mine.data.total)}` : ' '}</p>
            </div>
            <div className="border-t border-line">
              {mine.loading ? <SkeletonRows rows={3} cols={2} /> : !mine.data?.items.length ? (
                <EmptyState title="Bugun hali toʻlov kiritmadingiz" />
              ) : (
                <PaymentsTable items={mine.data.items} list />
              )}
            </div>
          </Card>
        </div>
      </div>

      <Modal open={confirming} onClose={() => !saving && setConfirming(false)} title="Toʻlovni tasdiqlang" description="Maʼlumotlar toʻgʻriligini tekshiring" size="sm"
        footer={<>
          <Button onClick={() => setConfirming(false)} disabled={saving}>Tahrirlash</Button>
          <Button variant="primary" loading={saving} onClick={save} data-autofocus icon={<Save className="size-4" />}>Saqlash</Button>
        </>}>
        <div className="rounded-xl border border-line bg-surface-2 px-4 py-4 text-center">
          <div className="text-xs text-ink-3">Summa</div>
          <div className="mt-1 text-[28px] font-semibold tracking-tight text-ink num">{money(amount)}</div>
          {mixed ? (
            <div className="mt-2 flex flex-wrap justify-center gap-1.5">
              <MethodBadge method="cash" /><span className="text-sm text-ink-2 num">{money(cashPart)}</span>
              <span className="text-ink-3">+</span>
              <MethodBadge method={method} /><span className="text-sm text-ink-2 num">{money(amount - cashPart)}</span>
            </div>
          ) : <div className="mt-2"><MethodBadge method={method} /></div>}
        </div>
        <dl className="mt-3 divide-y divide-line text-sm">
          <Row k="Mijoz ID" v={normalizedCode} />
          <Row k="Mijoz ismi" v={clientName.trim() || '—'} />
          <Row k="Reyslar soni" v={trips} />
          {filledOrderNos.length > 0 && <Row k="Buyurtma №" v={filledOrderNos.join(', ')} />}
          {pickMode && canGive && handOver && <Row k="Mijozga beriladi" v={`${pickedOwed.length + pickedPaid.length} ta reys`} />}
          <Row k="Sana va vaqt" v={customTime ? dateTime(new Date(`${paidAtLocal}:00+05:00`).toISOString()) : 'Hozir'} />
          <Row k="Ishchi" v={user.full_name} />
          {note.trim() && <Row k="Izoh" v={note.trim()} />}
        </dl>
        {photos.length > 0 && (
          <div className="mt-3 flex gap-2 overflow-x-auto">
            {photos.map((src, i) => <img key={i} src={src} alt={`Rasm ${i + 1}`} className="h-20 rounded-md border border-line object-cover" />)}
          </div>
        )}
      </Modal>
    </>
  );
}

function Mini({ label, value, color, open }: { label: string; value: string; color?: string; open?: boolean }) {
  return (
    <div className={cx('rounded-lg border bg-surface-2 px-2.5 py-2', open ? 'border-[var(--card)]' : 'border-line')}>
      <div className="flex items-center gap-1.5 text-xs text-ink-3">
        {color && <span className="size-1.5 rounded-full" style={{ background: color }} />}{label}
        {open !== undefined && <ChevronDown className={cx('ml-auto size-3.5 transition-transform', open && 'rotate-180')} />}
      </div>
      <div className="mt-0.5 truncate text-[13px] font-semibold text-ink num">{value}</div>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-start justify-between gap-4 py-2.5">
      <dt className="text-ink-3">{k}</dt>
      <dd className="text-right font-medium text-ink">{v}</dd>
    </div>
  );
}

/** Under an order number box: whose order it is and how much is owed, or that it is paid or unknown. */
function OrderLine({ info }: { info?: OrderInfo }) {
  if (!info) return <div className="mt-1 flex items-center gap-1 px-1 text-xs text-ink-3"><Loader2 className="size-3 animate-spin" />Qidirilmoqda…</div>;
  const o = info.order;
  const what = o ? [o.code || o.clientCode, o.weight != null ? `${o.weight} kg` : ''].filter(Boolean).join(' · ') : '';
  if (info.status === 'missing') return <div className="mt-1 px-1 text-xs text-ink-3">Kassada yoʻq (yuklanmagan)</div>;
  if (info.status !== 'unpaid') {
    return (
      <div className="mt-1 px-1 text-xs font-medium text-danger">
        {info.status === 'prepaid' ? 'Admin panelda toʻlangan' : 'Allaqachon toʻlangan'}{info.paidAt ? ` · ${dateTime(info.paidAt)}` : ''}{info.paidBy ? ` · ${info.paidBy}` : ''}
      </div>
    );
  }
  return (
    <div className="mt-1 px-1 text-xs leading-snug">
      <div className="font-semibold text-success num">{money(o!.amount)}</div>
      <div className="truncate text-ink-3 num" title={o!.clientName || undefined}>{what}{o!.clientName ? ` · ${o!.clientName}` : ''}</div>
    </div>
  );
}

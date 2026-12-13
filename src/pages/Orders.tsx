import { useEffect, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { BadgeCheck, Copy, FileSpreadsheet, Loader2, PackageCheck, Pencil, X, Plus, Printer, ScanLine, Search, Trash2, UserCheck } from 'lucide-react';
import { LaylakSync } from '../components/LaylakSync';
import { ImportOrders } from '../components/ImportOrders';
import { ClientOrders } from '../components/ClientOrders';
import { TransportTag } from '../components/KassaTrips';
import { navigate } from '../lib/router';
import { bookmarkText, clearBookmarkText } from '../lib/bookmarklet';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi, useLive } from '../lib/live';
import { formatDate, groupDigits, methodLabel, money, todayTashkent } from '../lib/format';
import { printOrderSticker, printStickers } from '../lib/print';
import { StickerFormatPicker, useStickerFormat } from '../components/StickerFormatPicker';
import { openSticker } from '../lib/scanner';
import { can } from '../lib/perms';
import type { Order } from '../lib/types';
import { Alert, Badge, Button, Card, EmptyState, Field, Input, Modal, PageHeader, Segmented, SkeletonRows, td, th, useToast } from '../components/ui';
import { DatePicker } from '../components/Pickers';

type Errors = Partial<Record<'clientCode' | 'amount' | 'places' | 'weight' | 'receivedAt', string>>;
const EMPTY = { clientCode: '', clientName: '', phone: '', orderNo: '', transport: 'Avia', places: '1', weight: '', amountText: '', receivedAt: '', note: '' };
// One list at a time: the trips in the warehouse still to be paid, the paid ones waiting to be picked up,
// and the ones already handed over.
// "Turib qolgan": in the warehouse 15 days or more, paid or not, apart from the other two (as on the admin panel).
type View = 'unpaid' | 'paid' | 'stale' | 'issued';
/** A link such as #/orders?pay=paid (or the older ?status=…, ?place=issued) opens that list. */
const hashParams = () => new URLSearchParams(window.location.hash.split('?')[1] || '');
const viewFromHash = (): View => {
  const p = hashParams();
  if (p.get('place') === 'issued' || p.get('status') === 'issued' || p.get('view') === 'issued') return 'issued';
  const v = p.get('view') || p.get('pay') || p.get('status');
  return v === 'paid' ? 'paid' : v === 'stale' ? 'stale' : 'unpaid';
};
const VIEW_QUERY: Record<View, { place: string; pay: string; age: string }> = {
  unpaid: { place: 'stock', pay: 'unpaid', age: 'fresh' }, paid: { place: 'stock', pay: 'paid', age: 'fresh' },
  stale: { place: 'stock', pay: '', age: 'stale' }, issued: { place: 'issued', pay: '', age: '' },
};
const VIEW_TITLE: Record<View, string> = { unpaid: 'Toʻlanmagan', paid: 'Toʻlangan, olib ketilmagan', stale: 'Turib qolgan', issued: 'Berilgan' };
interface Stats { stockUnpaid: number; stockUnpaidAmount: number; stockPaid: number; stockPaidAmount: number; sitePaid: number; sitePaidAmount: number; stale?: number; staleAmount?: number; stalePaid?: number; staleDays?: number }
/** Days since the order came in, by Tashkent's date. */
const daysIn = (receivedAt: string) => Math.max(0, Math.round((Date.parse(todayTashkent()) - Date.parse(String(receivedAt).slice(0, 10))) / 86_400_000));

export default function Orders() {
  const { user } = useAuth();
  const { bump } = useLive();
  const toast = useToast();
  const [form, setForm] = useState({ ...EMPTY, receivedAt: todayTashkent() });
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [known, setKnown] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [view, setView] = useState<View>(viewFromHash);
  const [limit, setLimit] = useState(200);
  // Correcting an order uses the same form as a new one.
  const [editing, setEditing] = useState<Order | null>(null);
  const [manual, setManual] = useState('');
  const [removing, setRemoving] = useState<Order | null>(null);
  const [prepaying, setPrepaying] = useState<Order | null>(null);
  const [prepaySaving, setPrepaySaving] = useState(false);
  const [printingList, setPrintingList] = useState(false);
  const [format, setFormat] = useStickerFormat();
  const [creating, setCreating] = useState(false);
  // Opened by the admin panel bookmark: the list comes with the tab.
  const [importText] = useState(bookmarkText);
  const [importing, setImporting] = useState(Boolean(importText));
  // "Mijozga berish": one client's trips in the warehouse, by ID (#/orders?give=106457 opens it).
  const [giving, setGiving] = useState(() => hashParams().has('give'));
  const [giveCode] = useState(() => hashParams().get('give') || '');
  // Search once typing pauses, not on every key.
  const [debounced, setDebounced] = useState(q.trim());
  useEffect(() => {
    const id = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(id);
  }, [q]);
  useEffect(() => setLimit(200), [debounced, view]);
  const list = useApi<{ items: Order[]; total: number; totalAmount: number }>('/orders', { q: debounced, ...VIEW_QUERY[view], limit: limit > 200 ? limit : '' }, { keep: true });
  // How many trips each list holds, shown on its tab.
  const stats = useApi<Stats>('/orders/stats');
  // Orders entered twice; only someone who may delete stickers is shown them.
  const dups = useApi<{ groups: Order[][] }>(can(user, 'orders.delete') ? '/orders/duplicates' : null);
  const dupGroups = dups.data?.groups || [];
  const extraCopies = dupGroups.reduce((n, g) => n + g.length - 1, 0);
  const [showDups, setShowDups] = useState(false);
  // Ticked orders still in stock, handed over together.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [issuing, setIssuing] = useState(false);
  const [issueSaving, setIssueSaving] = useState(false);
  const [deletingMany, setDeletingMany] = useState(false);
  useEffect(() => setPicked(new Set()), [debounced, view]);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const code = form.clientCode.trim().toUpperCase();
  const amount = Number(form.amountText.replace(/\D/g, '')) || 0;

  // A known client fills in the name and phone by itself.
  useEffect(() => {
    setKnown(null);
    if (!/^[A-Z0-9-]{3,40}$/.test(code)) return;
    const timer = setTimeout(async () => {
      try {
        const info = await api<{ client: { code: string; full_name: string | null; phone: string | null } }>(`/clients/${encodeURIComponent(code)}`);
        setKnown(info.client.code);
        setForm((f) => ({ ...f, clientName: f.clientName || info.client.full_name || '', phone: f.phone || info.client.phone || '' }));
      } catch { /* a new client */ }
    }, 350);
    return () => clearTimeout(timer);
  }, [code]);

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    const e: Errors = {};
    if (!code) e.clientCode = 'Mijoz ID raqamini kiriting';
    if (!amount) e.amount = 'Toʻlanadigan summani kiriting';
    setErrors(e);
    setFormError(null);
    if (Object.keys(e).length) return;
    setSaving(true);
    if (editing) {
      try {
        const { order } = await api<{ order: Order }>(`/orders/${editing.id}`, {
          method: 'PATCH',
          body: {
            clientCode: code, clientName: form.clientName.trim(), phone: form.phone.trim(), orderNo: form.orderNo.trim(),
            transport: form.transport, places: form.places, weight: form.weight, amount, receivedAt: form.receivedAt, note: form.note.trim(),
          },
        });
        toast({ tone: 'success', title: 'Buyurtma saqlandi', description: `${order.client_code} · ${money(order.amount)}` });
        closeForm();
        bump();
      } catch (err) {
        setFormError((err as Error).message);
      } finally {
        setSaving(false);
      }
      return;
    }
    try {
      const { order } = await api<{ order: Order }>('/orders', {
        method: 'POST',
        body: {
          clientCode: code, clientName: form.clientName.trim(), phone: form.phone.trim(), orderNo: form.orderNo.trim(),
          transport: form.transport, places: form.places, weight: form.weight, amount, receivedAt: form.receivedAt,
        },
      });
      await printOrderSticker(order);
      toast({ tone: 'success', title: 'Stiker tayyor', description: `${order.client_code} · ${money(order.amount)} · ${order.scan_code}` });
      setForm({ ...EMPTY, transport: form.transport, receivedAt: form.receivedAt });
      setErrors({});
      setCreating(false);
      bump();
    } catch (err) {
      if (err instanceof ApiError && err.fields) setErrors(err.fields as Errors);
      setFormError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function startEdit(o: Order) {
    setEditing(o);
    setErrors({});
    setFormError(null);
    setForm({
      clientCode: o.client_code, clientName: o.client_name || '', phone: o.phone || '', orderNo: o.order_no || '', transport: o.transport || '',
      places: o.places ? String(o.places) : '', weight: o.weight ? String(o.weight) : '', amountText: groupDigits(Number(o.amount)), receivedAt: o.received_at, note: o.note || '',
    });
  }

  function closeForm() {
    setCreating(false);
    if (editing) { setEditing(null); setForm({ ...EMPTY, receivedAt: todayTashkent() }); }
  }

  async function remove() {
    if (!removing) return;
    try {
      await api(`/orders/${removing.id}`, { method: 'DELETE' });
      toast({ tone: 'success', title: 'Stiker oʻchirildi', description: removing.scan_code });
      bump();
    } catch (e) {
      toast({ tone: 'error', title: 'Oʻchirilmadi', description: (e as Error).message });
    } finally {
      setRemoving(null);
    }
  }

  async function setPrepaid(o: Order, prepaid: boolean) {
    setPrepaySaving(true);
    try {
      await api(`/orders/${o.id}/prepaid`, { method: 'POST', body: { prepaid } });
      toast({ tone: 'success', title: prepaid ? 'Toʻlangan deb belgilandi' : 'Belgi olib tashlandi', description: `${o.client_code} · ${money(o.amount)}` });
      bump();
      setPrepaying(null);
    } catch (e) {
      toast({ tone: 'error', title: 'Saqlanmadi', description: (e as Error).message });
    } finally {
      setPrepaySaving(false);
    }
  }

  const items = list.data?.items || [];
  const inStock = items.filter((o) => !o.issued_at);
  const pickedOrders = inStock.filter((o) => picked.has(o.id));
  const pickedUnpaid = pickedOrders.filter((o) => !o.payment_id && !o.prepaid_at).length;
  const allPicked = inStock.length > 0 && pickedOrders.length === inStock.length;
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const toggleAll = () => setPicked(allPicked ? new Set() : new Set(inStock.map((o) => o.id)));

  // Owner only: every order taken off, to load the admin panel's tabs again from scratch.
  const [wipe, setWipe] = useState<{ deleting: number; amount: number; kept: number; linked: number } | null>(null);
  const [wipePaid, setWipePaid] = useState(false);
  const [wipeTyped, setWipeTyped] = useState('');
  const [wipeBusy, setWipeBusy] = useState(false);
  async function openWipe(withPaid = wipePaid) {
    try {
      setWipe(await api<{ deleting: number; amount: number; kept: number; linked: number }>('/orders/delete-all', { method: 'POST', body: { dryRun: true, withPaid } }));
    } catch (e) {
      toast({ tone: 'error', title: 'Ochilmadi', description: (e as Error).message });
    }
  }
  async function doWipe() {
    setWipeBusy(true);
    try {
      const r = await api<{ deleted: number; amount: number }>('/orders/delete-all', { method: 'POST', body: { confirm: wipeTyped, withPaid: wipePaid } });
      toast({ tone: 'success', title: `${r.deleted} ta buyurtma oʻchirildi`, description: 'Endi admin paneldan zakladka bilan qayta yuklang' });
      setWipe(null);
      bump();
    } catch (e) {
      toast({ tone: 'error', title: 'Oʻchirilmadi', description: (e as Error).message });
    } finally {
      setWipeBusy(false);
    }
  }

  async function deleteMany() {
    setIssueSaving(true);
    try {
      const { deleted, kept } = await api<{ deleted: number; kept: number }>('/orders/delete', { method: 'POST', body: { ids: pickedOrders.map((o) => o.id) } });
      toast({ tone: 'success', title: `${deleted} ta buyurtma oʻchirildi`, description: kept ? `${kept} tasi kassada toʻlangani uchun qoldi` : undefined });
      setPicked(new Set());
      setDeletingMany(false);
      bump();
    } catch (e) {
      toast({ tone: 'error', title: 'Oʻchirilmadi', description: (e as Error).message });
    } finally {
      setIssueSaving(false);
    }
  }

  async function issueMany() {
    setIssueSaving(true);
    try {
      const { issued, sitePaid, sitePayments } = await api<{ issued: number; sitePaid?: number; sitePayments?: number }>('/orders/issue', { method: 'POST', body: { ids: pickedOrders.map((o) => o.id) } });
      toast({ tone: 'success', title: `${issued} ta buyurtma berildi`,
        description: sitePaid ? `laylak.top orqali toʻlangan ${sitePayments} tasi kassaga tushdi: ${money(sitePaid)} (karta)` : undefined });
      setPicked(new Set());
      setIssuing(false);
      bump();
    } catch (e) {
      toast({ tone: 'error', title: 'Saqlanmadi', description: (e as Error).message });
    } finally {
      setIssueSaving(false);
    }
  }
  return (
    <>
      <PageHeader title="Buyurtmalar" subtitle="Har bir buyurtmaga stiker chop eting. Kassada skaner qilinsa toʻlov oynasi ochiladi."
        actions={(
          <div className="flex w-full flex-wrap gap-2 sm:w-auto">
          <div className="flex w-full gap-2 sm:w-auto">
            <Button variant="primary" className="flex-1 sm:flex-none" icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>Yangi stiker</Button>
            <Button className="flex-1 sm:flex-none" icon={<FileSpreadsheet className="size-4" />} onClick={() => setImporting(true)}>Roʻyxatdan yuklash</Button>
          </div>
          <Button className="w-full sm:w-auto" icon={<PackageCheck className="size-4" />} onClick={() => setGiving(true)}>Mijozga berish</Button>
          {user.role === 'owner' && (
            <Button variant="ghost" className="w-full text-danger sm:w-auto" icon={<Trash2 className="size-4" />} onClick={() => { setWipeTyped(''); void openWipe(); }}>Hammasini oʻchirish</Button>
          )}
          <form className="flex min-w-0 flex-1 gap-2 sm:flex-none" onSubmit={(e) => { e.preventDefault(); if (manual.trim()) { openSticker(manual.replace(/\D/g, '')); setManual(''); } }}>
            <Input value={manual} onChange={(e) => setManual(e.target.value)} placeholder="Stiker kodi" inputMode="numeric" className="h-9 min-w-0 flex-1 sm:w-36 sm:flex-none num" aria-label="Stiker kodi" />
            <Button type="submit" icon={<ScanLine className="size-4" />}>Ochish</Button>
          </form>
          </div>
        )} />
      <ClientOrders open={giving} initialCode={giveCode} onClose={() => { setGiving(false); if (window.location.hash.includes('give=')) window.history.replaceState(null, '', '#/orders'); }}
        onPay={can(user, 'payments.create') ? (client, nos) => navigate('kassa', { client, ...(nos.length ? { orders: nos.join(',') } : {}) }) : undefined} />
      <ImportOrders open={importing} text={importText} onClose={() => { setImporting(false); clearBookmarkText(); if (window.location.hash.includes('import=')) window.history.replaceState(null, '', '#/orders'); }} />

      <Modal open={creating || Boolean(editing)} onClose={closeForm} title={editing ? `Buyurtmani tahrirlash · ${editing.scan_code}` : 'Yangi stiker'}
        description={editing ? (editing.payment_id ? 'Kassada toʻlangan: summa va mijoz oʻzgarmaydi' : 'Stiker kodi oʻzgarmaydi') : 'Saqlangach stiker darhol chop etiladi'}>
          <form onSubmit={submit} noValidate className="space-y-4">
            {formError && <Alert>{formError}</Alert>}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Mijoz ID" required htmlFor="o-code" error={errors.clientCode}
                hint={known ? <span className="inline-flex items-center gap-1 text-success"><UserCheck className="size-3.5" />Mavjud mijoz</span> : 'Masalan: TTT-102365'}>
                <Input id="o-code" value={form.clientCode} onChange={(e) => set({ clientCode: e.target.value.toUpperCase() })} invalid={Boolean(errors.clientCode)} autoComplete="off" className="num"
                  disabled={Boolean(editing?.payment_id)} />
              </Field>
              <Field label="Buyurtma №" htmlFor="o-no">
                <Input id="o-no" value={form.orderNo} onChange={(e) => set({ orderNo: e.target.value })} autoComplete="off" className="num" />
              </Field>
              <Field label="Mijoz ismi" htmlFor="o-name">
                <Input id="o-name" value={form.clientName} onChange={(e) => set({ clientName: e.target.value })} />
              </Field>
              <Field label="Telefon" htmlFor="o-phone">
                <Input id="o-phone" value={form.phone} onChange={(e) => set({ phone: e.target.value })} inputMode="tel" className="num" />
              </Field>
            </div>
            <Field label="Usul">
              <Segmented value={form.transport} onChange={(v) => set({ transport: v })} className="w-full"
                options={[{ value: 'Avia', label: 'Avia' }, { value: 'Avto', label: 'Avto' }]} />
            </Field>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Field label="Joylar" htmlFor="o-places" error={errors.places}>
                <Input id="o-places" value={form.places} onChange={(e) => set({ places: e.target.value.replace(/\D/g, '').slice(0, 4) })} inputMode="numeric" className="num" />
              </Field>
              <Field label="Ogʻirlik, kg" htmlFor="o-weight" error={errors.weight}>
                <Input id="o-weight" value={form.weight} onChange={(e) => set({ weight: e.target.value.replace(/[^\d.,]/g, '').slice(0, 8) })} inputMode="decimal" className="num" />
              </Field>
              <Field label="Qabul qilingan" htmlFor="o-date" error={errors.receivedAt} className="col-span-2 sm:col-span-1">
                <DatePicker id="o-date" value={form.receivedAt} max={todayTashkent()} onChange={(receivedAt) => set({ receivedAt })} className="w-full" />
              </Field>
            </div>
            <Field label="Toʻlanadigan summa" required htmlFor="o-amount" error={errors.amount}>
              <div className="relative">
                <Input id="o-amount" inputMode="numeric" value={form.amountText} invalid={Boolean(errors.amount)} autoComplete="off" disabled={Boolean(editing?.payment_id)}
                  onChange={(e) => { const d = e.target.value.replace(/\D/g, '').slice(0, 11); set({ amountText: d ? groupDigits(Number(d)) : '' }); }}
                  placeholder="0" className="h-12 pr-16 text-xl font-semibold num" />
                <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm font-medium text-ink-3">soʻm</span>
              </div>
            </Field>
            {editing && (
              <Field label="Izoh" htmlFor="o-note">
                <Input id="o-note" value={form.note} onChange={(e) => set({ note: e.target.value.slice(0, 300) })} />
              </Field>
            )}
            <Button type="submit" variant="primary" size="lg" className="w-full" loading={saving} icon={editing ? <Pencil className="size-4" /> : <Printer className="size-4" />}>
              {editing ? 'Saqlash' : 'Saqlash va stiker chop etish'}
            </Button>
          </form>
      </Modal>

      <div className="space-y-3">
        <LaylakSync />
        {extraCopies > 0 && (
          <Alert tone="warn">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="min-w-0 flex-1"><b>{extraCopies} ta buyurtma ikki marta kiritilgan.</b> Ortiqchasini oʻchirsangiz, sanoq admin panel bilan bir xil boʻladi.</span>
              <Button size="sm" icon={<Copy className="size-4" />} onClick={() => setShowDups(true)}>Koʻrish</Button>
            </div>
          </Alert>
        )}

        <Card padded={false} className="min-w-0">
          <div className="space-y-2.5 border-b border-line p-3">
            <div className="relative min-w-0">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="ID, ism, buyurtma yoki stiker kodi" className="h-9 pl-9" />
            </div>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4" role="tablist" aria-label="Buyurtmalar roʻyxati">
              <ViewTab active={view === 'unpaid'} onClick={() => setView('unpaid')} tone="warn" label="Toʻlanmagan"
                n={stats.data?.stockUnpaid} amount={stats.data?.stockUnpaidAmount} />
              <ViewTab active={view === 'paid'} onClick={() => setView('paid')} tone="success" label="Toʻlangan"
                n={stats.data?.stockPaid} amount={stats.data?.stockPaidAmount} />
              <ViewTab active={view === 'stale'} onClick={() => setView('stale')} tone="danger" label={`Turib qolgan · ${stats.data?.staleDays ?? 15}+ kun`}
                n={stats.data?.stale} amount={stats.data?.staleAmount} />
              <ViewTab active={view === 'issued'} onClick={() => setView('issued')} tone="neutral" label="Berilgan" />
            </div>
            {view === 'stale' && (
              <p className="px-0.5 text-xs leading-snug text-ink-3">
                Omborda {stats.data?.staleDays ?? 15} kun va undan koʻp turgan, hali olib ketilmagan buyurtmalar (toʻlangan ham, toʻlanmagan ham{stats.data?.stalePaid ? `; toʻlangani ${stats.data.stalePaid} ta` : ''}).
                Ular “Toʻlanmagan” va “Toʻlangan” roʻyxatlaridan shu yerga oʻtadi.
              </p>
            )}
            {view === 'paid' && (stats.data?.sitePaid || 0) > 0 && (
              <p className="px-0.5 text-xs leading-snug text-ink-3">
                Shundan <b className="text-ink-2 num">{stats.data!.sitePaid} tasi</b> laylak.top orqali toʻlangan (<b className="text-ink-2 num">{money(stats.data!.sitePaidAmount)}</b>).
                Bu pul mijoz olib ketgan kuni “Berildi” bosilganda kassaga karta boʻlib tushadi.
              </p>
            )}
          </div>
          {list.data && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-4 py-2 text-[13px] text-ink-2">
              <span className="min-w-0 flex-1">
              {VIEW_TITLE[view]}: <span className="whitespace-nowrap"><b className="text-ink num">{list.data.total} ta</b> · <b className="text-ink num">{money(list.data.totalAmount)}</b></span>
              {list.data.total > items.length && <span className="text-ink-3"> · oxirgi {items.length} tasi koʻrsatilgan</span>}
              </span>
              {items.length > 0 && (
                <button type="button" className="inline-flex items-center gap-1.5 font-medium text-ink-2 hover:text-ink" onClick={() => setPrintingList(true)}>
                  <Printer className="size-3.5" />Roʻyxatni chop etish
                </button>
              )}
            </div>
          )}
          {list.loading && !list.data ? <SkeletonRows rows={6} cols={5} /> : list.error ? <div className="p-4"><Alert>{list.error}</Alert></div> : !items.length ? (
            <EmptyState title="Stikerlar yoʻq" description="“Yangi stiker” tugmasini bosib birinchi stikerni chop eting." />
          ) : (
            <>
            <ul className="divide-y divide-line md:hidden">
              {items.map((o) => (
                <li key={o.id} className={`flex items-start gap-2.5 px-4 py-3 ${picked.has(o.id) ? 'bg-surface-2' : ''}`}>
                  <div className="w-4 shrink-0 pt-0.5"><PickBox o={o} picked={picked.has(o.id)} onToggle={toggle} /></div>
                  <button type="button" className="min-w-0 flex-1 text-left" onClick={() => openSticker(o.scan_code)}>
                    <div className="flex items-baseline gap-2">
                      <span className="shrink-0 text-sm font-semibold text-ink num">{o.client_code}</span>
                      <span className="min-w-0 flex-1 truncate text-xs text-ink-3">{o.client_name || ''}</span>
                      <span className="shrink-0 text-sm font-semibold text-ink num">{money(o.amount)}</span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-ink-3 num"><TransportTag value={o.transport} />
                      {[o.order_no ? `№${o.order_no}` : '', o.weight ? `${o.weight} kg` : '', o.scan_code, formatDate(o.received_at)].filter(Boolean).join(' · ')}
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1"><PaidBadge o={o} />{o.issued_at && <IssuedBadge o={o} />}{view === 'stale' && <DaysBadge o={o} />}</div>
                  </button>
                  <div className="-my-1 -mr-2 flex shrink-0 flex-col">
                    {!o.payment_id && can(user, 'payments.void') && (
                      <Button size="sm" variant="ghost" icon={<BadgeCheck className="size-4" />} onClick={() => setPrepaying(o)} aria-label="Toʻlangan deb belgilash" />
                    )}
                    <Button size="sm" variant="ghost" icon={<Pencil className="size-4" />} onClick={() => startEdit(o)} aria-label="Tahrirlash" />
                  </div>
                </li>
              ))}
            </ul>
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full">
                <thead className="border-b border-line">
                  <tr><th className={`${th} w-10 pr-0`}>{inStock.length > 0 && (
                    <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={allPicked} onChange={toggleAll} aria-label="Ombordagilarning hammasini tanlash" />
                  )}</th><th className={th}>Stiker</th><th className={th}>Mijoz</th><th className={th}>Buyurtma</th><th className={`${th} text-right`}>Summa</th><th className={th}>Holat</th><th className={th} /></tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {items.map((o) => (
                    <tr key={o.id} className={picked.has(o.id) ? 'bg-surface-2' : 'hover:bg-surface-2'}>
                      <td className={`${td} pr-0`}><PickBox o={o} picked={picked.has(o.id)} onToggle={toggle} /></td>
                      <td className={td}><button type="button" className="font-medium num hover:underline" onClick={() => openSticker(o.scan_code)}>{o.scan_code}</button>
                        <div className="text-xs text-ink-3">{formatDate(o.received_at)}</div></td>
                      <td className={td}><div className="font-medium num">{o.client_code}</div><div className="text-xs text-ink-3">{o.client_name || ''}</div></td>
                      <td className={td}><div className="num">{o.order_no ? `№${o.order_no}` : '—'}</div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-ink-3"><TransportTag value={o.transport} />{o.weight ? `${o.weight} kg` : ''}</div></td>
                      <td className={`${td} text-right font-medium num`}>{money(o.amount)}</td>
                      <td className={td}><div className="flex flex-wrap gap-1"><PaidBadge o={o} />{o.issued_at && <IssuedBadge o={o} />}{view === 'stale' && <DaysBadge o={o} />}</div></td>
                      <td className={`${td} text-right`}>
                        <div className="flex justify-end gap-1">
                          {!o.payment_id && can(user, 'payments.void') && (
                            <Button size="sm" variant="ghost" icon={<BadgeCheck className="size-4" />} onClick={() => setPrepaying(o)}
                              aria-label={o.prepaid_at ? 'Toʻlangan belgisi' : 'Toʻlangan deb belgilash'} />
                          )}
                          <Button size="sm" variant="ghost" icon={<Pencil className="size-4" />} onClick={() => startEdit(o)} aria-label="Tahrirlash" />
                          <Button size="sm" variant="ghost" icon={<Printer className="size-4" />} onClick={() => void printOrderSticker(o)} aria-label="Chop etish" />
                          {!o.payment_id && can(user, 'orders.delete') && (
                            <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} onClick={() => setRemoving(o)} aria-label="Oʻchirish" />
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
          )}
          {list.data && list.data.total > items.length && !list.loading && (
            <div className="flex justify-center border-t border-line p-3">
              <Button size="sm" onClick={() => setLimit((n) => Math.min(2000, Math.max(n, items.length) + 200))} disabled={items.length >= 2000}>
                {items.length >= 2000 ? 'Qolganini qidiruv orqali toping' : `Yana koʻrsatish (${list.data.total - items.length} ta qoldi)`}
              </Button>
            </div>
          )}
          {list.loading && list.data && <div className="flex justify-center p-2 text-ink-3"><Loader2 className="size-4 animate-spin" /></div>}
        </Card>
      </div>

      <Modal open={printingList} onClose={() => setPrintingList(false)} title="Stikerlarni chop etish" size="sm"
        description={`Roʻyxatda koʻrinib turgan ${items.length} ta buyurtma`}
        footer={<><Button onClick={() => setPrintingList(false)}>Bekor qilish</Button><Button variant="primary" icon={<Printer className="size-4" />}
          onClick={() => { setPrintingList(false); void printStickers(items, format); }}>Chop etish</Button></>}>
        <StickerFormatPicker value={format} onChange={setFormat} count={items.length} />
      </Modal>

      <Modal open={Boolean(prepaying)} onClose={() => setPrepaying(null)} size="sm"
        title={prepaying?.prepaid_at ? 'Oldin toʻlangan' : 'Toʻlangan deb belgilash'}
        description={prepaying ? `${prepaying.client_code} · ${prepaying.order_no ? `№${prepaying.order_no} · ` : ''}${money(prepaying.amount)}` : undefined}
        footer={prepaying && (prepaying.prepaid_at ? (
          <><Button onClick={() => setPrepaying(null)}>Yopish</Button><Button variant="danger" loading={prepaySaving} onClick={() => void setPrepaid(prepaying, false)}>Belgini olib tashlash</Button></>
        ) : (
          <><Button onClick={() => setPrepaying(null)}>Bekor qilish</Button><Button variant="primary" loading={prepaySaving} icon={<BadgeCheck className="size-4" />} onClick={() => void setPrepaid(prepaying, true)}>Toʻlangan</Button></>
        ))}>
        <p className="text-sm text-ink-2">
          {prepaying?.prepaid_at
            ? `${prepaying.prepaid_by_name || ''} toʻlangan deb belgilagan. Belgi olib tashlansa, buyurtma yana “Toʻlanmagan” boʻladi.`
            : 'Admin panelda toʻlangan buyurtma uchun. Kassaga pul qoʻshilmaydi, buyurtma “Toʻlanmagan” roʻyxatidan chiqadi.'}
        </p>
      </Modal>

      {/* On the body: the page's own animation would otherwise pin it to the page, not the screen. */}
      {pickedOrders.length > 0 && createPortal(
        <div className="fixed inset-x-3 bottom-[calc(5.5rem+env(safe-area-inset-bottom,0px))] z-30 mx-auto flex max-w-md items-center gap-2 rounded-xl border border-line [background:linear-gradient(var(--surface-solid),var(--surface-solid)),var(--bg)] px-3 py-2 text-[13px] shadow-lg md:bottom-6">
          <span className="min-w-0 flex-1 text-ink-2"><b className="text-ink num">{pickedOrders.length} ta</b> tanlandi · <b className="text-ink num">{money(pickedOrders.reduce((n, o) => n + Number(o.amount), 0))}</b></span>
          <Button size="sm" variant="ghost" icon={<X className="size-4" />} onClick={() => setPicked(new Set())} aria-label="Bekor" />
          {can(user, 'orders.delete') && <Button size="sm" variant="danger" icon={<Trash2 className="size-4" />} onClick={() => setDeletingMany(true)}>Oʻchirish</Button>}
          <Button size="sm" variant="primary" icon={<PackageCheck className="size-4" />} onClick={() => setIssuing(true)}>Berildi</Button>
        </div>,
        document.body,
      )}

      <Modal open={Boolean(wipe)} onClose={() => setWipe(null)} size="sm" title="Hamma buyurtmalarni oʻchirish"
        description={wipe ? `${wipe.deleting} ta buyurtma · ${money(wipe.amount)}` : undefined}
        footer={<><Button onClick={() => setWipe(null)}>Bekor qilish</Button>
          <Button variant="danger" loading={wipeBusy} disabled={wipeTyped.trim().toUpperCase() !== 'OCHIRISH'} icon={<Trash2 className="size-4" />} onClick={() => void doWipe()}>Oʻchirish</Button></>}>
        <div className="space-y-3 text-sm text-ink-2">
          <p>Tepada tanlangan filialdagi <b className="text-ink">hamma buyurtmalar</b> (omborda, berilgan, toʻlangan va toʻlanmagan) roʻyxatdan chiqadi. Keyin admin paneldagi “Toʻlov kutilmoqda” va “Omborda” tablarini zakladka bilan qaytadan yuklaysiz.</p>
          <p>Kassadagi pul va toʻlovlarga taʼsir qilmaydi.{wipe && wipe.kept > 0 ? ` Kassada toʻlov bilan bogʻlangan ${wipe.kept} tasi qoladi.` : ''}</p>
          {wipe && wipe.linked > 0 && (
            <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-line p-2.5">
              <input type="checkbox" className="mt-0.5 size-4 accent-[var(--primary)]" checked={wipePaid}
                onChange={(e) => { setWipePaid(e.target.checked); void openWipe(e.target.checked); }} />
              <span>Kassada toʻlanganlarini ham oʻchirish ({wipe.linked} ta). Toʻlovlar va kassadagi pul joyida qoladi.</span>
            </label>
          )}
          <Field label="Tasdiqlash uchun OCHIRISH deb yozing" htmlFor="wipe-confirm">
            <Input id="wipe-confirm" value={wipeTyped} onChange={(e) => setWipeTyped(e.target.value)} autoComplete="off" placeholder="OCHIRISH" />
          </Field>
        </div>
      </Modal>

      <Modal open={deletingMany} onClose={() => setDeletingMany(false)} size="sm" title={`${pickedOrders.length} ta buyurtmani oʻchirish`}
        description={money(pickedOrders.reduce((n, o) => n + Number(o.amount), 0))}
        footer={<><Button onClick={() => setDeletingMany(false)}>Bekor qilish</Button><Button variant="danger" loading={issueSaving} icon={<Trash2 className="size-4" />} onClick={() => void deleteMany()}>Oʻchirish</Button></>}>
        <p className="text-sm text-ink-2">Tanlangan buyurtmalar roʻyxatdan va ombordan chiqadi, stikeri endi ochilmaydi. Kassadagi pulga taʼsir qilmaydi.</p>
        {pickedOrders.some((o) => o.payment_id) && <div className="mt-3"><Alert tone="warn">{pickedOrders.filter((o) => o.payment_id).length} tasi kassada toʻlangan, ular oʻchirilmaydi.</Alert></div>}
      </Modal>

      <Modal open={issuing} onClose={() => setIssuing(false)} size="sm" title={`${pickedOrders.length} ta buyurtmani berish`}
        description={money(pickedOrders.reduce((n, o) => n + Number(o.amount), 0))}
        footer={<><Button onClick={() => setIssuing(false)}>Bekor qilish</Button><Button variant="primary" loading={issueSaving} icon={<PackageCheck className="size-4" />} onClick={() => void issueMany()}>Berildi</Button></>}>
        <p className="text-sm text-ink-2">Tanlangan buyurtmalar “Berilgan” boʻladi va ombordan chiqadi.</p>
        {pickedUnpaid > 0 && <div className="mt-3"><Alert tone="warn">{pickedUnpaid} tasi hali toʻlanmagan. Ular toʻlovsiz beriladi, kassaga pul qoʻshilmaydi.</Alert></div>}
      </Modal>

      <Modal open={showDups} onClose={() => setShowDups(false)} title="Ikki marta kiritilgan buyurtmalar"
        description="Har guruhda birinchisi (eng oldin kiritilgani) qoldiriladi. Ortiqchasini oʻchiring."
        footer={<Button onClick={() => setShowDups(false)}>Yopish</Button>}>
        {!dupGroups.length ? <p className="text-sm text-ink-2">Takror buyurtma qolmadi.</p> : (
          <div className="space-y-3">
            {dupGroups.map((g) => (
              <div key={g[0].id} className="rounded-lg border border-line">
                <div className="border-b border-line px-3 py-2 text-sm">
                  <b className="num">{g[0].client_code}</b> {g[0].client_name && <span className="text-ink-3">{g[0].client_name}</span>}
                  <span className="text-ink-3 num"> · {g[0].order_no ? `№${g[0].order_no}` : 'raqamsiz'} · {g.length} ta</span>
                </div>
                <ul className="divide-y divide-line">
                  {g.map((o, i) => (
                    <li key={o.id} className="flex items-center gap-3 px-3 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium num">{o.scan_code} · {money(o.amount)}</div>
                        <div className="truncate text-xs text-ink-3">
                          {[formatDate(o.received_at), o.created_by_name, i === 0 ? 'qoldiriladi' : ''].filter(Boolean).join(' · ')}
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-1"><IssuedBadge o={o} /><PaidBadge o={o} /></div>
                      {i > 0 && (o.payment_id
                        ? <span className="w-9 text-center text-xs text-ink-3" title="Toʻlangan, avval toʻlovni bekor qiling">—</span>
                        : <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} onClick={() => setRemoving(o)} aria-label="Oʻchirish" />)}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <Modal open={Boolean(removing)} onClose={() => setRemoving(null)} title="Stikerni oʻchirish" size="sm"
        description={removing ? `${removing.scan_code} · ${removing.client_code} · ${money(removing.amount)}` : undefined}
        footer={<><Button onClick={() => setRemoving(null)}>Bekor qilish</Button><Button variant="danger" onClick={() => void remove()}>Oʻchirish</Button></>}>
        <p className="text-sm text-ink-2">Bu stiker endi skaner qilinganda ochilmaydi. Toʻlovlarga taʼsir qilmaydi.</p>
      </Modal>
    </>
  );
}

function PickBox({ o, picked, onToggle }: { o: Order; picked: boolean; onToggle: (id: string) => void }) {
  if (o.issued_at) return <span className="inline-block size-4 shrink-0" />;
  return <input type="checkbox" className="size-4 shrink-0 accent-[var(--primary)]" checked={picked} onChange={() => onToggle(o.id)} aria-label={`${o.scan_code} ni tanlash`} />;
}

function PaidBadge({ o }: { o: Order }) {
  if (o.payment_id) return <Badge tone="success">{methodLabel(o.paid_method!)}</Badge>;
  if (o.prepaid_at) return <Badge tone="success">{o.prepaid_by_name === 'laylak.top' ? 'laylak.top' : 'Oldin toʻlangan'}</Badge>;
  return <Badge tone="warn">Toʻlanmagan</Badge>;
}

function DaysBadge({ o }: { o: Order }) {
  return o.received_at ? <Badge tone="danger">{daysIn(o.received_at)} kun</Badge> : null;
}

function IssuedBadge({ o }: { o: Order }) {
  return <Badge tone="neutral">Berildi{o.issued_at ? ` ${formatDate(String(o.issued_at).slice(0, 10))}` : ''}</Badge>;
}

function ViewTab({ active, onClick, label, n, amount, tone }: {
  active: boolean; onClick: () => void; label: string; n?: number; amount?: number; tone: 'warn' | 'success' | 'danger' | 'neutral';
}) {
  const dot = tone === 'warn' ? 'bg-warn' : tone === 'success' ? 'bg-success' : tone === 'danger' ? 'bg-danger' : 'bg-ink-3';
  return (
    <button type="button" role="tab" aria-selected={active} onClick={onClick}
      className={`min-w-0 rounded-lg border px-2.5 py-2 text-left transition-colors ${active ? 'border-[var(--primary)] bg-surface-2 shadow-sm' : 'border-line hover:bg-surface-2'}`}>
      <span className="flex items-center gap-1.5 text-[13px] font-semibold text-ink"><span className={`size-2 shrink-0 rounded-full ${dot}`} /><span className="truncate">{label}</span></span>
      {n !== undefined && (
        <span className="mt-0.5 block truncate text-xs text-ink-3 num"><b className="text-ink-2">{n} ta</b>{amount ? ` · ${money(amount)}` : ''}</span>
      )}
    </button>
  );
}

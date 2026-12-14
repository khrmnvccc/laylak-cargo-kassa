import { useState } from 'react';
import { CheckCircle2, CloudDownload, Globe, RefreshCw, TriangleAlert } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useApi, useLive } from '../lib/live';
import { dateTime, money } from '../lib/format';
import { Button, Field, Input, Modal, Segmented, useToast } from './ui';

interface Status { at: string; ok: boolean; error?: string; source: 'site' | 'push'; seen: number; paid: number; marked: number; added: number; skipped: number; owed?: number; owedAdded?: number; unmarked?: number; owedRead?: number; owedNoSum?: number; owedHint?: string; filled?: number; pages?: number; reloaded?: number; staleTab?: string; staleRead?: number; stalePaid?: number; tabs?: string; tried?: number; redated?: number; removed?: number; removeHeld?: number }
interface Info {
  settings: { enabled: boolean };
  configured: boolean;
  pushReady: boolean;
  status: Status | null;
  recent: Array<{ order_no: string; client_code: string; amount: number; status: 'marked' | 'added'; created_at: string }>;
}

/** laylak.top strip on Buyurtmalar: paid orders on the site become "Toʻlangan" here every 10 minutes. */
export function LaylakSync() {
  const { user } = useAuth();
  const { bump } = useLive();
  const toast = useToast();
  const info = useApi<Info>('/laylak', undefined, { keep: true });
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(false);
  const [typed, setTyped] = useState('');
  const [reloading, setReloading] = useState(false);
  const d = info.data;
  if (!d) return null;
  const linked = d.configured || d.pushReady;
  const s = d.status;
  const owner = user?.role === 'owner';
  if (!linked && !owner) return null;

  async function run() {
    setRunning(true);
    try {
      const { status } = await api<{ status: Status }>('/laylak/run', { method: 'POST' });
      if (status.ok) {
        const paid = status.marked + status.added;
        const owed = status.owedAdded || 0;
        toast({ tone: 'success', title: [paid ? `${paid} ta toʻlangan boʻldi` : '', owed ? `${owed} ta toʻlanmagan qoʻshildi` : ''].filter(Boolean).join(', ') || 'Yangi buyurtma yoʻq' });
      }
      else toast({ tone: 'error', title: 'laylak.top javob bermadi', description: status.error });
      bump();
    } catch (e) {
      toast({ tone: 'error', title: 'Tekshirilmadi', description: (e as Error).message });
    } finally {
      setRunning(false);
    }
  }

  async function doReload() {
    setReloading(true);
    try {
      const { deleted, status } = await api<{ deleted: number; status: Status }>('/laylak/reload', { method: 'POST', body: { confirm: typed } });
      if (status.ok) toast({ tone: 'success', title: `${deleted} ta oʻchirildi, saytdan ${status.added + status.marked + (status.owedAdded || 0)} ta yuklandi`, description: `Toʻlangan: ${status.paid}, toʻlanmagan: ${status.owed || 0}${status.pages ? ` · ${status.pages} sahifa oʻqildi` : ''}` });
      else toast({ tone: 'error', title: `${deleted} ta oʻchirildi, lekin sayt javob bermadi`, description: `${status.error || ''} “Hozir tekshirish”ni bosib qayta urinib koʻring.` });
      setReload(false);
      setTyped('');
      bump();
    } catch (e) {
      toast({ tone: 'error', title: 'Bajarilmadi', description: (e as Error).message });
    } finally {
      setReloading(false);
    }
  }

  async function setEnabled(enabled: boolean) {
    setSaving(true);
    try {
      await api('/laylak', { method: 'PUT', body: { enabled } });
      bump();
    } catch (e) {
      toast({ tone: 'error', title: 'Saqlanmadi', description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const tone = !linked || !d.settings.enabled ? 'text-ink-3' : s && !s.ok ? 'text-danger' : 'text-success';
  const line = !linked ? 'ulanmagan' : !d.settings.enabled ? 'oʻchirilgan'
    : !s ? 'har 10 daqiqada tekshiriladi'
    : !s.ok ? `xato · ${dateTime(s.at)}`
    : `${dateTime(s.at)} tekshirildi${s.marked + s.added ? ` · ${s.marked + s.added} ta toʻlangan boʻldi` : ''}${s.owedAdded ? ` · ${s.owedAdded} ta toʻlanmagan qoʻshildi` : ''}`;

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className="flex w-full items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-left text-[13px] hover:bg-surface-2">
        <Globe className={`size-4 shrink-0 ${tone}`} />
        <span className="min-w-0 flex-1 truncate text-ink-2"><b className="text-ink">laylak.top</b> · {line}</span>
        {s && !s.ok && linked && d.settings.enabled ? <TriangleAlert className="size-4 shrink-0 text-danger" /> : linked && d.settings.enabled ? <CheckCircle2 className="size-4 shrink-0 text-success" /> : null}
      </button>

      <Modal open={open} onClose={() => setOpen(false)} title="laylak.top" size="sm"
        description="Har 10 daqiqada saytdan olinadi: toʻlanganlari shu yerda “Toʻlangan” boʻladi, “Toʻlov kutilmoqda”dagi yangilari toʻlanmagan boʻlib qoʻshiladi. Saytda toʻlanganlarning puli kassaga tovar berilganda (karta boʻlib) tushadi."
        footer={<>
          <Button onClick={() => setOpen(false)}>Yopish</Button>
          {d.configured && d.settings.enabled && <Button variant="primary" loading={running} icon={<RefreshCw className="size-4" />} onClick={() => void run()}>Hozir tekshirish</Button>}
        </>}>
        <div className="space-y-4 text-sm">
          {owner && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-ink-2">Avtomatik tekshirish</span>
              <Segmented value={d.settings.enabled ? 'on' : 'off'} onChange={(v) => { if (!saving) void setEnabled(v === 'on'); }}
                options={[{ value: 'on', label: 'Yoqilgan' }, { value: 'off', label: 'Oʻchirilgan' }]} />
            </div>
          )}
          {!linked ? (
            <p className="text-ink-2">Sayt hali ulanmagan. Ulash uchun laylak.top manzili va kaliti server sozlamalariga (Vercel) yozilishi kerak.</p>
          ) : s ? (
            <div className="rounded-lg border border-line p-3">
              <div className="font-medium text-ink">Oxirgi tekshiruv: {dateTime(s.at)}{s.source === 'push' ? ' (sayt oʻzi yubordi)' : ''}</div>
              {s.ok ? (
                <div className="mt-1 text-ink-2">Roʻyxatda {s.seen} ta, toʻlangani {s.paid} ta. Yangi belgilandi: {s.marked}, yangi qoʻshildi: {s.added}{s.skipped ? `, mijoz ID siz oʻtkazib yuborildi: ${s.skipped}` : ''}.
                  {s.owed != null && <> Toʻlov kutilmoqda: {s.owed} ta, yangi qoʻshildi: {s.owedAdded || 0}{s.unmarked ? `, “toʻlangan” belgisi olindi: ${s.unmarked}` : ''}.</>}
                  {s.filled ? <> Avto/Avia, vazn yoki ism toʻldirildi: {s.filled} ta.</> : null}
                  {s.staleTab ? <> Turib qolgan: {s.staleRead || 0} ta (toʻlangani {s.stalePaid || 0}).</> : s.source === 'site' && s.owed != null ? <span className="text-warn"> “Turib qolgan” tabi topilmadi{s.tried ? `, ${s.tried} ta nom sinab koʻrildi` : ', “Hozir tekshirish” bosilganda qidiriladi'}{s.tabs ? ` (saytdagi havolalar: ${s.tabs})` : ''}.</span> : null}
                  {s.pages ? <> Oʻqilgan sahifalar: {s.pages}.</> : null}
                  {s.redated ? <> Sanasi saytdagidek qilindi: {s.redated} ta.</> : null}
                  {s.removed ? <> Saytda yoʻq boʻlgani uchun kassadan olindi: {s.removed} ta.</> : null}
                  {s.removeHeld ? <span className="text-warn"> Saytda yoʻq {s.removeHeld} ta buyurtma olinmadi: bu ombordagining yarmidan koʻp, sayt toʻliq oʻqilmagan boʻlishi mumkin.</span> : null}
                  {s.reloaded != null ? <> Qayta yuklashda oʻchirilgan: {s.reloaded} ta.</> : null}
                  {s.owedRead != null && (!s.owedRead || !!s.owedNoSum) && (
                    <div className="mt-1 text-warn">“Toʻlov kutilmoqda” sahifasidan {s.owedRead ? `${s.owedRead} ta oʻqildi, ${s.owedNoSum} tasining summasi topilmadi` : 'buyurtma oʻqilmadi'}{s.owedHint ? ` (${s.owedHint})` : ''}.</div>
                  )}</div>
              ) : <div className="mt-1 text-danger">{s.error}</div>}
            </div>
          ) : <p className="text-ink-2">Hali tekshirilmagan.</p>}
          {owner && d.configured && d.settings.enabled && (
            <div className="rounded-lg border border-danger/30 p-3">
              {!reload ? (
                <Button variant="danger" icon={<CloudDownload className="size-4" />} onClick={() => setReload(true)} className="w-full">Hammasini oʻchirib, saytdan qayta yuklash</Button>
              ) : (
                <div className="space-y-3">
                  <p className="text-ink-2">Kassada toʻlangan va mijozga berilgan buyurtmalardan boshqa hamma buyurtma oʻchadi. Keyin laylak.top dagi hamma buyurtma (toʻlangan va toʻlov kutilmoqda, hamma sahifalari) sanasi, Avto/Avia, kilo va ismi bilan qaytadan yuklanadi. 1–3 daqiqa ketishi mumkin.</p>
                  <Field label="Tasdiqlash uchun OCHIRISH deb yozing" htmlFor="laylak-reload">
                    <Input id="laylak-reload" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" placeholder="OCHIRISH" />
                  </Field>
                  <div className="flex gap-2">
                    <Button onClick={() => { setReload(false); setTyped(''); }} disabled={reloading}>Bekor qilish</Button>
                    <Button variant="danger" className="flex-1" loading={reloading} disabled={typed.trim().toUpperCase() !== 'OCHIRISH'} icon={<CloudDownload className="size-4" />} onClick={() => void doReload()}>Oʻchirib, qayta yuklash</Button>
                  </div>
                </div>
              )}
            </div>
          )}
          {d.recent.length > 0 && (
            <div>
              <div className="mb-1 text-xs font-medium text-ink-3">Oxirgi toʻlanganlar</div>
              <ul className="max-h-64 divide-y divide-line overflow-y-auto rounded-lg border border-line">
                {d.recent.map((r) => (
                  <li key={r.order_no} className="flex items-center gap-2 px-3 py-2">
                    <span className="num font-medium">№{r.order_no}</span>
                    <span className="min-w-0 flex-1 truncate text-ink-3 num">{r.client_code}{r.status === 'added' ? ' · yangi' : ''}</span>
                    <span className="num">{money(r.amount)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </Modal>
    </>
  );
}

import { useEffect, useState } from 'react';
import { CalendarRange, Clock, Plus, Send, Trash2, UserMinus, X } from 'lucide-react';
import { DEFAULT_REPORT_TIME, REPORT_TIME, REPORT_TIME_MAX, REPORT_TIME_MIN } from '../lib/reportTime';
import { api } from '../lib/api';
import { addDays, formatDate, todayTashkent } from '../lib/format';
import { useAuth } from '../lib/auth';
import { useApi } from '../lib/live';
import { Alert, Badge, Button, Card, CardHeader, ErrorState, Field, Input, PageHeader, Segmented, useToast } from '../components/ui';
import { DatePicker, DateTimePicker, MonthPicker, TimePicker, monthName } from '../components/Pickers';
import TelegramTemplates, { type LinkedPerson } from '../components/TelegramTemplates';
import Broadcasts from '../components/Broadcasts';
import { useLive } from '../lib/live';

// Xabarlar: everything the kassa sends to Telegram. Who it goes to (the owner's own account, the group),
// whether each message is sent at all, and in which words. The owner, or someone the owner allowed.

type Tab = 'notify' | 'broadcast' | 'connect';
const TABS: Array<{ value: Tab; label: string }> = [
  { value: 'notify', label: 'Bildirishnomalar' },
  { value: 'broadcast', label: 'Ommaviy xabarlar' },
  { value: 'connect', label: 'Ulanish' },
];

export default function Messages({ params }: { params?: URLSearchParams }) {
  const { data, error } = useApi<{ telegram: TelegramState | null }>('/telegram');
  const [override, setOverride] = useState<{ telegram: TelegramState | null } | null>(null);
  const tg = (override ?? data)?.telegram ?? null;
  const ready = Boolean(override || data);
  const people = useApi<{ items: LinkedPerson[]; notLinked: number }>(tg?.connected ? '/telegram/people' : null);
  const asked = params?.get('tab') as Tab | null;
  const [tab, setTab] = useState<Tab>(asked && TABS.some((t) => t.value === asked) ? asked : 'notify');
  // Until the bot is linked, only the connection makes sense.
  const shown: Tab = ready && !tg?.connected ? 'connect' : tab;
  const { user } = useAuth();
  return (
    <>
      <PageHeader title="Xabarlar" subtitle="Telegram: akkauntingizga, guruhga va xodimlarga boradigan xabarlar" />
      {tg?.connected && (
        <div className="mb-4 flex gap-1 overflow-x-auto rounded-xl bg-surface-2 p-1 scrollbar-thin sm:w-fit">
          {TABS.map((t) => (
            <button key={t.value} type="button" onClick={() => setTab(t.value)}
              className={`h-9 shrink-0 rounded-lg px-4 text-[13px] font-semibold transition-colors ${shown === t.value ? 'bg-surface text-ink shadow-soft' : 'text-ink-2 hover:text-ink'}`}>
              {t.label}
            </button>
          ))}
        </div>
      )}
      <div className="grid gap-4">
        {shown === 'connect' && <TelegramCard tg={tg} ready={ready} loadError={error} setOverride={setOverride} />}
        {shown === 'connect' && tg?.connected && <PeopleCard items={people.data?.items} notLinked={people.data?.notLinked ?? 0} />}
        {shown === 'notify' && tg?.connected && user.role === 'owner' && <ReportCard reportTime={tg.reportTime ?? DEFAULT_REPORT_TIME} setOverride={setOverride} />}
        {shown === 'notify' && tg?.connected && <TripScheduleCard />}
        {shown === 'notify' && tg?.connected && user.role === 'owner' && <MonthlyCard />}
        {shown === 'notify' && tg?.connected && (
          <TelegramTemplates personalName={tg.chatName} people={people.data?.items ?? []}
            group={{ linked: Boolean(tg.groupName), name: tg.groupName, payments: tg.groupPayments !== false, cancels: tg.groupCancels !== false }} />
        )}
        {shown === 'broadcast' && tg?.connected && <Broadcasts people={people.data?.items ?? []} />}
      </div>
    </>
  );
}

/** The evening report: what time it comes every day, and a button to send it right now. */
function ReportCard({ reportTime, setOverride }: { reportTime: string; setOverride: (v: { telegram: TelegramState | null }) => void }) {
  const toast = useToast();
  const [time, setTime] = useState(reportTime);
  const [busy, setBusy] = useState<'save' | 'send' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const valid = REPORT_TIME.test(time) && time >= REPORT_TIME_MIN && time <= REPORT_TIME_MAX;
  async function run(name: 'save' | 'send', fn: () => Promise<void>) {
    setError(null);
    setBusy(name);
    try { await fn(); } catch (err) { setError((err as Error).message); } finally { setBusy(null); }
  }
  const save = () => run('save', async () => {
    setOverride(await api<{ telegram: TelegramState | null }>('/telegram/report-time', { method: 'PUT', body: { time } }));
    toast({ tone: 'success', title: `Kechki hisobot endi har kuni ${time} da keladi` });
  });
  const sendNow = () => run('send', async () => {
    await api('/telegram/send', { method: 'POST' });
    toast({ tone: 'success', title: 'Hisobot va zaxira Telegramga yuborildi' });
  });
  return (
    <Card>
      <CardHeader title="Kechki hisobot" subtitle={`Har kuni ${reportTime} da sizga keladi: hisobot, Excel fayllar va zaxira`}
        action={<Badge tone="success"><Clock className="size-3.5" />{reportTime}</Badge>} />
      <div className="flex flex-wrap items-end gap-3 text-sm">
        <Field label="Yuborish vaqti" htmlFor="report-time" hint={`${REPORT_TIME_MIN} dan ${REPORT_TIME_MAX} gacha, Toshkent vaqti`}>
          <TimePicker id="report-time" min={REPORT_TIME_MIN} max={REPORT_TIME_MAX} value={time} onChange={setTime} invalid={!valid} className="w-36" />
        </Field>
        <Button loading={busy === 'save'} disabled={!valid || time === reportTime} onClick={save}>Saqlash</Button>
        <Button variant="primary" icon={<Send className="size-4" />} loading={busy === 'send'} onClick={sendNow}>Hozir yuborish</Button>
      </div>
      <p className="mt-3 text-xs text-ink-3">Sayt ochiq boʻlsa, hisobot aynan shu daqiqada ketadi. Hech kim kirmagan kunlari 1 soatgacha kechikishi mumkin.</p>
      {error && <div className="mt-3"><Alert>{error}</Alert></div>}
    </Card>
  );
}

/** The monthly report: comes by itself on the last day of every month at 18:00; the owner can pick other days and send any time. */
interface MonthlyDate { month: string; at: string; from: string; to: string; custom: boolean; defaultAt: string; defaultFrom: string; defaultTo: string; sentAt?: string | null }
const atLabel = (at: string) => `${formatDate(at.slice(0, 10))}, ${at.slice(11, 16)}`;
const prevMonthOf = (month: string) => addDays(`${month}-01`, -1).slice(0, 7);
const lastDayOfMonth = (month: string) => addDays(`${addDays(`${month}-28`, 4).slice(0, 7)}-01`, -1);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function MonthlyCard() {
  const toast = useToast();
  const today = todayTashkent();
  const thisMonth = today.slice(0, 7);
  const [month, setMonth] = useState(thisMonth);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = /^\d{4}-\d{2}$/.test(month) && month <= thisMonth;
  // When the report goes out and which days it covers: by default the whole month, on its last day at 18:00.
  // The owner can change both (they close the month on different days: 2-noyabr – 2-dekabr).
  const settable = month === thisMonth || month === prevMonthOf(thisMonth);
  const current = useApi<MonthlyDate>('/telegram/monthly-date', { month: thisMonth });
  const picked = useApi<MonthlyDate>('/telegram/monthly-date', { month });
  const lastDay = lastDayOfMonth(month);
  const [at, setAt] = useState('');
  const [from, setFrom] = useState(`${month}-01`);
  const [to, setTo] = useState(lastDay);
  const [saving, setSaving] = useState(false);
  useEffect(() => { setFrom(`${month}-01`); setTo(lastDayOfMonth(month)); }, [month]);
  useEffect(() => {
    if (picked.data?.month !== month) return;
    setAt(picked.data.at);
    if (settable) { setFrom(picked.data.from); setTo(picked.data.to); }
  }, [picked.data, month]);
  const minDay = `${prevMonthOf(month)}-01`;
  // The report can't go before its last day: moving "Gacha" later moves the sending day with it.
  const pickTo = (d: string) => { setTo(d); setAt((v) => (v && v.slice(0, 10) < d ? `${d}T${v.slice(11, 16) || '18:00'}` : v)); };
  const maxDay = addDays(lastDay, 15);
  const rangeValid = DAY_RE.test(from) && DAY_RE.test(to) && from <= to && from >= minDay && to <= maxDay && to >= `${month}-01`;
  const atValid = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at) && at.slice(0, 10) >= `${month}-01` && at.slice(0, 10) <= maxDay && at.slice(0, 10) >= to;
  const changed = picked.data ? at !== picked.data.at || from !== picked.data.from || to !== picked.data.to : false;
  const save = async (reset: boolean) => {
    setError(null);
    setSaving(true);
    try {
      const r = await api<MonthlyDate>('/telegram/monthly-date', { method: 'PUT', body: reset ? { month, at: null } : { month, at, from, to } });
      setAt(r.at); setFrom(r.from); setTo(r.to);
      picked.reload();
      current.reload();
      toast({ tone: 'success', title: `${monthName(month)} hisoboti ${atLabel(r.at)} da yuboriladi` });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const sendNow = async () => {
    setError(null);
    setBusy(true);
    try {
      await api('/telegram/send-monthly', { method: 'POST', body: { month, from, to } });
      toast({ tone: 'success', title: 'Hisobot Telegramga yuborildi' });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const badge = current.data ? (current.data.custom ? atLabel(current.data.at) : `Oy oxiri · ${current.data.at.slice(11, 16)}`) : 'Oy oxiri · 18:00';
  return (
    <Card>
      <CardHeader title="Oylik hisobot" subtitle="Tanlangan kunlardagi hamma tushum va rasxodlar, izohlari bilan. Qaysi kunlar va qachon oʻzi kelishini har oy uchun oʻzingiz belgilaysiz; kimga borishini pastda, “Oylik hisobot” xabarida belgilaysiz"
        action={<Badge tone="success"><CalendarRange className="size-3.5" />{badge}</Badge>} />
      <div className="flex flex-wrap items-end gap-3 text-sm">
        <Field label="Qaysi oy" htmlFor="monthly-month">
          <MonthPicker id="monthly-month" max={thisMonth} value={month} onChange={setMonth} className="w-48" />
        </Field>
        <Field label="Dan" htmlFor="monthly-from">
          <DatePicker id="monthly-from" value={from} min={minDay} max={to < maxDay ? to : maxDay} onChange={setFrom} invalid={!rangeValid} className="w-52" />
        </Field>
        <Field label="Gacha" htmlFor="monthly-to" hint="Bugundan keyingi kunlar hali boʻsh">
          <DatePicker id="monthly-to" value={to} min={from > `${month}-01` ? from : `${month}-01`} max={maxDay} onChange={pickTo} invalid={!rangeValid} className="w-52" />
        </Field>
        <Button variant="primary" icon={<Send className="size-4" />} loading={busy} disabled={!valid || !rangeValid || from > today} onClick={sendNow}>Hozir yuborish</Button>
      </div>
      {settable && picked.data?.month === month && (
        <div className="mt-4 rounded-lg border border-line bg-surface-2/60 p-3 text-sm">
          <div className="font-medium text-ink">{monthName(month)} hisoboti qachon oʻzi kelsin</div>
          <p className="mt-0.5 text-xs text-ink-3">
            Hozir: <span className="font-medium text-ink-2">{atLabel(picked.data.at)}</span>{picked.data.custom ? '' : ' (oy oxiri)'},
            {' '}<span className="font-medium text-ink-2">{formatDate(picked.data.from)} – {formatDate(picked.data.to)}</span> kunlari uchun.
            {' '}Yuqorida kunlarni, bu yerda yuborish vaqtini tanlab, Saqlashni bosing.
          </p>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <DateTimePicker id="monthly-at" value={at} min={to > `${month}-01` ? to : `${month}-01`} max={`${maxDay}T23:59`} onChange={setAt} invalid={Boolean(at) && !atValid} />
            <Button variant="primary" loading={saving} disabled={!atValid || !rangeValid || !changed} onClick={() => save(false)}>Saqlash</Button>
            {picked.data.custom && <Button variant="ghost" disabled={saving} onClick={() => save(true)}>Oy boʻyicha qaytarish</Button>}
          </div>
          {at && !atValid && DAY_RE.test(to) && at.slice(0, 10) < to && <p className="mt-1.5 text-xs text-danger">Yuborish vaqti “Gacha” kunidan oldin boʻlmasin.</p>}
        </div>
      )}
      {error && <div className="mt-3"><Alert>{error}</Alert></div>}
    </Card>
  );
}

/** Staff who linked their own Telegram: the owner sees who, and can unlink someone. */
function PeopleCard({ items, notLinked }: { items?: LinkedPerson[]; notLinked: number }) {
  const { bump } = useLive();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const unlink = async (p: LinkedPerson) => {
    setBusy(p.id);
    try {
      await api(`/telegram/people/${p.id}`, { method: 'DELETE' });
      bump();
      toast({ tone: 'success', title: `${p.full_name} Telegrami uzildi` });
    } catch (e) {
      toast({ tone: 'error', title: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card>
      <CardHeader title="Xodimlar Telegrami" subtitle="Har bir xodim Sozlamalar → Telegram boʻlimida oʻzi ulaydi. Kimga qaysi xabar borishini pastda, har bir xabarda belgilaysiz." />
      {!items ? <div className="skeleton h-16" /> : !items.length ? (
        <p className="text-sm text-ink-2">Hali hech kim ulamagan.{notLinked ? ` ${notLinked} ta faol xodim ulanmagan.` : ''}</p>
      ) : (
        <>
          <div className="divide-y divide-line rounded-lg border border-line">
            {items.map((p) => (
              <div key={p.id} className={`flex items-center justify-between gap-3 px-3 py-2.5 ${p.is_active ? '' : 'opacity-55'}`}>
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-ink">{p.full_name} <span className="font-normal text-ink-3">@{p.username}</span></div>
                  <div className="truncate text-xs text-ink-3">Telegram: {p.chat_name || '—'}{p.is_active ? '' : ' · akkaunt oʻchirilgan'}</div>
                </div>
                <Button size="sm" variant="ghost" icon={<UserMinus className="size-4" />} loading={busy === p.id} onClick={() => unlink(p)}>Uzish</Button>
              </div>
            ))}
          </div>
          {notLinked > 0 && <p className="mt-2 text-xs text-ink-3">{notLinked} ta faol xodim hali ulamagan.</p>}
        </>
      )}
    </Card>
  );
}

interface TelegramState { botName: string; connected: boolean; chatName: string | null; code: string | null; groupName: string | null; groupPaused?: boolean; personalPaused?: boolean; groupCode: string | null;
  groupPayments?: boolean; groupCancels?: boolean; reportTime?: string; errors?: { chat: 'personal' | 'group'; message: string; at: string }[] }

/** Telegram's refusal in plain words, with what to do about it. */
function telegramErrorHint(message: string) {
  const m = message.toLowerCase();
  if (m.includes('blocked')) return 'Bot bloklangan. Telegramda botni ochib, “Blokdan chiqarish” va “Start”ni bosing.';
  if (m.includes('kicked') || m.includes('not a member')) return 'Bot guruhdan chiqarib yuborilgan. Botni guruhga qayta qoʻshing.';
  if (m.includes('chat not found')) return 'Chat topilmadi. Guruhni uzib, qayta ulang.';
  if (m.includes('not enough rights') || m.includes('have no rights')) return 'Botga guruhda yozish huquqi yoʻq. Guruh sozlamalarida ruxsat bering.';
  if (m.includes('aloqa boʻlmadi')) return 'Telegram bilan aloqa boʻlmadi. Odatda oʻzi tuzaladi.';
  return null;
}

function TelegramCard({ tg, ready, loadError, setOverride }: {
  tg: TelegramState | null; ready: boolean; loadError: string | null; setOverride: (v: { telegram: TelegramState | null } | null) => void;
}) {
  const toast = useToast();
  const { user } = useAuth();
  // Linking the bot and the chats, unlinking, and the report with the backup stay with the owner.
  const isOwner = user.role === 'owner';
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(name: string, fn: () => Promise<void>) {
    setError(null);
    setBusy(name);
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }
  const call = (method: string, path: string, body?: unknown) => run(method + path, async () => {
    setOverride(await api<{ telegram: TelegramState | null }>(path, { method, body }));
    setToken('');
  });
  const sendNow = () => run('send', async () => {
    await api('/telegram/send', { method: 'POST' });
    toast({ tone: 'success', title: 'Hisobot va zaxira Telegramga yuborildi' });
  });
  const testChat = (target: 'personal' | 'group') => run(`test-${target}`, async () => {
    try {
      setOverride(await api<{ telegram: TelegramState | null }>('/telegram/test', { method: 'POST', body: { target } }));
    } catch (err) {
      // The failure is now remembered on the server: show it in the card as well.
      setOverride(await api<{ telegram: TelegramState | null }>('/telegram').catch(() => null));
      throw err;
    }
    toast({ tone: 'success', title: 'Sinov xabari yuborildi', description: 'Telegramni tekshiring.' });
  });

  return (
    <Card>
      <CardHeader title="Ulanish" subtitle="Sizning akkauntingiz va guruh: alohida yoqiladi va toʻxtatiladi"
        action={tg?.connected ? <Badge tone="success"><span className="size-1.5 rounded-full bg-success" />Ulangan</Badge> : undefined} />
      {loadError && !ready ? <ErrorState message={loadError} /> : !ready ? <div className="skeleton h-32" /> : (
        <div className="space-y-4 text-sm">
          {!tg && !isOwner && <p className="text-ink-2">Telegram bot hali ulanmagan. Uni Ega ulaydi.</p>}
          {!tg && isOwner && (
            <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); call('PUT', '/telegram', { token: token.trim() }); }}>
              <ol className="list-decimal space-y-1 pl-5 text-[13px] text-ink-2">
                <li>Telegramda <a className="font-medium text-ink underline" href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">@BotFather</a> ni oching va <b>/newbot</b> deb yozing.</li>
                <li>Botga nom bering. BotFather uzun token beradi.</li>
                <li>Shu tokenni pastga qoʻying. U faqat serverda saqlanadi.</li>
              </ol>
              <Field label="Bot tokeni" htmlFor="tg-token">
                <Input id="tg-token" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false} placeholder="123456789:AA..." />
              </Field>
              <Button variant="primary" type="submit" loading={busy === 'PUT/telegram'} disabled={!token.trim()}>Botni ulash</Button>
            </form>
          )}
          {tg && !tg.connected && !isOwner && <p className="text-ink-2">Ega botga hali Start bosmagan.</p>}
          {tg && !tg.connected && isOwner && (
            <div className="space-y-3">
              <p className="text-ink-2">Endi botga oʻzingizni tanishtiring: quyidagi tugma Telegramni ochadi, u yerda <b>Start</b> bosing. Keyin “Tekshirish”ni bosing.</p>
              <div className="flex flex-wrap gap-2">
                <a href={`https://t.me/${tg.botName}?start=${tg.code}`} target="_blank" rel="noopener noreferrer"><Button icon={<Send className="size-4" />}>@{tg.botName} ni ochish</Button></a>
                <Button variant="primary" loading={busy === 'POST/telegram/check'} onClick={() => call('POST', '/telegram/check')}>Tekshirish</Button>
              </div>
              <p className="text-xs text-ink-3">{`Tugma ishlamasa, botga ${tg.code} deb yozing.`}</p>
            </div>
          )}
          {tg?.connected && (
            <div className="space-y-3">
              <p className="text-ink-2">{`Xabarlar ${tg.chatName} ga @${tg.botName} orqali keladi.`}</p>
              {(tg.errors ?? []).map((e) => (
                <Alert key={e.chat}>
                  <b>{e.chat === 'group' ? 'Guruhga' : 'Sizga'} oxirgi xabar yetib bormadi</b>
                  {` (${new Date(e.at).toLocaleString('uz-UZ', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}). `}
                  {telegramErrorHint(e.message) ?? e.message}
                  {' '}Tuzatgach, “Sinov xabari”ni bosing: yetib borsa, bu yozuv yoʻqoladi.
                </Alert>
              ))}
              <div className="grid gap-3 lg:grid-cols-2">
              <div className="space-y-2 rounded-lg border border-line px-3 py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="font-medium text-ink">Akkaunt (shaxsiy chat)</div>
                  {tg.personalPaused
                    ? <Badge tone="warn">{tg.chatName} · toʻxtatilgan</Badge>
                    : <Badge tone="success"><span className="size-1.5 rounded-full bg-success" />{tg.chatName}</Badge>}
                </div>
                <p className="text-[13px] text-ink-2">{tg.personalPaused
                  ? 'Hozir hech qanday xabar kelmaydi. Kechki hisobot va zaxira fayli baribir keladi.'
                  : 'Pastda tanlangan xabarlar shu chatga keladi. Guruhdan alohida toʻxtatish mumkin.'}</p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant={tg.personalPaused ? 'primary' : 'secondary'} loading={busy === 'PUT/telegram/personal/pause'}
                    onClick={() => call('PUT', '/telegram/personal/pause', { paused: !tg.personalPaused })}>
                    {tg.personalPaused ? 'Qayta yoqish' : 'Vaqtincha toʻxtatish'}
                  </Button>
                  <Button variant="ghost" size="sm" loading={busy === 'test-personal'} onClick={() => testChat('personal')}>Sinov xabari</Button>
                </div>
              </div>
              <div className="space-y-2 rounded-lg border border-line px-3 py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="font-medium text-ink">Guruh</div>
                  {tg.groupName && (tg.groupPaused
                    ? <Badge tone="warn">{tg.groupName} · toʻxtatilgan</Badge>
                    : <Badge tone="success"><span className="size-1.5 rounded-full bg-success" />{tg.groupName}</Badge>)}
                </div>
                {tg.groupName ? (
                  <>
                    <p className="text-[13px] text-ink-2">{tg.groupPaused
                      ? 'Guruhga hozir hech narsa yuborilmaydi. Ishni tugatgach, “Qayta yoqish”ni bosing. Shaxsiy chatingiz bunga bogʻliq emas.'
                      : 'Pastda tanlangan xabarlar guruhga keladi. Kechki hisobot va zaxira fayli guruhga bormaydi.'}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant={tg.groupPaused ? 'primary' : 'secondary'} loading={busy === 'PUT/telegram/group/pause'}
                        onClick={() => call('PUT', '/telegram/group/pause', { paused: !tg.groupPaused })}>
                        {tg.groupPaused ? 'Qayta yoqish' : 'Vaqtincha toʻxtatish'}
                      </Button>
                      <Button variant="ghost" size="sm" loading={busy === 'test-group'} onClick={() => testChat('group')}>Sinov xabari</Button>
                      {isOwner && <Button variant="ghost" size="sm" loading={busy === 'DELETE/telegram/group'} onClick={() => call('DELETE', '/telegram/group')}>Guruhni uzish</Button>}
                    </div>
                  </>
                ) : (
                  <>
                    <p className="text-[13px] text-ink-2">Toʻlov rasmlari guruhga ham kelsin desangiz: botni guruhga qoʻshing, guruhda quyidagini yozing, keyin “Guruhni tekshirish”ni bosing. Mavzuli guruhda qaysi mavzuga yozsangiz, xabarlar oʻsha yerga keladi. Kunlik hisobot va zaxira fayli guruhga bormaydi.</p>
                    {isOwner && tg.groupCode && (
                      <code className="block select-all rounded-md border border-line bg-surface-2 px-3 py-2 font-mono text-sm text-ink">{`/start@${tg.botName} ${tg.groupCode}`}</code>
                    )}
                    {isOwner && <Button size="sm" loading={busy === 'POST/telegram/group'} onClick={() => call('POST', '/telegram/group')}>Guruhni tekshirish</Button>}
                  </>
                )}
              </div>
              </div>
              {isOwner && (
                <div className="flex flex-wrap gap-2">
                  <Button variant="primary" icon={<Send className="size-4" />} loading={busy === 'send'} onClick={sendNow}>Kechki hisobotni hozir yuborish</Button>
                  <Button variant="ghost" loading={busy === 'DELETE/telegram'} onClick={() => call('DELETE', '/telegram')}>Botni uzish</Button>
                </div>
              )}
            </div>
          )}
          {tg && !tg.connected && isOwner && <Button variant="ghost" size="sm" onClick={() => call('DELETE', '/telegram')}>Boshqa bot kiritish</Button>}
          {error && <Alert>{error}</Alert>}
        </div>
      )}
    </Card>
  );
}

/**
 * Reyslar jadvali: which trip left when and when it comes. The owner (or whoever runs Xabarlar) keeps it here,
 * and every morning at its time the list goes to Telegram by itself, like the pinned message did.
 */
interface TripRow { id: string; transport: 'Avto' | 'Avia'; sent: string; arrive: string | null; arrived: boolean }
interface TripPlan { rows: TripRow[]; time: string; enabled: boolean; lines: string[]; sentAt: string | null }
const newTrip = (transport: 'Avto' | 'Avia' = 'Avto'): TripRow => ({ id: `n${Date.now()}${Math.random().toString(36).slice(2, 6)}`, transport, sent: todayTashkent(), arrive: null, arrived: false });

function TripScheduleCard() {
  const toast = useToast();
  const { data, error, reload } = useApi<TripPlan>('/trips/schedule');
  const [rows, setRows] = useState<TripRow[] | null>(null);
  const [time, setTime] = useState<string | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<'save' | 'send' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const list = rows ?? data?.rows ?? [];
  const at = time ?? data?.time ?? '09:00';
  const on = enabled ?? data?.enabled ?? true;
  const dirty = rows !== null || time !== null || enabled !== null;
  const set = (id: string, patch: Partial<TripRow>) => setRows(list.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const ddmm = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
  const preview = [...list].sort((a, b) => (a.transport === b.transport ? a.sent.localeCompare(b.sent) : a.transport === 'Avto' ? -1 : 1))
    .map((r) => `${r.transport} ${ddmm(r.sent)} - ${r.arrived ? 'keldi ✅' : r.arrive ? `kelish kuni ${ddmm(r.arrive)}` : 'kelish kuni aniq emas'}`);

  async function save() {
    setBusy('save'); setProblem(null);
    try {
      await api('/trips/schedule', { method: 'PUT', body: { rows: list, time: at, enabled: on } });
      setRows(null); setTime(null); setEnabled(null); reload();
      toast({ tone: 'success', title: 'Reyslar jadvali saqlandi', description: on ? `Har kuni ${at} da Telegramga boradi` : 'Oʻzi yuborilmaydi (oʻchirilgan)' });
    } catch (e) { setProblem((e as Error).message); } finally { setBusy(null); }
  }
  async function sendNow() {
    setBusy('send'); setProblem(null);
    try {
      if (dirty) await api('/trips/schedule', { method: 'PUT', body: { rows: list, time: at, enabled: on } });
      setRows(null); setTime(null); setEnabled(null);
      await api('/trips/schedule/send', { method: 'POST' });
      reload();
      toast({ tone: 'success', title: 'Reyslar jadvali Telegramga yuborildi' });
    } catch (e) { setProblem((e as Error).message); } finally { setBusy(null); }
  }

  if (error) return <Card><ErrorState message={error} /></Card>;
  return (
    <Card>
      <CardHeader title="Reyslar jadvali" subtitle="Qaysi reys qachon ketgan va qachon keladi. Har kuni ertalab shu roʻyxat Telegramga oʻzi boradi; kimga borishini pastda, “Reyslar jadvali” xabarida belgilaysiz"
        action={<Badge tone={on ? 'success' : 'neutral'}><Clock className="size-3.5" />{on ? at : 'oʻchiq'}</Badge>} />
      <div className="space-y-2">
        {list.length === 0 && <p className="rounded-lg bg-surface-2 px-3 py-3 text-sm text-ink-3">Hali reys yoʻq. “Reys qoʻshish” ni bosing.</p>}
        {list.map((r) => (
          <div key={r.id} className={`space-y-2 rounded-xl border border-line p-2.5 ${r.arrived ? 'bg-success-soft' : ''}`}>
            <div className="flex items-center gap-3">
              <Segmented value={r.transport} onChange={(v) => set(r.id, { transport: v })} options={[{ value: 'Avto', label: 'Avto' }, { value: 'Avia', label: 'Avia' }]} />
              <label className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-ink">
                <input type="checkbox" className="size-4 accent-[var(--success)]" checked={r.arrived} onChange={(e) => set(r.id, { arrived: e.target.checked })} />Keldi
              </label>
              <button type="button" className="ml-auto grid size-9 place-items-center rounded-lg text-ink-3 hover:bg-surface-2 hover:text-danger" aria-label="Reysni oʻchirish"
                onClick={() => setRows(list.filter((x) => x.id !== r.id))}><Trash2 className="size-4" /></button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="min-w-0">
                <span className="mb-1 block text-xs text-ink-3">Ketgan kuni</span>
                <DatePicker value={r.sent} onChange={(sent) => set(r.id, { sent })} className="w-full" />
              </div>
              <div className="min-w-0">
                <span className="mb-1 flex items-center justify-between text-xs text-ink-3">Kelish kuni
                  {r.arrive && <button type="button" className="inline-flex items-center gap-0.5 hover:text-ink" onClick={() => set(r.id, { arrive: null })}><X className="size-3" />aniq emas</button>}
                </span>
                <DatePicker value={r.arrive || ''} min={r.sent} placeholder="Aniq emas" onChange={(arrive) => set(r.id, { arrive })} className="w-full" />
              </div>
            </div>
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          <Button icon={<Plus className="size-4" />} onClick={() => setRows([...list, newTrip('Avto')])}>Avto reys</Button>
          <Button icon={<Plus className="size-4" />} onClick={() => setRows([...list, newTrip('Avia')])}>Avia reys</Button>
        </div>
      </div>

      {preview.length > 0 && (
        <div className="mt-4 rounded-xl bg-surface-2 px-4 py-3">
          <div className="mb-1 text-xs font-medium text-ink-3">Telegramda shunday boradi</div>
          <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-ink">{preview.join('\n')}</pre>
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-end gap-3 text-sm">
        <Field label="Har kuni" htmlFor="trip-time" hint="Toshkent vaqti">
          <TimePicker id="trip-time" value={at} onChange={setTime} className="w-32" />
        </Field>
        <label className="mb-7 flex cursor-pointer items-center gap-2 font-medium text-ink">
          <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={on} onChange={(e) => setEnabled(e.target.checked)} />Oʻzi yuborilsin
        </label>
        <div className="mb-[1.6rem] flex flex-wrap gap-2">
          <Button loading={busy === 'save'} disabled={!dirty} onClick={() => void save()}>Saqlash</Button>
          <Button variant="primary" icon={<Send className="size-4" />} loading={busy === 'send'} disabled={!list.length} onClick={() => void sendNow()}>Hozir yuborish</Button>
        </div>
      </div>
      {data?.sentAt && <p className="text-xs text-ink-3">Oxirgi marta oʻzi yuborilgan: {new Date(data.sentAt).toLocaleString('uz-UZ', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</p>}
      {problem && <div className="mt-3"><Alert>{problem}</Alert></div>}
    </Card>
  );
}

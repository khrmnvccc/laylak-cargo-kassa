import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Clock } from 'lucide-react';
import { Button, IconButton, cx } from './ui';
import { formatDate, todayTashkent } from '../lib/format';

// Our own date, month and time pickers, so the phone's system dialog (grey, Russian, "Установить") never shows up.
// On a computer the panel drops under the button; on a phone it is a sheet over the page.

const MONTHS = ['Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun', 'Iyul', 'Avgust', 'Sentabr', 'Oktabr', 'Noyabr', 'Dekabr'];
const SHORT = ['Yan', 'Fev', 'Mar', 'Apr', 'May', 'Iyun', 'Iyul', 'Avg', 'Sen', 'Okt', 'Noy', 'Dek'];

export const monthName = (month: string) => (/^\d{4}-\d{2}$/.test(month) ? `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}` : '—');

function usePanel() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const phone = typeof window !== 'undefined' && window.matchMedia('(max-width: 639px)').matches;
  // On a computer the panel is placed on the page itself (fixed, under the button), so a dialog's scrolling box never cuts it.
  const [at, setAt] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0 });
  useEffect(() => {
    if (!open || phone || !ref.current) return;
    const place = () => {
      const r = ref.current!.getBoundingClientRect();
      const left = Math.max(8, Math.min(r.left, window.innerWidth - 308));
      setAt(window.innerHeight - r.bottom < 380 && r.top > 380 ? { left, bottom: window.innerHeight - r.top + 6 } : { left, top: r.bottom + 6 });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && !panelRef.current?.contains(e.target as Node) && !(e.target as Element).closest?.('[data-picker-panel]') && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const wrap = (panel: ReactElement) => createPortal(phone ? (
    <>
      <div className="fixed inset-0 z-50 bg-black/25 anim-fade" onClick={() => setOpen(false)} />
      {panel}
    </>
  ) : <div className="fixed z-[70]" style={at}>{panel}</div>, document.body);
  return { open, setOpen, ref, panelRef, wrap };
}

function Trigger({ id, icon, label, open, invalid, onClick, className }: { id?: string; icon: ReactNode; label: string; open: boolean; invalid?: boolean; onClick: () => void; className?: string }) {
  return (
    <button id={id} type="button" onClick={onClick} aria-expanded={open} aria-haspopup="dialog"
      className={cx('flex h-10 items-center gap-2 rounded-lg border bg-surface px-3 text-left text-[15px] font-medium text-ink shadow-soft transition-colors hover:bg-surface-2 sm:text-sm',
        invalid ? 'border-danger' : open ? 'border-primary ring-2 ring-primary/20' : 'border-line', className)}>
      <span className="text-ink-3">{icon}</span>
      <span className="flex-1 truncate num">{label}</span>
      <ChevronDown className={cx('size-4 text-ink-3 transition-transform', open && 'rotate-180')} />
    </button>
  );
}

const panelClass = 'relative z-40 w-[300px] rounded-xl border border-line solid-strip p-3 shadow-pop anim-pop max-sm:fixed max-sm:inset-x-4 max-sm:top-auto max-sm:bottom-24 max-sm:z-50 max-sm:w-auto';

const cell = (on: boolean, disabled = false) => cx(
  'h-10 rounded-lg text-sm font-medium transition-colors num',
  disabled ? 'cursor-not-allowed text-ink-3 opacity-40' : on ? 'bg-primary text-primary-fg shadow-soft' : 'text-ink hover:bg-surface-2',
);

/** Picks a month ('YYYY-MM'): a year with arrows and the twelve months. Months after `max` cannot be picked. */
export function MonthPicker({ id, value, max, onChange, className }: { id?: string; value: string; max?: string; onChange: (month: string) => void; className?: string }) {
  const { open, setOpen, ref, panelRef, wrap } = usePanel();
  const [year, setYear] = useState(Number(value.slice(0, 4)) || new Date().getFullYear());
  useEffect(() => { if (open) setYear(Number(value.slice(0, 4)) || new Date().getFullYear()); }, [open]);
  const maxYear = max ? Number(max.slice(0, 4)) : Infinity;
  return (
    <div className="relative" ref={ref}>
      <Trigger id={id} icon={<CalendarDays className="size-4" />} label={monthName(value)} open={open} onClick={() => setOpen((o) => !o)} className={className} />
      {open && wrap(
        <div ref={panelRef} data-picker-panel role="dialog" aria-label="Oyni tanlang" className={panelClass}>
          <div className="mb-2 flex items-center justify-between">
            <IconButton label="Oldingi yil" onClick={() => setYear((y) => y - 1)}><ChevronLeft className="size-4" /></IconButton>
            <div className="text-base font-semibold text-ink num">{year}</div>
            <IconButton label="Keyingi yil" disabled={year >= maxYear} onClick={() => setYear((y) => y + 1)} className="disabled:opacity-30"><ChevronRight className="size-4" /></IconButton>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {SHORT.map((m, i) => {
              const key = `${year}-${String(i + 1).padStart(2, '0')}`;
              const disabled = Boolean(max && key > max);
              return (
                <button key={key} type="button" disabled={disabled} aria-pressed={key === value} className={cell(key === value, disabled)}
                  onClick={() => { onChange(key); setOpen(false); }}>{m}</button>
              );
            })}
          </div>
        </div>,
      )}
    </div>
  );
}

/** Picks a time ('HH:MM') between `min` and `max`: the hours, then the minutes in steps of five. */
export function TimePicker({ id, value, min = '00:00', max = '23:59', onChange, invalid, className }: {
  id?: string; value: string; min?: string; max?: string; onChange: (time: string) => void; invalid?: boolean; className?: string;
}) {
  const { open, setOpen, ref, panelRef, wrap } = usePanel();
  const [hour, setHour] = useState(value.slice(0, 2));
  const [minute, setMinute] = useState(value.slice(3, 5));
  useEffect(() => { if (open) { setHour(value.slice(0, 2)); setMinute(value.slice(3, 5)); } }, [open]);
  const hours = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0')).filter((h) => h >= min.slice(0, 2) && h <= max.slice(0, 2));
  const minutes = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, '0'));
  const picked = `${hour}:${minute}`;
  const ok = /^\d{2}:\d{2}$/.test(picked) && picked >= min && picked <= max;
  return (
    <div className="relative" ref={ref}>
      <Trigger id={id} icon={<Clock className="size-4" />} label={value || '—'} open={open} invalid={invalid} onClick={() => setOpen((o) => !o)} className={className} />
      {open && wrap(
        <div ref={panelRef} data-picker-panel role="dialog" aria-label="Vaqtni tanlang" className={panelClass}>
          <div className="mb-3 rounded-lg bg-surface-2 py-2 text-center text-3xl font-semibold tracking-tight text-ink num">{picked}</div>
          <div className="mb-1.5 text-xs font-medium text-ink-3">Soat</div>
          <div className="mb-3 grid grid-cols-4 gap-1.5">
            {hours.map((h) => (
              <button key={h} type="button" aria-pressed={h === hour} className={cell(h === hour)}
                onClick={() => { setHour(h); if (`${h}:${minute}` > max) setMinute('00'); }}>{h}</button>
            ))}
          </div>
          <div className="mb-1.5 text-xs font-medium text-ink-3">Daqiqa</div>
          <div className="mb-3 grid grid-cols-6 gap-1">
            {minutes.map((m) => {
              const disabled = `${hour}:${m}` > max || `${hour}:${m}` < min;
              return <button key={m} type="button" disabled={disabled} aria-pressed={m === minute} className={cell(m === minute, disabled)} onClick={() => setMinute(m)}>{m}</button>;
            })}
          </div>
          <div className="flex gap-2">
            <Button className="flex-1" onClick={() => setOpen(false)}>Bekor</Button>
            <Button variant="primary" className="flex-1" disabled={!ok} onClick={() => { onChange(picked); setOpen(false); }}>Tanlash</Button>
          </div>
        </div>,
      )}
    </div>
  );
}

const WEEK = ['Du', 'Se', 'Ch', 'Pa', 'Ju', 'Sh', 'Ya'];
const pad = (n: number) => String(n).padStart(2, '0');

/** Picks a day ('YYYY-MM-DD') on a month calendar (Monday first). Days outside min…max cannot be picked. */
export function DatePicker({ id, value, min, max, onChange, invalid, className, placeholder = 'Sanani tanlang' }: {
  id?: string; value: string; min?: string; max?: string; onChange: (date: string) => void; invalid?: boolean; className?: string; placeholder?: string;
}) {
  const { open, setOpen, ref, panelRef, wrap } = usePanel();
  const start = () => (/^\d{4}-\d{2}/.test(value) ? value.slice(0, 7) : (max || todayTashkent()).slice(0, 7));
  const [month, setMonth] = useState(start);
  useEffect(() => { if (open) setMonth(start()); }, [open]);
  const [y, m] = month.split('-').map(Number);
  const first = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const shift = (d: number) => { const t = new Date(Date.UTC(y, m - 1 + d, 1)); setMonth(`${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}`); };
  const label = /^\d{4}-\d{2}-\d{2}$/.test(value) ? formatDate(value) : placeholder;
  return (
    <div className="relative" ref={ref}>
      <Trigger id={id} icon={<CalendarDays className="size-4" />} label={label} open={open} invalid={invalid} onClick={() => setOpen((o) => !o)} className={className} />
      {open && wrap(
        <div ref={panelRef} data-picker-panel role="dialog" aria-label="Sanani tanlang" className={panelClass}>
          <div className="mb-2 flex items-center justify-between">
            <IconButton label="Oldingi oy" disabled={Boolean(min && `${month}-31` < min)} onClick={() => shift(-1)} className="disabled:opacity-30"><ChevronLeft className="size-4" /></IconButton>
            <div className="text-base font-semibold text-ink num">{monthName(month)}</div>
            <IconButton label="Keyingi oy" disabled={Boolean(max && `${month}-01` >= max.slice(0, 7) + '-01')} onClick={() => shift(1)} className="disabled:opacity-30"><ChevronRight className="size-4" /></IconButton>
          </div>
          <div className="grid grid-cols-7 gap-1 text-center">
            {WEEK.map((w) => <div key={w} className="pb-1 text-xs font-medium text-ink-3">{w}</div>)}
            {Array.from({ length: first }, (_, i) => <div key={`e${i}`} />)}
            {Array.from({ length: days }, (_, i) => {
              const key = `${month}-${pad(i + 1)}`;
              const disabled = Boolean((max && key > max) || (min && key < min));
              return (
                <button key={key} type="button" disabled={disabled} aria-pressed={key === value} className={cx(cell(key === value, disabled), 'h-9 px-0')}
                  onClick={() => { onChange(key); setOpen(false); }}>{i + 1}</button>
              );
            })}
          </div>
          {(!max || max >= todayTashkent()) && (!min || min <= todayTashkent()) && (
            <Button className="mt-3 w-full" onClick={() => { onChange(todayTashkent()); setOpen(false); }}>Bugun</Button>
          )}
        </div>,
      )}
    </div>
  );
}

/** A day and a time together ('YYYY-MM-DDTHH:MM', like a datetime-local input). Empty stays empty until a day is picked. */
export function DateTimePicker({ id, value, min, max, onChange, invalid }: { id?: string; value: string; min?: string; max?: string; onChange: (v: string) => void; invalid?: boolean }) {
  const day = value.slice(0, 10);
  const time = value.slice(11, 16) || '09:00';
  const maxDay = max?.slice(0, 10);
  const maxTime = maxDay && day === maxDay ? max!.slice(11, 16) : undefined;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <DatePicker id={id} value={day} min={min?.slice(0, 10)} max={maxDay} invalid={invalid}
        onChange={(d) => onChange(`${d}T${maxDay && d === maxDay && max!.slice(11, 16) < time ? max!.slice(11, 16) : time}`)} />
      <TimePicker value={day ? time : ''} max={maxTime} invalid={invalid} onChange={(t) => onChange(`${day || maxDay || todayTashkent()}T${t}`)} />
    </div>
  );
}

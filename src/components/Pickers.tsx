import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Clock } from 'lucide-react';
import { Button, IconButton, cx } from './ui';

// Our own month and time pickers, so the phone's system dialog (grey, Russian, "Установить") never shows up.
// On a computer the panel drops under the button; on a phone it is a sheet over the page.

const MONTHS = ['Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun', 'Iyul', 'Avgust', 'Sentabr', 'Oktabr', 'Noyabr', 'Dekabr'];
const SHORT = ['Yan', 'Fev', 'Mar', 'Apr', 'May', 'Iyun', 'Iyul', 'Avg', 'Sen', 'Okt', 'Noy', 'Dek'];

export const monthName = (month: string) => (/^\d{4}-\d{2}$/.test(month) ? `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}` : '—');

function usePanel() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const phone = typeof window !== 'undefined' && window.matchMedia('(max-width: 639px)').matches;
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && !panelRef.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const wrap = (panel: ReactElement) => (phone ? createPortal(
    <>
      <div className="fixed inset-0 z-50 bg-black/25 anim-fade" onClick={() => setOpen(false)} />
      {panel}
    </>,
    document.body,
  ) : panel);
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

const panelClass = 'absolute left-0 top-12 z-40 w-[300px] rounded-xl border border-line solid-strip p-3 shadow-pop anim-pop max-sm:fixed max-sm:inset-x-4 max-sm:top-auto max-sm:bottom-24 max-sm:z-50 max-sm:w-auto';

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
        <div ref={panelRef} role="dialog" aria-label="Oyni tanlang" className={panelClass}>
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
        <div ref={panelRef} role="dialog" aria-label="Vaqtni tanlang" className={panelClass}>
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

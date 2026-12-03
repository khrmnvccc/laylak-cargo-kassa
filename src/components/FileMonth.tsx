import { useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, Sparkles } from 'lucide-react';
import { monthFileName, monthTitle, setFileMonth, shiftMonth, startNewMonth, thisMonth, useFileMonth } from '../lib/fileMonth';
import { Button, IconButton, Modal, cx } from './ui';

type Base = 'kassa_naxt' | 'kassa_karta' | 'otchyot';

/** The month the Excel files are named after, with the "Yangi oy" button. */
export function FileMonthBar({ files }: { files: Base[] }) {
  const month = useFileMonth();
  const behind = month < thisMonth();
  return (
    <div className={cx('rounded-xl border p-3 space-y-2', behind ? 'border-warn/30 bg-warn-soft' : 'border-line bg-surface-2')}>
      <div className="flex items-center gap-1">
        <span className="text-xs text-ink-3 mr-auto">Fayl nomidagi oy</span>
        <IconButton label="Oldingi oy" className="size-8" onClick={() => setFileMonth(shiftMonth(month, -1))}><ChevronLeft className="size-4" /></IconButton>
        <span className="min-w-[7.5rem] text-center text-sm font-semibold">{monthTitle(month)}</span>
        <IconButton label="Keyingi oy" className="size-8" onClick={() => setFileMonth(shiftMonth(month, 1))}><ChevronRight className="size-4" /></IconButton>
      </div>
      <div className="space-y-0.5">
        {files.map((f) => <p key={f} className="truncate font-mono text-xs text-ink-2">{monthFileName(f, month)}</p>)}
      </div>
      {behind && <p className="text-xs text-warn">{monthTitle(thisMonth())} boshlandi. Fayllar yangi oy nomi bilan kelishi uchun “Yangi oy”ni bosing.</p>}
      <Button size="sm" variant={behind ? 'primary' : 'secondary'} className="w-full" icon={<Sparkles className="size-4" />} onClick={startNewMonth}>
        Yangi oy
      </Button>
    </div>
  );
}

/** A small month chip next to a one-click Excel button; opens the bar in a modal. */
export function FileMonthChip({ files }: { files: Base[] }) {
  const month = useFileMonth();
  const [open, setOpen] = useState(false);
  const behind = month < thisMonth();
  return (
    <>
      <Button icon={<CalendarDays className="size-4" />} variant={behind ? 'primary' : 'secondary'} onClick={() => setOpen(true)} title="Excel fayl nomidagi oy">
        {monthTitle(month).split(' ')[0]}
      </Button>
      {open && (
        <Modal open onClose={() => setOpen(false)} title="Excel fayl nomi" size="sm"
          description="Fayl nomi butun oy oʻzgarmaydi. Yangi oy boshlanganda “Yangi oy”ni bosing."
          footer={<Button onClick={() => setOpen(false)}>Tayyor</Button>}>
          <FileMonthBar files={files} />
        </Modal>
      )}
    </>
  );
}

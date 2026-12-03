import { useSyncExternalStore } from 'react';
import { todayTashkent } from './format';

// The month the downloaded Excel files are named after ("kassa_naxt_Dekabr_2026.xlsx"), so the name
// stays the same all month. It moves on only when the "Yangi oy" button is pressed. Kept on the device.
const KEY = 'lk_excel_month';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const NAMES = ['Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun', 'Iyul', 'Avgust', 'Sentyabr', 'Oktyabr', 'Noyabr', 'Dekabr'];

export const thisMonth = () => todayTashkent().slice(0, 7);

export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number);
  const n = y * 12 + (m - 1) + by;
  return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
}

/** "2026-12" → "Dekabr 2026". */
export function monthTitle(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return `${NAMES[m - 1]} ${y}`;
}

function read(): string {
  try {
    const v = localStorage.getItem(KEY);
    if (v && MONTH_RE.test(v)) return v;
  } catch { /* storage blocked */ }
  return thisMonth();
}
let current = read();
const listeners = new Set<() => void>();

export function getFileMonth() { return current; }

export function setFileMonth(month: string) {
  if (!MONTH_RE.test(month) || month === current) return;
  current = month;
  try { localStorage.setItem(KEY, month); } catch { /* storage blocked */ }
  listeners.forEach((fn) => fn());
}

/** "Yangi oy": the month after the one in use; if that one is already past, straight to this month. */
export function startNewMonth() {
  const now = thisMonth();
  setFileMonth(current < now ? now : shiftMonth(current, 1));
}

const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const useFileMonth = () => useSyncExternalStore(subscribe, () => current);

/** File names: "kassa_naxt_Dekabr_2026.xlsx", "kassa_karta_Dekabr_2026.xlsx", "otchyot_Dekabr_2026.xlsx". */
export const monthFileName = (base: 'kassa_naxt' | 'kassa_karta' | 'otchyot', month = current) =>
  `${base}_${monthTitle(month).replace(' ', '_')}.xlsx`;

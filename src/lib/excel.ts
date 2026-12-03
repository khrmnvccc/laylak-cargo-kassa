import type { BalanceMonth, Payment } from './types';
import { kassaXlsx, otchyotXlsx } from './kassaBooks';
import { monthFileName } from './fileMonth';
import { todayTashkent } from './format';

function save(bytes: Uint8Array, fileName: string) {
  const blob = new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** The daily report book ("otchyot"), laid out like the kassa's own file. */
// File names carry the month chosen with "Yangi oy" (src/lib/fileMonth.ts), not the dates, so they stay the same all month.
export async function downloadOtchyotXlsx(payments: Payment[]) {
  save(otchyotXlsx(payments), monthFileName('otchyot'));
}

/** One kassa book: "kassa naxt" (1-kassa) or "kassa karta" (2-kassa). */
export async function downloadKassaBook(data: BalanceMonth, source: 'cash' | 'card', categoryLabel: (c: string) => string) {
  save(kassaXlsx(data, source, categoryLabel, todayTashkent()), monthFileName(source === 'cash' ? 'kassa_naxt' : 'kassa_karta'));
}

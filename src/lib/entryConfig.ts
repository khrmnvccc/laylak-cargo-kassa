// How the "Toʻlov kiritish" form behaves, set by the owner in Sozlamalar.
// Shared by the server (to check new payments) and the browser (to show the form).

export interface EntrySettings {
  /** A new payment must come with a picture of the client's orders. On by default, as before. */
  photoRequired: boolean;
  /** A new payment must list one six-digit order number (Buyurtma №) for each trip (reys). */
  orderNosRequired: boolean;
}

export const DEFAULT_ENTRY: EntrySettings = { photoRequired: true, orderNosRequired: true };

export function cleanEntry(raw: unknown): EntrySettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return { photoRequired: r.photoRequired !== false, orderNosRequired: r.orderNosRequired !== false };
}

/** An order number as the site prints it: "Buyurtma № 108949", six digits. */
export const ORDER_NO_RE = /^\d{6}$/;

/** The most order-number boxes the form shows; more trips than this are rare and checked the same way. */
export const MAX_ORDER_NOS = 50;

/**
 * Checks the order numbers typed for a payment with `trips` trips. Empty boxes are dropped.
 * Returns the clean list, or an error in the kassa's words.
 */
export function checkOrderNos(raw: unknown, trips: number | null, required: boolean): { orderNos: string[]; error?: string } {
  const list = (Array.isArray(raw) ? raw : []).slice(0, 1000).map((v) => String(v ?? '').replace(/\D/g, '')).filter(Boolean);
  if (list.some((n) => !ORDER_NO_RE.test(n))) return { orderNos: list, error: 'Buyurtma raqami 6 ta raqamdan iborat boʻlsin' };
  if (new Set(list).size !== list.length) return { orderNos: list, error: 'Bir xil buyurtma raqami ikki marta yozilgan' };
  const need = trips ?? 1;
  if (list.length > Math.max(need, 0)) return { orderNos: list, error: `Reyslar soni ${need} ta, buyurtma raqami esa ${list.length} ta` };
  if (required && list.length < need) {
    return { orderNos: list, error: need === 1 ? 'Buyurtma raqamini kiriting' : `${need} ta buyurtma raqamini kiriting (${list.length} tasi yozilgan)` };
  }
  return { orderNos: list };
}

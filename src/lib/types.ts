import type { Perm } from './perms';

export type Role = 'owner' | 'admin' | 'worker';
export type Method = 'cash' | 'card' | 'yandex' | 'pochta';

export interface User {
  id: string;
  username: string;
  full_name: string;
  role: Role;
  permissions: Perm[];
  /** Branches this person sees; null = all. */
  branches?: number[] | null;
}

export interface Payment {
  id: string;
  client_code: string;
  client_name: string | null;
  amount: number;
  method: Method;
  note: string | null;
  paid_at: string;
  created_by: string | null;
  created_by_name: string;
  created_at: string;
  voided_at: string | null;
  voided_by_name: string | null;
  void_reason: string | null;
  is_legacy: boolean;
  client_phone?: string | null;
  /** Reyslar soni from the daily report; null = not given (counts as one). */
  trips?: number | null;
  /** Last edit (type, sum, note…), if the payment was changed after it was entered. */
  edited_at?: string | null;
  edited_by_name?: string | null;
  /** Order numbers (Buyurtma №) typed with the payment, one for each trip. */
  order_nos?: string[] | null;
}

export interface Totals {
  total: number;
  cash: number;
  card: number;
  yandex: number;
  pochta: number;
  count: number;
  clients?: number;
}

export interface DayRow extends Totals {
  day: string;
}

export interface WorkerRow extends Totals {
  id: string;
  name: string;
}

export interface Summary {
  from: string;
  to: string;
  previousRange: { from: string; to: string };
  totals: Totals;
  previous: Totals;
  byWorker: WorkerRow[];
  byDay: DayRow[];
  recent: Payment[];
}

export interface PaymentList extends Totals {
  /** Reyslar soni of the active payments in the list (all pages). */
  trips?: number | string;
  from: string;
  to: string;
  items: Payment[];
  limit: number;
  offset: number;
  /** With the Filtr on: the client IDs whose payments are listed. */
  found?: string[];
}

export interface PeriodRow extends Totals {
  period: string;
  clients: number;
  active_days: number;
}

export interface Staff extends Totals {
  id: string;
  username: string;
  full_name: string;
  role: Role;
  permissions: Perm[];
  branches?: number[] | null;
  is_active: boolean;
  created_at: string;
  last_login_at: string | null;
}

export interface ClientRow {
  code: string;
  full_name: string | null;
  phone: string | null;
  total: number;
  cash: number;
  /** Card, Yandex and Pochta together. */
  card: number;
  online: number;
  count: number;
  last_paid_at: string | null;
}

export interface ClientList {
  items: ClientRow[];
  sort: 'active' | 'most' | 'least' | 'recent';
  limit: number;
  offset: number;
  clients: number;
  active30: number;
  total: number;
  cash: number;
  card: number;
}

export type Source = Method;
export type ExpenseCategory = 'tovar' | 'paket' | 'yetkazish' | 'yoqilgi' | 'ijara' | 'oylik' | 'kommunal' | 'inkassa' | 'tovar_olib_kelish' | 'togamga' | 'arofat' | 'boshqa';

export interface SourceBalance {
  source: 'cash' | 'card';
  opening: number;
  income: number;
  income_yandex: number;
  income_pochta: number;
  expense: number;
  adjustment: number;
  closing: number;
  current: number;
}

export interface Expense {
  id: string;
  amount: number;
  source: 'cash' | 'card';
  category: ExpenseCategory;
  note: string | null;
  spent_at: string;
  created_by_name: string;
  voided_at: string | null;
  voided_by_name: string | null;
  void_reason: string | null;
  edited_at?: string | null;
  edited_by_name?: string | null;
}

export interface Adjustment {
  id: string;
  source: Source;
  amount: number;
  note: string;
  at: string;
  created_by_name: string;
}

export interface BalanceReport {
  date: string;
  sources: SourceBalance[];
  expenses: Expense[];
  adjustments: Adjustment[];
  recent: Array<{
    day: string; income: number; cash_income: number; card_income: number; yandex_income: number; pochta_income: number;
    expense: number; cash_expense: number; card_expense: number;
  }>;
}

export interface BalanceMonth {
  first: string;
  last: string;
  opening: Record<'cash' | 'card', number>;
  /** The kassas the person may see: 'cash' = 1-kassa (naqd), 'card' = 2-kassa (karta). */
  sources?: Array<'cash' | 'card'>;
  days: Array<{ day: string; source: 'cash' | 'card'; income: number; expense: number; adjustment: number }>;
  expenses: Array<Pick<Expense, 'id' | 'amount' | 'source' | 'category' | 'note' | 'spent_at' | 'created_by_name'>>;
  adjustments: Adjustment[];
}

export interface AttendanceRow {
  id: string;
  user_id: string;
  user_name: string;
  check_in_at: string;
  check_out_at: string | null;
  in_distance: number | null;
  out_distance: number | null;
  /** "Ketdim" was never pressed; closed with zero length the next time. */
  forgot_out: boolean;
  edited_by_name: string | null;
  edited_at: string | null;
  /** Tashkent date of the arrival, YYYY-MM-DD. */
  day: string;
}

export interface MyAttendance {
  open: AttendanceRow | null;
  items: AttendanceRow[];
  officeSet: boolean;
  radius: number | null;
}

/** A parcel with a printed kassa sticker; paid once a payment is linked and not cancelled. */
export interface Order {
  id: string;
  scan_code: string;
  public_token: string;
  client_code: string;
  client_name: string | null;
  phone: string | null;
  order_no: string | null;
  transport: string | null;
  places: number | null;
  weight: number | null;
  amount: number;
  received_at: string;
  note: string | null;
  created_by_name: string;
  created_at: string;
  payment_id: string | null;
  paid_method: Method | null;
  paid_at: string | null;
  paid_by: string | null;
  issued_at: string | null;
  issued_by_name: string | null;
  /** Paid before it reached the kassa (in the admin panel): no payment, the kassa's money is unchanged. */
  prepaid_at: string | null;
  prepaid_by_name: string | null;
}

import pg from 'pg';
import { attachDatabasePool } from '@vercel/functions';

// One pool per server instance. On Vercel each warm function reuses it.
const globalForPool = globalThis as unknown as { __kassaPool?: pg.Pool; __kassaSchema?: Promise<void> };

// BIGINT (so'm amounts, counts) fits safely in a JS number for our ranges.
pg.types.setTypeParser(20, (value) => Number(value));
// DATE columns stay as plain 'YYYY-MM-DD' strings, never shifted by the server timezone.
pg.types.setTypeParser(1082, (value) => value);

export function getPool(): pg.Pool {
  if (!globalForPool.__kassaPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new HttpError(503, 'Database sozlanmagan (DATABASE_URL yo‘q)');
    const isLocal = /localhost|127\.0\.0\.1/.test(connectionString);
    globalForPool.__kassaPool = new pg.Pool({
      connectionString,
      max: Number(process.env.DB_POOL_MAX) || 3,
      // Keep connections a while: opening a new TLS connection to the database is the slow part of a request.
      idleTimeoutMillis: 60_000,
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
    });
    // On Vercel, lets the platform close idle clients cleanly before an instance is suspended.
    if (process.env.VERCEL) attachDatabasePool(globalForPool.__kassaPool);
  }
  return globalForPool.__kassaPool;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function query<T = any>(text: string, params: unknown[] = []): Promise<T[]> {
  await ensureSchema();
  const result = await getPool().query(text, params);
  return result.rows as T[];
}

export async function transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const value = await fn(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// Business day boundaries are always computed in Tashkent time (UTC+5, no DST).
export const TZ = 'Asia/Tashkent';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT NOT NULL UNIQUE CHECK (username = lower(username) AND length(username) BETWEEN 3 AND 40),
  full_name TEXT NOT NULL CHECK (length(full_name) BETWEEN 2 AND 80),
  role TEXT NOT NULL CHECK (role IN ('admin', 'worker')),
  password_hash TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS app_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS app_sessions_user_idx ON app_sessions(user_id);

CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS clients (
  code TEXT PRIMARY KEY CHECK (length(code) BETWEEN 1 AND 40),
  full_name TEXT,
  phone TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_code TEXT NOT NULL REFERENCES clients(code) ON UPDATE CASCADE,
  client_name TEXT,
  amount BIGINT NOT NULL CHECK (amount > 0 AND amount <= 10000000000),
  method TEXT NOT NULL CHECK (method IN ('cash', 'card')),
  note TEXT,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  voided_at TIMESTAMPTZ,
  voided_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
  voided_by_name TEXT,
  void_reason TEXT,
  legacy_id TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS payments_paid_at_idx ON payments(paid_at DESC);
CREATE INDEX IF NOT EXISTS payments_client_idx ON payments(client_code, paid_at DESC);
CREATE INDEX IF NOT EXISTS payments_created_by_idx ON payments(created_by, paid_at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  user_id UUID,
  user_name TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  details JSONB
);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON audit_log(at DESC);

-- Untouched copy of every record found in the old per-account storage.
CREATE TABLE IF NOT EXISTS legacy_import (
  owner_id TEXT NOT NULL,
  record_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_id, record_type, record_id)
);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The browser never connects to the database directly: every request goes through
-- the server API, which checks the session and role. RLS is enabled with no
-- policies so that any non-owner role (for example a leaked read-only key) sees nothing.
ALTER TABLE app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE login_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE legacy_import ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_meta ENABLE ROW LEVEL SECURITY;

-- Payment amounts and authorship can never be rewritten, only voided by an admin.
CREATE OR REPLACE FUNCTION payments_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.amount <> OLD.amount OR NEW.method <> OLD.method OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.paid_at <> OLD.paid_at OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'payments are append-only; void instead of editing';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS payments_guard_trg ON payments;
CREATE TRIGGER payments_guard_trg BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION payments_guard();

CREATE OR REPLACE FUNCTION payments_no_delete() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'payments cannot be deleted; void instead';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS payments_no_delete_trg ON payments;
CREATE TRIGGER payments_no_delete_trg BEFORE DELETE ON payments FOR EACH ROW EXECUTE FUNCTION payments_no_delete();
`;

// v2: Yandex and Pochta payment types, expenses (rasxod) and balance adjustments.
const SCHEMA_V2_SQL = `
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_method_check;
ALTER TABLE payments ADD CONSTRAINT payments_method_check CHECK (method IN ('cash', 'card', 'yandex', 'pochta'));

CREATE TABLE IF NOT EXISTS expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  amount BIGINT NOT NULL CHECK (amount > 0 AND amount <= 10000000000),
  source TEXT NOT NULL CHECK (source IN ('cash', 'card')),
  category TEXT NOT NULL CHECK (category IN ('tovar', 'paket', 'yetkazish', 'yoqilgi', 'ijara', 'oylik', 'kommunal', 'inkassa', 'boshqa')),
  note TEXT,
  spent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  voided_at TIMESTAMPTZ,
  voided_by_name TEXT,
  void_reason TEXT
);
CREATE INDEX IF NOT EXISTS expenses_spent_at_idx ON expenses(spent_at DESC);
ALTER TABLE expenses ENABLE ROW LEVEL SECURITY;

-- Signed corrections to a balance: the opening balance, a cash count difference, money moved out.
CREATE TABLE IF NOT EXISTS balance_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source TEXT NOT NULL CHECK (source IN ('cash', 'card', 'yandex', 'pochta')),
  amount BIGINT NOT NULL CHECK (amount <> 0 AND abs(amount) <= 100000000000),
  note TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS balance_adjustments_at_idx ON balance_adjustments(at DESC);
ALTER TABLE balance_adjustments ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION expenses_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.amount <> OLD.amount OR NEW.source <> OLD.source OR NEW.spent_at <> OLD.spent_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'expenses are append-only; void instead of editing';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS expenses_guard_trg ON expenses;
CREATE TRIGGER expenses_guard_trg BEFORE UPDATE ON expenses FOR EACH ROW EXECUTE FUNCTION expenses_guard();

CREATE OR REPLACE FUNCTION ledger_no_delete() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger rows cannot be deleted';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS expenses_no_delete_trg ON expenses;
CREATE TRIGGER expenses_no_delete_trg BEFORE DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION ledger_no_delete();
DROP TRIGGER IF EXISTS adjustments_no_change_trg ON balance_adjustments;
CREATE TRIGGER adjustments_no_change_trg BEFORE UPDATE OR DELETE ON balance_adjustments FOR EACH ROW EXECUTE FUNCTION ledger_no_delete();
`;

const SCHEMA_V3_SQL = `
-- Per-worker rights; NULL means the default worker rights (see server/perms.ts). Admins have all rights.
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS permissions TEXT[];

-- One row per arrival: when a person pressed "Keldim" and "Ketdim", and how far from the office they were.
CREATE TABLE IF NOT EXISTS attendance (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  check_in_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  check_out_at TIMESTAMPTZ,
  in_distance INTEGER,
  in_accuracy INTEGER,
  out_distance INTEGER,
  out_accuracy INTEGER,
  -- "Ketdim" was never pressed; the row was closed the next time the person arrived.
  forgot_out BOOLEAN NOT NULL DEFAULT FALSE,
  edited_by_name TEXT,
  edited_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (check_out_at IS NULL OR check_out_at >= check_in_at)
);
-- At most one open (not yet checked out) arrival per person.
CREATE UNIQUE INDEX IF NOT EXISTS attendance_open_idx ON attendance(user_id) WHERE check_out_at IS NULL;
CREATE INDEX IF NOT EXISTS attendance_in_idx ON attendance(check_in_at DESC);
ALTER TABLE attendance ENABLE ROW LEVEL SECURITY;
`;

// Three levels: owner (Ega, can do everything), admin and worker. Everyone who was an admin so far
// keeps full control by becoming an owner; the owner can then make others plain admins.
const SCHEMA_V4_SQL = `
ALTER TABLE app_users DROP CONSTRAINT IF EXISTS app_users_role_check;
UPDATE app_users SET role = 'owner' WHERE role = 'admin';
ALTER TABLE app_users ADD CONSTRAINT app_users_role_check CHECK (role IN ('owner', 'admin', 'worker'));
`;

// Bank receipts read from a photo ("Chek orqali"). Only what was read is kept, never the image;
// key is the bank's transaction number so the same receipt cannot be counted twice.
const SCHEMA_V5_SQL = `
CREATE TABLE IF NOT EXISTS receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT NOT NULL UNIQUE,
  bank TEXT,
  transaction_id TEXT,
  amount BIGINT NOT NULL CHECK (amount > 0),
  receipt_paid_at TIMESTAMPTZ,
  sender TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  payment_ids UUID[] NOT NULL DEFAULT '{}',
  created_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE receipts ENABLE ROW LEVEL SECURITY;
`;

// Parcels with a printed sticker: scanning its code in the kassa shows what the client owes and
// takes the payment. scan_code is digits only so the scanner types it the same in any keyboard layout.
const SCHEMA_V6_SQL = `
CREATE SEQUENCE IF NOT EXISTS orders_scan_seq START 100001;
CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scan_code TEXT NOT NULL UNIQUE,
  client_code TEXT NOT NULL REFERENCES clients(code) ON UPDATE CASCADE,
  client_name TEXT,
  phone TEXT,
  order_no TEXT,
  transport TEXT,
  places INTEGER,
  weight NUMERIC(10, 2),
  amount BIGINT NOT NULL CHECK (amount > 0 AND amount <= 10000000000),
  received_at DATE NOT NULL,
  note TEXT,
  payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
  created_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS orders_client_idx ON orders(client_code, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_created_idx ON orders(created_at DESC);
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
`;

// v7: every order gets a secret for its public status page (the sticker QR), so codes can't be guessed.
const SCHEMA_V7_SQL = `
ALTER TABLE orders ADD COLUMN IF NOT EXISTS public_token TEXT NOT NULL DEFAULT substr(replace(gen_random_uuid()::text, '-', ''), 1, 20);
`;

// The live-update check reads these maxima every few seconds; indexes keep it from scanning whole tables.
const SCHEMA_V8_SQL = `
CREATE INDEX IF NOT EXISTS payments_updated_idx ON payments(updated_at);
CREATE INDEX IF NOT EXISTS clients_updated_idx ON clients(updated_at);
CREATE INDEX IF NOT EXISTS expenses_updated_idx ON expenses(updated_at);
`;

// v9: an order is "handed out" (berildi) on its own, apart from being paid, so the stock left in
// the warehouse can be listed even when a parcel was paid outside the kassa.
const SCHEMA_V9_SQL = `
ALTER TABLE orders ADD COLUMN IF NOT EXISTS issued_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS issued_by_name TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS orders_updated_idx ON orders(updated_at);
UPDATE orders o SET issued_at = p.paid_at, issued_by_name = p.created_by_name
  FROM payments p WHERE p.id = o.payment_id AND p.voided_at IS NULL AND o.issued_at IS NULL;
`;

// v10: an order paid before it reached the kassa (in the admin panel) is marked so, without a payment,
// so it never shows as owed and the kassa's money is not counted twice.
const SCHEMA_V10_SQL = `
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prepaid_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prepaid_by_name TEXT;
`;

// v11: "reyslar soni" of a payment, as the daily report (otchyot) has it; NULL when not given.
const SCHEMA_V11_SQL = `
ALTER TABLE payments ADD COLUMN IF NOT EXISTS trips INTEGER CHECK (trips IS NULL OR trips BETWEEN 0 AND 1000);
`;

// v12: three more expense categories from the kassa books (tovar olib kelish, togʻamga, Arofat akaga).
const SCHEMA_V12_SQL = `
ALTER TABLE expenses DROP CONSTRAINT IF EXISTS expenses_category_check;
ALTER TABLE expenses ADD CONSTRAINT expenses_category_check CHECK (category IN ('tovar', 'paket', 'yetkazish', 'yoqilgi', 'ijara', 'oylik', 'kommunal', 'inkassa', 'tovar_olib_kelish', 'togamga', 'arofat', 'boshqa'));
`;

// v13: the Telegram sent list on the Sozlamalar page (what went to whom, and whether it arrived).
const SCHEMA_V13_SQL = `
CREATE TABLE IF NOT EXISTS telegram_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  template TEXT NOT NULL,
  chat TEXT NOT NULL,
  ok BOOLEAN NOT NULL,
  text TEXT NOT NULL,
  error TEXT
);
ALTER TABLE telegram_log ENABLE ROW LEVEL SECURITY;
`;

// New rights split out of older ones: whoever had the older right keeps what it used to allow.
const SCHEMA_V14_SQL = `
UPDATE app_users SET permissions = array_cat(permissions, ARRAY['orders.manage'])
 WHERE permissions IS NOT NULL AND 'payments.create' = ANY(permissions) AND NOT 'orders.manage' = ANY(permissions);
UPDATE app_users SET permissions = array_cat(permissions, ARRAY['orders.delete'])
 WHERE permissions IS NOT NULL AND 'payments.void' = ANY(permissions) AND NOT 'orders.delete' = ANY(permissions);
UPDATE app_users SET permissions = array_cat(permissions, ARRAY['expenses.create', 'expenses.void', 'kassa.adjust', 'kassa.import'])
 WHERE permissions IS NOT NULL AND permissions && ARRAY['kassa.cash', 'kassa.card', 'balance.view'] AND NOT 'expenses.create' = ANY(permissions);
UPDATE app_users SET permissions = array_cat(permissions, ARRAY['clients.view'])
 WHERE permissions IS NOT NULL AND NOT 'clients.view' = ANY(permissions);
`;

// Each person's own Telegram chat with the kassa bot; which messages reach them is up to the owner.
const SCHEMA_V15_SQL = `
CREATE TABLE IF NOT EXISTS telegram_people (
  user_id UUID PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  chat_id BIGINT NOT NULL,
  chat_name TEXT,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE telegram_people ENABLE ROW LEVEL SECURITY;
`;

// Ommaviy xabarlar: one text (with link buttons) to every staff member who linked their Telegram, or to a few.
const SCHEMA_V16_SQL = `
CREATE TABLE IF NOT EXISTS broadcasts (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  buttons JSONB NOT NULL DEFAULT '[]'::jsonb,
  audience JSONB NOT NULL DEFAULT '{"all": true}'::jsonb,
  silent BOOLEAN NOT NULL DEFAULT FALSE,
  send_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'failed')),
  delivered INT NOT NULL DEFAULT 0,
  failed INT NOT NULL DEFAULT 0,
  created_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
  created_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS broadcasts_due ON broadcasts (send_at) WHERE status = 'scheduled';
ALTER TABLE broadcasts ENABLE ROW LEVEL SECURITY;
`;

// Filiallar: each branch keeps its own money (payments, expenses, corrections, orders, receipts); clients
// stay shared. Everything there is now belongs to branch 1. A person's branches: NULL = all of them.
const SCHEMA_V17_SQL = `
CREATE TABLE IF NOT EXISTS branches (
  id SMALLINT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE branches ENABLE ROW LEVEL SECURITY;
INSERT INTO branches (id, name) VALUES (1, 'Asosiy filial') ON CONFLICT (id) DO NOTHING;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS branch_id SMALLINT NOT NULL DEFAULT 1 REFERENCES branches(id);
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS branch_id SMALLINT NOT NULL DEFAULT 1 REFERENCES branches(id);
ALTER TABLE balance_adjustments ADD COLUMN IF NOT EXISTS branch_id SMALLINT NOT NULL DEFAULT 1 REFERENCES branches(id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS branch_id SMALLINT NOT NULL DEFAULT 1 REFERENCES branches(id);
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS branch_id SMALLINT NOT NULL DEFAULT 1 REFERENCES branches(id);
CREATE INDEX IF NOT EXISTS payments_branch ON payments (branch_id, paid_at);
CREATE INDEX IF NOT EXISTS expenses_branch ON expenses (branch_id, spent_at);
ALTER TABLE app_users ADD COLUMN IF NOT EXISTS branches SMALLINT[];
`;

// Yetkazish: evening delivery runs (reys) inside the city, each an ordered list of stops with the fee taken
// there. Kept apart from the kassa: none of it is a payment or reaches 1-kassa / 2-kassa.
// telegram_inbox: what the bot was sent while Telegram delivers to our webhook (getUpdates stops working then).
const SCHEMA_V18_SQL = `
CREATE TABLE IF NOT EXISTS deliveries (
  id BIGSERIAL PRIMARY KEY,
  day DATE NOT NULL,
  start_lat DOUBLE PRECISION,
  start_lng DOUBLE PRECISION,
  km NUMERIC(8, 2) NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'site' CHECK (source IN ('site', 'bot')),
  created_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS deliveries_day ON deliveries (day);
ALTER TABLE deliveries ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS delivery_stops (
  id BIGSERIAL PRIMARY KEY,
  delivery_id BIGINT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  position SMALLINT NOT NULL,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  fee BIGINT NOT NULL DEFAULT 0 CHECK (fee >= 0),
  done BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS delivery_stops_trip ON delivery_stops (delivery_id, position);
ALTER TABLE delivery_stops ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS telegram_inbox (
  id BIGSERIAL PRIMARY KEY,
  update JSONB NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE telegram_inbox ENABLE ROW LEVEL SECURITY;
`;

// v19: the fee of a stop is what is to be taken there; it counts only once the owner presses "Oldim".
// arrived_at: when the bot told the owner (from his live location) that he reached the stop.
const SCHEMA_V19_SQL = `
ALTER TABLE delivery_stops ADD COLUMN IF NOT EXISTS collected BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_stops ADD COLUMN IF NOT EXISTS arrived_at TIMESTAMPTZ;
UPDATE delivery_stops SET collected = TRUE WHERE fee > 0 AND done;
`;

// v20: web push: each device (phone or computer) that allowed notifications from the site.
const SCHEMA_V20_SQL = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  keys JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;
`;

// v21: a payment can be edited (wrong type, sum or note) instead of cancelled and entered again.
const SCHEMA_V21_SQL = `
ALTER TABLE payments ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS edited_by_name TEXT;
-- Sum and type may now change, but only through an edit that stamps edited_at (and is written to the audit log
-- with the old and new values), and never on a cancelled payment. Who entered it and when stay fixed.
CREATE OR REPLACE FUNCTION payments_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.paid_at <> OLD.paid_at OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'payments are append-only; void instead of editing';
  END IF;
  IF (NEW.amount <> OLD.amount OR NEW.method <> OLD.method)
     AND (OLD.voided_at IS NOT NULL OR NEW.edited_at IS NULL OR NEW.edited_at IS NOT DISTINCT FROM OLD.edited_at) THEN
    RAISE EXCEPTION 'payment sum and type change only through an edit';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;

// v22: an expense (rasxod) can be edited too: sum, kassa, category, note.
const SCHEMA_V22_SQL = `
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS edited_by_name TEXT;
CREATE OR REPLACE FUNCTION expenses_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.spent_at <> OLD.spent_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'expenses are append-only; void instead of editing';
  END IF;
  IF (NEW.amount <> OLD.amount OR NEW.source <> OLD.source)
     AND (OLD.voided_at IS NOT NULL OR NEW.edited_at IS NULL OR NEW.edited_at IS NOT DISTINCT FROM OLD.edited_at) THEN
    RAISE EXCEPTION 'expense sum and kassa change only through an edit';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;

// v23: the order numbers (Buyurtma №) typed with a payment, one for each trip.
const SCHEMA_V23_SQL = `
ALTER TABLE payments ADD COLUMN IF NOT EXISTS order_nos TEXT[];
`;

// v24: laylak.top order numbers already handled (marked paid or added), so each is done once;
// and Buyurtmalar comes back from its pause (Jarvis asked for it on 2026-12-09).
const SCHEMA_V24_SQL = `
CREATE TABLE IF NOT EXISTS laylak_synced (
  order_no TEXT PRIMARY KEY,
  client_code TEXT,
  amount BIGINT,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS laylak_synced_created_idx ON laylak_synced(created_at DESC);
ALTER TABLE laylak_synced ENABLE ROW LEVEL SECURITY;
UPDATE app_meta SET value = jsonb_set(value, '{orders}', (value->'orders') - 'paused'), updated_at = NOW()
 WHERE key = 'pages' AND jsonb_typeof(value->'orders') = 'object';
`;

const SCHEMA_VERSION = 24;

export function ensureSchema(): Promise<void> {
  if (!globalForPool.__kassaSchema) {
    globalForPool.__kassaSchema = migrate().catch((error) => {
      globalForPool.__kassaSchema = undefined;
      throw error;
    });
  }
  return globalForPool.__kassaSchema;
}

async function migrate() {
  // Usually the schema is already current: one quick read instead of a locked transaction on every cold start.
  const known = await getPool().query(`SELECT value FROM app_meta WHERE key = 'schema_version'`).catch(() => null);
  if (Number(known?.rows[0]?.value) >= SCHEMA_VERSION) return;
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    // Serialize concurrent cold starts.
    await client.query('SELECT pg_advisory_xact_lock(424242)');
    const hasMeta = await client.query(`SELECT to_regclass('public.app_meta') AS t`);
    let current = 0;
    if (hasMeta.rows[0].t) {
      const row = await client.query(`SELECT value FROM app_meta WHERE key = 'schema_version'`);
      current = Number(row.rows[0]?.value) || 0;
    }
    if (current < SCHEMA_VERSION) {
      if (current < 1) await client.query(SCHEMA_SQL);
      if (current < 2) await client.query(SCHEMA_V2_SQL);
      if (current < 3) await client.query(SCHEMA_V3_SQL);
      if (current < 4) await client.query(SCHEMA_V4_SQL);
      if (current < 5) await client.query(SCHEMA_V5_SQL);
      if (current < 6) await client.query(SCHEMA_V6_SQL);
      if (current < 7) await client.query(SCHEMA_V7_SQL);
      if (current < 8) await client.query(SCHEMA_V8_SQL);
      if (current < 9) await client.query(SCHEMA_V9_SQL);
      if (current < 10) await client.query(SCHEMA_V10_SQL);
      if (current < 11) await client.query(SCHEMA_V11_SQL);
      if (current < 12) await client.query(SCHEMA_V12_SQL);
      if (current < 13) await client.query(SCHEMA_V13_SQL);
      if (current < 14) await client.query(SCHEMA_V14_SQL);
      if (current < 15) await client.query(SCHEMA_V15_SQL);
      if (current < 16) await client.query(SCHEMA_V16_SQL);
      if (current < 17) await client.query(SCHEMA_V17_SQL);
      if (current < 18) await client.query(SCHEMA_V18_SQL);
      if (current < 19) await client.query(SCHEMA_V19_SQL);
      if (current < 20) await client.query(SCHEMA_V20_SQL);
      if (current < 21) await client.query(SCHEMA_V21_SQL);
      if (current < 22) await client.query(SCHEMA_V22_SQL);
      if (current < 23) await client.query(SCHEMA_V23_SQL);
      if (current < 24) await client.query(SCHEMA_V24_SQL);
      await client.query(
        `INSERT INTO app_meta (key, value) VALUES ('schema_version', $1::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify(SCHEMA_VERSION)],
      );
    }
    await importLegacyData(client, 'legacy_import_v1', ['cash', 'card']);
    // Yandex and Pochta amounts became payment types in v2; v1 kept them only in the note.
    await importLegacyData(client, 'legacy_import_v2', ['yandex', 'pochta']);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// Old demo records that were seeded into every browser; never real money.
const LEGACY_SAMPLE_IDS = new Set([
  ...Array.from({ length: 8 }, (_, i) => `rep-${i + 1}`),
  ...Array.from({ length: 8 }, (_, i) => `kas-${i + 1}`),
  ...Array.from({ length: 8 }, (_, i) => `exp-kas-${i + 1}`),
  'log-init-1', 'log-init-2', 'log-init-3',
]);

/**
 * One-time copy of the old per-account JSON storage (kassa_app_data) into the shared tables.
 * The old table is only read, never modified or dropped.
 */
async function importLegacyData(client: pg.PoolClient, metaKey: string, methods: readonly string[]) {
  const done = await client.query(`SELECT 1 FROM app_meta WHERE key = $1`, [metaKey]);
  if (done.rowCount) return;
  const exists = await client.query(`SELECT to_regclass('public.kassa_app_data') AS t`);
  const summary = { owners: 0, records: 0, paymentsCreated: 0, skippedDeleted: 0, skippedSamples: 0 };

  if (exists.rows[0].t) {
    const rows = await client.query(`SELECT owner_id, payload FROM kassa_app_data`);
    for (const row of rows.rows) {
      summary.owners++;
      const payload = row.payload || {};
      const deleted = new Set<string>(Array.isArray(payload.deletedIds) ? payload.deletedIds : []);
      for (const type of ['reports', 'kassa', 'expenses', 'logs']) {
        for (const record of Array.isArray(payload[type]) ? payload[type] : []) {
          if (!record?.id) continue;
          summary.records++;
          await client.query(
            `INSERT INTO legacy_import (owner_id, record_type, record_id, payload) VALUES ($1, $2, $3, $4)
             ON CONFLICT DO NOTHING`,
            [row.owner_id, type, String(record.id), record],
          );
        }
      }
      for (const report of Array.isArray(payload.reports) ? payload.reports : []) {
        if (!report?.id) continue;
        if (LEGACY_SAMPLE_IDS.has(report.id)) { summary.skippedSamples++; continue; }
        if (deleted.has(report.id)) { summary.skippedDeleted++; continue; }
        const code = String(report.idNumber || '').trim().slice(0, 40) || 'NOMA’LUM';
        const date = /^\d{4}-\d{2}-\d{2}$/.test(report.date) ? report.date : null;
        if (!date) continue;
        const createdAt = Date.parse(report.createdAt || '');
        const extras: string[] = [];
        if (Number(report.tripsCount) > 0) extras.push(`Reyslar: ${Number(report.tripsCount)}`);
        if (report.note) extras.push(String(report.note));
        const note = `Eski tizimdan ko‘chirildi. ${extras.join('. ')}`.trim().slice(0, 500);
        await client.query(
          `INSERT INTO clients (code) VALUES ($1) ON CONFLICT (code) DO NOTHING`,
          [code],
        );
        for (const method of methods) {
          const amount = Math.round(Number(report[method]) || 0);
          if (amount <= 0) continue;
          const inserted = await client.query(
            `INSERT INTO payments (client_code, amount, method, note, paid_at, created_by_name, created_at, legacy_id)
             VALUES ($1, $2, $3, $4,
               CASE WHEN $5::timestamptz IS NOT NULL AND ($5::timestamptz AT TIME ZONE '${TZ}')::date = $6::date
                    THEN $5::timestamptz ELSE ($6::date + time '12:00') AT TIME ZONE '${TZ}' END,
               $7, COALESCE($5::timestamptz, NOW()), $8)
             ON CONFLICT (legacy_id) DO NOTHING`,
            [code, amount, method, note, Number.isFinite(createdAt) ? new Date(createdAt).toISOString() : null, date,
              String(report.createdByName || 'Eski tizim').slice(0, 80), `${report.id}:${method}`],
          );
          summary.paymentsCreated += inserted.rowCount || 0;
        }
      }
    }
  }
  await client.query(
    `INSERT INTO app_meta (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING`,
    [metaKey, JSON.stringify({ ...summary, at: new Date().toISOString(), sourceTableFound: Boolean(exists.rows[0].t) })],
  );
}

import type pg from 'pg';
import { HttpError, query, transaction, TZ } from './db.js';
import {
  AuthUser,
  Role,
  SESSION_COOKIE,
  assertNotLocked,
  clearLoginFailures,
  clearedCookie,
  createSession,
  destroySession,
  getSessionUser,
  hashToken,
  hashPassword,
  normalizeUsername,
  readCookie,
  recordLoginFailure,
  sessionCookie,
  validatePassword,
  verifyPassword,
  forgetSessions,
} from './auth.js';
import { PERMISSIONS, WORKER_DEFAULT, isPerm, kassaSources, permsOf, upgrade, type Perm } from './perms.js';
import { ChatMoved, recentUpdates, keepUpdate, getTelegram, logSend, getTelegramErrors, messageText, notify, pushTemplate, saveTemplate, getTemplateSettings, setTelegramError, photoFromDataUrl, reportPhotos, reportText, saveTelegram, sendDocument, sendMessage, sendReport, tg } from './telegram.js';
import { clientCodeOf, receiptKey } from './receipts.js';
import { COLUMNS as BROADCAST_COLUMNS, claim as claimBroadcast, deliver as deliverBroadcast, deliverDue, parseBroadcast, recipients as broadcastRecipients, sendOne as sendBroadcastTo } from './broadcast.js';
import { background } from './background.js';
import { dropSubscription, pushTo, saveSubscription, vapid } from './push.js';
import { checkArrival, clearDraft, createTrip, getDeliverySettings, getDraft, handleBotButton, handleBotMessage, handleLiveLocation, loadTrips, readPlace, saveDeliverySettings, setBotHook, startPoint, tripMessage } from './delivery.js';
import { MAX_FEE, MAX_LABEL, MAX_STOPS } from '../src/lib/delivery.js';
import { gzipSync } from 'node:zlib';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { EXPENSE_LABELS } from '../src/lib/excelSheets.js';
import { MAX_TEMPLATE_LENGTH, OWNER_ONLY_TEMPLATES, STAFF_TEMPLATES, TEMPLATE_BY_KEY, renderTemplate, sampleValues, type TemplateChats, type TemplateKey } from '../src/lib/tgTemplates.js';
import { DEFAULT_REPORT_TIME, REPORT_TIME, REPORT_TIME_MAX, REPORT_TIME_MIN } from '../src/lib/reportTime.js';
import { DEFAULT_PAGE_SETTINGS, cleanPageSettings } from '../src/lib/pageConfig.js';
import { cleanBrand } from '../src/lib/brandConfig.js';
import { cleanMethods, type ExtraMethod } from '../src/lib/methodsConfig.js';
import { MAX_ORDER_NOS, ORDER_NO_RE, checkOrderNos, cleanEntry } from '../src/lib/entryConfig.js';
import { kassaXlsx, otchyotXlsx } from '../src/lib/kassaBooks.js';
import type { BalanceMonth, Payment } from '../src/lib/types.js';
import { orderKey } from '../src/lib/orderImport.js';
import { fetchSiteOrders, paidOrdersIn, siteConfigured, type PaidOrder } from './laylak.js';

export interface ApiRequest {
  method: string;
  path: string; // without the /api prefix, e.g. "/payments"
  query: Record<string, string | undefined>;
  body: any;
  headers: Record<string, string | undefined>;
}

export interface ApiResponse {
  status: number;
  body: unknown;
  cookies?: string[];
}

interface Ctx extends ApiRequest {
  params: Record<string, string>;
  token?: string;
  secure: boolean;
  user: AuthUser | null;
  /** The branches this request reads: the one picked at the top of the page, or all the person may see. */
  view: number[];
  /** The one branch a new record goes to; asks to pick one when the person sees several and picked "all". */
  branch: () => number;
}

type Handler = (ctx: Ctx) => Promise<ApiResponse | unknown>;
type Access = 'public' | 'user' | 'owner' | 'admin' | 'kassa' | Perm;

const routes: Array<{ method: string; pattern: RegExp; keys: string[]; access: Access; handler: Handler }> = [];

function route(method: string, path: string, access: Access, handler: Handler) {
  const keys: string[] = [];
  const pattern = new RegExp(
    '^' + path.replace(/:(\w+)/g, (_, key) => { keys.push(key); return '([^/]+)'; }) + '/?$',
  );
  routes.push({ method, pattern, keys, access, handler });
}

export async function handleApi(req: ApiRequest): Promise<ApiResponse> {
  try {
    const match = routes
      .map((r) => ({ r, m: r.method === req.method ? req.path.match(r.pattern) : null }))
      .find((x) => x.m);
    if (!match) {
      const pathExists = routes.some((r) => r.pattern.test(req.path));
      return { status: pathExists ? 405 : 404, body: { error: pathExists ? 'Ruxsat etilmagan so‘rov turi' : 'Topilmadi' } };
    }
    if (req.method !== 'GET' && !sameOrigin(req.headers)) {
      return { status: 403, body: { error: 'So‘rov manbasi tasdiqlanmadi' } };
    }
    const { r, m } = match;
    const params: Record<string, string> = {};
    r.keys.forEach((key, i) => { params[key] = decodeURIComponent(m![i + 1]); });
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    const secure = (req.headers['x-forwarded-proto'] || '').includes('https');
    const user = r.access === 'public' && !token ? null : await getSessionUser(token);
    if (r.access !== 'public' && !user) return { status: 401, body: { error: 'Tizimga qayta kiring' } };
    if (r.access === 'owner' && user?.role !== 'owner') return { status: 403, body: { error: 'Bu amal faqat Ega uchun' } };
    if (r.access === 'admin' && user?.role !== 'owner' && user?.role !== 'admin') return { status: 403, body: { error: 'Bu amal faqat admin uchun' } };
    if (isPerm(r.access) && !user?.permissions.includes(r.access)) return { status: 403, body: { error: 'Sizda bu amal uchun ruxsat yoʻq' } };
    if (r.access === 'kassa' && !kassaSources(user!.permissions).length) return { status: 403, body: { error: 'Sizga kassa ochilmagan' } };
    // Scheduled broadcasts go out on the next request after their time (checked at most once a minute).
    if (user) background(deliverDue());
    // The evening report goes out on the first request after its time, so it comes on the minute while the site is open.
    if (user) background(dailyReportDue());
    // laylak.top's paid orders are looked at every 10 minutes while the site is in use.
    if (user) background(laylakOnRequest());
    // A change may touch someone's role, rights or sessions: look sessions up afresh after it.
    if (req.method !== 'GET') forgetSessions();
    const allowed = user ? await branchesFor(user) : [];
    const picked = Number(req.headers['x-branch']);
    const view = allowed.includes(picked) ? [picked] : allowed;
    const branch = () => {
      if (view.length === 1) return view[0];
      throw new HttpError(400, 'Yozish uchun tepada filialni tanlang');
    };
    const result = await r.handler({ ...req, params, token, secure, user, view, branch });
    if (req.method !== 'GET') forgetSessions();
    if (result && typeof result === 'object' && 'status' in result && 'body' in result) return result as ApiResponse;
    return { status: 200, body: result };
  } catch (error: any) {
    if (error instanceof HttpError) return { status: error.status, body: { error: error.message } };
    console.error('API error', error);
    return { status: 500, body: { error: 'Serverda kutilmagan xatolik. Qayta urinib ko‘ring' } };
  }
}

// Cookie-authenticated mutations must come from our own origin (CSRF protection).
function sameOrigin(headers: Record<string, string | undefined>): boolean {
  const origin = headers.origin;
  if (!origin) return true; // same-origin fetches from older browsers / server-side tools
  const host = headers['x-forwarded-host'] || headers.host;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

// ---------- helpers ----------

const METHODS = ['cash', 'card', 'yandex', 'pochta'];

/** Yandex / Pochta switches from Sozlamalar; read fresh on each payment (one tiny row). */
async function methodSettings() {
  const rows = await query(`SELECT value FROM app_meta WHERE key = 'methods'`);
  return cleanMethods(rows[0]?.value);
}
/** A new payment may not use a method the owner switched off. Imports of old books still may. */
async function methodAllowed(method: string) {
  if (method !== 'yandex' && method !== 'pochta') return true;
  return (await methodSettings())[method as ExtraMethod].active;
}
const METHOD_OFF = 'Bu toʻlov usuli hozir oʻchirilgan. Sozlamalarda yoqish mumkin';

/** Payment-entry settings from Sozlamalar (for now: is the orders picture required). */
async function entrySettings() {
  const rows = await query(`SELECT value FROM app_meta WHERE key = 'entry'`);
  return cleanEntry(rows[0]?.value);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function todayTashkent(): string {
  return new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400_000);
}

function parseRange(q: Record<string, string | undefined>, defaultDays = 0): { from: string; to: string } {
  const today = todayTashkent();
  const to = q.to && DATE_RE.test(q.to) ? q.to : today;
  const from = q.from && DATE_RE.test(q.from) ? q.from : addDays(to, -defaultDays);
  if (from > to) throw new HttpError(400, 'Boshlanish sanasi tugash sanasidan keyin bo‘lmasin');
  if (daysBetween(from, to) > 3700) throw new HttpError(400, 'Davr juda katta');
  return { from, to };
}

const RANGE_SQL = (fromIdx: number, toIdx: number) =>
  `p.paid_at >= ($${fromIdx}::date)::timestamp AT TIME ZONE '${TZ}'
   AND p.paid_at < ($${toIdx}::date + 1)::timestamp AT TIME ZONE '${TZ}'`;

// ---------- filiallar (branches) ----------

let branchCache: { value: Array<{ id: number; name: string }>; until: number } | null = null;
async function allBranches() {
  if (branchCache && branchCache.until > Date.now()) return branchCache.value;
  const rows = await query<{ id: number; name: string }>(`SELECT id::int, name FROM branches ORDER BY id`).catch(() => [{ id: 1, name: 'Asosiy filial' }]);
  branchCache = { value: rows.length ? rows : [{ id: 1, name: 'Asosiy filial' }], until: Date.now() + 30_000 };
  return branchCache.value;
}
/** The branches a person may see: every one for the owner and for anyone not limited to some. */
async function branchesFor(user: AuthUser) {
  const all = (await allBranches()).map((b) => b.id);
  if (user.role === 'owner' || !user.branches?.length) return all;
  const mine = all.filter((id) => user.branches!.includes(id));
  return mine.length ? mine : all.slice(0, 1);
}
/** `col = ANY($n)`: rows of the branches being looked at. */
const inBranch = (col: string, idx: number) => `${col} = ANY($${idx}::smallint[])`;

function str(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

async function audit(db: { query: pg.PoolClient['query'] } | null, user: AuthUser | null, action: string,
  entity: string, entityId: string | null, details: unknown = null) {
  const sql = `INSERT INTO audit_log (user_id, user_name, action, entity, entity_id, details) VALUES ($1, $2, $3, $4, $5, $6)`;
  const params = [user?.id || null, user?.full_name || null, action, entity, entityId, details ? JSON.stringify(details) : null];
  if (db) await db.query(sql, params);
  else await query(sql, params);
}

const PAYMENT_COLUMNS = `p.id, p.client_code, COALESCE(p.client_name, c.full_name) AS client_name, p.amount, p.method, p.note,
  p.paid_at, p.created_by, p.created_by_name, p.created_at, p.voided_at, p.voided_by_name, p.void_reason,
  (p.legacy_id IS NOT NULL) AS is_legacy, c.phone AS client_phone, p.trips, p.branch_id::int AS branch_id,
  p.edited_at, p.edited_by_name, p.order_nos`;

async function totalsFor(from: string, to: string, view: number[]) {
  const rows = await query(
    `SELECT COALESCE(SUM(p.amount), 0)::bigint AS total,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'cash'), 0)::bigint AS cash,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'card'), 0)::bigint AS card,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'yandex'), 0)::bigint AS yandex,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'pochta'), 0)::bigint AS pochta,
            COUNT(*)::bigint AS count,
            COUNT(DISTINCT p.client_code)::bigint AS clients
       FROM payments p
      WHERE p.voided_at IS NULL AND ${RANGE_SQL(1, 2)} AND ${inBranch('p.branch_id', 3)}`,
    [from, to, view],
  );
  return rows[0];
}

// ---------- setup & auth ----------

route('GET', '/health', 'public', async () => {
  await query('SELECT 1');
  return { ok: true, time: new Date().toISOString() };
});

route('GET', '/setup/status', 'public', async () => {
  const rows = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM app_users`);
  return { needsSetup: rows[0].n === 0, setupKeyConfigured: Boolean(process.env.ADMIN_SETUP_KEY) };
});

route('POST', '/setup', 'public', async (ctx) => {
  const expected = process.env.ADMIN_SETUP_KEY;
  if (!expected) throw new HttpError(503, 'Serverda ADMIN_SETUP_KEY sozlanmagan');
  const existing = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM app_users`);
  if (existing[0].n > 0) throw new HttpError(409, 'Tizim allaqachon sozlangan');
  if (str(ctx.body?.setupKey, 200) !== expected) throw new HttpError(403, 'Sozlash kaliti noto‘g‘ri');
  const username = normalizeUsername(ctx.body?.username);
  const fullName = str(ctx.body?.fullName, 80);
  if (fullName.length < 2) throw new HttpError(400, 'Ism kiritilmadi');
  const passwordHash = await hashPassword(validatePassword(ctx.body?.password));
  const user = await transaction(async (db) => {
    await db.query('LOCK TABLE app_users IN EXCLUSIVE MODE');
    const count = await db.query(`SELECT COUNT(*)::int AS n FROM app_users`);
    if (count.rows[0].n > 0) throw new HttpError(409, 'Tizim allaqachon sozlangan');
    const inserted = await db.query(
      `INSERT INTO app_users (username, full_name, role, password_hash) VALUES ($1, $2, 'owner', $3)
       RETURNING id, username, full_name, role`,
      [username, fullName, passwordHash],
    );
    await audit(db, inserted.rows[0], 'setup', 'user', inserted.rows[0].id);
    return { ...inserted.rows[0], permissions: permsOf('owner', null), branches: null } as AuthUser;
  });
  const session = await createSession(user.id, ctx.headers['user-agent']);
  return { status: 200, body: { user }, cookies: [sessionCookie(session.token, session.maxAge, ctx.secure)] };
});

route('POST', '/auth/login', 'public', async (ctx) => {
  const username = str(ctx.body?.username, 40).toLowerCase();
  const password = typeof ctx.body?.password === 'string' ? ctx.body.password : '';
  if (!username || !password) throw new HttpError(400, 'Login va parolni kiriting');
  const lockKey = `user:${username}`;
  await assertNotLocked(lockKey);
  const rows = await query(
    `SELECT id, username, full_name, role, permissions, branches, password_hash, is_active FROM app_users WHERE username = $1`,
    [username],
  );
  const row = rows[0];
  const ok = row ? await verifyPassword(password, row.password_hash) : false;
  if (!row || !ok) {
    await recordLoginFailure(lockKey);
    throw new HttpError(401, 'Login yoki parol noto‘g‘ri');
  }
  if (!row.is_active) throw new HttpError(403, 'Akkaunt o‘chirilgan. Admin bilan bog‘laning');
  await clearLoginFailures(lockKey);
  await query(`UPDATE app_users SET last_login_at = NOW() WHERE id = $1`, [row.id]);
  const user: AuthUser = { id: row.id, username: row.username, full_name: row.full_name, role: row.role, permissions: permsOf(row.role, row.permissions), branches: row.role === 'owner' ? null : row.branches ?? null };
  await audit(null, user, 'login', 'user', user.id);
  const session = await createSession(user.id, ctx.headers['user-agent']);
  return { status: 200, body: { user }, cookies: [sessionCookie(session.token, session.maxAge, ctx.secure)] };
});

route('POST', '/auth/logout', 'public', async (ctx) => {
  await destroySession(ctx.token);
  return { status: 200, body: { ok: true }, cookies: [clearedCookie(ctx.secure)] };
});

route('GET', '/auth/me', 'user', async (ctx) => ({ user: ctx.user }));

route('PATCH', '/auth/profile', 'user', async (ctx) => {
  const fullName = str(ctx.body?.fullName, 80);
  if (fullName.length < 2) throw new HttpError(400, 'Ism kamida 2 harfdan iborat bo‘lsin');
  const rows = await query(
    `UPDATE app_users SET full_name = $2, updated_at = NOW() WHERE id = $1 RETURNING id, username, full_name, role`,
    [ctx.user!.id, fullName],
  );
  return { user: { ...rows[0], permissions: ctx.user!.permissions } };
});

route('POST', '/auth/password', 'user', async (ctx) => {
  const current = typeof ctx.body?.currentPassword === 'string' ? ctx.body.currentPassword : '';
  const next = validatePassword(ctx.body?.newPassword);
  const rows = await query(`SELECT password_hash FROM app_users WHERE id = $1`, [ctx.user!.id]);
  if (!rows[0] || !(await verifyPassword(current, rows[0].password_hash))) {
    throw new HttpError(400, 'Joriy parol noto‘g‘ri');
  }
  await query(`UPDATE app_users SET password_hash = $2, updated_at = NOW() WHERE id = $1`, [ctx.user!.id, await hashPassword(next)]);
  // Sign out every other device.
  await query(`DELETE FROM app_sessions WHERE user_id = $1 AND token_hash <> $2`, [ctx.user!.id, hashToken(ctx.token || '')]);
  await audit(null, ctx.user, 'password_change', 'user', ctx.user!.id);
  return { ok: true };
});

// ---------- live sync ----------

// Cheap fingerprint of the shared data; clients poll it and refetch only when it changes.
route('GET', '/version', 'user', async () => {
  const rows = await query(
    `SELECT (SELECT COUNT(*) FROM payments)::text || ':' ||
            COALESCE((SELECT EXTRACT(EPOCH FROM MAX(updated_at)) FROM payments), 0)::text || ':' ||
            COALESCE((SELECT EXTRACT(EPOCH FROM MAX(updated_at)) FROM clients), 0)::text || ':' ||
            COALESCE((SELECT EXTRACT(EPOCH FROM MAX(updated_at)) FROM app_users), 0)::text || ':' ||
            (SELECT COUNT(*) FROM expenses)::text || ':' ||
            COALESCE((SELECT EXTRACT(EPOCH FROM MAX(updated_at)) FROM expenses), 0)::text || ':' ||
            (SELECT COUNT(*) FROM balance_adjustments)::text || ':' ||
            (SELECT COUNT(*) FROM attendance)::text || ':' ||
            COALESCE((SELECT EXTRACT(EPOCH FROM MAX(GREATEST(check_in_at, check_out_at, edited_at))) FROM attendance), 0)::text || ':' ||
            COALESCE((SELECT EXTRACT(EPOCH FROM MAX(updated_at)) FROM orders), 0)::text AS version`,
  );
  return { version: rows[0].version, today: todayTashkent() };
});

// ---------- payments ----------

route('POST', '/payments', 'payments.create', async (ctx) => {
  const b = ctx.body || {};
  const clientCode = str(b.clientCode, 40).toUpperCase();
  const clientName = str(b.clientName, 80);
  const note = str(b.note, 500);
  const amount = Number(b.amount);
  const method = b.method;
  const errors: Record<string, string> = {};
  const trips = b.trips === undefined || b.trips === null || b.trips === '' ? null : Number(b.trips);
  if (trips !== null && (!Number.isInteger(trips) || trips < 0 || trips > 1000)) errors.trips = 'Reyslar soni notoʻgʻri';
  if (!clientCode) errors.clientCode = 'Mijoz ID raqamini kiriting';
  else if (!/^[A-Z0-9-]{1,40}$/.test(clientCode)) errors.clientCode = 'ID faqat harf, raqam va "-" dan iborat bo‘lsin';
  if (!Number.isInteger(amount) || amount <= 0) errors.amount = 'Summa musbat butun son bo‘lishi kerak';
  else if (amount > 10_000_000_000) errors.amount = 'Summa juda katta';
  if (!METHODS.includes(method)) errors.method = 'To‘lov turini tanlang';
  else if (!(await methodAllowed(method))) errors.method = METHOD_OFF;
  // Aralash: part of the sum paid in cash, the rest by card. It is saved as two payments (naqd and karta),
  // so both kassas and every report count each part where it belongs.
  const cashPart = b.cashPart === undefined || b.cashPart === null || b.cashPart === '' ? null : Number(b.cashPart);
  if (cashPart !== null) {
    if (method === 'cash') errors.method = 'Aralash toʻlovda karta qismini tanlang';
    else if (!Number.isInteger(cashPart) || cashPart <= 0 || !(cashPart < amount)) errors.cashPart = 'Naqd qismi umumiy summadan kichik boʻlsin';
  }
  // A picture of the client's orders goes to the admin on Telegram. The owner decides in Sozlamalar
  // whether it is required; without one the message goes as plain text.
  const entry = await entrySettings();
  const photos = (Array.isArray(b.photos) ? b.photos : []).slice(0, 4).map(photoFromDataUrl);
  if (!photos.length) { if (entry.photoRequired) errors.photos = 'Buyurtmalar rasmini yuklang'; }
  else if (photos.some((p: Buffer | null) => !p)) errors.photos = 'Rasm ochilmadi yoki juda katta. Boshqa rasm tanlang';
  // One six-digit order number (Buyurtma №) for each trip. Whether they are required is a switch in Sozlamalar.
  // Ticked in "Toʻlov kiritish" from the client's trips in the warehouse: orderIds are paid by this payment
  // (also those without a six-digit number); handOver are marked handed over with it, the money coming in
  // the day the client takes them (a laylak.top-paid one gets its card payment now, see paySiteOrdersOnIssue).
  const uuids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)))] : []).slice(0, 200);
  const orderIds = uuids(b.orderIds);
  const handOver = ctx.user!.permissions.includes('orders.manage') ? uuids(b.handOver) : [];
  // Trips ticked from the warehouse list are tied by the orders themselves, so their numbers are not required.
  const orders = checkOrderNos(b.orderNos, trips, entry.orderNosRequired && !orderIds.length);
  if (orders.error && !errors.trips) errors.orderNos = orders.error;
  const orderNos = orders.orderNos;

  let paidAt: string | null = null;
  if (b.paidAt) {
    if (!ctx.user!.permissions.includes('payments.backdate')) errors.paidAt = 'Sanani o‘zgartirishga ruxsatingiz yo‘q';
    const t = Date.parse(b.paidAt);
    if (!Number.isFinite(t)) errors.paidAt = 'Sana noto‘g‘ri';
    else if (t > Date.now() + 5 * 60_000) errors.paidAt = 'Kelajakdagi sana kiritib bo‘lmaydi';
    else paidAt = new Date(t).toISOString();
  }
  if (Object.keys(errors).length) {
    return { status: 400, body: { error: 'Ma’lumotlarni tekshiring', fields: errors } };
  }

  const branchId = ctx.branch();
  let sitePaid: Array<{ amount: number }> = [];
  let handedOver = 0;
  const payment = await transaction(async (db) => {
    await db.query(
      `INSERT INTO clients (code, full_name) VALUES ($1, NULLIF($2, ''))
       ON CONFLICT (code) DO UPDATE SET
         full_name = COALESCE(NULLIF(EXCLUDED.full_name, ''), clients.full_name),
         updated_at = CASE WHEN NULLIF(EXCLUDED.full_name, '') IS NOT NULL AND EXCLUDED.full_name IS DISTINCT FROM clients.full_name
                           THEN NOW() ELSE clients.updated_at END`,
      [clientCode, clientName],
    );
    // One row, or two for a mixed payment: the cash part (it carries the trips and order numbers) and the card part.
    const parts: Array<{ amount: number; method: string; trips: number | null; orderNos: string[] }> = cashPart === null
      ? [{ amount, method, trips, orderNos }]
      : [{ amount: cashPart, method: 'cash', trips, orderNos }, { amount: amount - cashPart, method, trips: trips === null ? null : 0, orderNos: [] }];
    const ids: string[] = [];
    for (const part of parts) {
      const inserted = await db.query(
        `INSERT INTO payments (client_code, client_name, amount, method, note, paid_at, created_by, created_by_name, trips, branch_id, order_nos)
         VALUES ($1, NULLIF($2, ''), $3, $4, NULLIF($5, ''), COALESCE($6::timestamptz, NOW()), $7, $8, $9, $10, $11::text[])
         RETURNING id`,
        [clientCode, clientName, part.amount, part.method, note, paidAt, ctx.user!.id, ctx.user!.full_name, part.trips, branchId, part.orderNos.length ? part.orderNos : null],
      );
      ids.push(inserted.rows[0].id);
      await audit(db, ctx.user, 'payment_create', 'payment', inserted.rows[0].id, { clientCode, amount: part.amount, method: part.method, ...(cashPart !== null && { mixed: amount }), ...(part.orderNos.length && { orderNos: part.orderNos }) });
      // The client's orders brought in by the admin panel bookmark are now paid by this payment.
      if (part.orderNos.length) {
        // The admin panel writes the client as "SSS-106457", the kassa as "106457": the digits must agree.
        const owed = (await db.query(
          `SELECT o.id, o.client_code FROM orders o
            WHERE o.deleted_at IS NULL AND ${ORDER_NO_SQL} = ANY($1::text[]) AND o.prepaid_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = o.payment_id AND p.voided_at IS NULL)
            FOR UPDATE OF o`, [part.orderNos],
        )).rows.filter((o: any) => clientCodeOf(o.client_code) === clientCodeOf(clientCode)).map((o: any) => o.id);
        if (owed.length) await db.query(`UPDATE orders SET payment_id = $1, updated_at = NOW() WHERE id = ANY($2::uuid[])`, [inserted.rows[0].id, owed]);
      }
    }
    if (orderIds.length) {
      const owed = (await db.query(
        `SELECT o.id, o.client_code FROM orders o
          WHERE o.id = ANY($1::uuid[]) AND o.deleted_at IS NULL AND o.prepaid_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = o.payment_id AND p.voided_at IS NULL)
          FOR UPDATE OF o`, [orderIds],
      )).rows.filter((o: any) => clientCodeOf(o.client_code) === clientCodeOf(clientCode)).map((o: any) => o.id);
      if (owed.length) await db.query(`UPDATE orders SET payment_id = $1, updated_at = NOW() WHERE id = ANY($2::uuid[])`, [ids[0], owed]);
    }
    if (handOver.length) {
      const rows = (await db.query(
        `UPDATE orders SET issued_at = COALESCE($4::timestamptz, NOW()), issued_by_name = $2, updated_at = NOW()
          WHERE id = ANY($1) AND deleted_at IS NULL AND issued_at IS NULL AND ${inBranch('branch_id', 3)} RETURNING id, scan_code, client_code`,
        [handOver, ctx.user!.full_name, ctx.view, paidAt],
      )).rows.filter((o: any) => clientCodeOf(o.client_code) === clientCodeOf(clientCode));
      for (const r of rows) await audit(db, ctx.user, 'order_issue', 'order', r.id, { scanCode: r.scan_code, payment: ids[0] });
      sitePaid = await paySiteOrdersOnIssue(db, ctx.user, rows.map((r: any) => r.id));
      handedOver = rows.length;
    }
    const full = await db.query(
      `SELECT ${PAYMENT_COLUMNS} FROM payments p LEFT JOIN clients c ON c.code = p.client_code WHERE p.id = ANY($1::uuid[]) ORDER BY p.method = 'cash' DESC`,
      [ids],
    );
    return full.rows;
  });
  const telegram = await reportLater(ctx.user, payment[0].id, async () => sendIfOn(await paymentCaption({
    method: cashPart === null ? method : `Naqd + ${METHOD_LABEL[method] || method}`, amount, by: ctx.user!.full_name, at: payment[0].paid_at, note, branch: payment[0].branch_id,
    lines: [`${clientCode}${clientName ? ` · ${clientName}` : ''}`],
    details: [
      ...(cashPart === null ? [] : [`Naqd: ${som(cashPart)}`, `${METHOD_LABEL[method] || method}: ${som(amount - cashPart)}`]),
      ...(orderNos.length ? [`📦 Buyurtma №: ${orderNos.join(', ')}`] : []),
    ],
  }), photos.length ? photos as Buffer[] : null, payment[0].id));
  return { status: 201, body: { payment: payment[0], payments: payment, telegram, handedOver,
    sitePaid: sitePaid.reduce((n, p) => n + p.amount, 0), sitePayments: sitePaid.length } };
});

/**
 * Sends a payment's Telegram message after the answer goes back, so saving never waits on Telegram.
 * 'off' at once when no bot is linked; a send that fails later is written to the audit log.
 */
async function reportLater(user: AuthUser | null, entityId: string | null, send: () => Promise<'sent' | 'off' | 'failed'>): Promise<'queued' | 'off'> {
  const config = await getTelegram();
  // Site notifications go out even when no bot is linked; send() then finds Telegram off.
  if (!config?.chatId) { background(send()); return 'off'; }
  background(send().then((result) => (result === 'failed' ? audit(null, user, 'telegram_failed', 'payment', entityId) : undefined)));
  return 'queued';
}

/** Telegram caption for a payment the kassa just saved: type and sum first, then who and what. */
/** Sends the payment message (with its pictures, if any) unless the owner switched it off. */
function sendIfOn(caption: string | null, photos: Buffer[] | null, paymentId?: string | null) {
  if (caption === null) return Promise.resolve('off' as const);
  // Tapping the notification opens this very payment.
  background(pushTemplate('payment', caption, paymentId ? `/#/operations?payment=${paymentId}` : undefined));
  return photos?.length ? reportPhotos(photos, caption) : reportText(caption);
}

/** 30.11.2026 16:39 in Tashkent time. */
function tashkentTime(at: string | Date) {
  const when = new Date(new Date(at).getTime() + 5 * 3600_000).toISOString();
  return `${when.slice(8, 10)}.${when.slice(5, 7)}.${when.slice(0, 4)} ${when.slice(11, 16)}`;
}

async function paymentCaption(p: { method: string; amount: number; by: string; at: string | Date; note?: string; lines: string[]; details?: string[]; head?: string; branch?: number }) {
  // With more than one branch the message says which one the money came to.
  const branches = await allBranches();
  const branch = branches.length > 1 ? branches.find((b) => b.id === p.branch)?.name : undefined;
  if (branch) p = { ...p, by: `${p.by} · ${branch}` };
  return messageText('payment', {
    belgi: p.method === 'cash' ? '💵' : '💳', turi: METHOD_LABEL[p.method] || p.method, summa: som(p.amount),
    sarlavha: p.head, mijoz: p.lines.join('\n'), tafsilot: (p.details || []).join('\n'), kim: p.by,
    vaqt: tashkentTime(p.at), izoh: p.note,
  });
}

// ---------- orders with a sticker: scan in the kassa, see what is owed, take the payment ----------

const ORDER_COLUMNS = `o.id, o.scan_code, o.public_token, o.client_code, COALESCE(o.client_name, c.full_name) AS client_name,
  COALESCE(o.phone, c.phone) AS phone, o.order_no, o.transport, o.places, o.weight::float8 AS weight, o.amount,
  to_char(o.received_at, 'YYYY-MM-DD') AS received_at, o.note, o.created_by_name, o.created_at, o.issued_at, o.issued_by_name,
  CASE WHEN p.voided_at IS NULL THEN p.id END AS payment_id,
  CASE WHEN p.voided_at IS NULL THEN p.method END AS paid_method,
  CASE WHEN p.voided_at IS NULL THEN p.paid_at END AS paid_at,
  CASE WHEN p.voided_at IS NULL THEN p.created_by_name END AS paid_by, o.prepaid_at, o.prepaid_by_name`;
const ORDER_FROM = `orders o LEFT JOIN clients c ON c.code = o.client_code LEFT JOIN payments p ON p.id = o.payment_id`;
// Still owed: no live payment, and not paid before it reached the kassa.
const UNPAID_SQL = `((p.id IS NULL OR p.voided_at IS NOT NULL) AND o.prepaid_at IS NULL)`;
// Same as orderKey(): the order number without case, spaces, "#" or "№"; NULL when there is none.
const ORDER_NO_SQL = `NULLIF(upper(regexp_replace(COALESCE(o.order_no, ''), '[\\s#№]', '', 'g')), '')`;
// The client as the kassa keeps it: "SSS-106457" and "106457" are the same client (see clientCodeOf).
const ORDER_KEY_SQL = `(regexp_replace(upper(o.client_code), '^[A-Z]{1,6}-?([0-9]{3,})$', '\\1') || '|' || ${ORDER_NO_SQL})`;
// "Turib qolgan": in the warehouse this many days or more (as on the admin panel), kept apart from the fresh ones.
const STALE_DAYS = 15;
// …or on the site's own "Turib qolgan" list, as last read (app_meta laylak_stale_nos), so both show the same orders.
const STALE_SQL = `(o.received_at <= (NOW() AT TIME ZONE 'Asia/Tashkent')::date - ${STALE_DAYS}
  OR COALESCE(${ORDER_NO_SQL} IN (SELECT jsonb_array_elements_text(m.value->'nos') FROM app_meta m WHERE m.key = 'laylak_stale_nos'), false))`;
// The printed code: "77" and eight digits, so it never looks like a client ID.
const SCAN_RE = /^77\d{8}$/;

route('GET', '/orders', 'orders.manage', async (ctx) => {
  const q = str(ctx.query.q, 60).toUpperCase();
  // "Yana koʻrsatish" asks for more, 200 at a time, up to 2000.
  const limit = Math.min(2000, Math.max(200, Math.floor(Number(ctx.query.limit) || 200)));
  const where = ['o.deleted_at IS NULL', inBranch('o.branch_id', 1)];
  const args: unknown[] = [ctx.view];
  if (q) {
    args.push(`%${q}%`);
    where.push(`(o.scan_code LIKE $2 OR upper(o.client_code) LIKE $2 OR upper(COALESCE(o.client_name, c.full_name, '')) LIKE $2 OR upper(COALESCE(o.order_no, '')) LIKE $2)`);
  }
  if (ctx.query.status === 'unpaid') where.push(UNPAID_SQL);
  if (ctx.query.status === 'paid') where.push(`NOT ${UNPAID_SQL}`);
  if (ctx.query.status === 'stock') where.push('o.issued_at IS NULL');
  if (ctx.query.status === 'issued') where.push('o.issued_at IS NOT NULL');
  // The two filters of the list, apart: where the parcel is, and whether it is paid.
  if (ctx.query.place === 'stock') where.push('o.issued_at IS NULL');
  if (ctx.query.place === 'issued') where.push('o.issued_at IS NOT NULL');
  if (ctx.query.pay === 'unpaid') where.push(UNPAID_SQL);
  if (ctx.query.pay === 'paid') where.push(`NOT ${UNPAID_SQL}`);
  // age=fresh: came in less than STALE_DAYS ago; age=stale: "Turib qolgan", the fewest days first.
  if (ctx.query.age === 'fresh') where.push(`NOT ${STALE_SQL}`);
  if (ctx.query.age === 'stale') where.push(STALE_SQL);
  const order = ctx.query.age === 'stale' ? 'o.received_at DESC, o.created_at DESC' : 'o.created_at DESC';
  const [items, count] = await Promise.all([
    query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${limit}`, args),
    query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(o.amount), 0)::bigint AS amount FROM ${ORDER_FROM} WHERE ${where.join(' AND ')}`, args),
  ]);
  return { items, total: count[0].n, totalAmount: count[0].amount };
});

// Counts only, for the dashboard's rotating cards: what is still in stock, what is unpaid, what came in today.
route('GET', '/orders/stats', 'orders.manage', async (ctx) => {
  const rows = await query(
    `SELECT COUNT(*) FILTER (WHERE o.issued_at IS NULL)::int AS stock,
            COUNT(*) FILTER (WHERE ${UNPAID_SQL})::int AS unpaid,
            COALESCE(SUM(o.amount) FILTER (WHERE ${UNPAID_SQL}), 0)::bigint AS unpaid_amount,
            COUNT(*) FILTER (WHERE o.received_at = $1::date)::int AS today,
            COUNT(*) FILTER (WHERE o.issued_at IS NULL AND NOT ${STALE_SQL} AND ${UNPAID_SQL})::int AS stock_unpaid,
            COALESCE(SUM(o.amount) FILTER (WHERE o.issued_at IS NULL AND NOT ${STALE_SQL} AND ${UNPAID_SQL}), 0)::bigint AS stock_unpaid_amount,
            COUNT(*) FILTER (WHERE o.issued_at IS NULL AND NOT ${STALE_SQL} AND NOT ${UNPAID_SQL})::int AS stock_paid,
            COALESCE(SUM(o.amount) FILTER (WHERE o.issued_at IS NULL AND NOT ${STALE_SQL} AND NOT ${UNPAID_SQL}), 0)::bigint AS stock_paid_amount,
            COUNT(*) FILTER (WHERE o.issued_at IS NULL AND ${STALE_SQL})::int AS stale,
            COALESCE(SUM(o.amount) FILTER (WHERE o.issued_at IS NULL AND ${STALE_SQL}), 0)::bigint AS stale_amount,
            COUNT(*) FILTER (WHERE o.issued_at IS NULL AND ${STALE_SQL} AND NOT ${UNPAID_SQL})::int AS stale_paid,
            COUNT(*) FILTER (WHERE o.issued_at IS NULL AND (p.id IS NULL OR p.voided_at IS NOT NULL) AND o.prepaid_at IS NOT NULL AND o.prepaid_by_name = $3)::int AS site_paid,
            COALESCE(SUM(o.amount) FILTER (WHERE o.issued_at IS NULL AND (p.id IS NULL OR p.voided_at IS NOT NULL) AND o.prepaid_at IS NOT NULL AND o.prepaid_by_name = $3), 0)::bigint AS site_paid_amount
       FROM ${ORDER_FROM} WHERE o.deleted_at IS NULL AND ${inBranch('o.branch_id', 2)}`,
    [todayTashkent(), ctx.view, LAYLAK_NAME],
  );
  const r = rows[0];
  // Each list of Buyurtmalar: in the warehouse and owed, in the warehouse and paid (laylak.top among them).
  return {
    stock: r.stock, unpaid: r.unpaid, unpaidAmount: Number(r.unpaid_amount), today: r.today,
    stockUnpaid: r.stock_unpaid, stockUnpaidAmount: Number(r.stock_unpaid_amount),
    stockPaid: r.stock_paid, stockPaidAmount: Number(r.stock_paid_amount),
    sitePaid: r.site_paid, sitePaidAmount: Number(r.site_paid_amount),
    stale: r.stale, staleAmount: Number(r.stale_amount), stalePaid: r.stale_paid, staleDays: STALE_DAYS,
  };
});

// "Mijozga berish": one client's orders still in the warehouse, owed and paid, to hand over together.
// "SSS-106457", "106457" and "sss 106457" are one client, as in the kassa (clientCodeOf). An order whose
// number is written on a live kassa payment counts as paid even when the payment is not linked to it.
// Also for whoever takes payments: "Toʻlov kiritish" shows the client's trips to tick.
route('GET', '/orders/client/:code', 'user', async (ctx) => {
  const perms = ctx.user!.permissions;
  if (!perms.includes('orders.manage') && !perms.includes('payments.create')) throw new HttpError(403, 'Sizda bu amal uchun ruxsat yoʻq');
  const code = clientCodeOf(ctx.params.code);
  if (!/\d{3,}/.test(code)) throw new HttpError(400, 'Mijoz ID raqamini kiriting');
  const items = await query<Record<string, any>>(
    `SELECT ${ORDER_COLUMNS}, np.paid_at AS noted_paid_at, np.created_by_name AS noted_paid_by
       FROM ${ORDER_FROM}
       LEFT JOIN LATERAL (
         SELECT p2.paid_at, p2.created_by_name FROM payments p2
          WHERE p2.voided_at IS NULL AND ${ORDER_NO_SQL} IS NOT NULL AND ${ORDER_NO_SQL} = ANY(p2.order_nos)
          ORDER BY p2.paid_at DESC LIMIT 1
       ) np ON ${UNPAID_SQL}
      WHERE o.deleted_at IS NULL AND o.issued_at IS NULL AND ${inBranch('o.branch_id', 2)}
        AND (upper(o.client_code) = $1 OR regexp_replace(upper(o.client_code), '^[A-Z]{1,6}[- ]?([0-9]{3,})$', '\\1') = $1)
      ORDER BY o.received_at ASC, o.created_at ASC LIMIT 300`,
    [code, ctx.view],
  );
  const client = (await query<{ code: string; full_name: string | null; phone: string | null }>(
    `SELECT code, full_name, phone FROM clients WHERE code = $1`, [code])).at(0) || null;
  // Orders already handed over lately, so the cashier sees what this client took before.
  const issued = await query<{ n: number; last: string | null }>(
    `SELECT COUNT(*)::int AS n, MAX(o.issued_at) AS last FROM orders o
      WHERE o.deleted_at IS NULL AND o.issued_at IS NOT NULL AND ${inBranch('o.branch_id', 2)}
        AND (upper(o.client_code) = $1 OR regexp_replace(upper(o.client_code), '^[A-Z]{1,6}[- ]?([0-9]{3,})$', '\\1') = $1)`,
    [code, ctx.view],
  );
  return { code, client, items, issued: issued[0] };
});

// The order numbers typed in "Toʻlov kiritish": what each order costs and whether it is still owed. Orders come
// from the admin panel bookmark; an order number is the admin panel's own, so it is looked up in every branch.
// A number already written on a live payment counts as paid even when that payment is not linked to the order.
route('GET', '/orders/lookup', 'payments.create', async (ctx) => {
  const nos = [...new Set(String(ctx.query.nos || '').split(',').map((n) => n.replace(/\D/g, '')).filter((n) => ORDER_NO_RE.test(n)))].slice(0, MAX_ORDER_NOS);
  if (!nos.length) return { items: [] };
  const [orders, paid] = await Promise.all([
    query<Record<string, any>>(
      `SELECT DISTINCT ON (${ORDER_NO_SQL}) ${ORDER_NO_SQL} AS no, o.client_code, COALESCE(o.client_name, c.full_name) AS client_name,
              o.amount, o.weight::float8 AS weight, o.places, o.transport, to_char(o.received_at, 'YYYY-MM-DD') AS received_at,
              CASE WHEN p.voided_at IS NULL THEN p.paid_at END AS paid_at, CASE WHEN p.voided_at IS NULL THEN p.created_by_name END AS paid_by,
              o.prepaid_at, o.prepaid_by_name
         FROM ${ORDER_FROM} WHERE o.deleted_at IS NULL AND ${ORDER_NO_SQL} = ANY($1::text[])
        ORDER BY ${ORDER_NO_SQL}, o.created_at DESC`, [nos],
    ),
    query<Record<string, any>>(
      `SELECT DISTINCT ON (n) n AS no, p.paid_at, p.created_by_name AS paid_by
         FROM payments p, unnest(p.order_nos) AS n
        WHERE p.voided_at IS NULL AND p.order_nos && $1::text[] AND n = ANY($1::text[])
        ORDER BY n, p.paid_at DESC`, [nos],
    ),
  ]);
  // A name the order lacks comes from the kassa's own client list, kept under the digits.
  const codes = [...new Set(orders.filter((o) => !o.client_name).map((o) => clientCodeOf(o.client_code)))];
  if (codes.length) {
    const names = new Map((await query<{ code: string; full_name: string }>(`SELECT code, full_name FROM clients WHERE code = ANY($1::text[]) AND full_name IS NOT NULL`, [codes]))
      .map((c) => [c.code, c.full_name]));
    for (const o of orders) o.client_name ||= names.get(clientCodeOf(o.client_code)) || null;
  }
  const byNo = new Map(orders.map((o) => [o.no, o]));
  const paidBy = new Map(paid.map((p) => [p.no, p]));
  return {
    items: nos.map((no) => {
      const o = byNo.get(no);
      const pay = paidBy.get(no);
      const order = o && {
        clientCode: clientCodeOf(o.client_code), code: o.client_code, clientName: o.client_name, amount: Number(o.amount), weight: o.weight, places: o.places,
        transport: o.transport, receivedAt: o.received_at,
      };
      if (o?.prepaid_at) return { no, order, status: 'prepaid', paidAt: o.prepaid_at, paidBy: o.prepaid_by_name };
      if (o?.paid_at || pay) return { no, order, status: 'paid', paidAt: o?.paid_at || pay!.paid_at, paidBy: o?.paid_by || pay!.paid_by };
      return { no, order, status: o ? 'unpaid' : 'missing' };
    }),
  };
});

type NewOrder = {
  clientCode: string; clientName: string; phone: string; orderNo: string; transport: string; note: string;
  places: number | null; weight: number | null; amount: number; receivedAt: string;
  prepaid?: boolean; // paid before it reached the kassa (import only)
};

/** Reads one order from the form or an import row; errors are keyed by field. */
function readOrder(b: any, defaultDate: string): { order: NewOrder; errors: Record<string, string> } {
  const o: NewOrder = {
    clientCode: str(b.clientCode, 40).toUpperCase().replace(/\s+/g, ''), clientName: str(b.clientName, 80), phone: str(b.phone, 30),
    orderNo: str(b.orderNo, 30), transport: str(b.transport, 20), note: str(b.note, 300),
    places: b.places === '' || b.places == null ? null : Number(b.places),
    weight: b.weight === '' || b.weight == null ? null : Number(String(b.weight).replace(',', '.')),
    amount: Number(b.amount), receivedAt: str(b.receivedAt, 10) || defaultDate,
  };
  const errors: Record<string, string> = {};
  if (!o.clientCode) errors.clientCode = 'Mijoz ID raqamini kiriting';
  else if (!/^[A-Z0-9-]{1,40}$/.test(o.clientCode)) errors.clientCode = 'ID faqat harf, raqam va "-" dan iborat bo‘lsin';
  if (!Number.isInteger(o.amount) || o.amount <= 0) errors.amount = 'Toʻlanadigan summani kiriting';
  else if (o.amount > 10_000_000_000) errors.amount = 'Summa juda katta';
  if (o.places !== null && (!Number.isInteger(o.places) || o.places < 1 || o.places > 1000)) errors.places = 'Joylar sonini tekshiring';
  if (o.weight !== null && (!Number.isFinite(o.weight) || o.weight <= 0 || o.weight > 100000)) errors.weight = 'Ogʻirlikni tekshiring';
  if (!DATE_RE.test(o.receivedAt) || o.receivedAt > todayTashkent()) errors.receivedAt = 'Qabul qilingan sanani tekshiring';
  return { order: o, errors };
}

async function insertOrder(db: pg.PoolClient, user: AuthUser, o: NewOrder, branchId: number) {
  // Fill in the client's name and phone only where the kassa does not know them yet.
  await db.query(
    `INSERT INTO clients (code, full_name, phone) VALUES ($1, NULLIF($2, ''), NULLIF($3, ''))
     ON CONFLICT (code) DO UPDATE SET full_name = COALESCE(clients.full_name, EXCLUDED.full_name), phone = COALESCE(clients.phone, EXCLUDED.phone)`,
    [o.clientCode, o.clientName, o.phone],
  );
  const inserted = await db.query(
    `INSERT INTO orders (scan_code, client_code, client_name, phone, order_no, transport, places, weight, amount, received_at, note, created_by, created_by_name, branch_id)
     VALUES ('77' || lpad(nextval('orders_scan_seq')::text, 8, '0'), $1, NULLIF($2, ''), NULLIF($3, ''), NULLIF($4, ''), NULLIF($5, ''), $6, $7, $8, $9, NULLIF($10, ''), $11, $12, $13)
     RETURNING id`,
    [o.clientCode, o.clientName, o.phone, o.orderNo, o.transport, o.places, o.weight, o.amount, o.receivedAt, o.note, user.id, user.full_name, branchId],
  );
  return inserted.rows[0].id as string;
}

/** Many orders in two statements (not two per order), so a long list loads without the kassa hanging. */
async function insertOrders(db: pg.PoolClient, user: AuthUser, list: NewOrder[], branchId: number): Promise<string[]> {
  if (!list.length) return [];
  // One row per client: like one-by-one inserts, the first name and phone given win, and known ones stay.
  const clients = new Map<string, { name: string; phone: string }>();
  for (const o of list) {
    const c = clients.get(o.clientCode) || { name: '', phone: '' };
    clients.set(o.clientCode, { name: c.name || o.clientName, phone: c.phone || o.phone });
  }
  await db.query(
    `INSERT INTO clients (code, full_name, phone)
     SELECT code, NULLIF(name, ''), NULLIF(phone, '') FROM unnest($1::text[], $2::text[], $3::text[]) AS t(code, name, phone)
     ON CONFLICT (code) DO UPDATE SET full_name = COALESCE(clients.full_name, EXCLUDED.full_name), phone = COALESCE(clients.phone, EXCLUDED.phone)`,
    [[...clients.keys()], [...clients.values()].map((c) => c.name), [...clients.values()].map((c) => c.phone)],
  );
  const col = <K extends keyof NewOrder>(k: K) => list.map((o) => o[k]);
  // Sticker numbers follow the list's order.
  const inserted = await db.query(
    `INSERT INTO orders (scan_code, client_code, client_name, phone, order_no, transport, places, weight, amount, received_at, note, created_by, created_by_name,
                         prepaid_at, prepaid_by_name, branch_id)
     SELECT '77' || lpad(nextval('orders_scan_seq')::text, 8, '0'), code, NULLIF(name, ''), NULLIF(phone, ''), NULLIF(no, ''), NULLIF(tr, ''),
            places, weight, amount, received, NULLIF(note, ''), $11, $12, CASE WHEN pre THEN NOW() END, CASE WHEN pre THEN $12 END, $14
       FROM (SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::numeric[], $8::bigint[], $9::date[], $10::text[], $13::boolean[])
               WITH ORDINALITY AS t(code, name, phone, no, tr, places, weight, amount, received, note, pre, i) ORDER BY i) AS rows
     RETURNING id`,
    [col('clientCode'), col('clientName'), col('phone'), col('orderNo'), col('transport'), col('places'), col('weight'), col('amount'),
      col('receivedAt'), col('note'), user.id, user.full_name, list.map((o) => Boolean(o.prepaid)), branchId],
  );
  return inserted.rows.map((r: any) => r.id as string);
}

route('POST', '/orders', 'orders.manage', async (ctx) => {
  const { order: o, errors } = readOrder(ctx.body || {}, todayTashkent());
  if (Object.keys(errors).length) return { status: 400, body: { error: 'Ma’lumotlarni tekshiring', fields: errors } };
  const branchId = ctx.branch();
  const order = await transaction(async (db) => {
    const key = orderKey(o.clientCode, o.orderNo);
    if (key) {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`order:${key}`]);
      const dup = (await db.query(`SELECT o.scan_code FROM orders o WHERE o.deleted_at IS NULL AND ${ORDER_KEY_SQL} = $1 LIMIT 1`, [key])).rows[0];
      if (dup) throw new HttpError(409, `Bu buyurtma kassada bor (stiker ${dup.scan_code})`);
    }
    const id = await insertOrder(db, ctx.user!, o, branchId);
    await audit(db, ctx.user, 'order_create', 'order', id, { clientCode: o.clientCode, amount: o.amount, orderNo: o.orderNo });
    return (await db.query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.id = $1`, [id])).rows[0];
  });
  return { status: 201, body: { order } };
});

// Correct an order: its details, and its sum while it is still owed. The client changes only while unpaid.
route('PATCH', '/orders/:id', 'orders.manage', async (ctx) => {
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Buyurtma topilmadi');
  const order = await transaction(async (db) => {
    const rows = (await db.query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.id = $1 AND o.deleted_at IS NULL AND ${inBranch('o.branch_id', 2)} FOR UPDATE OF o`, [ctx.params.id, ctx.view])).rows;
    const was = rows[0];
    if (!was) throw new HttpError(404, 'Buyurtma topilmadi');
    const { order: o, errors } = readOrder({ ...ctx.body, receivedAt: ctx.body?.receivedAt || was.received_at }, was.received_at);
    if (Object.keys(errors).length) throw new HttpError(400, Object.values(errors)[0]);
    if (was.payment_id && (o.amount !== Number(was.amount) || o.clientCode !== was.client_code)) {
      throw new HttpError(409, 'Kassada toʻlangan buyurtmaning summasi va mijozi oʻzgarmaydi. Avval toʻlovni bekor qiling');
    }
    const key = orderKey(o.clientCode, o.orderNo);
    if (key && key !== orderKey(was.client_code, was.order_no || '')) {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`order:${key}`]);
      const dup = (await db.query(`SELECT o.scan_code FROM orders o WHERE o.deleted_at IS NULL AND o.id <> $2 AND ${ORDER_KEY_SQL} = $1 LIMIT 1`, [key, was.id])).rows[0];
      if (dup) throw new HttpError(409, `Bu buyurtma kassada bor (stiker ${dup.scan_code})`);
    }
    if (o.clientCode !== was.client_code) {
      await db.query(`INSERT INTO clients (code, full_name, phone) VALUES ($1, NULLIF($2, ''), NULLIF($3, '')) ON CONFLICT (code) DO NOTHING`, [o.clientCode, o.clientName, o.phone]);
    }
    await db.query(
      `UPDATE orders SET client_code = $2, client_name = NULLIF($3, ''), phone = NULLIF($4, ''), order_no = NULLIF($5, ''), transport = NULLIF($6, ''),
              places = $7, weight = $8, amount = $9, received_at = $10, note = NULLIF($11, ''), updated_at = NOW() WHERE id = $1`,
      [was.id, o.clientCode, o.clientName, o.phone, o.orderNo, o.transport, o.places, o.weight, o.amount, o.receivedAt, o.note],
    );
    await audit(db, ctx.user, 'order_edit', 'order', was.id, {
      scanCode: was.scan_code, from: { clientCode: was.client_code, amount: Number(was.amount), orderNo: was.order_no }, to: { clientCode: o.clientCode, amount: o.amount, orderNo: o.orderNo },
    });
    return (await db.query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.id = $1`, [was.id])).rows[0];
  });
  return { order };
});

// A whole list at once (copied from the admin panel or Excel). An order already in the kassa
// (same client and order number) is skipped, so the same list can be loaded twice safely.
route('POST', '/orders/import', 'orders.manage', async (ctx) => {
  const b = ctx.body || {};
  const list = Array.isArray(b.rows) ? b.rows : [];
  if (!list.length) throw new HttpError(400, 'Roʻyxat boʻsh');
  if (list.length > 1000) throw new HttpError(400, 'Bir martada 1000 tadan koʻp buyurtma yuklab boʻlmaydi');
  const date = str(b.receivedAt, 10) || todayTashkent();
  const parsed = list.map((r: any, i: number) => {
    // A list from the admin panel says "SSS-106457"; the kassa keeps that client as "106457".
    const code = String(r?.clientCode ?? '').toUpperCase().replace(/\s+/g, '');
    // A row from the admin panel carries its own day ("3 kun" there = received 3 days ago).
    const own = typeof r?.receivedAt === 'string' && DATE_RE.test(r.receivedAt) ? r.receivedAt : '';
    const read = readOrder({ ...r, clientCode: /^[A-Z]{1,6}-?\d{3,}$/.test(code) ? clientCodeOf(code) : code, receivedAt: own || date }, date);
    return { row: i + 1, ...read, order: { ...read.order, prepaid: r?.paid === true }, dated: Boolean(own) };
  });
  // Taken by the bookmark from the admin panel: its paid tabs are paid on the site (money comes at hand-over),
  // its "Toʻlov kutilmoqda" tab is not paid, so a laylak.top mark on those orders is taken off.
  const site = b.site === true;
  const sitePaidTab = site && b.tab === 'paid';
  const siteUnpaidTab = site && b.tab === 'unpaid';
  const markName = site ? LAYLAK_NAME : ctx.user!.full_name;
  // Marking orders paid without money coming in is an admin's call, like cancelling a payment.
  if ((sitePaidTab || parsed.some((p: any) => p.order.prepaid)) && !ctx.user!.permissions.includes('payments.void')) {
    throw new HttpError(403, 'Buyurtmani “toʻlangan” deb belgilashga ruxsatingiz yoʻq');
  }
  const invalid = parsed.filter((p: any) => Object.keys(p.errors).length)
    .map((p: any) => ({ row: p.row, code: p.order.clientCode, error: Object.values(p.errors)[0] as string }));
  const good: NewOrder[] = parsed.filter((p: any) => !Object.keys(p.errors).length).map((p: any) => p.order);

  return transaction(async (db) => {
    const keys = [...new Set(good.map((o) => orderKey(o.clientCode, o.orderNo)).filter(Boolean))];
    // Two people loading the same list at once must not both add it.
    if (!b.dryRun) await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['orders:import']);
    const found = (await db.query(
      `SELECT o.id, ${ORDER_KEY_SQL} AS k, ${UNPAID_SQL} AS unpaid, to_char(o.received_at, 'YYYY-MM-DD') AS received_at,
              o.prepaid_by_name, (p.id IS NOT NULL AND p.voided_at IS NULL) AS paid_here FROM ${ORDER_FROM}
        WHERE o.deleted_at IS NULL AND ${ORDER_KEY_SQL} = ANY($1)`, [keys],
    )).rows;
    // Orders the kassa has with another day than the panel shows: their day is put right.
    const dayOf = new Map<string, string>();
    parsed.forEach((p: any) => { if (p.dated && !Object.keys(p.errors).length) dayOf.set(orderKey(p.order.clientCode, p.order.orderNo), p.order.receivedAt); });
    const toRedate = found.filter((r: any) => dayOf.has(r.k) && dayOf.get(r.k) !== r.received_at).map((r: any) => ({ id: r.id, day: dayOf.get(r.k)! }));
    const toUnmark: string[] = siteUnpaidTab ? found.filter((r: any) => r.prepaid_by_name === LAYLAK_NAME && !r.paid_here).map((r: any) => r.id) : [];
    const existing = new Set(found.map((r: any) => r.k));
    // Loaded again with "toʻlangan" ticked: an order already in the kassa and still owed is marked paid.
    const prepaidKeys = new Set(good.filter((o) => o.prepaid || sitePaidTab).map((o) => orderKey(o.clientCode, o.orderNo)).filter(Boolean));
    if (sitePaidTab) good.forEach((o) => { o.prepaid = true; });
    const toMark: string[] = found.filter((r: any) => r.unpaid && prepaidKeys.has(r.k)).map((r: any) => r.id);
    const seen = new Set<string>();
    const fresh = good.filter((o) => {
      const k = orderKey(o.clientCode, o.orderNo);
      if (!k) return true;
      if (existing.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const summary = {
      adding: fresh.length, total: fresh.reduce((s, o) => s + o.amount, 0), skipped: good.length - fresh.length, invalid,
      prepaid: fresh.filter((o) => o.prepaid).length, marking: toMark.length, redate: toRedate.length, unmark: toUnmark.length,
    };
    // The window works out its totals itself as rows are ticked, from which orders the kassa already has.
    if (b.dryRun) return { dryRun: true, ...summary, existing: found.map((r: any) => ({ key: r.k, unpaid: Boolean(r.unpaid) })) };
    const ids = await insertOrders(db, ctx.user!, fresh, ctx.branch());
    if (toMark.length) {
      await db.query(`UPDATE orders SET prepaid_at = NOW(), prepaid_by_name = $2, updated_at = NOW() WHERE id = ANY($1) AND prepaid_at IS NULL`, [toMark, markName]);
    }
    if (site && ids.length) await db.query(`UPDATE orders SET prepaid_by_name = $2 WHERE id = ANY($1) AND prepaid_at IS NOT NULL`, [ids, LAYLAK_NAME]);
    if (toRedate.length) {
      await db.query(
        `UPDATE orders o SET received_at = t.day::date, updated_at = NOW() FROM unnest($1::uuid[], $2::text[]) AS t(id, day) WHERE o.id = t.id`,
        [toRedate.map((r) => r.id), toRedate.map((r) => r.day)],
      );
    }
    if (toUnmark.length) await db.query(`UPDATE orders SET prepaid_at = NULL, prepaid_by_name = NULL, updated_at = NOW() WHERE id = ANY($1)`, [toUnmark]);
    // Already handed over and now known paid on the site: its money reaches the kassa (see paySiteOrdersOnIssue).
    if (site && toMark.length) {
      const given = (await db.query(`SELECT id FROM orders WHERE id = ANY($1::uuid[]) AND issued_at IS NOT NULL`, [toMark])).rows.map((r: any) => r.id);
      if (given.length) await paySiteOrdersOnIssue(db, ctx.user, given);
    }
    await audit(db, ctx.user, 'order_import', 'order', null, {
      count: ids.length, total: summary.total, skipped: summary.skipped, prepaid: summary.prepaid, marked: toMark.length,
      redated: toRedate.length, unmarked: toUnmark.length, site,
    });
    const orders = ids.length ? (await db.query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.id = ANY($1) ORDER BY o.scan_code`, [ids])).rows : [];
    return { dryRun: false, ...summary, orders };
  });
});

// The page a client opens by scanning the sticker with a phone. It needs the order's secret as well as
// its code, and shows no phone number and only a shortened name.
route('GET', '/public/orders/:ref', 'public', async (ctx) => {
  const ref = ctx.params.ref.match(/^(77\d{8})\.([0-9a-f]{20})$/);
  if (!ref) throw new HttpError(404, 'Buyurtma topilmadi');
  const rows = await query<Record<string, any>>(
    `SELECT o.scan_code, o.client_code, COALESCE(o.client_name, c.full_name) AS client_name, o.order_no, o.transport,
            o.places, o.weight::float8 AS weight, o.amount, to_char(o.received_at, 'YYYY-MM-DD') AS received_at,
            CASE WHEN p.id IS NOT NULL AND p.voided_at IS NULL THEN p.paid_at ELSE o.prepaid_at END AS paid_at, o.issued_at
       FROM ${ORDER_FROM} WHERE o.scan_code = $1 AND o.public_token = $2 AND o.deleted_at IS NULL`,
    [ref[1], ref[2]],
  );
  if (!rows.length) throw new HttpError(404, 'Buyurtma topilmadi');
  const { client_name, ...order } = rows[0];
  // Paid on the site but still in the warehouse is "paid", not "collected": only a hand-over collects it.
  const status = !order.paid_at ? 'waiting' : order.issued_at ? 'collected' : 'paid';
  return { ...order, client_name: shortName(client_name), status };
});

/** "Abdumalikova Muslima Odil qizi" → "Abdumalikova M." */
function shortName(name: string | null): string | null {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return parts.length > 1 ? `${parts[0]} ${parts[1][0].toUpperCase()}.` : parts[0];
}

route('GET', '/orders/scan/:code', 'orders.manage', async (ctx) => {
  const code = ctx.params.code.replace(/\D/g, '');
  if (!SCAN_RE.test(code)) throw new HttpError(404, 'Bu kod kassa stikeri emas');
  const rows = await query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.scan_code = $1 AND o.deleted_at IS NULL AND ${inBranch('o.branch_id', 2)}`, [code, ctx.view]);
  if (!rows.length) throw new HttpError(404, 'Bunday stiker topilmadi');
  const order = rows[0];
  const others = await query(
    `SELECT o.scan_code, o.order_no, o.amount FROM ${ORDER_FROM}
      WHERE o.client_code = $1 AND o.id <> $2 AND o.deleted_at IS NULL AND ${UNPAID_SQL} AND ${inBranch('o.branch_id', 3)}
      ORDER BY o.created_at LIMIT 20`,
    [order.client_code, order.id, ctx.view],
  );
  return { order, unpaid: others };
});

route('POST', '/orders/:id/pay', 'payments.create', async (ctx) => {
  const method = ctx.body?.method;
  if (!METHODS.includes(method)) throw new HttpError(400, 'To‘lov turini tanlang');
  if (!(await methodAllowed(method))) throw new HttpError(400, METHOD_OFF);
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Buyurtma topilmadi');
  const result = await transaction(async (db) => {
    const found = await db.query(`SELECT * FROM orders WHERE id = $1 AND deleted_at IS NULL AND ${inBranch('branch_id', 2)} FOR UPDATE`, [ctx.params.id, ctx.view]);
    const order = found.rows[0];
    if (!order) throw new HttpError(404, 'Buyurtma topilmadi');
    if (order.prepaid_at) throw new HttpError(409, `Bu buyurtma kassaga kelmasdan oldin toʻlangan${order.prepaid_by_name ? ` (${order.prepaid_by_name} belgilagan)` : ''}`);
    if (order.payment_id) {
      const prev = await db.query(`SELECT paid_at, created_by_name, voided_at FROM payments WHERE id = $1`, [order.payment_id]);
      if (prev.rows[0] && !prev.rows[0].voided_at) {
        throw new HttpError(409, `Bu buyurtma allaqachon toʻlangan: ${prev.rows[0].created_by_name}`);
      }
    }
    const note = `Buyurtma ${order.order_no ? `№${order.order_no}` : order.scan_code} · stiker ${order.scan_code}`;
    const inserted = await db.query(
      `INSERT INTO payments (client_code, client_name, amount, method, note, created_by, created_by_name, branch_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [order.client_code, order.client_name, order.amount, method, note, ctx.user!.id, ctx.user!.full_name, order.branch_id],
    );
    const paymentId = inserted.rows[0].id;
    // Paid at the kassa by scanning its sticker means the parcel is being handed over.
    await db.query(
      `UPDATE orders SET payment_id = $2, issued_at = COALESCE(issued_at, NOW()), issued_by_name = COALESCE(issued_by_name, $3), updated_at = NOW() WHERE id = $1`,
      [order.id, paymentId, ctx.user!.full_name],
    );
    await audit(db, ctx.user, 'payment_create', 'payment', paymentId, { clientCode: order.client_code, amount: Number(order.amount), method, order: order.scan_code });
    const payment = (await db.query(`SELECT ${PAYMENT_COLUMNS} FROM payments p LEFT JOIN clients c ON c.code = p.client_code WHERE p.id = $1`, [paymentId])).rows[0];
    const full = (await db.query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.id = $1`, [order.id])).rows[0];
    return { payment, order: full };
  });
  const o = result.order;
  const details = [
    o.order_no ? `Buyurtma №${o.order_no}` : '',
    [o.transport, o.places ? `${o.places} ta` : '', o.weight ? `${o.weight} kg` : ''].filter(Boolean).join(' · '),
    `Qabul qilingan: ${o.received_at.slice(8, 10)}.${o.received_at.slice(5, 7)}.${o.received_at.slice(0, 4)}`,
  ].filter(Boolean);
  const telegram = await reportLater(ctx.user, result.payment.id, async () => sendIfOn(await paymentCaption({
    method, amount: Number(o.amount), by: ctx.user!.full_name, at: result.payment.paid_at, branch: result.payment.branch_id,
    head: `📦 Stiker ${o.scan_code}`,
    lines: [`${o.client_code}${o.client_name ? ` · ${o.client_name}` : ''}`], details,
  }), null, result.payment.id));
  return { ...result, telegram };
});

// Mark an order paid before it reached the kassa (paid in the admin panel), or undo that mark.
// No payment is made, so the kassa's money does not change.
route('POST', '/orders/:id/prepaid', 'payments.void', async (ctx) => {
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Buyurtma topilmadi');
  const prepaid = ctx.body?.prepaid !== false;
  const order = await transaction(async (db) => {
    const rows = (await db.query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.id = $1 AND o.deleted_at IS NULL AND ${inBranch('o.branch_id', 2)} FOR UPDATE OF o`, [ctx.params.id, ctx.view])).rows;
    if (!rows.length) throw new HttpError(404, 'Buyurtma topilmadi');
    if (rows[0].payment_id) throw new HttpError(409, 'Bu buyurtma kassada toʻlangan: avval toʻlovni bekor qiling');
    await db.query(
      `UPDATE orders SET prepaid_at = CASE WHEN $2 THEN COALESCE(prepaid_at, NOW()) END,
              prepaid_by_name = CASE WHEN $2 THEN COALESCE(prepaid_by_name, $3) END, updated_at = NOW() WHERE id = $1`,
      [ctx.params.id, prepaid, ctx.user!.full_name],
    );
    await audit(db, ctx.user, prepaid ? 'order_prepaid' : 'order_unprepaid', 'order', ctx.params.id,
      { scanCode: rows[0].scan_code, clientCode: rows[0].client_code, amount: Number(rows[0].amount) });
    return (await db.query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.id = $1`, [ctx.params.id])).rows[0];
  });
  return { order };
});

const SITE_PAY_NOTE = 'laylak.top orqali toʻlangan';

/**
 * Orders paid on laylak.top bring no money when they are marked paid; their sum reaches the kassa only
 * when the parcel is handed over: a card payment is made for each one then (once).
 */
async function paySiteOrdersOnIssue(db: any, user: any, ids: string[]) {
  const rows = (await db.query(
    `SELECT o.id, o.client_code, o.client_name, o.amount, o.order_no, o.scan_code, o.branch_id FROM orders o
      WHERE o.id = ANY($1::uuid[]) AND o.deleted_at IS NULL AND o.prepaid_at IS NOT NULL AND o.prepaid_by_name = $2 AND o.amount > 0
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = o.payment_id AND p.voided_at IS NULL)
      FOR UPDATE OF o`,
    [ids, LAYLAK_NAME],
  )).rows;
  const made: Array<{ id: string; amount: number; client: string; no: string | null }> = [];
  for (const o of rows) {
    const note = `${SITE_PAY_NOTE} · Buyurtma ${o.order_no ? `№${o.order_no}` : o.scan_code} · berildi`;
    const inserted = await db.query(
      `INSERT INTO payments (client_code, client_name, amount, method, note, created_by, created_by_name, branch_id, order_nos)
       VALUES ($1, $2, $3, 'card', $4, $5, $6, $7, $8) RETURNING id`,
      [o.client_code, o.client_name, o.amount, note, user.id, user.full_name, o.branch_id, o.order_no ? [o.order_no] : null],
    );
    const paymentId = inserted.rows[0].id;
    await db.query(`UPDATE orders SET payment_id = $2, updated_at = NOW() WHERE id = $1`, [o.id, paymentId]);
    await audit(db, user, 'payment_create', 'payment', paymentId, { clientCode: o.client_code, amount: Number(o.amount), method: 'card', order: o.scan_code, site: true });
    made.push({ id: paymentId, amount: Number(o.amount), client: o.client_code, no: o.order_no });
  }
  return made;
}

/** Handed over by mistake: the site order's payment made at hand-over is cancelled again. */
async function voidSitePaymentOnUnissue(db: any, user: any, id: string) {
  const rows = (await db.query(
    `UPDATE payments p SET voided_at = NOW(), voided_by = $2, voided_by_name = $3, void_reason = 'Berildi bekor qilindi'
       FROM orders o WHERE o.id = $1 AND p.id = o.payment_id AND p.voided_at IS NULL AND p.note LIKE $4 RETURNING p.id`,
    [id, user.id, user.full_name, `${SITE_PAY_NOTE}%`],
  )).rows;
  for (const r of rows) await audit(db, user, 'payment_void', 'payment', r.id, { reason: 'Berildi bekor qilindi', site: true });
}

// Mark a parcel handed out (or, by mistake, back in the warehouse) without taking a payment.
// An order paid on laylak.top gets its kassa payment now (see paySiteOrdersOnIssue).
route('POST', '/orders/:id/issue', 'orders.manage', async (ctx) => {
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Buyurtma topilmadi');
  const issued = ctx.body?.issued !== false;
  const order = await transaction(async (db) => {
    const updated = await db.query(
      `UPDATE orders SET issued_at = CASE WHEN $2 THEN COALESCE(issued_at, NOW()) END,
              issued_by_name = CASE WHEN $2 THEN COALESCE(issued_by_name, $3) END, updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL AND ${inBranch('branch_id', 4)} RETURNING scan_code`,
      [ctx.params.id, issued, ctx.user!.full_name, ctx.view],
    );
    if (!updated.rows.length) throw new HttpError(404, 'Buyurtma topilmadi');
    await audit(db, ctx.user, issued ? 'order_issue' : 'order_unissue', 'order', ctx.params.id, { scanCode: updated.rows[0].scan_code });
    const paid = issued ? await paySiteOrdersOnIssue(db, ctx.user, [ctx.params.id]) : (await voidSitePaymentOnUnissue(db, ctx.user, ctx.params.id), []);
    return { order: (await db.query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.id = $1`, [ctx.params.id])).rows[0], paid };
  });
  return { order: order.order, sitePaid: order.paid.reduce((s, p) => s + p.amount, 0) };
});

// Several orders handed over at once, ticked in the list.
route('POST', '/orders/issue', 'orders.manage', async (ctx) => {
  const ids = Array.isArray(ctx.body?.ids) ? [...new Set(ctx.body.ids.filter((id: unknown) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)))] : [];
  if (!ids.length) throw new HttpError(400, 'Buyurtmalarni tanlang');
  if (ids.length > 500) throw new HttpError(400, 'Bir martada 500 tadan koʻp buyurtma berib boʻlmaydi');
  const issued = await transaction(async (db) => {
    const rows = (await db.query(
      `UPDATE orders SET issued_at = NOW(), issued_by_name = $2, updated_at = NOW()
        WHERE id = ANY($1) AND deleted_at IS NULL AND issued_at IS NULL AND ${inBranch('branch_id', 3)} RETURNING id, scan_code`,
      [ids, ctx.user!.full_name, ctx.view],
    )).rows;
    for (const r of rows) await audit(db, ctx.user, 'order_issue', 'order', r.id, { scanCode: r.scan_code });
    const paid = await paySiteOrdersOnIssue(db, ctx.user, rows.map((r: any) => r.id));
    return { n: rows.length, paid };
  });
  return { issued: issued.n, sitePaid: issued.paid.reduce((s, p) => s + p.amount, 0), sitePayments: issued.paid.length };
});

// Owner only: every order of the chosen branch taken off at once, to load the admin panel's tabs again from scratch.
// Soft delete (deleted_at), so a later import adds them anew. Orders with a live kassa payment stay, like in
// /orders/delete: the kassa's money and payments are untouched. dryRun only counts.
route('POST', '/orders/delete-all', 'owner', async (ctx) => {
  // withPaid: the ones paid in the kassa go too (their payments and the kassa's money stay as they are).
  const linked = `EXISTS (SELECT 1 FROM payments p WHERE p.id = o.payment_id AND p.voided_at IS NULL)`;
  const keep = ctx.body?.withPaid === true ? 'FALSE' : linked;
  const where = `o.deleted_at IS NULL AND ${inBranch('o.branch_id', 1)}`;
  if (ctx.body?.dryRun) {
    const r = (await query<{ n: number; amount: string; kept: number; linked: number }>(
      `SELECT COUNT(*) FILTER (WHERE NOT ${keep})::int AS n, COALESCE(SUM(o.amount) FILTER (WHERE NOT ${keep}), 0)::bigint AS amount,
              COUNT(*) FILTER (WHERE ${keep})::int AS kept, COUNT(*) FILTER (WHERE ${linked})::int AS linked FROM orders o WHERE ${where}`, [ctx.view]))[0];
    return { dryRun: true, deleting: r.n, amount: Number(r.amount), kept: r.kept, linked: r.linked };
  }
  if (String(ctx.body?.confirm || '').trim().toUpperCase() !== 'OCHIRISH') throw new HttpError(400, 'Tasdiqlash uchun OCHIRISH deb yozing');
  const rows = await transaction(async (db) => {
    const rows = (await db.query(
      `UPDATE orders o SET deleted_at = NOW(), updated_at = NOW() WHERE ${where} AND NOT ${keep} RETURNING o.scan_code, o.client_code, o.amount`, [ctx.view],
    )).rows as { scan_code: string; client_code: string; amount: string }[];
    const amount = rows.reduce((n, o) => n + Number(o.amount), 0);
    await audit(db, ctx.user, 'order_delete_all', 'order', null, { count: rows.length, amount, withPaid: ctx.body?.withPaid === true });
    return rows;
  });
  // One Telegram message for the lot, like a ticked delete (the first 10 listed, then "yana N ta").
  if (rows.length) background(orderDeleteText(rows, ctx.user!.full_name).then((text) => notify(text, 'orderDelete')));
  return { deleted: rows.length, amount: rows.reduce((n, o) => n + Number(o.amount), 0) };
});

// Several ticked orders taken off the list at once. Ones with a live payment stay: cancel the payment first.
route('POST', '/orders/delete', 'orders.delete', async (ctx) => {
  const ids = Array.isArray(ctx.body?.ids) ? [...new Set(ctx.body.ids.filter((id: unknown) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)))] : [];
  if (!ids.length) throw new HttpError(400, 'Buyurtmalarni tanlang');
  if (ids.length > 500) throw new HttpError(400, 'Bir martada 500 tadan koʻp buyurtma oʻchirib boʻlmaydi');
  const rows = await transaction(async (db) => {
    const rows = (await db.query(
      `UPDATE orders o SET deleted_at = NOW(), updated_at = NOW()
        WHERE o.id = ANY($1) AND o.deleted_at IS NULL AND ${inBranch('o.branch_id', 2)}
          AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = o.payment_id AND p.voided_at IS NULL)
        RETURNING o.id, o.scan_code, o.client_code, o.amount`,
      [ids, ctx.view],
    )).rows;
    for (const r of rows) await audit(db, ctx.user, 'order_delete', 'order', r.id, { scanCode: r.scan_code, amount: Number(r.amount) });
    return rows;
  });
  if (rows.length) background(orderDeleteText(rows, ctx.user!.full_name).then((text) => notify(text, 'orderDelete')));
  return { deleted: rows.length, kept: ids.length - rows.length };
});

/** Telegram alert for orders taken off the list: how many, the total, and the first few of them. */
function orderDeleteText(rows: { scan_code: string; client_code: string; amount: string | number }[], who: string) {
  const total = rows.reduce((sum, r) => sum + Number(r.amount || 0), 0);
  const lines = rows.slice(0, 10).map((r) => `• ${r.client_code || '—'} · ${r.scan_code || ''} · ${som(r.amount || 0)}`);
  if (rows.length > 10) lines.push(`… yana ${rows.length - 10} ta`);
  return messageText('orderDelete', { soni: rows.length === 1 ? 'Buyurtma' : `${rows.length} ta buyurtma`, summa: som(total), royxat: lines.join('\n'), kim: who });
}

// Orders entered twice: the same client and order number, or with no number the same client, sum and day.
// Each group lists its copies oldest first; the oldest is the one to keep.
route('GET', '/orders/duplicates', 'orders.delete', async (ctx) => {
  const rows = await query(
    `SELECT * FROM (
       SELECT ${ORDER_COLUMNS},
              COALESCE(${ORDER_KEY_SQL}, o.client_code || '|' || o.amount || '|' || o.received_at) AS dup_key,
              COUNT(*) OVER (PARTITION BY COALESCE(${ORDER_KEY_SQL}, o.client_code || '|' || o.amount || '|' || o.received_at)) AS copies
         FROM ${ORDER_FROM} WHERE o.deleted_at IS NULL AND ${inBranch('o.branch_id', 1)}) d
      WHERE copies > 1 ORDER BY dup_key, created_at`,
    [ctx.view],
  );
  const groups = new Map<string, any[]>();
  for (const { dup_key, copies, ...o } of rows as any[]) groups.set(dup_key, [...(groups.get(dup_key) || []), o]);
  return { groups: [...groups.values()] };
});

route('DELETE', '/orders/:id', 'orders.delete', async (ctx) => {
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Buyurtma topilmadi');
  const order = await transaction(async (db) => {
    const rows = (await db.query(`SELECT ${ORDER_COLUMNS} FROM ${ORDER_FROM} WHERE o.id = $1 AND o.deleted_at IS NULL AND ${inBranch('o.branch_id', 2)} FOR UPDATE OF o`, [ctx.params.id, ctx.view])).rows;
    if (!rows.length) throw new HttpError(404, 'Buyurtma topilmadi');
    if (rows[0].payment_id) throw new HttpError(409, 'Toʻlangan buyurtmani oʻchirib boʻlmaydi. Avval toʻlovni bekor qiling');
    await db.query(`UPDATE orders SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1`, [ctx.params.id]);
    await audit(db, ctx.user, 'order_delete', 'order', ctx.params.id, { scanCode: rows[0].scan_code, amount: Number(rows[0].amount) });
    return rows[0];
  });
  background(orderDeleteText([order], ctx.user!.full_name).then((text) => notify(text, 'orderDelete')));
  return { ok: true };
});

// ---------- receipts: a bank receipt photo + the client's orders screenshot ----------

const CARD_ONLY = ['card', 'yandex', 'pochta'];

/** A receipt counts as used while any payment saved from it is still active. */
async function usedReceipt(db: { query: pg.PoolClient['query'] } | null, key: string) {
  const sql = `SELECT r.id, r.created_at, r.created_by_name, r.amount,
                      EXISTS (SELECT 1 FROM payments p WHERE p.id = ANY(r.payment_ids) AND p.voided_at IS NULL) AS active
                 FROM receipts r WHERE r.key = $1`;
  const rows = db ? (await db.query(sql, [key])).rows : await query(sql, [key]);
  return rows[0] as { id: string; created_at: string; created_by_name: string; amount: string; active: boolean } | undefined;
}

// Before saving: is this receipt already in the kassa, and which of the client IDs read from the
// screenshot (with their OCR look-alikes) are real clients.
route('POST', '/receipts/check', 'payments.create', async (ctx) => {
  const r = ctx.body?.receipt || {};
  const key = receiptKey({ transactionId: str(r.transactionId, 60), amount: Number(r.amount) || null, paidAt: str(r.paidAt, 20), senderCard: str(r.senderCard, 40) });
  const used = key ? await usedReceipt(null, key) : undefined;
  const codes = (Array.isArray(ctx.body?.codes) ? ctx.body.codes : [])
    .map((c: unknown) => str(c, 40).toUpperCase()).filter((c: string) => /^[A-Z0-9-]{1,40}$/.test(c)).slice(0, 200);
  const rows = codes.length ? await query(
    `SELECT c.code, c.full_name, (SELECT COUNT(*) FROM payments p WHERE p.client_code = c.code AND p.voided_at IS NULL)::int AS count
       FROM clients c WHERE c.code = ANY($1)`, [codes]) : [];
  return {
    duplicate: used?.active ? { at: used.created_at, by: used.created_by_name } : null,
    clients: Object.fromEntries(rows.map((c: any) => [c.code, { name: c.full_name, count: c.count }])),
  };
});

route('POST', '/receipts/confirm', 'payments.create', async (ctx) => {
  const b = ctx.body || {};
  const r = b.receipt || {};
  const receipt = {
    bank: str(r.bank, 60), transactionId: str(r.transactionId, 60), amount: Number(r.amount),
    paidAt: str(r.paidAt, 20), sender: str(r.sender, 80), senderCard: str(r.senderCard, 40),
    recipient: str(r.recipient, 80), recipientCard: str(r.recipientCard, 40),
  };
  const method = CARD_ONLY.includes(b.method) ? b.method : 'card';
  if (!Number.isInteger(receipt.amount) || receipt.amount <= 0 || receipt.amount > 10_000_000_000) throw new HttpError(400, 'Chek summasini tekshiring');
  const rows = Array.isArray(b.orders) ? b.orders : [];
  if (!rows.length || rows.length > 30) throw new HttpError(400, 'Kamida bitta buyurtma tanlang');
  const orders = rows.map((o: any) => ({
    clientCode: str(o.clientCode, 40).toUpperCase(), clientName: str(o.clientName, 80), code: str(o.code, 40),
    orderNo: str(o.orderNo, 30), transport: str(o.transport, 20), amount: Number(o.amount),
  }));
  for (const o of orders) {
    if (!/^[A-Z0-9-]{1,40}$/.test(o.clientCode)) throw new HttpError(400, `Mijoz ID notoʻgʻri: ${o.clientCode || 'boʻsh'}`);
    if (!Number.isInteger(o.amount) || o.amount <= 0) throw new HttpError(400, `Buyurtma summasi notoʻgʻri (${o.code || o.clientCode})`);
  }
  const photos = (Array.isArray(b.photos) ? b.photos : []).slice(0, 4).map(photoFromDataUrl).filter(Boolean) as Buffer[];
  const ordersSum = orders.reduce((s: number, o: { amount: number }) => s + o.amount, 0);
  if (ordersSum !== receipt.amount) {
    throw new HttpError(400, `Chek summasi (${som(receipt.amount)}) buyurtmalar jamiga (${som(ordersSum)}) teng emas`);
  }
  const key = receiptKey(receipt);
  if (!key) throw new HttpError(400, 'Chekda tranzaksiya raqami yoki sana-vaqt boʻlishi kerak');

  // The time printed on the receipt, if this person may enter past dates; otherwise now.
  let paidAt: string | null = null;
  const t = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(receipt.paidAt) ? Date.parse(`${receipt.paidAt}:00+05:00`) : NaN;
  if (Number.isFinite(t) && t <= Date.now() + 5 * 60_000 && ctx.user!.permissions.includes('payments.backdate')) paidAt = new Date(t).toISOString();

  const branchId = ctx.branch();
  const byClient = new Map<string, typeof orders>();
  for (const o of orders) byClient.set(o.clientCode, [...(byClient.get(o.clientCode) || []), o]);
  const head = `Chek${receipt.bank ? ` ${receipt.bank}` : ''}${receipt.transactionId ? ` №${receipt.transactionId}` : ''}`;

  const saved = await transaction(async (db) => {
    const used = await usedReceipt(db, key);
    if (used?.active) throw new HttpError(409, `Bu chek allaqachon kiritilgan (${used.created_by_name})`);
    if (used) await db.query(`DELETE FROM receipts WHERE id = $1`, [used.id]);
    const ids: string[] = [];
    for (const [clientCode, list] of byClient) {
      const clientName = list.find((o: { clientName: string }) => o.clientName)?.clientName || '';
      const amount = list.reduce((s: number, o: { amount: number }) => s + o.amount, 0);
      const parts = list.map((o: { orderNo: string; transport: string; code: string }) =>
        [o.orderNo && `№${o.orderNo}`, o.transport, o.code && o.code !== clientCode ? o.code : ''].filter(Boolean).join(' '));
      const note = `${head} · Buyurtma: ${parts.join(', ')}`.slice(0, 500);
      await db.query(
        `INSERT INTO clients (code, full_name) VALUES ($1, NULLIF($2, ''))
         ON CONFLICT (code) DO UPDATE SET full_name = COALESCE(clients.full_name, EXCLUDED.full_name)`,
        [clientCode, clientName],
      );
      const inserted = await db.query(
        `INSERT INTO payments (client_code, client_name, amount, method, note, paid_at, created_by, created_by_name, branch_id)
         VALUES ($1, NULLIF($2, ''), $3, $4, $5, COALESCE($6::timestamptz, NOW()), $7, $8, $9) RETURNING id`,
        [clientCode, clientName, amount, method, note, paidAt, ctx.user!.id, ctx.user!.full_name, branchId],
      );
      ids.push(inserted.rows[0].id);
    }
    const row = await db.query(
      `INSERT INTO receipts (key, bank, transaction_id, amount, receipt_paid_at, sender, details, payment_ids, created_by, created_by_name, branch_id)
       VALUES ($1, NULLIF($2, ''), NULLIF($3, ''), $4, $5, NULLIF($6, ''), $7::jsonb, $8, $9, $10, $11) RETURNING id`,
      [key, receipt.bank, receipt.transactionId, receipt.amount, Number.isFinite(t) ? new Date(t).toISOString() : null,
        receipt.sender, JSON.stringify({ receipt, orders, method }), ids, ctx.user!.id, ctx.user!.full_name, branchId],
    );
    await audit(db, ctx.user, 'receipt_confirm', 'receipt', row.rows[0].id, { key, amount: receipt.amount, payments: ids.length, method });
    const full = await db.query(
      `SELECT ${PAYMENT_COLUMNS} FROM payments p LEFT JOIN clients c ON c.code = p.client_code WHERE p.id = ANY($1) ORDER BY p.client_code`,
      [ids],
    );
    return full.rows;
  });
  const telegram = await reportLater(ctx.user, saved[0]?.id ?? null, async () => sendIfOn(await paymentCaption({
    method, amount: receipt.amount, by: ctx.user!.full_name, at: saved[0]?.paid_at || new Date(), branch: branchId,
    head: [head, receipt.sender && `· ${receipt.sender}`].filter(Boolean).join(' '),
    lines: orders.map((o: { clientCode: string; clientName: string; orderNo: string; transport: string; amount: number }) =>
      `• ${o.clientCode}${o.clientName ? ` ${o.clientName}` : ''}${o.orderNo ? ` №${o.orderNo}` : ''}${o.transport ? ` ${o.transport}` : ''} — ${som(o.amount)}`),
  }), photos, saved[0]?.id));
  return { status: 201, body: { payments: saved, telegram } };
});

// Admin import of payments from an old Excel report (CSV: sana, id, turi, summa, izoh).
// A row is skipped when the same payment (client, day, type, amount) is already in the
// kassa — typed in by hand or loaded by an earlier import — so the file can be uploaded
// again safely. With dryRun the counts are returned and nothing is written.
const IMPORT_SOURCE = 'Excel hisobot';
route('POST', '/payments/import', 'payments.import', async (ctx) => {
  const rows = Array.isArray(ctx.body?.rows) ? ctx.body.rows : null;
  const dryRun = ctx.body?.dryRun === true;
  if (!rows || !rows.length) throw new HttpError(400, 'Fayldan toʻlov topilmadi');
  if (rows.length > 5000) throw new HttpError(400, 'Bir martada 5000 tadan koʻp toʻlov yuklab boʻlmaydi');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
  const errors: Array<{ row: number; error: string }> = [];
  const clean: Array<{ date: string; code: string; method: string; amount: number; note: string; key: string; trips: number | null }> = [];
  rows.forEach((r: any, index: number) => {
    const row = index + 1;
    const date = str(r?.date, 10);
    const code = str(r?.code, 40).replace(/\s+/g, '').toUpperCase();
    const method = str(r?.method, 10);
    const amount = Number(r?.amount);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return errors.push({ row, error: 'Sana notoʻgʻri' });
    if (date > today) return errors.push({ row, error: 'Kelajakdagi sana' });
    if (!/^[A-Z0-9-]{1,40}$/.test(code)) return errors.push({ row, error: code ? `ID notoʻgʻri: ${code}` : 'ID yoʻq' });
    if (!METHODS.includes(method)) return errors.push({ row, error: 'Toʻlov turi notoʻgʻri' });
    if (!Number.isInteger(amount) || amount <= 0 || amount > 10_000_000_000) return errors.push({ row, error: 'Summa notoʻgʻri' });
    const trips = r?.trips === undefined || r?.trips === null || r?.trips === '' ? null : Number(r.trips);
    if (trips !== null && (!Number.isInteger(trips) || trips < 0 || trips > 1000)) return errors.push({ row, error: 'Reyslar soni notoʻgʻri' });
    clean.push({ date, code, method, amount, note: str(r?.note, 500), key: `${date}|${code}|${method}|${amount}`, trips });
  });
  if (!clean.length) return { status: 400, body: { error: 'Yaroqli toʻlov topilmadi', errors: errors.slice(0, 50) } };
  const branchId = ctx.branch();

  return transaction(async (db) => {
    const dates = clean.map((r) => r.date).sort();
    // Active payments already in the kassa for the same client/day/type/amount.
    const existing = await db.query(
      `SELECT to_char(p.paid_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') || '|' || p.client_code || '|' || p.method || '|' || p.amount AS key,
              COUNT(*)::int AS n
         FROM payments p
        WHERE p.voided_at IS NULL AND p.client_code = ANY($3::text[]) AND p.branch_id = $4
          AND p.paid_at >= ($1::date)::timestamp AT TIME ZONE '${TZ}' AND p.paid_at < ($2::date + 1)::timestamp AT TIME ZONE '${TZ}'
        GROUP BY 1`,
      [dates[0], dates[dates.length - 1], [...new Set(clean.map((r) => r.code))], branchId],
    );
    const have = new Map<string, number>(existing.rows.map((r) => [r.key, r.n]));
    const seen = new Map<string, number>();
    const toAdd = clean.filter((r) => {
      const n = (seen.get(r.key) || 0) + 1;
      seen.set(r.key, n);
      return n > (have.get(r.key) || 0);
    });
    const total = (list: typeof clean) => {
      const t: Record<string, number> = { cash: 0, card: 0, yandex: 0, pochta: 0 };
      list.forEach((r) => { t[r.method] += r.amount; });
      return { ...t, total: list.reduce((s, r) => s + r.amount, 0), count: list.length };
    };
    const summary = {
      dryRun, from: dates[0], to: dates[dates.length - 1],
      adding: total(toAdd), alreadyInKassa: clean.length - toAdd.length, invalid: errors.length,
      newClients: 0, errors: errors.slice(0, 50),
    };
    const codes = [...new Set(toAdd.map((r) => r.code))];
    const known = await db.query(`SELECT code FROM clients WHERE code = ANY($1::text[])`, [codes]);
    summary.newClients = codes.length - known.rowCount!;
    if (dryRun || !toAdd.length) return summary;

    await db.query(`INSERT INTO clients (code) SELECT unnest($1::text[]) ON CONFLICT (code) DO NOTHING`, [codes]);
    const occurrence = new Map<string, number>();
    // Each row a second after the one before it, so the day keeps the order of the file.
    const payload = toAdd.map((r, seq) => {
      const n = (occurrence.get(r.key) || 0) + 1;
      occurrence.set(r.key, n);
      return { ...r, seq, legacy_id: `xls:${branchId > 1 ? `${branchId}:` : ''}${r.key}|${(have.get(r.key) || 0) + n}` };
    });
    await db.query(
      `INSERT INTO payments (client_code, amount, method, note, paid_at, created_by, created_by_name, legacy_id, trips, branch_id)
       SELECT x.code, x.amount, x.method, NULLIF(x.note, ''), (x.date::date + time '12:00' + make_interval(secs => x.seq)) AT TIME ZONE '${TZ}', $2, $3, x.legacy_id, x.trips, $4
         FROM jsonb_to_recordset($1::jsonb) AS x(code text, amount bigint, method text, note text, date text, legacy_id text, seq int, trips int)
       ON CONFLICT (legacy_id) DO NOTHING`,
      [JSON.stringify(payload), null, IMPORT_SOURCE, branchId],
    );
    await audit(db, ctx.user, 'payment_import', 'payment', null, { from: summary.from, to: summary.to, ...summary.adding, alreadyInKassa: summary.alreadyInKassa });
    return summary;
  });
});

route('GET', '/payments', 'user', async (ctx) => {
  const q = ctx.query;
  // Filtr: one client's payments over all time, found by their ID or by one of their order numbers (Buyurtma №).
  const findBy = q.findBy === 'order' || q.findBy === 'client' ? q.findBy : null;
  const find = findBy === 'order' ? (q.find || '').toUpperCase().replace(/[^0-9A-Z-]/g, '').slice(0, 30)
    : findBy === 'client' ? (q.find || '').trim().toUpperCase().slice(0, 40) : '';
  let found: string[] | undefined;
  if (findBy && find) {
    found = findBy === 'client' ? [find] : (await query(
      `SELECT DISTINCT client_code FROM (
         SELECT p.client_code FROM payments p WHERE p.order_nos @> ARRAY[$1::text] AND ${inBranch('p.branch_id', 2)}
         UNION SELECT o.client_code FROM orders o WHERE o.deleted_at IS NULL AND ${ORDER_NO_SQL} = $1::text AND ${inBranch('o.branch_id', 2)}
         UNION SELECT p.client_code FROM payments p WHERE p.note ~ ('(^|[^0-9])' || $1::text || '([^0-9]|$)') AND ${inBranch('p.branch_id', 2)}
       ) x ORDER BY 1 LIMIT 20`,
      [find, ctx.view],
    )).map((r: { client_code: string }) => r.client_code);
  }
  const { from, to } = found ? { from: '2000-01-01', to: todayTashkent() } : parseRange(q, 6);
  const where = ['1=1', RANGE_SQL(1, 2), inBranch('p.branch_id', 3)];
  const params: unknown[] = [from, to, ctx.view];
  const add = (sql: string, value: unknown) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  if (found) add('p.client_code = ANY(?::text[])', found);
  if (METHODS.includes(q.method as string)) add('p.method = ?', q.method);
  else if (q.method === 'card_all') where.push("p.method IN ('card', 'yandex', 'pochta')");
  // Without the reports right a worker sees only the payments they entered.
  if (!ctx.user!.permissions.includes('reports.view')) add('p.created_by = ?', ctx.user!.id);
  else if (q.worker && /^[0-9a-f-]{36}$/i.test(q.worker)) add('p.created_by = ?', q.worker);
  if (q.client) add('p.client_code = ?', q.client.toUpperCase());
  if (q.q) {
    params.push(`%${q.q.trim().slice(0, 60).replace(/[%_\\]/g, '\\$&')}%`);
    const i = params.length;
    where.push(`(p.client_code ILIKE $${i} OR COALESCE(p.client_name, c.full_name, '') ILIKE $${i} OR COALESCE(p.note, '') ILIKE $${i} OR p.created_by_name ILIKE $${i})`);
  }
  const status = q.status === 'voided' ? 'voided' : q.status === 'all' ? 'all' : 'active';
  if (status === 'active') where.push('p.voided_at IS NULL');
  if (status === 'voided') where.push('p.voided_at IS NOT NULL');
  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
  const offset = Math.max(Number(q.offset) || 0, 0);
  const whereSql = where.join(' AND ');
  const [items, agg] = await Promise.all([
    query(
      `SELECT ${PAYMENT_COLUMNS} FROM payments p LEFT JOIN clients c ON c.code = p.client_code
        WHERE ${whereSql} ORDER BY p.paid_at DESC, p.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    ),
    query(
      `SELECT COUNT(*)::bigint AS count,
              COALESCE(SUM(p.amount) FILTER (WHERE p.voided_at IS NULL), 0)::bigint AS total,
              COALESCE(SUM(p.amount) FILTER (WHERE p.voided_at IS NULL AND p.method = 'cash'), 0)::bigint AS cash,
              COALESCE(SUM(p.amount) FILTER (WHERE p.voided_at IS NULL AND p.method = 'card'), 0)::bigint AS card,
              COALESCE(SUM(p.amount) FILTER (WHERE p.voided_at IS NULL AND p.method = 'yandex'), 0)::bigint AS yandex,
              COALESCE(SUM(p.amount) FILTER (WHERE p.voided_at IS NULL AND p.method = 'pochta'), 0)::bigint AS pochta,
              COALESCE(SUM(p.trips) FILTER (WHERE p.voided_at IS NULL), 0)::bigint AS trips
         FROM payments p LEFT JOIN clients c ON c.code = p.client_code WHERE ${whereSql}`,
      params,
    ),
  ]);
  return { from, to, items, ...agg[0], limit, offset, ...(found && { found }) };
});

route('POST', '/payments/:id/void', 'payments.void', async (ctx) => {
  const reason = str(ctx.body?.reason, 300);
  if (reason.length < 3) throw new HttpError(400, 'Bekor qilish sababini yozing');
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Operatsiya topilmadi');
  const payment = await transaction(async (db) => {
    const updated = await db.query(
      `UPDATE payments SET voided_at = NOW(), voided_by = $2, voided_by_name = $3, void_reason = $4
        WHERE id = $1 AND voided_at IS NULL AND ${inBranch('branch_id', 5)} RETURNING id, amount, method, client_code`,
      [ctx.params.id, ctx.user!.id, ctx.user!.full_name, reason, ctx.view],
    );
    if (!updated.rowCount) throw new HttpError(404, 'Operatsiya topilmadi yoki allaqachon bekor qilingan');
    await audit(db, ctx.user, 'payment_void', 'payment', ctx.params.id, { ...updated.rows[0], reason });
    return updated.rows[0];
  });
  background(messageText('paymentVoid', {
    mijoz: payment.client_code, summa: som(payment.amount), turi: METHOD_LABEL[payment.method] || payment.method, kim: ctx.user!.full_name, sabab: reason,
  }).then((text) => notify(text, 'paymentVoid')));
  return { payment };
});

/**
 * Fixes a payment that was entered wrong (most often Naqd instead of Karta) without cancelling it and entering it again.
 * Kassa balances and reports are worked out from the payments themselves, so they follow the change at once.
 * Whoever may cancel a payment may also edit it; the Telegram message lists each field as "was → now".
 */
route('PATCH', '/payments/:id', 'payments.void', async (ctx) => {
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Operatsiya topilmadi');
  const b = ctx.body || {};
  const errors: Record<string, string> = {};
  const next: { clientCode?: string; amount?: number; method?: string; note?: string; trips?: number | null } = {};
  if (b.clientCode !== undefined) {
    const code = str(b.clientCode, 40).toUpperCase().replace(/\s+/g, '');
    if (!code) errors.clientCode = 'Mijoz ID raqamini kiriting';
    else if (!/^[A-Z0-9-]{1,40}$/.test(code)) errors.clientCode = 'ID faqat harf, raqam va "-" dan iborat bo‘lsin';
    else next.clientCode = code;
  }
  if (b.amount !== undefined) {
    const amount = Number(b.amount);
    if (!Number.isInteger(amount) || amount <= 0) errors.amount = 'Summa musbat butun son bo‘lishi kerak';
    else if (amount > 10_000_000_000) errors.amount = 'Summa juda katta';
    else next.amount = amount;
  }
  if (b.method !== undefined) {
    if (!METHODS.includes(b.method)) errors.method = 'To‘lov turini tanlang';
    else next.method = b.method;
  }
  if (b.note !== undefined) next.note = str(b.note, 500);
  if (b.trips !== undefined) {
    const trips = b.trips === null || b.trips === '' ? null : Number(b.trips);
    if (trips !== null && (!Number.isInteger(trips) || trips < 0 || trips > 1000)) errors.trips = 'Reyslar soni notoʻgʻri';
    else next.trips = trips;
  }
  if (Object.keys(errors).length) return { status: 400, body: { error: 'Ma’lumotlarni tekshiring', fields: errors } };

  const result = await transaction(async (db) => {
    const found = await db.query(
      `SELECT id, client_code, amount, method, note, trips, branch_id::int AS branch_id, voided_at
         FROM payments WHERE id = $1 AND ${inBranch('branch_id', 2)} FOR UPDATE`,
      [ctx.params.id, ctx.view],
    );
    const old = found.rows[0];
    if (!old) throw new HttpError(404, 'Operatsiya topilmadi');
    if (old.voided_at) throw new HttpError(400, 'Bekor qilingan toʻlovni tahrirlab boʻlmaydi');
    // A type the owner switched off can stay on an old payment, but nothing new may be moved onto it.
    if (next.method && next.method !== old.method && !(await methodAllowed(next.method))) {
      throw new HttpError(400, METHOD_OFF);
    }
    const changes: Array<{ field: string; label: string; from: string; to: string }> = [];
    const oldNote = old.note || '';
    if (next.clientCode !== undefined && next.clientCode !== old.client_code) changes.push({ field: 'clientCode', label: 'Mijoz ID', from: old.client_code, to: next.clientCode });
    if (next.method !== undefined && next.method !== old.method) changes.push({ field: 'method', label: 'Toʻlov turi', from: METHOD_LABEL[old.method] || old.method, to: METHOD_LABEL[next.method] || next.method });
    if (next.amount !== undefined && next.amount !== Number(old.amount)) changes.push({ field: 'amount', label: 'Summa', from: som(Number(old.amount)), to: som(next.amount) });
    if (next.trips !== undefined && (next.trips ?? null) !== (old.trips ?? null)) changes.push({ field: 'trips', label: 'Reyslar soni', from: old.trips == null ? '—' : String(old.trips), to: next.trips == null ? '—' : String(next.trips) });
    if (next.note !== undefined && next.note !== oldNote) changes.push({ field: 'note', label: 'Izoh', from: oldNote || '—', to: next.note || '—' });
    if (!changes.length) return { changes, old, payment: null };
    if (next.clientCode !== undefined && next.clientCode !== old.client_code) {
      await db.query(`INSERT INTO clients (code) VALUES ($1) ON CONFLICT (code) DO NOTHING`, [next.clientCode]);
    }
    const has = (f: string) => changes.some((c) => c.field === f);
    await db.query(
      `UPDATE payments SET
         client_code = CASE WHEN $2 THEN $3 ELSE client_code END,
         client_name = CASE WHEN $2 THEN NULL ELSE client_name END,
         method = CASE WHEN $4 THEN $5 ELSE method END,
         amount = CASE WHEN $6 THEN $7::bigint ELSE amount END,
         trips = CASE WHEN $8 THEN $9::int ELSE trips END,
         note = CASE WHEN $10 THEN NULLIF($11, '') ELSE note END,
         edited_at = NOW(), edited_by_name = $12, updated_at = NOW()
       WHERE id = $1`,
      [ctx.params.id, has('clientCode'), next.clientCode ?? null, has('method'), next.method ?? null, has('amount'), next.amount ?? null,
        has('trips'), next.trips ?? null, has('note'), next.note ?? '', ctx.user!.full_name],
    );
    await audit(db, ctx.user, 'payment_edit', 'payment', ctx.params.id, { changes: changes.map(({ field, from, to }) => ({ field, from, to })) });
    const full = await db.query(`SELECT ${PAYMENT_COLUMNS} FROM payments p LEFT JOIN clients c ON c.code = p.client_code WHERE p.id = $1`, [ctx.params.id]);
    return { changes, old, payment: full.rows[0] };
  });
  if (!result.payment) return { payment: null, changed: [] };
  const p = result.payment;
  const branches = await allBranches();
  const branch = branches.length > 1 ? branches.find((x) => x.id === p.branch_id)?.name : undefined;
  background(messageText('paymentEdit', {
    mijoz: `${p.client_code}${p.client_name ? ` · ${p.client_name}` : ''}`, summa: som(Number(p.amount)), turi: METHOD_LABEL[p.method] || p.method,
    ozgarish: result.changes.map((c) => `${c.label}: ${c.from} → ${c.to}`).join('\n'),
    kim: branch ? `${ctx.user!.full_name} · ${branch}` : ctx.user!.full_name, vaqt: tashkentTime(p.paid_at),
  }).then((text) => notify(text, 'paymentEdit')));
  return { payment: p, changed: result.changes.map((c) => c.field) };
});

// ---------- reports ----------

route('GET', '/summary', 'reports.view', async (ctx) => {
  const { from, to } = parseRange(ctx.query, 0);
  const span = daysBetween(from, to) + 1;
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(span - 1));
  const [totals, previous, byWorker, byDayRows, recent] = await Promise.all([
    totalsFor(from, to, ctx.view),
    totalsFor(prevFrom, prevTo, ctx.view),
    query(
      `SELECT COALESCE(p.created_by::text, 'legacy:' || p.created_by_name) AS id,
              COALESCE(u.full_name, p.created_by_name) AS name,
              COALESCE(SUM(p.amount), 0)::bigint AS total,
              COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'cash'), 0)::bigint AS cash,
              COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'card'), 0)::bigint AS card,
              COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'yandex'), 0)::bigint AS yandex,
              COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'pochta'), 0)::bigint AS pochta,
              COUNT(*)::bigint AS count
         FROM payments p LEFT JOIN app_users u ON u.id = p.created_by
        WHERE p.voided_at IS NULL AND ${RANGE_SQL(1, 2)} AND ${inBranch('p.branch_id', 3)}
        GROUP BY 1, 2 ORDER BY total DESC`,
      [from, to, ctx.view],
    ),
    query(
      `SELECT (p.paid_at AT TIME ZONE '${TZ}')::date AS day,
              COALESCE(SUM(p.amount), 0)::bigint AS total,
              COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'cash'), 0)::bigint AS cash,
              COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'card'), 0)::bigint AS card,
              COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'yandex'), 0)::bigint AS yandex,
              COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'pochta'), 0)::bigint AS pochta,
              COUNT(*)::bigint AS count
         FROM payments p
        WHERE p.voided_at IS NULL AND ${RANGE_SQL(1, 2)} AND ${inBranch('p.branch_id', 3)}
        GROUP BY 1 ORDER BY 1`,
      [from, to, ctx.view],
    ),
    query(
      `SELECT ${PAYMENT_COLUMNS} FROM payments p LEFT JOIN clients c ON c.code = p.client_code
        WHERE p.voided_at IS NULL AND ${RANGE_SQL(1, 2)} AND ${inBranch('p.branch_id', 3)} ORDER BY p.paid_at DESC, p.created_at DESC LIMIT 8`,
      [from, to, ctx.view],
    ),
  ]);
  const byDayMap = new Map(byDayRows.map((r: any) => [r.day, r]));
  const byDay = [];
  if (span <= 400) {
    for (let d = from; d <= to; d = addDays(d, 1)) {
      byDay.push(byDayMap.get(d) || { day: d, total: 0, cash: 0, card: 0, yandex: 0, pochta: 0, count: 0 });
    }
  } else {
    byDay.push(...byDayRows);
  }
  return { from, to, previousRange: { from: prevFrom, to: prevTo }, totals, previous, byWorker, byDay, recent };
});

route('GET', '/periods', 'reports.view', async (ctx) => {
  const group = ctx.query.group === 'month' ? 'month' : 'week';
  const defaultDays = group === 'month' ? 365 : 7 * 12;
  const { from, to } = parseRange(ctx.query, defaultDays - 1);
  const rows = await query(
    `SELECT date_trunc('${group}', p.paid_at AT TIME ZONE '${TZ}')::date AS period,
            COALESCE(SUM(p.amount), 0)::bigint AS total,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'cash'), 0)::bigint AS cash,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'card'), 0)::bigint AS card,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'yandex'), 0)::bigint AS yandex,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'pochta'), 0)::bigint AS pochta,
            COUNT(*)::bigint AS count,
            COUNT(DISTINCT p.client_code)::bigint AS clients,
            COUNT(DISTINCT (p.paid_at AT TIME ZONE '${TZ}')::date)::bigint AS active_days
       FROM payments p
      WHERE p.voided_at IS NULL AND ${RANGE_SQL(1, 2)} AND ${inBranch('p.branch_id', 3)}
      GROUP BY 1 ORDER BY 1 DESC`,
    [from, to, ctx.view],
  );
  return { group, from, to, rows, totals: await totalsFor(from, to, ctx.view) };
});

// ---------- clients ----------

const CLIENT_SORTS: Record<string, string> = {
  active: 'count DESC, last_paid_at DESC NULLS LAST, c.code',
  most: 'total DESC, count DESC, c.code',
  least: 'total ASC, count ASC, c.code',
  recent: 'last_paid_at DESC NULLS LAST, c.code',
};

/** Throws 403 unless the person has at least one of these rights (the owner has them all). */
function needAny(ctx: { user?: AuthUser | null }, perms: Perm[], message = 'Sizda bu amal uchun ruxsat yoʻq') {
  if (!perms.some((p) => ctx.user?.permissions.includes(p))) throw new HttpError(403, message);
}

// The client list with each client's money: the Mijozlar page; the kassa and orders look one client up by ID.
route('GET', '/clients', 'user', async (ctx) => {
  needAny(ctx, ['clients.view']);
  const term = str(ctx.query.q, 60);
  const sort = CLIENT_SORTS[ctx.query.sort || ''] ? ctx.query.sort! : 'active';
  const limit = Math.min(Math.max(Number(ctx.query.limit) || 50, 1), 200);
  const offset = Math.max(Number(ctx.query.offset) || 0, 0);
  const params: unknown[] = [ctx.view];
  let where = '';
  if (term) {
    params.push(`%${term.replace(/[%_\\]/g, '\\$&')}%`);
    where = `WHERE c.code ILIKE $2 OR COALESCE(c.full_name, '') ILIKE $2 OR COALESCE(c.phone, '') ILIKE $2`;
  }
  const base = `
    SELECT c.code, c.full_name, c.phone,
           COALESCE(SUM(p.amount), 0)::bigint AS total,
           COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'cash'), 0)::bigint AS cash,
           COALESCE(SUM(p.amount) FILTER (WHERE p.method <> 'cash'), 0)::bigint AS card,
           COALESCE(SUM(p.amount) FILTER (WHERE p.method IN ('yandex', 'pochta')), 0)::bigint AS online,
           COUNT(p.id)::bigint AS count,
           MAX(p.paid_at) AS last_paid_at
      FROM clients c LEFT JOIN payments p ON p.client_code = c.code AND p.voided_at IS NULL AND ${inBranch('p.branch_id', 1)}
      ${where}
     GROUP BY c.code`;
  const exactFirst = term ? `(upper(c.code) = upper($${params.length + 1})) DESC, ` : '';
  const [items, summary] = await Promise.all([
    query(
      `${base} ORDER BY ${exactFirst}${CLIENT_SORTS[sort]} LIMIT ${limit} OFFSET ${offset}`,
      term ? [...params, term] : params,
    ),
    query(
      `SELECT COUNT(*)::bigint AS clients,
              COUNT(*) FILTER (WHERE last_paid_at >= NOW() - INTERVAL '30 days')::bigint AS active30,
              COALESCE(SUM(total), 0)::bigint AS total,
              COALESCE(SUM(cash), 0)::bigint AS cash,
              COALESCE(SUM(card), 0)::bigint AS card
         FROM (${base}) t`,
      params,
    ),
  ]);
  return { items, sort, limit, offset, ...summary[0] };
});

// Admin bulk import of an existing customer list: adds new IDs, fills in names/phones.
route('POST', '/clients/import', 'clients.edit', async (ctx) => {
  const rows = Array.isArray(ctx.body?.rows) ? ctx.body.rows : null;
  if (!rows || !rows.length) throw new HttpError(400, 'Fayldan mijozlar topilmadi');
  if (rows.length > 5000) throw new HttpError(400, 'Bir martada 5000 tadan ko‘p mijoz yuklab bo‘lmaydi');
  const errors: Array<{ row: number; error: string }> = [];
  const clean = new Map<string, { code: string; name: string; phone: string }>();
  rows.forEach((r: any, index: number) => {
    const code = str(r?.code, 40).replace(/\s+/g, '').toUpperCase();
    if (!code) return errors.push({ row: index + 1, error: 'ID yo‘q' });
    if (!/^[A-Z0-9-]{1,40}$/.test(code)) return errors.push({ row: index + 1, error: `ID noto‘g‘ri: ${code}` });
    clean.set(code, { code, name: str(r?.name, 80), phone: str(r?.phone, 30) });
  });
  if (!clean.size) return { status: 400, body: { error: 'Yaroqli mijoz topilmadi', errors: errors.slice(0, 50) } };
  const list = [...clean.values()];
  const result = await transaction(async (db) => {
    const inserted = await db.query(
      `INSERT INTO clients (code, full_name, phone)
       SELECT code, NULLIF(name, ''), NULLIF(phone, '') FROM jsonb_to_recordset($1::jsonb) AS x(code text, name text, phone text)
       ON CONFLICT (code) DO UPDATE SET
         full_name = COALESCE(EXCLUDED.full_name, clients.full_name),
         phone = COALESCE(EXCLUDED.phone, clients.phone),
         updated_at = CASE WHEN EXCLUDED.full_name IS DISTINCT FROM clients.full_name OR EXCLUDED.phone IS DISTINCT FROM clients.phone
                           THEN NOW() ELSE clients.updated_at END
       RETURNING (xmax = 0) AS created`,
      [JSON.stringify(list)],
    );
    const created = inserted.rows.filter((r) => r.created).length;
    const summary = { created, updated: inserted.rows.length - created, skipped: errors.length };
    await audit(db, ctx.user, 'client_import', 'client', null, summary);
    return summary;
  });
  return { ...result, errors: errors.slice(0, 50) };
});

route('GET', '/clients/:code', 'user', async (ctx) => {
  needAny(ctx, ['clients.view', 'payments.create', 'orders.manage', 'reports.view']);
  const code = ctx.params.code.toUpperCase();
  const clients = await query(`SELECT code, full_name, phone, created_at FROM clients WHERE code = $1`, [code]);
  if (!clients.length) throw new HttpError(404, 'Bunday ID bilan mijoz topilmadi');
  const [stats, payments] = await Promise.all([
    query(
      `SELECT COALESCE(SUM(amount), 0)::bigint AS total,
              COALESCE(SUM(amount) FILTER (WHERE method = 'cash'), 0)::bigint AS cash,
              COALESCE(SUM(amount) FILTER (WHERE method = 'card'), 0)::bigint AS card,
              COALESCE(SUM(amount) FILTER (WHERE method = 'yandex'), 0)::bigint AS yandex,
              COALESCE(SUM(amount) FILTER (WHERE method = 'pochta'), 0)::bigint AS pochta,
              COUNT(*)::bigint AS count, MIN(paid_at) AS first_paid_at, MAX(paid_at) AS last_paid_at
         FROM payments WHERE client_code = $1 AND voided_at IS NULL AND ${inBranch('branch_id', 2)}`,
      [code, ctx.view],
    ),
    query(
      `SELECT ${PAYMENT_COLUMNS} FROM payments p LEFT JOIN clients c ON c.code = p.client_code
        WHERE p.client_code = $1 AND ${inBranch('p.branch_id', 2)} ORDER BY p.paid_at DESC LIMIT 300`,
      [code, ctx.view],
    ),
  ]);
  return { client: clients[0], stats: stats[0], payments };
});

route('PATCH', '/clients/:code', 'clients.edit', async (ctx) => {
  const code = ctx.params.code.toUpperCase();
  const rows = await query(
    `UPDATE clients SET full_name = NULLIF($2, ''), phone = NULLIF($3, ''), updated_at = NOW()
      WHERE code = $1 RETURNING code, full_name, phone`,
    [code, str(ctx.body?.fullName, 80), str(ctx.body?.phone, 30)],
  );
  if (!rows.length) throw new HttpError(404, 'Mijoz topilmadi');
  await audit(null, ctx.user, 'client_update', 'client', code, rows[0]);
  return { client: rows[0] };
});

// ---------- filiallar ----------

// Every branch, and the ones this person may look at; the page shows a switcher when there is more than one.
route('GET', '/branches', 'user', async (ctx) => ({
  items: await allBranches(), mine: await branchesFor(ctx.user!), view: ctx.view,
}));

function branchName(value: unknown) {
  const name = str(value, 40);
  if (name.length < 2) throw new HttpError(400, 'Filial nomini yozing');
  return name;
}

route('POST', '/branches', 'owner', async (ctx) => {
  const name = branchName(ctx.body?.name);
  const rows = await transaction(async (db) => {
    await db.query('LOCK TABLE branches IN EXCLUSIVE MODE');
    const dup = await db.query(`SELECT 1 FROM branches WHERE lower(name) = lower($1)`, [name]);
    if (dup.rowCount) throw new HttpError(409, 'Bunday nomli filial bor');
    const count = await db.query(`SELECT COUNT(*)::int AS n FROM branches`);
    if (count.rows[0].n >= 20) throw new HttpError(400, 'Filiallar soni 20 tadan oshmaydi');
    const inserted = await db.query(
      `INSERT INTO branches (id, name) SELECT COALESCE(MAX(id), 0) + 1, $1 FROM branches RETURNING id::int, name`, [name],
    );
    await audit(db, ctx.user, 'branch_create', 'branch', String(inserted.rows[0].id), { name });
    return inserted.rows;
  });
  branchCache = null;
  return { status: 201, body: { branch: rows[0] } };
});

route('PATCH', '/branches/:id', 'owner', async (ctx) => {
  const id = Number(ctx.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 32000) throw new HttpError(404, 'Filial topilmadi');
  const name = branchName(ctx.body?.name);
  const dup = await query(`SELECT 1 FROM branches WHERE lower(name) = lower($1) AND id <> $2`, [name, id]);
  if (dup.length) throw new HttpError(409, 'Bunday nomli filial bor');
  const rows = await query(`UPDATE branches SET name = $2 WHERE id = $1 RETURNING id::int, name`, [id, name]);
  if (!rows.length) throw new HttpError(404, 'Filial topilmadi');
  await audit(null, ctx.user, 'branch_rename', 'branch', String(id), { name });
  branchCache = null;
  return { branch: rows[0] };
});

// ---------- staff (admin) ----------

route('GET', '/staff', 'staff.view', async (ctx) => {
  const { from, to } = parseRange(ctx.query, 0);
  const rows = await query(
    `SELECT u.id, u.username, u.full_name, u.role, u.permissions, u.branches, u.is_active, u.created_at, u.last_login_at,
            COALESCE(SUM(p.amount), 0)::bigint AS total,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'cash'), 0)::bigint AS cash,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'card'), 0)::bigint AS card,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'yandex'), 0)::bigint AS yandex,
            COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'pochta'), 0)::bigint AS pochta,
            COUNT(p.id)::bigint AS count
       FROM app_users u
       LEFT JOIN payments p ON p.created_by = u.id AND p.voided_at IS NULL AND ${RANGE_SQL(1, 2)} AND ${inBranch('p.branch_id', 3)}
      GROUP BY u.id
      ORDER BY u.is_active DESC, total DESC, u.full_name`,
    [from, to, ctx.view],
  );
  return { from, to, items: rows.map((u: any) => ({ ...u, permissions: permsOf(u.role, u.permissions) })) };
});

function parsePermissions(value: unknown): Perm[] {
  if (!Array.isArray(value)) throw new HttpError(400, 'Ruxsatlar roʻyxati notoʻgʻri');
  const given = upgrade(value.filter((p): p is string => typeof p === 'string'));
  return PERMISSIONS.filter((p) => given.includes(p));
}

const parseRole = (value: unknown): Role => (value === 'owner' || value === 'admin' ? value : 'worker');

/** Which branches a person sees: null = every one. Someone limited to some can hand out only those. */
async function parseBranches(value: unknown, actor: AuthUser): Promise<number[] | null> {
  const all = (await allBranches()).map((b) => b.id);
  let ids = Array.isArray(value) ? [...new Set(value.map(Number))].filter((id) => all.includes(id)).sort((a, b) => a - b) : [];
  if (ids.length === all.length) ids = [];
  const mine = actor.role === 'owner' ? null : actor.branches?.length ? actor.branches : null;
  if (mine) {
    if (!ids.length) return [...mine];
    if (ids.some((id) => !mine.includes(id))) throw new HttpError(403, 'Oʻzingizga ochilmagan filialni bera olmaysiz');
  }
  return ids.length ? ids : null;
}

// Only the owner manages admins and owners. Anyone else with staff.manage looks after workers
// and can hand out only the rights they have themselves.
function checkStaffChange(actor: AuthUser, roles: string[], permissions: Perm[] | null) {
  if (actor.role === 'owner') return;
  if (roles.some((r) => r !== 'worker')) throw new HttpError(403, 'Admin va Egani faqat Ega boshqaradi');
  const extra = (permissions ?? WORKER_DEFAULT).filter((p) => !actor.permissions.includes(p));
  if (extra.length) throw new HttpError(403, 'Oʻzingizda yoʻq ruxsatni boshqaga bera olmaysiz');
}

route('POST', '/staff', 'staff.manage', async (ctx) => {
  const username = normalizeUsername(ctx.body?.username);
  const fullName = str(ctx.body?.fullName, 80);
  if (fullName.length < 2) throw new HttpError(400, 'Xodim ismini kiriting');
  const role = parseRole(ctx.body?.role);
  const permissions = role !== 'owner' && ctx.body?.permissions !== undefined ? parsePermissions(ctx.body.permissions) : null;
  checkStaffChange(ctx.user!, [role], role === 'worker' ? permissions : null);
  const passwordHash = await hashPassword(validatePassword(ctx.body?.password));
  const exists = await query(`SELECT 1 FROM app_users WHERE username = $1`, [username]);
  if (exists.length) throw new HttpError(409, 'Bu login band. Boshqa login tanlang');
  const branches = role === 'owner' ? null : await parseBranches(ctx.body?.branches, ctx.user!);
  const rows = await query(
    `INSERT INTO app_users (username, full_name, role, password_hash, permissions, branches) VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, username, full_name, role, branches, is_active, created_at`,
    [username, fullName, role, passwordHash, permissions, branches],
  );
  await audit(null, ctx.user, 'staff_create', 'user', rows[0].id, { username, role, permissions, branches });
  return { status: 201, body: { staff: rows[0] } };
});

route('PATCH', '/staff/:id', 'staff.manage', async (ctx) => {
  const id = ctx.params.id;
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(404, 'Xodim topilmadi');
  const b = ctx.body || {};
  return transaction(async (db) => {
    const current = await db.query(`SELECT id, role, is_active FROM app_users WHERE id = $1 FOR UPDATE`, [id]);
    if (!current.rowCount) throw new HttpError(404, 'Xodim topilmadi');
    const role = b.role !== undefined ? parseRole(b.role) : current.rows[0].role;
    const permissions = b.permissions !== undefined ? parsePermissions(b.permissions) : null;
    checkStaffChange(ctx.user!, [current.rows[0].role, role], b.permissions !== undefined ? permissions : []);
    const sets: string[] = [];
    const params: unknown[] = [id];
    const set = (column: string, value: unknown) => { params.push(value); sets.push(`${column} = $${params.length}`); };
    if (b.fullName !== undefined) {
      const fullName = str(b.fullName, 80);
      if (fullName.length < 2) throw new HttpError(400, 'Ism kamida 2 harf bo‘lsin');
      set('full_name', fullName);
    }
    const demoting = role !== current.rows[0].role;
    const deactivating = b.isActive === false && current.rows[0].is_active;
    if ((demoting || deactivating) && id === ctx.user!.id) {
      throw new HttpError(400, 'O‘z akkauntingizning rolini yoki faolligini o‘zgartira olmaysiz');
    }
    if ((demoting || deactivating) && current.rows[0].role === 'owner') {
      const owners = await db.query(`SELECT COUNT(*)::int AS n FROM app_users WHERE role = 'owner' AND is_active`);
      if (owners.rows[0].n <= 1) throw new HttpError(400, 'Tizimda kamida bitta faol Ega qolishi kerak');
    }
    if (b.role !== undefined) set('role', role);
    if (b.isActive !== undefined) set('is_active', Boolean(b.isActive));
    // A new role starts from that role's defaults unless rights were sent with it; the owner's are never stored.
    if (role === 'owner') {
      if (demoting) set('permissions', null);
    } else if (b.permissions !== undefined) set('permissions', permissions);
    else if (demoting) set('permissions', null);
    if (b.password !== undefined) set('password_hash', await hashPassword(validatePassword(b.password)));
    if (role === 'owner') {
      if (demoting || b.branches !== undefined) set('branches', null);
    } else if (b.branches !== undefined) set('branches', await parseBranches(b.branches, ctx.user!));
    if (!sets.length) throw new HttpError(400, 'O‘zgartirish yo‘q');
    sets.push('updated_at = NOW()');
    const rows = await db.query(
      `UPDATE app_users SET ${sets.join(', ')} WHERE id = $1
       RETURNING id, username, full_name, role, permissions, branches, is_active, created_at, last_login_at`,
      params,
    );
    // Deactivation or password reset signs the person out everywhere.
    if (b.isActive === false || b.password !== undefined) await db.query(`DELETE FROM app_sessions WHERE user_id = $1`, [id]);
    await audit(db, ctx.user, 'staff_update', 'user', id, {
      fullName: b.fullName, role: b.role, isActive: b.isActive, passwordReset: b.password !== undefined,
      permissions: b.permissions, branches: b.branches,
    });
    const staff = rows.rows[0];
    return { staff: { ...staff, permissions: permsOf(staff.role, staff.permissions) } };
  });
});

route('GET', '/audit', 'admin', async () => {
  const rows = await query(`SELECT id, at, user_name, action, entity, entity_id, details FROM audit_log ORDER BY at DESC LIMIT 200`);
  return { items: rows };
});

route('GET', '/system', 'admin', async () => {
  const [meta, counts] = await Promise.all([
    query(`SELECT key, value, updated_at FROM app_meta`),
    query(`SELECT (SELECT COUNT(*) FROM payments)::bigint AS payments,
                  (SELECT COUNT(*) FROM payments WHERE voided_at IS NOT NULL)::bigint AS voided,
                  (SELECT COUNT(*) FROM clients)::bigint AS clients,
                  (SELECT COUNT(*) FROM app_users)::bigint AS users,
                  (SELECT COUNT(*) FROM legacy_import)::bigint AS legacy_records`),
  ]);
  // The Telegram bot token stays on the server.
  return { meta: Object.fromEntries(meta.filter((m: any) => !String(m.key).startsWith('telegram')).map((m: any) => [m.key, m.value])), counts: counts[0] };
});

// Owner only: start the kassa afresh. Every payment, expense, balance correction, order, receipt, attendance
// mark and the activity log are removed; staff accounts, sessions and settings (office place, Telegram) stay.
// The client list goes too only when asked. The page downloads a backup first. Settings in app_meta keep the
// old-data import from running again, so nothing comes back on the next start.
const RESET_TABLES = ['orders', 'receipts', 'payments', 'expenses', 'balance_adjustments', 'attendance', 'audit_log', 'legacy_import', 'delivery_stops', 'deliveries'];

route('POST', '/system/reset', 'owner', async (ctx) => {
  if (ctx.body?.confirm !== 'TOZALASH') throw new HttpError(400, 'Tasdiqlash uchun TOZALASH deb yozing');
  const tables = ctx.body?.clients === true ? [...RESET_TABLES, 'clients'] : RESET_TABLES;
  const counts = await transaction(async (db) => {
    const counted: Record<string, number> = {};
    for (const t of tables) counted[t] = Number((await db.query(`SELECT COUNT(*)::bigint AS n FROM ${t}`)).rows[0].n);
    // TRUNCATE skips the row triggers that keep single payments from being deleted; listing every table
    // together (no CASCADE) makes it fail rather than reach into any table not named here.
    await db.query(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY`);
    await db.query(`DELETE FROM app_meta WHERE key = 'daily_report'`);
    reportSentOn = null;
    await audit(db, ctx.user, 'data_reset', 'system', null, counted);
    return counted;
  });
  return { ok: true, counts };
});

// ---------- kassa balance, expenses (admin) ----------

const EXPENSE_CATEGORIES = ['tovar', 'paket', 'yetkazish', 'yoqilgi', 'ijara', 'oylik', 'kommunal', 'inkassa', 'tovar_olib_kelish', 'togamga', 'arofat', 'boshqa'];
// Yandex and Pochta money lands on the card, so the balance has two accounts: 1-kassa (naqd) and
// 2-kassa (karta). Each person sees only the kassas the owner opened for them.
const SOURCES = ['cash', 'card'];
const ACCOUNT_SQL = (col: string) => `(CASE WHEN ${col} = 'cash' THEN 'cash' ELSE 'card' END)`;

/** A second right a kassa action needs on top of seeing the kassa. */
function need(user: AuthUser, perm: Perm) {
  if (!user.permissions.includes(perm)) throw new HttpError(403, 'Sizda bu amal uchun ruxsat yoʻq');
}

function allowedSource(user: AuthUser, source: unknown, errors?: Record<string, string>) {
  if (!SOURCES.includes(source as string) || kassaSources(user.permissions).includes(source as 'cash' | 'card')) return;
  const msg = `${source === 'cash' ? '1-kassa (naqd)' : '2-kassa (karta)'} sizga ochilmagan`;
  if (errors) errors.source = msg;
  else throw new HttpError(403, msg);
}

function parseAt(value: unknown, errors: Record<string, string>): string | null {
  if (!value) return null;
  const t = Date.parse(String(value));
  if (!Number.isFinite(t)) { errors.at = 'Sana noto‘g‘ri'; return null; }
  if (t > Date.now() + 5 * 60_000) { errors.at = 'Kelajakdagi sana kiritib bo‘lmaydi'; return null; }
  return new Date(t).toISOString();
}

// Every money movement per source: income (payments), expenses, signed adjustments.
const LEDGER_SQL = `
  SELECT CASE WHEN method = 'cash' THEN 'cash' ELSE 'card' END AS source, method,
         amount AS income, 0::bigint AS expense, 0::bigint AS adjustment, paid_at AS at, branch_id FROM payments WHERE voided_at IS NULL
  UNION ALL SELECT source, NULL, 0, amount, 0, spent_at, branch_id FROM expenses WHERE voided_at IS NULL
  UNION ALL SELECT CASE WHEN source = 'cash' THEN 'cash' ELSE 'card' END, NULL, 0, 0, amount, at, branch_id FROM balance_adjustments`;

route('GET', '/balance', 'kassa', async (ctx) => {
  const date = ctx.query.date && DATE_RE.test(ctx.query.date) ? ctx.query.date : todayTashkent();
  const allowed = kassaSources(ctx.user!.permissions);
  const start = `($1::date)::timestamp AT TIME ZONE '${TZ}'`;
  const end = `($1::date + 1)::timestamp AT TIME ZONE '${TZ}'`;
  const [rows, expenses, adjustments, recent] = await Promise.all([
    query(
      `SELECT source,
              COALESCE(SUM(income - expense + adjustment) FILTER (WHERE at < ${start}), 0)::bigint AS opening,
              COALESCE(SUM(income) FILTER (WHERE at >= ${start} AND at < ${end}), 0)::bigint AS income,
              COALESCE(SUM(income) FILTER (WHERE method = 'yandex' AND at >= ${start} AND at < ${end}), 0)::bigint AS income_yandex,
              COALESCE(SUM(income) FILTER (WHERE method = 'pochta' AND at >= ${start} AND at < ${end}), 0)::bigint AS income_pochta,
              COALESCE(SUM(expense) FILTER (WHERE at >= ${start} AND at < ${end}), 0)::bigint AS expense,
              COALESCE(SUM(adjustment) FILTER (WHERE at >= ${start} AND at < ${end}), 0)::bigint AS adjustment,
              COALESCE(SUM(income - expense + adjustment) FILTER (WHERE at < ${end}), 0)::bigint AS closing,
              COALESCE(SUM(income - expense + adjustment), 0)::bigint AS current
         FROM (${LEDGER_SQL}) l WHERE source = ANY($2::text[]) AND ${inBranch('branch_id', 3)} GROUP BY source`,
      [date, allowed, ctx.view],
    ),
    query(
      `SELECT id, amount, source, category, note, spent_at, created_by_name, voided_at, voided_by_name, void_reason, edited_at, edited_by_name
         FROM expenses WHERE spent_at >= ${start} AND spent_at < ${end} AND source = ANY($2::text[]) AND ${inBranch('branch_id', 3)} ORDER BY spent_at DESC`,
      [date, allowed, ctx.view],
    ),
    query(
      `SELECT id, amount, source, note, at, created_by_name FROM balance_adjustments
        WHERE at >= ${start} AND at < ${end} AND ${ACCOUNT_SQL('source')} = ANY($2::text[]) AND ${inBranch('branch_id', 3)} ORDER BY at DESC`,
      [date, allowed, ctx.view],
    ),
    query(
      `SELECT (at AT TIME ZONE '${TZ}')::date AS day,
              COALESCE(SUM(income), 0)::bigint AS income,
              COALESCE(SUM(income) FILTER (WHERE source = 'cash'), 0)::bigint AS cash_income,
              COALESCE(SUM(income) FILTER (WHERE source = 'card' AND method = 'card'), 0)::bigint AS card_income,
              COALESCE(SUM(income) FILTER (WHERE method = 'yandex'), 0)::bigint AS yandex_income,
              COALESCE(SUM(income) FILTER (WHERE method = 'pochta'), 0)::bigint AS pochta_income,
              COALESCE(SUM(expense), 0)::bigint AS expense,
              COALESCE(SUM(expense) FILTER (WHERE source = 'cash'), 0)::bigint AS cash_expense,
              COALESCE(SUM(expense) FILTER (WHERE source = 'card'), 0)::bigint AS card_expense
         FROM (${LEDGER_SQL}) l
        WHERE at >= ($1::date - 13)::timestamp AT TIME ZONE '${TZ}' AND at < ${end} AND source = ANY($2::text[]) AND ${inBranch('branch_id', 3)}
        GROUP BY 1 ORDER BY 1 DESC`,
      [date, allowed, ctx.view],
    ),
  ]);
  const zero = { opening: 0, income: 0, income_yandex: 0, income_pochta: 0, expense: 0, adjustment: 0, closing: 0, current: 0 };
  const bySource = Object.fromEntries(allowed.map((src) => [src, { ...zero, ...(rows.find((r: any) => r.source === src) || {}), source: src }]));
  const recentMap = new Map(recent.map((r: any) => [r.day, r]));
  const days = [];
  for (let i = 0; i < 14; i++) {
    const day = addDays(date, -i);
    days.push(recentMap.get(day) || { day, income: 0, cash_income: 0, card_income: 0, yandex_income: 0, pochta_income: 0, expense: 0, cash_expense: 0, card_expense: 0 });
  }
  return { date, sources: allowed.map((src) => bySource[src]), expenses, adjustments, recent: days };
});

// One month of the kassa, day by day per account, for the monthly Excel book: what was there at the
// start of each day, what came in, what went out (with every expense and its reason) and what was left.
route('GET', '/balance/month', 'kassa', async (ctx) => {
  const today = todayTashkent();
  let first: string, last: string;
  if (DATE_RE.test(ctx.query.from || '') && DATE_RE.test(ctx.query.to || '')) {
    // Any span of days (e.g. from one cash hand-over to the next), at most a year, never past today.
    last = ctx.query.to! < today ? ctx.query.to! : today;
    first = ctx.query.from! <= last ? ctx.query.from! : last;
    if (first < addDays(last, -365)) first = addDays(last, -365);
  } else {
    const month = /^\d{4}-\d{2}$/.test(ctx.query.month || '') ? ctx.query.month! : today.slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    first = `${month}-01`;
    last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    if (last > today) last = today < first ? first : today;
  }
  return balanceMonth(first, last, ctx.view, kassaSources(ctx.user!.permissions));
});

// ---------- monitoring: every income and expense in one place ----------

// One row per money movement: income (payments), expenses and balance corrections. Voided ones are left out.
const OPS_SQL = `
  SELECT p.id::text AS id, 'income' AS kind, ${ACCOUNT_SQL('p.method')} AS source, p.method, NULL::text AS category, p.amount::bigint AS amount,
         p.paid_at AS at, p.client_code, COALESCE(p.client_name, c.full_name) AS client_name, p.note, p.created_by_name AS by_name,
         p.trips, p.branch_id::int AS branch_id
    FROM payments p LEFT JOIN clients c ON c.code = p.client_code WHERE p.voided_at IS NULL
  UNION ALL
  SELECT e.id::text, 'expense', e.source, NULL, e.category, e.amount::bigint, e.spent_at, NULL, NULL, e.note, e.created_by_name, NULL, e.branch_id::int
    FROM expenses e WHERE e.voided_at IS NULL
  UNION ALL
  SELECT a.id::text, 'adjust', ${ACCOUNT_SQL('a.source')}, a.source, NULL, a.amount::bigint, a.at, NULL, NULL, a.note, a.created_by_name, NULL, a.branch_id::int
    FROM balance_adjustments a`;

route('GET', '/monitoring', 'kassa', async (ctx) => {
  // It lists every payment with its client, so it also needs the reports right, not only a kassa.
  need(ctx.user!, 'reports.view');
  const q = ctx.query;
  const { from, to } = parseRange(q, 0);
  const span = daysBetween(from, to) + 1;
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(span - 1));
  const allowed = kassaSources(ctx.user!.permissions);
  const sources = SOURCES.includes(q.source as string) ? allowed.filter((s) => s === q.source) : allowed;
  const kind = ['income', 'expense', 'adjust'].includes(q.kind as string) ? q.kind! : null;
  const cat = EXPENSE_CATEGORIES.includes(q.cat as string) || METHODS.includes(q.cat as string) ? q.cat! : null;

  // Shared filters: period, kassa, branch, search. $1 from, $2 to, $3 sources, $4 branches, $5 search.
  const params: unknown[] = [from, to, sources, ctx.view];
  const base = [
    `o.at >= ($1::date)::timestamp AT TIME ZONE '${TZ}'`, `o.at < ($2::date + 1)::timestamp AT TIME ZONE '${TZ}'`,
    'o.source = ANY($3::text[])', inBranch('o.branch_id', 4),
  ];
  const text = String(q.q || '').trim().slice(0, 60);
  if (text) {
    params.push(`%${text.replace(/[%_\\]/g, '\\$&')}%`);
    base.push(`(COALESCE(o.client_code, '') ILIKE $5 OR COALESCE(o.client_name, '') ILIKE $5 OR COALESCE(o.note, '') ILIKE $5 OR o.by_name ILIKE $5)`);
  }
  // The list and its day totals also follow the type and the category picked.
  const list = [...base];
  if (kind) list.push(`o.kind = '${kind}'`);
  if (cat) list.push(EXPENSE_CATEGORIES.includes(cat) ? `o.kind = 'expense' AND o.category = '${cat}'` : `o.kind = 'income' AND o.method = '${cat}'`);
  const baseSql = base.join(' AND ');
  const listSql = list.join(' AND ');
  const limit = Math.min(Math.max(Number(q.limit) || 60, 1), 500);
  const offset = Math.max(Number(q.offset) || 0, 0);
  const prevParams = [prevFrom, prevTo, ...params.slice(2)];

  const totalsQuery = (where: string, args: unknown[]) => query(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE kind = 'income'), 0)::bigint AS income,
            COALESCE(SUM(amount) FILTER (WHERE kind = 'expense'), 0)::bigint AS expense,
            COALESCE(SUM(amount) FILTER (WHERE kind = 'adjust'), 0)::bigint AS adjust,
            COUNT(*) FILTER (WHERE kind = 'income')::int AS income_count,
            COUNT(*) FILTER (WHERE kind = 'expense')::int AS expense_count
       FROM (${OPS_SQL}) o WHERE ${where}`,
    args,
  );
  const [totals, previous, groups, days, items, count] = await Promise.all([
    totalsQuery(baseSql, params),
    totalsQuery(baseSql, prevParams),
    query(
      `SELECT kind, CASE WHEN kind = 'expense' THEN category ELSE method END AS key,
              COALESCE(SUM(amount), 0)::bigint AS amount, COUNT(*)::int AS count
         FROM (${OPS_SQL}) o WHERE ${baseSql} AND kind IN ('income', 'expense') GROUP BY 1, 2 ORDER BY amount DESC`,
      params,
    ),
    query(
      `SELECT (o.at AT TIME ZONE '${TZ}')::date::text AS day,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'income'), 0)::bigint AS income,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'expense'), 0)::bigint AS expense,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'adjust'), 0)::bigint AS adjust,
              COUNT(*)::int AS count
         FROM (${OPS_SQL}) o WHERE ${listSql} GROUP BY 1 ORDER BY 1 DESC`,
      params,
    ),
    query(`SELECT o.* FROM (${OPS_SQL}) o WHERE ${listSql} ORDER BY o.at DESC, o.id LIMIT ${limit} OFFSET ${offset}`, params),
    query(`SELECT COUNT(*)::int AS n FROM (${OPS_SQL}) o WHERE ${listSql}`, params),
  ]);
  return {
    from, to, previousRange: { from: prevFrom, to: prevTo }, sources,
    totals: totals[0], previous: previous[0],
    income: groups.filter((g: any) => g.kind === 'income').map(({ key, amount, count: n }: any) => ({ key, amount, count: n })),
    expense: groups.filter((g: any) => g.kind === 'expense').map(({ key, amount, count: n }: any) => ({ key, amount, count: n })),
    days, items, count: count[0].n, limit, offset,
  };
});

async function balanceMonth(first: string, last: string, view: number[], sources: Array<'cash' | 'card'> = ['cash', 'card']) {
  const next = addDays(last, 1);
  const start = `($1::date)::timestamp AT TIME ZONE '${TZ}'`;
  const end = `($2::date)::timestamp AT TIME ZONE '${TZ}'`;
  const [opening, days, expenses, adjustments] = await Promise.all([
    query(`SELECT source, COALESCE(SUM(income - expense + adjustment), 0)::bigint AS amount FROM (${LEDGER_SQL}) l WHERE at < ${start} AND source = ANY($2::text[]) AND ${inBranch('branch_id', 3)} GROUP BY source`, [first, sources, view]),
    query(
      `SELECT (at AT TIME ZONE '${TZ}')::date::text AS day, source,
              COALESCE(SUM(income), 0)::bigint AS income, COALESCE(SUM(expense), 0)::bigint AS expense,
              COALESCE(SUM(adjustment), 0)::bigint AS adjustment
         FROM (${LEDGER_SQL}) l WHERE at >= ${start} AND at < ${end} AND source = ANY($3::text[]) AND ${inBranch('branch_id', 4)} GROUP BY 1, 2`,
      [first, next, sources, view],
    ),
    query(
      `SELECT id, amount, source, category, note, spent_at, created_by_name FROM expenses
        WHERE voided_at IS NULL AND spent_at >= ${start} AND spent_at < ${end} AND source = ANY($3::text[]) AND ${inBranch('branch_id', 4)} ORDER BY spent_at`,
      [first, next, sources, view],
    ),
    query(
      `SELECT id, amount, source, note, at, created_by_name FROM balance_adjustments
        WHERE at >= ${start} AND at < ${end} AND ${ACCOUNT_SQL('source')} = ANY($3::text[]) AND ${inBranch('branch_id', 4)} ORDER BY at`,
      [first, next, sources, view],
    ),
  ]);
  const open = Object.fromEntries(sources.map((src) => [src, Number(opening.find((r: any) => r.source === src)?.amount || 0)]));
  return { first, last, opening: open, sources, days, expenses, adjustments };
}

// Admin import of a cash book (kassa daftari): expenses, plus an optional opening balance per
// account. An expense matching one already recorded (same day, account, category and amount) is
// skipped; the opening balance becomes the one adjustment that makes the balance at the start of
// that day equal the given amount, so re-uploading the same file changes nothing.
route('POST', '/expenses/import', 'kassa', async (ctx) => {
  need(ctx.user!, 'kassa.import');
  const rows = Array.isArray(ctx.body?.rows) ? ctx.body.rows : null;
  const dryRun = ctx.body?.dryRun === true;
  if (!rows || !rows.length) throw new HttpError(400, 'Fayldan maʼlumot topilmadi');
  if (rows.length > 2000) throw new HttpError(400, 'Bir martada 2000 tadan koʻp qator yuklab boʻlmaydi');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
  const errors: Array<{ row: number; error: string }> = [];
  // row: the line's place in the request, so the preview can be corrected line by line before saving.
  const expenses: Array<{ date: string; source: string; category: string; amount: number; note: string; key: string; row: number }> = [];
  const openings = new Map<string, { date: string; source: string; amount: number }>();
  rows.forEach((r: any, index: number) => {
    const row = index + 1;
    const date = str(r?.date, 10);
    const source = str(r?.source, 10);
    const amount = Number(r?.amount);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return errors.push({ row, error: 'Sana notoʻgʻri' });
    if (date > today) return errors.push({ row, error: 'Kelajakdagi sana' });
    if (!SOURCES.includes(source)) return errors.push({ row, error: 'Hisob notoʻgʻri' });
    if (!kassaSources(ctx.user!.permissions).includes(source as 'cash' | 'card')) return errors.push({ row, error: `${source === 'cash' ? '1-kassa' : '2-kassa'} sizga ochilmagan` });
    if (!Number.isInteger(amount) || Math.abs(amount) > 100_000_000_000) return errors.push({ row, error: 'Summa notoʻgʻri' });
    if (r?.kind === 'opening') {
      if (openings.has(source)) return errors.push({ row, error: 'Bu hisob uchun boshlangʻich qoldiq ikki marta yozilgan' });
      return void openings.set(source, { date, source, amount });
    }
    const category = str(r?.category, 20);
    const note = str(r?.note, 300);
    if (amount <= 0) return errors.push({ row, error: 'Summa notoʻgʻri' });
    if (!EXPENSE_CATEGORIES.includes(category)) return errors.push({ row, error: 'Toifa notoʻgʻri' });
    if (category === 'boshqa' && note.length < 3) return errors.push({ row, error: '“Boshqa” uchun izoh kerak' });
    expenses.push({ date, source, category, amount, note, key: `${date}|${source}|${category}|${amount}`, row: index });
  });
  if (!expenses.length && !openings.size) return { status: 400, body: { error: 'Yaroqli qator topilmadi', errors: errors.slice(0, 50) } };
  const branchId = ctx.branch();

  return transaction(async (db) => {
    let toAdd: typeof expenses = [];
    if (expenses.length) {
      const dates = expenses.map((r) => r.date).sort();
      const existing = await db.query(
        `SELECT to_char(spent_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') || '|' || source || '|' || category || '|' || amount AS key, COUNT(*)::int AS n
           FROM expenses
          WHERE voided_at IS NULL AND branch_id = $3
            AND spent_at >= ($1::date)::timestamp AT TIME ZONE '${TZ}' AND spent_at < ($2::date + 1)::timestamp AT TIME ZONE '${TZ}'
          GROUP BY 1`,
        [dates[0], dates[dates.length - 1], branchId],
      );
      const have = new Map<string, number>(existing.rows.map((r) => [r.key, r.n]));
      const seen = new Map<string, number>();
      toAdd = expenses.filter((r) => {
        const n = (seen.get(r.key) || 0) + 1;
        seen.set(r.key, n);
        return n > (have.get(r.key) || 0);
      });
    }
    // Opening balances: the adjustment is placed one second before the day starts.
    const opening: Array<{ source: string; date: string; target: number; before: number; adjustment: number }> = [];
    for (const o of openings.values()) {
      const bal = await db.query(
        `SELECT COALESCE(SUM(income - expense + adjustment), 0)::bigint AS balance
           FROM (${LEDGER_SQL}) l WHERE source = $1 AND branch_id = $3 AND at < ($2::date)::timestamp AT TIME ZONE '${TZ}'`,
        [o.source, o.date, branchId],
      );
      const before = Number(bal.rows[0].balance);
      opening.push({ source: o.source, date: o.date, target: o.amount, before, adjustment: o.amount - before });
    }
    const summary = {
      dryRun,
      adding: { count: toAdd.length, total: toAdd.reduce((s, r) => s + r.amount, 0), items: toAdd.map(({ key: _k, ...r }) => r) },
      alreadyRecorded: expenses.length - toAdd.length, invalid: errors.length, opening, errors: errors.slice(0, 50),
    };
    if (dryRun) return summary;

    // A second apart, so a day's expenses keep the order they had in the file.
    for (const [i, r] of toAdd.entries()) {
      await db.query(
        `INSERT INTO expenses (amount, source, category, note, spent_at, created_by, created_by_name, branch_id)
         VALUES ($1, $2, $3, NULLIF($4, ''), ($5::date + time '12:00' + make_interval(secs => $8)) AT TIME ZONE '${TZ}', $6, $7, $9)`,
        [r.amount, r.source, r.category, r.note, r.date, ctx.user!.id, ctx.user!.full_name, i, branchId],
      );
    }
    for (const o of opening) {
      if (!o.adjustment) continue;
      await db.query(
        `INSERT INTO balance_adjustments (source, amount, note, at, created_by, created_by_name, branch_id)
         VALUES ($1, $2, $3, ($4::date)::timestamp AT TIME ZONE '${TZ}' - interval '1 second', $5, $6, $7)`,
        [o.source, o.adjustment, `Boshlangʻich qoldiq: ${o.target} soʻm (kassa daftaridan)`, o.date, ctx.user!.id, ctx.user!.full_name, branchId],
      );
    }
    await audit(db, ctx.user, 'expense_import', 'expense', null, { added: toAdd.length, total: summary.adding.total, opening });
    return summary;
  });
});

route('POST', '/expenses', 'kassa', async (ctx) => {
  need(ctx.user!, 'expenses.create');
  const b = ctx.body || {};
  const errors: Record<string, string> = {};
  const amount = Number(b.amount);
  if (!Number.isInteger(amount) || amount <= 0) errors.amount = 'Summa musbat butun son bo‘lishi kerak';
  else if (amount > 10_000_000_000) errors.amount = 'Summa juda katta';
  if (b.source !== 'cash' && b.source !== 'card') errors.source = 'Qaysi hisobdan to‘langanini tanlang';
  else allowedSource(ctx.user!, b.source, errors);
  if (!EXPENSE_CATEGORIES.includes(b.category)) errors.category = 'Toifani tanlang';
  const note = str(b.note, 300);
  if (b.category === 'boshqa' && note.length < 3) errors.note = '“Boshqa” uchun izoh yozing';
  const at = parseAt(b.spentAt, errors);
  if (Object.keys(errors).length) return { status: 400, body: { error: 'Ma’lumotlarni tekshiring', fields: errors } };
  const branchId = ctx.branch();
  const expense = await transaction(async (db) => {
    const inserted = await db.query(
      `INSERT INTO expenses (amount, source, category, note, spent_at, created_by, created_by_name, branch_id)
       VALUES ($1, $2, $3, NULLIF($4, ''), COALESCE($5::timestamptz, NOW()), $6, $7, $8)
       RETURNING id, amount, source, category, note, spent_at, created_by_name, voided_at`,
      [amount, b.source, b.category, note, at, ctx.user!.id, ctx.user!.full_name, branchId],
    );
    await audit(db, ctx.user, 'expense_create', 'expense', inserted.rows[0].id, { amount, source: b.source, category: b.category });
    return inserted.rows[0];
  });
  background(messageText('expense', {
    turkum: EXPENSE_LABELS[expense.category] ?? expense.category, summa: som(expense.amount),
    kassa: expense.source === 'card' ? '2-kassa (karta)' : '1-kassa (naqd)', kim: ctx.user!.full_name,
    vaqt: tashkentTime(expense.spent_at), izoh: expense.note,
  }).then((text) => notify(text, 'expense')));
  return { status: 201, body: { expense } };
});

route('POST', '/expenses/:id/void', 'kassa', async (ctx) => {
  need(ctx.user!, 'expenses.void');
  const reason = str(ctx.body?.reason, 300);
  if (reason.length < 3) throw new HttpError(400, 'Bekor qilish sababini yozing');
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Rasxod topilmadi');
  const expense = await transaction(async (db) => {
    const updated = await db.query(
      `UPDATE expenses SET voided_at = NOW(), voided_by_name = $2, void_reason = $3
        WHERE id = $1 AND voided_at IS NULL AND source = ANY($4::text[]) AND ${inBranch('branch_id', 5)} RETURNING id, amount, source, category`,
      [ctx.params.id, ctx.user!.full_name, reason, kassaSources(ctx.user!.permissions), ctx.view],
    );
    if (!updated.rowCount) throw new HttpError(404, 'Rasxod topilmadi yoki allaqachon bekor qilingan');
    await audit(db, ctx.user, 'expense_void', 'expense', ctx.params.id, { ...updated.rows[0], reason });
    return updated.rows[0];
  });
  background(messageText('expenseVoid', {
    turkum: EXPENSE_LABELS[expense.category] ?? expense.category, summa: som(expense.amount),
    kassa: expense.source === 'card' ? '2-kassa (karta)' : '1-kassa (naqd)', kim: ctx.user!.full_name, sabab: reason,
  }).then((text) => notify(text, 'expenseVoid')));
  return { expense };
});

/**
 * Fixes an expense written wrong (sum, which kassa, category, note) instead of cancelling and writing it again.
 * Balances are worked out from the expenses, so both kassas follow at once. Whoever may cancel an expense may edit it,
 * and only in the kassas opened to them (the old one and the new one).
 */
route('PATCH', '/expenses/:id', 'kassa', async (ctx) => {
  need(ctx.user!, 'expenses.void');
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Rasxod topilmadi');
  const b = ctx.body || {};
  const errors: Record<string, string> = {};
  const next: { amount?: number; source?: 'cash' | 'card'; category?: string; note?: string } = {};
  if (b.amount !== undefined) {
    const amount = Number(b.amount);
    if (!Number.isInteger(amount) || amount <= 0) errors.amount = 'Summa musbat butun son bo‘lishi kerak';
    else if (amount > 10_000_000_000) errors.amount = 'Summa juda katta';
    else next.amount = amount;
  }
  if (b.source !== undefined) {
    if (b.source !== 'cash' && b.source !== 'card') errors.source = 'Qaysi hisobdan to‘langanini tanlang';
    else { allowedSource(ctx.user!, b.source, errors); next.source = b.source; }
  }
  if (b.category !== undefined) {
    if (!EXPENSE_CATEGORIES.includes(b.category)) errors.category = 'Toifani tanlang';
    else next.category = b.category;
  }
  if (b.note !== undefined) next.note = str(b.note, 300);
  if (Object.keys(errors).length) return { status: 400, body: { error: 'Ma’lumotlarni tekshiring', fields: errors } };

  const kassaName = (s: string) => (s === 'card' ? '2-kassa (karta)' : '1-kassa (naqd)');
  const result = await transaction(async (db) => {
    const found = await db.query(
      `SELECT id, amount, source, category, note, voided_at FROM expenses
        WHERE id = $1 AND source = ANY($2::text[]) AND ${inBranch('branch_id', 3)} FOR UPDATE`,
      [ctx.params.id, kassaSources(ctx.user!.permissions), ctx.view],
    );
    const old = found.rows[0];
    if (!old) throw new HttpError(404, 'Rasxod topilmadi');
    if (old.voided_at) throw new HttpError(400, 'Bekor qilingan rasxodni tahrirlab boʻlmaydi');
    const category = next.category ?? old.category;
    const note = next.note ?? old.note ?? '';
    if (category === 'boshqa' && note.length < 3) {
      return { error: { status: 400, body: { error: 'Ma’lumotlarni tekshiring', fields: { note: '“Boshqa” uchun izoh yozing' } } } };
    }
    const changes: Array<{ field: string; label: string; from: string; to: string }> = [];
    if (next.source !== undefined && next.source !== old.source) changes.push({ field: 'source', label: 'Kassa', from: kassaName(old.source), to: kassaName(next.source) });
    if (next.amount !== undefined && next.amount !== Number(old.amount)) changes.push({ field: 'amount', label: 'Summa', from: som(Number(old.amount)), to: som(next.amount) });
    if (next.category !== undefined && next.category !== old.category) changes.push({ field: 'category', label: 'Turkum', from: EXPENSE_LABELS[old.category] ?? old.category, to: EXPENSE_LABELS[next.category] ?? next.category });
    if (next.note !== undefined && next.note !== (old.note || '')) changes.push({ field: 'note', label: 'Izoh', from: old.note || '—', to: next.note || '—' });
    if (!changes.length) return { changes, expense: null };
    const updated = await db.query(
      `UPDATE expenses SET amount = $2, source = $3, category = $4, note = NULLIF($5, ''), edited_at = NOW(), edited_by_name = $6
        WHERE id = $1
        RETURNING id, amount, source, category, note, spent_at, created_by_name, voided_at, voided_by_name, void_reason, edited_at, edited_by_name`,
      [ctx.params.id, next.amount ?? old.amount, next.source ?? old.source, category, note, ctx.user!.full_name],
    );
    await audit(db, ctx.user, 'expense_edit', 'expense', ctx.params.id, { changes: changes.map(({ field, from, to }) => ({ field, from, to })) });
    return { changes, expense: updated.rows[0] };
  });
  if ('error' in result) return result.error!;
  if (!result.expense) return { expense: null, changed: [] };
  const e = result.expense;
  background(messageText('expenseEdit', {
    turkum: EXPENSE_LABELS[e.category] ?? e.category, summa: som(Number(e.amount)), kassa: kassaName(e.source),
    ozgarish: result.changes.map((c) => `${c.label}: ${c.from} → ${c.to}`).join('\n'),
    kim: ctx.user!.full_name, vaqt: tashkentTime(e.spent_at),
  }).then((text) => notify(text, 'expenseEdit')));
  return { expense: e, changed: result.changes.map((c) => c.field) };
});

route('POST', '/adjustments', 'kassa', async (ctx) => {
  need(ctx.user!, 'kassa.adjust');
  const b = ctx.body || {};
  const errors: Record<string, string> = {};
  const amount = Number(b.amount);
  if (!Number.isInteger(amount) || amount === 0) errors.amount = 'Summa noldan farqli butun son bo‘lsin';
  else if (Math.abs(amount) > 100_000_000_000) errors.amount = 'Summa juda katta';
  if (!SOURCES.includes(b.source)) errors.source = 'Hisobni tanlang';
  else allowedSource(ctx.user!, b.source, errors);
  const note = str(b.note, 300);
  if (note.length < 3) errors.note = 'Sababini yozing';
  const at = parseAt(b.at, errors);
  if (Object.keys(errors).length) return { status: 400, body: { error: 'Ma’lumotlarni tekshiring', fields: errors } };
  const branchId = ctx.branch();
  const adjustment = await transaction(async (db) => {
    const inserted = await db.query(
      `INSERT INTO balance_adjustments (source, amount, note, at, created_by, created_by_name, branch_id)
       VALUES ($1, $2, $3, COALESCE($4::timestamptz, NOW()), $5, $6, $7)
       RETURNING id, source, amount, note, at, created_by_name`,
      [b.source, amount, note, at, ctx.user!.id, ctx.user!.full_name, branchId],
    );
    await audit(db, ctx.user, 'balance_adjust', 'adjustment', inserted.rows[0].id, { source: b.source, amount, note });
    return inserted.rows[0];
  });
  return { status: 201, body: { adjustment } };
});

// "Kassani 0 qilish" (owner): both kassas, in every branch, start again from 0 without deleting anything.
// It is one balance correction per kassa and branch (the old payments and expenses stay as they were), and the
// day is kept in app_meta 'kassa_start', so the evening Excel files and the Kassa Excel start from that day.
// 'now': what is in the kassa right now becomes 0. 'day': the kassa is 0 at the start of the chosen day.
async function kassaStart(): Promise<{ date: string; at: string; mode: 'now' | 'day'; by: string | null } | null> {
  const rows = await query<{ value: any }>(`SELECT value FROM app_meta WHERE key = 'kassa_start'`);
  const v = rows[0]?.value;
  return v && typeof v.date === 'string' && DATE_RE.test(v.date) ? v : null;
}

route('GET', '/kassa/start', 'kassa', async () => ({ start: await kassaStart() }));

route('POST', '/kassa/zero', 'owner', async (ctx) => {
  const b = ctx.body || {};
  if (b.confirm !== true) throw new HttpError(400, 'Tasdiqlang');
  const mode: 'now' | 'day' = b.mode === 'day' ? 'day' : 'now';
  const today = todayTashkent();
  const date = mode === 'day' && DATE_RE.test(String(b.date || '')) ? String(b.date) : today;
  if (date > today) throw new HttpError(400, 'Kelajakdagi sana tanlab boʻlmaydi');
  if (date < addDays(today, -365)) throw new HttpError(400, 'Sana juda eski');
  // 'day': one second before the day starts, like an opening balance from a kassa book.
  const at = mode === 'day'
    ? new Date((await query<{ at: string }>(`SELECT (($1::date)::timestamp AT TIME ZONE '${TZ}' - interval '1 second') AS at`, [date]))[0].at).toISOString()
    : new Date().toISOString();
  const note = mode === 'day' ? `Kassa 0 qilindi (${dayLabel(date)} boshidan)` : `Kassa 0 qilindi (${dayLabel(date)})`;
  const result = await transaction(async (db) => {
    const before = await db.query(
      `SELECT source, branch_id::int AS branch_id, COALESCE(SUM(income - expense + adjustment), 0)::bigint AS balance
         FROM (${LEDGER_SQL}) l WHERE at <= $1::timestamptz GROUP BY source, branch_id`,
      [at],
    );
    const zeroed: Array<{ source: string; branch_id: number; amount: number }> = [];
    for (const r of before.rows) {
      const amount = -Number(r.balance);
      if (!amount) continue;
      await db.query(
        `INSERT INTO balance_adjustments (source, amount, note, at, created_by, created_by_name, branch_id)
         VALUES ($1, $2, $3, $4::timestamptz, $5, $6, $7)`,
        [r.source, amount, note, at, ctx.user!.id, ctx.user!.full_name, r.branch_id],
      );
      zeroed.push({ source: r.source, branch_id: r.branch_id, amount });
    }
    const start = { date, at, mode, by: ctx.user!.full_name };
    await db.query(
      `INSERT INTO app_meta (key, value) VALUES ('kassa_start', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(start)],
    );
    // The Excel files of that month carry its name from now on ("kassa_naxt_Dekabr_2026.xlsx").
    await db.query(
      `INSERT INTO app_meta (key, value) VALUES ('excel_month', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify({ month: date.slice(0, 7) })],
    );
    // The monthly report of that month starts on that day too: a "from" day picked earlier gives way to it.
    const plans = (await db.query(`SELECT value FROM app_meta WHERE key = 'monthly_report_dates'`)).rows[0]?.value?.dates;
    const plan = plans?.[date.slice(0, 7)];
    if (plan && typeof plan === 'object' && plan.from) {
      delete plan.from;
      await db.query(`UPDATE app_meta SET value = $1::jsonb, updated_at = NOW() WHERE key = 'monthly_report_dates'`, [JSON.stringify({ dates: plans })]);
    }
    await audit(db, ctx.user, 'kassa_zero', 'kassa', null, { date, mode, zeroed });
    return { start, zeroed };
  });
  return result;
});

// ---------- attendance ----------

interface Office { lat: number; lng: number; radius: number }

async function getOffice(): Promise<Office | null> {
  const rows = await query(`SELECT value FROM app_meta WHERE key = 'office'`);
  const v = rows[0]?.value;
  return v && Number.isFinite(v.lat) && Number.isFinite(v.lng) && Number.isFinite(v.radius) ? v : null;
}

/** Metres between two points (haversine). */
function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

/**
 * When an office location is set, "Keldim" and "Ketdim" only work near it. The phone's own
 * accuracy estimate (capped at 100 m) is allowed on top of the radius, because indoor GPS drifts.
 */
async function checkLocation(body: any): Promise<{ distance: number | null; accuracy: number | null }> {
  const office = await getOffice();
  const lat = Number(body?.lat);
  const lng = Number(body?.lng);
  const hasPoint = body?.lat != null && body?.lng != null && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  const accuracy = Number.isFinite(Number(body?.accuracy)) ? Math.max(0, Math.round(Number(body.accuracy))) : null;
  if (!office) return { distance: null, accuracy };
  if (!hasPoint) throw new HttpError(400, 'Joylashuvingiz aniqlanmadi. Telefonda joylashuvga ruxsat bering va qayta urinib koʻring');
  const distance = Math.round(distanceM({ lat, lng }, office));
  if (distance - Math.min(accuracy ?? 0, 100) > office.radius) {
    throw new HttpError(403, `Siz ishxonadan ${distance >= 1000 ? `${(distance / 1000).toFixed(1).replace('.', ',')} km` : `${distance} m`} uzoqdasiz. Belgilash faqat ishxona yonida ishlaydi`);
  }
  return { distance, accuracy };
}

/** "09:02" in Tashkent time. */
const clockTashkent = (at: string | Date) => new Date(new Date(at).getTime() + 5 * 3600_000).toISOString().slice(11, 16);
/** "9 soat 8 daqiqa" */
function workedLabel(from: string | Date, to: string | Date) {
  const min = Math.max(0, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 60_000));
  const h = Math.floor(min / 60), m = min % 60;
  return h ? (m ? `${h} soat ${m} daqiqa` : `${h} soat`) : `${m} daqiqa`;
}

const ATT_COLUMNS = `a.id, a.user_id, u.full_name AS user_name, a.check_in_at, a.check_out_at, a.in_distance, a.out_distance,
  a.forgot_out, a.edited_by_name, a.edited_at, to_char(a.check_in_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS day`;

/**
 * An arrival from an earlier day that was never closed: "Ketdim" was forgotten. It is closed with
 * zero length and flagged, so the day still counts as present and an admin can enter the real time.
 */
async function closeForgotten(userId: string | null) {
  await query(
    `UPDATE attendance SET check_out_at = check_in_at, forgot_out = TRUE
      WHERE check_out_at IS NULL AND check_in_at < (($1::date)::timestamp AT TIME ZONE '${TZ}')
        AND ($2::uuid IS NULL OR user_id = $2::uuid)`,
    [todayTashkent(), userId],
  );
}

route('GET', '/attendance/me', 'user', async (ctx) => {
  await closeForgotten(ctx.user!.id);
  const [open, recent, office] = await Promise.all([
    query(`SELECT ${ATT_COLUMNS} FROM attendance a JOIN app_users u ON u.id = a.user_id WHERE a.user_id = $1 AND a.check_out_at IS NULL`, [ctx.user!.id]),
    query(`SELECT ${ATT_COLUMNS} FROM attendance a JOIN app_users u ON u.id = a.user_id
            WHERE a.user_id = $1 AND a.check_in_at >= NOW() - interval '40 days' ORDER BY a.check_in_at DESC`, [ctx.user!.id]),
    getOffice(),
  ]);
  return { open: open[0] || null, items: recent, officeSet: Boolean(office), radius: office?.radius ?? null };
});

route('POST', '/attendance/check-in', 'user', async (ctx) => {
  const { distance, accuracy } = await checkLocation(ctx.body);
  await closeForgotten(ctx.user!.id);
  const result = await transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`att:${ctx.user!.id}`]);
    const open = await db.query(`SELECT 1 FROM attendance WHERE user_id = $1 AND check_out_at IS NULL`, [ctx.user!.id]);
    if (open.rowCount) throw new HttpError(409, 'Siz allaqachon “Keldim” ni bosgansiz');
    const rows = await db.query(
      `INSERT INTO attendance (user_id, in_distance, in_accuracy) VALUES ($1, $2, $3) RETURNING id, check_in_at`,
      [ctx.user!.id, distance, accuracy],
    );
    return { status: 201, body: { attendance: rows.rows[0] } };
  });
  background(messageText('checkIn', { kim: ctx.user!.full_name, vaqt: clockTashkent(result.body.attendance.check_in_at), joy: distance == null ? '' : `ishxonadan ${Math.round(distance)} m` })
    .then((text) => notify(text, 'checkIn')));
  return result;
});

route('POST', '/attendance/check-out', 'user', async (ctx) => {
  const { distance, accuracy } = await checkLocation(ctx.body);
  await closeForgotten(ctx.user!.id);
  const rows = await query(
    `UPDATE attendance SET check_out_at = GREATEST(NOW(), check_in_at), out_distance = $2, out_accuracy = $3
      WHERE user_id = $1 AND check_out_at IS NULL RETURNING id, check_in_at, check_out_at`,
    [ctx.user!.id, distance, accuracy],
  );
  if (!rows[0]) throw new HttpError(409, 'Avval “Keldim” ni bosing');
  background(messageText('checkOut', { kim: ctx.user!.full_name, vaqt: clockTashkent(rows[0].check_out_at), ishda: workedLabel(rows[0].check_in_at, rows[0].check_out_at) })
    .then((text) => notify(text, 'checkOut')));
  return { attendance: rows[0] };
});

route('GET', '/attendance', 'staff.view', async (ctx) => {
  const { from, to } = parseRange(ctx.query, 6);
  await closeForgotten(null);
  const items = await query(
    `SELECT ${ATT_COLUMNS} FROM attendance a JOIN app_users u ON u.id = a.user_id
      WHERE a.check_in_at >= ($1::date)::timestamp AT TIME ZONE '${TZ}' AND a.check_in_at < ($2::date + 1)::timestamp AT TIME ZONE '${TZ}'
      ORDER BY a.check_in_at DESC LIMIT 5000`,
    [from, to],
  );
  const staff = await query(`SELECT id, full_name, role, is_active FROM app_users ORDER BY is_active DESC, full_name`);
  return { from, to, items, staff };
});

// An admin fixes a forgotten "Ketdim" or a wrong time.
route('PATCH', '/attendance/:id', 'staff.manage', async (ctx) => {
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Yozuv topilmadi');
  const inAt = Date.parse(ctx.body?.checkInAt);
  const outAt = ctx.body?.checkOutAt ? Date.parse(ctx.body.checkOutAt) : null;
  if (!Number.isFinite(inAt) || (outAt !== null && !Number.isFinite(outAt))) throw new HttpError(400, 'Vaqt notoʻgʻri');
  if (outAt !== null && outAt < inAt) throw new HttpError(400, 'Ketish vaqti kelish vaqtidan oldin boʻlmasin');
  if (inAt > Date.now() + 60_000 || (outAt !== null && outAt > Date.now() + 60_000)) throw new HttpError(400, 'Kelajakdagi vaqtni kiritib boʻlmaydi');
  return transaction(async (db) => {
    const before = await db.query(`SELECT check_in_at, check_out_at FROM attendance WHERE id = $1 FOR UPDATE`, [ctx.params.id]);
    if (!before.rowCount) throw new HttpError(404, 'Yozuv topilmadi');
    const rows = await db.query(
      `UPDATE attendance SET check_in_at = $2, check_out_at = $3, forgot_out = FALSE, edited_by_name = $4, edited_at = NOW()
        WHERE id = $1 RETURNING id, check_in_at, check_out_at`,
      [ctx.params.id, new Date(inAt).toISOString(), outAt === null ? null : new Date(outAt).toISOString(), ctx.user!.full_name],
    );
    await audit(db, ctx.user, 'attendance_edit', 'attendance', ctx.params.id, { before: before.rows[0], after: rows.rows[0] });
    return { attendance: rows.rows[0] };
  });
});

route('GET', '/office', 'staff.manage', async () => ({ office: await getOffice() }));

route('PUT', '/office', 'staff.manage', async (ctx) => {
  const b = ctx.body || {};
  if (b.office === null) {
    await query(`DELETE FROM app_meta WHERE key = 'office'`);
    await audit(null, ctx.user, 'office_clear', 'office', null);
    return { office: null };
  }
  const lat = Number(b.lat);
  const lng = Number(b.lng);
  const radius = Math.round(Number(b.radius));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new HttpError(400, 'Joylashuv notoʻgʻri');
  if (!Number.isFinite(radius) || radius < 20 || radius > 5000) throw new HttpError(400, 'Radius 20 dan 5000 metrgacha boʻlsin');
  const office = { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, radius };
  await query(
    `INSERT INTO app_meta (key, value) VALUES ('office', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(office)],
  );
  await audit(null, ctx.user, 'office_set', 'office', null, office);
  return { office };
});

// ---------- Ommaviy xabarlar: one message to staff who linked their Telegram ----------

const broadcastId = (id: string) => { if (!/^\d{1,15}$/.test(id)) throw new HttpError(404, 'Xabar topilmadi'); return id; };
async function getBroadcast(id: string) {
  const rows = await query(`SELECT ${BROADCAST_COLUMNS} FROM broadcasts WHERE id = $1`, [broadcastId(id)]);
  if (!rows[0]) throw new HttpError(404, 'Xabar topilmadi');
  return rows[0];
}

route('GET', '/broadcasts', 'messages.manage', async () => {
  const [items, people] = await Promise.all([
    query(`SELECT ${BROADCAST_COLUMNS} FROM broadcasts ORDER BY COALESCE(sent_at, send_at, created_at) DESC, id DESC LIMIT 100`),
    broadcastRecipients({ all: true }),
  ]);
  return { items, linked: people.length };
});

route('POST', '/broadcasts', 'messages.manage', async (ctx) => {
  const b = parseBroadcast(ctx.body);
  const rows = await query(
    `INSERT INTO broadcasts (title, text, buttons, audience, silent, send_at, created_by, created_by_name)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8) RETURNING ${BROADCAST_COLUMNS}`,
    [b.title, b.text, JSON.stringify(b.buttons), JSON.stringify(b.audience), b.silent, b.sendAt, ctx.user!.id, ctx.user!.full_name],
  );
  return { status: 201, body: { broadcast: rows[0] } };
});

// Only a draft or a scheduled message can still change; changing a scheduled one makes it a draft again.
route('PUT', '/broadcasts/:id', 'messages.manage', async (ctx) => {
  const b = parseBroadcast(ctx.body);
  const rows = await query(
    `UPDATE broadcasts SET title = $2, text = $3, buttons = $4::jsonb, audience = $5::jsonb, silent = $6, send_at = $7, status = 'draft', updated_at = NOW()
      WHERE id = $1 AND status IN ('draft', 'scheduled') RETURNING ${BROADCAST_COLUMNS}`,
    [broadcastId(ctx.params.id), b.title, b.text, JSON.stringify(b.buttons), JSON.stringify(b.audience), b.silent, b.sendAt],
  );
  if (!rows[0]) throw new HttpError(409, 'Bu xabar allaqachon yuborilgan');
  return { broadcast: rows[0] };
});

route('DELETE', '/broadcasts/:id', 'messages.manage', async (ctx) => {
  const rows = await query(`DELETE FROM broadcasts WHERE id = $1 AND status IN ('draft', 'scheduled', 'sent', 'failed') RETURNING id`, [broadcastId(ctx.params.id)]);
  if (!rows[0]) throw new HttpError(409, 'Xabar hozir yuborilmoqda');
  return { ok: true };
});

// A test to the person's own chat: the owner's, or their own linked Telegram.
route('POST', '/broadcasts/:id/test', 'messages.manage', async (ctx) => {
  const b = await getBroadcast(ctx.params.id);
  if (!b.text.trim()) throw new HttpError(400, 'Avval matn yozing');
  const config = await getTelegram();
  if (!config?.chatId) throw new HttpError(400, 'Telegram bot ulanmagan');
  let chatId: number | null = ctx.user!.role === 'owner' ? config.chatId : null;
  if (!chatId) {
    const mine = await query(`SELECT chat_id FROM telegram_people WHERE user_id = $1`, [ctx.user!.id]);
    chatId = mine[0] ? Number(mine[0].chat_id) : null;
  }
  if (!chatId) throw new HttpError(400, 'Sinov uchun avval Sozlamalar → Telegram boʻlimida oʻz Telegramingizni ulang');
  const html = await sendBroadcastTo(b, chatId, '🧪 Sinov\n\n');
  await logSend('test', ctx.user!.role === 'owner' ? 'personal' : `staff:${ctx.user!.full_name}`, html, null);
  return { ok: true };
});

// Send now, or at the set time. Sending now runs in the background; the list shows the result.
route('POST', '/broadcasts/:id/send', 'messages.manage', async (ctx) => {
  const b = await getBroadcast(ctx.params.id);
  if (!['draft', 'scheduled'].includes(b.status)) throw new HttpError(409, 'Bu xabar allaqachon yuborilgan');
  if (!b.text.trim()) throw new HttpError(400, 'Avval matn yozing');
  const config = await getTelegram();
  if (!config?.chatId) throw new HttpError(400, 'Telegram bot ulanmagan');
  const people = await broadcastRecipients(b.audience);
  if (!people.length) throw new HttpError(400, 'Telegramini ulagan xodim yoʻq: xabar hech kimga bormaydi');
  const later = b.send_at && Date.parse(b.send_at) > Date.now() + 60_000;
  if (later) {
    await query(`UPDATE broadcasts SET status = 'scheduled', updated_at = NOW() WHERE id = $1 AND status IN ('draft', 'scheduled')`, [b.id]);
  } else {
    if (!(await claimBroadcast(b.id, ['draft', 'scheduled']))) throw new HttpError(409, 'Bu xabar allaqachon yuborilmoqda');
    background(deliverBroadcast(b.id));
  }
  await audit(null, ctx.user, later ? 'broadcast_schedule' : 'broadcast_send', 'broadcast', null, { id: b.id, people: people.length });
  return { broadcast: await getBroadcast(b.id), people: people.length };
});

// ---------- pages (oynalar): the owner pauses a page, decides who sees it, renames it in the menu ----------

route('GET', '/pages', 'user', async () => {
  const rows = await query(`SELECT value FROM app_meta WHERE key = 'pages'`);
  return { pages: rows[0] ? cleanPageSettings(rows[0].value) : DEFAULT_PAGE_SETTINGS };
});

route('PUT', '/pages', 'owner', async (ctx) => {
  const pages = cleanPageSettings(ctx.body?.pages);
  await query(
    `INSERT INTO app_meta (key, value) VALUES ('pages', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(pages)],
  );
  await audit(null, ctx.user, 'pages_set', 'pages', null, pages);
  // Yetkazish paused: the bot stops taking locations too.
  if (pages.delivery?.paused && (await getTelegram())?.hookSecret) await setBotHook(false, undefined, saveTelegram).catch((e) => console.error('Webhook off failed', e));
  return { pages };
});

// Yandex and Pochta: on or off for new payments, and the pages where each is folded into Karta.
route('GET', '/methods', 'user', async () => ({ methods: await methodSettings() }));

route('PUT', '/methods', 'owner', async (ctx) => {
  const methods = cleanMethods(ctx.body?.methods);
  await query(
    `INSERT INTO app_meta (key, value) VALUES ('methods', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(methods)],
  );
  await audit(null, ctx.user, 'methods_set', 'methods', null, methods);
  return { methods };
});

// Payment entry: whether a new payment needs the orders picture.
route('GET', '/entry', 'user', async () => ({ entry: await entrySettings() }));

// The owner sets everything here. Someone given the "entry.orders" right may switch only the order-number rule.
route('PUT', '/entry', 'user', async (ctx) => {
  const asked = cleanEntry(ctx.body?.entry);
  let entry = asked;
  if (ctx.user!.role !== 'owner') {
    if (!ctx.user!.permissions.includes('entry.orders')) throw new HttpError(403, 'Bu sozlamani oʻzgartirishga ruxsatingiz yoʻq');
    entry = { ...(await entrySettings()), orderNosRequired: asked.orderNosRequired };
  }
  await query(
    `INSERT INTO app_meta (key, value) VALUES ('entry', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(entry)],
  );
  await audit(null, ctx.user, 'entry_set', 'entry', null, entry);
  return { entry };
});

// The month the Excel files are named after ("kassa_naxt_Dekabr_2026.xlsx"). One for everyone: it moves on only
// when someone presses "Yangi oy", on any device, and the Telegram copies use it too. Unset: the current month.
const EXCEL_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
async function excelMonth(): Promise<string | null> {
  const rows = await query<{ value: any }>(`SELECT value FROM app_meta WHERE key = 'excel_month'`);
  const m = rows[0]?.value?.month;
  return typeof m === 'string' && EXCEL_MONTH_RE.test(m) ? m : null;
}
const EXCEL_MONTH_NAMES = ['Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun', 'Iyul', 'Avgust', 'Sentyabr', 'Oktyabr', 'Noyabr', 'Dekabr'];
/** "kassa_naxt" + "2026-12" → "kassa_naxt_Dekabr_2026.xlsx" (same names as the site's downloads). */
const excelFileName = (base: string, month: string) => `${base}_${EXCEL_MONTH_NAMES[Number(month.slice(5, 7)) - 1]}_${month.slice(0, 4)}.xlsx`;

route('GET', '/excel-month', 'user', async () => ({ month: await excelMonth() }));
// The month in the Excel files' names: changed by whoever downloads them (Kassa balansi, Operatsiyalar).
route('PUT', '/excel-month', 'user', async (ctx) => {
  needAny(ctx, ['kassa.cash', 'kassa.card', 'reports.view'], 'Oyni oʻzgartirishga ruxsatingiz yoʻq');
  const month = String(ctx.body?.month ?? '');
  if (!EXCEL_MONTH_RE.test(month)) throw new HttpError(400, 'Oy notoʻgʻri');
  await query(
    `INSERT INTO app_meta (key, value) VALUES ('excel_month', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify({ month })],
  );
  await audit(null, ctx.user, 'excel_month_set', 'excel_month', null, { month });
  return { month };
});

// The site's name, colour, logo and corners. Read before signing in too, so the sign-in page looks right.
route('GET', '/brand', 'public', async () => {
  const rows = await query(`SELECT value FROM app_meta WHERE key = 'brand'`);
  return { brand: cleanBrand(rows[0]?.value) };
});

route('PUT', '/brand', 'owner', async (ctx) => {
  const brand = cleanBrand(ctx.body?.brand);
  await query(
    `INSERT INTO app_meta (key, value) VALUES ('brand', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(brand)],
  );
  await audit(null, ctx.user, 'brand_set', 'brand', null, { ...brand, logo: brand.logo ? 'yangi' : null });
  return { brand };
});

// ---------- Telegram: daily report and nightly backup (owner) ----------

const METHOD_LABEL: Record<string, string> = { cash: 'Naqd', card: 'Karta', yandex: 'Yandex', pochta: 'Pochta' };
const MONTHS = ['yanvar', 'fevral', 'mart', 'aprel', 'may', 'iyun', 'iyul', 'avgust', 'sentabr', 'oktabr', 'noyabr', 'dekabr'];
const som = (n: number | string) => `${String(Math.round(Number(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} soʻm`;
const dayLabel = (date: string) => `${Number(date.slice(8))}-${MONTHS[Number(date.slice(5, 7)) - 1]}, ${date.slice(0, 4)}`;
const tashkentMinutes = () => { const d = new Date(Date.now() + 5 * 3600_000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const reportTimeOf = (config: { reportTime?: string } | null) => (config?.reportTime && REPORT_TIME.test(config.reportTime) ? config.reportTime : DEFAULT_REPORT_TIME);

async function dailyReportText(date: string): Promise<string | null> {
  const start = `($1::date)::timestamp AT TIME ZONE '${TZ}'`;
  const end = `($1::date + 1)::timestamp AT TIME ZONE '${TZ}'`;
  const [totals, voided, expenses, balance] = await Promise.all([
    totalsFor(date, date, (await allBranches()).map((b) => b.id)),
    query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::bigint AS total FROM payments
            WHERE voided_at >= ${start} AND voided_at < ${end}`, [date]),
    query(`SELECT COALESCE(SUM(amount), 0)::bigint AS total FROM expenses
            WHERE voided_at IS NULL AND spent_at >= ${start} AND spent_at < ${end}`, [date]),
    query(`SELECT source, COALESCE(SUM(income - expense + adjustment), 0)::bigint AS closing
             FROM (${LEDGER_SQL}) l WHERE at < ${end} GROUP BY source`, [date]),
  ]);
  const bal = Object.fromEntries(balance.map((b: any) => [b.source, b.closing]));
  return messageText('dailyReport', {
    sana: dayLabel(date), jami: som(totals.total), soni: String(totals.count), mijozlar: String(totals.clients),
    turlar: ['cash', 'card', 'yandex', 'pochta'].filter((m) => Number(totals[m])).map((m) => `   ${METHOD_LABEL[m]}: ${som(totals[m])}`).join('\n'),
    rasxod: Number(expenses[0].total) ? som(expenses[0].total) : '',
    bekor: voided[0].n ? `${voided[0].n} ta, ${som(voided[0].total)}` : '',
    qoldiq_naqd: balance.length ? som(bal.cash || 0) : '', qoldiq_karta: balance.length ? som(bal.card || 0) : '',
  });
}

// ---------- monthly report: every tushum and rasxod of one month, in one message ----------

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const lastDayOf = (month: string) => { const d = new Date(`${month}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1, 0); return d.toISOString().slice(0, 10); };
const monthLabel = (month: string) => { const name = MONTHS[Number(month.slice(5, 7)) - 1]; return `${name[0].toUpperCase()}${name.slice(1)} ${month.slice(0, 4)}`; };

const money = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
// Categories whose notes the monthly report leaves out; the owner changes it on Xabarlar → Oylik hisobot.
const DEFAULT_HIDDEN_NOTES = ['tovar', 'tovar_olib_kelish'];
async function hiddenNotes(): Promise<string[]> {
  const rows = await query(`SELECT value FROM app_meta WHERE key = 'monthly_report_notes'`);
  const hidden = (rows[0]?.value as { hidden?: unknown } | undefined)?.hidden;
  return Array.isArray(hidden) ? hidden.filter((c): c is string => typeof c === 'string' && c in EXPENSE_LABELS) : DEFAULT_HIDDEN_NOTES;
}

route('GET', '/telegram/monthly-notes', 'messages.manage', async () => ({ hidden: await hiddenNotes() }));

route('PUT', '/telegram/monthly-notes', 'messages.manage', async (ctx) => {
  if (!Array.isArray(ctx.body?.hidden)) throw new HttpError(400, 'Roʻyxat notoʻgʻri');
  const hidden = [...new Set<string>(ctx.body.hidden.filter((c: unknown): c is string => typeof c === 'string' && c in EXPENSE_LABELS))];
  await query(
    `INSERT INTO app_meta (key, value) VALUES ('monthly_report_notes', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify({ hidden })],
  );
  await audit(null, ctx.user, 'monthly_notes_set', 'telegram', null, { hidden });
  return { hidden };
});
const letters = (s: string) => s.toLowerCase().replace(/[^a-zа-яё]/gi, '');

/**
 * What an expense's note says, ready for the monthly list: the amount typed again at its start or end is dropped
 * ("3812000 togamga" -> "togamga"), and a note that only repeats the category ("togamga" under Togʻamga) is no note.
 */
export function expenseNote(note: string | null, amount: number, label: string): string {
  let text = String(note ?? '').replace(/\s+/g, ' ').trim();
  const isAmount = (s: string) => Number(s.replace(/[\s.,]/g, '')) === amount;
  const lead = text.match(/^(\d[\d\s.,]*)(?:\s*(?:soʻm|so'm|som|sum|сум))?\s*[-–—:]?\s*/i);
  if (lead && isAmount(lead[1])) text = text.slice(lead[0].length);
  const tail = text.match(/\s*[-–—:]?\s*(\d[\d\s.,]*)(?:\s*(?:soʻm|so'm|som|sum|сум))?$/i);
  if (tail && tail.index && isAmount(tail[1])) text = text.slice(0, tail.index);
  text = text.trim();
  if (!text || letters(text) === letters(label)) return '';
  if (text.length > 60) text = `${text.slice(0, 59)}…`;
  return text[0].toUpperCase() + text.slice(1);
}

/** 'From–to' in words: "1–30 noyabr", or "2-noyabr – 2-dekabr" when the days cross a month. */
export function periodLabel(from: string, to: string): string {
  const day = (d: string) => Number(d.slice(8));
  const mon = (d: string) => MONTHS[Number(d.slice(5, 7)) - 1];
  if (from.slice(0, 7) === to.slice(0, 7)) return from === to ? `${day(from)}-${mon(from)}` : `${day(from)}–${day(to)} ${mon(to)}`;
  return `${day(from)}-${mon(from)} – ${day(to)}-${mon(to)}${from.slice(0, 4) === to.slice(0, 4) ? '' : ` ${to.slice(0, 4)}`}`;
}

/**
 * The month's summary: by default from its 1st to its last day (or to today, for the month still running);
 * the owner can pick other days (they close a month on different days: 2-noyabr – 2-dekabr). Null when switched off.
 */
async function monthlyReportText(month: string, range?: { from: string; to: string }): Promise<string | null> {
  const from = range?.from ?? `${month}-01`;
  const last = range?.to ?? lastDayOf(month);
  const today = todayTashkent();
  const to = last < today ? last : today;
  const start = `($1::date)::timestamp AT TIME ZONE '${TZ}'`;
  const end = `($2::date + 1)::timestamp AT TIME ZONE '${TZ}'`;
  const branches = await allBranches();
  const noNotes = await hiddenNotes();
  const [totals, expenses, byBranch, balance] = await Promise.all([
    totalsFor(from, to, branches.map((b) => b.id)),
    query<{ source: string; category: string; note: string | null; total: string }>(
      `SELECT source, category, note, amount AS total FROM expenses
        WHERE voided_at IS NULL AND spent_at >= ${start} AND spent_at < ${end} ORDER BY amount DESC`, [from, to]),
    branches.length > 1
      ? query<{ branch_id: number; total: string }>(
        `SELECT p.branch_id::int AS branch_id, SUM(p.amount)::bigint AS total FROM payments p
          WHERE p.voided_at IS NULL AND ${RANGE_SQL(1, 2)} GROUP BY p.branch_id`, [from, to])
      : Promise.resolve([]),
    query(`SELECT source, COALESCE(SUM(income - expense + adjustment), 0)::bigint AS closing
             FROM (${LEDGER_SQL}) l WHERE at < ($1::date + 1)::timestamp AT TIME ZONE '${TZ}' GROUP BY source`, [to]),
  ]);
  const sumOf = (source: string) => expenses.filter((e) => e.source === source).reduce((n, e) => n + Number(e.total), 0);
  // Each category with its sum, and under it only what was written in the notes (who got an advance, what "Boshqa" was).
  // Expenses without a note add to the sum and show no line; the same note is one line with its sum.
  const listOf = (source: string) => {
    const rows = expenses.filter((e) => e.source === source);
    const categories = [...new Set(rows.map((e) => e.category))]
      .map((c) => ({ c, items: rows.filter((e) => e.category === c), total: rows.filter((e) => e.category === c).reduce((n, e) => n + Number(e.total), 0) }))
      .sort((a, b) => b.total - a.total);
    return categories.map(({ c, items, total }) => {
      const label = EXPENSE_LABELS[c] ?? c;
      const lines = [`• ${label} — ${som(total)}`];
      const notes = new Map<string, { text: string; total: number; n: number }>();
      // The owner picks on Xabarlar which categories list their notes (goods are off at first: their notes are only trip dates).
      for (const e of noNotes.includes(c) ? [] : items) {
        const text = expenseNote(e.note, Number(e.total), label);
        if (!text) continue;
        const key = text.toLowerCase();
        const seen = notes.get(key) ?? { text, total: 0, n: 0 };
        seen.total += Number(e.total);
        seen.n += 1;
        notes.set(key, seen);
      }
      const list = [...notes.values()].sort((a, b) => b.total - a.total);
      const MAX = 20;
      for (const x of list.slice(0, MAX)) lines.push(`     ◦ ${x.text} — ${money(x.total)}`);
      if (list.length > MAX) lines.push(`     ◦ yana ${list.length - MAX} ta izoh — ${money(list.slice(MAX).reduce((n, x) => n + x.total, 0))}`);
      return lines.join('\n');
    }).join('\n');
  };
  const cash = sumOf('cash');
  const card = sumOf('card');
  const bal = Object.fromEntries(balance.map((b: any) => [b.source, b.closing]));
  return messageText('monthlyReport', {
    oy: monthLabel(month),
    davr: periodLabel(from, to),
    jami: som(totals.total), soni: String(totals.count),
    turlar: ['cash', 'card', 'yandex', 'pochta'].filter((m) => Number(totals[m])).map((m) => `   ${METHOD_LABEL[m]}: ${som(totals[m])}`).join('\n'),
    filiallar: byBranch.length ? byBranch.map((b) => `   🏢 ${branches.find((x) => x.id === b.branch_id)?.name ?? `Filial ${b.branch_id}`}: ${som(b.total)}`).join('\n') : '',
    rasxod: som(cash + card),
    rasxod_naqd: cash ? som(cash) : '', rasxod_naqd_royxat: listOf('cash'),
    rasxod_karta: card ? som(card) : '', rasxod_karta_royxat: listOf('card'),
    farq: `${Number(totals.total) - cash - card < 0 ? '−' : ''}${som(Math.abs(Number(totals.total) - cash - card))}`,
    qoldiq_naqd: balance.length ? som(bal.cash || 0) : '', qoldiq_karta: balance.length ? som(bal.card || 0) : '',
  });
}

/**
 * Sends one month's summary to wherever the owner set it to go (their chat, the group, staff).
 * 'off' when the owner switched the message off, 'nobody' when no chat is picked for it.
 */
async function sendMonthlyReport(month: string, range?: { from: string; to: string }): Promise<'sent' | 'off' | 'nobody'> {
  if (!(await getTelegram())?.chatId) throw new HttpError(400, 'Telegram ulanmagan');
  const text = await monthlyReportText(month, range);
  if (!text) return 'off';
  return (await sendReport(text, 'monthlyReport')) ? 'sent' : 'nobody';
}

// The monthly report comes by itself on the last day of every month at this time (Tashkent).
const MONTHLY_REPORT_TIME = '18:00';
const LOCAL_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const pad2 = (n: number) => String(n).padStart(2, '0');
/** Last day of a month ('YYYY-MM' -> 'YYYY-MM-DD'). */
const monthLastDay = (month: string) => { const [y, m] = month.split('-').map(Number); return `${month}-${pad2(new Date(Date.UTC(y, m, 0)).getUTCDate())}`; };
/** The month before ('2026-01' -> '2025-12'). */
const prevMonth = (month: string) => { const [y, m] = month.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${pad2(m - 1)}`; };
/** Now in Tashkent as 'YYYY-MM-DDTHH:MM'. */
const tashkentNowLocal = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 16);

/**
 * When each month's report goes out. By default on its last day at 18:00; the owner can pick another day and time
 * for a month (they close the month on different days, sometimes a few days into the next one).
 */
interface MonthlyPlan { at?: string; from?: string; to?: string }
async function monthlyDates(): Promise<Record<string, MonthlyPlan>> {
  const rows = await query<{ value: any }>(`SELECT value FROM app_meta WHERE key = 'monthly_report_dates'`);
  const dates = rows[0]?.value?.dates;
  if (!dates || typeof dates !== 'object') return {};
  // Before the days could be picked, a month held only its time as a string.
  return Object.fromEntries(Object.entries(dates).map(([m, v]) => [m, typeof v === 'string' ? { at: v } : (v as MonthlyPlan)]));
}
const monthlyDueAt = (month: string, dates: Record<string, MonthlyPlan>) => dates[month]?.at || `${monthLastDay(month)}T${MONTHLY_REPORT_TIME}`;
/** Which days a month's report covers: the owner's pick, or the whole month. */
/** Where a month's report starts by default: its 1st, or the day the kassa was set to 0 ("Kassani 0 qilish") in that month. */
const monthStart = (month: string, zero: string | null) => (zero && zero.slice(0, 7) === month && zero > `${month}-01` ? zero : `${month}-01`);
const zeroDay = async () => (await kassaStart().catch(() => null))?.date ?? null;
const monthlyRange = (month: string, dates: Record<string, MonthlyPlan>, zero: string | null) => ({ from: dates[month]?.from || monthStart(month, zero), to: dates[month]?.to || monthLastDay(month) });
const monthlyCustom = (month: string, dates: Record<string, MonthlyPlan>) => Boolean(dates[month]?.at || dates[month]?.from || dates[month]?.to);

/** Which time each month was last sent for: { sent: { 'YYYY-MM': 'YYYY-MM-DDTHH:MM' } } (the old { month } is read too). */
async function monthlySent(): Promise<Record<string, string>> {
  const rows = await query<{ value: any }>(`SELECT value FROM app_meta WHERE key = 'monthly_report'`);
  const v = rows[0]?.value ?? {};
  const sent: Record<string, string> = { ...(v.sent ?? {}) };
  if (typeof v.month === 'string' && !sent[v.month]) sent[v.month] = `${monthLastDay(v.month)}T${MONTHLY_REPORT_TIME}`;
  return sent;
}

/**
 * Sends a month's report once its time has come (its last day at 18:00, or the day the owner picked), once per
 * that time: if the owner moves the time later, it goes again then. Claimed in app_meta so two requests never both send.
 */
async function deliverMonthlyReport(): Promise<{ sent: boolean; reason?: string; month?: string }> {
  const now = tashkentNowLocal();
  const dates = await monthlyDates();
  const sent = await monthlySent();
  const thisMonth = now.slice(0, 7);
  let reason = 'not-due';
  for (const month of [prevMonth(thisMonth), thisMonth]) {
    const due = monthlyDueAt(month, dates);
    // Why nothing went: 'early' on the day before its time, 'already-sent' for a time that passed in the last two days.
    if (sent[month] === due) { if (now >= due && reason === 'not-due' && now.slice(0, 10) <= addDays(due.slice(0, 10), 2)) reason = 'already-sent'; continue; }
    if (now < due) { if (due.slice(0, 10) === now.slice(0, 10)) reason = 'early'; continue; }
    // A missed default time is caught up within two days (the site was not reachable); never weeks later.
    if (!dates[month]?.at && now.slice(0, 10) > addDays(due.slice(0, 10), 2)) continue;
    const key = `${month}@${due}`;
    if (monthlySentFor === key) { reason = 'already-sent'; continue; }
    const next = { ...sent, [month]: due };
    for (const m of Object.keys(next)) if (m < prevMonth(prevMonth(thisMonth))) delete next[m];
    const claimed = await query(
      `INSERT INTO app_meta (key, value) VALUES ('monthly_report', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        WHERE COALESCE(app_meta.value->'sent'->>$2, CASE WHEN app_meta.value->>'month' = $2 THEN $4 END) IS DISTINCT FROM $3
       RETURNING key`,
      [JSON.stringify({ sent: next }), month, due, `${monthLastDay(month)}T${MONTHLY_REPORT_TIME}`],
    );
    monthlySentFor = key;
    if (!claimed.length) { reason = 'already-sent'; continue; }
    try {
      const result = await sendMonthlyReport(month, monthlyRange(month, dates, await zeroDay()));
      return result === 'sent' ? { sent: true, month } : { sent: false, reason: result, month };
    } catch (error) {
      monthlySentFor = null;
      await query(`INSERT INTO app_meta (key, value) VALUES ('monthly_report', $1::jsonb)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify({ sent })]);
      if (error instanceof HttpError && error.status === 400) return { sent: false, reason: 'not-connected' };
      throw error;
    }
  }
  return { sent: false, reason };
}
let monthlySentFor: string | null = null;

// The owner picks when a month's report goes out (or goes back to the last day, 18:00).
route('GET', '/telegram/monthly-date', 'owner', async (ctx) => {
  const month = String(ctx.query.month ?? todayTashkent().slice(0, 7));
  if (!MONTH_RE.test(month)) throw new HttpError(400, 'Oyni toʻgʻri tanlang');
  const dates = await monthlyDates();
  const sent = await monthlySent();
  return { ...monthlyPlanView(month, dates, await zeroDay()), sentAt: sent[month] ?? null };
});
function monthlyPlanView(month: string, dates: Record<string, MonthlyPlan>, zero: string | null) {
  return { month, at: monthlyDueAt(month, dates), ...monthlyRange(month, dates, zero), custom: monthlyCustom(month, dates),
    defaultAt: `${monthLastDay(month)}T${MONTHLY_REPORT_TIME}`, defaultFrom: monthStart(month, zero), defaultTo: monthLastDay(month) };
}
/** The days a month's report may cover: from the month before's 1st to 15 days after the month ends, at most 62 days. */
function checkRange(month: string, from: string, to: string) {
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) throw new HttpError(400, 'Kunlarni toʻgʻri tanlang');
  if (from > to) throw new HttpError(400, '“Dan” kuni “Gacha” kunidan keyin boʻlmasin');
  if (from < `${prevMonth(month)}-01` || to > addDays(monthLastDay(month), 15)) throw new HttpError(400, 'Kunlar shu oy atrofida boʻlsin');
  if (to < `${month}-01`) throw new HttpError(400, '“Gacha” kuni shu oyga yetib kelsin');
  if ((Date.parse(to) - Date.parse(from)) / 86400_000 > 62) throw new HttpError(400, 'Davr koʻpi bilan 2 oy boʻlsin');
}

route('PUT', '/telegram/monthly-date', 'owner', async (ctx) => {
  const month = String(ctx.body?.month ?? '');
  const thisMonth = todayTashkent().slice(0, 7);
  if (!MONTH_RE.test(month) || month < prevMonth(thisMonth) || month > thisMonth) throw new HttpError(400, 'Faqat shu oy yoki oʻtgan oy uchun vaqt belgilanadi');
  const at = ctx.body?.at == null || ctx.body.at === '' ? null : String(ctx.body.at);
  const from = ctx.body?.from ? String(ctx.body.from) : null;
  const to = ctx.body?.to ? String(ctx.body.to) : null;
  if (from || to) checkRange(month, from ?? `${month}-01`, to ?? monthLastDay(month));
  if ((at ?? `${monthLastDay(month)}T${MONTHLY_REPORT_TIME}`).slice(0, 10) < (to ?? monthLastDay(month))) throw new HttpError(400, 'Hisobot davr tugamasdan oldin yuborilmaydi');
  if (at !== null) {
    if (!LOCAL_AT_RE.test(at) || Number.isNaN(Date.parse(`${at}:00Z`))) throw new HttpError(400, 'Sana va vaqtni toʻgʻri tanlang');
    if (at.slice(0, 10) < `${month}-01`) throw new HttpError(400, 'Hisobot oy boshlanmasdan oldin yuborilmaydi');
    if (at.slice(0, 10) > addDays(monthLastDay(month), 15)) throw new HttpError(400, 'Oy tugaganidan keyin koʻpi bilan 15 kun ichida boʻlsin');
  }
  const dates = await monthlyDates();
  const zero = await zeroDay();
  const plan: MonthlyPlan = { ...(at ? { at } : {}), ...(from && from !== monthStart(month, zero) ? { from } : {}), ...(to && to !== monthLastDay(month) ? { to } : {}) };
  if (Object.keys(plan).length) dates[month] = plan; else delete dates[month];
  for (const m of Object.keys(dates)) if (m < prevMonth(thisMonth)) delete dates[m];
  await query(
    `INSERT INTO app_meta (key, value) VALUES ('monthly_report_dates', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify({ dates })],
  );
  await audit(null, ctx.user, 'monthly_date_set', 'telegram', null, { month, at, from, to });
  return monthlyPlanView(month, dates, zero);
});

// Reyslar jadvali: the owner keeps the list of trips (Avto/Avia, the day each left, the day it comes) here
// instead of a pinned Telegram message, and every morning at its time the list goes out by itself.
interface TripRow { id: string; transport: 'Avto' | 'Avia'; sent: string; arrive: string | null; arrived: boolean }
interface TripSchedule { rows: TripRow[]; time: string; enabled: boolean }
const TRIP_TIME_DEFAULT = '09:00';
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
async function tripSchedule(): Promise<TripSchedule> {
  const v = (await query<{ value: any }>(`SELECT value FROM app_meta WHERE key = 'trip_schedule'`))[0]?.value || {};
  return { rows: Array.isArray(v.rows) ? v.rows : [], time: TIME_RE.test(v.time) ? v.time : TRIP_TIME_DEFAULT, enabled: v.enabled !== false };
}
const ddmm = (day: string) => `${day.slice(8, 10)}.${day.slice(5, 7)}`;
/** Avto first, then Avia, each by the day it left: "Avto 22.11 - kelish kuni 14.12". */
function tripLines(rows: TripRow[]) {
  const sorted = [...rows].sort((a, b) => (a.transport === b.transport ? a.sent.localeCompare(b.sent) : a.transport === 'Avto' ? -1 : 1));
  return sorted.map((r) => `${r.transport} ${ddmm(r.sent)} - ${r.arrived ? 'keldi ✅' : r.arrive ? `kelish kuni ${ddmm(r.arrive)}` : 'kelish kuni aniq emas'}`);
}
async function tripScheduleText(): Promise<string | null> {
  const { rows } = await tripSchedule();
  if (!rows.length) return null;
  const today = todayTashkent();
  const todays = rows.filter((r) => !r.arrived && r.arrive === today).map((r) => `${r.transport} ${ddmm(r.sent)}`);
  return messageText('tripSchedule', { sana: dayLabel(today), reyslar: tripLines(rows).join('\n'), bugun: todays.join(', ') || null });
}
async function sendTripSchedule(): Promise<'sent' | 'off' | 'empty' | 'nobody'> {
  if (!(await getTelegram())?.chatId) throw new HttpError(400, 'Telegram ulanmagan');
  if (!(await tripSchedule()).rows.length) return 'empty';
  const text = await tripScheduleText();
  if (!text) return 'off';
  return (await sendReport(text, 'tripSchedule')) ? 'sent' : 'nobody';
}
/** Once a day after its time (Tashkent), from the clock (/cron/daily, every 5 minutes around 9:00) and from requests. */
async function deliverTripSchedule(): Promise<{ sent: boolean; reason?: string }> {
  const plan = await tripSchedule();
  if (!plan.enabled || !plan.rows.length) return { sent: false, reason: 'off' };
  const now = tashkentNowLocal();
  const day = now.slice(0, 10);
  if (now.slice(11, 16) < plan.time) return { sent: false, reason: 'early' };
  // Not hours late: a morning list that comes in the evening is of no use.
  const [h, m] = plan.time.split(':').map(Number);
  const lateBy = (Number(now.slice(11, 13)) * 60 + Number(now.slice(14, 16))) - (h * 60 + m);
  if (lateBy > 180) return { sent: false, reason: 'missed' };
  if (tripSentOn === day) return { sent: false, reason: 'already-sent' };
  const claimed = await query(
    `INSERT INTO app_meta (key, value) VALUES ('trip_schedule_sent', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      WHERE app_meta.value->>'day' IS DISTINCT FROM $2 RETURNING key`,
    [JSON.stringify({ day }), day],
  );
  tripSentOn = day;
  if (!claimed.length) return { sent: false, reason: 'already-sent' };
  try {
    const r = await sendTripSchedule();
    return r === 'sent' ? { sent: true } : { sent: false, reason: r };
  } catch (error) {
    tripSentOn = null;
    await query(`DELETE FROM app_meta WHERE key = 'trip_schedule_sent'`);
    if (error instanceof HttpError && error.status === 400) return { sent: false, reason: 'not-connected' };
    throw error;
  }
}
let tripSentOn: string | null = null;

route('GET', '/trips/schedule', 'messages.manage', async () => {
  const plan = await tripSchedule();
  const sent = (await query<{ value: any; updated_at: string }>(`SELECT value, updated_at FROM app_meta WHERE key = 'trip_schedule_sent'`))[0];
  return { ...plan, lines: tripLines(plan.rows), sentAt: sent?.updated_at ?? null };
});

route('PUT', '/trips/schedule', 'messages.manage', async (ctx) => {
  const b = ctx.body || {};
  const raw = Array.isArray(b.rows) ? b.rows.slice(0, 60) : [];
  const rows: TripRow[] = [];
  for (const r of raw) {
    const transport = r?.transport === 'Avia' ? 'Avia' : r?.transport === 'Avto' ? 'Avto' : null;
    const sent = String(r?.sent ?? '');
    const arrive = r?.arrive ? String(r.arrive) : null;
    if (!transport) throw new HttpError(400, 'Avto yoki Avia ni tanlang');
    if (!DATE_RE.test(sent)) throw new HttpError(400, 'Reys ketgan kunni kiriting');
    if (arrive && !DATE_RE.test(arrive)) throw new HttpError(400, 'Kelish kuni notoʻgʻri');
    if (arrive && arrive < sent) throw new HttpError(400, `${transport} ${ddmm(sent)}: kelish kuni ketgan kundan oldin boʻlmaydi`);
    rows.push({ id: typeof r?.id === 'string' && /^[\w-]{1,40}$/.test(r.id) ? r.id : randomUUID(), transport, sent, arrive, arrived: r?.arrived === true });
  }
  const old = await tripSchedule();
  const time = b.time === undefined ? old.time : String(b.time);
  if (!TIME_RE.test(time)) throw new HttpError(400, 'Vaqtni toʻgʻri kiriting');
  const plan: TripSchedule = { rows, time, enabled: b.enabled === undefined ? old.enabled : b.enabled !== false };
  await query(`INSERT INTO app_meta (key, value) VALUES ('trip_schedule', $1::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify(plan)]);
  await audit(null, ctx.user, 'trip_schedule_save', 'telegram', null, { rows: rows.length, time, enabled: plan.enabled });
  return { ...plan, lines: tripLines(rows) };
});

route('POST', '/trips/schedule/send', 'messages.manage', async (ctx) => {
  const r = await sendTripSchedule();
  if (r === 'empty') throw new HttpError(400, 'Jadvalda reys yoʻq');
  if (r === 'off') throw new HttpError(400, 'Reyslar jadvali xabari oʻchirilgan. Pastdagi roʻyxatda uni yoqing');
  if (r === 'nobody') throw new HttpError(400, 'Reyslar jadvali hech kimga belgilanmagan. Pastda “Qayerga boradi” ni tanlang');
  await audit(null, ctx.user, 'trip_schedule_send', 'telegram', null, {});
  return { ok: true };
});

// "Hozir yuborish": the owner sends a month's report whenever they like (this month so far, or an earlier one).
route('POST', '/telegram/send-monthly', 'owner', async (ctx) => {
  const today = todayTashkent();
  const month = String(ctx.body?.month ?? today.slice(0, 7)).trim();
  if (!MONTH_RE.test(month) || month > today.slice(0, 7)) throw new HttpError(400, 'Oyni toʻgʻri tanlang');
  // Other days than the whole month: "2-noyabr – 2-dekabr".
  const start = monthStart(month, await zeroDay());
  let range = ctx.body?.from || ctx.body?.to ? { from: String(ctx.body.from ?? start), to: String(ctx.body.to ?? monthLastDay(month)) } : undefined;
  if (!range && start !== `${month}-01`) range = { from: start, to: monthLastDay(month) };
  if (range) { checkRange(month, range.from, range.to); if (range.from > today) throw new HttpError(400, 'Bu kunlar hali kelmagan'); }
  const result = await sendMonthlyReport(month, range);
  if (result === 'off') throw new HttpError(400, 'Oylik hisobot oʻchirilgan. Pastdagi roʻyxatda uni yoqing');
  if (result === 'nobody') throw new HttpError(400, 'Oylik hisobot hech kimga belgilanmagan. Pastda “Qayerga boradi” ni tanlang');
  await audit(null, ctx.user, 'telegram_monthly_send', 'telegram', null, { month, ...range });
  return { ok: true, month };
});

/** Every table except sign-in sessions; passwords and the bot token are left out. */
async function backupData() {
  const tables = await query<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name NOT IN ('app_sessions', 'login_attempts', 'telegram_inbox', 'push_subscriptions')
      ORDER BY table_name`,
  );
  const data: Record<string, unknown[]> = {};
  for (const { name } of tables) {
    let rows = await query(`SELECT * FROM "${name.replace(/"/g, '')}"`);
    if (name === 'app_users') rows = rows.map(({ password_hash, ...u }: any) => u);
    if (name === 'app_meta') rows = rows.filter((r: any) => !String(r.key).startsWith('telegram') && r.key !== 'push_vapid');
    data[name] = rows;
  }
  const counts = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length]));
  const json = JSON.stringify({ app: 'laylak-cargo-kassa', created_at: new Date().toISOString(), counts, tables: data });
  return { gz: gzipSync(json), counts };
}

// The kassa was handed over (inkassa) on 8 October 2026, so the evening files never reach back before the 9th;
// after the next inkassa expense they start again from the day after it.
const KASSA_FROM = '2026-10-09';

async function kassaPeriodStart(date: string) {
  const rows = await query(
    `SELECT MAX((spent_at AT TIME ZONE '${TZ}')::date)::text AS day FROM expenses
      WHERE voided_at IS NULL AND category = 'inkassa' AND spent_at < ($1::date)::timestamp AT TIME ZONE '${TZ}'`,
    [date],
  );
  const after = rows[0]?.day ? addDays(rows[0].day, 1) : KASSA_FROM;
  let start = after > KASSA_FROM ? after : KASSA_FROM;
  // "Kassani 0 qilish": the files start on the day the kassa was set to 0.
  const zero = (await kassaStart().catch(() => null))?.date;
  if (zero && zero <= date && zero > start) start = zero;
  return start > date ? date : start < addDays(date, -365) ? addDays(date, -365) : start;
}

/** The Excel books from the Kassa and Operatsiyalar pages, for `from`..`to`, as the day's report attachments. */
async function reportWorkbooks(from: string, to: string) {
  // Rows go through JSON so dates are ISO strings, exactly as the browser gets them.
  const plain = <T,>(value: unknown) => JSON.parse(JSON.stringify(value)) as T;
  const [month, payments] = await Promise.all([
    balanceMonth(from, to, (await allBranches()).map((b) => b.id)),
    query(`SELECT ${PAYMENT_COLUMNS} FROM payments p LEFT JOIN clients c ON c.code = p.client_code
            WHERE ${RANGE_SQL(1, 2)} ORDER BY p.paid_at`, [from, to]),
  ]);
  const label = (c: string) => EXPENSE_LABELS[c] ?? c;
  const buf = (bytes: Uint8Array) => Buffer.from(bytes);
  return {
    kassaCash: buf(kassaXlsx(plain<BalanceMonth>(month), 'cash', label, to)),
    kassaCard: buf(kassaXlsx(plain<BalanceMonth>(month), 'card', label, to)),
    operations: buf(otchyotXlsx(plain<Payment[]>(payments))),
    payments: payments.length,
  };
}

async function sendDailyReport(date: string) {
  if (!(await getTelegram())?.chatId) throw new HttpError(400, 'Telegram ulanmagan');
  // Switched off: no summary text, but the Excel files and the backup still come.
  const text = await dailyReportText(date);
  if (text) await sendMessage(text, undefined, 'dailyReport');
  const from = await kassaPeriodStart(date);
  const span = from === date ? dayLabel(date) : `${dayLabel(from)} – ${dayLabel(date)}`;
  try {
    const books = await reportWorkbooks(from, date);
    const month = (await excelMonth().catch(() => null)) ?? date.slice(0, 7);
    // Each file on its own: one that fails does not keep the others from going.
    const files: Array<[Buffer, string, string]> = [
      [books.kassaCash, excelFileName('kassa_naxt', month), `📗 1-kassa (naqd) · ${span}`],
      [books.kassaCard, excelFileName('kassa_karta', month), `📗 2-kassa (karta) · ${span}`],
      [books.operations, excelFileName('otchyot', month), `📘 Otchyot · ${span}\n${books.payments} ta toʻlov`],
    ];
    const failed: string[] = [];
    for (const [data, name, caption] of files) {
      try { await sendDocument(data, name, caption); } catch (error) { console.error('Daily Excel failed', name, error); failed.push(name); }
    }
    if (failed.length) await sendMessage(`⚠️ Yuborilmadi: ${failed.join(', ')}. Saytdagi Balans va Operatsiyalar sahifasidan yuklab olsa boʻladi.`).catch(() => {});
  } catch (error) {
    // The report itself already went out; a failed file must not stop the backup or resend the report.
    console.error('Daily Excel failed', error);
    await sendMessage('⚠️ Bugungi Excel fayllarni yuborib boʻlmadi. Ularni saytdagi Balans va Operatsiyalar sahifasidan yuklab olsa boʻladi.').catch(() => {});
  }
  const { gz, counts } = await backupData();
  await sendDocument(gz, `laylak-zaxira-${date}.json.gz`,
    `🗄 Zaxira nusxa · ${dayLabel(date)}\n${counts.payments ?? 0} toʻlov, ${counts.clients ?? 0} mijoz, ${counts.attendance ?? 0} davomat yozuvi`);
}

/** Code the owner types in a group to link it; made from the bot token, so only the kassa knows it. */
const groupCode = (token: string) => String(100000 + (createHash('sha256').update(`group:${token}`).digest().readUInt32BE(0) % 900000));

/** The code one person sends the bot to link their own chat; made from the token and their id. */
const personCode = (token: string, userId: string) => `K${String(10_000_000 + (createHash('sha256').update(`person:${token}:${userId}`).digest().readUInt32BE(0) % 90_000_000))}`;

/** What one person sees about their own Telegram: linked or not, and which messages the owner gave them. */
async function myTelegram(userId: string) {
  const config = await getTelegram();
  if (!config?.chatId) return { telegram: null };
  const [rows, settings] = await Promise.all([
    query(`SELECT chat_name, linked_at FROM telegram_people WHERE user_id = $1`, [userId]),
    getTemplateSettings(),
  ]);
  const messages = STAFF_TEMPLATES.filter((k) => !settings.off.includes(k) && settings.chats?.[k]?.staff?.includes(userId));
  return { telegram: {
    botName: config.botName, linked: Boolean(rows[0]), chatName: rows[0]?.chat_name ?? null,
    code: rows[0] ? null : personCode(config.token, userId), messages,
  } };
}

// Anyone can link their own Telegram to the kassa bot; the owner decides on the Xabarlar page what they get.
route('GET', '/telegram/me', 'user', async (ctx) => myTelegram(ctx.user!.id));

route('POST', '/telegram/me/check', 'user', async (ctx) => {
  const config = await getTelegram();
  if (!config?.chatId) throw new HttpError(400, 'Telegram bot hali ulanmagan');
  const code = personCode(config.token, ctx.user!.id);
  const updates: any[] = await recentUpdates(config);
  const match = updates.reverse().find((u) => typeof u.message?.text === 'string' && u.message.text.includes(code) && u.message.chat?.type === 'private');
  if (!match) throw new HttpError(404, `Botga hali kod kelmadi. @${config.botName} ni ochib, “Start” bosing yoki ${code} deb yozing`);
  const chat = match.message.chat;
  const name = [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || 'Telegram';
  await query(
    `INSERT INTO telegram_people (user_id, chat_id, chat_name) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET chat_id = EXCLUDED.chat_id, chat_name = EXCLUDED.chat_name, linked_at = NOW()`,
    [ctx.user!.id, chat.id, name],
  );
  await tg(config.token, 'sendMessage', { chat_id: chat.id, text: `✅ ${ctx.user!.full_name}, Laylak Cargo kassa ulandi. Qaysi xabarlar kelishini Ega belgilaydi.` }).catch(() => undefined);
  await audit(null, ctx.user, 'telegram_person_link', 'user', ctx.user!.id, { chat: name });
  return myTelegram(ctx.user!.id);
});

route('DELETE', '/telegram/me', 'user', async (ctx) => {
  await query(`DELETE FROM telegram_people WHERE user_id = $1`, [ctx.user!.id]);
  await audit(null, ctx.user, 'telegram_person_unlink', 'user', ctx.user!.id, {});
  return myTelegram(ctx.user!.id);
});

// Who linked their Telegram, for the owner to pick per message.
route('GET', '/telegram/people', 'messages.manage', async () => {
  const items = await query(
    `SELECT u.id, u.full_name, u.username, u.role, u.is_active, p.chat_name, p.linked_at
       FROM telegram_people p JOIN app_users u ON u.id = p.user_id ORDER BY u.full_name`,
  );
  const [{ n }] = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM app_users u WHERE u.is_active AND NOT EXISTS (SELECT 1 FROM telegram_people p WHERE p.user_id = u.id)`);
  return { items, notLinked: n };
});

route('DELETE', '/telegram/people/:id', 'messages.manage', async (ctx) => {
  if (!/^[0-9a-f-]{36}$/i.test(ctx.params.id)) throw new HttpError(404, 'Xodim topilmadi');
  await query(`DELETE FROM telegram_people WHERE user_id = $1`, [ctx.params.id]);
  await audit(null, ctx.user, 'telegram_person_unlink', 'user', ctx.params.id, {});
  return { ok: true };
});

async function telegramView(config: Awaited<ReturnType<typeof getTelegram>>) {
  if (!config) return { telegram: null };
  const errors = config.chatId ? await getTelegramErrors() : [];
  return { telegram: {
    groupPayments: config.groupPayments !== false, groupCancels: config.groupCancels !== false, reportTime: reportTimeOf(config),
    errors: errors.filter((e) => e.chat === 'personal' || config.groupId),
    botName: config.botName, connected: Boolean(config.chatId), chatName: config.chatName || null, code: config.chatId ? null : config.code,
    groupName: config.groupId ? config.groupName || 'Guruh' : null, groupPaused: Boolean(config.groupId && config.groupPaused), personalPaused: Boolean(config.personalPaused), groupCode: config.chatId && !config.groupId ? groupCode(config.token) : null,
  } };
}

route('GET', '/telegram', 'messages.manage', async () => telegramView(await getTelegram()));

// Message texts: the owner's own words for each Telegram message (defaults live in src/lib/tgTemplates.ts).
route('GET', '/telegram/templates', 'messages.manage', async () => getTemplateSettings());

const userIds = (list: unknown[]) => [...new Set<string>(list.filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)))].slice(0, 100);

route('PUT', '/telegram/templates', 'messages.manage', async (ctx) => {
  const key = String(ctx.body?.key || '') as TemplateKey;
  if (!TEMPLATE_BY_KEY[key]) throw new HttpError(400, 'Bunday xabar yoʻq');
  const change: { text?: string | null; on?: boolean; chats?: TemplateChats } = {};
  if ('text' in (ctx.body || {})) change.text = ctx.body.text == null ? null : String(ctx.body.text);
  if (typeof ctx.body?.on === 'boolean') change.on = ctx.body.on;
  const chats = ctx.body?.chats;
  if (chats && typeof chats === 'object') {
    if (OWNER_ONLY_TEMPLATES.includes(key)) throw new HttpError(400, `${TEMPLATE_BY_KEY[key].title} faqat sizga keladi`);
    change.chats = {};
    if (typeof chats.personal === 'boolean') change.chats.personal = chats.personal;
    if (typeof chats.group === 'boolean') change.chats.group = chats.group;
    if (Array.isArray(chats.staff)) {
      if (!STAFF_TEMPLATES.includes(key)) throw new HttpError(400, 'Bu xabar xodimlarga yuborilmaydi');
      change.chats.staff = userIds(chats.staff);
    }
    const push = chats.push;
    if (push && typeof push === 'object') {
      change.chats.push = {};
      if (typeof push.owner === 'boolean') change.chats.push.owner = push.owner;
      if (Array.isArray(push.staff)) {
        if (!STAFF_TEMPLATES.includes(key)) throw new HttpError(400, 'Bu xabar xodimlarga yuborilmaydi');
        change.chats.push.staff = userIds(push.staff);
      }
    }
  }
  const settings = await saveTemplate(key, change);
  const action = change.chats ? 'telegram_template_chats' : change.on === undefined ? 'telegram_template' : change.on ? 'telegram_template_on' : 'telegram_template_off';
  await audit(null, ctx.user, action, 'telegram', null, { key, ...change.chats, staff: change.chats?.staff?.length, push: change.chats?.push && { owner: change.chats.push.owner, staff: change.chats.push.staff?.length } });
  return settings;
});

// The sent list: the newest messages first, with where they went and whether they arrived.
route('GET', '/telegram/log', 'messages.manage', async (ctx) => {
  const limit = Math.min(Math.max(Number(ctx.query.limit) || 40, 1), 200);
  const [items, total] = await Promise.all([
    query(`SELECT id, at, template, chat, ok, text, error FROM telegram_log ORDER BY id DESC LIMIT $1`, [limit]),
    query(`SELECT COUNT(*)::int AS n FROM telegram_log`),
  ]);
  return { items, total: total[0].n };
});

// A sample of one message sent to the owner's own chat, exactly as it would arrive.
route('POST', '/telegram/templates/test', 'messages.manage', async (ctx) => {
  const config = await getTelegram();
  if (!config?.chatId) throw new HttpError(400, 'Telegram ulanmagan');
  const key = String(ctx.body?.key || '') as TemplateKey;
  if (!TEMPLATE_BY_KEY[key]) throw new HttpError(400, 'Bunday xabar yoʻq');
  const text = ctx.body?.text == null ? '' : String(ctx.body.text).slice(0, MAX_TEMPLATE_LENGTH);
  const html = renderTemplate(text.trim() || TEMPLATE_BY_KEY[key].text, sampleValues(key));
  await sendMessage(`🧪 Namuna\n\n${html}`, 10_000, 'test');
  return { ok: true };
});

// What the group gets: payment pictures, cancel alerts, or both. The owner's own chat still gets everything.
route('PUT', '/telegram/group/kinds', 'messages.manage', async (ctx) => {
  const config = await getTelegram();
  if (!config?.groupId) throw new HttpError(400, 'Guruh ulanmagan');
  const next = { ...config, groupPayments: ctx.body?.payments !== false, groupCancels: ctx.body?.cancels !== false };
  await saveTelegram(next);
  await audit(null, ctx.user, 'telegram_group_kinds', 'telegram', null, { payments: next.groupPayments, cancels: next.groupCancels });
  return telegramView(next);
});

route('PUT', '/telegram', 'owner', async (ctx) => {
  const token = str(ctx.body?.token, 100);
  if (!/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/.test(token)) throw new HttpError(400, 'Bot tokeni notoʻgʻri. @BotFather bergan tokenni toʻliq nusxalang');
  const me = await tg(token, 'getMe', {});
  const config = { token, botName: me.username, code: String(randomInt(100000, 999999)) };
  await saveTelegram(config);
  await audit(null, ctx.user, 'telegram_set', 'telegram', null, { bot: me.username });
  return telegramView(config);
});

// The owner opens the bot and presses Start with the code; we read the bot's messages to find their chat.
route('POST', '/telegram/check', 'owner', async (ctx) => {
  const config = await getTelegram();
  if (!config) throw new HttpError(400, 'Avval bot tokenini kiriting');
  if (config.chatId) return telegramView(config);
  // The newest 100 updates: older ones (a busy group) would otherwise hide the one we need.
  const updates: any[] = await recentUpdates(config);
  const match = updates.reverse().find((u) => typeof u.message?.text === 'string' && u.message.text.includes(config.code) && u.message.chat?.type === 'private');
  if (!match) throw new HttpError(404, `Botga hali kod kelmadi. @${config.botName} ni ochib, “Start” bosing yoki ${config.code} deb yozing`);
  const chat = match.message.chat;
  const next = { ...config, chatId: chat.id, chatName: [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || 'Telegram' };
  await saveTelegram(next);
  await tg(config.token, 'sendMessage', { chat_id: chat.id, text: '✅ Laylak Cargo kassa ulandi. Har kuni kechqurun shu yerga hisobot va zaxira nusxa keladi.' });
  await audit(null, ctx.user, 'telegram_connect', 'telegram', null, { chat: next.chatName });
  return telegramView(next);
});

// Linking a group: someone writes "/start@bot <code>" in it (the code is only on this page), or the
// owner's own account adds the bot. A stranger adding the bot to their group gets nothing. In a group
// with topics, messages go to the topic where the code was written.
route('POST', '/telegram/group', 'owner', async (ctx) => {
  const config = await getTelegram();
  if (!config?.chatId) throw new HttpError(400, 'Avval botni oʻzingizga ulang');
  // The newest 100 updates: older ones (a busy group) would otherwise hide the one we need.
  const updates: any[] = await recentUpdates(config);
  const code = groupCode(config.token);
  const inGroup = updates.map((u) => u.message).filter((m) => m && ['group', 'supergroup'].includes(m.chat?.type));
  const added = [...inGroup].reverse().find((m) => (typeof m.text === 'string' && m.text.includes(code))
    || (m.from?.id === config.chatId && (m.new_chat_members || []).some((u: any) => u.username === config.botName)));
  if (!added) throw new HttpError(404, `Guruh topilmadi. Guruhda /start@${config.botName} ${code} deb yozing, keyin qayta bosing`);
  const threadId: number | undefined = added.is_topic_message && added.message_thread_id ? added.message_thread_id : undefined;
  let groupId: number = added.chat.id;
  const moved = inGroup.find((m) => m.chat.id === groupId && m.migrate_to_chat_id);
  if (moved) groupId = moved.migrate_to_chat_id;
  const next = { ...config, groupId, groupThreadId: threadId, groupName: added.chat.title || 'Guruh' };
  const hello = (chatId: number) => tg(config.token, 'sendMessage', {
    chat_id: chatId, ...(threadId ? { message_thread_id: threadId } : {}),
    text: '✅ Laylak Cargo kassa: bu yerga toʻlov rasmlari va bekor qilingan toʻlovlar haqida xabar keladi.',
  });
  try {
    await hello(groupId);
  } catch (error) {
    if (!(error instanceof ChatMoved)) throw error;
    next.groupId = error.chatId;
    await hello(next.groupId);
  }
  await saveTelegram(next);
  await audit(null, ctx.user, 'telegram_group', 'telegram', null, { group: next.groupName });
  return telegramView(next);
});

// Stop or resume messages to the group without unlinking it; the owner's own chat is not affected.
route('PUT', '/telegram/group/pause', 'messages.manage', async (ctx) => {
  const config = await getTelegram();
  if (!config?.groupId) throw new HttpError(400, 'Guruh ulanmagan');
  const paused = ctx.body?.paused === true;
  const next = { ...config, groupPaused: paused };
  await saveTelegram(next);
  await audit(null, ctx.user, paused ? 'telegram_group_pause' : 'telegram_group_resume', 'telegram', null, { group: config.groupName });
  return telegramView(next);
});

// Stop or resume payment pictures and alerts in the owner's own chat; the group is not affected, and the
// evening report and backup still come.
route('PUT', '/telegram/personal/pause', 'messages.manage', async (ctx) => {
  const config = await getTelegram();
  if (!config?.chatId) throw new HttpError(400, 'Telegram ulanmagan');
  const paused = ctx.body?.paused === true;
  const next = { ...config, personalPaused: paused };
  await saveTelegram(next);
  await audit(null, ctx.user, paused ? 'telegram_personal_pause' : 'telegram_personal_resume', 'telegram', null, { chat: config.chatName });
  return telegramView(next);
});

// A test message to one chat, so the owner sees at once whether it arrives and, if not, what Telegram said.
route('POST', '/telegram/test', 'messages.manage', async (ctx) => {
  const config = await getTelegram();
  const target = ctx.body?.target === 'group' ? 'group' : 'personal';
  const chatId = target === 'group' ? config?.groupId : config?.chatId;
  if (!config || !chatId) throw new HttpError(400, target === 'group' ? 'Guruh ulanmagan' : 'Telegram ulanmagan');
  const topic = target === 'group' && config.groupThreadId ? { message_thread_id: config.groupThreadId } : {};
  const text = '🔔 Laylak Cargo kassa: sinov xabari. Bu yerga xabarlar yetib kelyapti.';
  try {
    try {
      await tg(config.token, 'sendMessage', { chat_id: chatId, ...topic, text }, 10_000);
    } catch (error) {
      if (!(error instanceof ChatMoved) || target !== 'group') throw error;
      await saveTelegram({ ...config, groupId: error.chatId });
      await tg(config.token, 'sendMessage', { chat_id: error.chatId, ...topic, text }, 10_000);
    }
  } catch (error) {
    await Promise.all([setTelegramError(target, error), logSend('test', target, text, error)]);
    throw error;
  }
  await Promise.all([setTelegramError(target, null), logSend('test', target, text, null)]);
  return telegramView(await getTelegram());
});

route('DELETE', '/telegram/group', 'owner', async (ctx) => {
  const config = await getTelegram();
  if (!config) throw new HttpError(400, 'Telegram ulanmagan');
  const { groupId: _id, groupName: _name, groupThreadId: _thread, groupPaused: _paused, groupPayments: _p, groupCancels: _c, ...rest } = config;
  await saveTelegram(rest);
  await setTelegramError('group', null);
  await audit(null, ctx.user, 'telegram_group_remove', 'telegram', null);
  return telegramView(rest);
});

route('DELETE', '/telegram', 'owner', async (ctx) => {
  const old = await getTelegram();
  if (old?.hookSecret) await tg(old.token, 'deleteWebhook', {}).catch(() => undefined);
  await saveTelegram(null);
  await Promise.all([setTelegramError('personal', null), setTelegramError('group', null)]);
  await audit(null, ctx.user, 'telegram_remove', 'telegram', null);
  return { telegram: null };
});

route('POST', '/telegram/send', 'owner', async () => {
  await sendDailyReport(todayTashkent());
  return { ok: true };
});

// ---------- yetkazish (delivery runs; owner only, kept apart from the kassa) ----------

// Telegram posts every message the bot gets here while the Yetkazish bot is on. The secret it sends
// back proves the call is Telegram's; anything else is refused.
route('POST', '/telegram/hook', 'public', async (ctx) => {
  const config = await getTelegram();
  const secret = ctx.headers['x-telegram-bot-api-secret-token'] || '';
  if (!config?.hookSecret || secret !== config.hookSecret) return { status: 403, body: { ok: false } };
  const message = ctx.body?.message ?? ctx.body?.callback_query?.message;
  try {
    if (ctx.body?.callback_query) await handleBotButton(config, ctx.body.callback_query);
    // A live location moving comes as an edit of the first message.
    else if (ctx.body?.edited_message?.location) await handleLiveLocation(config, ctx.body.edited_message);
    else if (ctx.body?.message) {
      await keepUpdate(ctx.body).catch((e) => console.error('Telegram inbox failed', e));
      await handleBotMessage(config, ctx.body.message);
    }
  } catch (error) {
    console.error('Delivery bot failed', error);
    if (message?.chat?.id === config.chatId) {
      const why = error instanceof HttpError ? error.message : 'Xatolik yuz berdi, qayta urinib koʻring';
      await tg(config.token, 'sendMessage', { chat_id: config.chatId, text: `⚠️ ${why}` }).catch(() => undefined);
    }
  }
  // Always 200: Telegram would otherwise send the same message again and again.
  return { ok: true };
});

function monthRange(value: string | undefined) {
  const month = value && /^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? value : todayTashkent().slice(0, 7);
  const from = `${month}-01`;
  const to = addDays(`${addDays(from, 32).slice(0, 8)}01`, -1);
  return { month, from, to };
}

route('GET', '/delivery', 'owner', async (ctx) => {
  const { month, from, to } = monthRange(ctx.query.month);
  const [trips, draft, start, config] = await Promise.all([loadTrips({ from, to }), getDraft(), startPoint(), getTelegram()]);
  const stops = trips.flatMap((t) => t.stops);
  return {
    month, trips, draft: draft.stops, start,
    bot: { connected: Boolean(config?.chatId), on: Boolean(config?.hookSecret), botName: config?.botName ?? null },
    totals: {
      trips: trips.length, stops: stops.length, done: stops.filter((s) => s.done).length,
      earned: stops.filter((s) => s.collected).reduce((a, s) => a + s.fee, 0), paidStops: stops.filter((s) => s.collected && s.fee > 0).length,
      waiting: stops.filter((s) => !s.collected && s.fee > 0).reduce((a, s) => a + s.fee, 0),
      km: trips.reduce((a, t) => a + t.km, 0),
    },
  };
});

route('POST', '/delivery/bot', 'owner', async (ctx) => {
  const on = ctx.body?.on === true;
  const host = ctx.headers['x-forwarded-host'] || ctx.headers.host;
  const config = await setBotHook(on, host, saveTelegram);
  await audit(null, ctx.user, on ? 'delivery_bot_on' : 'delivery_bot_off', 'telegram', null);
  return { on: Boolean(config.hookSecret) };
});

// Where runs start: a pasted link / "lat, lng", or null for the office from Davomat.
route('PUT', '/delivery/start', 'owner', async (ctx) => {
  const settings = await getDeliverySettings();
  if (ctx.body?.start === null) {
    await saveDeliverySettings({ ...settings, start: null });
  } else {
    const place = await readPlace(str(ctx.body?.place, 2000));
    if (!place) throw new HttpError(400, 'Joy topilmadi. Xarita havolasini yoki “41.31, 69.28” koʻrinishida yozing');
    await saveDeliverySettings({ ...settings, start: { ...place, label: str(ctx.body?.label, MAX_LABEL) || 'Boshlanish' } });
  }
  return { start: await startPoint() };
});

// A run typed on the page: each line a link or coordinates, with an optional name and fee.
route('POST', '/delivery/trips', 'owner', async (ctx) => {
  const rows: any[] = Array.isArray(ctx.body?.stops) ? ctx.body.stops.slice(0, MAX_STOPS + 1) : [];
  if (!rows.length) throw new HttpError(400, 'Kamida bitta manzil kiriting');
  if (rows.length > MAX_STOPS) throw new HttpError(400, `Bir reysda ${MAX_STOPS} tagacha manzil`);
  const errors: Record<string, string> = {};
  const places = await Promise.all(rows.map(async (r, i) => {
    const place = await readPlace(str(r?.place, 2000));
    if (!place) { errors[String(i)] = 'Joy topilmadi'; return null; }
    const fee = Math.round(Number(r?.fee) || 0);
    if (fee < 0 || fee > MAX_FEE) errors[String(i)] = 'Summa notoʻgʻri';
    return { ...place, label: str(r?.label, MAX_LABEL), fee };
  }));
  if (Object.keys(errors).length) return { status: 400, body: { error: 'Baʼzi manzillar topilmadi', fields: errors } };
  const day = typeof ctx.body?.day === 'string' && DATE_RE.test(ctx.body.day) ? ctx.body.day : todayTashkent();
  const trip = await createTrip(places.filter((p) => p !== null), 'site', ctx.user!.full_name, day);
  await audit(null, ctx.user, 'delivery_trip', 'delivery', String(trip.id), { stops: trip.stops.length });
  return { status: 201, body: { trip } };
});

// The locations the bot got but no run was made from yet.
route('POST', '/delivery/draft/plan', 'owner', async (ctx) => {
  const draft = await getDraft();
  if (!draft.stops.length) throw new HttpError(400, 'Botga hali manzil yuborilmagan');
  const trip = await createTrip(draft.stops, 'bot', ctx.user!.full_name);
  await clearDraft();
  return { status: 201, body: { trip } };
});

route('DELETE', '/delivery/draft', 'owner', async () => {
  await clearDraft();
  return { ok: true };
});

route('PUT', '/delivery/stops/:id', 'owner', async (ctx) => {
  const id = Number(ctx.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, 'Manzil topilmadi');
  const b = ctx.body ?? {};
  const sets: string[] = [];
  const params: unknown[] = [];
  if (b.label !== undefined) { params.push(str(b.label, MAX_LABEL)); sets.push(`label = $${params.length}`); }
  if (b.fee !== undefined) {
    const fee = Math.round(Number(b.fee));
    if (!Number.isFinite(fee) || fee < 0 || fee > MAX_FEE) throw new HttpError(400, 'Summa notoʻgʻri');
    params.push(fee); sets.push(`fee = $${params.length}`);
  }
  if (typeof b.done === 'boolean') { params.push(b.done); sets.push(`done = $${params.length}`); }
  // Money taken there: counted only from now on; taking it also means it was delivered.
  if (typeof b.collected === 'boolean') { params.push(b.collected); sets.push(`collected = $${params.length}`); if (b.collected) sets.push('done = TRUE'); }
  if (!sets.length) throw new HttpError(400, 'Oʻzgarish yoʻq');
  params.push(id);
  const rows = await query(`UPDATE delivery_stops SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id::int, position::int, lat, lng, label, fee::float, done, collected`, params);
  if (!rows[0]) throw new HttpError(404, 'Manzil topilmadi');
  return { stop: rows[0] };
});

// The phone's own position while Reys rejimi is open: the same "you have arrived" as from Telegram's live location.
route('POST', '/delivery/location', 'owner', async (ctx) => {
  const lat = Number(ctx.body?.lat), lng = Number(ctx.body?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new HttpError(400, 'Joylashuv notoʻgʻri');
  const stop = await checkArrival({ lat, lng });
  // The screen is open, so it shows the stop itself; a notification would only repeat it.
  return { arrived: stop ? { id: stop.id, delivery_id: stop.delivery_id } : null };
});

// ---------- web push (site notifications on top of other apps) ----------

route('GET', '/push/key', 'user', async () => ({ key: (await vapid()).publicKey }));

// Everyone who could get site notifications, and on how many devices they switched them on (Xabarlar page).
route('GET', '/push/people', 'messages.manage', async () => {
  const items = await query(
    `SELECT u.id, u.full_name, u.role, (SELECT COUNT(*)::int FROM push_subscriptions s WHERE s.user_id = u.id) AS devices
       FROM app_users u WHERE u.is_active ORDER BY (u.role = 'owner') DESC, u.full_name`,
  );
  return { items };
});

route('POST', '/push/subscribe', 'user', async (ctx) => {
  if (!(await saveSubscription(ctx.user!.id, ctx.body?.subscription))) throw new HttpError(400, 'Bildirishnoma manzili notoʻgʻri');
  return { ok: true };
});

route('POST', '/push/unsubscribe', 'user', async (ctx) => {
  await dropSubscription(ctx.user!.id, str(ctx.body?.endpoint, 1000));
  return { ok: true };
});

route('POST', '/push/test', 'user', async (ctx) => {
  const n = await pushTo({ users: [ctx.user!.id] }, { title: '🔔 Laylak Cargo', body: 'Bildirishnomalar ishlayapti. Kassa xabarlari shunday chiqadi.', url: '/#/', tag: 'test' });
  if (!n) throw new HttpError(400, 'Bildirishnoma yuborilmadi. Shu qurilmada qayta yoqib koʻring');
  return { devices: n };
});

route('DELETE', '/delivery/trips/:id', 'owner', async (ctx) => {
  const id = Number(ctx.params.id);
  const rows = Number.isInteger(id) ? await query(`DELETE FROM deliveries WHERE id = $1 RETURNING id`, [id]) : [];
  if (!rows[0]) throw new HttpError(404, 'Reys topilmadi');
  await audit(null, ctx.user, 'delivery_trip_delete', 'delivery', String(id));
  return { ok: true };
});

// Sends a run to the owner's Telegram, to open the route on the phone in the car.
route('POST', '/delivery/trips/:id/telegram', 'owner', async (ctx) => {
  const [trip] = await loadTrips({ id: Number(ctx.params.id) || 0 });
  if (!trip) throw new HttpError(404, 'Reys topilmadi');
  const config = await getTelegram();
  if (!config?.chatId) throw new HttpError(400, 'Telegram bot ulanmagan');
  const msg = tripMessage(trip, config.siteUrl);
  await tg(config.token, 'sendMessage', { chat_id: config.chatId, text: msg.text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: msg.reply_markup });
  return { ok: true };
});

// Download a backup from the Sozlamalar page. Sent compressed so it stays small.
route('GET', '/backup', 'owner', async (ctx) => {
  const { gz, counts } = await backupData();
  await audit(null, ctx.user, 'backup_download', 'backup', null, counts);
  return { filename: `laylak-zaxira-${todayTashkent()}.json.gz`, data: gz.toString('base64'), counts };
});

/**
 * Sends today's evening report once its time (set on the Xabarlar page) has come. At most one a day:
 * the day is claimed in app_meta first, so the cron and the site's own requests never both send it.
 */
async function deliverDailyReport(): Promise<{ sent: boolean; reason?: string }> {
  const config = await getTelegram();
  const [h, m] = reportTimeOf(config).split(':').map(Number);
  if (tashkentMinutes() < h * 60 + m) return { sent: false, reason: 'early' };
  const date = todayTashkent();
  if (reportSentOn === date) return { sent: false, reason: 'already-sent' };
  const claimed = await query(
    `INSERT INTO app_meta (key, value) VALUES ('daily_report', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      WHERE app_meta.value->>'date' IS DISTINCT FROM $2
     RETURNING key`,
    [JSON.stringify({ date }), date],
  );
  if (!claimed.length) {
    reportSentOn = date;
    return { sent: false, reason: 'already-sent' };
  }
  try {
    await sendDailyReport(date);
  } catch (error) {
    await query(`DELETE FROM app_meta WHERE key = 'daily_report'`);
    if (error instanceof HttpError && error.status === 400) return { sent: false, reason: 'not-connected' };
    throw error;
  }
  reportSentOn = date;
  return { sent: true };
}
let reportSentOn: string | null = null;
let lastReportCheck = 0;
/** The same, from ordinary requests: checked at most once a minute per server, and only when Telegram is linked. */
async function dailyReportDue() {
  if (process.env.DAILY_REPORT_ON_REQUEST === 'off' || Date.now() - lastReportCheck < 60_000) return;
  lastReportCheck = Date.now();
  if (!(await getTelegram())?.chatId) return;
  await deliverDailyReport().catch((error) => console.error('Evening report failed', error));
  await deliverMonthlyReport();
  await deliverTripSchedule().catch((error) => console.error('Trip schedule failed', error));
}

// When the evening report comes: the owner picks the time (Tashkent), between REPORT_TIME_MIN and REPORT_TIME_MAX.
route('PUT', '/telegram/report-time', 'owner', async (ctx) => {
  const config = await getTelegram();
  if (!config?.chatId) throw new HttpError(400, 'Telegram ulanmagan');
  const time = String(ctx.body?.time ?? '').trim();
  if (!REPORT_TIME.test(time) || time < REPORT_TIME_MIN || time > REPORT_TIME_MAX) {
    throw new HttpError(400, `Vaqtni ${REPORT_TIME_MIN} dan ${REPORT_TIME_MAX} gacha tanlang`);
  }
  const next = { ...config, reportTime: time };
  await saveTelegram(next);
  await audit(null, ctx.user, 'telegram_report_time', 'telegram', null, { from: reportTimeOf(config), to: time });
  return telegramView(next);
});

// ---------- laylak.top: orders paid on the site are marked paid here every 10 minutes ----------
// Marking only: no payment is made, so the kassa's money does not change (as "Oldin toʻlangan").
// Each site order number is handled once (laylak_synced), so a mark taken off by hand is not put back.

const LAYLAK_NAME = 'laylak.top';
interface LaylakStatus { at: string; ok: boolean; error?: string; source: 'site' | 'push'; seen: number; paid: number; marked: number; added: number; skipped: number; owed?: number; owedAdded?: number; unmarked?: number; owedRead?: number; owedNoSum?: number; owedHint?: string; filled?: number; pages?: number; reloaded?: number; staleTab?: string; staleRead?: number; stalePaid?: number; tabs?: string; tried?: number; redated?: number; removed?: number; removeHeld?: number }

async function laylakSettings(): Promise<{ enabled: boolean }> {
  const rows = await query(`SELECT value FROM app_meta WHERE key = 'laylak'`);
  return { enabled: rows[0]?.value?.enabled !== false };
}

async function saveLaylakStatus(s: LaylakStatus) {
  await query(
    `INSERT INTO app_meta (key, value) VALUES ('laylak_status', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(s)],
  );
}

/** Marks the site's paid orders paid in the kassa; an order the kassa does not have yet is added already paid. */
async function applyPaidOrders(list: PaidOrder[]) {
  const byNo = new Map<string, PaidOrder>();
  for (const o of list) if (!byNo.has(o.orderNo)) byNo.set(o.orderNo, o);
  const nos = [...byNo.keys()];
  const result = { paid: nos.length, marked: 0, added: 0, skipped: 0, items: [] as Array<{ no: string; client: string; amount: number; added: boolean }> };
  if (!nos.length) return result;
  return transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['laylak:sync']);
    // "unpaid" rows are owed orders brought from "Toʻlov kutilmoqda": they are still to be marked once paid.
    const done = new Set((await db.query(`SELECT order_no FROM laylak_synced WHERE order_no = ANY($1::text[]) AND status <> 'unpaid'`, [nos])).rows.map((r: any) => r.order_no));
    const fresh = nos.filter((n) => !done.has(n));
    if (!fresh.length) return result;
    const found = (await db.query(
      `SELECT o.id, o.client_code, o.amount, ${ORDER_NO_SQL} AS no, ${UNPAID_SQL} AS unpaid FROM ${ORDER_FROM}
        WHERE o.deleted_at IS NULL AND ${ORDER_NO_SQL} = ANY($1::text[]) ORDER BY o.created_at FOR UPDATE OF o`, [fresh],
    )).rows;
    // A number already written on a live payment was paid at the kassa.
    const paidHere = new Set((await db.query(
      `SELECT DISTINCT n FROM payments p, unnest(p.order_nos) AS n WHERE p.voided_at IS NULL AND p.order_nos && $1::text[]`, [fresh],
    )).rows.map((r: any) => r.n));
    const toAdd: NewOrder[] = [];
    const record: Array<[string, string, number, string]> = [];
    for (const no of fresh) {
      const site = byNo.get(no)!;
      const mine = found.filter((r: any) => r.no === no && (!site.clientCode || clientCodeOf(r.client_code) === clientCodeOf(site.clientCode)));
      if (mine.length) {
        const owed = mine.filter((r: any) => r.unpaid).map((r: any) => r.id);
        if (owed.length && !paidHere.has(no)) {
          await db.query(`UPDATE orders SET prepaid_at = NOW(), prepaid_by_name = $2, updated_at = NOW() WHERE id = ANY($1::uuid[]) AND prepaid_at IS NULL`, [owed, LAYLAK_NAME]);
          // Already handed over before the site said it was paid: its money reaches the kassa now.
          const given = (await db.query(`SELECT id FROM orders WHERE id = ANY($1::uuid[]) AND issued_at IS NOT NULL`, [owed])).rows.map((r: any) => r.id);
          if (given.length) await paySiteOrdersOnIssue(db, { id: null, full_name: LAYLAK_NAME }, given);
          result.marked += 1;
          result.items.push({ no, client: mine[0].client_code, amount: Number(mine[0].amount), added: false });
          record.push([no, mine[0].client_code, Number(mine[0].amount), 'marked']);
        } else record.push([no, mine[0].client_code, Number(mine[0].amount), 'already']);
        continue;
      }
      if (paidHere.has(no)) { record.push([no, site.clientCode, site.amount, 'already']); continue; }
      // Not in the kassa yet: it needs a client ID to be added; without one it is tried again next time.
      const code = site.clientCode ? clientCodeOf(site.clientCode) : '';
      if (!code || !/^[A-Z0-9-]{1,40}$/.test(code) || site.amount <= 0 || site.amount > 10_000_000_000) { result.skipped += 1; continue; }
      toAdd.push({
        clientCode: code, clientName: site.clientName, phone: site.phone, orderNo: no, transport: site.transport, note: LAYLAK_NAME,
        places: site.places, weight: site.weight, amount: site.amount, receivedAt: siteDay(site), prepaid: true,
      });
      result.added += 1;
      result.items.push({ no, client: code, amount: site.amount, added: true });
      record.push([no, code, site.amount, 'added']);
    }
    if (toAdd.length) {
      const robot = { id: null, full_name: LAYLAK_NAME } as unknown as AuthUser;
      const branch = (await allBranches())[0]?.id || 1;
      await insertOrders(db, robot, toAdd, branch);
    }
    if (record.length) {
      await db.query(
        `INSERT INTO laylak_synced (order_no, client_code, amount, status)
         SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[], $4::text[])
         ON CONFLICT (order_no) DO UPDATE SET status = EXCLUDED.status, created_at = NOW() WHERE laylak_synced.status = 'unpaid'`,
        [record.map((r) => r[0]), record.map((r) => r[1]), record.map((r) => r[2]), record.map((r) => r[3])],
      );
    }
    if (result.marked || result.added) await audit(db, null, 'laylak_sync', 'order', null, { marked: result.marked, added: result.added, nos: result.items.map((i) => i.no).slice(0, 50) });
    return result;
  });
}

/** The day an order reached the warehouse: today less the panel's "N kun", or today when the site does not say. */
function siteDay(o: PaidOrder) {
  return o.days != null && o.days >= 0 ? addDays(todayTashkent(), -o.days) : todayTashkent();
}

/**
 * The site's "Toʻlov kutilmoqda" orders: one the kassa does not have yet is added as owed (once: one deleted here by
 * hand is not brought back), and one the kassa holds as paid on laylak.top only (no kassa payment, not handed over)
 * loses that mark, as the bookmark does on that tab.
 */
async function applyUnpaidOrders(list: PaidOrder[]) {
  const byNo = new Map<string, PaidOrder>();
  for (const o of list) if (!byNo.has(o.orderNo)) byNo.set(o.orderNo, o);
  const nos = [...byNo.keys()];
  const result = { owed: nos.length, added: 0, unmarked: 0, skipped: 0, items: [] as Array<{ no: string; client: string; amount: number }> };
  if (!nos.length) return result;
  return transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['laylak:sync']);
    const synced = new Map((await db.query(`SELECT order_no, status FROM laylak_synced WHERE order_no = ANY($1::text[])`, [nos])).rows.map((r: any) => [r.order_no, r.status]));
    const found = (await db.query(
      `SELECT o.id, o.client_code, ${ORDER_NO_SQL} AS no, o.prepaid_by_name, o.issued_at, (p.id IS NOT NULL AND p.voided_at IS NULL) AS paid_here
         FROM ${ORDER_FROM} WHERE o.deleted_at IS NULL AND ${ORDER_NO_SQL} = ANY($1::text[]) FOR UPDATE OF o`, [nos],
    )).rows;
    const paidHere = new Set((await db.query(
      `SELECT DISTINCT n FROM payments p, unnest(p.order_nos) AS n WHERE p.voided_at IS NULL AND p.order_nos && $1::text[]`, [nos],
    )).rows.map((r: any) => r.n));
    const toAdd: NewOrder[] = [];
    const unmark: string[] = [];
    const record: Array<[string, string, number]> = [];
    for (const no of nos) {
      const site = byNo.get(no)!;
      const code = site.clientCode ? clientCodeOf(site.clientCode) : '';
      const mine = found.filter((r: any) => r.no === no && (!code || clientCodeOf(r.client_code) === code));
      if (mine.length) {
        const back = mine.filter((r: any) => r.prepaid_by_name === LAYLAK_NAME && !r.paid_here && !r.issued_at).map((r: any) => r.id);
        if (back.length && !paidHere.has(no)) { unmark.push(...back); result.unmarked += 1; }
        if (!synced.has(no) || back.length) record.push([no, mine[0].client_code, site.amount]);
        continue;
      }
      // Seen before (added, or paid and handled): not brought back.
      if (synced.has(no) || paidHere.has(no)) continue;
      if (!code || !/^[A-Z0-9-]{1,40}$/.test(code) || site.amount <= 0 || site.amount > 10_000_000_000) { result.skipped += 1; continue; }
      toAdd.push({
        clientCode: code, clientName: site.clientName, phone: site.phone, orderNo: no, transport: site.transport, note: LAYLAK_NAME,
        places: site.places, weight: site.weight, amount: site.amount, receivedAt: siteDay(site), prepaid: false,
      });
      result.added += 1;
      result.items.push({ no, client: code, amount: site.amount });
      record.push([no, code, site.amount]);
    }
    if (toAdd.length) {
      const robot = { id: null, full_name: LAYLAK_NAME } as unknown as AuthUser;
      const branch = (await allBranches())[0]?.id || 1;
      await insertOrders(db, robot, toAdd, branch);
    }
    if (unmark.length) await db.query(`UPDATE orders SET prepaid_at = NULL, prepaid_by_name = NULL, updated_at = NOW() WHERE id = ANY($1::uuid[])`, [unmark]);
    if (record.length) {
      // Owed again on the site: its number may be marked paid once more when it is paid.
      await db.query(
        `INSERT INTO laylak_synced (order_no, client_code, amount, status)
         SELECT n, c, a, 'unpaid' FROM unnest($1::text[], $2::text[], $3::bigint[]) AS t(n, c, a)
         ON CONFLICT (order_no) DO UPDATE SET status = 'unpaid', created_at = NOW()`,
        [record.map((r) => r[0]), record.map((r) => r[1]), record.map((r) => r[2])],
      );
    }
    if (result.added || result.unmarked) await audit(db, null, 'laylak_sync_unpaid', 'order', null, { added: result.added, unmarked: result.unmarked, nos: result.items.map((i) => i.no).slice(0, 50) });
    return result;
  });
}

/**
 * Orders the kassa already has get what the site knows and they lack: Avto/Avia, weight, places, the client's name
 * (a name "laylak…" was the panel's own name, read by mistake before). Nothing the kassa has is overwritten.
 */
async function fillFromSite(list: PaidOrder[]) {
  const rows = list.filter((o) => o.transport || o.weight || o.places || o.clientName);
  if (!rows.length) return 0;
  const r = await query(
    `UPDATE orders o SET
        transport = COALESCE(NULLIF(o.transport, ''), NULLIF(t.transport, '')),
        weight = COALESCE(o.weight, t.weight),
        places = COALESCE(o.places, t.places),
        client_name = CASE WHEN COALESCE(o.client_name, '') = '' OR o.client_name ILIKE 'laylak%' THEN COALESCE(NULLIF(t.name, ''), o.client_name) ELSE o.client_name END,
        updated_at = NOW()
       FROM unnest($1::text[], $2::text[], $3::text[], $4::numeric[], $5::int[], $6::text[]) AS t(no, code, transport, weight, places, name)
      WHERE o.deleted_at IS NULL AND ${ORDER_NO_SQL} = t.no AND (t.code = '' OR o.client_code = t.code)
        AND ((COALESCE(o.transport, '') = '' AND COALESCE(t.transport, '') <> '') OR (o.weight IS NULL AND t.weight IS NOT NULL)
          OR (o.places IS NULL AND t.places IS NOT NULL) OR ((COALESCE(o.client_name, '') = '' OR o.client_name ILIKE 'laylak%') AND COALESCE(t.name, '') <> ''))
      RETURNING o.id`,
    [rows.map((o) => o.orderNo), rows.map((o) => (o.clientCode ? clientCodeOf(o.clientCode) : '')), rows.map((o) => o.transport || ''),
      rows.map((o) => o.weight), rows.map((o) => o.places), rows.map((o) => o.clientName || '')],
  );
  return r.length;
}

/**
 * Makes the kassa's warehouse the site's: each order takes the site's day ("N kun"), the site's "Turib qolgan" list
 * is kept for the kassa's own tab, and, when the whole site was read, an order the site no longer shows (handed over,
 * sent, or deleted there) leaves the kassa too, unless it was paid or handed over here. If that would take off more
 * than half the warehouse at once, nothing is taken off (a page the site did not give in full must not empty it).
 */
async function mirrorSite(got: { orders: PaidOrder[]; unpaid: PaidOrder[]; complete?: boolean; staleNos?: string[]; staleUrl?: string }) {
  const out = { redated: 0, removed: 0, removeHeld: 0 };
  const site = [...got.orders, ...got.unpaid];
  const dated = site.filter((o) => o.days != null && o.days >= 0);
  if (dated.length) {
    const r = await query(
      `UPDATE orders o SET received_at = t.day::date, updated_at = NOW()
         FROM unnest($1::text[], $2::text[]) AS t(no, day)
        WHERE o.deleted_at IS NULL AND o.issued_at IS NULL AND ${ORDER_NO_SQL} = t.no AND o.received_at IS DISTINCT FROM t.day::date
       RETURNING o.id`,
      [dated.map((o) => o.orderNo), dated.map((o) => siteDay(o))],
    );
    out.redated = r.length;
  }
  if (got.staleUrl && got.staleNos) {
    await query(
      `INSERT INTO app_meta (key, value) VALUES ('laylak_stale_nos', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify({ nos: [...new Set(got.staleNos)] })],
    );
  }
  if (!got.complete || !site.length) return out;
  return transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['laylak:sync']);
    const where = `o.deleted_at IS NULL AND o.issued_at IS NULL AND ${ORDER_NO_SQL} IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = o.payment_id AND p.voided_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.voided_at IS NULL AND ${ORDER_NO_SQL} = ANY(p.order_nos))`;
    // Only the branch the site's orders come into; other branches' orders are not the site's.
    const branch = (await allBranches())[0]?.id || 1;
    const stock = Number((await db.query(`SELECT COUNT(*)::int AS n FROM orders o WHERE ${where} AND o.branch_id = $1`, [branch])).rows[0].n);
    const gone = (await db.query(`SELECT o.id, ${ORDER_NO_SQL} AS no FROM orders o WHERE ${where} AND o.branch_id = $2 AND NOT (${ORDER_NO_SQL} = ANY($1::text[]))`, [site.map((o) => o.orderNo), branch])).rows as { id: string; no: string }[];
    if (!gone.length) return out;
    if (gone.length * 2 > stock) { out.removeHeld = gone.length; return out; }
    await db.query(`UPDATE orders SET deleted_at = NOW(), updated_at = NOW() WHERE id = ANY($1::uuid[])`, [gone.map((g) => g.id)]);
    // Gone from the site, not deleted by hand: brought back if the site shows it again.
    await db.query(`DELETE FROM laylak_synced WHERE order_no = ANY($1::text[])`, [gone.map((g) => g.no)]);
    await audit(db, null, 'laylak_sync_gone', 'order', null, { count: gone.length, nos: gone.map((g) => g.no).slice(0, 50) });
    out.removed = gone.length;
    return out;
  });
}

/** Asks laylak.top for its orders and marks the paid ones. At most once in 10 minutes unless forced. */
async function laylakDue(force = false, quiet = false): Promise<LaylakStatus | null> {
  if (!siteConfigured() || !(await laylakSettings()).enabled) return null;
  // Claimed in the database first, so two servers (or the cron and a request) never run it together.
  const claimed = await query(
    `INSERT INTO app_meta (key, value) VALUES ('laylak_claim', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      WHERE app_meta.updated_at < NOW() - ($2 || ' seconds')::interval
     RETURNING key`,
    [JSON.stringify({ at: new Date().toISOString() }), force ? '20' : '570'],
  );
  if (!claimed.length) return null;
  let status: LaylakStatus;
  try {
    // Where "Turib qolgan" was found before; a check pressed by hand looks for it again when it is not known.
    const knownStale = (await query(`SELECT value FROM app_meta WHERE key = 'laylak_stale_url'`))[0]?.value?.url as string | undefined;
    const got = await fetchSiteOrders({ probe: force, knownStale });
    if (got.staleFailed && knownStale) await query(`DELETE FROM app_meta WHERE key = 'laylak_stale_url'`);
    if (got.staleUrl && got.staleUrl !== knownStale && !process.env.LAYLAK_STALE_URL) {
      await query(
        `INSERT INTO app_meta (key, value) VALUES ('laylak_stale_url', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify({ url: got.staleUrl })],
      );
    }
    const r = await applyPaidOrders(got.orders);
    const u = await applyUnpaidOrders(got.unpaid);
    const filled = await fillFromSite([...got.orders, ...got.unpaid]).catch((error) => { console.error('laylak.top fill failed', error); return 0; });
    const mirror = await mirrorSite(got).catch((error) => { console.error('laylak.top mirror failed', error); return { redated: 0, removed: 0, removeHeld: 0 }; });
    status = {
      at: new Date().toISOString(), ok: true, source: 'site', seen: got.seen, paid: r.paid, marked: r.marked, added: r.added, skipped: r.skipped + u.skipped,
      owed: u.owed, owedAdded: u.added, unmarked: u.unmarked, owedRead: got.owedRead, owedNoSum: got.owedNoSum, filled, pages: got.pages, staleTab: got.staleTab, staleRead: got.staleRead, stalePaid: got.stalePaid, tabs: got.tabs, tried: got.tried, ...mirror,
      ...(!got.owedRead || got.owedNoSum ? { owedHint: got.owedHint?.slice(0, 300) } : {}),
    };
    if ((got.seen || got.hint) && !got.read) status = { ...status, ok: false, error: `Roʻyxat keldi, lekin buyurtma raqami yoki summasi oʻqilmadi${got.hint ? ` (${got.hint})` : ''}` };
    if (r.items.length && !quiet) background(laylakNotify(r.items, 'sitePaid'));
    if (u.items.length && !quiet) background(laylakNotify(u.items.map((i) => ({ ...i, added: true })), 'siteOwed'));
  } catch (error) {
    status = { at: new Date().toISOString(), ok: false, source: 'site', error: String((error as Error).message || error).slice(0, 300), seen: 0, paid: 0, marked: 0, added: 0, skipped: 0 };
  }
  await saveLaylakStatus(status);
  return status;
}
let lastLaylakCheck = 0;
/** From ordinary requests too, so it keeps going while the site is open even if the clock workflow is late. */
async function laylakOnRequest() {
  if (process.env.DAILY_REPORT_ON_REQUEST === 'off' || Date.now() - lastLaylakCheck < 60_000) return;
  lastLaylakCheck = Date.now();
  await laylakDue().catch((error) => console.error('laylak.top sync failed', error));
}

/** One Telegram message for the orders the site sent: paid ones (sitePaid) or new owed ones (siteOwed), to whoever the owner picked. */
async function laylakNotify(items: Array<{ no: string; client: string; amount: number; added?: boolean }>, template: 'sitePaid' | 'siteOwed' = 'sitePaid') {
  if (!items.length) return;
  const total = items.reduce((s, i) => s + i.amount, 0);
  const lines = items.slice(0, 15).map((i) => `• №${i.no} · ${i.client} · ${som(i.amount)}${i.added ? ' (yangi)' : ''}`);
  if (items.length > 15) lines.push(`… yana ${items.length - 15} ta`);
  await notify(await messageText(template, { soni: String(items.length), jami: som(total), royxat: lines.join('\n') }), template);
}

route('GET', '/laylak', 'orders.manage', async () => {
  const [settings, status, recent] = await Promise.all([
    laylakSettings(),
    query(`SELECT value FROM app_meta WHERE key = 'laylak_status'`),
    query(`SELECT order_no, client_code, amount, status, created_at FROM laylak_synced WHERE status IN ('marked', 'added') ORDER BY created_at DESC LIMIT 30`),
  ]);
  return { settings, configured: siteConfigured(), pushReady: Boolean(process.env.LAYLAK_PUSH_KEY), status: status[0]?.value || null, recent };
});

route('PUT', '/laylak', 'owner', async (ctx) => {
  const settings = { enabled: ctx.body?.enabled !== false };
  await query(
    `INSERT INTO app_meta (key, value) VALUES ('laylak', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(settings)],
  );
  await audit(null, ctx.user, 'laylak_set', 'laylak', null, settings);
  return { settings };
});

route('POST', '/laylak/run', 'orders.manage', async () => {
  if (!siteConfigured()) throw new HttpError(400, 'laylak.top ulanmagan');
  if (!(await laylakSettings()).enabled) throw new HttpError(400, 'Avtomatik tekshirish oʻchirilgan');
  const status = await laylakDue(true);
  if (!status) throw new HttpError(429, 'Hozirgina tekshirildi, biroz kuting');
  return { status };
});

// Owner only: every order not paid in the kassa and not handed over is taken off, the site's "already done" list is
// forgotten, and all the site's orders (every page of every tab) are brought in again, paid and owed, with their dates.
route('POST', '/laylak/reload', 'owner', async (ctx) => {
  if (!siteConfigured()) throw new HttpError(400, 'laylak.top ulanmagan');
  if (!(await laylakSettings()).enabled) throw new HttpError(400, 'Avtomatik tekshirish oʻchirilgan');
  if (String(ctx.body?.confirm || '').trim().toUpperCase() !== 'OCHIRISH') throw new HttpError(400, 'Tasdiqlash uchun OCHIRISH deb yozing');
  const where = `o.deleted_at IS NULL AND o.issued_at IS NULL AND ${inBranch('o.branch_id', 1)}
    AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = o.payment_id AND p.voided_at IS NULL)`;
  const rows = await transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['laylak:sync']);
    const rows = (await db.query(`UPDATE orders o SET deleted_at = NOW(), updated_at = NOW() WHERE ${where} RETURNING o.scan_code, o.client_code, o.amount`, [ctx.view])).rows as { scan_code: string; client_code: string; amount: string }[];
    await db.query('DELETE FROM laylak_synced');
    // The next run is not held back by the 10-minute claim.
    await db.query(`UPDATE app_meta SET updated_at = NOW() - INTERVAL '1 hour' WHERE key = 'laylak_claim'`);
    await audit(db, ctx.user, 'laylak_reload', 'order', null, { count: rows.length, amount: rows.reduce((n, o) => n + Number(o.amount), 0) });
    return rows;
  });
  if (rows.length) background(orderDeleteText(rows, ctx.user!.full_name).then((text) => notify(text, 'orderDelete')));
  const status = await laylakDue(true, true);
  if (!status) throw new HttpError(429, 'Hozir tekshirilayapti, biroz kutib qayta bosing');
  status.reloaded = rows.length;
  await saveLaylakStatus(status);
  return { deleted: rows.length, status };
});

// laylak.top (or its developer's script) may send paid orders itself: POST /api/laylak/push with the key.
// Any JSON holding a list of orders; an order that does not say otherwise counts as paid.
route('POST', '/laylak/push', 'public', async (ctx) => {
  const key = process.env.LAYLAK_PUSH_KEY;
  const given = ctx.headers['x-laylak-key'] || (ctx.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!key || key.length < 16 || given !== key) return { status: 401, body: { error: 'Ruxsat yoʻq' } };
  if (!(await laylakSettings()).enabled) return { status: 409, body: { error: 'Avtomatik oʻtkazish oʻchirilgan' } };
  const got = paidOrdersIn(ctx.body, true);
  const r = await applyPaidOrders(got.orders);
  await saveLaylakStatus({ at: new Date().toISOString(), ok: true, source: 'push', seen: got.seen, paid: r.paid, marked: r.marked, added: r.added, skipped: r.skipped });
  if (r.items.length) background(laylakNotify(r.items));
  return { read: got.read, paid: r.paid, marked: r.marked, added: r.added, skipped: r.skipped };
});

// Vercel Cron calls this every hour of the afternoon and evening (vercel.json; on the free plan each run lands
// somewhere inside its hour), and .github/workflows/report-clock.yml every 5 minutes so reports come on time.
// It sends at most one report per day, and only after the chosen time,
// so calling it by hand cannot spam the owner.
route('GET', '/cron/daily', 'public', async (ctx) => {
  const secret = process.env.CRON_SECRET;
  if (secret && ctx.headers.authorization !== `Bearer ${secret}`) return { status: 401, body: { error: 'Ruxsat yoʻq' } };
  await deliverDue(true).catch((error) => console.error('Broadcast delivery failed', error));
  const laylak = await laylakDue().catch((error) => { console.error('laylak.top sync failed', error); return null; });
  const monthly = await deliverMonthlyReport().catch((error) => { console.error('Monthly report failed', error); return { sent: false, reason: 'error' }; });
  const trips = await deliverTripSchedule().catch((error) => { console.error('Trip schedule failed', error); return { sent: false, reason: 'error' }; });
  return { ...(await deliverDailyReport()), monthly, trips, laylak: laylak ? { ok: laylak.ok, marked: laylak.marked, added: laylak.added, owedAdded: laylak.owedAdded ?? 0 } : null };
});

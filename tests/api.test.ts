// Integration tests against a real PostgreSQL database.
// Run: DATABASE_URL=postgres://... ADMIN_SETUP_KEY=test-key npm test
// Needs an EMPTY database (it refuses to run otherwise); never point it at production.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleApi } from '../server/router.js';
import { getPool, query } from '../server/db.js';
import { backgroundSettled } from '../server/background.js';
import webpush from 'web-push';

process.env.ADMIN_SETUP_KEY ||= 'test-key';
// The evening report also goes out on ordinary requests after its time; the telegram test switches that on itself.
process.env.DAILY_REPORT_ON_REQUEST = 'off';

class Client {
  cookie = '';
  /** The branch picked at the top of the page (x-branch); 0 = all. */
  branch = 0;
  async call(method: string, path: string, body?: unknown, query: Record<string, string> = {}) {
    const res = await handleApi({
      method, path, query, body: body ?? {},
      headers: {
        cookie: this.cookie, host: 'kassa.test', origin: 'https://kassa.test', 'user-agent': 'test',
        ...(this.branch ? { 'x-branch': String(this.branch) } : {}),
      },
    });
    for (const c of res.cookies || []) this.cookie = c.split(';')[0];
    return res as { status: number; body: any };
  }
}

// Every payment now carries a picture of the orders (a tiny but real PNG).
const PHOTOS = ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='];
const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);

const LEGACY_SEED = [
  ['neon-user-a', {
    reports: [
      { id: 'r-a1', date: '2026-10-05', idNumber: '101111', tripsCount: 3, cash: 150000, card: 250000, yandex: 10000, pochta: 0, note: 'test', createdByName: 'Asliddin', createdAt: '2026-10-05T10:00:00Z' },
      { id: 'rep-1', date: '2026-09-02', idNumber: '101111', cash: 95000, card: 0, yandex: 0, pochta: 0, createdAt: '2026-09-02T18:30:00Z' },
      { id: 'r-del', date: '2026-10-04', idNumber: '5', cash: 1, card: 0, yandex: 0, pochta: 0, createdAt: '2026-10-04T10:00:00Z' },
    ],
    kassa: [{ id: 'k1', date: '2026-10-05', income: 1, expense: 0 }], expenses: [], logs: [], deletedIds: ['r-del'],
  }],
  ['neon-user-b', {
    reports: [{ id: 'r-b1', date: '2026-10-06', idNumber: '202222', tripsCount: 1, cash: 0, card: 300000, yandex: 0, pochta: 0, createdAt: '2026-10-07T03:00:00Z' }],
    kassa: [], expenses: [], logs: [], deletedIds: [],
  }],
] as const;

test('legacy data is copied into shared tables without touching the old table', async () => {
  const pool = getPool();
  // Safety: only run against an empty database.
  const tables = await pool.query(`SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`);
  assert.equal(tables.rows[0].n, 0, 'Tests need an EMPTY database; refusing to run');
  await pool.query(`CREATE TABLE kassa_app_data (owner_id TEXT PRIMARY KEY, payload JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  for (const [owner, payload] of LEGACY_SEED) {
    await pool.query(`INSERT INTO kassa_app_data (owner_id, payload) VALUES ($1, $2)`, [owner, JSON.stringify(payload)]);
  }
  const anon = new Client();
  const status = await anon.call('GET', '/setup/status');
  assert.equal(status.status, 200);
  const legacy = await pool.query(`SELECT COUNT(*)::int AS n FROM legacy_import`);
  assert.equal(legacy.rows[0].n, 5);
  const old = await pool.query(`SELECT COUNT(*)::int AS n FROM kassa_app_data`);
  assert.equal(old.rows[0].n, 2, 'old table must stay intact');
  const pays = await pool.query(
    `SELECT legacy_id, amount, method, (paid_at AT TIME ZONE 'Asia/Tashkent')::date::text AS day FROM payments
      WHERE legacy_id IS NOT NULL ORDER BY legacy_id`,
  );
  assert.deepEqual(pays.rows, [
    { legacy_id: 'r-a1:card', amount: 250000, method: 'card', day: '2026-10-05' },
    { legacy_id: 'r-a1:cash', amount: 150000, method: 'cash', day: '2026-10-05' },
    { legacy_id: 'r-a1:yandex', amount: 10000, method: 'yandex', day: '2026-10-05' },
    { legacy_id: 'r-b1:card', amount: 300000, method: 'card', day: '2026-10-06' },
  ]);
});

test('setup, roles, shared data, and report math', async () => {
  const admin = new Client();
  const anon = new Client();

  assert.equal((await anon.call('GET', '/payments')).status, 401);
  assert.equal((await admin.call('POST', '/setup', { setupKey: 'wrong', username: 'admin', fullName: 'Admin', password: 'password123' })).status, 403);
  const setup = await admin.call('POST', '/setup', { setupKey: 'test-key', username: 'Admin', fullName: 'Bosh Admin', password: 'password123' });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  assert.equal(setup.body.user.role, 'owner');
  assert.equal((await anon.call('POST', '/setup', { setupKey: 'test-key', username: 'xx2', fullName: 'X', password: 'password123' })).status, 409);
  // Order numbers are required by default; most tests here are about other things, so they start with them optional.
  assert.equal((await admin.call('GET', '/entry')).body.entry.orderNosRequired, true);
  assert.equal((await admin.call('PUT', '/entry', { entry: { photoRequired: true, orderNosRequired: false } })).status, 200);

  for (const [username, fullName] of [['ali', 'Ali Valiyev'], ['vali', 'Vali Aliyev']]) {
    const r = await admin.call('POST', '/staff', { username, fullName, password: 'worker123', role: 'worker' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  assert.equal((await admin.call('POST', '/staff', { username: 'ali', fullName: 'Dup', password: 'worker123' })).status, 409);

  const ali = new Client();
  const vali = new Client();
  assert.equal((await ali.call('POST', '/auth/login', { username: 'ali', password: 'nope' })).status, 401);
  assert.equal((await ali.call('POST', '/auth/login', { username: 'ALI', password: 'worker123' })).status, 200);
  assert.equal((await vali.call('POST', '/auth/login', { username: 'vali', password: 'worker123' })).status, 200);

  // Validation errors are reported per field.
  const bad = await ali.call('POST', '/payments', { photos: PHOTOS, clientCode: '', amount: -5, method: 'crypto' });
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.body.fields).sort(), ['amount', 'clientCode', 'method']);
  // No picture of the orders, no payment.
  const noPhoto = await ali.call('POST', '/payments', { clientCode: 'A1', amount: 1000, method: 'cash' });
  assert.equal(noPhoto.status, 400);
  assert.deepEqual(Object.keys(noPhoto.body.fields), ['photos']);
  assert.equal((await ali.call('POST', '/payments', { photos: ['data:text/html;base64,PGI+'], clientCode: 'A1', amount: 1000, method: 'cash' })).body.fields.photos, 'Rasm ochilmadi yoki juda katta. Boshqa rasm tanlang');
  // Workers cannot backdate.
  assert.equal((await ali.call('POST', '/payments', { photos: PHOTOS, clientCode: 'A1', amount: 1000, method: 'cash', paidAt: '2026-01-01T10:00:00Z' })).status, 400);

  const v0 = (await vali.call('GET', '/version')).body.version;
  const p1 = await ali.call('POST', '/payments', { photos: PHOTOS, clientCode: 'lc-777', clientName: 'Karim', amount: 120000, method: 'cash', note: 'Posilka' });
  assert.equal(p1.status, 201, JSON.stringify(p1.body));
  assert.equal(p1.body.payment.client_code, 'LC-777');
  await ali.call('POST', '/payments', { photos: PHOTOS, clientCode: 'LC-777', amount: 80000, method: 'card' });
  await vali.call('POST', '/payments', { photos: PHOTOS, clientCode: 'LC-900', amount: 50000, method: 'card' });
  const toVoid = await vali.call('POST', '/payments', { photos: PHOTOS, clientCode: 'LC-900', amount: 999000, method: 'cash' });

  // Vali sees Ali's payments and the version changed (drives live refresh).
  const v1 = (await vali.call('GET', '/version')).body.version;
  assert.notEqual(v0, v1);
  const seenByVali = await vali.call('GET', '/payments', undefined, { from: today, to: today });
  assert.equal(seenByVali.body.items.filter((p: any) => p.created_by_name === 'Ali Valiyev').length, 2);

  // Only admins can void; voided payments drop out of totals.
  assert.equal((await vali.call('POST', `/payments/${toVoid.body.payment.id}/void`, { reason: 'Xato summa' })).status, 403);
  assert.equal((await admin.call('POST', `/payments/${toVoid.body.payment.id}/void`, { reason: 'Xato summa' })).status, 200);
  assert.equal((await admin.call('POST', `/payments/${toVoid.body.payment.id}/void`, { reason: 'Xato summa' })).status, 404);

  const summary = (await ali.call('GET', '/summary', undefined, { from: today, to: today })).body;
  assert.equal(summary.totals.total, 250000);
  assert.equal(summary.totals.cash, 120000);
  assert.equal(summary.totals.card, 130000);
  assert.equal(summary.totals.cash + summary.totals.card, summary.totals.total);
  assert.equal(summary.totals.count, 3);
  assert.equal(summary.byWorker.find((w: any) => w.name === 'Ali Valiyev').total, 200000);
  assert.equal(summary.byWorker.find((w: any) => w.name === 'Vali Aliyev').total, 50000);
  assert.equal(summary.byDay.length, 1);

  // Range totals include migrated legacy payments and match the per-day series.
  const month = (await admin.call('GET', '/summary', undefined, { from: '2026-10-01', to: today })).body;
  assert.equal(month.totals.total, 250000 + 710000);
  assert.equal(month.totals.yandex, 10000);
  assert.equal(month.byDay.reduce((s: number, d: any) => s + d.total, 0), month.totals.total);
  assert.equal(month.byDay.reduce((s: number, d: any) => s + d.cash + d.card + d.yandex + d.pochta, 0), month.totals.total);

  const weeks = (await admin.call('GET', '/periods', undefined, { group: 'week', from: '2026-10-01', to: today })).body;
  assert.equal(weeks.rows.reduce((s: number, r: any) => s + r.total, 0), weeks.totals.total);
  const months = (await admin.call('GET', '/periods', undefined, { group: 'month', from: '2026-10-01', to: today })).body;
  assert.equal(months.rows.reduce((s: number, r: any) => s + r.total, 0), months.totals.total);

  // Client lookup by ID.
  const client = (await vali.call('GET', '/clients/lc-777')).body;
  assert.equal(client.client.full_name, 'Karim');
  assert.equal(client.stats.total, 200000);
  assert.equal(client.payments.length, 2);
  assert.equal((await vali.call('GET', '/clients/NOPE')).status, 404);

  // Workers cannot manage staff or read audit.
  assert.equal((await ali.call('GET', '/staff')).status, 403);
  assert.equal((await ali.call('POST', '/staff', { username: 'hack', fullName: 'Hack', password: 'password123', role: 'admin' })).status, 403);
  assert.equal((await ali.call('GET', '/audit')).status, 403);
  const staff = (await admin.call('GET', '/staff', undefined, { from: today, to: today })).body.items;
  assert.equal(staff.find((s: any) => s.username === 'ali').total, 200000);

  // Last admin cannot lock themselves out; deactivation ends sessions.
  const adminId = setup.body.user.id;
  assert.equal((await admin.call('PATCH', `/staff/${adminId}`, { role: 'worker' })).status, 400);
  const valiId = staff.find((s: any) => s.username === 'vali').id;
  assert.equal((await admin.call('PATCH', `/staff/${valiId}`, { isActive: false })).status, 200);
  assert.equal((await vali.call('GET', '/payments')).status, 401);
  assert.equal((await vali.call('POST', '/auth/login', { username: 'vali', password: 'worker123' })).status, 403);

  // Cross-origin writes are refused.
  const evil = await handleApi({
    method: 'POST', path: '/payments', query: {}, body: { photos: PHOTOS, clientCode: 'X', amount: 1, method: 'cash' },
    headers: { cookie: ali.cookie, host: 'kassa.test', origin: 'https://evil.example' },
  });
  assert.equal(evil.status, 403);

  // The database itself refuses to rewrite or delete payments.
  await assert.rejects(getPool().query(`UPDATE payments SET amount = 1 WHERE id = $1`, [p1.body.payment.id]));
  await assert.rejects(getPool().query(`DELETE FROM payments WHERE id = $1`, [p1.body.payment.id]));

  // Lockout after repeated failures.
  const brute = new Client();
  for (let i = 0; i < 5; i++) await brute.call('POST', '/auth/login', { username: 'ali', password: 'bad' });
  assert.equal((await brute.call('POST', '/auth/login', { username: 'ali', password: 'worker123' })).status, 429);
});

test('yandex/pochta payments, expenses and kassa balance', async () => {
  const admin = new Client();
  assert.equal((await admin.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  // 'ali' is locked out by the previous test, so use a fresh worker.
  assert.equal((await admin.call('POST', '/staff', { username: 'sardor', fullName: 'Sardor', password: 'worker123', role: 'worker' })).status, 201);
  const ali = new Client();
  assert.equal((await ali.call('POST', '/auth/login', { username: 'sardor', password: 'worker123' })).status, 200);

  const before = (await admin.call('GET', '/balance', undefined, { date: today })).body;
  const cur = (src: string, b = before) => b.sources.find((s: any) => s.source === src);

  assert.equal((await ali.call('POST', '/payments', { photos: PHOTOS, clientCode: 'LC-1', amount: 40000, method: 'yandex' })).status, 201);
  assert.equal((await ali.call('POST', '/payments', { photos: PHOTOS, clientCode: 'LC-1', amount: 25000, method: 'pochta' })).status, 201);
  const summary = (await ali.call('GET', '/summary', undefined, { from: today, to: today })).body;
  assert.equal(summary.totals.yandex, 40000);
  assert.equal(summary.totals.pochta, 25000);
  assert.equal(summary.totals.cash + summary.totals.card + summary.totals.yandex + summary.totals.pochta, summary.totals.total);
  const filtered = (await ali.call('GET', '/payments', undefined, { from: today, to: today, method: 'pochta' })).body;
  assert.equal(filtered.count, 1);
  // "Karta" in the filters means card, Yandex and Pochta together.
  const cardAll = (await ali.call('GET', '/payments', undefined, { from: today, to: today, method: 'card_all' })).body;
  assert.ok(cardAll.items.every((p: any) => ['card', 'yandex', 'pochta'].includes(p.method)));
  assert.equal(cardAll.total, summary.totals.card + summary.totals.yandex + summary.totals.pochta);

  // Workers cannot see or change the balance.
  assert.equal((await ali.call('GET', '/balance')).status, 403);
  assert.equal((await ali.call('POST', '/expenses', { amount: 1000, source: 'cash', category: 'paket' })).status, 403);
  assert.equal((await ali.call('POST', '/adjustments', { amount: 1000, source: 'cash', note: 'test' })).status, 403);

  const bad = await admin.call('POST', '/expenses', { amount: 0, source: 'yandex', category: 'boshqa', note: '' });
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.body.fields).sort(), ['amount', 'note', 'source']);

  const opening = await admin.call('POST', '/adjustments', { amount: 500000, source: 'cash', note: 'Boshlangʻich qoldiq' });
  assert.equal(opening.status, 201, JSON.stringify(opening.body));
  const e1 = await admin.call('POST', '/expenses', { amount: 30000, source: 'cash', category: 'paket', note: '200 ta paket' });
  assert.equal(e1.status, 201, JSON.stringify(e1.body));
  const e2 = await admin.call('POST', '/expenses', { amount: 15000, source: 'card', category: 'kommunal' });
  assert.equal(e2.status, 201);
  const e3 = await admin.call('POST', '/expenses', { amount: 99000, source: 'cash', category: 'boshqa', note: 'xato' });
  assert.equal((await admin.call('POST', `/expenses/${e3.body.expense.id}/void`, { reason: 'Ikki marta yozilgan' })).status, 200);
  assert.equal((await admin.call('POST', `/expenses/${e3.body.expense.id}/void`, { reason: 'Ikki marta yozilgan' })).status, 404);

  const after = (await admin.call('GET', '/balance', undefined, { date: today })).body;
  assert.equal(cur('cash', after).current, cur('cash').current + 500000 - 30000);
  // Yandex and Pochta money counts into the card balance.
  assert.equal(cur('card', after).current, cur('card').current - 15000 + 40000 + 25000);
  assert.deepEqual(after.sources.map((s: any) => s.source), ['cash', 'card']);
  assert.equal(cur('card', after).income_yandex, 40000);
  assert.equal(cur('card', after).income_pochta, 25000);
  for (const s of after.sources) assert.equal(s.closing, s.opening + s.income - s.expense + s.adjustment);
  assert.equal(cur('cash', after).expense, 30000);
  assert.equal(after.expenses.length, 3);
  assert.equal(after.adjustments.length, 1);
  assert.equal(after.recent.length, 14);
  assert.equal(after.recent[0].day, today);
  assert.equal(after.recent[0].expense, 45000);

  // Yesterday's closing equals today's opening.
  const yesterday = new Date(Date.parse(today) - 86400_000).toISOString().slice(0, 10);
  const prev = (await admin.call('GET', '/balance', undefined, { date: yesterday })).body;
  for (const s of after.sources) assert.equal(prev.sources.find((p: any) => p.source === s.source).closing, s.opening);

  // Ledger rows cannot be deleted or rewritten.
  await assert.rejects(getPool().query(`DELETE FROM expenses WHERE id = $1`, [e1.body.expense.id]));
  await assert.rejects(getPool().query(`UPDATE expenses SET amount = 1 WHERE id = $1`, [e1.body.expense.id]));
  await assert.rejects(getPool().query(`UPDATE balance_adjustments SET amount = 1 WHERE id = $1`, [opening.body.adjustment.id]));

  // Monitoring: every income and expense of the day in one list, voided ones left out.
  assert.equal((await ali.call('GET', '/monitoring')).status, 403);
  const mon = (await admin.call('GET', '/monitoring', undefined, { from: today, to: today })).body;
  assert.equal(mon.totals.income, after.sources.reduce((n: number, s: any) => n + s.income, 0));
  assert.equal(mon.totals.expense, 45000);
  assert.equal(mon.totals.adjust, 500000);
  assert.equal(mon.count, mon.totals.income_count + mon.totals.expense_count + 1);
  assert.ok(!mon.items.some((i: any) => i.note === 'xato'));
  assert.deepEqual(mon.expense.map((g: any) => g.key).sort(), ['kommunal', 'paket']);
  assert.equal(mon.income.find((g: any) => g.key === 'yandex').amount, 40000);
  assert.equal(mon.days[0].expense, 45000);
  const onlyCash = (await admin.call('GET', '/monitoring', undefined, { from: today, to: today, source: 'cash', kind: 'expense' })).body;
  assert.deepEqual(onlyCash.items.map((i: any) => [i.category, i.amount]), [['paket', 30000]]);
  const byCat = (await admin.call('GET', '/monitoring', undefined, { from: today, to: today, cat: 'pochta' })).body;
  assert.deepEqual(byCat.items.map((i: any) => [i.kind, i.method, i.amount]), [['income', 'pochta', 25000]]);
  const found = (await admin.call('GET', '/monitoring', undefined, { from: today, to: today, q: '200 ta' })).body;
  assert.equal(found.count, 1);
});

test('client list sorting and admin import', async () => {
  const admin = new Client();
  assert.equal((await admin.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  const worker = new Client();
  assert.equal((await worker.call('POST', '/auth/login', { username: 'sardor', password: 'worker123' })).status, 200);

  assert.equal((await worker.call('POST', '/clients/import', { rows: [{ code: 'X1' }] })).status, 403);
  const imp = await admin.call('POST', '/clients/import', { rows: [
    { code: 'lc 500', name: 'Jasur', phone: '+998901112233' },
    { code: 'LC-777', name: '', phone: '+998907770000' },
    { code: 'bad id!', name: 'X' },
  ] });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.equal(imp.body.created, 1);
  assert.equal(imp.body.updated, 1);
  assert.equal(imp.body.skipped, 1);
  const karim = (await admin.call('GET', '/clients/LC-777')).body.client;
  assert.equal(karim.full_name, 'Karim', 'empty name must not erase the existing one');
  assert.equal(karim.phone, '+998907770000');

  const most = (await worker.call('GET', '/clients', undefined, { sort: 'most' })).body;
  const totals = most.items.map((c: any) => c.total);
  assert.deepEqual(totals, [...totals].sort((a: number, b: number) => b - a));
  for (const c of most.items) assert.equal(c.cash + c.card, c.total);
  assert.equal(most.cash + most.card, most.total);
  const least = (await worker.call('GET', '/clients', undefined, { sort: 'least' })).body;
  assert.equal(least.items[0].code, 'LC500');
  assert.equal(least.items[0].total, 0);
  const active = (await worker.call('GET', '/clients', undefined, { sort: 'active' })).body;
  const counts = active.items.map((c: any) => c.count);
  assert.deepEqual(counts, [...counts].sort((a: number, b: number) => b - a));
  assert.equal((await worker.call('GET', '/clients', undefined, { q: 'jasur' })).body.items[0].code, 'LC500');
});

test('payment import from a report skips what the kassa already has', async () => {
  const admin = new Client();
  assert.equal((await admin.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  const worker = new Client();
  assert.equal((await worker.call('POST', '/auth/login', { username: 'sardor', password: 'worker123' })).status, 200);
  assert.equal((await worker.call('POST', '/payments/import', { rows: [{ date: '2026-10-01', code: 'A1', method: 'cash', amount: 1 }] })).status, 403);

  // 2026-10-05 101111: the legacy seed already holds cash 150000 and card 250000 for that day.
  const rows = [
    { date: '2026-10-05', code: '101111', method: 'cash', amount: 150000, note: 'Reyslar: 3' },
    { date: '2026-10-05', code: '101111', method: 'card', amount: 250000 },
    { date: '2026-10-08', code: '303030', method: 'yandex', amount: 70000, note: 'Reyslar: 1' },
    { date: '2026-10-08', code: '303030', method: 'yandex', amount: 70000 },
    { date: '2026-10-09', code: '303031', method: 'pochta', amount: 25000 },
    { date: '2999-01-01', code: '1', method: 'cash', amount: 5 },
    { date: '2026-10-09', code: '1', method: 'crypto', amount: 5 },
  ];
  const before = (await admin.call('GET', '/summary', undefined, { from: '2026-10-01', to: '2026-10-31' })).body.totals.total;
  const dry = await admin.call('POST', '/payments/import', { rows, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.adding.count, 3);
  assert.equal(dry.body.adding.total, 165000);
  assert.equal(dry.body.alreadyInKassa, 2);
  assert.equal(dry.body.invalid, 2);
  assert.equal(dry.body.newClients, 2);
  assert.equal((await admin.call('GET', '/summary', undefined, { from: '2026-10-01', to: '2026-10-31' })).body.totals.total, before, 'dry run writes nothing');

  const real = await admin.call('POST', '/payments/import', { rows });
  assert.equal(real.body.adding.count, 3);
  const after = (await admin.call('GET', '/summary', undefined, { from: '2026-10-01', to: '2026-10-31' })).body.totals;
  assert.equal(after.total, before + 165000);
  const day = (await admin.call('GET', '/payments', undefined, { from: '2026-10-08', to: '2026-10-08' })).body.items;
  assert.equal(day.length, 2);
  assert.equal(day[0].created_by_name, 'Excel hisobot');

  const again = await admin.call('POST', '/payments/import', { rows });
  assert.equal(again.body.adding.count, 0, 'uploading the same file twice adds nothing');
  assert.equal(again.body.alreadyInKassa, 5);
});

test('cash book import: opening balance and expenses, safe to repeat', async () => {
  const admin = new Client();
  assert.equal((await admin.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  const rows = [
    { date: '2026-10-01', kind: 'opening', source: 'cash', amount: 370000 },
    { date: '2026-10-01', source: 'cash', category: 'tovar', amount: 200000, note: 'tovarga' },
    { date: '2026-10-03', source: 'cash', category: 'boshqa', amount: 5000, note: "tog'amga" },
    { date: '2026-10-03', source: 'cash', category: 'boshqa', amount: 5000, note: '' },
    { date: '2026-10-03', source: 'cash', category: 'nimadir', amount: 5000 },
  ];
  const dry = await admin.call('POST', '/expenses/import', { rows, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.adding.count, 2);
  assert.equal(dry.body.invalid, 2);
  assert.equal(dry.body.opening[0].target, 370000);

  await admin.call('POST', '/expenses/import', { rows });
  const oct1 = (await admin.call('GET', '/balance', undefined, { date: '2026-10-01' })).body;
  const cash = oct1.sources.find((s: any) => s.source === 'cash');
  assert.equal(cash.opening, 370000, 'day opens with the cash book amount');
  assert.equal(cash.expense, 200000);

  // The monthly book adds up to the same balance, and carries each expense's reason.
  const month = (await admin.call('GET', '/balance/month', undefined, { month: '2026-10' })).body;
  assert.equal(month.first, '2026-10-01');
  const oct1Flow = month.days.filter((d: any) => d.day === '2026-10-01' && d.source === 'cash')
    .reduce((t: number, d: any) => t + d.income - d.expense + d.adjustment, 0);
  assert.equal(month.opening.cash + oct1Flow, cash.closing);
  assert.ok(month.expenses.some((e: any) => e.amount === 200000 && e.category === 'tovar' && e.note === 'tovarga'));
  const span = (await admin.call('GET', '/balance/month', undefined, { from: '2026-10-01', to: '2026-10-01' })).body;
  assert.deepEqual([span.first, span.last, span.opening.cash], ['2026-10-01', '2026-10-01', month.opening.cash], 'any span of days works');
  assert.equal((await new Client().call('GET', '/balance/month')).status, 401);

  const again = await admin.call('POST', '/expenses/import', { rows });
  assert.equal(again.body.adding.count, 0);
  assert.equal(again.body.opening[0].adjustment, 0, 'second upload needs no correction');
  assert.equal((await admin.call('GET', '/balance', undefined, { date: '2026-10-01' })).body.sources.find((s: any) => s.source === 'cash').opening, 370000);
});

test('worker permissions are set by the admin and enforced by the server', async () => {
  const admin = new Client();
  assert.equal((await admin.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  const created = await admin.call('POST', '/staff', { username: 'nodir', fullName: 'Nodir Karimov', password: 'worker123', role: 'worker' });
  assert.equal(created.status, 201);
  const id = created.body.staff.id;
  const w = new Client();
  const login = await w.call('POST', '/auth/login', { username: 'nodir', password: 'worker123' });
  assert.deepEqual(login.body.user.permissions, ['payments.create', 'reports.view', 'orders.manage', 'clients.view'], 'default worker rights');
  assert.equal((await w.call('GET', '/balance')).status, 403);
  assert.equal((await w.call('GET', '/summary')).status, 200);

  // Take away reports and payment entry, give the balance.
  // The old single "balance.view" right still arrives from older pages: it means both kassas.
  const upd = await admin.call('PATCH', `/staff/${id}`, { permissions: ['balance.view', 'not-a-right'] });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.deepEqual(upd.body.staff.permissions, ['kassa.cash', 'kassa.card']);
  assert.deepEqual((await w.call('GET', '/auth/me')).body.user.permissions, ['kassa.cash', 'kassa.card'], 'applies without signing in again');
  assert.equal((await w.call('GET', '/summary')).status, 403);
  assert.equal((await w.call('GET', '/balance')).status, 200);
  assert.equal((await w.call('POST', '/payments', { photos: PHOTOS, clientCode: 'P-1', amount: 1000, method: 'cash' })).status, 403);
  const own = await w.call('GET', '/payments');
  assert.equal(own.status, 200);
  assert.equal(own.body.items.length, 0, 'without reports a worker sees only their own payments');
  // Without the Mijozlar right, the client list (with everyone's money) and the Excel month stay closed.
  assert.equal((await w.call('GET', '/clients')).status, 403);
  assert.equal((await w.call('PUT', '/excel-month', { month: '2026-12' })).status, 200, 'a kassa holder may move the Excel month');
  await admin.call('PATCH', `/staff/${id}`, { permissions: ['payments.create'] });
  assert.equal((await w.call('GET', '/clients')).status, 403);
  assert.equal((await w.call('GET', '/clients/NO-SUCH-1')).status, 404, 'the kassa still looks one client up by ID');
  assert.equal((await w.call('PUT', '/excel-month', { month: '2026-12' })).status, 403);
  await admin.call('PATCH', `/staff/${id}`, { permissions: [] });
  assert.equal((await w.call('GET', '/clients/NO-SUCH-1')).status, 403);
  await admin.call('PATCH', `/staff/${id}`, { permissions: ['kassa.cash', 'kassa.card'] });

  // Only an admin edits rights; an admin always has every right.
  assert.equal((await w.call('PATCH', `/staff/${id}`, { permissions: ['reports.view'] })).status, 403);
  const me = (await admin.call('GET', '/auth/me')).body.user;
  assert.ok(me.permissions.includes('staff.view') && me.permissions.includes('payments.void'));
});

test('attendance: check in and out near the office only, totals for the admin', async () => {
  const admin = new Client();
  assert.equal((await admin.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  const w = new Client();
  assert.equal((await w.call('POST', '/auth/login', { username: 'sardor', password: 'worker123' })).status, 200);

  // No office set yet: allowed anywhere.
  assert.equal((await w.call('POST', '/attendance/check-in', {})).status, 201);
  assert.equal((await w.call('POST', '/attendance/check-in', {})).status, 409, 'cannot arrive twice');
  assert.equal((await w.call('POST', '/attendance/check-out', {})).status, 200);
  assert.equal((await w.call('POST', '/attendance/check-out', {})).status, 409, 'nothing open to close');

  assert.equal((await w.call('PUT', '/office', { lat: 41.311, lng: 69.279, radius: 100 })).status, 403);
  assert.equal((await admin.call('PUT', '/office', { lat: 41.311, lng: 69.279, radius: 100 })).status, 200);
  assert.equal((await w.call('POST', '/attendance/check-in', {})).status, 400, 'location required once the office is set');
  const far = await w.call('POST', '/attendance/check-in', { lat: 41.33, lng: 69.279, accuracy: 20 });
  assert.equal(far.status, 403, 'about 2 km away');
  assert.match(far.body.error, /km uzoqdasiz/);
  assert.equal((await w.call('POST', '/attendance/check-in', { lat: 41.3115, lng: 69.2792, accuracy: 15 })).status, 201);
  const me = (await w.call('GET', '/attendance/me')).body;
  assert.ok(me.open && me.officeSet);
  assert.equal(me.items.length, 2);

  assert.equal((await w.call('GET', '/attendance')).status, 403, 'workers do not see everyone by default');
  const all = await admin.call('GET', '/attendance', undefined, { from: today, to: today });
  assert.equal(all.status, 200);
  assert.equal(all.body.items.filter((r: any) => r.user_name === 'Sardor Rahimov' || r.user_id === me.open.user_id).length, 2);

  // The admin fixes a forgotten "Ketdim".
  const inAt = new Date(Date.now() - 3 * 3600_000).toISOString();
  const outAt = new Date(Date.now() - 3600_000).toISOString();
  const fix = await admin.call('PATCH', `/attendance/${me.open.id}`, { checkInAt: inAt, checkOutAt: outAt });
  assert.equal(fix.status, 200, JSON.stringify(fix.body));
  assert.equal((await admin.call('PATCH', `/attendance/${me.open.id}`, { checkInAt: outAt, checkOutAt: inAt })).status, 400);
  assert.equal((await w.call('GET', '/attendance/me')).body.open, null);

  // A forgotten "Ketdim" from an earlier day does not block today's "Keldim".
  const uid = me.open.user_id;
  await getPool().query(`INSERT INTO attendance (user_id, check_in_at) VALUES ($1, NOW() - interval '2 days')`, [uid]);
  assert.equal((await w.call('POST', '/attendance/check-in', { lat: 41.311, lng: 69.279, accuracy: 10 })).status, 201);
  const old = await getPool().query(`SELECT forgot_out, check_out_at = check_in_at AS zero FROM attendance WHERE user_id = $1 AND check_in_at < NOW() - interval '1 day'`, [uid]);
  assert.deepEqual(old.rows, [{ forgot_out: true, zero: true }]);
});

test.after(async () => {
  await getPool().end();
});

test('roles: the owner manages admins, an admin is limited by the owner and manages only workers', async () => {
  const owner = new Client();
  assert.equal((await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  const made = await owner.call('POST', '/staff', { username: 'bobur', fullName: 'Bobur Aliyev', password: 'worker123', role: 'admin' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const adminId = made.body.staff.id;
  const adm = new Client();
  const login = await adm.call('POST', '/auth/login', { username: 'bobur', password: 'worker123' });
  assert.equal(login.body.user.role, 'admin');
  assert.ok(login.body.user.permissions.includes('staff.manage'), 'a new admin starts with every right');

  // The owner takes the balance away from the admin.
  const all = login.body.user.permissions.filter((p: string) => !p.startsWith('kassa.'));
  assert.equal((await owner.call('PATCH', `/staff/${adminId}`, { permissions: all })).status, 200);
  assert.equal((await adm.call('GET', '/balance')).status, 403);

  // The admin manages workers, but cannot give rights they lack, touch admins or the owner, or make admins.
  const worker = await adm.call('POST', '/staff', { username: 'kamol', fullName: 'Kamol', password: 'worker123', role: 'worker' });
  assert.equal(worker.status, 201);
  assert.equal((await adm.call('PATCH', `/staff/${worker.body.staff.id}`, { permissions: ['payments.void'] })).status, 200);
  assert.equal((await adm.call('PATCH', `/staff/${worker.body.staff.id}`, { permissions: ['kassa.cash'] })).status, 403);
  assert.equal((await adm.call('POST', '/staff', { username: 'boss2', fullName: 'Boss', password: 'worker123', role: 'admin' })).status, 403);
  assert.equal((await adm.call('PATCH', `/staff/${worker.body.staff.id}`, { role: 'owner' })).status, 403);
  const ownerId = (await owner.call('GET', '/auth/me')).body.user.id;
  assert.equal((await adm.call('PATCH', `/staff/${ownerId}`, { isActive: false })).status, 403);
  assert.equal((await adm.call('PUT', '/office', { office: null })).status, 200, 'staff.manage sets the office');

  // The last owner stays an owner.
  assert.equal((await owner.call('PATCH', `/staff/${ownerId}`, { role: 'admin' })).status, 400);
  // Promoting to owner gives everything back; demoting again starts from full admin rights.
  assert.equal((await owner.call('PATCH', `/staff/${adminId}`, { role: 'owner' })).status, 200);
  assert.equal((await adm.call('GET', '/balance')).status, 200);
  const back = await owner.call('PATCH', `/staff/${adminId}`, { role: 'admin' });
  assert.equal(back.status, 200);
  assert.ok(back.body.staff.permissions.includes('kassa.cash') && back.body.staff.permissions.includes('kassa.card'));
});

test('telegram: owner connects a bot, gets void alerts, the evening report and a backup', async () => {
  const sent: Array<{ method: string; body: any }> = [];
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  globalThis.fetch = (async (url: string, init: any) => {
    const method = String(url).split('/').pop()!;
    if (failSends && method.startsWith('send')) throw new Error('network down');
    const body = init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : JSON.parse(init.body);
    sent.push({ method, body });
    const result = method === 'getMe' ? { username: 'laylak_test_bot' }
      : method === 'getUpdates' ? [{ message: { text: `/start ${codeSeen}`, chat: { id: 777, type: 'private', first_name: 'Ega' } } }, ...groupUpdates]
      : true;
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as typeof fetch;
  let codeSeen = '';
  let failSends = false;
  const groupUpdates: any[] = [];
  try {
    const owner = new Client();
    assert.equal((await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
    const w = new Client();
    assert.equal((await w.call('POST', '/auth/login', { username: 'sardor', password: 'worker123' })).status, 200);
    assert.equal((await w.call('GET', '/telegram')).status, 403);
    assert.equal((await w.call('GET', '/backup')).status, 403);

    assert.equal((await owner.call('PUT', '/telegram', { token: 'bad' })).status, 400);
    const token = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw1';
    const put = await owner.call('PUT', '/telegram', { token });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.telegram.connected, false);
    codeSeen = put.body.telegram.code;
    const check = await owner.call('POST', '/telegram/check');
    assert.equal(check.status, 200, JSON.stringify(check.body));
    assert.deepEqual([check.body.telegram.connected, check.body.telegram.chatName], [true, 'Ega']);
    assert.ok(!JSON.stringify(check.body).includes(token), 'token never goes back to the browser');
    assert.ok(!JSON.stringify((await owner.call('GET', '/system')).body).includes(token));

    // A group: only one the owner added the bot to counts; a group that became a supergroup keeps working.
    assert.equal((await owner.call('POST', '/telegram/group')).status, 404);
    const bot = { id: 1, is_bot: true, username: 'laylak_test_bot' };
    groupUpdates.push({ message: { chat: { id: -5, type: 'group', title: 'Begona' }, from: { id: 999 }, new_chat_members: [bot] } });
    assert.equal((await owner.call('POST', '/telegram/group')).status, 404, 'a stranger adding the bot is ignored');
    groupUpdates.push(
      { message: { chat: { id: -100, type: 'group', title: 'Kassa guruh' }, from: { id: 777 }, new_chat_members: [bot] } },
      { message: { chat: { id: -100, type: 'group', title: 'Kassa guruh' }, from: { id: 777 }, migrate_to_chat_id: -1001 } },
    );
    sent.length = 0;
    const group = await owner.call('POST', '/telegram/group');
    assert.equal(group.status, 200, JSON.stringify(group.body));
    assert.equal(group.body.telegram.groupName, 'Kassa guruh');
    assert.equal(sent.find((x) => x.method === 'sendMessage')?.body.chat_id, -1001);
    assert.equal((await w.call('POST', '/telegram/group')).status, 403);

    // Or by the code from the Sozlamalar page, from any account (an anonymous admin too), in a topic.
    const groupCode = (await owner.call('DELETE', '/telegram/group')).body.telegram.groupCode;
    assert.match(groupCode, /^\d{6}$/);
    groupUpdates.push({ message: { chat: { id: -1001, type: 'supergroup', title: 'Hisobotlar', is_forum: true }, from: { id: 1087968824 },
      is_topic_message: true, message_thread_id: 42, text: `/start@laylak_test_bot ${groupCode}` } });
    sent.length = 0;
    const byCode = await owner.call('POST', '/telegram/group');
    assert.equal(byCode.status, 200, JSON.stringify(byCode.body));
    assert.deepEqual([byCode.body.telegram.groupName, byCode.body.telegram.groupCode], ['Hisobotlar', null]);
    const hello = sent.find((x) => x.method === 'sendMessage')!;
    assert.deepEqual([hello.body.chat_id, hello.body.message_thread_id], [-1001, 42]);

    // Cancelling a payment alerts the owner.
    const pay = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'TG-1', amount: 55000, method: 'cash' });
    // The orders picture goes to the admin with the type and sum, after the answer.
    assert.equal(pay.body.telegram, 'queued');
    await backgroundSettled();
    const photo = sent.find((x) => x.method === 'sendPhoto');
    assert.ok(photo && photo.body.photo instanceof Blob);
    assert.match(photo.body.caption, /💵 <b>Naqd · 55 000 soʻm<\/b>\nTG-1/);
    assert.deepEqual(sent.filter((x) => x.method === 'sendPhoto').map((x) => Number(x.body.chat_id)).sort(), [-1001, 777], 'owner and group');
    assert.equal(sent.find((x) => x.method === 'sendPhoto' && Number(x.body.chat_id) === -1001)?.body.message_thread_id, '42', 'into the topic');
    sent.length = 0;
    assert.equal((await owner.call('POST', `/payments/${pay.body.payment.id}/void`, { reason: 'xato kiritildi' })).status, 200);
    await backgroundSettled();
    assert.equal(sent[0]?.method, 'sendMessage');
    assert.match(sent[0].body.text, /bekor qilindi[\s\S]*55 000 soʻm[\s\S]*xato kiritildi/);
    assert.deepEqual(sent.map((x) => x.body.chat_id).sort(), [-1001, 777]);

    // Pausing the group: payments still reach the owner but not the group, until it is resumed.
    assert.equal((await w.call('PUT', '/telegram/group/pause', { paused: true })).status, 403);
    const paused = await owner.call('PUT', '/telegram/group/pause', { paused: true });
    assert.deepEqual([paused.body.telegram.groupName, paused.body.telegram.groupPaused], ['Hisobotlar', true]);
    sent.length = 0;
    assert.equal((await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'TG-2', amount: 1000, method: 'cash' })).body.telegram, 'queued');
    await backgroundSettled();
    assert.deepEqual(sent.filter((x) => x.method === 'sendPhoto').map((x) => Number(x.body.chat_id)), [777], 'owner only while paused');
    assert.equal((await owner.call('PUT', '/telegram/group/pause', { paused: false })).body.telegram.groupPaused, false);
    sent.length = 0;
    await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'TG-3', amount: 1000, method: 'cash' });
    await backgroundSettled();
    assert.deepEqual(sent.filter((x) => x.method === 'sendPhoto').map((x) => Number(x.body.chat_id)).sort(), [-1001, 777], 'group again');

    // Pausing the owner's own chat: payments go only to the group; with both paused nothing is sent.
    assert.equal((await w.call('PUT', '/telegram/personal/pause', { paused: true })).status, 403);
    assert.equal((await owner.call('PUT', '/telegram/personal/pause', { paused: true })).body.telegram.personalPaused, true);
    sent.length = 0;
    await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'TG-4', amount: 1000, method: 'cash' });
    await backgroundSettled();
    assert.deepEqual(sent.filter((x) => x.method === 'sendPhoto').map((x) => Number(x.body.chat_id)), [-1001], 'group only');
    await owner.call('PUT', '/telegram/group/pause', { paused: true });
    sent.length = 0;
    await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'TG-5', amount: 1000, method: 'cash' });
    await backgroundSettled();
    assert.equal(sent.filter((x) => x.method === 'sendPhoto').length, 0, 'both paused');
    // A test message reaches a paused chat too, so the owner can check it.
    sent.length = 0;
    assert.equal((await owner.call('POST', '/telegram/test', { target: 'personal' })).status, 200);
    assert.equal((await owner.call('POST', '/telegram/test', { target: 'group' })).status, 200);
    assert.deepEqual(sent.map((x) => Number(x.body.chat_id)), [777, -1001]);
    await owner.call('PUT', '/telegram/group/pause', { paused: false });
    assert.equal((await owner.call('PUT', '/telegram/personal/pause', { paused: false })).body.telegram.personalPaused, false);

    // A cancelled expense is reported too, like a cancelled payment.
    sent.length = 0;
    const exp = await owner.call('POST', '/expenses', { amount: 7000, source: 'cash', category: 'paket', note: 'sinov' });
    await backgroundSettled();
    // A new expense goes to the owner's chat; the group gets it only when the owner picks it.
    assert.match(sent[0]?.body.text ?? '', /Rasxod · 7 000 soʻm[\s\S]*1-kassa \(naqd\)[\s\S]*sinov/);
    assert.deepEqual(sent.map((x) => Number(x.body.chat_id)), [777]);
    sent.length = 0;
    assert.equal((await owner.call('POST', `/expenses/${exp.body.expense.id}/void`, { reason: 'xato yozildi' })).status, 200);
    await backgroundSettled();
    assert.match(sent[0]?.body.text ?? '', /Rasxod bekor qilindi[\s\S]*7 000 soʻm[\s\S]*xato yozildi/);
    assert.deepEqual(sent.map((x) => Number(x.body.chat_id)).sort(), [-1001, 777]);

    // Attendance: "Keldim" and "Ketdim" are reported with who and when.
    const here = { lat: 41.311, lng: 69.279, accuracy: 10 };
    await w.call('POST', '/attendance/check-out', here);
    await backgroundSettled();
    sent.length = 0;
    assert.equal((await w.call('POST', '/attendance/check-in', here)).status, 201);
    await backgroundSettled();
    assert.match(sent.find((x) => x.method === 'sendMessage')?.body.text ?? '', /Sardor keldi<\/b> · \d\d:\d\d/);
    sent.length = 0;
    assert.equal((await w.call('POST', '/attendance/check-out', here)).status, 200);
    await backgroundSettled();
    assert.match(sent.find((x) => x.method === 'sendMessage')!.body.text, /ketdi[\s\S]*Ishda: \d+ daqiqa/);

    // Telegram down: the payment is still saved at once, and the miss is written to the audit log.
    failSends = true;
    const offline = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'TG-4', amount: 1000, method: 'cash' });
    assert.deepEqual([offline.status, offline.body.telegram], [201, 'queued']);
    await backgroundSettled();
    failSends = false;
    const miss = await getPool().query(`SELECT 1 FROM audit_log WHERE action = 'telegram_failed' AND entity_id = $1`, [offline.body.payment.id]);
    assert.equal(miss.rowCount, 1);
    // The refusal is shown on the settings page until a message gets through again.
    const withError = (await owner.call('GET', '/telegram')).body.telegram;
    assert.deepEqual(withError.errors.map((e: any) => e.chat).sort(), ['group', 'personal']);
    assert.match(withError.errors[0].message, /aloqa/);
    assert.deepEqual((await owner.call('POST', '/telegram/test', { target: 'personal' })).body.telegram.errors.map((e: any) => e.chat), ['group']);
    assert.equal((await owner.call('POST', '/telegram/test', { target: 'group' })).body.telegram.errors.length, 0);

    // The group can skip payment pictures or cancel alerts; the owner still gets both.
    assert.equal((await w.call('PUT', '/telegram/group/kinds', { payments: false, cancels: true })).status, 403);
    const kinds = (await owner.call('PUT', '/telegram/group/kinds', { payments: false, cancels: true })).body.telegram;
    assert.deepEqual([kinds.groupPayments, kinds.groupCancels], [false, true]);
    sent.length = 0;
    const tg6 = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'TG-6', amount: 1000, method: 'cash' });
    await backgroundSettled();
    assert.deepEqual(sent.filter((x) => x.method === 'sendPhoto').map((x) => Number(x.body.chat_id)), [777], 'no pictures in the group');
    sent.length = 0;
    await owner.call('POST', `/payments/${tg6.body.payment.id}/void`, { reason: 'sinov uchun' });
    await backgroundSettled();
    assert.deepEqual(sent.map((x) => Number(x.body.chat_id)).sort(), [-1001, 777], 'cancel alerts still go to the group');
    await owner.call('PUT', '/telegram/group/kinds', { payments: true, cancels: false });
    const exp5 = await owner.call('POST', '/expenses', { amount: 5000, source: 'cash', category: 'paket', note: 'x' });
    await backgroundSettled();
    sent.length = 0;
    await owner.call('POST', `/expenses/${exp5.body.expense.id}/void`, { reason: 'sinov uchun' });
    await backgroundSettled();
    assert.deepEqual(sent.map((x) => Number(x.body.chat_id)), [777], 'cancel alerts only to the owner');
    await owner.call('PUT', '/telegram/group/kinds', { payments: true, cancels: true });

    // Orders taken off the list: one alert with how many, the total and who.
    const delRows = [1, 2].map((i) => ({ clientCode: 'TGD-10000' + i, orderNo: `7700${i}`, transport: 'Avto', amount: 2000 * i }));
    const delOrders = (await owner.call('POST', '/orders/import', { rows: delRows })).body.orders;
    sent.length = 0;
    await owner.call('POST', '/orders/delete', { ids: delOrders.map((o: any) => o.id) });
    await backgroundSettled();
    assert.equal(sent.length, 2, 'owner and group, once each');
    assert.match(sent[0].body.text, /2 ta buyurtma oʻchirildi[\s\S]*6 000 soʻm[\s\S]*100001/);

    // Message texts: the owner's words are used, empty lines drop out, and the default can be put back.
    assert.equal((await w.call('PUT', '/telegram/templates', { key: 'paymentVoid', text: 'x' })).status, 403);
    assert.equal((await owner.call('PUT', '/telegram/templates', { key: 'nimadir', text: 'x' })).status, 400);
    assert.equal((await owner.call('PUT', '/telegram/templates', { key: 'paymentVoid', text: 'x'.repeat(901) })).status, 400);
    const custom = await owner.call('PUT', '/telegram/templates', { key: 'paymentVoid', text: '❌ *Bekor* {{mijoz}} {{summa}}\nIzoh: {{yoq}}\n<{{sabab}}>' });
    assert.equal(custom.status, 200);
    assert.ok(custom.body.texts.paymentVoid);
    assert.deepEqual(custom.body.off, []);
    const tpl = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'TPL-1', amount: 3000, method: 'cash' });
    await backgroundSettled();
    sent.length = 0;
    await owner.call('POST', `/payments/${tpl.body.payment.id}/void`, { reason: 'a&b' });
    await backgroundSettled();
    assert.equal(sent[0].body.text, '❌ <b>Bekor</b> TPL-1 3 000 soʻm\n&lt;a&amp;b&gt;');
    sent.length = 0;
    assert.equal((await owner.call('POST', '/telegram/templates/test', { key: 'payment', text: '' })).status, 200);
    assert.match(sent[0].body.text, /Namuna[\s\S]*<b>Naqd · 125 000 soʻm<\/b>/);
    assert.deepEqual((await owner.call('PUT', '/telegram/templates', { key: 'paymentVoid', text: null })).body.texts, {});
    assert.deepEqual((await owner.call('GET', '/telegram/templates')).body, { texts: {}, off: [], chats: {} });

    // A message switched off is not sent at all; the payment itself is still saved.
    assert.deepEqual((await owner.call('PUT', '/telegram/templates', { key: 'payment', on: false })).body.off, ['payment']);
    sent.length = 0;
    const quiet = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'TPL-2', amount: 4000, method: 'card' });
    assert.equal(quiet.status, 201);
    await backgroundSettled();
    assert.equal(sent.length, 0, 'payment message switched off');
    assert.deepEqual((await owner.call('PUT', '/telegram/templates', { key: 'payment', on: true })).body.off, []);

    // Each message picks its own chats: the owner's account, the group, or both.
    await owner.call('PUT', '/telegram/templates', { key: 'paymentVoid', text: null });
    const routed = await owner.call('PUT', '/telegram/templates', { key: 'paymentVoid', chats: { group: false } });
    assert.deepEqual(routed.body.chats, { paymentVoid: { group: false } });
    const r1 = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'RT-1', amount: 1000, method: 'cash' });
    await backgroundSettled();
    sent.length = 0;
    await owner.call('POST', `/payments/${r1.body.payment.id}/void`, { reason: 'sinov uchun' });
    await backgroundSettled();
    assert.deepEqual(sent.map((x) => Number(x.body.chat_id)), [777], 'cancel alert to the owner only');
    await owner.call('PUT', '/telegram/templates', { key: 'payment', chats: { personal: false } });
    sent.length = 0;
    const r2 = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'RT-2', amount: 1000, method: 'cash' });
    await backgroundSettled();
    assert.deepEqual(sent.map((x) => Number(x.body.chat_id)), [-1001], 'payment picture to the group only');
    await owner.call('PUT', '/telegram/templates', { key: 'paymentVoid', chats: { personal: false, group: false } });
    sent.length = 0;
    await owner.call('POST', `/payments/${r2.body.payment.id}/void`, { reason: 'sinov uchun' });
    await backgroundSettled();
    assert.equal(sent.length, 0, 'no chat chosen: sent nowhere');
    assert.equal((await owner.call('PUT', '/telegram/templates', { key: 'dailyReport', chats: { group: true } })).status, 400, 'the report stays with the owner');
    await owner.call('PUT', '/telegram/templates', { key: 'paymentVoid', chats: { personal: true, group: true } });
    await owner.call('PUT', '/telegram/templates', { key: 'payment', chats: { personal: true } });

    // Someone the owner allowed manages the messages; linking the bot and the backup stay with the owner.
    assert.equal((await owner.call('POST', '/staff', { username: 'xabarchi', fullName: 'Xabarchi', password: 'worker123', role: 'admin' })).status, 201);
    const adm = new Client();
    assert.equal((await adm.call('POST', '/auth/login', { username: 'xabarchi', password: 'worker123' })).status, 200);
    assert.equal((await adm.call('GET', '/telegram')).status, 403, 'an admin does not get messages by default');
    const admId = (await owner.call('GET', '/staff')).body.items.find((u: any) => u.username === 'xabarchi').id;
    assert.equal((await owner.call('PATCH', `/staff/${admId}`, { permissions: ['messages.manage', 'reports.view'] })).status, 200);
    assert.equal((await adm.call('GET', '/telegram')).status, 200);
    assert.equal((await adm.call('PUT', '/telegram/templates', { key: 'expenseVoid', on: true })).status, 200);
    assert.equal((await adm.call('DELETE', '/telegram')).status, 403);
    assert.equal((await adm.call('GET', '/backup')).status, 403);
    await owner.call('PATCH', `/staff/${admId}`, { isActive: false });

    // A worker links their own Telegram; the owner picks which messages reach them.
    const mine = (await w.call('GET', '/telegram/me')).body.telegram;
    assert.equal(mine.linked, false);
    assert.match(mine.code, /^K\d{8}$/);
    assert.equal((await w.call('POST', '/telegram/me/check')).status, 404, 'nothing sent to the bot yet');
    groupUpdates.push({ message: { text: `/start ${mine.code}`, chat: { id: 555, type: 'private', first_name: 'Sardor' } } });
    const linkedMe = await w.call('POST', '/telegram/me/check');
    assert.equal(linkedMe.status, 200, JSON.stringify(linkedMe.body));
    assert.deepEqual([linkedMe.body.telegram.linked, linkedMe.body.telegram.messages], [true, []]);
    assert.equal((await w.call('GET', '/telegram/people')).status, 403);
    const people = (await owner.call('GET', '/telegram/people')).body.items;
    assert.deepEqual(people.map((p: any) => p.chat_name), ['Sardor']);
    assert.equal((await w.call('PUT', '/telegram/templates', { key: 'paymentVoid', chats: { staff: [people[0].id] } })).status, 403);
    assert.equal((await owner.call('PUT', '/telegram/templates', { key: 'dailyReport', chats: { staff: [people[0].id] } })).status, 400);
    const given = await owner.call('PUT', '/telegram/templates', { key: 'paymentVoid', chats: { staff: [people[0].id, 'nonsense'] } });
    assert.deepEqual(given.body.chats.paymentVoid.staff, [people[0].id]);
    assert.deepEqual((await w.call('GET', '/telegram/me')).body.telegram.messages, ['paymentVoid']);
    sent.length = 0;
    const r3 = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'RT-3', amount: 1000, method: 'cash' });
    await backgroundSettled();
    assert.ok(!sent.some((x) => Number(x.body.chat_id) === 555), 'payment pictures are not given to the worker');
    sent.length = 0;
    await owner.call('POST', `/payments/${r3.body.payment.id}/void`, { reason: 'sinov uchun' });
    await backgroundSettled();
    assert.deepEqual(sent.map((x) => Number(x.body.chat_id)).sort(), [-1001, 555, 777]);
    const staffLog = (await owner.call('GET', '/telegram/log', undefined, { limit: '5' })).body.items;
    assert.ok(staffLog.some((m: any) => m.chat === 'staff:Sardor Aliyev' || m.chat.startsWith('staff:')));
    // Ommaviy xabarlar: a draft, a test to the owner, then to every linked worker; a scheduled one waits for its time.
    assert.equal((await w.call('GET', '/broadcasts')).status, 403);
    assert.equal((await owner.call('POST', '/broadcasts', { text: 'x', buttons: [{ text: 'Sayt', url: 'javascript:alert(1)' }] })).status, 400);
    const draft = await owner.call('POST', '/broadcasts', { title: 'Shanba', text: '*Diqqat*: shanba <ish> kuni', buttons: [{ text: 'Sayt', url: 'https://laylak.top' }] });
    assert.equal(draft.status, 201, JSON.stringify(draft.body));
    const bid = draft.body.broadcast.id;
    sent.length = 0;
    assert.equal((await owner.call('POST', `/broadcasts/${bid}/test`)).status, 200);
    assert.deepEqual([Number(sent[0].body.chat_id), sent[0].body.text], [777, '🧪 Sinov\n\n<b>Diqqat</b>: shanba &lt;ish&gt; kuni']);
    assert.deepEqual(sent[0].body.reply_markup.inline_keyboard, [[{ text: 'Sayt', url: 'https://laylak.top' }]]);
    sent.length = 0;
    const out = await owner.call('POST', `/broadcasts/${bid}/send`);
    assert.equal(out.body.people, 1);
    await backgroundSettled();
    assert.deepEqual(sent.map((x) => Number(x.body.chat_id)), [555]);
    const listed = (await owner.call('GET', '/broadcasts')).body.items.find((b: any) => b.id === bid);
    assert.deepEqual([listed.status, listed.delivered, listed.failed], ['sent', 1, 0]);
    assert.equal((await owner.call('POST', `/broadcasts/${bid}/send`)).status, 409, 'never twice');
    assert.equal((await owner.call('PUT', `/broadcasts/${bid}`, { text: 'boshqa' })).status, 409);
    const later = (await owner.call('POST', '/broadcasts', { text: 'Ertaga', sendAt: new Date(Date.now() + 3600_000).toISOString(), audience: { all: false, users: [people[0].id] } })).body.broadcast;
    sent.length = 0;
    assert.equal((await owner.call('POST', `/broadcasts/${later.id}/send`)).body.broadcast.status, 'scheduled');
    await backgroundSettled();
    assert.equal(sent.length, 0, 'waits for its time');
    await getPool().query(`UPDATE broadcasts SET send_at = NOW() - interval '1 minute' WHERE id = $1`, [later.id]);
    const { deliverDue } = await import('../server/broadcast.js');
    await deliverDue(true);
    assert.deepEqual(sent.map((x) => Number(x.body.chat_id)), [555]);
    assert.equal((await owner.call('GET', '/broadcasts')).body.items.find((b: any) => b.id === later.id).status, 'sent');

    assert.equal((await owner.call('DELETE', `/telegram/people/${people[0].id}`)).status, 200);
    sent.length = 0;
    await owner.call('POST', `/payments/${(await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'RT-4', amount: 1000, method: 'cash' })).body.payment.id}/void`, { reason: 'sinov uchun' });
    await backgroundSettled();
    assert.ok(!sent.some((x) => Number(x.body.chat_id) === 555), 'unlinked: nothing more');

    // The sent list shows what went where, newest first.
    const sentList = (await owner.call('GET', '/telegram/log', undefined, { limit: '40' })).body;
    assert.ok(sentList.total > 0);
    assert.equal(sentList.items[0].template, 'paymentVoid', 'newest first');
    assert.ok(sentList.items.some((m: any) => m.template === 'test'));
    assert.ok(sentList.items.some((m: any) => m.template === 'paymentVoid' && m.ok));
    assert.equal((await w.call('GET', '/telegram/log')).status, 403);

    // Backup: every table, without passwords or the token.
    const backup = await owner.call('GET', '/backup');
    assert.equal(backup.status, 200);
    const { gunzipSync } = await import('node:zlib');
    const dump = JSON.parse(gunzipSync(Buffer.from(backup.body.data, 'base64')).toString());
    assert.ok(dump.tables.payments.length > 0 && dump.tables.attendance && dump.tables.clients);
    assert.ok(!('app_sessions' in dump.tables));
    assert.ok(!JSON.stringify(dump).includes('scrypt$') && !JSON.stringify(dump).includes(token));

    // The cron: secret checked, nothing before 19:00 Tashkent, then exactly one report a day.
    process.env.CRON_SECRET = 'cron-test';
    const cron = (auth?: string) => handleApi({ method: 'GET', path: '/cron/daily', query: {}, body: {}, headers: { authorization: auth } }) as Promise<{ status: number; body: any }>;
    assert.equal((await cron()).status, 401);
    const day = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
    Date.now = () => Date.parse(`${day}T10:00:00Z`); // 15:00 in Tashkent
    assert.equal((await cron('Bearer cron-test')).body.reason, 'early');
    // The owner can move the report: only between 12:00 and 23:00, and the cron honours the new time.
    assert.equal((await owner.call('GET', '/telegram')).body.telegram.reportTime, '19:00');
    assert.equal((await owner.call('PUT', '/telegram/report-time', { time: '23:30' })).status, 400);
    assert.equal((await owner.call('PUT', '/telegram/report-time', { time: '9:00' })).status, 400);
    const moved = await owner.call('PUT', '/telegram/report-time', { time: '20:30' });
    assert.equal(moved.body.telegram.reportTime, '20:30');
    Date.now = () => Date.parse(`${day}T15:10:00Z`); // 20:10 in Tashkent
    assert.equal((await cron('Bearer cron-test')).body.reason, 'early');
    await owner.call('PUT', '/telegram/report-time', { time: '19:00' });
    Date.now = () => Date.parse(`${day}T14:05:00Z`); // 19:05 in Tashkent
    sent.length = 0;
    const first = await cron('Bearer cron-test');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.sent, true);
    assert.deepEqual(sent.map((s) => s.method), ['sendMessage', 'sendDocument', 'sendDocument', 'sendDocument', 'sendDocument']);
    assert.ok(sent.every((x) => Number(x.body.chat_id) === 777), 'report, Excel files and backup go to the owner only');
    // The two kassa books and the otchyot carry the month's name (PR #115), then comes the backup.
    const MONTHS = ['Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun', 'Iyul', 'Avgust', 'Sentyabr', 'Oktyabr', 'Noyabr', 'Dekabr'];
    const fileMonth = `${MONTHS[Number(day.slice(5, 7)) - 1]}_${day.slice(0, 4)}`;
    assert.deepEqual(sent.slice(1).map((x) => x.body.document.name),
      [`kassa_naxt_${fileMonth}.xlsx`, `kassa_karta_${fileMonth}.xlsx`, `otchyot_${fileMonth}.xlsx`, `laylak-zaxira-${day}.json.gz`]);
    const { default: readXlsx, readSheetNames } = await import('read-excel-file/node');
    const opsFile = Buffer.from(await sent[3].body.document.arrayBuffer());
    const ops = await readXlsx(opsFile, { sheet: 'Лист1' });
    assert.deepEqual(ops[0], ['sana', 'id', 'reyslar soni', 'naxt', 'karta', 'opshiy kassa', '10 kunlik kassa']);
    assert.ok(ops.length > 1, 'payments are in the otchyot');
    assert.deepEqual(await readSheetNames(Buffer.from(await sent[1].body.document.arrayBuffer())), ['kassa naxt', 'tushum umumiy']);
    assert.deepEqual(await readSheetNames(Buffer.from(await sent[2].body.document.arrayBuffer())), ['kassa karta', 'tushum umumiy']);
    assert.match(sent[0].body.text, /Jami:/);
    assert.doesNotMatch(sent[0].body.text, /Kim qancha kiritdi|Davomat|Kelmadi/);
    assert.equal((await cron('Bearer cron-test')).body.reason, 'already-sent');
    // Next day, the site's own requests send it on the minute, once, without waiting for the cron.
    process.env.DAILY_REPORT_ON_REQUEST = 'on';
    const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    Date.now = () => Date.parse(`${next}T14:01:00Z`); // 19:01 in Tashkent
    sent.length = 0;
    await owner.call('GET', '/telegram');
    await backgroundSettled();
    assert.equal(sent.filter((s) => s.method === 'sendMessage').length, 1, 'the report went out from a request');
    Date.now = () => Date.parse(`${next}T14:03:00Z`);
    await owner.call('GET', '/telegram');
    await backgroundSettled();
    assert.equal(sent.filter((s) => s.method === 'sendMessage').length, 1, 'and only once');
    assert.equal((await cron('Bearer cron-test')).body.reason, 'already-sent');
    process.env.DAILY_REPORT_ON_REQUEST = 'off';

    // Monthly report: only the owner, any month up to this one; it lists tushum and rasxod by kassa.
    Date.now = realNow;
    const month = today.slice(0, 7);
    assert.equal((await w.call('POST', '/telegram/send-monthly', { month })).status, 403);
    assert.equal((await owner.call('POST', '/telegram/send-monthly', { month: '2999-01' })).status, 400);
    assert.equal((await owner.call('POST', '/telegram/send-monthly', { month: '2026-13' })).status, 400);
    // An expense with a note: the note shows under its category, so "Boshqa" says what it was.
    assert.equal((await owner.call('POST', '/expenses', { amount: 30000, source: 'cash', category: 'boshqa', note: 'Video registrator' })).status, 201);
    await backgroundSettled();
    sent.length = 0;
    const monthly = await owner.call('POST', '/telegram/send-monthly', { month });
    assert.equal(monthly.status, 200, JSON.stringify(monthly.body));
    await backgroundSettled();
    assert.deepEqual(sent.map((x) => [x.method, Number(x.body.chat_id)]), [['sendMessage', 777]], 'only the owner until a group is picked');
    assert.match(sent[0].body.text, /◦ Video registrator — 30 000/);
    assert.doesNotMatch(sent[0].body.text, /izohsiz/);
    // Goods: only how many times and how much, no notes.
    assert.equal((await owner.call('POST', '/expenses', { amount: 50000, source: 'cash', category: 'tovar_olib_kelish', note: '3ta avto 03.11' })).status, 201);
    assert.equal((await owner.call('POST', '/expenses', { amount: 70000, source: 'cash', category: 'tovar_olib_kelish', note: 'avia 11.11' })).status, 201);
    await backgroundSettled();
    sent.length = 0;
    await owner.call('POST', '/telegram/send-monthly', { month });
    await backgroundSettled();
    assert.match(sent[0].body.text, /• Tovar olib kelish — 120 000 soʻm/);
    assert.doesNotMatch(sent[0].body.text, /3ta avto|marta/);
    // The owner turns notes on for goods and off for Boshqa.
    assert.deepEqual((await owner.call('GET', '/telegram/monthly-notes')).body.hidden, ['tovar', 'tovar_olib_kelish']);
    assert.equal((await w.call('PUT', '/telegram/monthly-notes', { hidden: [] })).status, 403);
    assert.deepEqual((await owner.call('PUT', '/telegram/monthly-notes', { hidden: ['boshqa', 'nope'] })).body.hidden, ['boshqa']);
    sent.length = 0;
    await owner.call('POST', '/telegram/send-monthly', { month });
    await backgroundSettled();
    assert.match(sent[0].body.text, /◦ 3ta avto 03\.11 — 50 000/);
    assert.doesNotMatch(sent[0].body.text, /Video registrator/);
    assert.match(sent[0].body.text, /yakuni/);
    assert.match(sent[0].body.text, /Umumiy tushum: <b>/);
    assert.match(sent[0].body.text, /Jami rasxod/);
    assert.match(sent[0].body.text, /Kassada qoldi/);
    // Switched off: "Hozir yuborish" says so, and nothing goes out.
    await owner.call('PUT', '/telegram/templates', { key: 'monthlyReport', on: false });
    sent.length = 0;
    assert.equal((await owner.call('POST', '/telegram/send-monthly', { month })).status, 400);
    assert.equal(sent.length, 0);
    await owner.call('PUT', '/telegram/templates', { key: 'monthlyReport', on: true });
    // Like the other messages, it can also go to the group; with nobody picked, "Hozir yuborish" says so.
    assert.equal((await owner.call('PUT', '/telegram/templates', { key: 'monthlyReport', chats: { personal: false, group: false } })).status, 200);
    assert.equal((await owner.call('POST', '/telegram/send-monthly', { month })).status, 400);
    assert.equal((await owner.call('PUT', '/telegram/templates', { key: 'monthlyReport', chats: { personal: true, group: true } })).status, 200);
    sent.length = 0;
    assert.equal((await owner.call('POST', '/telegram/send-monthly', { month })).status, 200);
    assert.equal(new Set(sent.filter((x) => x.method === 'sendMessage').map((x) => Number(x.body.chat_id))).size, 2, 'owner and group');
    // By itself: nothing before the last day or before 18:00 on it, then once that month.
    Date.now = () => Date.parse('2026-12-30T14:00:00Z');
    assert.equal((await cron('Bearer cron-test')).body.monthly.reason, 'not-due');
    Date.now = () => Date.parse('2026-12-31T12:30:00Z'); // 17:30 in Tashkent
    assert.equal((await cron('Bearer cron-test')).body.monthly.reason, 'early');
    Date.now = () => Date.parse('2026-12-31T13:10:00Z'); // 18:10 in Tashkent
    sent.length = 0;
    const endOfMonth = await cron('Bearer cron-test');
    assert.equal(endOfMonth.body.monthly.sent, true, JSON.stringify(endOfMonth.body));
    assert.ok(sent.some((x) => x.method === 'sendMessage' && /Dekabr 2026 yakuni/.test(x.body.text)));
    assert.equal((await cron('Bearer cron-test')).body.monthly.reason, 'already-sent');
    // The owner closes December on 2 January: the report waits for that day and comes again, for the whole month.
    assert.equal((await w.call('PUT', '/telegram/monthly-date', { month: '2026-12', at: '2027-01-02T10:00' })).status, 403);
    assert.equal((await owner.call('PUT', '/telegram/monthly-date', { month: '2026-12', at: '2027-01-20T10:00' })).status, 400, 'at most 15 days after the month');
    assert.equal((await owner.call('PUT', '/telegram/monthly-date', { month: '2026-12', at: '2026-11-30T10:00' })).status, 400, 'not before the month');
    assert.equal((await owner.call('PUT', '/telegram/monthly-date', { month: '2026-10', at: '2026-10-30T10:00' })).status, 400, 'only this or last month');
    const movedDate = await owner.call('PUT', '/telegram/monthly-date', { month: '2026-12', at: '2027-01-02T10:00' });
    assert.equal(movedDate.status, 200, JSON.stringify(movedDate.body));
    assert.deepEqual([movedDate.body.at, movedDate.body.custom], ['2027-01-02T10:00', true]);
    assert.equal((await owner.call('GET', '/telegram/monthly-date', undefined, { month: '2026-12' })).body.at, '2027-01-02T10:00');
    assert.equal((await cron('Bearer cron-test')).body.monthly.reason, 'not-due');
    Date.now = () => Date.parse('2027-01-02T04:30:00Z'); // 09:30 in Tashkent
    assert.equal((await cron('Bearer cron-test')).body.monthly.reason, 'early');
    Date.now = () => Date.parse('2027-01-02T05:05:00Z'); // 10:05 in Tashkent
    sent.length = 0;
    const closed = await cron('Bearer cron-test');
    assert.deepEqual([closed.body.monthly.sent, closed.body.monthly.month], [true, '2026-12'], JSON.stringify(closed.body));
    assert.ok(sent.some((x) => x.method === 'sendMessage' && /Dekabr 2026 yakuni[\s\S]*1–31 dekabr/.test(x.body.text)), JSON.stringify(sent.map((x) => x.body.text)));
    assert.equal((await cron('Bearer cron-test')).body.monthly.reason, 'already-sent');
    // Other days than the whole month: 2-dekabr – 2-yanvar, sent that day at 12:00.
    assert.equal((await owner.call('PUT', '/telegram/monthly-date', { month: '2026-12', at: '2027-01-02T12:00', from: '2027-01-03', to: '2027-01-02' })).status, 400, 'from after to');
    assert.equal((await owner.call('PUT', '/telegram/monthly-date', { month: '2026-12', at: '2027-01-01T12:00', from: '2026-12-02', to: '2027-01-02' })).status, 400, 'sent before the days end');
    assert.equal((await owner.call('PUT', '/telegram/monthly-date', { month: '2026-12', at: '2027-01-02T12:00', from: '2026-10-02', to: '2027-01-02' })).status, 400, 'too far back');
    const ranged = await owner.call('PUT', '/telegram/monthly-date', { month: '2026-12', at: '2027-01-02T12:00', from: '2026-12-02', to: '2027-01-02' });
    assert.equal(ranged.status, 200, JSON.stringify(ranged.body));
    assert.deepEqual([ranged.body.from, ranged.body.to, ranged.body.custom], ['2026-12-02', '2027-01-02', true]);
    Date.now = () => Date.parse('2027-01-02T07:05:00Z'); // 12:05 in Tashkent
    sent.length = 0;
    const rangedSent = await cron('Bearer cron-test');
    assert.equal(rangedSent.body.monthly.sent, true, JSON.stringify(rangedSent.body));
    assert.ok(sent.some((x) => x.method === 'sendMessage' && /Dekabr 2026 yakuni[\s\S]*2-dekabr – 2-yanvar 2027/.test(x.body.text)), JSON.stringify(sent.map((x) => x.body.text)));
    // "Hozir yuborish" for any days too.
    sent.length = 0;
    assert.equal((await owner.call('POST', '/telegram/send-monthly', { month: '2026-12', from: '2026-12-05', to: '2026-12-20' })).status, 200);
    await backgroundSettled();
    assert.ok(sent.some((x) => x.method === 'sendMessage' && /5–20 dekabr/.test(x.body.text)));
    assert.equal((await owner.call('POST', '/telegram/send-monthly', { month: '2026-12', from: '2026-12-20', to: '2026-12-05' })).status, 400);
    // Back to the month's end: nothing more for December.
    const reset = await owner.call('PUT', '/telegram/monthly-date', { month: '2026-12', at: null });
    assert.deepEqual([reset.body.custom, reset.body.from, reset.body.to], [false, '2026-12-01', '2026-12-31']);
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
    delete process.env.CRON_SECRET;
  }
});

// What on-device OCR returned for a real Alif receipt and the orders screen (names changed).
const OCR_RECEIPT = `13:22 0 @® пс
< Электронный чек
(A alif
Отп авитель Karimova |.
ю UZCARD**4168
Получатель Ainiwaer A.
у UZCARD**4096
Номер транзакции 477924487
Дата и время 22.10.2026 13:22
Сумма 44 600 сум
Комиссия 200,7 сум
Итого 44 800,7 сум
ЭЛЕКТРОННЫЙ ПЛАТЕЖ
ИСПОЛНЕНО`;
const OCR_ORDERS = [
  `MUOZ KOD BUYURTMA N= USUL POS VAZN SUMMA KUTISH AMAL
Karimova lroda TTT-182315 Buyurtma Ne 369383 A Avia 1 8.1 kg 11 868 so’‘m © soxun
Karimova Iroda $SS-102315 Buyurtma N2 873487 Avto 1 0.4 kg 32 808 so'm © s9xun [© Noga |
2 tabuyurtma Kutilayotgan 44 600 so’‘m`,
  `Karimova lroda TTT-182315 Buyurtma № 369383 A Avia 1 0.1 kg 11 860 so'm
Karimova Iroda SSS-1082315 Buyurtma № 873487 Avto 1 0.4 kg 32 800 so'm
2 ta buyurtma Kutilayotgan 44 600 so'm`,
  `Karimova Iroda TTT-102315 Buyurtma № 369383 A Avia 1 0.1 kg 11 868 so'm
Karimova Iroda SSSS-102315 Buyurtma № 873487 Avto 1 0.4 kg 32 808 so'm
Kutilayotgan 44 600 so'm`,
];

test('receipt reading: OCR text becomes fields, misread digits are fixed by the receipt sum', async () => {
  const { parseReceipt, parseOrders, voteOrders, reconcile, codeVariants, clientCodeOf } = await import('../src/lib/receiptParse.js');
  const r = parseReceipt(OCR_RECEIPT);
  assert.deepEqual(
    [r.bank, r.transactionId, r.amount, r.commission, r.total, r.paidAt, r.sender, r.senderCard, r.recipientCard],
    ['Alif', '477924487', 44600, 200.7, 44800.7, '2026-10-22T13:22', 'Karimova I.', 'UZCARD**4168', 'UZCARD**4096'],
  );
  // Other bank layouts: Uzbek labels, one total only.
  const click = parseReceipt(`CLICK\nToʻlov muvaffaqiyatli\nTranzaksiya ID: 9087766501\n05.10.2026 09:41\n120 000 soʻm\nKarta: HUMO *** 1122`);
  assert.deepEqual([click.bank, click.transactionId, click.amount, click.paidAt], ['Click', '9087766501', 120000, '2026-10-05T09:41']);

  const voted = voteOrders(OCR_ORDERS.map(parseOrders));
  assert.equal(voted.orders.length, 2, 'the heading row is not an order');
  assert.equal(voted.total, 44600);
  assert.deepEqual(voted.orders.map((o) => [o.orderNo, o.transport]), [['369383', 'Avia'], ['873487', 'Avto']]);
  assert.deepEqual(reconcile(voted.orders.map((o) => o.amount!), r.amount!), [11800, 32800]);
  assert.equal(reconcile([11800, 32800], 44600)!.join(), '11800,32800', 'correct sums stay as they are');
  assert.equal(clientCodeOf('SSS-102315'), '102315');
  assert.ok(codeVariants('182315').includes('102315'));
  assert.ok(voted.codeReadings[0].map(clientCodeOf).includes('102315'));
});

// OCR output of receipts from different apps (names and sender cards changed).
const BANK_RECEIPTS: Array<[string, string, Partial<Record<'amount' | 'transactionId' | 'paidAt' | 'senderCard' | 'commission', unknown>>]> = [
  ['Click', `17:15 wll = ©\nO'tkazma amalga oshirildi\n21 okt 17:15\nI\n460 200 so'm\nKomissiya: 5 062,20 so'm\nIS AINIWAER A. X.\nOclick 561468****4096`,
    { amount: 460200, commission: 5062.2, paidAt: '2026-10-21T17:15', transactionId: null }],
  ['Uzum', `13:57 Uzum Bank all = [47]\nSana\n21.10.2026 13:57\nYuborilgan\n106 200 so'm\nKomissiya\n955,8 so'm\nPul yechildi\n107 155,8 so'm\nYuboruvchi\nSevara Aliyeva ---- 1111\nQabul giluvehi\nAiniwaer Aierpati Xxx ---- 4096\nE Kvitansiya\nEl Fiskal chek`,
    { amount: 106200, paidAt: '2026-10-21T13:57', senderCard: '**1111' }],
  ['Ipak', `18:19 wl @ 0)\nIpak Yuli Mobile ©)\nSana 20.10.2026\nKartadan VISA **** 2222\nKartaga Ш ****4096\nQabul giluvchi AINIWAER A.X.\nYechiladigan summa 30 225 075\nQabul gilinadigan summa 30 000 UzZs\nKomissiya summasi 225 0275\nJami 30 225 UZS`,
    { amount: 30000, commission: 225, paidAt: '2026-10-20', senderCard: 'VISA**2222' }],
  ['Payme', `19:23 ® и all = ED\nNBU\n385 191 сум\nv/ Оплачено\n18.10.2026 19:23\nКарта получателя: 561468******4096\nПолучатель: Aierpati A. X.\nСтоимость услуги: 4 191.00 сум\nк U **** 3333\nарта: :\nKapital bank`,
    { amount: 381000, commission: 4191, paidAt: '2026-10-18T19:23', senderCard: '**3333' }],
  ['NBU', `KVITANSIYA PP2629256DZF Mm\n2026-1020\n17:07:50\nVALIYEV ANVAR | 4.5. gion ye —\n$ а 561468*+++***12 . 561 468******+*96\nraed 20.10.2026 17:07 MUVAFFAQIYATLITOLANDI : 3 tegobuse 7 НО\nКЕКС 557 600.00 см meas iE`,
    { amount: 557600, transactionId: 'PP2629256DZF', paidAt: '2026-10-20T17:07' }],
  ['Kapital', `14:28 4 all = ©2\n20 октября, 2026\n(s На сумовые карты\n232 200 сум\nПолучатель: AINIWAER А1ЕВРАТ| XXX`, { amount: 232200, paidAt: '2026-10-20' }],
  ['Hamkor', `O'tkazma\nMuvaffagiyatli\nYuboruvchining ismi\nGULNORA S.\nYuboruvchi\n5614 68** **** 4444\nQabul giluvchining ismi\nAINIWAER AIERPATI X.\nQabul giluvchi\n5614 68** **** 4096\nTushum summasi\n280 000 UZS\nKomissiya\n2 800 UZS\nTranzaksiya sanasi\n20.10.2026 11:48\nTranzaksiya ragami О\n1e47a8d5-1400-4b1d-b672-123ce40a7404 Е`,
    { amount: 280000, commission: 2800, paidAt: '2026-10-20T11:48', senderCard: '**4444', transactionId: '1e47a8d5-1400-4b1d-b672-123ce40a7404' }],
  ['Paynet', `294 000 сум\n20 октября 2026 г. 10:58\n@ Операция выполнена\nИмя получателя Ainiwaer Aierpati Xxx\nНомер транзакции 100933041850\nКомиссия О сум\nСумма 294 000 сум\nПолучателю зачислится 294 000 сум`,
    { amount: 294000, paidAt: '2026-10-20T10:58', transactionId: '100933041850' }],
  ['Zoomrad', `Qabul giluvchi AINIWAER A X\nKartaga 5614 68** **** 4096\nKartadan 5614 68** **** 5555\nVaqt 2026-10-19 17:19\nID tranzaksiya 032137420854\nMerchant 903100000038004\nTerminal 97015508\nKomissiya 2500\nSumma 500 000 so'm`,
    { amount: 500000, commission: 2500, paidAt: '2026-10-19T17:19', senderCard: '**5555', transactionId: '032137420854' }],
  ['Anor', `Muvaffaqiyatli to'lov\nServis\nUzcard kartalari o‘rtasida o‘tkazma\nQabul giluvchi F.I.SH\nAIERPATI A.\nQabul giluvchi\n56146819****4096\nSumma\n49 200,00 UZS`, { amount: 49200, paidAt: null }],
  ['Uzum short', `15:21 # Uzum Bank Wo! LTE (97 |\nTayyor\nO'tkazildi\n94 400 so'm\nAiniwaer Aierpati Xxx\nо 4096\nxaridlarga 7% kesh че ’ 30k`, { amount: 94400, paidAt: null }],
  ['Photo', `| 201020261213 ;\n3 Имя получателя :\nAINIWAER АТЕВРАТТ XXX а\n- Ч Имя отправителя |\n- 1 Отправитель :\n491699"*****6666`, { paidAt: '2026-10-20T12:13', senderCard: '**6666' }],
];

test('receipt reading: every bank app layout gives the sum, number, date and card', async () => {
  const { parseReceipt } = await import('../src/lib/receiptParse.js');
  for (const [bank, text, want] of BANK_RECEIPTS) {
    const r = parseReceipt(text) as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(want)) assert.deepEqual(r[k], v, `${bank}: ${k}`);
  }
});

test('receipts: checked receipt becomes card payments, once', async () => {
  const receipt = { bank: 'Alif', transactionId: '477924487', amount: 44600, paidAt: '2026-10-22T13:22', sender: 'Karimova I.', senderCard: 'UZCARD**4168' };
  const orders = [
    { clientCode: '102315', clientName: 'Karimova Iroda', code: 'TTT-102315', orderNo: '369383', transport: 'Avia', amount: 11800 },
    { clientCode: '102315', clientName: 'Karimova Iroda', code: 'SSS-102315', orderNo: '873407', transport: 'Avto', amount: 32800 },
  ];
  const w = new Client();
  assert.equal((await w.call('POST', '/auth/login', { username: 'sardor', password: 'worker123' })).status, 200);

  const before = await w.call('POST', '/receipts/check', { receipt, codes: ['102315', '182315'] });
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.deepEqual([before.body.duplicate, before.body.clients], [null, {}]);

  const short = await w.call('POST', '/receipts/confirm', { receipt, method: 'card', orders: orders.slice(0, 1) });
  assert.equal(short.status, 400);
  assert.match(short.body.error, /teng emas/);

  const ok = await w.call('POST', '/receipts/confirm', { receipt, method: 'card', orders, photos: [...PHOTOS, ...PHOTOS] });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.payments.length, 1, 'one payment per client');
  const p = ok.body.payments[0];
  assert.deepEqual([p.client_code, Number(p.amount), p.method, p.client_name], ['102315', 44600, 'card', 'Karimova Iroda']);
  assert.match(p.note, /Alif №477924487.*№369383 Avia TTT-102315, №873407 Avto SSS-102315/);

  // Now the client is known, and the same receipt is refused.
  const after = await w.call('POST', '/receipts/check', { receipt, codes: ['102315', '182315'] });
  assert.ok(after.body.duplicate);
  assert.deepEqual(Object.keys(after.body.clients), ['102315']);
  assert.equal(after.body.clients['102315'].count, 1);
  assert.equal((await w.call('POST', '/receipts/confirm', { receipt, method: 'card', orders })).status, 409);

  // After the payment is cancelled the receipt can be entered again.
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  assert.equal((await owner.call('POST', `/payments/${p.id}/void`, { reason: 'qayta kiritiladi' })).status, 200);
  assert.equal((await owner.call('POST', '/receipts/confirm', { receipt, method: 'card', orders })).status, 201);
  assert.equal((await owner.call('POST', '/receipts/confirm', { receipt, method: 'card', orders })).status, 409);
});

test('order stickers: scanning the code shows what is owed and takes the payment once', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const bad = await owner.call('POST', '/orders', { clientCode: 'TTT-102365', amount: 0 });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.fields.amount);

  const made = await owner.call('POST', '/orders', {
    clientCode: 'ttt-102365', clientName: 'Nigora Begimkulova', phone: '+998880104111',
    orderNo: '691532', transport: 'Avia', places: 1, weight: '1,3', amount: 85000, receivedAt: '2026-10-27',
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const o = made.body.order;
  assert.match(o.scan_code, /^77\d{8}$/);
  assert.deepEqual([o.client_code, o.client_name, o.phone, o.weight, o.amount, o.received_at, o.payment_id],
    ['TTT-102365', 'Nigora Begimkulova', '+998880104111', 1.3, 85000, '2026-10-27', null]);
  const second = await owner.call('POST', '/orders', { clientCode: 'TTT-102365', amount: 40000 });
  assert.equal(second.status, 201);
  assert.notEqual(second.body.order.scan_code, o.scan_code);

  assert.equal((await owner.call('GET', '/orders/scan/123')).status, 404);
  assert.equal((await owner.call('GET', '/orders/scan/7799999999')).status, 404);
  const scan = await owner.call('GET', `/orders/scan/${o.scan_code}`);
  assert.equal(scan.status, 200);
  assert.equal(scan.body.order.id, o.id);
  assert.deepEqual(scan.body.unpaid.map((u: any) => u.amount), [40000]);

  assert.equal((await owner.call('POST', `/orders/${o.id}/pay`, { method: 'bitcoin' })).status, 400);
  const paid = await owner.call('POST', `/orders/${o.id}/pay`, { method: 'yandex' });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.deepEqual([paid.body.payment.client_code, paid.body.payment.amount, paid.body.payment.method], ['TTT-102365', 85000, 'yandex']);
  assert.match(paid.body.payment.note, /№691532/);
  assert.equal(paid.body.order.paid_method, 'yandex');
  const again = await owner.call('POST', `/orders/${o.id}/pay`, { method: 'cash' });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /allaqachon/);
  assert.equal((await owner.call('DELETE', `/orders/${o.id}`)).status, 409);

  // Cancelling the payment makes the sticker payable again.
  // The client's page from the sticker QR: only with the order's secret, without the phone number.
  assert.match(o.public_token, /^[0-9a-f]{20}$/);
  const visitor = new Client();
  assert.equal((await visitor.call('GET', `/public/orders/${o.scan_code}`)).status, 404);
  assert.equal((await visitor.call('GET', `/public/orders/${o.scan_code}.${'0'.repeat(20)}`)).status, 404);
  assert.equal((await visitor.call('GET', `/public/orders/${second.body.order.scan_code}.${o.public_token}`)).status, 404);
  const page = await visitor.call('GET', `/public/orders/${o.scan_code}.${o.public_token}`);
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.deepEqual([page.body.status, page.body.client_name, page.body.order_no, page.body.amount], ['collected', 'Nigora B.', '691532', 85000]);
  assert.ok(page.body.paid_at);
  assert.ok(!JSON.stringify(page.body).includes('998880104111'));
  assert.ok(!('public_token' in page.body) && !('id' in page.body));

  assert.equal((await owner.call('POST', `/payments/${paid.body.payment.id}/void`, { reason: 'xato tur' })).status, 200);
  assert.equal((await visitor.call('GET', `/public/orders/${o.scan_code}.${o.public_token}`)).body.status, 'waiting');
  // Paid outside the kassa but not handed over yet: the client sees "paid", not "collected".
  const pre = (await owner.call('POST', '/orders', { clientCode: '691599', orderNo: '691599', amount: 1000 })).body.order;
  await owner.call('POST', `/orders/${pre.id}/prepaid`, { prepaid: true });
  const prePage = (await visitor.call('GET', `/public/orders/${pre.scan_code}.${pre.public_token}`)).body;
  assert.equal(prePage.status, 'paid', JSON.stringify(prePage));
  assert.ok(prePage.paid_at);
  await owner.call('POST', `/orders/${pre.id}/issue`, { issued: true });
  assert.equal((await visitor.call('GET', `/public/orders/${pre.scan_code}.${pre.public_token}`)).body.status, 'collected');
  await owner.call('DELETE', `/orders/${pre.id}`);
  const both = (await owner.call('GET', '/orders', undefined, { place: 'stock', pay: 'unpaid', q: o.client_code })).body.items;
  assert.ok(both.every((x: any) => !x.issued_at && !x.payment_id && !x.prepaid_at));
  assert.equal((await owner.call('GET', `/orders/scan/${o.scan_code}`)).body.order.payment_id, null);
  assert.equal((await owner.call('POST', `/orders/${o.id}/pay`, { method: 'cash' })).status, 200);

  const unpaid = await owner.call('GET', '/orders', undefined, { status: 'unpaid', q: 'nigora' });
  assert.deepEqual(unpaid.body.items.map((i: any) => i.id), [second.body.order.id]);

  // Paying by the sticker hands the parcel over; one paid elsewhere is marked by hand, and can be put back.
  const stock = async () => (await owner.call('GET', '/orders', undefined, { status: 'stock', q: 'nigora' })).body;
  assert.deepEqual((await stock()).items.map((i: any) => i.id), [second.body.order.id]);
  assert.equal((await stock()).total, 1);
  const handed = await owner.call('POST', `/orders/${second.body.order.id}/issue`, { issued: true });
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  assert.ok(handed.body.order.issued_at);
  assert.equal(handed.body.order.payment_id, null, 'handing over takes no payment');
  assert.equal((await stock()).total, 0);
  assert.equal((await owner.call('GET', '/orders', undefined, { status: 'issued', q: 'nigora' })).body.total, 2);
  assert.equal((await owner.call('POST', `/orders/${second.body.order.id}/issue`, { issued: false })).body.order.issued_at, null);
  assert.equal((await stock()).total, 1);
  // The dashboard's orders card: counts only.
  const stats = await owner.call('GET', '/orders/stats');
  assert.equal(stats.status, 200, JSON.stringify(stats.body));
  assert.deepEqual([stats.body.stock, stats.body.unpaid, stats.body.unpaidAmount], [1, 1, 40000]);
  assert.ok(stats.body.today >= 1);
  assert.equal((await visitor.call('GET', '/orders/stats')).status, 401);
  assert.equal((await owner.call('DELETE', `/orders/${second.body.order.id}`)).status, 200);
  assert.equal((await owner.call('GET', `/orders/scan/${second.body.order.scan_code}`)).status, 404);
});

test('order import: a list from the admin panel becomes stickers, once', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const rows = [
    { clientCode: 'TTT-103280', clientName: 'Abdumalikova Muslima', orderNo: '134667', transport: 'Avia', places: 6, weight: 2.1, amount: 247800 },
    { clientCode: 'TTT-103750', clientName: 'Orifjonov Yahyo', orderNo: '145393', transport: 'Avia', places: 1, weight: 0.85, amount: 106200 },
    { clientCode: 'TTT-103750', clientName: 'Orifjonov Yahyo', orderNo: '145393', transport: 'Avia', places: 1, weight: 0.85, amount: 106200 },
    { clientCode: 'BAD CODE!', orderNo: '1', amount: 1000 },
  ];
  const dry = await owner.call('POST', '/orders/import', { rows, receivedAt: '2026-10-26', dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.deepEqual([dry.body.adding, dry.body.total, dry.body.skipped, dry.body.invalid.length], [2, 354000, 1, 1]);
  assert.equal((await owner.call('GET', '/orders', undefined, { q: '134667' })).body.items.length, 0, 'dry run saves nothing');

  const real = await owner.call('POST', '/orders/import', { rows, receivedAt: '2026-10-26' });
  assert.equal(real.status, 200, JSON.stringify(real.body));
  assert.equal(real.body.orders.length, 2);
  assert.ok(real.body.orders.every((o: any) => /^77\d{8}$/.test(o.scan_code) && o.received_at === '2026-10-26'));
  assert.deepEqual(real.body.orders.map((o: any) => [o.client_code, o.places, o.weight, o.amount]),
    [['103280', 6, 2.1, 247800], ['103750', 1, 0.85, 106200]], 'sticker numbers follow the list; the kassa keeps the ID without letters');
  const again = await owner.call('POST', '/orders/import', { rows, dryRun: true });
  assert.deepEqual([again.body.adding, again.body.skipped], [0, 3]);
  const scan = await owner.call('GET', `/orders/scan/${real.body.orders[0].scan_code}`);
  assert.equal(scan.body.order.client_name, 'Abdumalikova Muslima');
});

test('order import: orders paid in the admin panel come in paid, with no money in the kassa', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const before = (await owner.call('GET', '/orders/stats')).body;
  const rows = [
    { clientCode: 'TTT-301771', orderNo: '360990', transport: 'Avia', amount: 59000, paid: true },
    { clientCode: 'SSS-301480', orderNo: '937212', transport: 'Avto', amount: 770000 },
  ];
  const dry = await owner.call('POST', '/orders/import', { rows, receivedAt: '2026-10-29', dryRun: true });
  assert.deepEqual([dry.body.adding, dry.body.prepaid, dry.body.marking], [2, 1, 0]);
  const real = await owner.call('POST', '/orders/import', { rows, receivedAt: '2026-10-29' });
  assert.equal(real.status, 200, JSON.stringify(real.body));
  const [paid, owed] = real.body.orders;
  assert.ok(paid.prepaid_at && !paid.payment_id, 'paid in the panel: marked, no payment');
  assert.equal(owed.prepaid_at, null);
  const after = (await owner.call('GET', '/orders/stats')).body;
  assert.equal(after.unpaid - before.unpaid, 1, 'only the unpaid one is owed');
  assert.equal(after.unpaidAmount - before.unpaidAmount, 770000);
  assert.equal((await owner.call('POST', `/orders/${paid.id}/pay`, { method: 'cash' })).status, 409, 'cannot be paid twice');

  // Loaded again with the second ticked as paid: the order already in the kassa is marked, nothing new is added.
  const again = await owner.call('POST', '/orders/import', { rows: rows.map((r) => ({ ...r, paid: true })), dryRun: true });
  assert.deepEqual([again.body.adding, again.body.marking], [0, 1]);
  await owner.call('POST', '/orders/import', { rows: rows.map((r) => ({ ...r, paid: true })) });
  assert.equal((await owner.call('GET', '/orders/stats')).body.unpaid, before.unpaid);

  // One by one, and undone.
  const undo = await owner.call('POST', `/orders/${owed.id}/prepaid`, { prepaid: false });
  assert.equal(undo.body.order.prepaid_at, null);
  const mark = await owner.call('POST', `/orders/${owed.id}/prepaid`, { prepaid: true });
  assert.ok(mark.body.order.prepaid_at);

  // A worker without the right to cancel payments cannot mark orders paid.
  const worker = new Client();
  assert.equal((await owner.call('POST', '/staff', { username: 'omborchi', fullName: 'Omborchi', password: 'worker123', role: 'worker' })).status, 201);
  assert.equal((await worker.call('POST', '/auth/login', { username: 'omborchi', password: 'worker123' })).status, 200);
  assert.equal((await worker.call('POST', '/orders/import', { rows: [{ ...rows[0], orderNo: '1', paid: true }], dryRun: true })).status, 403);
  assert.equal((await worker.call('POST', `/orders/${owed.id}/prepaid`, { prepaid: false })).status, 403);
});

test('orders entered twice: the kassa finds them and does not let them in again', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const order = { clientCode: 'DUP-100200', orderNo: '#555 01', transport: 'Avia', amount: 41000 };
  assert.equal((await owner.call('POST', '/orders', order)).status, 201);
  // The same number written differently is the same order.
  const again = await owner.call('POST', '/orders', { ...order, orderNo: '55501' });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  const dry = await owner.call('POST', '/orders/import', { rows: [{ ...order, orderNo: '№55501' }], dryRun: true });
  assert.equal(dry.body.adding, 0);

  // Copies already in the kassa (from before this check) are listed, oldest first.
  const { rows } = await import('pg').then(async ({ default: pg }) => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      await c.query(`INSERT INTO clients (code) VALUES ('DUP-100300') ON CONFLICT DO NOTHING`);
      return await c.query(`INSERT INTO orders (scan_code, client_code, order_no, amount, received_at, created_by_name)
        VALUES ('7799999901', 'DUP-100200', '555 01', 41000, CURRENT_DATE, 'Admin'), ('7799999902', 'DUP-100300', NULL, 9000, '2026-10-20', 'Admin'),
               ('7799999903', 'DUP-100300', NULL, 9000, '2026-10-20', 'Admin') RETURNING id`);
    } finally {
      await c.end();
    }
  });
  const dups = await owner.call('GET', '/orders/duplicates');
  const mine = dups.body.groups.filter((g: any[]) => g[0].client_code.startsWith('DUP-'));
  assert.deepEqual(mine.map((g: any[]) => g.length).sort(), [2, 2]);
  assert.equal(mine.find((g: any[]) => g[0].client_code === 'DUP-100200')[1].id, rows[0].id, 'the later copy comes second');
  assert.equal((await owner.call('DELETE', `/orders/${rows[0].id}`)).status, 200);
  assert.equal((await owner.call('DELETE', `/orders/${rows[2].id}`)).status, 200);
  const left = (await owner.call('GET', '/orders/duplicates')).body.groups.filter((g: any[]) => g[0].client_code.startsWith('DUP-'));
  assert.equal(left.length, 0);
});

test('orders ticked in the list are handed over together', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const rows = [1, 2, 3].map((i) => ({ clientCode: 'GIV-10000' + i, orderNo: `9900${i}`, transport: 'Avto', amount: 1000 * i }));
  const ids = (await owner.call('POST', '/orders/import', { rows })).body.orders.map((o: any) => o.id);
  const res = await owner.call('POST', '/orders/issue', { ids: ids.slice(0, 2) });
  assert.equal(res.body.issued, 2, JSON.stringify(res.body));
  // The kassa keeps the client as "100001", without the letters.
  const left = (await owner.call('GET', '/orders', undefined, { q: '9900', status: 'stock' })).body.items;
  assert.deepEqual(left.filter((o: any) => ids.includes(o.id)).map((o: any) => o.id), [ids[2]]);
  assert.equal((await owner.call('POST', '/orders/issue', { ids: ids.slice(0, 2) })).body.issued, 0, 'already handed over');
  assert.equal((await owner.call('POST', '/orders/issue', { ids: [] })).status, 400);
});

test('ticked orders are taken off the list together, paid ones stay', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const rows = [1, 2, 3].map((i) => ({ clientCode: 'DEL-10000' + i, orderNo: `8800${i}`, transport: 'Avto', amount: 1000 * i }));
  const orders = (await owner.call('POST', '/orders/import', { rows })).body.orders;
  assert.equal((await owner.call('POST', `/orders/${orders[2].id}/pay`, { method: 'cash' })).status, 200);
  const res = await owner.call('POST', '/orders/delete', { ids: orders.map((o: any) => o.id) });
  assert.deepEqual([res.body.deleted, res.body.kept], [2, 1], JSON.stringify(res.body));
  const left = (await owner.call('GET', '/orders', undefined, { q: '8800', status: 'paid' })).body.items;
  assert.deepEqual(left.map((o: any) => o.id), [orders[2].id]);
});

test('"Kassani 0 qilish": both kassas go to 0 without deleting anything, and the books start that day', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const counts = (await owner.call('GET', '/system')).body.counts;
  const balance = async () => Object.fromEntries((await owner.call('GET', '/balance', undefined, { date: today })).body.sources.map((s: any) => [s.source, Number(s.current)]));
  const before = await balance();
  assert.ok(before.cash !== 0 || before.card !== 0, 'some money to zero');
  const worker = new Client();
  const staff = (await owner.call('GET', '/staff')).body.items.find((s: any) => s.role !== 'owner' && s.is_active);
  if (staff) {
    await worker.call('POST', '/auth/login', { username: staff.username, password: 'password123' });
    if (worker.cookie) assert.equal((await worker.call('POST', '/kassa/zero', { confirm: true })).status, 403, 'owner only');
  }
  assert.equal((await owner.call('POST', '/kassa/zero', {})).status, 400, 'needs confirming');

  const res = await owner.call('POST', '/kassa/zero', { confirm: true, mode: 'now' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await balance(), { cash: 0, card: 0 });
  const after = (await owner.call('GET', '/system')).body.counts;
  assert.equal(after.payments, counts.payments, 'no payment deleted');
  assert.equal(after.expenses, counts.expenses, 'no expense deleted');
  assert.equal((await owner.call('GET', '/kassa/start')).body.start.date, today);
  assert.equal((await owner.call('GET', '/excel-month')).body.month, today.slice(0, 7));
  // Pressed again: nothing left to zero, no new correction.
  assert.equal((await owner.call('POST', '/kassa/zero', { confirm: true })).body.zeroed.length, 0);
  // Start of a day: the balance before that day is 0, the day's own money stays.
  const day = await owner.call('POST', '/kassa/zero', { confirm: true, mode: 'day', date: today });
  assert.equal(day.status, 200, JSON.stringify(day.body));
  assert.equal((await owner.call('POST', '/kassa/zero', { confirm: true, mode: 'day', date: '2999-01-01' })).status, 400);
  const month = (await owner.call('GET', '/balance/month', undefined, { from: today, to: today })).body;
  assert.deepEqual(month.opening, { cash: 0, card: 0 });
  // The monthly report of this month starts on that day too.
  const plan = (await owner.call('GET', '/telegram/monthly-date', undefined, { month: today.slice(0, 7) })).body;
  assert.equal(plan.from, today.slice(8) === '01' ? `${today.slice(0, 7)}-01` : today);
});

test('owner wipes the data and starts afresh: staff and settings stay', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const before = (await owner.call('GET', '/system')).body.counts;
  assert.ok(before.payments > 0 && before.clients > 0);
  const worker = new Client();
  const staff = (await owner.call('GET', '/staff')).body.items.find((s: any) => s.role === 'worker' && s.is_active);
  if (staff) await worker.call('POST', '/auth/login', { username: staff.username, password: 'password123' });

  assert.equal((await owner.call('POST', '/system/reset', { confirm: 'ha' })).status, 400, 'needs the typed word');
  if (worker.cookie) assert.equal((await worker.call('POST', '/system/reset', { confirm: 'TOZALASH' })).status, 403, 'owner only');

  const res = await owner.call('POST', '/system/reset', { confirm: 'TOZALASH' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.counts.payments > 0);
  const after = (await owner.call('GET', '/system')).body.counts;
  assert.deepEqual([after.payments, after.legacy_records, after.users], [0, 0, before.users]);
  assert.equal(after.clients, before.clients, 'clients stay unless asked');
  assert.equal((await owner.call('GET', '/orders')).body.items.length, 0);
  const audit = (await owner.call('GET', '/audit')).body.items;
  assert.deepEqual(audit.map((a: any) => a.action), ['data_reset']);

  // The kassa keeps working: a new payment goes in, and the client list can go too when asked.
  assert.equal((await owner.call('POST', '/system/reset', { confirm: 'TOZALASH', clients: true })).status, 200);
  assert.equal((await owner.call('GET', '/system')).body.counts.clients, 0);
  assert.equal((await owner.call('GET', '/auth/me')).status, 200, 'still signed in');
  const summary = await owner.call('GET', '/summary', undefined, { from: today, to: today });
  assert.deepEqual([summary.status, summary.body.totals.total], [200, 0]);
});

test('two kassas: each person sees only the kassa the owner opened, and the books come out like the hand-kept files', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const make = async (username: string, permissions: string[]) => {
    assert.equal((await owner.call('POST', '/staff', { username, fullName: username, password: 'worker123', role: 'worker', permissions })).status, 201);
    const c = new Client();
    await c.call('POST', '/auth/login', { username, password: 'worker123' });
    return c;
  };
  const KASSA_WORK = ['expenses.create', 'expenses.void', 'kassa.adjust', 'kassa.import'];
  const one = await make('kassa1', ['kassa.cash', ...KASSA_WORK]);
  const two = await make('kassa2', ['kassa.card', ...KASSA_WORK]);
  const none = await make('kassa0', ['reports.view']);

  // The daily report book: the date only on the day's first row, a client paying cash and card on one line.
  const { parseOtchyot, parseKassaBook } = await import('../src/lib/bookImport.js');
  const d1 = new Date(Date.UTC(2026, 9, 20)), d2 = new Date(Date.UTC(2026, 9, 21));
  const report = parseOtchyot([
    ['sana', 'id', 'reyslar soni', 'naxt', 'karta', 'opshiy kassa'],
    [d1, 106421, 2, 650000, 960000, null],
    [null, 106323, 3, null, 155800, null],
    [null, null, null, 650000, 1115800, 1765800],
    [d2, 104298, 1, 164000, null, null],
  ]);
  assert.deepEqual(report.map((r) => [r.date, r.code, r.method, r.amount, r.trips]), [
    ['2026-10-20', '106421', 'cash', 650000, 2], ['2026-10-20', '106421', 'card', 960000, 0],
    ['2026-10-20', '106323', 'card', 155800, 3], ['2026-10-21', '104298', 'cash', 164000, 1],
  ]);
  const imported = await owner.call('POST', '/payments/import', { rows: report });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  assert.equal(imported.body.adding.count, 4);

  // The cash book, written with last month's dates: moved to the right month, a two-line note split in two.
  const book = parseKassaBook([
    ['sana', "bor bo'lgan summa", 'tushgan summa', 'ishlatilgan summa', 'qolgan summa'],
    [new Date(Date.UTC(2026, 8, 19)), 0, null, null, 0],
    [new Date(Date.UTC(2026, 8, 20)), 0, 650000, 135000, 515000, '105000 naxt  \n30000 paket'],
    [new Date(Date.UTC(2026, 8, 21)), 515000, 164000, 0, 679000],
  ], 'cash', '2026-10');
  assert.equal(book.fileMonth, '2026-09');
  assert.deepEqual(book.rows.map((r) => [r.date, r.kind, r.category, r.amount, r.note]), [
    ['2026-10-19', 'opening', '', 0, ''], ['2026-10-20', 'expense', 'boshqa', 105000, '105000 naxt'], ['2026-10-20', 'expense', 'paket', 30000, '30000 paket'],
  ]);
  assert.equal((await two.call('POST', '/expenses/import', { rows: book.rows })).status, 400, '2-kassa person cannot load the cash book');
  const loaded = await one.call('POST', '/expenses/import', { rows: book.rows });
  assert.equal(loaded.status, 200, JSON.stringify(loaded.body));

  // Who sees what.
  assert.equal((await none.call('GET', '/balance')).status, 403);
  const b1 = (await one.call('GET', '/balance', undefined, { date: '2026-10-20' })).body;
  assert.deepEqual(b1.sources.map((s: any) => s.source), ['cash']);
  assert.ok(b1.expenses.every((e: any) => e.source === 'cash'));
  const b2 = (await two.call('GET', '/balance', undefined, { date: '2026-10-20' })).body;
  assert.deepEqual(b2.sources.map((s: any) => s.source), ['card']);
  assert.equal(b2.expenses.length, 0);
  assert.equal((await two.call('POST', '/expenses', { amount: 1000, source: 'cash', category: 'paket' })).status, 400);
  assert.equal((await two.call('POST', '/adjustments', { amount: 1000, source: 'cash', note: 'sanoq' })).status, 400);
  const cashExpense = b1.expenses[0].id;
  assert.equal((await two.call('POST', `/expenses/${cashExpense}/void`, { reason: 'xato yozilgan' })).status, 404);
  const m2 = (await two.call('GET', '/balance/month', undefined, { from: '2026-10-19', to: '2026-10-21' })).body;
  assert.deepEqual([m2.sources, Object.keys(m2.opening), m2.expenses.length], [['card'], ['card'], 0]);
  assert.ok(m2.days.every((d: any) => d.source === 'card'));

  // The books, read back cell by cell.
  const { kassaXlsx, otchyotXlsx } = await import('../src/lib/kassaBooks.js');
  const { default: readXlsx, readSheetNames } = await import('read-excel-file/node');
  const month = (await owner.call('GET', '/balance/month', undefined, { from: '2026-10-19', to: '2026-10-21' })).body;
  const cash = Buffer.from(kassaXlsx(month, 'cash', (c: string) => c, '2026-11-09'));
  assert.deepEqual(await readSheetNames(cash), ['kassa naxt', 'tushum umumiy']);
  const sheet = await readXlsx(cash, { sheet: 'kassa naxt' });
  assert.deepEqual(sheet[0].slice(0, 5), ['sana', "bor bo'lgan summa", 'tushgan summa', 'ishlatilgan summa', 'qolgan summa']);
  assert.deepEqual(sheet.slice(1).map((r) => r.slice(1, 6)), [
    [0, null, null, 0, null],
    [0, 650000, 135000, 515000, '105000 naxt\n30000 paket'],
    [515000, 164000, 0, 679000, null],
  ]);
  const income = await readXlsx(cash, { sheet: 'tushum umumiy' });
  assert.deepEqual(income[1].slice(1), [814000, 1115800, 1929800]);
  const cardOnly = Buffer.from(kassaXlsx(m2, 'card', (c: string) => c, '2026-11-09'));
  assert.deepEqual(await readSheetNames(cardOnly), ['kassa karta'], 'no cash takings for a 2-kassa person');

  const pays = (await owner.call('GET', '/payments', undefined, { from: '2026-10-20', to: '2026-10-21', limit: '50' })).body.items;
  const ot = await readXlsx(Buffer.from(otchyotXlsx(pays)), { sheet: 'Лист1' });
  assert.deepEqual(ot.slice(1).map((r) => r.slice(1, 6)), [
    [106421, 2, 650000, 960000, null],
    [106323, 3, null, 155800, null],
    [null, null, 650000, 1115800, 1765800],
    [104298, 1, 164000, null, null],
    [null, null, 164000, 0, 164000],
  ]);
});

test('rights for orders and the kassa, older rights carried over, and page settings', async () => {
  const owner = new Client();
  assert.equal((await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  const make = async (username: string, permissions: string[]) => {
    const r = await owner.call('POST', '/staff', { username, fullName: username, password: 'worker123', role: 'worker', permissions });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const c = new Client();
    await c.call('POST', '/auth/login', { username, password: 'worker123' });
    return { c, id: r.body.staff.id as string };
  };

  // Seeing a kassa no longer means writing in it: each action has its own right.
  const viewer = (await make('kassa_view', ['kassa.cash'])).c;
  assert.equal((await viewer.call('GET', '/balance')).status, 200);
  assert.equal((await viewer.call('POST', '/expenses', { amount: 1000, source: 'cash', category: 'paket' })).status, 403);
  assert.equal((await viewer.call('POST', '/adjustments', { amount: 1000, source: 'cash', note: 'sinov' })).status, 403);
  assert.equal((await viewer.call('POST', '/expenses/import', { rows: [{}] })).status, 403);
  const spender = (await make('kassa_spend', ['kassa.cash', 'expenses.create'])).c;
  const spent = await spender.call('POST', '/expenses', { amount: 1000, source: 'cash', category: 'paket' });
  assert.equal(spent.status, 201);
  assert.equal((await spender.call('POST', `/expenses/${spent.body.expense.id}/void`, { reason: 'sinov uchun' })).status, 403);

  // Orders: working with them and deleting them are separate rights.
  const cashier = (await make('buyurtmachi', ['orders.manage'])).c;
  assert.equal((await cashier.call('GET', '/orders')).status, 200);
  assert.equal((await cashier.call('POST', '/orders/delete', { ids: [] })).status, 403);
  assert.equal((await (await make('kassir_eski', ['payments.create'])).c.call('GET', '/orders')).status, 403, 'payment entry alone does not open orders');

  // Lists saved before these rights existed keep what the older right allowed.
  const old = await make('eski', ['payments.create']);
  await getPool().query(`UPDATE app_users SET permissions = ARRAY['payments.create', 'payments.void', 'kassa.card'] WHERE id = $1`, [old.id]);
  await getPool().query(`UPDATE app_meta SET value = '13'::jsonb WHERE key = 'schema_version'`);
  const { ensureSchema } = await import('../server/db.js');
  (globalThis as any).__kassaSchema = undefined;
  await ensureSchema();
  const upgraded = (await getPool().query(`SELECT permissions FROM app_users WHERE id = $1`, [old.id])).rows[0].permissions;
  assert.deepEqual([...upgraded].sort(), ['clients.view', 'expenses.create', 'expenses.void', 'kassa.adjust', 'kassa.card', 'kassa.import', 'orders.delete', 'orders.manage', 'payments.create', 'payments.void'].sort());

  // Pages: everyone reads the settings, only the owner changes them; settings itself can never be paused.
  assert.deepEqual((await cashier.call('GET', '/pages')).body.pages, {}, 'Buyurtmalar is open again (2026-12-09)');
  assert.equal((await cashier.call('PUT', '/pages', { pages: {} })).status, 403);
  const saved = await owner.call('PUT', '/pages', { pages: { orders: {}, clients: { who: 'boss', label: '  Mijozlar   roʻyxati ' }, settings: { paused: true, who: 'owner' }, nimadir: { paused: true }, daily: { paused: true, who: 'all' } } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.pages, { clients: { who: 'boss', label: 'Mijozlar roʻyxati' }, daily: { paused: true } });
  assert.deepEqual((await cashier.call('GET', '/pages')).body.pages, saved.body.pages);
});

test('branches: each keeps its own money and kassa, clients are shared, staff see the branches given', async () => {
  const owner = new Client();
  assert.equal((await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  const one = (await owner.call('GET', '/branches')).body;
  assert.equal(one.items.length, 1);
  assert.deepEqual(one.mine, [1]);
  const day = '2026-11-10';
  const before = (await owner.call('GET', '/summary', undefined, { from: day, to: day })).body.totals;
  // With one branch nothing changes: writes go to it without picking.
  const p1 = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'FIL-1', amount: 70000, method: 'cash', paidAt: `${day}T10:00` });
  assert.equal(p1.status, 201, JSON.stringify(p1.body));

  const made = await owner.call('POST', '/branches', { name: 'Chilonzor' });
  assert.equal(made.status, 201);
  const b2 = made.body.branch.id;
  assert.equal(b2, 2);
  assert.equal((await owner.call('POST', '/branches', { name: 'chilonzor' })).status, 409);
  assert.equal((await owner.call('PATCH', `/branches/${b2}`, { name: 'Chilonzor filiali' })).body.branch.name, 'Chilonzor filiali');

  // Two branches and "all" picked: reading sums both, writing asks to pick one.
  const noPick = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'FIL-1', amount: 5000, method: 'cash' });
  assert.equal(noPick.status, 400);
  assert.match(noPick.body.error, /filialni tanlang/);
  owner.branch = b2;
  const p2 = await owner.call('POST', '/payments', { photos: PHOTOS, clientCode: 'FIL-1', amount: 30000, method: 'card', paidAt: `${day}T11:00` });
  assert.equal(p2.status, 201);
  assert.equal(p2.body.payment.branch_id, b2);
  assert.equal((await owner.call('POST', '/expenses', { amount: 4000, source: 'cash', category: 'paket' })).status, 201);

  const sum = async (c: Client) => Number((await c.call('GET', '/summary', undefined, { from: day, to: day })).body.totals.total);
  assert.equal(await sum(owner), 30000, 'branch 2 sees only its own');
  owner.branch = 1;
  assert.equal(await sum(owner), Number(before.total) + 70000);
  owner.branch = 0;
  assert.equal(await sum(owner), Number(before.total) + 100000, 'all branches together');
  owner.branch = b2;
  const bal = (await owner.call('GET', '/balance')).body.sources;
  assert.equal(bal.find((s: any) => s.source === 'cash').current, -4000, 'branch 2 kassa: only its expense');

  // Clients are shared; their totals follow the branch looked at.
  const client = (await owner.call('GET', '/clients/FIL-1')).body;
  assert.equal(Number(client.stats.total), 30000);
  owner.branch = 0;
  assert.equal(Number((await owner.call('GET', '/clients/FIL-1')).body.stats.total), 100000);

  // A worker limited to branch 2 sees only it, writes there without picking, and cannot touch branch 1.
  const r = await owner.call('POST', '/staff', { username: 'chilonzor', fullName: 'Chilonzor kassir', password: 'worker123', role: 'worker',
    permissions: ['payments.create', 'reports.view', 'payments.void'], branches: [b2] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body.staff.branches, [b2]);
  const w = new Client();
  await w.call('POST', '/auth/login', { username: 'chilonzor', password: 'worker123' });
  assert.deepEqual((await w.call('GET', '/branches')).body.mine, [b2]);
  assert.equal(await sum(w), 30000);
  w.branch = 1;
  assert.equal(await sum(w), 30000, 'picking a branch not given is ignored');
  const wp = await w.call('POST', '/payments', { photos: PHOTOS, clientCode: 'FIL-2', amount: 1000, method: 'cash' });
  assert.equal(wp.status, 201);
  assert.equal(wp.body.payment.branch_id, b2);
  assert.equal((await w.call('POST', `/payments/${p1.body.payment.id}/void`, { reason: 'boshqa filial' })).status, 404, 'cannot cancel in another branch');
  assert.equal((await w.call('POST', '/branches', { name: 'Yunusobod' })).status, 403);

  // Staff: giving every branch stores null; the evening report still counts every branch.
  const id = r.body.staff.id;
  const all = await owner.call('PATCH', `/staff/${id}`, { branches: [1, b2] });
  assert.equal(all.body.staff.branches, null);
  assert.equal((await owner.call('PATCH', `/staff/${id}`, { branches: [b2] })).body.staff.branches.join(), String(b2));
  const listed = (await owner.call('GET', '/staff')).body.items.find((u: any) => u.id === id);
  assert.deepEqual(listed.branches, [b2]);
});

test('owner sets the site name, colour, logo and menu names; everyone (even signed out) reads them', async () => {
  const anon = new Client();
  assert.equal((await anon.call('GET', '/brand')).body.brand.name, 'Laylak Cargo');
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const w = new Client();
  await w.call('POST', '/auth/login', { username: 'chilonzor', password: 'worker123' });
  assert.equal((await w.call('PUT', '/brand', { brand: { name: 'X' } })).status, 403);
  const saved = await owner.call('PUT', '/brand', { brand: {
    name: '  Laylak   Express ', tagline: '', color: '#FF0000', corners: 'round', logo: 'data:image/svg+xml;base64,PHN2Zz4=',
    groups: { Asosiy: 'Bosh', Hisobotlar: 'Hisobotlar', Nimadir: 'x' }, headline: '',
    effect: 'snow', effectAmount: 'high', effectWhere: 'login', effectLayer: 'sideways',
  } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.brand, {
    name: 'Laylak Express', tagline: '', color: '#ff0000', logo: null, headline: 'Kunlik kassa va hisobotlar — barcha xodimlar uchun yagona bazada.',
    corners: 'round', groups: { Asosiy: 'Bosh' },
    effect: 'snow', effectAmount: 'high', effectWhere: 'login', effectLayer: 'front',
  }, 'an SVG logo (could carry script) and unknown sections are dropped');
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal((await owner.call('PUT', '/brand', { brand: { name: 'Laylak Express', logo: png } })).body.brand.logo, png);
  assert.equal((await anon.call('GET', '/brand')).body.brand.name, 'Laylak Express');
  assert.equal((await owner.call('PUT', '/brand', { brand: { effect: 'fireworks<script>' } })).body.brand.effect, 'none', 'an unknown moving background is turned off');
});

test('owner switches Yandex/Pochta off and picks where they show; a switched-off method takes no new payment', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const w = new Client();
  await w.call('POST', '/auth/login', { username: 'chilonzor', password: 'worker123' });
  assert.deepEqual((await w.call('GET', '/methods')).body.methods, { yandex: { active: true, hidden: [] }, pochta: { active: true, hidden: [] } });
  assert.equal((await w.call('PUT', '/methods', { methods: {} })).status, 403);
  const saved = await owner.call('PUT', '/methods', { methods: { pochta: { active: false, hidden: ['dashboard', 'nimadir', 'clients'] } } });
  assert.deepEqual(saved.body.methods, { yandex: { active: true, hidden: [] }, pochta: { active: false, hidden: ['dashboard', 'clients'] } });
  assert.equal((await w.call('GET', '/methods')).body.methods.pochta.active, false);
  const off = await w.call('POST', '/payments', { photos: PHOTOS, clientCode: 'PM1', amount: 5000, method: 'pochta' });
  assert.equal(off.status, 400);
  assert.match(off.body.fields.method, /oʻchirilgan/);
  assert.equal((await w.call('POST', '/payments', { photos: PHOTOS, clientCode: 'PM1', amount: 5000, method: 'yandex' })).status, 201);
  await owner.call('PUT', '/methods', { methods: { pochta: { active: true, hidden: [] } } });
  assert.equal((await w.call('POST', '/payments', { photos: PHOTOS, clientCode: 'PM1', amount: 5000, method: 'pochta' })).status, 201);
});

test('owner makes the orders picture optional; a payment without one is then saved', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const w = new Client();
  await w.call('POST', '/auth/login', { username: 'chilonzor', password: 'worker123' });
  assert.deepEqual((await w.call('GET', '/entry')).body.entry, { photoRequired: true, orderNosRequired: false });
  assert.equal((await w.call('PUT', '/entry', { entry: { photoRequired: false } })).status, 403);
  assert.deepEqual(Object.keys((await w.call('POST', '/payments', { clientCode: 'NP1', amount: 5000, method: 'cash' })).body.fields), ['photos']);
  assert.deepEqual((await owner.call('PUT', '/entry', { entry: { photoRequired: false, orderNosRequired: false, junk: 1 } })).body.entry, { photoRequired: false, orderNosRequired: false });
  assert.equal((await w.call('GET', '/entry')).body.entry.photoRequired, false);
  assert.equal((await w.call('POST', '/payments', { clientCode: 'NP1', amount: 5000, method: 'cash' })).status, 201);
  // A broken picture is still refused, even when pictures are optional.
  assert.equal((await w.call('POST', '/payments', { photos: ['data:text/html;base64,PGI+'], clientCode: 'NP1', amount: 5000, method: 'cash' })).status, 400);
  await owner.call('PUT', '/entry', { entry: { photoRequired: true, orderNosRequired: false } });
  assert.equal((await w.call('POST', '/payments', { clientCode: 'NP1', amount: 5000, method: 'cash' })).status, 400);
});

test('order numbers: one six-digit Buyurtma № per trip when required; the right to switch it is granted by the owner', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const w = new Client();
  await w.call('POST', '/auth/login', { username: 'chilonzor', password: 'worker123' });
  // A worker without the right cannot switch it.
  assert.equal((await w.call('PUT', '/entry', { entry: { photoRequired: true, orderNosRequired: true } })).status, 403);
  assert.equal((await owner.call('PUT', '/entry', { entry: { photoRequired: true, orderNosRequired: true } })).status, 200);

  const pay = (extra: Record<string, unknown>) => w.call('POST', '/payments', { photos: PHOTOS, clientCode: 'ON1', amount: 50000, method: 'cash', ...extra });
  assert.equal((await pay({ trips: 3 })).body.fields.orderNos, '3 ta buyurtma raqamini kiriting (0 tasi yozilgan)');
  assert.equal((await pay({ trips: 3, orderNos: ['108949', '122943'] })).body.fields.orderNos, '3 ta buyurtma raqamini kiriting (2 tasi yozilgan)');
  assert.equal((await pay({ trips: 2, orderNos: ['108949', '12294'] })).body.fields.orderNos, 'Buyurtma raqami 6 ta raqamdan iborat boʻlsin');
  assert.equal((await pay({ trips: 2, orderNos: ['108949', '108949'] })).body.fields.orderNos, 'Bir xil buyurtma raqami ikki marta yozilgan');
  assert.match((await pay({ trips: 1, orderNos: ['108949', '122943'] })).body.fields.orderNos, /Reyslar soni 1 ta/);
  assert.equal((await pay({})).body.fields.orderNos, 'Buyurtma raqamini kiriting');
  const ok = await pay({ trips: 2, orderNos: ['108949', ' 122943 '] });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.payment.order_nos, ['108949', '122943']);
  // Zero trips needs no number. A mixed payment keeps the numbers on its cash part.
  assert.equal((await pay({ trips: 0 })).status, 201);
  const mixed = await w.call('POST', '/payments', { photos: PHOTOS, clientCode: 'ON1', amount: 50000, method: 'card', cashPart: 20000, trips: 1, orderNos: ['248832'] });
  assert.equal(mixed.status, 201);
  assert.deepEqual(mixed.body.payments.map((p: any) => p.order_nos), [['248832'], null]);

  // The owner gives the worker the right: the worker may switch the order-number rule, but not the picture rule.
  const staff = (await owner.call('GET', '/staff')).body;
  const me = (staff.items ?? staff.staff ?? staff).find((u: any) => u.username === 'chilonzor');
  const grant = await owner.call('PATCH', `/staff/${me.id}`, { permissions: [...me.permissions, 'entry.orders'] });
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  await w.call('POST', '/auth/login', { username: 'chilonzor', password: 'worker123' });
  const off = await w.call('PUT', '/entry', { entry: { photoRequired: false, orderNosRequired: false } });
  assert.equal(off.status, 200);
  assert.deepEqual(off.body.entry, { photoRequired: true, orderNosRequired: false });
  assert.equal((await pay({ trips: 3 })).status, 201);
  // Typed numbers are still checked when the rule is off.
  assert.equal((await pay({ trips: 1, orderNos: ['12'] })).status, 400);
  // Taking the right back.
  assert.equal((await owner.call('PATCH', `/staff/${me.id}`, { permissions: me.permissions })).status, 200);
  await w.call('POST', '/auth/login', { username: 'chilonzor', password: 'worker123' });
  assert.equal((await w.call('PUT', '/entry', { entry: { photoRequired: true, orderNosRequired: true } })).status, 403);
});

test('Filtr in Operatsiyalar: a client\'s payments over all time, found by order number or ID', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  // ON1 has payments with orders 108949, 122943 and 248832 (previous test). Another client, another order.
  const w = new Client();
  await w.call('POST', '/auth/login', { username: 'chilonzor', password: 'worker123' });
  assert.equal((await w.call('POST', '/payments', { photos: PHOTOS, clientCode: 'ON2', amount: 7000, method: 'cash', trips: 1, orderNos: ['555111'] })).status, 201);
  const byOrder = await owner.call('GET', '/payments', undefined, { findBy: 'order', find: '№ 122943', from: '2020-01-01', to: '2020-01-02' });
  assert.equal(byOrder.status, 200);
  assert.deepEqual(byOrder.body.found, ['ON1']);
  assert.ok(byOrder.body.items.length >= 3, 'every payment of the client, ignoring the dates');
  assert.ok(byOrder.body.items.every((p: any) => p.client_code === 'ON1'));
  const byId = await owner.call('GET', '/payments', undefined, { findBy: 'client', find: 'on2' });
  assert.deepEqual(byId.body.items.map((p: any) => p.client_code), ['ON2']);
  const none = await owner.call('GET', '/payments', undefined, { findBy: 'order', find: '999999' });
  assert.deepEqual(none.body.found, []);
  assert.equal(none.body.items.length, 0);
});

test('orders from the admin panel bookmark: typing the order number shows what is owed, paying links it', async () => {
  const owner = new Client();
  owner.branch = 1;
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  // As the bookmark reads the panel: a client with no name is shown by their phone.
  const imp = await owner.call('POST', '/orders/import', { rows: [
    { clientCode: 'SSS-706457', clientName: '', phone: '+998935860044', orderNo: '708949', transport: 'Avto', places: 1, weight: 0.7, amount: 57400 },
    { clientCode: 'TTT-705955', clientName: 'Nozigul Berdaliyeva', orderNo: '722943', transport: 'Avia', places: 1, weight: 0.5, amount: 59000 },
  ] });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  // One client per ID in the kassa: the letters are dropped there.
  assert.equal((await owner.call('GET', '/clients/705955')).status, 200);
  assert.equal((await owner.call('GET', '/clients/TTT-705955')).status, 404);

  const w = new Client();
  await w.call('POST', '/auth/login', { username: 'chilonzor', password: 'worker123' });
  const look = await w.call('GET', '/orders/lookup', undefined, { nos: '708949,722943,799999,12' });
  assert.equal(look.status, 200, JSON.stringify(look.body));
  assert.deepEqual(look.body.items.map((i: any) => [i.no, i.status, i.order?.clientCode, i.order?.amount]),
    [['708949', 'unpaid', '706457', 57400], ['722943', 'unpaid', '705955', 59000], ['799999', 'missing', undefined, undefined]]);
  assert.equal(look.body.items[1].order.clientName, 'Nozigul Berdaliyeva');
  assert.equal(look.body.items[1].order.code, '705955');

  // Paid in the kassa under the digits-only ID: the order is linked and now shows as paid.
  const paid = await w.call('POST', '/payments', { photos: PHOTOS, clientCode: '705955', amount: 59000, method: 'cash', trips: 1, orderNos: ['722943'] });
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  const after = (await w.call('GET', '/orders/lookup', undefined, { nos: '722943,708949' })).body.items;
  assert.deepEqual(after.map((i: any) => [i.no, i.status, i.paidBy]), [['722943', 'paid', after[0].paidBy], ['708949', 'unpaid', undefined]]);
  assert.ok(after[0].paidBy);
  const order = (await owner.call('GET', '/orders', undefined, { q: '722943' })).body.items[0];
  assert.equal(order.payment_id, paid.body.payment.id);
  // A payment by another client with this number does not take the order; the number still counts as paid.
  await w.call('POST', '/payments', { photos: PHOTOS, clientCode: '111111', amount: 1000, method: 'cash', trips: 1, orderNos: ['708949'] });
  assert.equal((await owner.call('GET', '/orders', undefined, { q: '708949' })).body.items[0].payment_id, null);
  assert.equal((await w.call('GET', '/orders/lookup', undefined, { nos: '708949' })).body.items[0].status, 'paid');
  // Cancelling the payment makes the order owed again.
  owner.branch = 0;
  assert.equal((await owner.call('POST', `/payments/${paid.body.payment.id}/void`, { reason: 'test' })).status, 200);
  assert.equal((await w.call('GET', '/orders/lookup', undefined, { nos: '722943' })).body.items[0].status, 'unpaid');
});

test('mixed payment: part cash, part card, saved as two payments', async () => {
  const admin = new Client();
  admin.branch = 1;
  assert.equal((await admin.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  const before = (await admin.call('GET', '/summary', undefined, { from: today, to: today })).body.totals;
  const bad = await admin.call('POST', '/payments', { photos: PHOTOS, clientCode: 'MIX-1', amount: 100000, method: 'card', cashPart: 100000 });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.fields.cashPart);
  assert.equal((await admin.call('POST', '/payments', { photos: PHOTOS, clientCode: 'MIX-1', amount: 100000, method: 'cash', cashPart: 30000 })).status, 400);
  const res = await admin.call('POST', '/payments', { photos: PHOTOS, clientCode: 'MIX-1', amount: 100000, method: 'card', cashPart: 30000, trips: 2 });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(res.body.payments.map((p: any) => [p.method, p.amount, p.trips]), [['cash', 30000, 2], ['card', 70000, 0]]);
  const after = (await admin.call('GET', '/summary', undefined, { from: today, to: today })).body.totals;
  assert.equal(after.cash - before.cash, 30000);
  assert.equal(after.card - before.card, 70000);
});

test('a payment entered wrong is edited, not cancelled: kassas follow and Telegram says what changed', async () => {
  const sent: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const method = String(url).split('/').pop()!;
    if (init?.body && !(init.body instanceof FormData)) sent.push({ method, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;
  try {
    const admin = new Client();
    admin.branch = 1;
    assert.equal((await admin.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
    const created = await admin.call('POST', '/payments', { photos: PHOTOS, clientCode: 'EDIT-1', amount: 50000, method: 'cash', note: 'eski' });
    assert.equal(created.status, 201);
    const id = created.body.payment.id;
    await backgroundSettled();
    const before = (await admin.call('GET', '/summary', undefined, { from: today, to: today })).body.totals;
    const kassaBefore = (await admin.call('GET', '/balance')).body;

    assert.equal((await admin.call('PATCH', `/payments/${id}`, { amount: -5 })).status, 400);
    sent.length = 0;
    const same = await admin.call('PATCH', `/payments/${id}`, { method: 'cash', amount: 50000, note: 'eski' });
    assert.equal(same.status, 200);
    assert.equal(same.body.payment, null, 'nothing changed, nothing sent');

    const res = await admin.call('PATCH', `/payments/${id}`, { method: 'card', amount: 60000, note: 'yangi', trips: 2 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.payment.method, res.body.payment.amount, res.body.payment.note, res.body.payment.trips], ['card', 60000, 'yangi', 2]);
    assert.ok(res.body.payment.edited_at);
    assert.deepEqual(res.body.changed.sort(), ['amount', 'method', 'note', 'trips']);
    const after = (await admin.call('GET', '/summary', undefined, { from: today, to: today })).body.totals;
    assert.equal(after.cash - before.cash, -50000);
    assert.equal(after.card - before.card, 60000);
    const kassaAfter = (await admin.call('GET', '/balance')).body;
    const cur = (b: any, src: string) => Number(b.sources.find((a: any) => a.source === src).current);
    assert.equal(cur(kassaAfter, 'cash') - cur(kassaBefore, 'cash'), -50000, '1-kassa loses the money');
    assert.equal(cur(kassaAfter, 'card') - cur(kassaBefore, 'card'), 60000, '2-kassa gets it');
    await backgroundSettled();
    const text = sent.filter((m) => m.method === 'sendMessage').map((m) => m.body.text).join('\n');
    assert.match(text, /Toʻlov tahrirlandi/);
    assert.match(text, /Toʻlov turi: Naqd → Karta/);
    assert.match(text, /Summa: 50 000 soʻm → 60 000 soʻm/);
    assert.match(text, /Izoh: eski → yangi/);

    const w = new Client();
    assert.equal((await w.call('POST', '/auth/login', { username: 'sardor', password: 'worker123' })).status, 200);
    assert.equal((await w.call('PATCH', `/payments/${id}`, { method: 'cash' })).status, 403);

    assert.equal((await admin.call('POST', `/payments/${id}/void`, { reason: 'sinov' })).status, 200);
    assert.equal((await admin.call('PATCH', `/payments/${id}`, { method: 'cash' })).status, 400, 'a cancelled payment stays as it was');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('an expense written wrong is edited: kassas follow, rights are kept, Telegram says what changed', async () => {
  const sent: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const method = String(url).split('/').pop()!;
    if (init?.body && !(init.body instanceof FormData)) sent.push({ method, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;
  try {
    const admin = new Client();
    admin.branch = 1;
    assert.equal((await admin.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
    const created = await admin.call('POST', '/expenses', { amount: 20000, source: 'cash', category: 'paket', note: 'paket' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.expense.id;
    await backgroundSettled();
    const cur = (b: any, src: string) => Number(b.sources.find((a: any) => a.source === src).current);
    const before = (await admin.call('GET', '/balance')).body;

    assert.equal((await admin.call('PATCH', `/expenses/${id}`, { amount: 0 })).status, 400);
    assert.equal((await admin.call('PATCH', `/expenses/${id}`, { category: 'boshqa', note: '' })).status, 400, '"Boshqa" needs a note');
    sent.length = 0;
    const res = await admin.call('PATCH', `/expenses/${id}`, { amount: 25000, source: 'card', category: 'yetkazish', note: 'kuryer' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.expense.amount, res.body.expense.source, res.body.expense.category], [25000, 'card', 'yetkazish']);
    assert.ok(res.body.expense.edited_at);
    const after = (await admin.call('GET', '/balance')).body;
    assert.equal(cur(after, 'cash') - cur(before, 'cash'), 20000, '1-kassa gets the money back');
    assert.equal(cur(after, 'card') - cur(before, 'card'), -25000, '2-kassa pays it');
    await backgroundSettled();
    const text = sent.filter((m) => m.method === 'sendMessage').map((m) => m.body.text).join('\n');
    assert.match(text, /Rasxod tahrirlandi/);
    assert.match(text, /Kassa: 1-kassa \(naqd\) → 2-kassa \(karta\)/);
    assert.match(text, /Summa: 20 000 soʻm → 25 000 soʻm/);

    const w = new Client();
    assert.equal((await w.call('POST', '/auth/login', { username: 'sardor', password: 'worker123' })).status, 200);
    assert.ok([403, 404].includes((await w.call('PATCH', `/expenses/${id}`, { amount: 1 })).status));

    assert.equal((await admin.call('POST', `/expenses/${id}/void`, { reason: 'sinov' })).status, 200);
    assert.equal((await admin.call('PATCH', `/expenses/${id}`, { amount: 1 })).status, 400, 'a cancelled expense stays as it was');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('delivery: off until the owner switches it on; the bot takes locations and plans the shortest run', async () => {
  const { planRoute, parsePlace } = await import('../src/lib/delivery.js');
  // Links and pairs people paste: Google is lat,lng; Yandex is lng,lat.
  assert.deepEqual(parsePlace('41.311081, 69.279737'), { lat: 41.311081, lng: 69.279737 });
  assert.deepEqual(parsePlace('https://www.google.com/maps/place/X/@41.3275,69.2817,17z'), { lat: 41.3275, lng: 69.2817 });
  assert.deepEqual(parsePlace('https://yandex.uz/maps/10335/tashkent/?ll=69.240562%2C41.299496&z=12'), { lat: 41.299496, lng: 69.240562 });
  assert.deepEqual(parsePlace('69.2401, 41.2995'), { lat: 41.2995, lng: 69.2401 }, 'a reversed pair is swapped');
  assert.equal(parsePlace('salom'), null);
  // Stops on a line east of the start come back nearest first, whatever order they were sent in.
  const start = { lat: 41.3, lng: 69.2 };
  const line = [3, 1, 4, 2].map((k) => ({ lat: 41.3, lng: 69.2 + k * 0.01, label: String(k) }));
  assert.deepEqual(planRoute(start, line).order.map((p) => p.label), ['1', '2', '3', '4']);
  const many = Array.from({ length: 14 }, (_, k) => ({ lat: 41.3, lng: 69.2 + ((k * 5) % 14 + 1) * 0.01, label: String((k * 5) % 14 + 1) }));
  assert.deepEqual(planRoute(start, many).order.map((p) => Number(p.label)), Array.from({ length: 14 }, (_, k) => k + 1));

  const sent: Array<{ method: string; body: any }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const method = String(url).split('/').pop()!;
    sent.push({ method, body: init?.body ? JSON.parse(init.body) : null });
    const result = method === 'getMe' ? { username: 'laylak_test_bot' }
      : method === 'getUpdates' ? [{ message: { text: `/start ${code}`, chat: { id: 555, type: 'private', first_name: 'Ega' } } }]
      : true;
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as typeof fetch;
  let code = '';
  try {
    const owner = new Client();
    await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
    const w = new Client();
    await w.call('POST', '/auth/login', { username: 'chilonzor', password: 'worker123' });
    // Owner only: staff cannot reach it.
    assert.equal((await w.call('GET', '/delivery')).status, 403);

    code = (await owner.call('PUT', '/telegram', { token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij' })).body.telegram.code;
    assert.equal((await owner.call('POST', '/telegram/check')).status, 200);
    const pages = (await owner.call('GET', '/pages')).body.pages;

    // The webhook: refused without Telegram's secret.
    const hook = (body: unknown, secret: string) => handleApi({ method: 'POST', path: '/telegram/hook', query: {}, body, headers: { 'x-telegram-bot-api-secret-token': secret } });
    assert.equal((await hook({ message: { text: 'x', chat: { id: 555, type: 'private' } } }, 'nope')).status, 403);
    const on = await owner.call('POST', '/delivery/bot', { on: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    const setHook = sent.find((s) => s.method === 'setWebhook')!;
    assert.equal(setHook.body.url, 'https://kassa.test/api/telegram/hook');
    const secret = setHook.body.secret_token;

    const msg = (m: Record<string, unknown>) => hook({ update_id: 1, message: { chat: { id: 555, type: 'private' }, ...m } }, secret);
    assert.equal((await owner.call('PUT', '/delivery/start', { place: '41.30, 69.20', label: 'Ombor' })).body.start.from, 'set');
    await msg({ location: { latitude: 41.3, longitude: 69.24 } });
    await msg({ text: 'Aziz' });
    await msg({ text: '30 000' });
    await msg({ text: 'https://www.google.com/maps/@41.3,69.21,17z' });
    await msg({ location: { latitude: 41.3, longitude: 69.23 } });
    // A stranger's chat is never answered.
    sent.length = 0;
    await hook({ message: { chat: { id: 999, type: 'private' }, location: { latitude: 41, longitude: 69 } } }, secret);
    assert.equal(sent.length, 0);
    assert.equal((await owner.call('GET', '/delivery')).body.draft.length, 3);

    await msg({ text: '/reys' });
    const reply = sent.find((s) => s.method === 'sendMessage')!;
    assert.match(reply.body.text, /3 ta manzil/);
    assert.match(reply.body.reply_markup.inline_keyboard[1][0].url, /rtext=41\.3,69\.2~41\.3,69\.21~41\.3,69\.23~41\.3,69\.24/);
    const view = (await owner.call('GET', '/delivery')).body;
    assert.equal(view.draft.length, 0);
    assert.equal(view.trips.length, 1);
    assert.deepEqual(view.trips[0].stops.map((s: any) => [s.lng, s.label, s.fee]), [[69.21, '', 0], [69.23, '', 0], [69.24, 'Aziz', 30000]]);
    // Money to take is not counted until "Oldim".
    assert.deepEqual([view.totals.earned, view.totals.waiting], [0, 30000]);
    // The work happens on the site: the bot hands the run over with one button.
    assert.equal(reply.body.reply_markup.inline_keyboard[0][0].url, `https://kassa.test/#/delivery?drive=${view.trips[0].id}`);
    const aziz = view.trips[0].stops[2];
    const press = (data: string) => hook({ update_id: 2, callback_query: { id: 'cb', from: { id: 555 }, data, message: { message_id: 9, text: '🚚 Reys', chat: { id: 555 } } } }, secret);
    // A stranger pressing a button changes nothing.
    await hook({ callback_query: { id: 'x', from: { id: 999 }, data: `c:${aziz.id}`, message: { message_id: 9, chat: { id: 999 } } } }, secret);
    assert.equal((await owner.call('GET', '/delivery')).body.totals.earned, 0);
    // Live location: reaching Aziz's stop brings a "take 30 000" reminder with Oldim / Olmadim, once.
    sent.length = 0;
    await msg({ location: { latitude: 41.3, longitude: 69.20, live_period: 3600 } });
    assert.equal((await owner.call('GET', '/delivery')).body.draft.length, 0, 'a live location is not a new stop');
    const live = (lat: number, lng: number) => hook({ update_id: 3, edited_message: { chat: { id: 555, type: 'private' }, location: { latitude: lat, longitude: lng, live_period: 3600 } } }, secret);
    await live(41.3, 69.2395);
    await live(41.3, 69.2399);
    const arrived = sent.filter((x) => x.method === 'sendMessage' && /Yetib keldingiz/.test(x.body.text));
    assert.equal(arrived.length, 1);
    assert.match(arrived[0].body.text, /Aziz[\s\S]*30 000 soʻm oling/);
    assert.deepEqual(arrived[0].body.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data), [`c:${aziz.id}`, `n:${aziz.id}`]);
    await press(`c:${aziz.id}`);
    const afterTake = (await owner.call('GET', '/delivery')).body;
    assert.deepEqual([afterTake.totals.earned, afterTake.totals.waiting, afterTake.trips[0].stops[2].done], [30000, 0, true]);
    // Reys rejimi on the site sends the phone's position: reaching a stop says so (once), and it is the site's job to show it.
    const runOnSite = await owner.call('POST', '/delivery/trips', { stops: [{ place: '41.40, 69.30', label: 'Yaqin', fee: 10000 }] });
    const near = runOnSite.body.trip.stops[0];
    assert.equal((await owner.call('POST', '/delivery/location', { lat: 41.35, lng: 69.30 })).body.arrived, null);
    assert.equal((await owner.call('POST', '/delivery/location', { lat: 41.4005, lng: 69.3001 })).body.arrived.id, near.id);
    assert.equal((await owner.call('POST', '/delivery/location', { lat: 41.4005, lng: 69.3001 })).body.arrived, null);
    assert.equal((await w.call('POST', '/delivery/location', { lat: 41.4, lng: 69.3 })).status, 403);
    await owner.call('DELETE', `/delivery/trips/${runOnSite.body.trip.id}`);
    // Site notifications: the key is made once; a bad subscription is refused; staff cannot subscribe.
    const key = (await owner.call('GET', '/push/key')).body.key;
    assert.match(key, /^[A-Za-z0-9_-]{80,}$/);
    assert.equal((await owner.call('GET', '/push/key')).body.key, key);
    assert.equal((await owner.call('POST', '/push/subscribe', { subscription: { endpoint: 'http://x' } })).status, 400);
    // Everyone can switch site notifications on for their own device (they get the messages picked for them).
    const staffSub = { endpoint: 'https://push.invalid/staff', keys: { p256dh: 'p', auth: 'a' } };
    assert.equal((await w.call('POST', '/push/subscribe', { subscription: {} })).status, 400);
    assert.equal((await w.call('POST', '/push/subscribe', { subscription: staffSub })).status, 200);
    assert.equal((await w.call('POST', '/push/unsubscribe', { endpoint: staffSub.endpoint })).status, 200);
    // On Xabarlar the owner picks who gets each message as a site notification, apart from Telegram.
    const pushPeople = (await owner.call('GET', '/push/people')).body.items;
    assert.ok(pushPeople.some((p: any) => p.role === 'owner'));
    const sardor = pushPeople.find((p: any) => p.full_name !== undefined && p.role !== 'owner');
    assert.equal((await w.call('GET', '/push/people')).status, 403);
    const picked = await owner.call('PUT', '/telegram/templates', { key: 'checkIn', chats: { push: { owner: false, staff: [sardor.id] } } });
    assert.deepEqual(picked.body.chats.checkIn.push, { owner: false, staff: [sardor.id] });
    const again = await owner.call('PUT', '/telegram/templates', { key: 'checkIn', chats: { push: { owner: true } } });
    assert.deepEqual(again.body.chats.checkIn.push, { owner: true, staff: [sardor.id] }, 'one change keeps the other');
    assert.equal((await owner.call('POST', '/push/test')).status, 400, 'no device subscribed yet');
    // "Yetkazdim" on a free stop just marks it delivered.
    await press(`d:${view.trips[0].stops[0].id}`);
    assert.equal((await owner.call('GET', '/delivery')).body.trips[0].stops[0].done, true);

    // Linking another chat by code still works while the webhook is on (from what the hook kept).
    const before = (await owner.call('GET', '/telegram/me')).body.telegram;
    if (!before.linked) {
      await msg({ text: `/start ${before.code}` });
      assert.equal((await owner.call('POST', '/telegram/me/check')).status, 200);
    }

    // Money stays out of the kassa.
    const summary = (await owner.call('GET', '/summary', undefined, { from: today, to: today })).body.totals;
    const stop = view.trips[0].stops[0];
    assert.equal((await owner.call('PUT', `/delivery/stops/${stop.id}`, { fee: 15000, done: true })).status, 200);
    assert.equal((await owner.call('GET', '/delivery')).body.totals.earned, 30000, 'delivered without Oldim: not counted');
    assert.equal((await owner.call('PUT', `/delivery/stops/${stop.id}`, { collected: true })).status, 200);
    assert.deepEqual((await owner.call('GET', '/summary', undefined, { from: today, to: today })).body.totals, summary);
    assert.equal((await owner.call('GET', '/delivery')).body.totals.earned, 45000);

    // A run typed on the page; a line that is not a place is pointed out.
    const bad = await owner.call('POST', '/delivery/trips', { stops: [{ place: '41.31, 69.25' }, { place: 'yoʻq' }] });
    assert.equal(bad.status, 400);
    assert.deepEqual(Object.keys(bad.body.fields), ['1']);
    const made = await owner.call('POST', '/delivery/trips', { stops: [{ place: '41.31, 69.25', label: 'B', fee: 20000 }, { place: '41.30, 69.205', label: 'A' }] });
    assert.equal(made.status, 201);
    assert.deepEqual(made.body.trip.stops.map((s: any) => s.label), ['A', 'B']);
    assert.equal((await owner.call('DELETE', `/delivery/trips/${made.body.trip.id}`)).status, 200);

    // Pausing the section in Oynalar takes the webhook off too.
    sent.length = 0;
    assert.equal((await owner.call('PUT', '/pages', { pages: { ...pages, delivery: { paused: true } } })).body.pages.delivery.paused, true);
    assert.ok(sent.some((s) => s.method === 'deleteWebhook'));
    assert.equal((await owner.call('GET', '/delivery')).body.bot.on, false);
  } finally {
    globalThis.fetch = realFetch;
    await backgroundSettled();
  }
});

test('monthly report notes: the typed amount and a note that only repeats the category are dropped', async () => {
  const { expenseNote } = await import('../server/router.js');
  assert.equal(expenseNote('3812000 togamga', 3812000, 'Togʻamga'), '');
  assert.equal(expenseNote('2700000 kassa 0', 2700000, 'Inkassa (pul topshirildi)'), 'Kassa 0');
  assert.equal(expenseNote('250000 Avans (Muxlisa opcha)', 250000, 'Oylik va avans'), 'Avans (Muxlisa opcha)');
  assert.equal(expenseNote('260000 tovar ob kelishga', 260000, 'Tovar olib kelish'), 'Tovar ob kelishga');
  assert.equal(expenseNote('3ta avto 03.11', 170000, 'Tovar olib kelish'), '3ta avto 03.11');
  assert.equal(expenseNote('Svet 200 000', 200000, 'Kommunal va aloqa'), 'Svet');
  assert.equal(expenseNote(null, 5000, 'Boshqa'), '');
  assert.equal(expenseNote('  ', 5000, 'Boshqa'), '');
});

test('site notifications: a new expense notifies the owner, and a payment notification opens that payment', async () => {
  const admin = new Client();
  admin.branch = 1;
  assert.equal((await admin.call('POST', '/auth/login', { username: 'admin', password: 'password123' })).status, 200);
  const sent: any[] = [];
  const realSend = webpush.sendNotification;
  const realFetch = globalThis.fetch;
  (webpush as any).sendNotification = async (sub: any, payload: string) => { sent.push({ endpoint: sub.endpoint, ...JSON.parse(payload) }); return { statusCode: 201 }; };
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 })) as typeof fetch;
  try {
    const sub = { endpoint: 'https://push.invalid/owner-phone', keys: { p256dh: 'p', auth: 'a' } };
    assert.equal((await admin.call('POST', '/push/subscribe', { subscription: sub })).status, 200);
    const exp = await admin.call('POST', '/expenses', { amount: 300000, source: 'cash', category: 'boshqa', note: 'Muxlisa opchaga avans' });
    assert.equal(exp.status, 201, JSON.stringify(exp.body));
    const pay = await admin.call('POST', '/payments', { photos: PHOTOS, clientCode: 'PUSH-1', amount: 50000, method: 'cash' });
    assert.equal(pay.status, 201, JSON.stringify(pay.body));
    await backgroundSettled();
    const expensePush = sent.find((m) => m.title === 'Rasxod qoʻshildi');
    assert.ok(expensePush, JSON.stringify(sent));
    assert.match(expensePush.body, /Rasxod · 300 000 soʻm[\s\S]*1-kassa \(naqd\)[\s\S]*Muxlisa opchaga avans/);
    assert.equal(expensePush.url, '/#/balance');
    const paymentPush = sent.find((m) => m.title === 'Toʻlov qabul qilindi' && /PUSH-1/.test(m.body));
    assert.ok(paymentPush, JSON.stringify(sent));
    assert.equal(paymentPush.url, `/#/operations?payment=${pay.body.payment.id}`);
    // Without a tag the phone must not be asked to renotify (Chrome drops such a notification).
    assert.equal(paymentPush.tag, undefined);
    await admin.call('POST', '/push/unsubscribe', { endpoint: sub.endpoint });
  } finally {
    (webpush as any).sendNotification = realSend;
    globalThis.fetch = realFetch;
  }
});

test('laylak.top: the site list is read whatever its field names, and paid orders are marked paid once, with no money in the kassa', async () => {
  const { paidOrdersIn } = await import('../server/laylak.js');
  const site = {
    data: {
      items: [
        { id: 9, order_number: '470001', client: { code: 'SSS-470001', full_name: 'Toʻlagan Mijoz' }, total_price: '125 000', payment_status: 'paid', weight: '1.5', type: 'Avia' },
        { id: 10, order_number: '470002', user: { client_id: 'SSS-470002' }, total_price: 90000, payment_status: 'pending' },
        { id: 11, orderNo: 470003, clientCode: 'SSS-470003', amount: 70000, is_paid: true },
        { id: 12, order_number: '470004', client_code: 'SSS-470004', amount: 50000, paid_at: '2026-12-09T08:00:00Z' },
        { id: 13, order_number: '470005', client_code: 'SSS-470005', amount: 40000, status: 'Toʻlanmagan' },
      ],
    },
    next: null,
  };
  const read = paidOrdersIn(site);
  assert.deepEqual(read.orders.map((o) => [o.orderNo, o.clientCode, o.amount]),
    [['470001', 'SSS-470001', 125000], ['470003', 'SSS-470003', 70000], ['470004', 'SSS-470004', 50000]]);
  assert.equal(read.orders[0].clientName, 'Toʻlagan Mijoz');
  assert.equal(read.orders[0].transport, 'Avia');
  assert.equal(read.seen, 5);

  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  owner.branch = 1; // earlier tests made more branches; new orders go to the first
  // One of them is already a sticker in the kassa, still owed.
  await owner.call('POST', '/orders/import', { rows: [{ clientCode: 'SSS-470003', orderNo: '470003', amount: 70000 }, { clientCode: 'SSS-470002', orderNo: '470002', amount: 90000 }] });
  const before = (await owner.call('GET', '/balance')).body;

  // Not linked yet: nothing to run; the push needs its key.
  assert.equal((await owner.call('GET', '/laylak')).body.configured, false);
  assert.equal((await owner.call('POST', '/laylak/run')).status, 400);
  process.env.LAYLAK_PUSH_KEY = 'test-push-key-1234567890';
  const anon = new Client();
  assert.equal((await anon.call('POST', '/laylak/push', site)).status, 401);

  const first = await handleApiPush(site);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual([first.body.marked, first.body.added], [1, 2], 'the sticker is marked; the two the kassa lacked come in paid');
  const again = await handleApiPush(site);
  assert.deepEqual([again.body.marked, again.body.added], [0, 0], 'each order number once');

  const paid = (await owner.call('GET', '/orders', undefined, { q: '47000', status: 'paid' })).body.items;
  assert.deepEqual(paid.map((o: any) => o.order_no).sort(), ['470001', '470003', '470004']);
  assert.ok(paid.every((o: any) => o.prepaid_by_name === 'laylak.top' && !o.payment_id));
  const unpaid = (await owner.call('GET', '/orders', undefined, { q: '470002', status: 'unpaid' })).body.items;
  assert.equal(unpaid.length, 1, 'pending on the site stays owed');
  assert.deepEqual((await owner.call('GET', '/balance')).body, before, 'no money comes into the kassa');

  // Handed over: now the site order's sum reaches the kassa as one card payment; put back, it is cancelled.
  const o1 = paid.find((o: any) => o.order_no === '470001');
  const given = await owner.call('POST', `/orders/${o1.id}/issue`, { issued: true });
  assert.equal(given.body.sitePaid, 125000, JSON.stringify(given.body));
  assert.ok(given.body.order.payment_id);
  assert.notDeepEqual((await owner.call('GET', '/balance')).body, before, 'the money comes in at hand-over');
  assert.equal((await owner.call('POST', `/orders/${o1.id}/issue`, { issued: true })).body.sitePaid, 0, 'only once');
  await owner.call('POST', `/orders/${o1.id}/issue`, { issued: false });
  assert.deepEqual((await owner.call('GET', '/balance')).body, before, 'put back in the warehouse: the payment is cancelled');
  const o4 = paid.find((o: any) => o.order_no === '470004');
  const many = await owner.call('POST', '/orders/issue', { ids: [o4.id] });
  assert.deepEqual([many.body.issued, many.body.sitePaid, many.body.sitePayments], [1, 50000, 1]);
  await owner.call('POST', `/orders/${o4.id}/issue`, { issued: false });
  assert.deepEqual((await owner.call('GET', '/balance')).body, before);

  // A mark taken off by hand is not put back by the next check.
  const o3 = paid.find((o: any) => o.order_no === '470003');
  await owner.call('POST', `/orders/${o3.id}/prepaid`, { prepaid: false });
  await handleApiPush(site);
  assert.equal((await owner.call('GET', `/orders/scan/${o3.scan_code}`)).body.order.prepaid_at, null);

  // Switched off by the owner: the push is refused.
  assert.equal((await owner.call('PUT', '/laylak', { enabled: false })).status, 200);
  assert.equal((await handleApiPush(site)).status, 409);
  await owner.call('PUT', '/laylak', { enabled: true });
  const info = (await owner.call('GET', '/laylak')).body;
  assert.equal(info.pushReady, true);
  assert.equal(info.status.source, 'push');
  assert.equal(info.recent.length, 3);
  delete process.env.LAYLAK_PUSH_KEY;

  async function handleApiPush(body: unknown) {
    const res = await handleApi({ method: 'POST', path: '/laylak/push', query: {}, body, headers: { 'x-laylak-key': 'test-push-key-1234567890', host: 'kassa.test' } });
    return res as { status: number; body: any };
  }
});

test('laylak.top: the server reads the site itself (with its key, page after page) and shows what went wrong', async () => {
  const { createServer } = await import('node:http');
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization}`);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/orders?page=2') res.end(JSON.stringify({ results: [{ number: '490002', client: 'SSS-490002', price: 30000, payment_status: 'completed' }], next: null }));
    else if (req.url === '/broken') res.end('oops');
    else res.end(JSON.stringify({ results: [{ number: '490001', client: 'SSS-490001', price: 20000, payment_status: 'paid' }, { number: '490003', client: 'SSS-490003', price: 1000, payment_status: 'unpaid' }], next: '/api/orders?page=2' }));
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  process.env.LAYLAK_ORDERS_URL = `http://127.0.0.1:${port}/api/orders`;
  process.env.LAYLAK_TOKEN = 'abc';
  try {
    const owner = new Client();
    await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
    const run = await owner.call('POST', '/laylak/run');
    assert.equal(run.status, 200, JSON.stringify(run.body));
    assert.deepEqual([run.body.status.ok, run.body.status.seen, run.body.status.paid, run.body.status.added], [true, 3, 2, 2]);
    assert.deepEqual(seen, ['/api/orders Bearer abc', '/api/orders?page=2 Bearer abc']);
    assert.equal((await owner.call('POST', '/laylak/run')).status, 429, 'not twice in a row');
    const cron = await new Client().call('GET', '/cron/daily');
    assert.equal(cron.body.laylak, null, 'the clock waits 10 minutes between checks');
    process.env.LAYLAK_ORDERS_URL = `http://127.0.0.1:${port}/broken`;
    await query(`UPDATE app_meta SET updated_at = NOW() - interval '1 hour' WHERE key = 'laylak_claim'`);
    const bad = (await new Client().call('GET', '/cron/daily')).body.laylak;
    assert.equal(bad.ok, false);
    assert.match((await owner.call('GET', '/laylak')).body.status.error, /JSON|maʼlumot/);
  } finally {
    delete process.env.LAYLAK_ORDERS_URL;
    delete process.env.LAYLAK_TOKEN;
    server.close();
  }
});

test('laylak.top admin panel: logs in like the panel, reads the paid tabs\' table, every order there counts as paid', async () => {
  const { createServer } = await import('node:http');
  const row = (name: string, code: string, no: string, sum: string) =>
    `<tr class="r"><td><input type="checkbox"></td><td><b>${name}</b></td><td>${code}</td><td>Buyurtma № ${no}</td><td><span>Avia</span></td><td>2</td><td>0.3 kg</td><td>${sum} so&#x2BB;m</td><td>Saqlash 4k</td><td>—</td></tr>`;
  const page = `<html><body><table><thead><tr><th>MIJOZ</th></tr></thead><tbody>${row('Albus', 'TTT-106514', '118424', '35&nbsp;400')}${row('Umirova Zebo', 'TTT-103203', '744857', '247 800')}</tbody></table>
    <script>self.__next_f.push([1,"1:[\\"$\\",\\"div\\",null,{}]\\n"])</script></body></html>`;
  let logins = 0;
  const server = createServer((req, res) => {
    if (req.url === '/api/auth/login') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const b = JSON.parse(body);
        logins += 1;
        if (b.login !== 'kassa' || b.password !== 'secret' || b.remember !== true) { res.statusCode = 401; res.end('{"ok":false}'); return; }
        res.setHeader('set-cookie', ['session=s1; Path=/; HttpOnly']);
        res.setHeader('content-type', 'application/json');
        res.end('{"ok":true,"value":{"redirectTo":"/"}}');
      });
      return;
    }
    if (req.headers.cookie !== 'session=s1') { res.statusCode = 307; res.setHeader('location', '/login'); res.end(); return; }
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/orders?tab=warehouse' ? page : '<html><body><table><tbody></tbody></table></body></html>');
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.LAYLAK_ORDERS_URL = `${base}/orders?tab=checking, ${base}/orders?tab=warehouse`;
  process.env.LAYLAK_PAID_TABS = '1';
  process.env.LAYLAK_USERNAME = 'kassa';
  process.env.LAYLAK_PASSWORD = 'secret';
  try {
    const owner = new Client();
    await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
    await query(`UPDATE app_meta SET updated_at = NOW() - interval '1 hour' WHERE key = 'laylak_claim'`);
    const run = await owner.call('POST', '/laylak/run');
    assert.equal(run.status, 200, JSON.stringify(run.body));
    assert.equal(run.body.status.ok, true, run.body.status.error);
    assert.deepEqual([run.body.status.paid, run.body.status.added], [2, 2]);
    assert.equal(logins, 1);
    const got = (await owner.call('GET', '/orders', undefined, { q: '744857' })).body.items[0];
    assert.deepEqual([got.client_code, got.client_name, got.amount, got.transport, got.weight, got.prepaid_by_name], ['103203', 'Umirova Zebo', 247800, 'Avia', 0.3, 'laylak.top']);
    process.env.LAYLAK_PASSWORD = 'wrong';
    await query(`UPDATE app_meta SET updated_at = NOW() - interval '1 hour' WHERE key = 'laylak_claim'`);
    assert.match((await owner.call('POST', '/laylak/run')).body.status.error, /parol/);
  } finally {
    for (const k of ['LAYLAK_ORDERS_URL', 'LAYLAK_PAID_TABS', 'LAYLAK_USERNAME', 'LAYLAK_PASSWORD']) delete process.env[k];
    server.close();
  }
});

test('laylak.top admin panel: “Toʻlov kutilmoqda” orders are added owed (with their day), a paid mark is taken off, a deleted one stays deleted', async () => {
  const { createServer } = await import('node:http');
  const row = (code: string, no: string, sum: string, days: number) =>
    `<tr><td><b>Mijoz ${no}</b></td><td>${code}</td><td>Buyurtma № ${no}</td><td>Avto</td><td>1</td><td>2 kg</td><td>${sum} soʻm</td><td>${days} kun</td></tr>`;
  const table = (rows: string) => `<html><body><table><tbody>${rows}</tbody></table></body></html>`;
  let paidRows = row('TTT-106601', '661001', '50 000', 1) + row('TTT-106602', '661002', '60 000', 2);
  let owedRows = row('TTT-106603', '661003', '70 000', 3);
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/paid' ? table(paidRows) : req.url === '/owed' ? table(owedRows) : table(''));
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.LAYLAK_ORDERS_URL = `${base}/paid`;
  process.env.LAYLAK_UNPAID_URL = `${base}/owed`;
  process.env.LAYLAK_PAID_TABS = '1';
  const day = (n: number) => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' })); d.setDate(d.getDate() - n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  try {
    const owner = new Client();
    await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
    const run = async () => {
      await query(`UPDATE app_meta SET updated_at = NOW() - interval '1 hour' WHERE key = 'laylak_claim'`);
      const r = await owner.call('POST', '/laylak/run');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.status.ok, true, r.body.status.error);
      return r.body.status;
    };
    const find = async (no: string) => (await owner.call('GET', '/orders', undefined, { q: no })).body.items[0];
    // Already in the kassa without Avto/Avia and weight, with the panel's own name read by mistake: the site fills them.
    owner.branch = (await owner.call('GET', '/branches')).body.items[0].id;
    const pre = await owner.call('POST', '/orders/import', { rows: [{ clientCode: 'TTT-106609', clientName: 'laylak', orderNo: '661009', amount: 40000 }] });
    assert.equal(pre.body.adding, 1, JSON.stringify(pre.body));
    owner.branch = 0;
    owedRows += row('TTT-106609', '661009', '40 000', 5);
    const first = await run();
    assert.deepEqual([first.added, first.owed, first.owedAdded, first.filled], [2, 2, 1, 1]);
    const fixed = await find('661009');
    assert.deepEqual([fixed.transport, Number(fixed.weight), fixed.client_name], ['Avto', 2, 'Mijoz 661009']);
    const owed = await find('661003');
    assert.deepEqual([owed.client_code, owed.amount, owed.transport, owed.prepaid_at, owed.payment_id, String(owed.received_at).slice(0, 10)], ['106603', 70000, 'Avto', null, null, day(3)]);
    assert.equal(String((await find('661002')).received_at).slice(0, 10), day(2), 'the paid tab keeps the panel day too');

    // The site moves 661002 back to "Toʻlov kutilmoqda": its laylak.top mark comes off. 661003 gets paid: it is marked.
    paidRows = row('TTT-106601', '661001', '50 000', 1) + row('TTT-106603', '661003', '70 000', 3);
    owedRows = row('TTT-106602', '661002', '60 000', 2);
    const second = await run();
    assert.deepEqual([second.marked, second.owedAdded, second.unmarked], [1, 0, 1]);
    assert.equal((await find('661002')).prepaid_at, null);
    assert.equal((await find('661003')).prepaid_by_name, 'laylak.top');

    // Paid on the site again: marked once more.
    paidRows += row('TTT-106602', '661002', '60 000', 2);
    owedRows = row('TTT-106604', '661004', '80 000', 0);
    const third = await run();
    assert.deepEqual([third.marked, third.owedAdded], [1, 1]);
    assert.equal((await find('661002')).prepaid_by_name, 'laylak.top');

    // Deleted here by hand: not brought back by the next check.
    const gone = await find('661004');
    assert.equal((await owner.call('DELETE', `/orders/${gone.id}`)).status, 200);
    const fourth = await run();
    assert.equal(fourth.owedAdded, 0);
    assert.equal(await find('661004'), undefined);
  } finally {
    for (const k of ['LAYLAK_ORDERS_URL', 'LAYLAK_UNPAID_URL', 'LAYLAK_PAID_TABS']) delete process.env[k];
    server.close();
  }
});

test('laylak.top: "saytdan qayta yuklash" takes off the kassa orders and brings every page of the site back', async () => {
  const { createServer } = await import('node:http');
  const row = (code: string, no: string, sum: string, days: number) =>
    `<tr><td><b>Mijoz ${no}</b></td><td>${code}</td><td>Buyurtma № ${no}</td><td>Avia</td><td>1</td><td>3 kg</td><td>${sum} soʻm</td><td>${days} kun</td></tr>`;
  const table = (rows: string, links = '') => `<html><body><table><tbody>${rows}</tbody></table>${links}</body></html>`;
  const pages: Record<string, string> = {
    '/paid': table(row('TTT-106701', '671001', '50 000', 1), '<a href="/paid?page=1">1</a><a href="/paid?page=2">2</a>'),
    '/paid?page=2': table(row('TTT-106702', '671002', '60 000', 2)),
    // A list that ignores the page number: the same page again ends it.
    '/owed': table(row('TTT-106703', '671003', '70 000', 4)),
    '/owed?page=2': table(row('TTT-106703', '671003', '70 000', 4)),
  };
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url || '');
    res.setHeader('content-type', 'text/html');
    res.end(pages[req.url || ''] ?? table(''));
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.LAYLAK_ORDERS_URL = `${base}/paid`;
  process.env.LAYLAK_UNPAID_URL = `${base}/owed`;
  process.env.LAYLAK_PAID_TABS = '1';
  try {
    const owner = new Client();
    await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
    const find = async (no: string) => (await owner.call('GET', '/orders', undefined, { q: no })).body.items[0];
    await query(`UPDATE app_meta SET updated_at = NOW() - interval '1 hour' WHERE key = 'laylak_claim'`);
    const first = await owner.call('POST', '/laylak/run');
    assert.equal(first.body.status.ok, true, first.body.status.error);
    assert.ok(await find('671002'), 'the second page is read');
    assert.ok(!asked.includes('/owed?page=3'), 'a list that gives the same page again is not read on');
    // Deleted by hand: a check does not bring it back, the reload does.
    const gone = await find('671003');
    assert.equal((await owner.call('DELETE', `/orders/${gone.id}`)).status, 200);

    assert.equal((await new Client().call('POST', '/laylak/reload', { confirm: 'OCHIRISH' })).status, 401, 'signed in only');
    assert.equal((await owner.call('POST', '/laylak/reload', { confirm: 'ha' })).status, 400, 'needs the word');
    const r = await owner.call('POST', '/laylak/reload', { confirm: 'ochirish' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status.ok, true, r.body.status.error);
    assert.ok(r.body.deleted >= 2, 'the kassa orders were taken off');
    assert.equal(r.body.status.reloaded, r.body.deleted);
    assert.deepEqual([r.body.status.added, r.body.status.owedAdded], [2, 1]);
    const back = await find('671003');
    assert.deepEqual([back.client_code, back.amount, back.transport, Number(back.weight), back.prepaid_at], ['106703', 70000, 'Avia', 3, null]);
    assert.equal((await find('671001')).prepaid_by_name, 'laylak.top');
    assert.equal(await find('661009'), undefined, 'an order the site no longer lists is gone');
  } finally {
    for (const k of ['LAYLAK_ORDERS_URL', 'LAYLAK_UNPAID_URL', 'LAYLAK_PAID_TABS']) delete process.env[k];
    server.close();
  }
});

test('laylak.top: the panel “Turib qolgan” tab is found and read, paid ones by their “Toʻlangan”', async () => {
  const { createServer } = await import('node:http');
  const stale = (no: string, code: string, sum: string, days: number, paid: boolean) =>
    `<tr><td>${no}${paid ? ' <span>Toʻlangan</span>' : ''}<div>29.11.2026, 18:46</div></td><td><b>Ism ${no}</b><div>${code} · +998935991226 Bot</div></td><td>Avto</td><td>${days}</td><td>1</td><td>${sum} soʻm</td><td>Hali</td></tr>`;
  const table = (rows: string, links = '') => `<html><body>${links}<table><tbody>${rows}</tbody></table></body></html>`;
  const tabs = '<a href="/owed?tab=review">Tekshiruvda</a><a href="/owed?tab=stuck">Turib qolgan</a>';
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/owed' ? table('', tabs) : req.url === '/owed?tab=stuck'
      ? table(stale('681001', '106811', '24 600', 15, false) + stale('681002', '106812', '16 400', 16, true), tabs)
        // The page's data also lists orders of other tabs; they are not "Turib qolgan".
        .replace('</body>', `<script>self.__next_f.push([1,${JSON.stringify('5:' + JSON.stringify({ all: [{ publicOrderNo: '681099', customer: { clientNum: '106899' }, totalPrice: 50000 }] }) + '\n')}])</script></body>`)
      : table(''));
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.LAYLAK_ORDERS_URL = `${base}/paid`;
  process.env.LAYLAK_UNPAID_URL = `${base}/owed`;
  process.env.LAYLAK_PAID_TABS = '1';
  try {
    const owner = new Client();
    await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
    await query(`UPDATE app_meta SET updated_at = NOW() - interval '1 hour' WHERE key = 'laylak_claim'`);
    const r = await owner.call('POST', '/laylak/run');
    assert.equal(r.body.status.ok, true, r.body.status.error);
    assert.deepEqual([r.body.status.staleTab, r.body.status.staleRead, r.body.status.stalePaid], ['stuck', 2, 1]);
    const find = async (no: string) => (await owner.call('GET', '/orders', undefined, { q: no })).body.items[0];
    const owed = await find('681001');
    assert.deepEqual([owed.client_code, owed.amount, owed.client_name, owed.prepaid_at], ['106811', 24600, 'Ism 681001', null]);
    assert.equal((await find('681002')).prepaid_by_name, 'laylak.top');
    assert.equal(await find('681099'), undefined, 'an order only in the page data is not taken');
  } finally {
    for (const k of ['LAYLAK_ORDERS_URL', 'LAYLAK_UNPAID_URL', 'LAYLAK_PAID_TABS']) delete process.env[k];
    server.close();
  }
});

test('laylak.top: “Turib qolgan” without a link is found by trying its likely names, then remembered', async () => {
  const { createServer } = await import('node:http');
  const stale = (no: string, code: string, days: number, paid: boolean) =>
    `<tr><td>${no}${paid ? ' <span>Toʻlangan</span>' : ''}<div>29.11.2026</div></td><td><b>Mijoz</b><div>${code} · +998935991226</div></td><td>Avia</td><td>${days}</td><td>1</td><td>30 000 soʻm</td><td>Hali</td></tr>`;
  const owedRow = `<tr><td>Ism</td><td>TTT-106901</td><td>Buyurtma № 691001</td><td>Avto</td><td>1</td><td>2 kg</td><td>10 000 soʻm</td><td>3 kun</td></tr>`;
  const table = (rows: string) => `<html><body><button>Turib qolgan</button><table><tbody>${rows}</tbody></table></body></html>`;
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url || '');
    res.setHeader('content-type', 'text/html');
    const u = new URL(req.url || '/', 'http://x');
    // The panel gives its first tab for a name it does not know; "overdue" is "Turib qolgan".
    res.end(u.pathname !== '/owed' ? table('') : u.searchParams.get('tab') === 'overdue' ? table(stale('691002', '106902', 17, false) + stale('691003', '106903', 20, true)) : table(owedRow));
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.LAYLAK_ORDERS_URL = `${base}/paid`;
  process.env.LAYLAK_UNPAID_URL = `${base}/owed`;
  process.env.LAYLAK_PAID_TABS = '1';
  try {
    const owner = new Client();
    await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
    await query(`UPDATE app_meta SET updated_at = NOW() - interval '1 hour' WHERE key = 'laylak_claim'`);
    const r = await owner.call('POST', '/laylak/run');
    assert.equal(r.body.status.ok, true, r.body.status.error);
    assert.deepEqual([r.body.status.staleTab, r.body.status.staleRead, r.body.status.stalePaid], ['tab=overdue', 2, 1]);
    const find = async (no: string) => (await owner.call('GET', '/orders', undefined, { q: no })).body.items[0];
    assert.equal((await find('691002')).prepaid_at, null);
    assert.equal((await find('691003')).prepaid_by_name, 'laylak.top');
    // Remembered: the next check goes straight to it, trying nothing.
    asked.length = 0;
    await query(`UPDATE app_meta SET updated_at = NOW() - interval '1 hour' WHERE key = 'laylak_claim'`);
    const again = await owner.call('POST', '/laylak/run');
    assert.equal(again.body.status.staleTab, '/owed?tab=overdue');
    assert.equal(again.body.status.tried, 0);
    assert.ok(!asked.some((a) => /tab=stale/.test(a)));
  } finally {
    for (const k of ['LAYLAK_ORDERS_URL', 'LAYLAK_UNPAID_URL', 'LAYLAK_PAID_TABS']) delete process.env[k];
    server.close();
  }
});

test('laylak.top: a page with no table gives only what belongs to it (Turib qolgan 15+ days, paid tabs paid)', async () => {
  const { createServer } = await import('node:http');
  const page = (orders: unknown[]) => `<html><body><script>self.__next_f.push([1,${JSON.stringify('5:' + JSON.stringify({ orders }) + '\n')}])</script></body></html>`;
  const o = (no: string, extra: Record<string, unknown>) => ({ publicOrderNo: no, customer: { clientNum: `10${no.slice(2)}` }, totalPrice: 20000, ...extra });
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/paid' ? page([o('701001', {}), o('701002', { paymentStatus: 'unpaid' })])
      : req.url === '/owed' ? page([]) : req.url === '/stale' ? page([o('701003', { days: 20 }), o('701004', {})]) : page([]));
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.LAYLAK_ORDERS_URL = `${base}/paid`;
  process.env.LAYLAK_UNPAID_URL = `${base}/owed`;
  process.env.LAYLAK_STALE_URL = `${base}/stale`;
  process.env.LAYLAK_PAID_TABS = '1';
  try {
    const { fetchSiteOrders } = await import('../server/laylak.js');
    const got = await fetchSiteOrders();
    assert.deepEqual(got.orders.map((x) => x.orderNo), ['701001']);
    assert.deepEqual(got.unpaid.map((x) => x.orderNo), ['701003'], 'only the 15+ day one from Turib qolgan; nothing owed from the paid tab');
  } finally {
    for (const k of ['LAYLAK_ORDERS_URL', 'LAYLAK_UNPAID_URL', 'LAYLAK_STALE_URL', 'LAYLAK_PAID_TABS']) delete process.env[k];
    server.close();
  }
});

test('Buyurtmalar: orders in the warehouse 15 days or more move to "Turib qolgan"', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  owner.branch = (await owner.call('GET', '/branches')).body.items[0].id;
  const day = (n: number) => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' })); d.setDate(d.getDate() - n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const imp = await owner.call('POST', '/orders/import', { rows: [
    { clientCode: '109901', orderNo: '990101', amount: 11000, receivedAt: day(14) },
    { clientCode: '109902', orderNo: '990102', amount: 12000, receivedAt: day(15) },
    { clientCode: '109903', orderNo: '990103', amount: 13000, receivedAt: day(30) },
  ] });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  owner.branch = 0;
  const nos = async (query: Record<string, string>) => (await owner.call('GET', '/orders', undefined, { q: '9901', ...query })).body.items.map((o: any) => o.order_no);
  assert.deepEqual(await nos({ place: 'stock', age: 'stale' }), ['990102', '990103'], 'the fewest days first');
  assert.deepEqual(await nos({ place: 'stock', pay: 'unpaid', age: 'fresh' }), ['990101']);
  const stats = (await owner.call('GET', '/orders/stats')).body;
  assert.ok(stats.stale >= 2 && stats.staleAmount >= 25000 && stats.staleDays === 15, JSON.stringify(stats));
});

test('laylak.top admin panel page: orders are found deep in the page data, or in its plain text when there is no table', async () => {
  const { paidOrdersIn, textRows, nextData, rawOrders } = await import('../server/laylak.js');
  const flight = '0:["$","div",null,{"children":["$","$L5",null,{"initial":{"rows":[{"id":"88f44c2b","orderNumber":"174032","customer":{"fullName":"Jorayev M","code":"TTT-102361"},"pricing":{"total":"$n35400"},"shipping":"AVIA"}]}}]}]';
  const html = `<html><body><script>self.__next_f.push([1,${JSON.stringify(flight + '\n')}])</script></body></html>`;
  const deep = paidOrdersIn({ data: nextData(html) }, true);
  assert.deepEqual(deep.orders.map((o) => [o.orderNo, o.clientCode, o.amount]), [['174032', 'TTT-102361', 35400]]);
  const divs = '<div class="row"><div><b>Albus</b></div><div>TTT-106514</div><div>Buyurtma &#8470; 118424</div><div>Avia</div><div>2</div><div>0.3 kg</div><div>35&nbsp;400 so\u02bbm</div></div>';
  assert.deepEqual(textRows(divs), [{ orderNo: '118424', clientCode: 'TTT-106514', amount: 35400, transport: 'Avia', weight: '0.3' }]);
  const unknown = paidOrdersIn({ data: [{ a: '999999', b: 'x' }] }, true);
  assert.equal(unknown.hint, 'a,b', 'the field names of what looked like an order are told, to fix the reading');
  // The real panel: publicOrderNo, displayNo "CU-TTT-…", customer.clientNum; a paid tab needs no sum.
  const panel = { data: [{ id: '7-caf', displayNo: 'CU-TTT-106514', publicOrderNo: '118424', sourceKind: 'native', customer: { customerId: 'dfb', clientNum: '106514' } }] };
  assert.deepEqual(paidOrdersIn(panel, true).orders.map((o) => [o.orderNo, o.clientCode, o.amount]), [['118424', 'TTT-106514', 0]]);
  assert.equal(paidOrdersIn(panel, false).orders.length, 0, 'without a sum it is read only on a paid tab');
  assert.deepEqual(paidOrdersIn(panel, false, true).unpaid.map((o) => [o.orderNo, o.amount]), [['118424', 0]], 'on the owed tab it is kept, for the table to give its sum');
  // The panel's operator ("laylak") is not the client; "shipping: AVIA" is the transport.
  const named = { data: [{ publicOrderNo: '118425', displayNo: 'CU-TTT-106515', user: { name: 'laylak' }, customer: { fullName: 'Karimova Gulnoza' }, shipping: 'AVIA', totalPrice: 57400 }] };
  assert.deepEqual(paidOrdersIn(named, true).orders.map((o) => [o.clientName, o.transport]), [['Karimova Gulnoza', 'Avia']]);
  const broken = '<html><script>self.__next_f.push([1,"14:T12,x \\"displayNo\\":\\"CU-TTT-106514\\",\\"publicOrderNo\\":\\"118424\\""])</script></html>';
  assert.deepEqual(rawOrders(broken), [{ orderNo: '118424', clientCode: 'TTT-106514', amount: 0 }]);
});

test('an order is corrected in Buyurtmalar; a paid one keeps its sum and client', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  owner.branch = 1; // earlier tests made more branches; new orders go to the first
  const made = (await owner.call('POST', '/orders', { clientCode: '480001', orderNo: '480001', amount: 10000, transport: 'Avia' })).body.order;
  const edited = await owner.call('PATCH', `/orders/${made.id}`, { clientCode: '480002', orderNo: '480009', amount: 15000, transport: 'Avto', weight: '2,5', places: 2, note: 'tuzatildi' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual([edited.body.order.client_code, edited.body.order.order_no, edited.body.order.amount, edited.body.order.weight, edited.body.order.note],
    ['480002', '480009', 15000, 2.5, 'tuzatildi']);
  assert.equal(edited.body.order.scan_code, made.scan_code);
  const other = (await owner.call('POST', '/orders', { clientCode: '480002', orderNo: '480010', amount: 1000 })).body.order;
  assert.equal((await owner.call('PATCH', `/orders/${other.id}`, { clientCode: '480002', orderNo: '480009', amount: 1000 })).status, 409, 'no second copy of an order');
  await owner.call('POST', `/orders/${made.id}/pay`, { method: 'cash' });
  assert.equal((await owner.call('PATCH', `/orders/${made.id}`, { clientCode: '480002', orderNo: '480009', amount: 20000 })).status, 409);
  assert.equal((await owner.call('PATCH', `/orders/${made.id}`, { clientCode: '480002', orderNo: '480009', amount: 15000, weight: 3 })).status, 200, 'details still change');
  const many = await owner.call('GET', '/orders', undefined, { limit: '400' });
  assert.equal(many.status, 200);
});

test('bookmark from the admin panel: "N kun" gives each order its day, the tab says paid or not, kassa orders are put right', async () => {
  const { parseOrderText, panelTab, daysAgoDate } = await import('../src/lib/orderImport.js');
  assert.equal(daysAgoDate(3, '2026-12-09'), '2026-12-06');
  assert.equal(daysAgoDate(10, '2026-03-05'), '2026-02-23');
  const raw = '#laylak-tab=paid\nAlbus\nTTT-593711\nBuyurtma № 593711\nAvia\n2\n0.3 kg\n35 400 soʻm\n3 kun\nUmirova Zebo TTT-593712 Buyurtma № 593712 Avia 4 2.1 kg 90 000 soʻm 0 kun Naqd';
  const from = panelTab(raw);
  assert.equal(from.tab, 'paid');
  const rows = parseOrderText(from.text);
  const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
  assert.deepEqual(rows.map((r) => [r.clientCode, r.orderNo, r.amount, r.receivedAt]),
    [['TTT-593711', '593711', 35400, daysAgoDate(3, today)], ['TTT-593712', '593712', 90000, today]]);
  assert.equal(panelTab('TTT-1').tab, '');

  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  owner.branch = 1;
  // One of them is in the kassa already, with today's date and unpaid.
  await owner.call('POST', '/orders', { clientCode: '593711', orderNo: '593711', amount: 35400 });
  const dry = await owner.call('POST', '/orders/import', { rows, site: true, tab: 'paid', dryRun: true });
  assert.deepEqual([dry.body.adding, dry.body.marking, dry.body.redate, dry.body.prepaid], [1, 1, 1, 1], JSON.stringify(dry.body));
  const done = await owner.call('POST', '/orders/import', { rows, site: true, tab: 'paid' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const list = (await owner.call('GET', '/orders', undefined, { q: '59371' })).body.items;
  const by = (no: string) => list.find((o: any) => o.order_no === no);
  assert.equal(by('593711').received_at, daysAgoDate(3, today));
  assert.ok(by('593711').prepaid_at && by('593711').prepaid_by_name === 'laylak.top', 'site-paid: money comes at hand-over');
  assert.equal(by('593712').prepaid_by_name, 'laylak.top');
  // Later the panel shows it under "Toʻlov kutilmoqda": the laylak.top mark comes off.
  const back = await owner.call('POST', '/orders/import', { rows: [rows[0]], site: true, tab: 'unpaid' });
  assert.equal(back.body.unmark, 1);
  assert.equal((await owner.call('GET', '/orders', undefined, { q: '593711' })).body.items[0].prepaid_at, null);
});

test('"Mijozga berish": a client ID shows that client\'s trips in the warehouse, owed and paid, and hands them over', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  owner.branch = 1;
  const rows = [
    { clientCode: 'SSS-108801', orderNo: '880101', transport: 'Avia', amount: 11000 },
    { clientCode: '108801', orderNo: '880102', transport: 'Avto', amount: 22000 },
    { clientCode: 'SSS-108801', orderNo: '880103', transport: 'Avto', amount: 33000 },
    { clientCode: 'SSS-1088012', orderNo: '880104', transport: 'Avto', amount: 44000 },
  ];
  const imp = await owner.call('POST', '/orders/import', { rows });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  const ids = imp.body.orders.map((o: any) => o.id);
  // One is marked paid in the admin panel, one is written on a kassa payment without being linked.
  assert.equal((await owner.call('POST', `/orders/${ids[0]}/prepaid`, { prepaid: true })).status, 200);
  const { query: q } = await import('../server/db.js');
  await q(`INSERT INTO clients (code) VALUES ('108801') ON CONFLICT DO NOTHING`);
  await q(`INSERT INTO payments (client_code, amount, method, paid_at, created_by_name, order_nos) VALUES ('108801', 22000, 'cash', NOW(), 'Admin', ARRAY['880102'])`);
  const res = await owner.call('GET', '/orders/client/sss-108801');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.code, '108801');
  const got = res.body.items.map((o: any) => o.order_no).sort();
  assert.deepEqual(got, ['880101', '880102', '880103'], 'another client with a longer ID is not mixed in');
  const owed = res.body.items.filter((o: any) => !o.payment_id && !o.prepaid_at && !o.noted_paid_at).map((o: any) => o.order_no);
  assert.ok(owed.includes('880103'));
  assert.ok(!owed.includes('880101'));
  assert.ok(!owed.includes('880102'), 'written on a kassa payment');
  // Handing two over leaves one in the warehouse.
  const pick = res.body.items.filter((o: any) => o.order_no !== '880103').map((o: any) => o.id);
  assert.equal((await owner.call('POST', '/orders/issue', { ids: pick })).body.issued, 2);
  const after = await owner.call('GET', '/orders/client/108801');
  assert.deepEqual(after.body.items.map((o: any) => o.order_no), ['880103']);
  assert.equal(after.body.issued.n, 2);
  assert.equal((await owner.call('GET', '/orders/client/ab')).status, 400);
});

test('the owner takes every order off at once, kassa-paid ones stay, and the same list loads again', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  owner.branch = 1;
  const rows = [{ clientCode: 'SSS-109901', orderNo: '990101', transport: 'Avia', amount: 5000 }, { clientCode: '109902', orderNo: '990102', transport: 'Avto', amount: 7000 }];
  assert.equal((await owner.call('POST', '/orders/import', { rows })).status, 200);
  owner.branch = 0;
  const dry = await owner.call('POST', '/orders/delete-all', { dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.ok(dry.body.deleting >= 2);
  assert.equal((await owner.call('POST', '/orders/delete-all', { confirm: 'yoq' })).status, 400);
  const paidBefore = (await owner.call('GET', '/orders', undefined, { pay: 'paid' })).body.items.filter((o: any) => o.payment_id).length;
  const res = await owner.call('POST', '/orders/delete-all', { confirm: 'ochirish' });
  assert.equal(res.body.deleted, dry.body.deleting);
  const left = (await owner.call('GET', '/orders')).body.items;
  assert.equal(left.length, dry.body.kept);
  assert.ok(left.every((o: any) => o.payment_id), 'only orders paid in the kassa stay');
  assert.equal(left.length, paidBefore);
  owner.branch = 1;
  const again = await owner.call('POST', '/orders/import', { rows });
  assert.equal(again.body.adding, 2, 'deleted orders load again');
  // With "toʻlanganlarini ham": the kassa-paid ones go too, their payments stay.
  owner.branch = 0;
  const all = await owner.call('POST', '/orders/delete-all', { dryRun: true, withPaid: true });
  assert.equal(all.body.kept, 0);
  assert.ok(all.body.linked > 0);
  const paysBefore = (await owner.call('GET', '/payments', undefined, { limit: '500' })).body.total;
  assert.equal((await owner.call('POST', '/orders/delete-all', { confirm: 'OCHIRISH', withPaid: true })).body.deleted, all.body.deleting);
  assert.equal((await owner.call('GET', '/orders')).body.total, 0);
  assert.equal((await owner.call('GET', '/payments', undefined, { limit: '500' })).body.total, paysBefore, 'payments untouched');
  // Only the owner.
  const worker = new Client();
  await worker.call('POST', '/auth/login', { username: 'kassir1', password: 'password123' });
  assert.notEqual((await worker.call('POST', '/orders/delete-all', { dryRun: true })).status, 200);
});

test('"Turib qolgan" rows from the bookmark: digits-only client, per-row paid mark', async () => {
  const { parseOrderText, panelTab } = await import('../src/lib/orderImport.js');
  const t = panelTab('#laylak-tab=stale\nBerdimurodova Umida TTT-101294 Buyurtma № 407564 Avto 1 32 800 so‘m 15 kun\nRaximova Gulzoda TTT-104701 Buyurtma № 667136 Avia 1 35 400 so‘m 17 kun [TOLANGAN]');
  assert.equal(t.tab, 'stale');
  const rows = parseOrderText(t.text);
  assert.deepEqual(rows.map((r) => [r.clientCode, r.orderNo, r.amount, Boolean(r.paid)]), [['TTT-101294', '407564', 32800, false], ['TTT-104701', '667136', 35400, true]]);
});

test('"Toʻlov kiritish": ticked warehouse trips are paid and handed over with the payment; laylak.top ones come in as card that day', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  owner.branch = 1;
  const rows = [
    { clientCode: 'SSS-107701', orderNo: '770101', transport: 'Avia', amount: 15000 },
    { clientCode: '107701', orderNo: '', transport: 'Avto', amount: 25000 },
    { clientCode: '107701', orderNo: '770103', transport: 'Avto', amount: 40000 },
    { clientCode: '107701', orderNo: '770104', transport: 'Avto', amount: 9000 },
  ];
  const imp = await owner.call('POST', '/orders/import', { rows });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  const byNo = (list: any[], no: string) => list.find((o: any) => (o.order_no || '') === no);
  const site = byNo(imp.body.orders, '770103');
  // Paid on laylak.top: marked only.
  const { query: q } = await import('../server/db.js');
  await q(`UPDATE orders SET prepaid_at = NOW(), prepaid_by_name = 'laylak.top' WHERE id = $1`, [site.id]);
  const stats = (await owner.call('GET', '/orders/stats')).body;
  assert.ok(stats.stockPaid >= 1 && stats.sitePaid >= 1 && stats.sitePaidAmount >= 40000, JSON.stringify(stats));
  const list = (await owner.call('GET', '/orders/client/107701')).body.items;
  assert.equal(list.length, 4);
  const owed = [byNo(list, '770101'), byNo(list, '')];
  // Order numbers required: a ticked trip without one is still fine, it is tied by the order itself.
  await owner.call('PUT', '/entry', { entry: { photoRequired: false, orderNosRequired: true } });
  const before = (await owner.call('GET', '/payments', undefined, { limit: '500' })).body.total;
  const pay = await owner.call('POST', '/payments', {
    clientCode: '107701', amount: 40000, method: 'cash', trips: 2, orderNos: ['770101'],
    orderIds: owed.map((o: any) => o.id), handOver: [...owed.map((o: any) => o.id), site.id],
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  assert.equal(pay.body.handedOver, 3);
  assert.equal(pay.body.sitePaid, 40000);
  const after = (await owner.call('GET', '/orders/client/107701')).body.items;
  assert.deepEqual(after.map((o: any) => o.order_no), ['770104'], 'the unticked one stays in the warehouse');
  const pays = (await owner.call('GET', '/payments', undefined, { limit: '500' })).body;
  assert.equal(Number(pays.total), Number(before) + 80000, 'the cash payment and the laylak.top card payment');
  assert.equal(Number(pays.card) >= 40000, true);
  const issued = (await owner.call('GET', '/orders', undefined, { q: '107701', place: 'issued' })).body.items;
  assert.equal(issued.length, 3);
  assert.ok(issued.every((o: any) => o.payment_id), 'each handed-over trip has its payment');
  await owner.call('PUT', '/entry', { entry: { photoRequired: false, orderNosRequired: false } });
});

test('Reyslar jadvali: the owner keeps the trips list; it reads like the pinned message, Avto first', async () => {
  const owner = new Client();
  await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
  const rows = [
    { transport: 'Avia', sent: '2026-12-08', arrive: '2026-12-13', arrived: false },
    { transport: 'Avto', sent: '2026-11-22', arrive: '2026-12-14', arrived: false },
    { transport: 'Avto', sent: '2026-11-18', arrive: null, arrived: true },
    { transport: 'Avto', sent: '2026-12-04', arrive: null, arrived: false },
  ];
  const put = await owner.call('PUT', '/trips/schedule', { rows, time: '09:00' });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.deepEqual(put.body.lines, [
    'Avto 18.11 - keldi ✅', 'Avto 22.11 - kelish kuni 14.12', 'Avto 04.12 - kelish kuni aniq emas', 'Avia 08.12 - kelish kuni 13.12',
  ]);
  const got = (await owner.call('GET', '/trips/schedule')).body;
  assert.equal(got.rows.length, 4);
  assert.equal(got.time, '09:00');
  assert.ok(got.rows.every((r: any) => r.id), 'each row keeps an id');
  const bad = await owner.call('PUT', '/trips/schedule', { rows: [{ transport: 'Avto', sent: '2026-12-10', arrive: '2026-12-01' }] });
  assert.equal(bad.status, 400);
  assert.equal((await owner.call('PUT', '/trips/schedule', { rows: [], time: '25:00' })).status, 400);
  const w = new Client();
  assert.equal((await w.call('GET', '/trips/schedule')).status, 401);
  await owner.call('PUT', '/trips/schedule', { rows: [] });
});

test('laylak.top: the kassa warehouse follows the site — its days, its “Turib qolgan”, and what it no longer shows leaves', async () => {
  const { createServer } = await import('node:http');
  const row = (code: string, no: string, sum: string, days: number) =>
    `<tr><td><b>Mijoz ${no}</b></td><td>${code}</td><td>Buyurtma № ${no}</td><td>Avto</td><td>1</td><td>2 kg</td><td>${sum} soʻm</td><td>${days} kun</td></tr>`;
  const table = (rows: string) => `<html><body><table><tbody>${rows}</tbody></table></body></html>`;
  let owed = row('TTT-106911', '691002', '30 000', 3) + row('TTT-106912', '691003', '40 000', 5);
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    const path = (req.url || '').split('?')[0];
    res.end(path === '/paid' ? table(row('TTT-106910', '691001', '20 000', 2))
      : path === '/owed' ? table(owed)
        : path === '/stale' ? table(row('TTT-106913', '691004', '50 000', 14)) : table(''));
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.LAYLAK_ORDERS_URL = `${base}/paid`;
  process.env.LAYLAK_UNPAID_URL = `${base}/owed`;
  process.env.LAYLAK_STALE_URL = `${base}/stale`;
  process.env.LAYLAK_PAID_TABS = '1';
  try {
    const owner = new Client();
    await owner.call('POST', '/auth/login', { username: 'admin', password: 'password123' });
    const r = await owner.call('POST', '/laylak/reload', { confirm: 'OCHIRISH' });
    assert.equal(r.body.status.ok, true, r.body.status.error);
    const nos = async (age: string) => (await owner.call('GET', '/orders', undefined, { age, limit: '500' })).body.items.map((o: any) => o.order_no);
    // 14 days on the site's "Turib qolgan": it is in the kassa's too, though the kassa's own count starts at 15.
    assert.ok((await nos('stale')).includes('691004'));
    assert.ok(!(await nos('fresh')).includes('691004'));
    assert.ok((await nos('fresh')).includes('691002'));

    // A wrong day here takes the site's; an order the site no longer shows leaves the kassa.
    await query(`UPDATE orders SET received_at = '2020-01-01' WHERE order_no = '691002'`);
    owed = row('TTT-106911', '691002', '30 000', 3);
    await query(`UPDATE app_meta SET updated_at = NOW() - interval '1 hour' WHERE key = 'laylak_claim'`);
    const again = await owner.call('POST', '/laylak/run');
    assert.equal(again.body.status.ok, true, again.body.status.error);
    assert.equal(again.body.status.removed, 1);
    assert.ok(again.body.status.redated >= 1);
    const find = async (no: string) => (await owner.call('GET', '/orders', undefined, { q: no })).body.items[0];
    assert.equal(await find('691003'), undefined);
    assert.equal(String((await find('691002')).received_at).slice(0, 10) === '2020-01-01', false, 'the site’s day is taken');
    assert.ok((await nos('fresh')).includes('691002'));
  } finally {
    for (const k of ['LAYLAK_ORDERS_URL', 'LAYLAK_UNPAID_URL', 'LAYLAK_STALE_URL', 'LAYLAK_PAID_TABS']) delete process.env[k];
    server.close();
  }
});

// laylak.top: the orders paid on the site are brought into the kassa every 10 minutes.
// The site's own address, key or login live only in the server's environment (Vercel → Settings →
// Environment Variables), never in the code or the database:
//   LAYLAK_ORDERS_URL   the JSON list of orders (the request the admin panel itself makes)
//   LAYLAK_TOKEN        sent as "Authorization: Bearer …" (optional)
//   LAYLAK_COOKIE       sent as the Cookie header (optional)
//   LAYLAK_USERNAME, LAYLAK_PASSWORD   log in first (POST /api/auth/login on the same site, or LAYLAK_LOGIN_URL);
//                       the session cookie it answers with is sent with the list (optional)
//   LAYLAK_PUSH_KEY     lets laylak.top send paid orders itself to POST /api/laylak/push (optional)
// The list's shape is not fixed: each order is read by the names its fields usually carry.

export interface PaidOrder {
  orderNo: string;
  clientCode: string;
  clientName: string;
  phone: string;
  amount: number;
  paidAt: string | null;
  transport: string;
  weight: number | null;
  places: number | null;
  /** Days since it reached the warehouse ("3 kun" in the admin panel), when the site says. */
  days?: number | null;
}

const ORDER_NO_RE = /^\d{6}$/;
const CLIENT_RE = /^[A-Z]{1,6}-?\d{3,}$/i;

/** Every field of an object, nested ones as "client.code", names in lower case. */
function flatten(obj: Record<string, unknown>, prefix = '', out: Map<string, unknown> = new Map(), depth = 0) {
  for (const [k, v] of Object.entries(obj)) {
    const key = (prefix ? `${prefix}.${k}` : k).toLowerCase();
    if (v && typeof v === 'object' && !Array.isArray(v) && depth < 2) flatten(v as Record<string, unknown>, key, out, depth + 1);
    else out.set(key, v);
  }
  return out;
}

const last = (key: string) => key.split('.').pop()!;
function pick(f: Map<string, unknown>, test: (key: string, value: unknown) => boolean) {
  for (const [k, v] of f) if (v !== null && v !== undefined && v !== '' && test(k, v)) return v;
  return undefined;
}
const num = (v: unknown) => {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return NaN;
  // React Server Components write big numbers as "$n123".
  const s = v.replace(/^\$n/, '').replace(/\s|so['ʻ’`]?m|сум|uzs/gi, '').replace(',', '.');
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
};

/** Whether the order says it is paid; null when it does not say. */
export function paidState(f: Map<string, unknown>): boolean | null {
  let said: boolean | null = null;
  for (const [k, v] of f) {
    const name = last(k);
    if (/^(is_?paid|paid|payed|is_?payed|tolangan|oplachen)$/.test(name)) {
      if (typeof v === 'boolean') return v;
      if (v === 1 || v === '1' || /^(true|yes|ha)$/i.test(String(v))) return true;
      if (v === 0 || v === '0' || /^(false|no|yoq|yo'q)$/i.test(String(v))) said = false;
    }
    if (/^(paid_?at|payment_?date|paid_?date|payed_?at)$/.test(name) && v) return true;
    if (/(payment|pay|tolov|oplata).*(status|state)|^(status|state|payment)$/.test(name) && typeof v === 'string') {
      const s = v.toLowerCase();
      if (/unpaid|not.?paid|no.?paid|pending|waiting|kutil|to['ʻ’`]?lanmagan|не\s?оплач|ожида|cancel|bekor|fail|refund/.test(s)) said = false;
      else if (/paid|payed|success|succeeded|complete|confirmed|to['ʻ’`]?langan|оплач|done/.test(s)) return true;
    }
  }
  return said;
}

/** One order from the site's list, or null when it has no six-digit order number or no sum. */
export function readSiteOrder(raw: unknown, noSumOk = false): (PaidOrder & { paid: boolean | null }) | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const f = flatten(raw as Record<string, unknown>);
  const asNo = (v: unknown) => String(v ?? '').replace(/[\s#№]/g, '');
  const orderNo = asNo(pick(f, (k, v) => /order|zakaz|buyurtma|number|^no$|^num$/.test(last(k)) && !/client|user|customer/.test(k) && ORDER_NO_RE.test(asNo(v)))
    ?? pick(f, (k, v) => /^(id|code|order\.id)$/.test(k) && ORDER_NO_RE.test(asNo(v))));
  if (!orderNo) return null;
  const clientRaw = pick(f, (k, v) => /client|user|customer|mijoz|code|login|account/.test(k) && CLIENT_RE.test(String(v).trim()))
    ?? pick(f, (_k, v) => typeof v === 'string' && CLIENT_RE.test(v.trim()) && !ORDER_NO_RE.test(v.trim()));
  // The admin panel: displayNo "CU-TTT-106514" carries the client code, customer.clientNum its digits.
  const display = String(pick(f, (k, v) => /display/.test(last(k)) && /[A-Z]{1,6}-\d{3,}/i.test(String(v))) ?? '').match(/([A-Z]{1,6}-\d{3,})$/i)?.[1];
  const clientNum = pick(f, (k, v) => /client_?num|client_?code|customer_?code/.test(last(k)) && /^\d{3,}$/.test(String(v).trim()));
  const clientCode = String(clientRaw ?? display ?? clientNum ?? '').trim().toUpperCase();
  const amountRaw = pick(f, (k, v) => /^(total_?(price|amount|sum|cost)?|amount|price|sum|summa|narx|cost|to_?pay|payment_?amount|paid_?amount|final_?price)$/.test(last(k)) && num(v) > 0)
    ?? pick(f, (k, v) => /price|amount|sum|total|cost|narx|to_?pay/.test(last(k)) && !/weight|count|qty|places|id$/.test(last(k)) && num(v) > 0);
  const amount = Math.round(num(amountRaw));
  if (!Number.isFinite(amount) || amount <= 0) { if (!noSumOk) return null; }
  // The client's own name; the panel's operator ("user", "createdBy", the site's own name "laylak") is not the client.
  const isName = (k: string, v: unknown) => typeof v === 'string' && v.trim().length > 1 && !/^laylak/i.test(v.trim())
    && !/product|item|city|branch|operator|manager|admin|created|updated|courier|driver|warehouse|source|site|shop|store/.test(k);
  const name = pick(f, (k, v) => isName(k, v) && /(customer|client|mijoz|recipient|receiver|buyer)[._]?(full_?name|fio|name)|^(client|customer)_?name$/.test(k))
    ?? pick(f, (k, v) => isName(k, v) && /(full_?name|fio|^name$|first_?name)/.test(k) && !/user/.test(k));
  const phone = pick(f, (k, v) => /phone|tel/.test(last(k)) && /\d{7,}/.test(String(v).replace(/\D/g, '')));
  const paidAtRaw = pick(f, (k, v) => /^(paid_?at|payment_?date|paid_?date|payed_?at)$/.test(last(k)) && Number.isFinite(Date.parse(String(v))));
  const weight = num(pick(f, (k) => /weight|vazn|kg/.test(last(k))));
  const places = num(pick(f, (k) => /places|quantity|qty|count|joy/.test(last(k))));
  const TRANSPORT_RE = /\b(avia|aviya|avto|air|auto|truck|plane|road)\b|^(avia|avto)/i;
  const transport = String(pick(f, (k, v) => /transport|delivery|shipping|shipment|method|mode|type|kind|service|usul|cargo/.test(last(k)) && typeof v === 'string' && TRANSPORT_RE.test(v)) ?? '');
  const daysRaw = num(pick(f, (k) => /^(days|kun|days_?in_?(stock|warehouse)|stock_?days|warehouse_?days)$/.test(last(k))));
  return {
    days: Number.isInteger(daysRaw) && daysRaw >= 0 && daysRaw < 3650 ? daysRaw : null,
    orderNo, clientCode, amount: Number.isFinite(amount) && amount > 0 ? amount : 0, paid: paidState(f),
    clientName: typeof name === 'string' ? name.trim().slice(0, 80) : '',
    phone: phone ? String(phone).slice(0, 30) : '',
    paidAt: paidAtRaw ? new Date(Date.parse(String(paidAtRaw))).toISOString() : null,
    transport: /avia|aviya|air|plane/i.test(transport) ? 'Avia' : /avto|auto|truck|road/i.test(transport) ? 'Avto' : '',
    weight: Number.isFinite(weight) && weight > 0 && weight < 100000 ? weight : null,
    places: Number.isInteger(places) && places >= 1 && places <= 1000 ? places : null,
  };
}

/** The biggest list of objects anywhere in the answer: that is the orders. */
export function findList(body: unknown): unknown[] {
  let best: unknown[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 4 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      if (v.filter((x) => x && typeof x === 'object' && !Array.isArray(x)).length > best.length) best = v;
      return;
    }
    for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(body, 0);
  return best;
}

/** The paid orders in a list; an order that does not say whether it is paid counts as paid only when assumePaid. */
export function paidOrdersIn(body: unknown, assumePaid = false, assumeUnpaid = false): { orders: PaidOrder[]; unpaid: PaidOrder[]; seen: number; read: number; hint?: string } {
  const list = findList(body);
  const orders: PaidOrder[] = [];
  const unpaid: PaidOrder[] = [];
  const done = new Set<string>();
  let read = 0;
  let hint: string | undefined;
  // Every object anywhere in the answer is tried: a page's data keeps its orders wherever its components put them.
  const walk = (v: unknown, depth: number) => {
    if (!v || typeof v !== 'object' || depth > 14) return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    // On the panel's paid tabs the order number alone is enough to mark it; the sum may be missing.
    const o = readSiteOrder(v, assumePaid || assumeUnpaid);
    if (o && !done.has(o.orderNo)) {
      done.add(o.orderNo);
      read += 1;
      const { paid: _paid, ...rest } = o;
      if (o.paid === true || (o.paid === null && assumePaid)) orders.push(rest);
      // On "Toʻlov kutilmoqda" every order is still owed; elsewhere only one that says so. It needs its sum.
      // An owed order needs its sum; on the owed tab one without it is kept so the page's table can give it.
      else if ((o.paid === false || (o.paid === null && assumeUnpaid)) && (rest.amount > 0 || assumeUnpaid)) unpaid.push(rest);
    } else if (!o && !hint && Object.values(v).some((x) => /^\d{6}$/.test(String(x ?? '')))) {
      // Field names only (no values) of something that looks like an order, to see why it was not read.
      hint = Object.keys(v).slice(0, 25).join(',');
    }
    for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(body, 0);
  return { orders, unpaid, seen: Math.max(list.length, read), read, hint };
}

/** From a page's plain text: "TTT-102361 … Buyurtma № 174032 … 35 400 soʻm", for a list drawn without a table. */
export function textRows(html: string): Array<Record<string, unknown>> {
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' | ')
    .replace(/&nbsp;/g, ' ').replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const out: Array<Record<string, unknown>> = [];
  const re = /([A-Z]{1,6}-\d{3,})[\s|]*(?:Buyurtma\s*)?№\s*(\d{6})([\s\S]{0,240}?)(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d{4,})\s*so['ʻ’`]?m(?:[\s|]*(\d{1,4})\s*kun\b)?/gi;
  for (const m of text.matchAll(re)) {
    const between = m[3];
    const weight = between.match(/(\d+(?:[.,]\d+)?)\s*kg\b/i)?.[1];
    out.push({
      orderNo: m[2], clientCode: m[1], amount: Number(m[4].replace(/\D/g, '')),
      transport: /avia/i.test(between) ? 'Avia' : /avto/i.test(between) ? 'Avto' : '', weight: weight ? weight.replace(',', '.') : undefined,
      ...(m[5] != null ? { days: Number(m[5]) } : {}),
    });
  }
  return out;
}

/** Orders written in a page's data that JSON could not read: every "publicOrderNo":"118424" with the fields beside it. */
export function rawOrders(html: string): Array<Record<string, unknown>> {
  const text = html.replace(/\\+"/g, '"');
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/"(?:publicOrderNo|orderNo|order_no)":"?(\d{6})\b/g)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    const near = text.slice(Math.max(0, m.index! - 600), m.index! + 1500);
    const field = (re: RegExp) => near.match(re)?.[1];
    out.push({
      orderNo: m[1],
      clientCode: field(/"displayNo":"(?:[A-Z]+-)?([A-Z]{1,6}-\d{3,})"/i) ?? field(/"clientNum":"?(\d{3,})/) ?? '',
      amount: Number(field(/"(?:totalPrice|totalAmount|amount|price|sum|total|toPay)":"?\$?n?(\d+)/i) ?? 0),
    });
  }
  return out;
}

/** With only the login and password set: the admin panel's Tekshiruvda and Omborda tabs, where every order is paid. */
const PANEL_PAID_TABS = ['https://admin.laylak.top/orders?tab=review', 'https://admin.laylak.top/orders?tab=warehouse'];
/** "Toʻlov kutilmoqda": orders that reached the warehouse and are still owed. */
const PANEL_UNPAID_TAB = 'https://admin.laylak.top/orders';
/** "Turib qolgan": 15 days and more in the warehouse, paid or not (its own page, not a ?tab= link). */
const PANEL_STALE_TAB = 'https://admin.laylak.top/orders/turib-qolgan';
const panelOnly = () => !process.env.LAYLAK_ORDERS_URL && Boolean(process.env.LAYLAK_USERNAME && process.env.LAYLAK_PASSWORD);

export function siteConfigured() {
  return Boolean(process.env.LAYLAK_ORDERS_URL) || panelOnly();
}

/** The data inside a Next.js page or RSC answer: every JSON value its lines carry ("5:[…]", self.__next_f.push). */
export function nextData(text: string): unknown[] {
  let body = text;
  if (/<html|__next_f/i.test(text)) {
    const parts: string[] = [];
    for (const m of text.matchAll(/self\.__next_f\.push\(\[1,\s*("(?:[^"\\]|\\.)*")\]\)/g)) {
      try { parts.push(JSON.parse(m[1])); } catch { /* not a string */ }
    }
    body = parts.join('');
  }
  const out: unknown[] = [];
  for (const line of body.split('\n')) {
    const m = line.match(/^[0-9a-z]+:(.*)$/i);
    const raw = (m ? m[1] : line).replace(/^[A-Z](?=[[{])/, '');
    if (!/^[[{]/.test(raw)) continue;
    try { out.push(JSON.parse(raw)); } catch { /* a piece that is not JSON */ }
  }
  return out;
}

/** Headers an ordinary Chrome sends, so the panel does not take the kassa for a bot. */
const BROWSER: Record<string, string> = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  'accept-language': 'uz-UZ,uz;q=0.9,ru;q=0.8,en;q=0.7',
};

async function getData(url: string, init: RequestInit) {
  const res = await fetch(url, { ...init, headers: { ...BROWSER, referer: `${new URL(url).origin}/`, ...(init.headers as Record<string, string>) }, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
  if (res.status >= 300 && res.status < 400) throw new Error('laylak.top kirishni soʻradi (login yoki parol notoʻgʻri boʻlishi mumkin)');
  const text = await res.text();
  if (!res.ok) throw new Error(`laylak.top ${res.status}: ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch { /* a page, not JSON */ }
  const data = nextData(text);
  const table = tableRows(text);
  const rows = table.length ? table : textRows(text).length ? textRows(text) : rawOrders(text);
  if (!data.length && !rows.length && !/<html/i.test(text)) throw new Error('laylak.top maʼlumot qaytarmadi (manzil notoʻgʻri boʻlishi mumkin)');
  const title = (text.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim().slice(0, 60);
  const loginPage = /type=["']?password|name=["']?password|\bParol\b/i.test(text);
  const apis = [...new Set(text.match(/\/api\/[a-z0-9_\-/]+/gi) || [])].filter((a) => !/\/api\/auth\//i.test(a)).slice(0, 5);
  // The page's own links to other pages ("?page=3"): which name the panel uses, and the last page it offers.
  const pageLinks = [...text.matchAll(/[?&](?:amp;)?(page|p|pg)=(\d{1,3})\b/g)];
  const pageParam = pageLinks[0]?.[1] || 'page';
  const lastPage = pageLinks.reduce((n, m) => Math.max(n, Number(m[2])), 0);
  // The panel's tabs ("?tab=review"), to find "Turib qolgan" whatever the panel calls it.
  const tabs = [...new Set([...text.matchAll(/[?&](?:amp;)?tab=([a-z0-9_-]{2,30})/gi)].map((m) => m[1]))];
  // "Turib qolgan" may be a link of another kind ("/orders/stale", "?status=…"): the address just before its label,
  // when no other tab's label stands between them.
  let staleHref: string | undefined;
  for (const m of text.matchAll(/Turib\s*qolgan/gi)) {
    const before = text.slice(Math.max(0, (m.index || 0) - 600), m.index);
    const hrefs = [...before.matchAll(/href=\\?"([^"\\]+)\\?"|"href":"([^"]+)"/g)];
    const h = hrefs.pop();
    if (!h || /^(#|javascript:)/i.test(h[1] || h[2])) continue;
    const between = before.slice((h.index || 0) + h[0].length);
    if (/Yakunlandi|Yetkazilmoqda|Omborda|Tekshiruvda|kutilmoqda|Kassa/i.test(between)) continue;
    staleHref = (h[1] || h[2]).replace(/&amp;/g, '&');
    break;
  }
  const links = [...new Set([...text.matchAll(/href=\\?"([^"\\]*orders[^"\\]*)\\?"|"href":"([^"]*orders[^"]*)"/g)].map((m) => (m[1] || m[2]).replace(/&amp;/g, '&')))].slice(0, 12);
  return { next: null, pageParam, lastPage, tabs, staleHref, links, data, rows, size: text.length, marks: (text.match(/Buyurtma\s*(?:&#8470;|№)/g) || []).length, title, loginPage, apis };
}

/** Logs in like the admin panel does (POST /api/auth/login {login, password, remember}); the session comes back as cookies. */
async function login(): Promise<{ token?: string; cookie?: string } | null> {
  const u = process.env.LAYLAK_USERNAME, p = process.env.LAYLAK_PASSWORD;
  if (!u || !p) return null;
  const url = process.env.LAYLAK_LOGIN_URL || new URL('/api/auth/login', process.env.LAYLAK_ORDERS_URL?.split(/[\s,]+/)[0] || PANEL_PAID_TABS[0]).toString();
  const origin = new URL(url).origin;
  const res = await fetch(url, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20_000),
    // The panel checks that the request comes from its own login page, as a browser's does.
    headers: { ...BROWSER, 'content-type': 'application/json', accept: 'application/json, text/plain, */*', origin, referer: `${origin}/login` },
    body: JSON.stringify({ login: u, password: p, remember: true }),
  });
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401) throw new Error('laylak.top: login yoki parol notoʻgʻri');
    // What the site said, without any markup, so the reason (a block, a check) can be read on the Buyurtmalar page.
    const said = text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    const server = [res.headers.get('server'), res.headers.get('cf-ray') ? 'cloudflare' : ''].filter(Boolean).join(', ');
    throw new Error(`laylak.top kirish ${res.status}${server ? ` (${server})` : ''}${said ? `: ${said}` : ''}`);
  }
  const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).filter(Boolean).join('; ');
  let token: string | undefined;
  try {
    const f = flatten(JSON.parse(text) || {});
    const t = pick(f, (k, v) => typeof v === 'string' && /(^|\.)(access_?token|token|jwt)$/.test(k));
    if (t) token = String(t);
  } catch { /* not JSON */ }
  if (!cookie && !token) throw new Error('laylak.top: kirildi, lekin sessiya qaytmadi');
  return { token, cookie };
}

/**
 * The admin panel draws its table on the server (Next.js): a row reads "Ism · TTT-102361 · Buyurtma № 174032 ·
 * Avia · 2 · 0.3 kg · 35 400 soʻm …". Read from the page's own table when its data is not found as JSON.
 */
export function tableRows(html: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const m of html.matchAll(/<tr[\s>][\s\S]*?<\/tr>/gi)) {
    const cells = [...m[0].matchAll(/<td[\s>]([\s\S]*?)<\/td>/gi)].map((c) => c[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim());
    if (!cells.length) continue;
    const text = cells.join(' | ');
    const code = text.match(/\b([A-Z]{1,6}-\d{3,})\b/)?.[1];
    const no = text.match(/(?:Buyurtma\s*)?№\s*(\d{6})\b/)?.[1];
    const sum = text.match(/(\d{1,3}(?:[\s\u00a0\u202f]\d{3})+|\d{4,})\s*so['ʻ’`]?m/i)?.[1];
    // "Turib qolgan": the client by digits only and the order number without "№" ("472589 29.11.2026, 18:46 |
    // Ism 106442 · +998… | Avto | 15 | 1 | 24 600 soʻm"), and a paid one says "Toʻlangan" beside its number.
    if ((!code || !no) && sum) {
      const bare = cells[0]?.match(/^(\d{6})\b/)?.[1];
      const idIn = (c: string) => [...c.replace(/\+?998[\d\s]{9,}/g, ' ').matchAll(/(?:^|\s)(\d{5,7})(?=\s|·|$)/g)].map((m) => m[1]).find((d) => d !== bare);
      const whoAt = cells.findIndex((c, i) => i > 0 && Boolean(idIn(c)));
      const who = whoAt > 0 ? cells[whoAt] : '';
      const digits = idIn(who);
      if (!bare || !digits) continue;
      const plain = cells.slice(whoAt + 1).filter((c) => /^\d{1,4}$/.test(c));
      out.push({
        orderNo: bare, clientCode: `TTT-${digits}`, amount: Number(sum.replace(/\D/g, '')),
        clientName: who.split(new RegExp(`\\s*${digits}`))[0].replace(/^[.\s·]+|[.\s·]+$/g, '').slice(0, 80),
        transport: /avia/i.test(text) ? 'Avia' : /avto/i.test(text) ? 'Avto' : '',
        ...(plain[0] != null ? { days: Number(plain[0]) } : {}),
        ...(plain[1] != null && Number(plain[1]) >= 1 ? { places: Number(plain[1]) } : {}),
        ...(/to['ʻ’`]?langan/i.test(cells[0]) ? { paid: true } : {}),
      });
      continue;
    }
    if (!code || !no || !sum) continue;
    const weight = text.match(/(\d+(?:[.,]\d+)?)\s*kg\b/i)?.[1];
    const days = text.match(/(?:^|\|)\s*(\d{1,4})\s*kun\b/i)?.[1];
    const name = cells.find((c) => c && !c.includes(code) && !/№|so['ʻ’`]?m|kg\b|^\d+$|^—$/.test(c));
    out.push({
      orderNo: no, clientCode: code, amount: Number(sum.replace(/\D/g, '')),
      clientName: name || '', transport: /avia/i.test(text) ? 'Avia' : /avto/i.test(text) ? 'Avto' : '',
      weight: weight ? weight.replace(',', '.') : undefined,
      ...(days != null ? { days: Number(days) } : {}),
    });
  }
  return out;
}

/**
 * Reads the site's order lists, following "next" pages (at most 20 each). LAYLAK_ORDERS_URL may hold several
 * addresses (comma or space between). With LAYLAK_PAID_TABS=1 every order on those pages counts as paid:
 * the panel's Tekshiruvda / Omborda / Yetkazilmoqda tabs hold only orders whose payment has come.
 */
/** Names the panel may give "Turib qolgan", tried one by one (only on a check pressed by hand) when its page does not link it. */
const STALE_GUESSES = ['stale', 'stuck', 'overdue', 'aging', 'idle', 'long', 'old', 'late', 'delayed', 'expired', 'waiting', 'unclaimed', 'abandoned', 'stalled', 'dormant', 'turib', 'turib_qolgan', 'turibqolgan', 'pending_pickup', 'not_picked'];

export async function fetchSiteOrders(opts: { probe?: boolean; knownStale?: string } = {}): Promise<{ orders: PaidOrder[]; unpaid: PaidOrder[]; seen: number; read: number; hint?: string; owedRead: number; owedNoSum: number; owedHint?: string; pages?: number; staleTab?: string; staleUrl?: string; staleRead?: number; stalePaid?: number; tabs?: string; tried?: number; staleFailed?: boolean; complete?: boolean; staleNos?: string[] }> {
  const urls = panelOnly() ? PANEL_PAID_TABS : String(process.env.LAYLAK_ORDERS_URL || '').split(/[\s,]+/).filter(Boolean);
  // LAYLAK_UNPAID_URL: the panel's "Toʻlov kutilmoqda" list (with only login and password set, its own address).
  const unpaidUrls = panelOnly() ? [process.env.LAYLAK_UNPAID_URL || PANEL_UNPAID_TAB] : String(process.env.LAYLAK_UNPAID_URL || '').split(/[\s,]+/).filter(Boolean);
  if (!urls.length) throw new Error('laylak.top manzili sozlanmagan');
  const assumePaid = panelOnly() || process.env.LAYLAK_PAID_TABS === '1';
  const session = await login();
  const token = process.env.LAYLAK_TOKEN || session?.token;
  const headers: Record<string, string> = { accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8' };
  if (token) headers.authorization = /^(bearer|token|basic)\s/i.test(token) ? token : `Bearer ${token}`;
  const cookie = [process.env.LAYLAK_COOKIE, session?.cookie].filter(Boolean).join('; ');
  if (cookie) headers.cookie = cookie;
  const all = { orders: [] as PaidOrder[], unpaid: [] as PaidOrder[], seen: 0, read: 0, hint: undefined as string | undefined, owedRead: 0, owedNoSum: 0, owedHint: undefined as string | undefined };
  type List = { url: string; unpaidTab: boolean; staleTab?: boolean };
  const lists: List[] = [...urls.map((url) => ({ url, unpaidTab: false })), ...unpaidUrls.map((url) => ({ url, unpaidTab: true }))];
  // "Turib qolgan" (15 days and more, paid or not): LAYLAK_STALE_URL, or the panel's own tab of that kind.
  const staleEnv = String(process.env.LAYLAK_STALE_URL || '').trim();
  const known = staleEnv || opts.knownStale || (panelOnly() ? PANEL_STALE_TAB : '');
  if (known) lists.push({ url: known, unpaidTab: false, staleTab: true });
  let staleTab: string | undefined = staleEnv ? 'LAYLAK_STALE_URL' : known ? (new URL(known).pathname + new URL(known).search).slice(0, 60) : undefined;
  let staleUrl: string | undefined = known || undefined;
  let staleRead = 0, stalePaid = 0, tried = 0, probed = false, staleFailed = false, capped = false;
  const staleNos: string[] = [];
  const tabsSeen = new Set<string>();
  const knownNos = new Set<string>();
  const addStale = (u: string, name: string) => { staleTab = name; staleUrl = u; lists.push({ url: u, unpaidTab: false, staleTab: true }); };
  // Every page of every tab, but within the server's time: at most 60 pages and about 4 minutes in all.
  const started = Date.now();
  let pagesRead = 0;
  for (let li = 0; li < lists.length; li += 1) {
    const { url, unpaidTab, staleTab: mixed } = lists[li];
    let next: string | null = url;
    const seenHere = new Set<string>();
    for (let page = 0; next && page < 30 && pagesRead < 60 && Date.now() - started < 240_000; page += 1) {
      pagesRead += 1;
      // A "Turib qolgan" address that no longer answers is dropped (and looked for again); it never stops the rest.
      const body: any = await getData(next, { headers }).catch((e) => { if (mixed) return null; throw e; });
      if (!body) { staleFailed = true; staleTab = undefined; staleUrl = undefined; break; }
      for (const t of body?.tabs || []) tabsSeen.add(t);
      if (!staleTab && (panelOnly() || unpaidTab)) {
        const t = (body?.tabs || []).find((x: string) => /stale|stuck|overdue|turib|qolgan|long|old|aging|delay|late|idle|expired/i.test(x));
        if (t) {
          const u = new URL(url);
          u.searchParams.set('tab', t);
          addStale(u.toString(), t);
        } else if (body?.staleHref) {
          const u = new URL(body.staleHref, next!);
          addStale(u.toString(), (u.pathname + u.search).slice(0, 60));
        }
      }
      for (const l of body?.links || []) if (!/[?&]page=/.test(l)) tabsSeen.add(l);
      const paidHere = assumePaid && !unpaidTab && !mixed;
      // On "Turib qolgan" an order is paid only when it says so; the rest are owed.
      const owedHere = unpaidTab || Boolean(mixed);
      let got = paidOrdersIn(body.rows ? { data: body.data } : body, paidHere, owedHere);
      // The page's data did not hold readable orders (or no sums): take its table instead.
      if ((!got.read || (unpaidTab && !got.unpaid.some((o) => o.amount > 0))) && body.rows?.length) {
        const fromRows = paidOrdersIn({ rows: body.rows }, paidHere, owedHere);
        if (fromRows.read) got = fromRows;
      }
      // A page's table knows the sum and "N kun"; its data may not: they are taken from the table when the data has none.
      if (body.rows?.length) {
        const rowOf = new Map(body.rows.map((r: any) => [String(r.orderNo), r]));
        // On "Turib qolgan" the table's "Toʻlangan" says which ones are paid.
        if (mixed) {
          const paidNow = got.unpaid.filter((o) => (rowOf.get(o.orderNo) as any)?.paid === true);
          got = { ...got, orders: [...got.orders, ...paidNow], unpaid: got.unpaid.filter((o) => !paidNow.includes(o)) };
        }
        for (const o of [...got.orders, ...got.unpaid]) {
          const r: any = rowOf.get(o.orderNo);
          if (!r) continue;
          if (o.places == null && Number(r.places) >= 1) o.places = Number(r.places);
          if (o.days == null && r.days != null) o.days = Number(r.days);
          if (!(o.amount > 0) && Number(r.amount) > 0) o.amount = Math.round(Number(r.amount));
          if (!o.clientCode && r.clientCode) o.clientCode = String(r.clientCode).toUpperCase();
          if (!o.transport && /^(Avia|Avto)$/.test(String(r.transport))) o.transport = r.transport;
          if (o.weight == null && Number(r.weight) > 0) o.weight = Number(r.weight);
          if (!o.clientName && typeof r.clientName === 'string' && r.clientName && !/^laylak/i.test(r.clientName)) o.clientName = r.clientName.slice(0, 80);
        }
      }
      // The page's data carries more orders than its list (other tabs, counters): on the owed and "Turib qolgan"
      // pages only the orders the page's own table shows are taken.
      if ((unpaidTab || mixed) && body?.rows?.length) {
        const shown = new Set(body.rows.map((r: any) => String(r.orderNo)));
        const kept = { orders: got.orders.filter((o) => shown.has(o.orderNo)), unpaid: got.unpaid.filter((o) => shown.has(o.orderNo)) };
        // A table order the data did not give is taken from the table itself.
        const have = new Set([...kept.orders, ...kept.unpaid].map((o) => o.orderNo));
        const fromRows = paidOrdersIn({ rows: body.rows }, false, true);
        kept.orders.push(...fromRows.orders.filter((o) => !have.has(o.orderNo)));
        kept.unpaid.push(...fromRows.unpaid.filter((o) => !have.has(o.orderNo)));
        got = { ...got, ...kept };
      }
      // A page the panel gives again (it ignores the page number) is not counted twice.
      const again = (o: PaidOrder) => seenHere.has(o.orderNo);
      got = { ...got, orders: got.orders.filter((o) => !again(o)), unpaid: got.unpaid.filter((o) => !again(o)) };
      if (mixed) {
        // "Turib qolgan" holds only orders that have stood 15 days and more; anything else its page carries
        // (other tabs' orders, with no days) is not one of them.
        const old = (o: PaidOrder) => o.days != null && o.days >= 14;
        got = { ...got, orders: got.orders.filter(old), unpaid: got.unpaid.filter(old) };
        staleRead += got.orders.length + got.unpaid.length;
        staleNos.push(...got.orders.map((o) => o.orderNo), ...got.unpaid.map((o) => o.orderNo));
        stalePaid += got.orders.length;
        all.seen += got.seen; all.read += got.read;
        all.orders.push(...got.orders);
        all.unpaid.push(...got.unpaid.filter((o) => o.amount > 0));
      }
      else if (unpaidTab) {
        const priced = got.unpaid.filter((o) => o.amount > 0);
        all.unpaid.push(...priced);
        all.owedRead += got.unpaid.length;
        all.owedNoSum += got.unpaid.length - priced.length;
        all.owedHint ||= got.hint || (body.rows ? `sahifa ${body.size} belgi, “Buyurtma №” ${body.marks} marta, jadval qatori ${body.rows.length}${body.loginPage ? ', kirish sahifasiga oʻxshaydi' : ''}` : undefined);
      }
      // On the panel's paid tabs an owed order can only be another tab's, carried in the page's data: not taken.
      else { all.orders.push(...got.orders); if (!paidHere) all.unpaid.push(...got.unpaid); all.seen += got.seen; all.read += got.read; }
      all.hint ||= got.hint || (body.rows ? `sahifa ${body.size} belgi, “Buyurtma №” ${body.marks} marta${body.title ? `, sarlavha “${body.title}”` : ''}${body.loginPage ? ', kirish sahifasiga oʻxshaydi' : ''}${body.apis?.length ? `, ${body.apis.join(' ')}` : ''}` : undefined);
      const link = body && typeof body === 'object' ? (body.next ?? body.links?.next ?? body.meta?.next ?? body.next_page_url) : null;
      const current: string = next;
      next = typeof link === 'string' && link ? new URL(link, current).toString() : null;
      // A panel page: the next one is "?page=N+1", while the page links reach it, or while each page still brings
      // orders not seen before (a panel that ignores the number gives the same page again, and that ends it).
      if (!next && body?.rows) {
        const nos = [...got.orders, ...got.unpaid].map((o) => o.orderNo).concat(body.rows.map((r: any) => String(r.orderNo)));
        const fresh = nos.filter((n) => n && n !== 'undefined' && !seenHere.has(n));
        nos.forEach((n) => seenHere.add(n));
        if (fresh.length && (page + 2 <= body.lastPage || !body.lastPage)) {
          const u = new URL(current);
          u.searchParams.set(body.pageParam || 'page', String(page + 2));
          next = u.toString();
        }
      }
      for (const o of [...got.orders, ...got.unpaid]) knownNos.add(o.orderNo);
    }
    // Stopped by the page or time limit with pages still left: this read is not the whole site.
    if (next) capped = true;
    // Every list read and "Turib qolgan" still not found: on a check pressed by hand, its likely names are tried.
    // The right one shows orders that no other tab has (a name the panel does not know gives its first tab again).
    if (li === lists.length - 1 && !staleTab && opts.probe && !probed && (panelOnly() || unpaidUrls.length > 0) && Date.now() - started < 150_000) {
      probed = true;
      const base = unpaidUrls[0] || urls[0];
      search: for (const key of ['tab', 'status', 'view', 'filter']) {
        for (const name of STALE_GUESSES) {
          if (Date.now() - started > 200_000) break search;
          const u = new URL(base);
          u.searchParams.set(key, name);
          tried += 1;
          const body: any = await getData(u.toString(), { headers }).catch(() => null);
          if (!body) continue;
          let got = paidOrdersIn(body.rows ? { data: body.data } : body, false, true);
          if (!got.read && body.rows?.length) got = paidOrdersIn({ rows: body.rows }, false, true);
          const list = [...got.orders, ...got.unpaid];
          const nos = list.map((o) => o.orderNo);
          // …and its orders have stood 14 days or more (not the finished ones of "Yakunlandi").
          const old = list.filter((o) => o.days != null && o.days >= 14).length;
          if (nos.length && nos.filter((n) => !knownNos.has(n)).length * 2 >= nos.length && old * 2 >= nos.length) { addStale(u.toString(), `${key}=${name}`); break search; }
        }
      }
    }
  }
  // An order on a paid list is paid, even if an owed list still shows it.
  const paidNos = new Set(all.orders.map((o) => o.orderNo));
  all.unpaid = all.unpaid.filter((o) => !paidNos.has(o.orderNo) && o.amount > 0);
  // The whole site was read (every page of the paid, owed and "Turib qolgan" lists): what it does not show any more
  // has left the warehouse.
  const complete = !capped && !staleFailed && Boolean(staleUrl) && unpaidUrls.length > 0 && all.read + all.owedRead + staleRead > 0;
  return { ...all, pages: pagesRead, staleTab, staleUrl, staleRead, stalePaid, tried, staleFailed, complete, staleNos, tabs: [...tabsSeen].join(', ').slice(0, 300) };
}

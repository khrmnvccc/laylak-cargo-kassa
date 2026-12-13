// Telegram message texts the owner can change on the Sozlamalar page. Shared by the server (to send)
// and the browser (to show how a message will look), so both render a text the same way.

export type TemplateKey = 'payment' | 'expense' | 'paymentEdit' | 'paymentVoid' | 'expenseEdit' | 'expenseVoid' | 'orderDelete' | 'checkIn' | 'checkOut' | 'dailyReport' | 'monthlyReport' | 'tripSchedule' | 'sitePaid' | 'siteOwed';

/** Where a message belongs in the list: A money in, B money out, C fixes or undoes something, D attendance, E reports. */
export type TemplateGroup = 'kirim' | 'chiqim' | 'bekor' | 'davomat' | 'hisobot';
export const TEMPLATE_GROUPS: { key: TemplateGroup; letter: string; title: string }[] = [
  { key: 'kirim', letter: 'A', title: 'KIRIM' },
  { key: 'chiqim', letter: 'B', title: 'CHIQIM' },
  { key: 'bekor', letter: 'C', title: 'TAHRIRLASH, BEKOR QILISH VA OʻCHIRISH' },
  { key: 'davomat', letter: 'D', title: 'DAVOMAT' },
  { key: 'hisobot', letter: 'E', title: 'HISOBOT' },
];

export interface TemplateVar { name: string; label: string; sample: string }
export interface TemplateDef {
  key: TemplateKey; group: TemplateGroup; title: string; hint: string; vars: TemplateVar[]; text: string;
  photo?: boolean; // goes out with the payment picture
  groupChat?: boolean; // can reach the group too
  files?: boolean; // followed by Excel files and the backup
}

const KIM: TemplateVar = { name: 'kim', label: 'Kim', sample: 'Dilnoza' };

export const TEMPLATES: TemplateDef[] = [
  {
    key: 'payment', group: 'kirim', photo: true, groupChat: true, title: 'Toʻlov qabul qilindi', hint: 'Har bir toʻlov rasmi bilan keladi',
    vars: [
      { name: 'belgi', label: 'Belgi 💵/💳', sample: '💵' },
      { name: 'turi', label: 'Turi', sample: 'Naqd' },
      { name: 'summa', label: 'Summa', sample: '125 000 soʻm' },
      { name: 'sarlavha', label: 'Stiker / chek', sample: '' },
      { name: 'mijoz', label: 'Mijoz', sample: 'LK-2041 · Aziz Karimov' },
      { name: 'tafsilot', label: 'Buyurtma tafsiloti', sample: '' },
      KIM,
      { name: 'vaqt', label: 'Vaqt', sample: '13.11.2026 17:40' },
      { name: 'izoh', label: 'Izoh', sample: '' },
    ],
    text: '{{belgi}} *{{turi}} · {{summa}}*\n{{sarlavha}}\n{{mijoz}}\n{{tafsilot}}\n👤 {{kim}} · {{vaqt}}\n📝 {{izoh}}',
  },
  {
    key: 'sitePaid', group: 'kirim', groupChat: true, title: 'laylak.top: toʻlov qabul qilindi', hint: 'Saytda toʻlangan buyurtmalar kassaga kelganda (har 10 daqiqada tekshiriladi)',
    vars: [
      { name: 'soni', label: 'Nechta', sample: '2' },
      { name: 'jami', label: 'Jami', sample: '283 200 soʻm' },
      { name: 'royxat', label: 'Buyurtmalar', sample: '• №753799 · 106469 · 63 800 soʻm (yangi)\n• №969111 · 101294 · 155 800 soʻm (yangi)' },
    ],
    text: '🌐 *laylak.top: {{soni}} ta buyurtma toʻlangan*\n{{royxat}}\nJami: {{jami}}\n_Kassaga pul qoʻshilmadi, buyurtmalar “Toʻlangan” boʻldi._',
  },
  {
    key: 'siteOwed', group: 'kirim', groupChat: true, title: 'laylak.top: yangi toʻlov kutilmoqda', hint: 'Saytning “Toʻlov kutilmoqda” boʻlimiga yangi buyurtma tushganda',
    vars: [
      { name: 'soni', label: 'Nechta', sample: '1' },
      { name: 'jami', label: 'Jami', sample: '70 000 soʻm' },
      { name: 'royxat', label: 'Buyurtmalar', sample: '• №661003 · 106603 · 70 000 soʻm (yangi)' },
    ],
    text: '⏳ *laylak.top: {{soni}} ta buyurtma toʻlov kutilmoqda*\n{{royxat}}\nJami: {{jami}}\n_Kassaga “Toʻlanmagan” boʻlib qoʻshildi._',
  },
  {
    key: 'expense', group: 'chiqim', groupChat: true, title: 'Rasxod qoʻshildi', hint: 'Har bir yangi rasxod yozilganda',
    vars: [
      { name: 'summa', label: 'Summa', sample: '300 000 soʻm' },
      { name: 'turkum', label: 'Turkum', sample: 'Oylik va avans' },
      { name: 'kassa', label: 'Kassa', sample: '1-kassa (naqd)' },
      KIM,
      { name: 'vaqt', label: 'Vaqt', sample: '30.11.2026 16:39' },
      { name: 'izoh', label: 'Izoh', sample: 'Muxlisa opchaga avans' },
    ],
    text: '💸 *Rasxod · {{summa}}*\n{{turkum}} · {{kassa}}\n👤 {{kim}} · {{vaqt}}\n📝 {{izoh}}',
  },
  {
    key: 'paymentEdit', group: 'bekor', groupChat: true, title: 'Toʻlov tahrirlandi', hint: 'Kiritilgan toʻlov oʻzgartirilganda: nima nimaga almashgani',
    vars: [
      { name: 'mijoz', label: 'Mijoz', sample: 'LK-2041 · Aziz Karimov' },
      { name: 'summa', label: 'Summa (yangi)', sample: '125 000 soʻm' },
      { name: 'turi', label: 'Turi (yangi)', sample: 'Karta' },
      { name: 'ozgarish', label: 'Nima oʻzgardi', sample: 'Toʻlov turi: Naqd → Karta' },
      KIM,
      { name: 'vaqt', label: 'Toʻlov vaqti', sample: '13.11.2026 17:40' },
    ],
    text: '✏️ *Toʻlov tahrirlandi*\n{{mijoz}} · {{summa}} · {{turi}}\n{{ozgarish}}\nKim: {{kim}}\nToʻlov vaqti: {{vaqt}}',
  },
  {
    key: 'paymentVoid', group: 'bekor', groupChat: true, title: 'Toʻlov bekor qilindi', hint: 'Toʻlov bekor qilinganda darhol',
    vars: [
      { name: 'mijoz', label: 'Mijoz', sample: 'LK-2041' },
      { name: 'summa', label: 'Summa', sample: '125 000 soʻm' },
      { name: 'turi', label: 'Turi', sample: 'Naqd' },
      KIM,
      { name: 'sabab', label: 'Sabab', sample: 'xato kiritildi' },
    ],
    text: '⚠️ *Toʻlov bekor qilindi*\n{{mijoz}} · {{summa}} · {{turi}}\nKim: {{kim}}\nSabab: {{sabab}}',
  },
  {
    key: 'expenseEdit', group: 'bekor', groupChat: true, title: 'Rasxod tahrirlandi', hint: 'Yozilgan rasxod oʻzgartirilganda: nima nimaga almashgani',
    vars: [
      { name: 'turkum', label: 'Turkum (yangi)', sample: 'Paket' },
      { name: 'summa', label: 'Summa (yangi)', sample: '30 000 soʻm' },
      { name: 'kassa', label: 'Kassa (yangi)', sample: '2-kassa (karta)' },
      { name: 'ozgarish', label: 'Nima oʻzgardi', sample: 'Kassa: 1-kassa (naqd) → 2-kassa (karta)' },
      KIM,
      { name: 'vaqt', label: 'Rasxod vaqti', sample: '30.11.2026 16:39' },
    ],
    text: '✏️ *Rasxod tahrirlandi*\n{{turkum}} · {{summa}} · {{kassa}}\n{{ozgarish}}\nKim: {{kim}}\nRasxod vaqti: {{vaqt}}',
  },
  {
    key: 'expenseVoid', group: 'bekor', groupChat: true, title: 'Rasxod bekor qilindi', hint: 'Rasxod bekor qilinganda darhol',
    vars: [
      { name: 'turkum', label: 'Turkum', sample: 'Paket' },
      { name: 'summa', label: 'Summa', sample: '30 000 soʻm' },
      { name: 'kassa', label: 'Kassa', sample: '1-kassa (naqd)' },
      KIM,
      { name: 'sabab', label: 'Sabab', sample: 'ikki marta yozilgan' },
    ],
    text: '⚠️ *Rasxod bekor qilindi*\n{{turkum}} · {{summa}} · {{kassa}}\nKim: {{kim}}\nSabab: {{sabab}}',
  },
  {
    key: 'orderDelete', group: 'bekor', groupChat: true, title: 'Buyurtma oʻchirildi', hint: 'Buyurtmalar roʻyxatdan oʻchirilganda',
    vars: [
      { name: 'soni', label: 'Nechta', sample: '2 ta buyurtma' },
      { name: 'summa', label: 'Jami', sample: '84 000 soʻm' },
      { name: 'royxat', label: 'Roʻyxat', sample: '• LK-2041 · 4F7K2 · 42 000 soʻm\n• LK-2041 · 4F7K3 · 42 000 soʻm' },
      KIM,
    ],
    text: '🗑 *{{soni}} oʻchirildi* · {{summa}}\n{{royxat}}\nKim: {{kim}}',
  },
  {
    key: 'checkIn', group: 'davomat', groupChat: true, title: 'Ishga keldi', hint: 'Kimdir “Keldim” ni bosganda',
    vars: [
      KIM,
      { name: 'vaqt', label: 'Vaqt', sample: '09:02' },
      { name: 'joy', label: 'Joy', sample: 'ishxonadan 35 m' },
    ],
    text: '🟢 *{{kim}} keldi* · {{vaqt}}\n📍 {{joy}}',
  },
  {
    key: 'checkOut', group: 'davomat', groupChat: true, title: 'Ishdan ketdi', hint: 'Kimdir “Ketdim” ni bosganda',
    vars: [
      KIM,
      { name: 'vaqt', label: 'Vaqt', sample: '18:10' },
      { name: 'ishda', label: 'Ishda boʻldi', sample: '9 soat 8 daqiqa' },
    ],
    text: '🔴 *{{kim}} ketdi* · {{vaqt}}\n⏱ Ishda: {{ishda}}',
  },
  {
    key: 'dailyReport', group: 'hisobot', files: true, title: 'Kechki hisobot', hint: 'Har kuni siz tanlagan vaqtda, faqat sizga',
    vars: [
      { name: 'sana', label: 'Sana', sample: '13-noyabr, 2026' },
      { name: 'jami', label: 'Jami tushum', sample: '4 380 000 soʻm' },
      { name: 'soni', label: 'Toʻlovlar soni', sample: '37' },
      { name: 'mijozlar', label: 'Mijozlar soni', sample: '29' },
      { name: 'turlar', label: 'Turlar boʻyicha', sample: '   Naqd: 2 650 000 soʻm\n   Karta: 1 730 000 soʻm' },
      { name: 'rasxod', label: 'Rasxod', sample: '180 000 soʻm' },
      { name: 'bekor', label: 'Bekor qilingan', sample: '' },
      { name: 'qoldiq_naqd', label: 'Qoldiq (naqd)', sample: '2 698 200 soʻm' },
      { name: 'qoldiq_karta', label: 'Qoldiq (karta)', sample: '18 040 400 soʻm' },
    ],
    text: '📊 *Laylak Cargo · {{sana}}*\n\n💰 Jami: *{{jami}}* ({{soni}} ta toʻlov, {{mijozlar}} mijoz)\n{{turlar}}\n💸 Rasxod: {{rasxod}}\n⚠️ Bekor qilingan: {{bekor}}\n🏦 Kun oxiridagi qoldiq: naqd {{qoldiq_naqd}}, karta {{qoldiq_karta}}',
  },
  {
    key: 'monthlyReport', group: 'hisobot', groupChat: true, title: 'Oylik hisobot', hint: 'Har oyning oxirgi kuni 18:00 da yoki siz tanlagan kun',
    vars: [
      { name: 'oy', label: 'Oy', sample: 'Noyabr 2026' },
      { name: 'davr', label: 'Kunlar', sample: '2-noyabr – 2-dekabr' },
      { name: 'jami', label: 'Umumiy tushum', sample: '81 643 440 soʻm' },
      { name: 'soni', label: 'Toʻlovlar soni', sample: '1 284' },
      { name: 'turlar', label: 'Tushum turlari', sample: '   Naqd: 17 046 300 soʻm\n   Karta: 64 597 140 soʻm' },
      { name: 'filiallar', label: 'Filiallar boʻyicha', sample: '' },
      { name: 'rasxod', label: 'Jami rasxod', sample: '84 086 400 soʻm' },
      { name: 'rasxod_naqd', label: 'Naqd rasxod', sample: '9 149 400 soʻm' },
      { name: 'rasxod_naqd_royxat', label: 'Naqd rasxodlar roʻyxati', sample: '• Togʻamga — 6 727 400 soʻm\n• Tovar olib kelish — 1 580 000 soʻm\n• Oylik va avans — 950 000 soʻm\n     ◦ Muxlisa opchaga avans — 400 000\n     ◦ Menga avans — 300 000\n• Kommunal va aloqa — 260 000 soʻm\n     ◦ Svet — 200 000\n     ◦ Telefonga paynet — 60 000' },
      { name: 'rasxod_karta', label: 'Karta rasxod', sample: '74 937 000 soʻm' },
      { name: 'rasxod_karta_royxat', label: 'Karta rasxodlar roʻyxati', sample: '• Tovar xaridi — 62 937 000 soʻm\n• Arofat akaga — 12 000 000 soʻm' },
      { name: 'farq', label: 'Tushum − rasxod', sample: '-2 442 960 soʻm' },
      { name: 'qoldiq_naqd', label: 'Qoldiq (naqd)', sample: '370 000 soʻm' },
      { name: 'qoldiq_karta', label: 'Qoldiq (karta)', sample: '18 040 400 soʻm' },
    ],
    text: '🗓 *Laylak Cargo · {{oy}} yakuni*\n{{davr}}\n\n💰 Umumiy tushum: *{{jami}}* ({{soni}} ta toʻlov)\n{{turlar}}\n{{filiallar}}\n\n💸 Jami rasxod: *{{rasxod}}*\n\n💵 *Naqd: {{rasxod_naqd}}*\n{{rasxod_naqd_royxat}}\n\n💳 *Karta: {{rasxod_karta}}*\n{{rasxod_karta_royxat}}\n\n📈 Tushum − rasxod: *{{farq}}*\n🏦 Kassada qoldi: naqd {{qoldiq_naqd}}, karta {{qoldiq_karta}}',
  },
  {
    key: 'tripSchedule', group: 'hisobot', groupChat: true, title: 'Reyslar jadvali', hint: 'Har kuni ertalab (Xabarlar → Reyslar jadvali)',
    vars: [
      { name: 'sana', label: 'Sana', sample: '14-dekabr, 2026' },
      { name: 'reyslar', label: 'Reyslar', sample: 'Avto 18.11 - keldi ✅\nAvto 22.11 - kelish kuni 14.12\nAvto 26.11 - kelish kuni 17.12\nAvia 08.12 - kelish kuni 13.12' },
      { name: 'bugun', label: 'Bugun keladiganlar', sample: 'Avto 22.11' },
    ],
    text: '🚚 *Reyslar · {{sana}}*\n\n{{reyslar}}\n\n📦 Bugun keladi: {{bugun}}',
  },
];

/**
 * Which chats one message goes to. A missing value means: the owner's chat yes, the group as before,
 * no staff. `staff` lists the people (user ids) who linked their own Telegram and get this message.
 */
export interface TemplateChats {
  personal?: boolean; group?: boolean; staff?: string[];
  /** Site notifications (web push), chosen apart from Telegram. Missing: the owner as for their chat, staff as for Telegram. */
  push?: { owner?: boolean; staff?: string[] };
}

/** Who gets one message as a site notification. */
export function pushTargets(chats: TemplateChats | undefined, staffAllowed: boolean) {
  return {
    owner: chats?.push?.owner ?? chats?.personal !== false,
    staff: staffAllowed ? chats?.push?.staff ?? chats?.staff ?? [] : [],
  };
}

/** Messages a staff member may be given; the evening report carries the backup, so it stays with the owner. */
export const STAFF_TEMPLATES: TemplateKey[] = ['payment', 'expense', 'paymentEdit', 'paymentVoid', 'expenseEdit', 'expenseVoid', 'orderDelete', 'checkIn', 'checkOut', 'monthlyReport', 'tripSchedule', 'sitePaid', 'siteOwed'];

/** The evening report carries the Excel files and the backup, so it only ever goes to the owner. */
export const OWNER_ONLY_TEMPLATES: TemplateKey[] = ['dailyReport'];

/** What the owner changed: their own texts, the messages they switched off, and where each one goes. */
export interface TemplateSettings { texts: Partial<Record<TemplateKey, string>>; off: TemplateKey[]; chats?: Partial<Record<TemplateKey, TemplateChats>> }

export const TEMPLATE_BY_KEY = Object.fromEntries(TEMPLATES.map((t) => [t.key, t])) as Record<TemplateKey, TemplateDef>;

export const MAX_TEMPLATE_LENGTH = 900;

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Template + values -> Telegram HTML. The owner's text is plain: *between stars* is bold, {{name}} is a value.
 * A line whose values are all empty is left out (no "📝 " with nothing after it).
 */
export function renderTemplate(text: string, values: Record<string, string | undefined | null>): string {
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    const names = [...line.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]);
    if (names.length && names.every((n) => !String(values[n] ?? '').trim())) continue;
    const html = escapeHtml(line)
      .replace(/\*([^*\n]+)\*/g, '<b>$1</b>')
      .replace(/(^|\s)_([^_\n]+)_(?=\s|$)/g, '$1<i>$2</i>')
      .replace(/\{\{\s*(\w+)\s*\}\}/g, (_, n: string) => escapeHtml(String(values[n] ?? '')));
    lines.push(html);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Sample values for the preview. */
export const sampleValues = (key: TemplateKey) =>
  Object.fromEntries(TEMPLATE_BY_KEY[key].vars.map((v) => [v.name, v.sample]));

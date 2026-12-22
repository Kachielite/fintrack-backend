/**
 * Locale-aware money parsing: "NGN 4,500.00", "1.234,56 €", "R$ 350,00", "CHF 1'234.50",
 * "Rs.1,23,456.00", "¥3,280", "KWD 12.500", "$85.00" (currency resolved from context).
 */

export interface Money {
  amount: number;
  currency?: string;
  /** True when the currency was guessed (e.g. "$" with no other clue). */
  currencyGuessed: boolean;
  /** -1 / +1 when the text itself carries a sign or DR/CR marker. */
  sign?: -1 | 1;
  index: number;
  end: number;
  raw: string;
}

export interface MoneyContext {
  /** Top-level domain of the sender, e.g. "ca", "com.au", "co.uk". */
  tld?: string;
  /** An ISO code stated explicitly somewhere else in the email. */
  statedCurrency?: string;
}

export const ISO_CODES = new Set(
  (
    'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SLE SOS SRD SSP STN SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWL'
  ).split(' '),
);

/** Currencies with 3 decimal places: "12.500" means twelve and a half, not twelve thousand. */
const THREE_DECIMALS = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);
/** ISO codes that are also ordinary English words; never treat them as a stated currency on their own. */
const WORD_CODES = new Set(['ALL', 'TOP', 'CUP', 'MOP', 'BOB', 'GEL', 'TRY', 'LAK', 'PEN', 'SOS', 'BAM', 'MAD', 'TMT', 'CVE']);

/** Unambiguous symbols and local abbreviations → ISO. Longest first when matching. */
const SYMBOLS: Record<string, string> = {
  'US$': 'USD', 'USD$': 'USD', 'CA$': 'CAD', 'C$': 'CAD', 'CAD$': 'CAD', 'A$': 'AUD', 'AU$': 'AUD', 'AUD$': 'AUD',
  'NZ$': 'NZD', 'HK$': 'HKD', 'S$': 'SGD', 'SG$': 'SGD', 'MX$': 'MXN', 'R$': 'BRL', 'NT$': 'TWD', 'J$': 'JMD', 'TT$': 'TTD',
  'GH₵': 'GHS', 'GH¢': 'GHS', '₵': 'GHS', 'KSh': 'KES', 'KShs': 'KES', 'Ksh': 'KES', 'Kshs': 'KES', 'USh': 'UGX', 'USH': 'UGX',
  'TSh': 'TZS', 'TSH': 'TZS', 'Rs.': 'INR', 'Rs': 'INR', '₹': 'INR', '₦': 'NGN', '£': 'GBP', '€': 'EUR', '₩': 'KRW',
  '₱': 'PHP', '₺': 'TRY', '₫': 'VND', '₪': 'ILS', '฿': 'THB', '₴': 'UAH', '₽': 'RUB', 'zł': 'PLN', 'Kč': 'CZK', 'Ft': 'HUF',
  'RM': 'MYR', 'Rp': 'IDR', 'E£': 'EGP', 'د.إ': 'AED', 'ر.س': 'SAR', 'FCFA': 'XAF', 'CFA': 'XOF', 'Br': 'ETB', 'Le': 'SLE',
  'K': 'ZMW', 'R': 'ZAR', 'N': 'NGN', '円': 'JPY', '元': 'CNY', 'RMB': 'CNY',
};
/** Symbols shared by several currencies; resolved from context. */
const AMBIGUOUS = ['$', '¥', 'kr', 'Kr', 'kr.'];

const TLD_DOLLAR: Record<string, string> = {
  ca: 'CAD', au: 'AUD', nz: 'NZD', sg: 'SGD', hk: 'HKD', mx: 'MXN', tw: 'TWD', jm: 'JMD', tt: 'TTD', lr: 'LRD',
  bs: 'BSD', bb: 'BBD', bz: 'BZD', fj: 'FJD', na: 'NAD', ar: 'ARS', cl: 'CLP', co: 'COP', uy: 'UYU',
};
const TLD_KRONA: Record<string, string> = { no: 'NOK', dk: 'DKK', is: 'ISK', se: 'SEK' };

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SYMBOL_ALT = [...Object.keys(SYMBOLS), ...AMBIGUOUS].sort((a, b) => b.length - a.length).map(esc).join('|');
const CODE_ALT = '[A-Z]{3}';
// 1,234.56 | 1.234,56 | 1 234,56 | 1'234.50 | 1,23,456.00 | 1234.5 | 12.500
const NUM = `\\d{1,3}(?:(?:[,.'’]|[ \\u202f\\u00a0](?=\\d{3}(?!\\d)))\\d{2,3})+(?:[.,]\\d{1,3})?|\\d+(?:[.,]\\d{1,3})?`;

const MONEY_RE = new RegExp(
  [
    // currency before number:  NGN 4,500.00 | $85 | -€12,50 | Rs.1,000
    `(?<sign1>[-+−])?\\s?(?<cur1>${CODE_ALT}|${SYMBOL_ALT})\\s?(?<sign2>[-+−])?\\s?(?<num1>${NUM})`,
    // number before currency:  1.234,56 EUR | 23,50 € | 3,280円
    `(?<sign3>[-+−])?(?<num2>${NUM})\\s?(?<cur2>${CODE_ALT}|${SYMBOL_ALT})(?![A-Za-z])`,
  ].join('|'),
  'gu',
);

export function findMoney(text: string, ctx: MoneyContext = {}): Money[] {
  const out: Money[] = [];
  for (const m of text.matchAll(MONEY_RE)) {
    const g = m.groups ?? {};
    const curRaw = g.cur1 ?? g.cur2;
    const numRaw = g.num1 ?? g.num2;
    if (!curRaw || !numRaw) continue;
    // \s? at the start of the pattern can swallow a leading space; point at the real start.
    const idx = (m.index ?? 0) + (m[0].length - m[0].trimStart().length);

    // Single-letter symbols (R, N, K) are only trusted in front of a number that has
    // separators ("R250.00", "N5,000", "R 6 530,10"), never "R 2" or a word ending in N.
    if (/^[RNK]$/.test(curRaw)) {
      const symAt = (m.index ?? 0) + m[0].indexOf(curRaw);
      const before = text[symAt - 1] ?? ' ';
      if (/[\p{L}\d]/u.test(before) || !/[.,]/.test(numRaw) || !g.cur1) continue;
      if (text[symAt + 1] === ' ' && !/[.,]\d{2}$/.test(numRaw)) continue;
    }
    if (/^[A-Z]{3}$/.test(curRaw) && !ISO_CODES.has(curRaw)) continue;

    const { currency, guessed } = resolveCurrency(curRaw, ctx);
    const amount = parseNumber(numRaw, currency);
    if (amount == null) continue;

    let sign: -1 | 1 | undefined;
    const s = g.sign1 ?? g.sign2 ?? g.sign3;
    if (s) sign = s === '+' ? 1 : -1;
    const end = (m.index ?? 0) + m[0].length;
    const tail = text.slice(end, end + 4);
    if (/^\s?(DR|Dr)\b/.test(tail)) sign = -1;
    if (/^\s?(CR|Cr)\b/.test(tail)) sign = 1;

    out.push({ amount, currency, currencyGuessed: guessed, sign, index: idx, end, raw: m[0].trim() });
  }
  return out;
}

/** Parse a value that should be a number even without a currency ("4,500.00"). */
export function parseBareAmount(value: string, currency?: string): number | null {
  const m = value.match(new RegExp(NUM, 'u'));
  return m ? parseNumber(m[0], currency) : null;
}

export function resolveCurrency(raw: string, ctx: MoneyContext): { currency?: string; guessed: boolean } {
  if (/^[A-Z]{3}$/.test(raw) && ISO_CODES.has(raw)) return { currency: raw, guessed: false };
  if (SYMBOLS[raw]) return { currency: SYMBOLS[raw], guessed: false };
  const last = ctx.tld?.split('.').pop() ?? '';
  if (raw === '$') {
    if (ctx.statedCurrency && /D$|MXN|ARS|CLP|COP|UYU/.test(ctx.statedCurrency)) return { currency: ctx.statedCurrency, guessed: false };
    if (TLD_DOLLAR[last]) return { currency: TLD_DOLLAR[last], guessed: false };
    return { currency: 'USD', guessed: true };
  }
  if (raw === '¥') {
    if (ctx.statedCurrency === 'CNY' || last === 'cn') return { currency: 'CNY', guessed: false };
    if (last === 'jp' || ctx.statedCurrency === 'JPY') return { currency: 'JPY', guessed: false };
    return { currency: 'JPY', guessed: true };
  }
  if (/^kr\.?$/i.test(raw)) {
    if (ctx.statedCurrency && TLD_KRONA[ctx.statedCurrency.slice(0, 2).toLowerCase()]) return { currency: ctx.statedCurrency, guessed: false };
    if (TLD_KRONA[last]) return { currency: TLD_KRONA[last], guessed: false };
    return { currency: 'SEK', guessed: true };
  }
  return { guessed: true };
}

/**
 * Decide which separator is the decimal point:
 *  - both "." and "," present → the last one is decimal (1.234,56 / 1,234.56 / 1,23,456.00)
 *  - one kind, several times → thousands (1,000,000)
 *  - one kind, once, 1–2 digits after → decimal (23,50)
 *  - one kind, once, 3 digits after → thousands, unless a 3-decimal currency (KWD 12.500)
 */
export function parseNumber(raw: string, currency?: string): number | null {
  let s = raw.replace(/[\s  '’]/g, '');
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  let decimalSep: '.' | ',' | null = null;

  if (lastDot >= 0 && lastComma >= 0) {
    decimalSep = lastDot > lastComma ? '.' : ',';
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? '.' : ',';
    const count = s.split(sep).length - 1;
    const after = s.length - s.lastIndexOf(sep) - 1;
    if (count > 1) decimalSep = null;
    else if (after === 3) decimalSep = currency && THREE_DECIMALS.has(currency) && sep === '.' ? '.' : null;
    else if (after > 0 && after < 3) decimalSep = sep;
  }

  if (decimalSep) {
    const thousands = decimalSep === '.' ? ',' : '.';
    s = s.split(thousands).join('').replace(decimalSep, '.');
  } else {
    s = s.replace(/[.,]/g, '');
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function senderTld(from: string): string | undefined {
  const domain = from.split('@')[1]?.toLowerCase().replace(/>.*$/, '');
  if (!domain) return undefined;
  const parts = domain.split('.');
  // keep "com.au", "co.uk" style second-level suffixes
  return parts.length >= 3 && parts[parts.length - 2].length <= 3 ? parts.slice(-2).join('.') : parts[parts.length - 1];
}

/** First ISO code stated in plain words, e.g. "Currency: KES" or "... in USD". */
export function statedCurrency(text: string): string | undefined {
  for (const m of text.matchAll(/\b([A-Z]{3})\b/g)) if (ISO_CODES.has(m[1]) && !WORD_CODES.has(m[1])) return m[1];
  return undefined;
}

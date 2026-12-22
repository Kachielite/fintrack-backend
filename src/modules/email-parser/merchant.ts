/**
 * Turn raw processor strings into a readable merchant:
 *   "POS PURCHASE PWL*GLOVO NAIROBI KE" → "Glovo"
 *   "SQ *BLUE BOTTLE COFFEE 4421"       → "Blue Bottle Coffee"
 *   "NIP/TRF TO JOHN DOE/REF123"         → "John Doe"
 */
const PREFIXES = [
  /^(?:pos|web|online|ecom|card|debit card|visa|mastercard|mc|contactless|apple pay|google pay)\s*(?:purchase|pymt|payment|trans(?:action)?|txn)?\s*[-:/*]?\s*/i,
  /^(?:nip|nibss|trf|transfer|tfr|ft|imps|neft|rtgs|upi|ach|sepa|pix|interac e-?transfer)\s*(?:\/|-|:)?\s*(?:trf|transfer)?\s*(?:to|from|frm)?\s*[-:/]?\s*/i,
  /^(?:transfer|payment|sent|paid|received)\s+(?:to|from)\s+/i,
  /^(?:vpa|upi id|payee vpa)\s*[:-]?\s*/i,
  /^(?:atm)\s*(?:withdrawal|wdl|cash)?\s*[-:/]?\s*/i,
  /^(?:pwl|sq|tst|sp|py|dd|ppl|paypal|stripe|paddle\.net|amzn mktp|amazon mktpl)\s*\*\s*/i,
  /^[A-Z]{2,4}\s?\*\s*/, // generic "XYZ*" processor prefix
];

const COUNTRY_SUFFIX = /\s+(?:[A-Z][A-Za-z]+\s+)?(?:US|USA|GB|UK|NG|KE|GH|ZA|IN|DE|FR|ES|IT|NL|BR|MX|CA|AU|NZ|SG|AE|JP|IE|PT|SE|NO|DK|CH|AT|BE|PL|TZ|UG|RW)$/;

/** Words that describe the payment channel, not who was paid. A merchant made only of these is no merchant. */
const GENERIC = /^(?:pos|web|pymt|payment|purchase|transfer|trf|nip|card|debit|credit|atm|online|ref|txn|transaction|withdrawal|cash|charge|fee|[a-z])$/i;

export function cleanMerchant(raw: string | undefined, noise: string[] = []): string | undefined {
  if (!raw) return undefined;
  let s = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();

  // Remove text the email says is something else (own name, branch, references), longest first.
  for (const n of [...noise].sort((a, b) => b.length - a.length)) {
    const clean = n.normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (clean.length >= 3) s = s.split(new RegExp(clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')).join(' ');
  }
  // "!" and "|" separate fields (payee first, then memo): "STEPHEN NKEM MADUMERE!DERRICK family support".
  if (/[!|]/.test(s)) s = s.split(/[!|]/).map((p) => p.trim()).find((p) => /\p{L}{3,}/u.test(p)) ?? s;
  // Remove reference-like tokens: long digit runs, codes with 5+ digits, terminal ids like "@00700003",
  // and long mixed letter/digit ids like "FF-UCKWMV5NAR83FIF3".
  s = s
    .split(' ')
    .filter(
      (t) =>
        !/^@?\d{4,}$/.test(t) &&
        !((t.match(/\d/g)?.length ?? 0) >= 5 && /^[A-Z0-9/-]+$/i.test(t)) &&
        !(t.length >= 10 && (t.match(/\d/g)?.length ?? 0) >= 2 && /^[A-Z0-9-]+$/i.test(t)) &&
        !/^@\S*\d/.test(t),
    )
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Bank narrations often pack several parts with "/": keep the most name-like one.
  // Only split when a part is clearly a code or channel word; "GIFT/DONATION" stays whole.
  const slashParts = s.split('/').map((p) => p.trim()).filter(Boolean);
  const hasCodePart = slashParts.some((p) => /\d/.test(p) || p.length <= 2 || /^(trf|nip|pos|web|ref|transfer|upi|imps|neft|ft|frm|to|from|mobile)\b/i.test(p));
  if (s.includes('/') && !/^https?:/i.test(s) && hasCodePart) {
    const parts = slashParts;
    // "TRF FROM KWAME MENSAH/SALARY": the part naming a counterparty wins over a purpose word.
    const counterparty = parts.find((p) => /\b(?:to|from|frm)\s+\S/i.test(p));
    const named = parts.filter((p) => /\p{L}{3,}/u.test(p) && !/^(trf|nip|pos|web|ref|transfer|upi|imps|neft|ft|frm|to|from)$/i.test(p));
    if (counterparty) s = counterparty.replace(/^.*?\b(?:to|from|frm)\s+/i, '');
    else if (named.length) s = named.sort((a, b) => letterCount(b) - letterCount(a))[0];
  }

  for (let i = 0; i < 3; i++) for (const p of PREFIXES) s = s.replace(p, '');
  for (let prev = ''; prev !== s; ) {
    prev = s;
    s = s
    .replace(/\s*(?:ref(?:erence)?|txn|trx|id|auth)[:#\s]*[A-Z0-9-]{5,}.*$/i, '') // trailing references
    .replace(/[_\s]+[A-Z0-9]*\d[A-Z0-9]{5,}$/i, '') // trailing ids like _ZUFPAN177702590
    .replace(/\s+\*?[A-Z0-9]{6,}$/, (m) => (/\d/.test(m) ? '' : m))
    .replace(/\s+(?:ref|reference|[A-Za-z])$/i, '') // dangling "REF" or a letter left by truncation ("SARITCENTER K")
    .replace(/\s+#?\d{3,}$/, '') // store numbers
    .replace(/\b(atm|terminal|till|store|shop|branch)\s+#?\d{1,4}$/i, '$1') // "ATM 3" → "ATM"
    .replace(COUNTRY_SUFFIX, '')
    .replace(/[\s*#:;,.-]+$/, '')
    .replace(/^[\s*#:;,.-]+/, '')
    .trim();
  }

  if (s.length < 2 || !/\p{L}/u.test(s)) return undefined;
  if (s.split(/[\s/-]+/).every((w) => GENERIC.test(w))) return undefined;
  if (s.length > 60) s = s.slice(0, 60).replace(/\s+\S*$/, '');
  return smartCase(s);
}

function letterCount(s: string): number {
  return s.match(/\p{L}/gu)?.length ?? 0;
}

/** ALL-CAPS → Title Case; leave mixed case (brand styling like "iTunes") alone. */
function smartCase(s: string): string {
  if (s !== s.toUpperCase() || !/[A-Z]/.test(s)) return s;
  return s
    .toLowerCase()
    .replace(/(^|[\s\-&/(])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase())
    .replace(/\b(Llc|Plc|Bv|Atm|Pos)\b/g, (w) => w.toUpperCase())
    // Short codes with no vowel are acronyms: GFS, KFC, I&M, not "Gfs".
    .replace(/(^|\s)([\p{L}&]{2,4})(?=\s|$)/gu, (m, sep, w) => (/[aeiouy]/i.test(w) ? m : sep + w.toUpperCase()));
}

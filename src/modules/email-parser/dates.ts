/**
 * Finds transaction dates in many formats and languages and resolves day/month
 * ambiguity (03/04/2026) using the email's received time: a transaction alert is
 * almost always sent within a few days of the transaction.
 */

const MONTHS: Record<string, number> = {};
function addMonths(names: string[]) {
  names.forEach((group, i) => group.split('|').forEach((n) => (MONTHS[n] = i + 1)));
}
// en, es, pt, fr, de, it, nl, id/ms, sw (abbreviations and full names)
addMonths([
  'jan|january|ene|enero|janeiro|janv|janvier|jän|januar|gen|gennaio|januari|januari|jan.|janvier',
  'feb|february|febrero|fev|fevereiro|févr|fevr|février|februar|febbraio|februari|feb.',
  'mar|march|marzo|março|marco|mars|mär|märz|maerz|mrt|maart|maret|machi',
  'apr|april|abr|abril|avr|avril|aprile|aprili',
  'may|mayo|mai|maio|mag|maggio|mei|mei',
  'jun|june|junio|junho|juin|juni|giu|giugno|juni',
  'jul|july|julio|julho|juil|juillet|juli|lug|luglio|julai',
  'aug|august|ago|agosto|août|aout|agu|agt|agustus|agosti',
  'sep|sept|september|septiembre|set|setembro|septembre|settembre|septembar',
  'oct|october|octubre|out|outubro|octobre|okt|oktober|ott|ottobre|oktoba',
  'nov|november|noviembre|novembro|novembre|nopember|novemba',
  'dec|december|dic|diciembre|dez|dezembro|déc|decembre|décembre|dezember|dicembre|des|desember|desemba',
]);
const MONTH_ALT = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .map((m) => m.replace('.', '\\.'))
  .join('|');

export interface DateCandidate {
  date: string; // YYYY-MM-DD
  ambiguous: boolean;
  index: number;
}

const PATTERNS: { re: RegExp; build: (m: RegExpMatchArray, recv: Date) => Ymd[] }[] = [
  // 2026-12-20, 2026/12/20, 2026.12.20
  { re: /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g, build: (m) => [[+m[1], +m[2], +m[3]]] },
  // 2026年12月20日
  { re: /(\d{4})年\s?(\d{1,2})月\s?(\d{1,2})日/g, build: (m) => [[+m[1], +m[2], +m[3]]] },
  // 20/12/2026, 12/20/26, 20.12.2026, 20-12-26, may be D/M or M/D
  {
    re: /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/g,
    build: (m) => {
      const y = year(m[3]);
      return [
        [y, +m[2], +m[1]],
        [y, +m[1], +m[2]],
      ];
    },
  },
  // 20 Dec 2026, 20-Dec-26, 20 de diciembre de 2026, 20. Dezember 2026, 20th December, 2026
  {
    re: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th|er|º)?\\.?[\\s\\-/]*(?:de\\s+)?(${MONTH_ALT})(?![a-zà-ÿ])\\.?(?:[\\s\\-/,]*(?:de\\s+)?(\\d{4}|\\d{2})\\b)?`, 'giu'),
    build: (m, recv) => {
      const mo = MONTHS[m[2].toLowerCase()];
      const y = m[3] ? year(m[3]) : inferYear(mo, +m[1], recv);
      return [[y, mo, +m[1]]];
    },
  },
  // Dec 20, 2026 | December 20 2026 | Dec 20
  {
    re: new RegExp(`(?<![a-zà-ÿ])(${MONTH_ALT})(?![a-zà-ÿ])\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, 'giu'),
    build: (m, recv) => {
      const mo = MONTHS[m[1].toLowerCase()];
      const y = m[3] ? +m[3] : inferYear(mo, +m[2], recv);
      return [[y, mo, +m[2]]];
    },
  },
];

type Ymd = [number, number, number];

function year(s: string): number {
  const n = +s;
  return s.length === 2 ? 2000 + n : n;
}

function inferYear(month: number, day: number, recv: Date): number {
  const y = recv.getUTCFullYear();
  // "Dec 30" in an email received Jan 2 belongs to last year.
  const candidate = Date.UTC(y, month - 1, day);
  return candidate - recv.getTime() > 7 * 86400000 ? y - 1 : y;
}

function valid([y, m, d]: Ymd): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1990 || y > 2100) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1;
}

function iso([y, m, d]: Ymd): string {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Days between a candidate date and the received time; negative = before. */
function offsetDays(ymd: Ymd, recv: Date): number {
  return (Date.UTC(ymd[0], ymd[1] - 1, ymd[2]) - Date.UTC(recv.getUTCFullYear(), recv.getUTCMonth(), recv.getUTCDate())) / 86400000;
}

const PLAUSIBLE_BEFORE_DAYS = 60;
const PLAUSIBLE_AFTER_DAYS = 2;

export function findDates(text: string, receivedAt: Date, preferMonthFirst = false): DateCandidate[] {
  const out: DateCandidate[] = [];
  const taken: [number, number][] = [];
  for (const { re, build } of PATTERNS) {
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (taken.some(([a, b]) => start < b && end > a)) continue;
      const options = build(m, receivedAt).filter(valid);
      if (!options.length) continue;
      const plausible = options.filter((o) => {
        const d = offsetDays(o, receivedAt);
        return d >= -PLAUSIBLE_BEFORE_DAYS && d <= PLAUSIBLE_AFTER_DAYS;
      });
      const distinct = [...new Set(plausible.map(iso))];
      let chosen: Ymd;
      let ambiguous = false;
      if (distinct.length === 1) chosen = plausible[0];
      else if (distinct.length > 1) {
        // Both readings fall in the window: take the one closest to when the email arrived,
        // or month-first if the sender's locale says so. Flag it either way.
        const sorted = [...plausible].sort((a, b) => Math.abs(offsetDays(a, receivedAt)) - Math.abs(offsetDays(b, receivedAt)));
        chosen = preferMonthFirst && options.length === 2 ? options[1] : sorted[0];
        ambiguous = true;
      } else {
        // Nothing plausible (old email, or a date that isn't the transaction date). Keep the first reading, flagged.
        chosen = options[0];
        ambiguous = true;
      }
      taken.push([start, end]);
      out.push({ date: iso(chosen), ambiguous, index: start });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

export function receivedDate(receivedAt: Date): string {
  return receivedAt.toISOString().slice(0, 10);
}

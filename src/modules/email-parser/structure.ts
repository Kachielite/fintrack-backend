import { parse as parseHtml, HTMLElement, Node, NodeType } from 'node-html-parser';
import { classifyLabel, isKnownLabel } from './labels';
import type { EmailInput, Pair } from './types';

/**
 * Layer 1: read the email's structure before it is flattened.
 * Most alerts are a label/value table or "Label: value" lines, so we collect those
 * pairs and let the label dictionary decide what each one means.
 */
export interface Extracted {
  pairs: Pair[];
  /** Readable text with one block per line and table cells separated by tabs. */
  text: string;
}

export function extractStructure(email: EmailInput): Extracted {
  const pairs: Pair[] = [];
  let text = '';

  if (email.html) {
    const root = parseHtml(email.html.replace(/<!DOCTYPE[^>]*>/gi, ''), { comment: false, blockTextElements: { script: false, style: false } });
    pairs.push(...tablePairs(root));
    text = htmlToLines(root);
  }
  if (!text.trim() && email.text) text = email.text;
  // Some senders put the real content only in the text part; read both.
  if (email.html && email.text && email.text.trim().length > 0) {
    const htmlTextLen = text.replace(/\s+/g, '').length;
    if (htmlTextLen < 40) text = email.text;
  }

  text = cleanText(text);
  pairs.push(...linePairs(text));
  return { pairs: dedupe(pairs), text };
}

// ---------- HTML tables ----------

function cellText(el: HTMLElement): string {
  return collapse(htmlToLines(el).replace(/\n|\t/g, ' '));
}

function tablePairs(root: HTMLElement): Pair[] {
  const out: Pair[] = [];
  for (const tr of root.querySelectorAll('tr')) {
    const cells = tr.childNodes.filter(
      (n): n is HTMLElement => n.nodeType === NodeType.ELEMENT_NODE && /^(td|th)$/i.test((n as HTMLElement).tagName),
    );
    if (cells.length < 2) continue;
    const texts = cells.map(cellText);
    for (let i = 0; i < texts.length - 1; i++) {
      const label = texts[i];
      const value = texts[i + 1];
      if (!label || !value || label.length > 45) continue;
      const looksLikeLabel = isKnownLabel(label) || /[:：]\s*$/.test(label);
      if (looksLikeLabel && !isKnownLabel(value)) {
        out.push({ label: label.replace(/[:：]\s*$/, ''), value, source: 'table' });
        i++; // consume the value cell
      }
    }
  }
  return out;
}

// ---------- HTML -> lines ----------

const BLOCK = new Set([
  'p', 'div', 'br', 'tr', 'table', 'tbody', 'thead', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'section', 'article', 'header', 'footer', 'center', 'blockquote', 'pre', 'hr', 'dl', 'dt', 'dd',
]);

export function htmlToLines(node: Node): string {
  let out = '';
  const walk = (n: Node) => {
    if (n.nodeType === NodeType.TEXT_NODE) {
      out += decodeEntities(n.rawText);
      return;
    }
    if (n.nodeType !== NodeType.ELEMENT_NODE) return;
    const el = n as HTMLElement;
    const tag = el.tagName?.toLowerCase() ?? '';
    if (tag === 'style' || tag === 'script' || tag === 'head' || tag === 'title') return;
    if (tag === 'td' || tag === 'th') out += '\t';
    if (BLOCK.has(tag)) out += '\n';
    for (const c of el.childNodes) walk(c);
    if (BLOCK.has(tag) || tag === 'dt') out += '\n';
  };
  walk(node);
  return out;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;|&#160;|&#xa0;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&pound;/gi, '£')
    .replace(/&euro;/gi, '€')
    .replace(/&yen;/gi, '¥')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

// ---------- text lines ----------

function cleanText(t: string): string {
  return t
    .replace(/\r/g, '')
    .replace(/[   ]/g, ' ')
    .split('\n')
    .map((l) => l.replace(/[ 　]+/g, ' ').replace(/\t+/g, '\t').replace(/^[\s\t]+|[\s\t]+$/g, ''))
    .filter((l, i, arr) => l !== '' || (i > 0 && arr[i - 1] !== ''))
    .join('\n')
    .trim();
}

function linePairs(text: string): Pair[] {
  const out: Pair[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    // Tabs and wide gaps separate cells; treat each segment on its own.
    const segments = lines[i].split(/\t| {3,}| \| /).map((s) => s.trim()).filter(Boolean);

    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s];
      // "Label: value" (also handles several pairs on one line: "Amount: 5.00 Balance: 9.00")
      const inline = splitInlinePairs(seg);
      if (inline.length) {
        out.push(...inline);
        continue;
      }
      // "Label<TAB>value", a table rendered as text
      if (s + 1 < segments.length && isKnownLabel(seg) && !isKnownLabel(segments[s + 1])) {
        out.push({ label: seg, value: segments[s + 1], source: 'line' });
        s++;
        continue;
      }
      // "Label - value"
      const dash = seg.match(/^(.{2,40}?)\s+[-\u2013\u2014]\s+(.+)$/);
      if (dash && isKnownLabel(dash[1])) out.push({ label: dash[1], value: dash[2], source: 'line' });
    }

    // Label alone on a line, value on the next line
    const whole = lines[i].replace(/[:：]\s*$/, '').trim();
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    const next = lines[j]?.trim();
    if (segments.length === 1 && isKnownLabel(whole) && next && !isKnownLabel(next.replace(/[:：]\s*$/, '')) && next.length < 400) {
      out.push({ label: whole, value: next, source: 'stacked' });
    }
  }
  return out;
}

function splitInlinePairs(seg: string): Pair[] {
  const idx = seg.search(/[:：]/);
  if (idx <= 0) return [];
  const re = /([^\s:：][^:：]{0,40}?)\s*[:：]\s*/g;
  const marks: { label: string; start: number; end: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(seg))) {
    // The label is the tail of the matched text that classifies (allows "... Balance: 9.00").
    const words = m[1].trim().split(/\s+/);
    let found: string | null = null;
    for (let k = Math.max(0, words.length - 5); k < words.length; k++) {
      const cand = words.slice(k).join(' ');
      if (classifyLabel(cand)) {
        found = cand;
        break;
      }
    }
    const label = found ?? (marks.length === 0 ? m[1].trim() : null);
    if (!label) continue;
    // Skip "10:45" style times.
    if (/\d$/.test(label) && /^\d/.test(seg.slice(m.index + m[0].length))) continue;
    const labelStart = m.index + m[0].indexOf(label);
    marks.push({ label, start: labelStart, end: m.index + m[0].length });
  }
  if (!marks.length) return [];
  const out: Pair[] = [];
  for (let k = 0; k < marks.length; k++) {
    const value = seg.slice(marks[k].end, k + 1 < marks.length ? marks[k + 1].start : undefined).trim();
    if (value && marks[k].label.length <= 40) out.push({ label: marks[k].label, value, source: 'line' });
  }
  return out;
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function dedupe(pairs: Pair[]): Pair[] {
  const seen = new Set<string>();
  return pairs.filter((p) => {
    const k = `${p.label.toLowerCase()}|${p.value}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

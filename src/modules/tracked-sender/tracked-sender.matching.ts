import { ITrackedSender } from './tracked-sender.interface';

const EMAIL_RE = /^[^\s@]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/;
const DOMAIN_RE = /^@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/;

/**
 * Normalizes what a user typed into a tracked-sender value: a full address,
 * or a whole domain as "@bank.com". Accepts "bank.com" and "@bank.com" for a
 * domain. Returns null when it is neither.
 */
export function normalizeSender(input: string): string | null {
  let v = input.trim().toLowerCase();
  const angle = v.match(/<([^>]+)>/);
  if (angle) v = angle[1].trim();
  if (!v.includes('@')) v = `@${v}`;
  if (EMAIL_RE.test(v) || DOMAIN_RE.test(v)) return v;
  return null;
}

/**
 * Finds the tracked sender an email address belongs to. An exact address
 * wins over a domain; a domain entry also matches its subdomains
 * ("@bank.com" covers "alerts@mail.bank.com"). Disabled entries never match.
 */
export function matchTrackedSender<T extends Pick<ITrackedSender, 'sender' | 'enabled'>>(
  senders: T[],
  email: string,
): T | null {
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  if (at < 0) return null;
  const domain = address.slice(at + 1);
  const enabled = senders.filter((s) => s.enabled);

  const exact = enabled.find((s) => s.sender === address);
  if (exact) return exact;

  let best: T | null = null;
  for (const s of enabled) {
    if (!s.sender.startsWith('@')) continue;
    const d = s.sender.slice(1);
    if (domain === d || domain.endsWith(`.${d}`)) {
      if (!best || d.length > best.sender.length - 1) best = s;
    }
  }
  return best;
}

/** Gmail search fragment for the senders, e.g. from:(a@b.com OR c.com). */
export function gmailFromQuery(senders: Pick<ITrackedSender, 'sender' | 'enabled'>[]): string | null {
  const terms = senders.filter((s) => s.enabled).map((s) => (s.sender.startsWith('@') ? s.sender.slice(1) : s.sender));
  if (terms.length === 0) return null;
  return `from:(${[...new Set(terms)].join(' OR ')})`;
}

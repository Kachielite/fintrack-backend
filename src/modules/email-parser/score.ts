import type { Expected, ParseResult } from './types';

export type ScoredField = 'is_transaction' | 'amount' | 'currency' | 'type' | 'date' | 'merchant' | 'balance' | 'account_mask' | 'own_transfer';

export interface FieldCheck {
  field: ScoredField;
  expected: unknown;
  got: unknown;
  ok: boolean;
}

export function scoreSample(got: ParseResult, exp: Expected): FieldCheck[] {
  const checks: FieldCheck[] = [{ field: 'is_transaction', expected: exp.is_transaction, got: got.is_transaction, ok: got.is_transaction === exp.is_transaction }];
  if (!exp.is_transaction || !got.is_transaction) return checks;

  const push = (field: ScoredField, expected: unknown, gotV: unknown, ok: boolean) => checks.push({ field, expected, got: gotV, ok });

  push('amount', exp.amount, got.amount, exp.amount != null && got.amount != null && Math.abs(exp.amount - got.amount) < 0.005);
  push('currency', exp.currency, got.currency, exp.currency === got.currency);
  push('type', exp.type, got.type, exp.type === got.type);
  if (exp.date !== undefined) push('date', exp.date, got.date, exp.date === got.date);
  if (exp.merchant !== undefined) push('merchant', exp.merchant, got.merchant, merchantMatches(exp.merchant, got.merchant));
  // null in expected = "this email has no balance / account mask"; undefined = not labelled, skip.
  if (exp.balance !== undefined) push('balance', exp.balance, got.balance, exp.balance === null ? got.balance == null : got.balance != null && Math.abs(exp.balance - got.balance) < 0.005);
  if (exp.account_mask !== undefined) push('account_mask', exp.account_mask, got.account_mask, (exp.account_mask ?? undefined) === got.account_mask);
  if (exp.own_transfer !== undefined) push('own_transfer', exp.own_transfer, got.own_transfer ?? false, exp.own_transfer === (got.own_transfer ?? false));
  return checks;
}

/** Merchants are compared loosely: "Blue Bottle Coffee" ≈ "Blue Bottle Coffee Oakland". */
export function merchantMatches(expected: string | null | undefined, got: string | undefined): boolean {
  if (!expected || !got) return !expected && !got;
  // Lowercase, strip accents and punctuation, and drop web suffixes so "Apple.com" equals "Apple".
  const norm = (s: string) =>
    s.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\b(com|net|org|co|io)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const a = norm(expected);
  const b = norm(got);
  if (!a || !b) return false;
  if (a === b) return true;
  // Both directions must mostly agree: missing words AND extra junk words both count against it.
  const ta = new Set(a.split(' '));
  const tb = new Set(b.split(' '));
  const inter = [...ta].filter((t) => tb.has(t)).length;
  return inter / ta.size >= 0.6 && inter / tb.size >= 0.6;
}

/**
 * Rule-based bank alert parser (no AI, no network, no I/O).
 *
 * Ported from the `parser-lab` prototype, where it is tested against synthetic
 * alerts from 14 countries and real Access Bank and Stanbic IBTC alerts.
 * Reads label/value structure first (HTML tables, "Label: value" lines),
 * falls back to sentence parsing, then validates the result and returns a
 * status:
 *   - ok:              safe to save without asking the user
 *   - review:          save, but ask the user to confirm (see `issues`)
 *   - fail:            looks like a transaction but no amount could be read
 *   - not_transaction: OTPs, promos, statements, fee notices and the like
 *
 * Not wired into ingestion yet (that is BE-B2 in fintrack-email-access-plan.md).
 */
export { parseEmail } from './parse';
export { scoreSample, merchantMatches } from './score';
export type { EmailInput, ParseResult, Expected, Pair, Field, TxType } from './types';

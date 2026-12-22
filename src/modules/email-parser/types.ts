/** One email, normalized from whatever format the sample arrived in (.eml, .json, .html, .txt). */
export interface EmailInput {
  id: string;
  from: string;
  subject: string;
  receivedAt: Date;
  html?: string;
  text?: string;
  /** The account holder's name, when the caller knows it (e.g. the app user's profile). Used to spot own-account transfers. */
  holderName?: string;
}

/** A label/value pair found in the email's structure (table row, "Label: value" line, ...). */
export interface Pair {
  label: string;
  value: string;
  source: 'table' | 'line' | 'stacked';
}

export type Field =
  | 'amount'
  | 'currency'
  | 'type'
  | 'merchant'
  | 'date'
  | 'balance'
  | 'account_mask'
  | 'reference';

export type TxType = 'debit' | 'credit';

export interface ParseResult {
  is_transaction: boolean;
  /** Money moved between the account holder's own accounts. Not spending or income. */
  own_transfer?: boolean;
  amount?: number;
  currency?: string;
  type?: TxType;
  merchant?: string;
  /** YYYY-MM-DD (time is not scored, alerts disagree too often on timezone). */
  date?: string;
  balance?: number;
  account_mask?: string;
  reference?: string;
  /** Which layer produced each field, for debugging. */
  sources: Partial<Record<Field, string>>;
  /** Problems the validator found. Empty = confident. */
  issues: string[];
  /** ok = trust it; review = usable but flag for the user; fail = could not parse. */
  status: 'ok' | 'review' | 'fail' | 'not_transaction';
  /** The pairs layer 1 found, printed with --verbose. */
  pairs?: Pair[];
}

/** Ground truth, stored next to a sample as <name>.expected.json */
export interface Expected {
  is_transaction: boolean;
  amount?: number;
  currency?: string;
  type?: TxType;
  /** null = the email genuinely names no merchant; the parser should return none (and flag it). */
  merchant?: string | null;
  date?: string;
  balance?: number | null;
  account_mask?: string | null;
  /** true = money moved between the holder's own accounts. Omit when not labelled. */
  own_transfer?: boolean;
  /** false = drafted by `npm run draft`, not yet checked by a human. Unverified files are not scored. */
  verified: boolean;
  notes?: string;
}

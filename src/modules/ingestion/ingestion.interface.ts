export interface IProcessedEmail {
  id: number;
  emailConnectionId: number;
  gmailMessageId: string;
  processedAt: Date;
  outcome: string;
  transactionId: number | null;
  retryCount: number;
}

export interface ICreateProcessedEmail {
  emailConnectionId: number;
  gmailMessageId: string;
  // unparsed: looked like a transaction but no amount could be read (not retried).
  // unknown_sender: a transaction from a sender that isn't a known bank (skipped).
  outcome: 'parsed' | 'non_transaction' | 'failed' | 'unparsed' | 'unknown_sender';
  transactionId?: number;
}

export interface IConnectionStats {
  emailsScanned: number;
  transactionsExtracted: number;
  nonTransactions: number;
  failed: number;
  /** Bank emails the parser couldn't read (kept for a future retry). */
  unparsed: number;
  /** Emails skipped because the sender isn't one of the user's banks. */
  unknownSender: number;
  /** Transactions saved but flagged for the user to check. */
  needsReview: number;
  /** @deprecated Email transactions all come from the rule parser now; equals transactionsExtracted. Kept for the current app. */
  byRegex: number;
  /** @deprecated Always 0: AI no longer reads email. Kept for the current app. */
  byAi: number;
}

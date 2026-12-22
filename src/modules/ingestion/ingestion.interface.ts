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
  byRegex: number;
  byAi: number;
}

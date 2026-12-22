import { inject, injectable } from 'tsyringe';
import { and, eq, gte, lte, sql } from 'drizzle-orm';
import Database from '@/common/lib/database';
import { AiUsageLogSchema, AdminSnapshotSchema, AdminUserSchema } from './admin.schema';
import { IAiUsageLog, IAdminUser, ILogAiUsage } from './admin.interface';

// ── AI Usage Repository (injected into all OpenAI-calling services) ──────────

export interface IAiUsageRepository {
  log(data: ILogAiUsage): Promise<void>;
  findByPeriod(from: Date, to: Date): Promise<IAiUsageLog[]>;
}

@injectable()
export class AiUsageRepositoryImpl implements IAiUsageRepository {
  constructor(@inject(Database) private db: Database) {}

  async log(data: ILogAiUsage): Promise<void> {
    await this.db.client.insert(AiUsageLogSchema).values({
      operation: data.operation,
      promptTokens: data.promptTokens,
      completionTokens: data.completionTokens,
      totalTokens: data.totalTokens,
      modelUsed: data.modelUsed,
      userId: data.userId ?? null,
      transactionId: data.transactionId ?? null,
      templateId: data.templateId ?? null,
    });
  }

  async findByPeriod(from: Date, to: Date): Promise<IAiUsageLog[]> {
    return (await this.db.client
      .select()
      .from(AiUsageLogSchema)
      .where(and(gte(AiUsageLogSchema.createdAt, from), lte(AiUsageLogSchema.createdAt, to)))) as IAiUsageLog[];
  }
}

// ── Admin Analytics Repository ───────────────────────────────────────────────

export interface IAdminRepository {
  getTransactionStats(): Promise<{
    totalCount: number;
    count30d: number;
    /** Email transactions saved without needing a check (last 30 days). */
    autoSaved30d: number;
    /** Email transactions saved but flagged for the user to check (last 30 days). */
    needsReview30d: number;
    failedIngestion30d: number;
    unverifiedCount: number;
  }>;
  getUserStats(): Promise<{
    total: number;
    active30d: number;
    planFree: number;
    planPro: number;
    planPremium: number;
    onboardingComplete: number;
    emailConnected: number;
    newUsers30d: number;
    signedUp: number;
    firstTransactionParsed: number;
    usersWithTx7d: number;
    usersWithTx30d: number;
  }>;
  getIngestionStats(): Promise<{
    connectionsTotal: number;
    connectionsActive: number;
    connectionsStale: number;
    connectionsRevoked: number;
    connectionsExpired: number;
    /** Active connections whose Gmail push watch is current (instant sync working). */
    pushWatching: number;
    /** Active connections whose user has no enabled tracked sender, so nothing can be fetched. */
    noTrackedSenders: number;
    lastEmailAt: Date | null;
    staleList: { connectionId: number; gmailAddress: string; lastSyncedAt: Date | null; status: string }[];
    emailsProcessed30d: number;
    emailsFailed30d: number;
    emailsNonTx30d: number;
    emailsParsed30d: number;
    emailsUnparsed30d: number;
    emailsUnknownSender30d: number;
  }>;
  /** Why parsed transactions were flagged for review, last 30 days, most common first. */
  getReviewReasons30d(): Promise<{ reason: string; count: number }[]>;
  getAiTokenStats(from: Date, to: Date): Promise<{
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    callCount: number;
  }>;
  /** Per active connection: bank emails the parser read vs couldn't read, in the window. */
  getConnectionParseStats(windowHours: number): Promise<{
    connectionId: number; userId: number; gmailAddress: string;
    bankEmails: number; parsed: number; unparsed: number;
  }[]>;
  getIngestionTimeline(from: Date, to: Date): Promise<any[]>;
  getTransactionVolume(from: Date, to: Date): Promise<any>;
  getFullUserStats(): Promise<any>;
  getAiUsageByPeriod(from: Date, to: Date): Promise<any>;
  saveSnapshot(data: unknown): Promise<void>;
  findAdminByEmail(email: string): Promise<IAdminUser | null>;
  findAdminById(id: number): Promise<IAdminUser | null>;
  updateAdminPassword(id: number, passwordHash: string): Promise<void>;
}

@injectable()
export class AdminRepositoryImpl implements IAdminRepository {
  constructor(@inject(Database) private db: Database) {}

  private get db_() { return this.db.client; }

  private thirtyDaysAgo(): Date {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return d;
  }

  private sevenDaysAgo(): Date {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return d;
  }

  private async exec1(query: Parameters<typeof this.db_['execute']>[0]): Promise<any> {
    const result = await this.db_.execute(query);
    return (result.rows[0] ?? {}) as any;
  }

  private async execMany(query: Parameters<typeof this.db_['execute']>[0]): Promise<any[]> {
    const result = await this.db_.execute(query);
    return result.rows as any[];
  }

  async getTransactionStats() {
    const ago30 = this.thirtyDaysAgo();

    const row = await this.exec1(sql`
      SELECT
        COUNT(*)::int                                                         AS total_count,
        COUNT(*) FILTER (WHERE created_at >= ${ago30})::int                  AS count_30d,
        COUNT(*) FILTER (
          WHERE created_at >= ${ago30} AND email_connection_id IS NOT NULL AND status = 'verified'
        )::int                                                                AS auto_saved_30d,
        COUNT(*) FILTER (
          WHERE created_at >= ${ago30} AND email_connection_id IS NOT NULL AND status = 'review'
        )::int                                                                AS needs_review_30d,
        COUNT(*) FILTER (WHERE status = 'unverified')::int                   AS unverified_count
      FROM transactions
    `);

    const failRow = await this.exec1(sql`
      SELECT COUNT(*)::int AS failed FROM processed_emails
      WHERE outcome = 'failed' AND processed_at >= ${ago30}
    `);

    return {
      totalCount: Number(row.total_count),
      count30d: Number(row.count_30d),
      autoSaved30d: Number(row.auto_saved_30d),
      needsReview30d: Number(row.needs_review_30d),
      failedIngestion30d: Number(failRow.failed),
      unverifiedCount: Number(row.unverified_count),
    };
  }

  async getUserStats() {
    const ago30 = this.thirtyDaysAgo();
    const ago7 = this.sevenDaysAgo();

    const row = await this.exec1(sql`
      SELECT
        COUNT(*)::int                                                           AS total,
        COUNT(*) FILTER (WHERE created_at >= ${ago30})::int                    AS new_30d,
        COUNT(*) FILTER (WHERE plan_tier = 'free')::int                        AS plan_free,
        COUNT(*) FILTER (WHERE plan_tier = 'pro')::int                         AS plan_pro,
        COUNT(*) FILTER (WHERE plan_tier = 'premium')::int                     AS plan_premium,
        COUNT(*) FILTER (WHERE onboarding_complete = true)::int                AS onboarding_complete,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM email_connections ec WHERE ec.user_id = users.id AND ec.status = 'active'
        ))::int                                                                AS email_connected
      FROM users
    `);

    const activeRow = await this.exec1(sql`
      SELECT
        COUNT(DISTINCT user_id) FILTER (WHERE transaction_date >= ${ago30})::int AS active_30d,
        COUNT(DISTINCT user_id) FILTER (WHERE transaction_date >= ${ago7})::int  AS active_7d
      FROM transactions
    `);

    const funnelRow = await this.exec1(sql`
      SELECT
        (SELECT COUNT(*)::int FROM users)                                       AS signed_up,
        (SELECT COUNT(DISTINCT user_id)::int FROM email_connections)           AS email_connected,
        (SELECT COUNT(*)::int FROM users WHERE onboarding_complete = true)     AS onboarding_complete,
        (SELECT COUNT(DISTINCT user_id)::int FROM transactions)                AS first_transaction_parsed
    `);

    return {
      total: Number(row.total),
      newUsers30d: Number(row.new_30d),
      planFree: Number(row.plan_free),
      planPro: Number(row.plan_pro),
      planPremium: Number(row.plan_premium),
      onboardingComplete: Number(row.onboarding_complete),
      emailConnected: Number(row.email_connected),
      active30d: Number(activeRow.active_30d),
      signedUp: Number(funnelRow.signed_up),
      firstTransactionParsed: Number(funnelRow.first_transaction_parsed),
      usersWithTx30d: Number(activeRow.active_30d),
      usersWithTx7d: Number(activeRow.active_7d),
    };
  }

  async getIngestionStats() {
    const ago24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const ago30 = this.thirtyDaysAgo();

    const staleRows = await this.execMany(sql`
      SELECT id, gmail_address, last_synced_at, status
      FROM email_connections
      WHERE status = 'active'
        AND (last_synced_at IS NULL OR last_synced_at < ${ago24h})
    `);

    const connRow = await this.exec1(sql`
      SELECT
        COUNT(*)::int                                                             AS total,
        COUNT(*) FILTER (WHERE status = 'active')::int                           AS active,
        COUNT(*) FILTER (
          WHERE status = 'active'
            AND (last_synced_at IS NULL OR last_synced_at < ${ago24h})
        )::int                                                                   AS stale,
        COUNT(*) FILTER (WHERE status = 'revoked')::int                          AS revoked,
        COUNT(*) FILTER (WHERE status = 'expired')::int                          AS expired,
        COUNT(*) FILTER (
          WHERE status = 'active' AND gmail_watch_expires_at > now()
        )::int                                                                   AS push_watching,
        COUNT(*) FILTER (
          WHERE status = 'active' AND NOT EXISTS (
            SELECT 1 FROM user_tracked_senders s
            WHERE s.user_id = email_connections.user_id AND s.enabled
          )
        )::int                                                                   AS no_senders
      FROM email_connections
    `);

    const lastRow = await this.exec1(sql`SELECT MAX(processed_at) AS last FROM processed_emails`);

    const pipeRow = await this.exec1(sql`
      SELECT
        COUNT(*)::int                                                              AS total,
        COUNT(*) FILTER (WHERE outcome = 'failed')::int                           AS failed,
        COUNT(*) FILTER (WHERE outcome = 'non_transaction')::int                  AS non_tx,
        COUNT(*) FILTER (WHERE outcome = 'parsed')::int                           AS parsed,
        COUNT(*) FILTER (WHERE outcome = 'unparsed')::int                         AS unparsed,
        COUNT(*) FILTER (WHERE outcome = 'unknown_sender')::int                   AS unknown_sender
      FROM processed_emails WHERE processed_at >= ${ago30}
    `);

    return {
      connectionsTotal: Number(connRow.total),
      connectionsActive: Number(connRow.active),
      connectionsStale: Number(connRow.stale),
      connectionsRevoked: Number(connRow.revoked),
      connectionsExpired: Number(connRow.expired),
      pushWatching: Number(connRow.push_watching),
      noTrackedSenders: Number(connRow.no_senders),
      lastEmailAt: lastRow.last ? new Date(lastRow.last) : null,
      staleList: staleRows.map((r: any) => ({
        connectionId: r.id,
        gmailAddress: r.gmail_address,
        lastSyncedAt: r.last_synced_at,
        status: r.status,
      })),
      emailsProcessed30d: Number(pipeRow.total),
      emailsFailed30d: Number(pipeRow.failed),
      emailsNonTx30d: Number(pipeRow.non_tx),
      emailsParsed30d: Number(pipeRow.parsed),
      emailsUnparsed30d: Number(pipeRow.unparsed),
      emailsUnknownSender30d: Number(pipeRow.unknown_sender),
    };
  }

  async getReviewReasons30d() {
    const rows = await this.execMany(sql`
      SELECT reason, COUNT(*)::int AS count
      FROM transactions, unnest(review_reasons) AS reason
      WHERE created_at >= ${this.thirtyDaysAgo()}
      GROUP BY reason
      ORDER BY count DESC, reason
    `);
    return rows.map((r: any) => ({ reason: String(r.reason), count: Number(r.count) }));
  }

  async getAiTokenStats(from: Date, to: Date) {
    const row = await this.exec1(sql`
      SELECT
        COALESCE(SUM(prompt_tokens), 0)::int      AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0)::int  AS completion_tokens,
        COALESCE(SUM(total_tokens), 0)::int       AS total_tokens,
        COUNT(*)::int                             AS call_count
      FROM ai_usage_logs WHERE created_at >= ${from} AND created_at <= ${to}
    `);
    return {
      promptTokens: Number(row.prompt_tokens),
      completionTokens: Number(row.completion_tokens),
      totalTokens: Number(row.total_tokens),
      callCount: Number(row.call_count),
    };
  }

  async getConnectionParseStats(windowHours: number) {
    const since = new Date(Date.now() - windowHours * 60 * 60 * 1000);
    const rows = await this.execMany(sql`
      SELECT
        ec.id                                                         AS connection_id,
        ec.user_id                                                    AS user_id,
        ec.gmail_address                                              AS gmail_address,
        COUNT(pe.id) FILTER (WHERE pe.outcome = 'parsed')::int        AS parsed,
        COUNT(pe.id) FILTER (WHERE pe.outcome = 'unparsed')::int      AS unparsed
      FROM email_connections ec
      JOIN processed_emails pe
        ON pe.email_connection_id = ec.id AND pe.processed_at >= ${since}
      WHERE ec.status = 'active'
      GROUP BY ec.id, ec.user_id, ec.gmail_address
    `);
    return rows
      .map((r: any) => ({
        connectionId: Number(r.connection_id),
        userId: Number(r.user_id),
        gmailAddress: r.gmail_address,
        parsed: Number(r.parsed),
        unparsed: Number(r.unparsed),
        bankEmails: Number(r.parsed) + Number(r.unparsed),
      }))
      .filter((r) => r.bankEmails > 0);
  }

  async getIngestionTimeline(from: Date, to: Date) {
    const rows = await this.execMany(sql`
      SELECT
        DATE(pe.processed_at)::text AS date,
        COUNT(*) FILTER (WHERE pe.outcome = 'parsed')::int          AS parsed,
        COUNT(*) FILTER (WHERE pe.outcome = 'failed')::int          AS failed,
        COUNT(*) FILTER (WHERE pe.outcome = 'unparsed')::int        AS unparsed,
        COUNT(*) FILTER (WHERE pe.outcome = 'unknown_sender')::int  AS unknown_sender,
        COUNT(DISTINCT t.id) FILTER (WHERE t.status = 'verified')::int AS auto_saved,
        COUNT(DISTINCT t.id) FILTER (WHERE t.status = 'review')::int   AS needs_review
      FROM processed_emails pe
      LEFT JOIN transactions t ON t.id = pe.transaction_id
      WHERE pe.processed_at >= ${from} AND pe.processed_at <= ${to}
      GROUP BY DATE(pe.processed_at)
      ORDER BY DATE(pe.processed_at)
    `);
    return rows.map((r: any) => ({
      date: r.date,
      parsed: Number(r.parsed),
      failed: Number(r.failed),
      unparsed: Number(r.unparsed),
      unknown_sender: Number(r.unknown_sender),
      auto_saved: Number(r.auto_saved),
      needs_review: Number(r.needs_review),
    }));
  }

  async getTransactionVolume(from: Date, to: Date) {
    const totals = await this.exec1(sql`
      SELECT
        COUNT(*)::int                                                AS total_count,
        COUNT(*) FILTER (WHERE amount < 0)::int                     AS debit_count,
        COUNT(*) FILTER (WHERE amount >= 0)::int                    AS credit_count,
        COALESCE(SUM(ABS(ref_amount)) FILTER (WHERE amount < 0), 0) AS total_debit_ref,
        COALESCE(SUM(ref_amount) FILTER (WHERE amount >= 0), 0)     AS total_credit_ref
      FROM transactions
      WHERE transaction_date >= ${from} AND transaction_date <= ${to}
    `);

    const totalCount = Number(totals.total_count) || 1;

    const byBank = await this.execMany(sql`
      SELECT b.name AS bank_name, COUNT(t.id)::int AS cnt,
             COALESCE(SUM(ABS(t.ref_amount)), 0) AS total_ref
      FROM transactions t JOIN banks b ON b.id = t.bank_id
      WHERE t.transaction_date >= ${from} AND t.transaction_date <= ${to}
      GROUP BY b.name ORDER BY total_ref DESC
    `);

    const byCurrency = await this.execMany(sql`
      SELECT currency, COUNT(*)::int AS cnt,
             COALESCE(SUM(ABS(amount)), 0) AS total_native,
             COALESCE(SUM(ABS(ref_amount)), 0) AS total_ref
      FROM transactions
      WHERE transaction_date >= ${from} AND transaction_date <= ${to}
      GROUP BY currency ORDER BY total_ref DESC
    `);

    const byCategory = await this.execMany(sql`
      SELECT category, COUNT(*)::int AS cnt,
             COALESCE(SUM(ABS(ref_amount)), 0) AS total_ref
      FROM transactions
      WHERE transaction_date >= ${from} AND transaction_date <= ${to} AND amount < 0
      GROUP BY category ORDER BY total_ref DESC
    `);

    return {
      totals: {
        count: Number(totals.total_count),
        debit_count: Number(totals.debit_count),
        credit_count: Number(totals.credit_count),
        total_debit_ref: Number(totals.total_debit_ref),
        total_credit_ref: Number(totals.total_credit_ref),
      },
      by_bank: byBank.map((r: any) => ({
        bank_name: r.bank_name,
        count: Number(r.cnt),
        total_ref: Number(r.total_ref),
        pct_of_total: parseFloat(((r.cnt / totalCount) * 100).toFixed(2)),
      })),
      by_currency: byCurrency.map((r: any) => ({
        currency: r.currency,
        count: Number(r.cnt),
        total_native: Number(r.total_native),
        total_ref: Number(r.total_ref),
      })),
      by_category: byCategory.map((r: any) => ({
        category: r.category,
        count: Number(r.cnt),
        total_ref: Number(r.total_ref),
        pct_of_total: parseFloat(((r.cnt / totalCount) * 100).toFixed(2)),
      })),
    };
  }

  async getFullUserStats() {
    return this.getUserStats();
  }

  async getAiUsageByPeriod(from: Date, to: Date) {
    // Grouped by model_used in addition to the usual bucket (operation/date)
    // so the service layer can price each row with its own model's actual
    // rate instead of one flat rate applied to the whole aggregate - see
    // fintrack-backend#141. The service layer collapses these back into one
    // entry per bucket for the response shape callers expect.
    const byOperation = await this.execMany(sql`
      SELECT
        operation,
        model_used,
        COUNT(*)::int                      AS call_count,
        SUM(prompt_tokens)::int            AS prompt_tokens,
        SUM(completion_tokens)::int        AS completion_tokens,
        SUM(total_tokens)::int             AS total_tokens
      FROM ai_usage_logs
      WHERE created_at >= ${from} AND created_at <= ${to}
      GROUP BY operation, model_used
    `);

    const trend = await this.execMany(sql`
      SELECT
        DATE(created_at)::text             AS date,
        model_used,
        SUM(total_tokens)::int             AS total_tokens,
        COUNT(*)::int                      AS call_count,
        SUM(prompt_tokens)::int            AS prompt_tokens,
        SUM(completion_tokens)::int        AS completion_tokens
      FROM ai_usage_logs
      WHERE created_at >= ${from} AND created_at <= ${to}
      GROUP BY DATE(created_at), model_used
      ORDER BY DATE(created_at), model_used
    `);

    const ago30 = this.thirtyDaysAgo();
    const costTrend = await this.execMany(sql`
      SELECT
        DATE(al.created_at)::text AS date,
        al.model_used,
        SUM(al.prompt_tokens)::int AS prompt_tokens,
        SUM(al.completion_tokens)::int AS completion_tokens,
        COUNT(DISTINCT t.id)::int AS tx_count
      FROM ai_usage_logs al
      LEFT JOIN transactions t ON DATE(t.transaction_date) = DATE(al.created_at)
      WHERE al.created_at >= ${ago30}
      GROUP BY DATE(al.created_at), al.model_used
      ORDER BY DATE(al.created_at), al.model_used
    `);

    return { byOperation, trend, costTrend };
  }

  async saveSnapshot(data: unknown): Promise<void> {
    await this.db_.insert(AdminSnapshotSchema).values({ data: data as any });
  }

  async findAdminByEmail(email: string): Promise<IAdminUser | null> {
    const rows = await this.db_.select().from(AdminUserSchema).where(eq(AdminUserSchema.email, email));
    return (rows[0] as unknown as IAdminUser) ?? null;
  }

  async findAdminById(id: number): Promise<IAdminUser | null> {
    const rows = await this.db_.select().from(AdminUserSchema).where(eq(AdminUserSchema.id, id));
    return (rows[0] as unknown as IAdminUser) ?? null;
  }

  async updateAdminPassword(id: number, passwordHash: string): Promise<void> {
    await this.db_.update(AdminUserSchema)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(AdminUserSchema.id, id));
  }
}

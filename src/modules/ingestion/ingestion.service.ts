import { inject, injectable } from 'tsyringe';
import { google, gmail_v1 } from 'googleapis';
import logger from '@/common/lib/logger';
import syncEventBus from '@/common/lib/sync-event-bus';
import { IIngestionRepository } from './ingestion.repository';
import { IEmailConnectionRepository } from '@/modules/email-connection/email-connection.repository';
import { IBankRepository } from '@/modules/bank/bank.repository';
import { IParserRuleService } from '@/modules/parser-rule/parser-rule.service';
import { parseEmail } from '@/modules/email-parser';
import { ITransactionRepository } from '@/modules/transaction/transaction.repository';
import { IExchangeRateService } from '@/modules/exchange-rate/exchange-rate.service';
import { IUserRepository } from '@/modules/user/user.repository';
import { getRetentionMonthsForPlan } from '@/modules/user/user.constants';
import EmailConnectionService, {
  IEmailConnectionService,
} from '@/modules/email-connection/email-connection.service';
import ParserRuleService from '@/modules/parser-rule/parser-rule.service';
import NotificationService, { INotificationService } from '@/modules/notification/notification.service';
import BudgetService, { IBudgetService } from '@/modules/budget/budget.service';
import AccountService, { IAccountService } from '@/modules/account/account.service';
import TransferDetectionService, { ITransferDetectionService } from '@/modules/account/transfer-detection.service';
import { TransactionTypeEnum, TransactionStatusEnum, CategoryEnum } from '@/modules/transaction/transaction.enum';
import { ICategoryRepository } from '@/modules/category/category.repository';
import { ICategory } from '@/modules/category/category.interface';
import { IBank } from '@/modules/bank/bank.interface';
import { CONSTANTS } from '@/common/configuration/constants';
import { getIngestionQueue } from './ingestion.queue';
import { GmailAuthRevokedError } from '@/modules/email-connection/email-connection.service';
import { ITrackedSenderRepository } from '@/modules/tracked-sender/tracked-sender.repository';
import { gmailFromQuery, matchTrackedSender } from '@/modules/tracked-sender/tracked-sender.matching';
import * as iconv from 'iconv-lite';
import { convert } from 'html-to-text';

// push: Gmail said the mailbox changed. Behaves like cron (recent mail only).
type TriggerSource = 'cron' | 'manual' | 'push';

export interface EnqueuePollOptions {
  delayMs?: number;
  dedupeId?: string;
}
const CATEGORY_CACHE_TTL_MS = 5 * 60 * 1000;
// A manual poll (fresh backfill or "sync now" after a while away) can have a large
// outstanding backlog, unlike the steady-state cron cadence which rarely sees more
// than a handful of new messages per cycle. Processing that backlog in one dense
// burst is what trips OpenAI's rate limit in the first place (fintrack-backend#137,
// complements the retry mechanism in #136). Chunk manual polls smaller and pace
// the remainder via delayed follow-up jobs instead of draining everything at once.
const INGESTION_BACKFILL_CHUNK_SIZE = 15;
const INGESTION_BACKFILL_CHUNK_DELAY_MS = 60 * 1000;
const INGESTION_MESSAGE_PACING_MS = 400;
// Bounds one sweep run so a huge retryable backlog doesn't turn a single cron
// tick into an unbounded run - the rest just waits for the next tick. Paced
// like a manual poll's message loop, not drained in a dense burst. See
// fintrack-backend#168.
const RETRYABLE_SWEEP_BATCH_SIZE = 100;
const RETRYABLE_SWEEP_PACING_MS = 400;
// Onboarding tells free-tier users we're scanning "the last 2 months" (their
// retention window, see user.constants.ts). Nothing previously enforced any
// bound at all, so a manual/backfill poll would walk a label's entire history
// via nextPageToken with no end condition. Gmail's `after:` search operator is
// date-only (no time component), so this is a day-granular cutoff, not a
// precise timestamp. Paid/unlimited tier still gets a generous cap rather than
// a truly unbounded scan, since a mailbox with years of history in the label
// would otherwise be able to repeat the same runaway cost this bounds.
const INGESTION_BACKFILL_UNLIMITED_SAFETY_CAP_DAYS = 730;

export function resolveBackfillWindowDays(planTier: string): number {
  const retentionMonths = getRetentionMonthsForPlan(planTier);
  return retentionMonths != null ? retentionMonths * 30 : INGESTION_BACKFILL_UNLIMITED_SAFETY_CAP_DAYS;
}

export function formatGmailAfterDate(date: Date): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}/${mm}/${dd}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The two bodies a bank alert may carry. The parser prefers HTML structure. */
export interface EmailContent {
  html?: string;
  text?: string;
}


interface CategoryResolution {
  category: string;
  source: 'learned' | 'parser' | 'regex_rule' | 'ai_fallback' | 'default_uncategorized';
  matchedRule?: string;
  verified: boolean;
}

// A transaction created by processMessage, threaded back to the poll loop so
// the sync-complete notification can name real merchants/amounts instead of
// just reporting a count.
export interface ProcessedTransaction {
  merchant: string;
  category: string;
  refAmount: number;
  refCurrency: string;
  // For the "you just spent X" notification (C5). Optional so callers that
  // only build sync summaries keep working.
  transactionId?: number;
  amount?: number;
  currency?: string;
  isCredit?: boolean;
  needsReview?: boolean;
  /** The parser found no named merchant: the notification asks who it was. */
  merchantNamed?: boolean;
}

// Moves between the user's own accounts and FX legs aren't spending: no ping.
const SILENT_CATEGORIES = new Set<string>([CategoryEnum.SELF_TRANSFER, CategoryEnum.CURRENCY_CONVERSION]);
const MAX_INDIVIDUAL_NOTIFICATIONS = 3;

/** Exact amount for a single transaction: "₦4,500", "$10.99". */
function formatExactAmount(amount: number, currency: string): string {
  const symbol = CURRENCY_SYMBOLS[currency] ?? `${currency} `;
  const whole = Number.isInteger(amount);
  return `${symbol}${amount.toLocaleString('en-US', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

/** Title and body for one new transaction, e.g. "₦4,500 at Shoprite". */
export function transactionNotificationText(t: ProcessedTransaction): { title: string; body: string } {
  const amount = formatExactAmount(t.amount ?? t.refAmount, t.currency ?? t.refCurrency);
  if (t.needsReview && !t.merchantNamed) {
    return t.isCredit
      ? { title: `${amount} received. Who sent it?`, body: 'Tap to add who it was from.' }
      : { title: `New ${amount} payment. Who was it?`, body: 'Tap to add who it was for.' };
  }
  const title = !t.merchantNamed
    ? `${amount} ${t.isCredit ? 'received' : 'spent'}`
    : `${amount} ${t.isCredit ? 'from' : 'at'} ${t.merchant}`;
  return { title, body: t.needsReview ? 'Tap to check the details.' : categoryLabel(t.category) };
}

// Kept in sync with the frontend's CATEGORY_LABELS
// (fintrack-frontend/src/features/transactions/transactions.constants.ts) —
// only used here for notification copy, so an exact 1:1 isn't load-bearing.
const CATEGORY_LABELS: Record<string, string> = {
  peer_to_peer_transfer: 'Peer Transfer',
  business_payment: 'Business Payment',
  subscriptions: 'Subscriptions',
  entertainment_leisure: 'Entertainment',
  mobile_internet: 'Mobile & Internet',
  utilities: 'Utilities',
  groceries: 'Groceries',
  retail_ecommerce: 'Retail & Shopping',
  dining_food_delivery: 'Dining & Delivery',
  transport: 'Transport',
  fuel_auto: 'Fuel & Auto',
  travel: 'Travel',
  bank_charges: 'Bank Charges',
  currency_conversion: 'FX Conversion',
  self_transfer: 'Self-Transfer',
  investment: 'Investment',
  savings: 'Savings',
  rent_housing: 'Rent & Housing',
  salary_wages: 'Salary & Wages',
  refunds_reimbursements: 'Refunds',
  healthcare: 'Healthcare',
  education: 'Education',
  charity_donations: 'Charity',
  cash_withdrawal: 'Cash Withdrawal',
  family_support: 'Family Support',
  beauty_personal_care: 'Beauty & Care',
  gifts_social: 'Gifts & Social',
  uncategorized: 'Uncategorized',
};

function categoryLabel(slug: string): string {
  return CATEGORY_LABELS[slug] ?? slug.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  NGN: '₦',
  USD: '$',
  GBP: '£',
  EUR: '€',
  GHS: '₵',
  KES: 'KSh',
  ZAR: 'R',
};

function formatAmount(amount: number, currency: string): string {
  const symbol = CURRENCY_SYMBOLS[currency] ?? `${currency} `;
  return `${symbol}${Math.round(amount).toLocaleString('en-US')}`;
}

export interface IIngestionService {
  pollAllConnections(): Promise<void>;
  pollConnection(
    connectionId: number,
    source?: TriggerSource,
    pageToken?: string,
    backfillCutoffDate?: string,
    invokedFromQueue?: boolean,
  ): Promise<void>;
  enqueuePoll(connectionId: number, source?: TriggerSource, opts?: EnqueuePollOptions): Promise<void>;
  reconcileFailedBackfill(connectionId: number): Promise<void>;
  /**
   * Re-fetches and reprocesses messages still marked retryable (e.g. a
   * rate-limited extraction), directly by gmailMessageId rather than waiting
   * for a poll to happen to re-list them - cron only lists the newest 50
   * messages per label, so a message deep in a backfill could otherwise wait
   * indefinitely for the user to manually sync. See fintrack-backend#168.
   */
  sweepRetryableMessages(): Promise<void>;
  processMessage(
    connectionId: number,
    messageId: string,
    content: EmailContent,
    emailSubject: string,
    fromAddress: string,
    receivedAt?: Date,
  ): Promise<ProcessedTransaction | null>;
}

@injectable()
class IngestionService implements IIngestionService {
  private categoryCache: { categories: ICategory[]; expiresAt: number } | null = null;

  constructor(
    @inject('IIngestionRepository') private ingestionRepository: IIngestionRepository,
    @inject('IEmailConnectionRepository')
    private connectionRepository: IEmailConnectionRepository,
    @inject('IBankRepository') private bankRepository: IBankRepository,
    @inject(ParserRuleService) private parserRuleService: IParserRuleService,
    @inject('ITransactionRepository') private transactionRepository: ITransactionRepository,
    @inject('IExchangeRateService') private exchangeRateService: IExchangeRateService,
    @inject('IUserRepository') private userRepository: IUserRepository,
    @inject(EmailConnectionService)
    private emailConnectionService: IEmailConnectionService,
    @inject(NotificationService) private notificationService: INotificationService,
    @inject('ICategoryRepository') private categoryRepository: ICategoryRepository,
    @inject(BudgetService) private budgetService: IBudgetService,
    @inject(AccountService) private accountService: IAccountService,
    @inject(TransferDetectionService) private transferDetectionService: ITransferDetectionService,
    @inject('ITrackedSenderRepository') private trackedSenderRepository: ITrackedSenderRepository,
  ) {}

  async pollAllConnections(): Promise<void> {
    try {
      const connections = await this.connectionRepository.findAllActive();
      const queue = getIngestionQueue();

      if (queue) {
        logger.info(`[Ingestion] Enqueueing ${connections.length} connection(s) for polling`);
        await Promise.all(
          connections.map((c) =>
            queue.add('poll', { connectionId: c.id, source: 'cron' }, {
              // Deduplication key expires just before the next cron cycle so the same
              // connection isn't polled twice concurrently, but CAN be re-queued on the
              // next tick. Using jobId instead would block re-enqueueing for as long as
              // the completed job's data key persists in Redis (removeOnComplete: {count}).
              deduplication: {
                id: `cron-${c.id}`,
                ttl: (CONSTANTS.GMAIL_POLL_INTERVAL_MINUTES - 1) * 60 * 1000,
              },
              priority: 10,
            }),
          ),
        );
      } else {
        logger.info(`[Ingestion] Polling ${connections.length} active email connections (direct)`);
        await Promise.all(connections.map((c) => this.pollConnection(c.id)));
      }
    } catch (error) {
      logger.error(`Error in pollAllConnections - ${error}`);
    }
  }

  async enqueuePoll(connectionId: number, source: TriggerSource = 'manual', opts: EnqueuePollOptions = {}): Promise<void> {
    const queue = getIngestionQueue();
    if (queue) {
      await queue.add('poll', { connectionId, source }, {
        priority: 1,
        ...(opts.delayMs ? { delay: opts.delayMs } : {}),
        // Several quick changes (e.g. picking three banks one by one) collapse
        // into a single poll instead of overlapping ones.
        ...(opts.dedupeId ? { deduplication: { id: opts.dedupeId, ttl: Math.max(opts.delayMs ?? 0, 1000) } } : {}),
      });
    } else {
      // No Redis: fire and forget directly, matching original behaviour.
      setTimeout(() => {
        this.pollConnection(connectionId, source).catch((err) =>
          logger.error(`[Ingestion] Direct poll failed for connection ${connectionId} - ${err}`),
        );
      }, opts.delayMs ?? 0);
    }
  }

  async sweepRetryableMessages(): Promise<void> {
    const retryable = await this.ingestionRepository.findRetryableEmails(RETRYABLE_SWEEP_BATCH_SIZE);
    if (retryable.length === 0) return;
    logger.info(`[Ingestion] Retryable sweep: ${retryable.length} message(s) to reprocess`);

    const byConnection = new Map<number, string[]>();
    for (const { connectionId, gmailMessageId } of retryable) {
      const list = byConnection.get(connectionId) ?? [];
      list.push(gmailMessageId);
      byConnection.set(connectionId, list);
    }

    for (const [connectionId, messageIds] of byConnection) {
      try {
        const connection = await this.connectionRepository.findByIdOnly(connectionId);
        if (!connection) continue;
        const oauth2Client = await this.emailConnectionService.getOAuth2Client(connection);
        const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

        for (const messageId of messageIds) {
          try {
            await this.fetchAndProcessMessage(gmail, connectionId, messageId);
          } catch (err) {
            if (err instanceof GmailAuthRevokedError) {
              logger.warn(
                `[Ingestion] Retryable sweep: connection ${connectionId} requires re-auth, skipping its remaining retryable messages`,
              );
              break;
            }
            logger.error(`[Ingestion] Retryable sweep failed for connection ${connectionId} message ${messageId} - ${err}`);
            // Matches pollConnection's per-message catch: mark failed without
            // touching retryCount, rather than silently dropping the message.
            await this.ingestionRepository.markProcessed({
              emailConnectionId: connectionId,
              gmailMessageId: messageId,
              outcome: 'failed',
            });
          }
          await delay(RETRYABLE_SWEEP_PACING_MS);
        }
      } catch (err) {
        logger.error(`[Ingestion] Retryable sweep failed to set up connection ${connectionId} - ${err}`);
      }
    }
  }

  /**
   * Paces a manual poll's remaining backlog instead of draining it in one dense
   * burst — schedules the next chunk via a delayed BullMQ job when Redis is
   * available (the primary path in production), or a defensive setTimeout
   * fallback otherwise, mirroring enqueuePoll's Redis-vs-direct branching.
   * Carries the Gmail pageToken forward so the next chunk actually continues
   * from where this one left off, instead of re-fetching the same first page.
   */
  private scheduleNextPollChunk(
    connectionId: number,
    source: TriggerSource,
    pageToken: string,
    backfillCutoffDate: string,
  ): void {
    const queue = getIngestionQueue();
    if (queue) {
      queue
        .add(
          'poll',
          { connectionId, source, pageToken, backfillCutoffDate },
          { delay: INGESTION_BACKFILL_CHUNK_DELAY_MS, priority: 1 },
        )
        .catch((err) => logger.error(`[Ingestion] Failed to schedule next chunk for connection ${connectionId} - ${err}`));
    } else {
      setTimeout(() => {
        this.pollConnection(connectionId, source, pageToken, backfillCutoffDate).catch((err) =>
          logger.error(`[Ingestion] Direct chunked poll failed for connection ${connectionId} - ${err}`),
        );
      }, INGESTION_BACKFILL_CHUNK_DELAY_MS);
    }
  }

  async pollConnection(
    connectionId: number,
    source: TriggerSource = 'cron',
    pageToken?: string,
    backfillCutoffDate?: string,
    invokedFromQueue: boolean = false,
  ): Promise<void> {
    const channel = `sync:${connectionId}`;
    const emit = (event: string, data: unknown) =>
      syncEventBus.emit(channel, { event, data });

    try {
      emit('connecting', {});
      logger.info(`[Ingestion] Starting poll for connection ${connectionId} (source: ${source})`);

      const connection = await this.connectionRepository.findByIdOnly(connectionId);
      if (!connection) {
        logger.warn(`[Ingestion] Connection ${connectionId} not found, aborting`);
        emit('error', { message: 'Connection not found' });
        return;
      }

      // Only email from the user's tracked bank senders is ever fetched: Gmail
      // does the filtering, so no other mail reaches this server.
      const senders = await this.trackedSenderRepository.findEnabledByUser(connection.userId);
      const fromQuery = gmailFromQuery(senders);
      if (!fromQuery) {
        logger.info(`[Ingestion] Connection ${connectionId} has no tracked bank senders, skipping`);
        emit('error', { code: 'NO_TRACKED_SENDERS', message: 'Choose your banks so Vela knows which emails to read.' });
        if (source === 'manual') {
          await this.connectionRepository.updateBackfillPending(connectionId, false).catch(() => {});
        }
        return;
      }

      emit('searching', { labelName: 'your bank emails', senders: senders.length });
      logger.info(`[Ingestion] Searching ${senders.length} tracked sender(s) for connection ${connectionId}`);

      const oauth2Client = await this.emailConnectionService.getOAuth2Client(connection);
      const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

      // A manual poll may be sitting on a large backlog (fresh backfill, or a
      // "sync now" after a while away) — chunk it smaller than the steady-state
      // cron cadence and pace the remainder via a delayed follow-up instead of
      // draining everything in one dense burst. See fintrack-backend#137.
      const isManualPoll = source === 'manual';

      // A pageToken is only valid for the exact query that produced it. One that
      // arrives without a paired backfillCutoffDate was enqueued by pre-fix code
      // (before after: filtering existed), so honoring it against a freshly
      // computed cutoff would send Gmail a pageToken from a different query,
      // which it rejects. Discard it and restart the chain fresh instead.
      const hasUnpairedPageToken = !!pageToken && !backfillCutoffDate;
      if (hasUnpairedPageToken) {
        logger.warn(
          `[Ingestion] Connection ${connectionId} received a pageToken with no paired cutoff (pre-fix job): restarting backfill chain from the start`,
        );
      }
      const effectivePageToken = hasUnpairedPageToken ? undefined : pageToken;

      // Pinned on this run's first chunk (no pageToken, or an unpaired one just
      // discarded above) and carried forward unchanged on every follow-up: a
      // pageToken is only valid for the exact query that produced it, so
      // recomputing the window fresh on each chunk would silently change the
      // query mid-pagination the moment a run crosses a day boundary. See
      // fintrack-backend#158.
      let resolvedCutoffDate: string | undefined = hasUnpairedPageToken ? undefined : backfillCutoffDate;
      if (isManualPoll && !resolvedCutoffDate) {
        const user = await this.userRepository.findById(connection.userId);
        const windowDays = resolveBackfillWindowDays(user?.planTier ?? 'free');
        resolvedCutoffDate = formatGmailAfterDate(new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000));
      }

      const listResp = await gmail.users.messages.list({
        userId: 'me',
        maxResults: isManualPoll ? INGESTION_BACKFILL_CHUNK_SIZE : 50,
        pageToken: effectivePageToken,
        q: isManualPoll ? `${fromQuery} after:${resolvedCutoffDate}` : fromQuery,
      });

      const messages = listResp.data.messages || [];
      const total = messages.length;
      const nextPageToken = listResp.data.nextPageToken;
      const hasMoreBacklog = isManualPoll && !!nextPageToken;
      logger.info(`[Ingestion] Found ${total} bank emails for connection ${connectionId}${hasMoreBacklog ? ' (more queued for a paced follow-up)' : ''}`);

      // Persisted so other features (Iris's first insight, in particular) can
      // tell a connection's transaction set isn't final yet, independent of any
      // single poll invocation. Set as soon as we know, not after processing
      // this chunk, so a mid-chunk failure doesn't leave stale state.
      if (isManualPoll) {
        await this.connectionRepository.updateBackfillPending(connectionId, hasMoreBacklog);
      }

      emit('start', { total });

      let processedCount = 0;
      let doneIndex = 0;
      let attemptedIndex = 0;
      const processedTransactions: ProcessedTransaction[] = [];

      for (const msg of messages) {
        if (!msg.id) continue;
        const alreadyProcessed = await this.ingestionRepository.isAlreadyProcessedForUser(
          connection.userId,
          msg.id,
        );
        doneIndex++;

        if (alreadyProcessed) {
          emit('progress', { processed: doneIndex, total });
          continue;
        }

        // Pace only actual (AI-driving) attempts, not the skip-only fast path for
        // messages already processed — no point slowing down a mostly-caught-up
        // poll that has nothing left to do.
        if (attemptedIndex > 0) await delay(INGESTION_MESSAGE_PACING_MS);
        attemptedIndex++;

        try {
          const processed = await this.fetchAndProcessMessage(gmail, connectionId, msg.id);
          if (processed) {
            processedCount++;
            processedTransactions.push(processed);
          }
        } catch (err) {
          logger.error(
            `Error processing message ${msg.id} for connection ${connectionId} - ${err}`,
          );
          await this.ingestionRepository.markProcessed({
            emailConnectionId: connectionId,
            gmailMessageId: msg.id,
            outcome: 'failed',
          });
        }

        emit('progress', { processed: doneIndex, total });
      }

      if (processedCount > 0 || messages.length > 0) {
        await this.connectionRepository.updateLastSynced(connectionId, processedCount);
      }

      if (hasMoreBacklog && nextPageToken) {
        logger.info(`[Ingestion] Chunk complete for connection ${connectionId}: ${processedCount} new transactions from ${total} messages — scheduling next chunk in ${INGESTION_BACKFILL_CHUNK_DELAY_MS / 1000}s`);
        // hasMoreBacklog implies isManualPoll, which is exactly the branch above
        // that guarantees resolvedCutoffDate is set.
        this.scheduleNextPollChunk(connectionId, source, nextPageToken, resolvedCutoffDate!);
      } else {
        logger.info(`[Ingestion] Poll complete for connection ${connectionId}: ${processedCount} new transactions from ${total} messages`);
      }
      // stillScanning tells the client this chunk's count isn't the final word —
      // more of the backlog is still being paced in via follow-up chunks. Without
      // it, onboarding (or any other "done" listener) would treat the first
      // chunk's count as complete and celebrate a partial number.
      emit('done', { added: processedCount, stillScanning: hasMoreBacklog });

      // Create a notification — always for manual/SSE (once the backlog is fully
      // drained, not per intermediate chunk — a chunk isn't a real "sync complete"
      // moment and would just spam a misleading notification), only when new
      // transactions for cron.
      const userId = connection.userId;
      if (isManualPoll && !hasMoreBacklog) {
        await this.notificationService.create({
          userId,
          type: 'sync_complete',
          title: processedCount > 0 ? 'Sync complete' : 'Sync complete, nothing new',
          body: this.buildSyncNotificationBody(processedTransactions),
          data: { added: processedCount, connectionId },
        });
      } else if (!isManualPoll && processedCount > 0) {
        await this.notifyNewTransactions(userId, connectionId, processedTransactions);
      }

      if (processedCount > 0 && CONSTANTS.FEATURES.BUDGETING_ENABLED) {
        this.budgetService.checkBudgetAlerts(userId).catch(() => {});
      }
    } catch (error) {
      if (error instanceof GmailAuthRevokedError) {
        logger.warn(`[Ingestion] Connection ${connectionId} requires re-auth (invalid_grant)`);
        emit('error', { message: 'Gmail access was revoked — please reconnect your account' });
        // Terminal: retrying won't fix an invalid_grant, and this never reaches
        // the queue's own retry/failure bookkeeping since it returns instead of
        // throwing. Clear backfillPending directly here (for a manual chunk) so
        // it doesn't stay stuck true forever waiting for a chunk that will never
        // resume, blocking Iris insight generation. See fintrack-backend#158.
        if (source === 'manual') {
          await this.connectionRepository.updateBackfillPending(connectionId, false).catch(() => {});
        }
        try {
          const conn = await this.connectionRepository.findByIdOnly(connectionId);
          if (conn?.userId) {
            await this.notificationService.create({
              userId: conn.userId,
              type: 'sync_failed',
              title: 'Gmail reconnection required',
              body: 'Your Gmail access has expired or been revoked. Please reconnect your account to continue syncing.',
              data: { connectionId, reason: 'auth_revoked' },
            });
          }
        } catch {
          // ignore notification failure
        }
        return;
      }

      logger.error(`[Ingestion] Error polling connection ${connectionId} - ${error}`);
      emit('error', { message: 'Sync failed unexpectedly' });

      // A queue-invoked failure may still be retried by BullMQ below, so notifying
      // here would be premature (and, for a chunk that goes on to succeed on retry,
      // outright wrong). Direct/SSE invocations have no retry mechanism, so their
      // first failure is already final. The queue-invoked terminal case (retries
      // exhausted) is notified separately, from the worker's own failed handler in
      // ingestion.queue.ts, which is the only place that knows retries are done.
      if (source === 'manual' && !invokedFromQueue) {
        try {
          const conn = await this.connectionRepository.findByIdOnly(connectionId);
          if (conn?.userId) {
            await this.notificationService.create({
              userId: conn.userId,
              type: 'sync_failed',
              title: 'Sync failed',
              body: 'Something went wrong while reading your Gmail. Please try again.',
              data: { connectionId },
            });
          }
        } catch {
          // ignore notification failure
        }
      }

      // Previously this error was always swallowed, so a queued chunk job always
      // resolved successfully: BullMQ's retry/backoff never fired, the rest of a
      // manual backfill's backlog was silently dropped, and backfillPending stayed
      // true forever. Rethrowing here lets the worker's job promise reject, so
      // BullMQ retries with its configured backoff instead. See fintrack-backend#158.
      if (invokedFromQueue) {
        throw error;
      }
    }
  }

  async reconcileFailedBackfill(connectionId: number): Promise<void> {
    try {
      const conn = await this.connectionRepository.findByIdOnly(connectionId);
      await this.connectionRepository.updateBackfillPending(connectionId, false);
      if (conn?.userId) {
        await this.notificationService.create({
          userId: conn.userId,
          type: 'sync_failed',
          title: 'Sync failed',
          body: 'Something went wrong while reading your Gmail. Please try again.',
          data: { connectionId },
        });
      }
    } catch (err) {
      logger.error(`[Ingestion] Failed to reconcile backfill state for connection ${connectionId} - ${err}`);
    }
  }

  /**
   * The instant "you just spent X" ping after a push or scheduled sync: one
   * notification per transaction for a few, one summary for more. Own-account
   * transfers and FX legs stay silent.
   */
  private async notifyNewTransactions(
    userId: number,
    connectionId: number,
    transactions: ProcessedTransaction[],
  ): Promise<void> {
    const visible = transactions.filter((t) => !SILENT_CATEGORIES.has(t.category));
    if (visible.length === 0) return;
    if (visible.length > MAX_INDIVIDUAL_NOTIFICATIONS) {
      await this.notificationService.create({
        userId,
        type: 'sync_complete',
        title: `${visible.length} new transactions`,
        body: this.buildSyncNotificationBody(visible),
        data: { added: visible.length, connectionId },
      });
      return;
    }
    for (const t of visible) {
      const { title, body } = transactionNotificationText(t);
      await this.notificationService.create({
        userId,
        type: 'new_transaction',
        title,
        body,
        data: { transactionId: t.transactionId, connectionId, needsReview: !!t.needsReview },
      });
    }
  }

  // Single/few transactions: name them. Bulk (first-time connect, large cron
  // batch): switch to a summarized digest instead of naming each one.
  private buildSyncNotificationBody(transactions: ProcessedTransaction[]): string {
    const BULK_THRESHOLD = 5;

    if (transactions.length === 0) {
      return 'No new bank emails were found.';
    }

    if (transactions.length > BULK_THRESHOLD) {
      const total = transactions.reduce((acc, t) => acc + t.refAmount, 0);
      const currency = transactions[0].refCurrency;

      const categoryCounts = transactions.reduce((acc: Record<string, number>, t) => {
        acc[t.category] = (acc[t.category] || 0) + 1;
        return acc;
      }, {});
      const topCategories = Object.entries(categoryCounts)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 2)
        .map(([cat]) => categoryLabel(cat));
      const mostly = topCategories.length > 0 ? `, mostly ${topCategories.join(' and ')}` : '';

      return `${transactions.length} transactions added, ${formatAmount(total, currency)} total${mostly}`;
    }

    const named = transactions.map((t) => `${formatAmount(t.refAmount, t.refCurrency)} at ${t.merchant}`);
    const joined = named.length === 1
      ? named[0]
      : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;

    return `${joined} added`;
  }

  async processMessage(
    connectionId: number,
    messageId: string,
    content: EmailContent,
    emailSubject: string,
    fromAddress: string,
    receivedAt: Date = new Date(),
  ): Promise<ProcessedTransaction | null> {
    try {
      const connection = await this.connectionRepository.findByIdOnly(connectionId);
      const userId = connection?.userId;
      if (!userId) return null;

      const alreadyProcessed = await this.ingestionRepository.isAlreadyProcessedForUser(
        userId,
        messageId,
      );
      if (alreadyProcessed) return null;

      const user = await this.userRepository.findById(userId);
      if (!user) return null;

      const senderEmail = this.extractEmail(fromAddress);

      // Read the email with the rule-based parser: in memory, no AI, nothing
      // about the email itself is stored. The user's own name helps it spot
      // transfers between their own accounts.
      const parsed = parseEmail({
        id: messageId,
        from: senderEmail,
        subject: emailSubject,
        receivedAt,
        html: content.html || undefined,
        text: content.text || undefined,
        holderName: [user.firstName, user.lastName].filter(Boolean).join(' ') || undefined,
      });

      if (parsed.status === 'not_transaction') {
        logger.info(
          `[Ingestion] Not a transaction, messageId=${messageId}, reason=${parsed.issues.join(',') || 'non_transactional'}`,
        );
        await this.ingestionRepository.markProcessed({
          emailConnectionId: connectionId,
          gmailMessageId: messageId,
          outcome: 'non_transaction',
        });
        return null;
      }

      if (parsed.status === 'fail' || parsed.amount == null || !(parsed.amount > 0)) {
        // Deterministic: retrying the same email would fail the same way, so this
        // is not 'failed' (which the retry sweep picks up).
        logger.warn(
          `[Ingestion] Transaction-like email could not be parsed, messageId=${messageId}, issues=${parsed.issues.join(',')}`,
        );
        await this.ingestionRepository.markProcessed({
          emailConnectionId: connectionId,
          gmailMessageId: messageId,
          outcome: 'unparsed',
        });
        return null;
      }

      // The user's own tracked senders decide first. A tracked sender with no
      // bank attached (a bank Vela doesn't list) is still trusted: the user
      // chose it, so its transactions are saved without a bank.
      const tracked = matchTrackedSender(
        await this.trackedSenderRepository.findEnabledByUser(userId),
        senderEmail,
      );
      let bank: IBank | null = null;
      let bankMatchSource: string | undefined;
      if (tracked?.bankId) {
        bank = await this.bankRepository.findById(tracked.bankId);
        bankMatchSource = 'tracked_sender';
      }
      if (!bank) {
        const bankMatch = await this.bankRepository.findBySenderEmail(senderEmail);
        bank = bankMatch?.bank ?? null;
        bankMatchSource = bankMatch?.source;
      }
      if (!bank) {
        bank = await this.findBankByDomainHint(senderEmail);
        if (bank) bankMatchSource = 'domain_name_hint';
      }
      if (!bank && !tracked) {
        // No AI bank identification: an unknown sender is recorded and skipped.
        // Receipts and fee notices from non-banks (Uber, GitHub, ...) can look
        // transactional, so they must not become transactions silently. When the
        // user starts tracking a sender, these rows are requeued for another pass.
        logger.info(`[Ingestion] Transaction from untracked sender skipped, messageId=${messageId}`);
        await this.ingestionRepository.markProcessed({
          emailConnectionId: connectionId,
          gmailMessageId: messageId,
          outcome: 'unknown_sender',
        });
        return null;
      }
      logger.info(
        `[Bank] ${bank ? `${bankMatchSource}: matched "${bank.name}"` : 'tracked sender with no bank'}, messageId=${messageId}`,
      );
      const bankId = bank?.id;

      const transactionType =
        parsed.type === 'credit' ? TransactionTypeEnum.CREDIT : TransactionTypeEnum.DEBIT;
      const signedAmount = this.toSignedAmount(parsed.amount, transactionType);
      const currency = parsed.currency || user.refCurrency;
      const merchant =
        parsed.merchant || (transactionType === TransactionTypeEnum.CREDIT ? 'Incoming payment' : 'Unknown');
      const transactionDate = this.toTransactionDate(parsed.date, receivedAt);
      const reference = this.sanitizeReference(parsed.reference);

      const dbCategories = await this.getCachedCategories();
      let categoryResolution: CategoryResolution;
      if (parsed.own_transfer) {
        categoryResolution = { category: CategoryEnum.SELF_TRANSFER, source: 'parser', verified: false };
      } else if (merchant === 'Currency conversion') {
        categoryResolution = { category: CategoryEnum.CURRENCY_CONVERSION, source: 'parser', verified: false };
      } else {
        const learnedCategory = await this.transactionRepository.findLearnedCategoryForMerchant(
          userId,
          merchant,
        );
        categoryResolution = await this.resolveCategory(
          merchant,
          this.categoryContextText(content),
          dbCategories,
          learnedCategory,
          !!parsed.merchant,
        );
      }
      const category = categoryResolution.category;

      const isDuplicate = await this.transactionRepository.existsSimilarTransaction({
        userId,
        bankId,
        currency,
        amountAbs: parsed.amount,
        transactionType,
        reference,
        merchant,
        transactionDate,
      });
      if (isDuplicate) {
        logger.info(`Duplicate transaction skipped for messageId=${messageId}`);
        await this.ingestionRepository.markProcessed({
          emailConnectionId: connectionId,
          gmailMessageId: messageId,
          outcome: 'parsed',
        });
        return null;
      }

      const refAmount = await this.exchangeRateService.convert(parsed.amount, currency, user.refCurrency);
      const exchangeRate = await this.exchangeRateService.getRate(currency, user.refCurrency);

      const account = await this.accountService.resolveOrCreate(
        userId,
        bankId ?? null,
        currency,
        parsed.account_mask,
      );

      const needsReview = parsed.status === 'review';
      const transaction = await this.transactionRepository.create({
        userId,
        emailConnectionId: connectionId,
        bankId,
        accountId: account.id,
        gmailMessageId: messageId,
        merchant,
        category,
        transactionType,
        amount: signedAmount,
        currency,
        refAmount,
        refCurrency: user.refCurrency,
        exchangeRateUsed: exchangeRate,
        transactionDate,
        status: needsReview
          ? TransactionStatusEnum.REVIEW
          : categoryResolution.verified
            ? TransactionStatusEnum.VERIFIED
            : TransactionStatusEnum.UNVERIFIED,
        reference,
        balance: parsed.balance,
        reviewReasons: needsReview ? parsed.issues : undefined,
      });

      await this.transferDetectionService.detectForTransaction(transaction);

      await this.ingestionRepository.markProcessed({
        emailConnectionId: connectionId,
        gmailMessageId: messageId,
        outcome: 'parsed',
        transactionId: transaction.id,
      });
      logger.info(
        `[Ingestion] Saved transaction ${transaction.id} for messageId=${messageId}: status=${parsed.status}${needsReview ? ` (${parsed.issues.join(',')})` : ''}, category=${category}, source=${categoryResolution.source}`,
      );

      return {
        merchant,
        category,
        refAmount,
        refCurrency: user.refCurrency,
        transactionId: transaction.id,
        amount: parsed.amount,
        currency,
        isCredit: transactionType === TransactionTypeEnum.CREDIT,
        needsReview,
        merchantNamed: !!parsed.merchant,
      };
    } catch (error) {
      logger.error(`Error processing message ${messageId} - ${error}`);
      await this.ingestionRepository.markProcessed({
        emailConnectionId: connectionId,
        gmailMessageId: messageId,
        outcome: 'failed',
      });
      return null;
    }
  }

  /**
   * The parser returns a calendar date (YYYY-MM-DD). When it is the day the
   * email arrived, the arrival time is the best time we have; otherwise use
   * midday UTC so the date doesn't shift a day in nearby time zones.
   */
  private toTransactionDate(date: string | undefined, receivedAt: Date): Date {
    if (!date) return receivedAt;
    if (receivedAt.toISOString().slice(0, 10) === date) return receivedAt;
    const parsed = new Date(`${date}T12:00:00Z`);
    return isNaN(parsed.getTime()) ? receivedAt : parsed;
  }

  /** Plain text of the email, used only for local regex category rules. Never sent anywhere. */
  private categoryContextText(content: EmailContent): string {
    if (content.text) return content.text;
    if (!content.html) return '';
    return convert(content.html, {
      wordwrap: false,
      selectors: [
        { selector: 'a', options: { ignoreHref: true } },
        { selector: 'img', format: 'skip' },
        { selector: 'table', format: 'dataTable' },
      ],
    });
  }

  private extractFieldValue(input: string, labels: string[]): string | undefined {
    const stop = [
      'amount',
      'current\\s+balance',
      'available\\s+balance',
      'description',
      'transaction\\s+reference',
      'document\\s+number',
      'account\\s+number',
      'transaction\\s+date',
      'time\\s+of\\s+transaction',
      'value\\s+date',
      'effective\\s+date',
      'date\\s+of\\s+transaction',
      'your\\s+branch',
      'remember',
      'thank\\s+you\\s+for\\s+banking',
      'if\\s+you\\s+need\\s+assistance',
      'do\\s+not\\s+respond\\s+to\\s+emails',
      'support@[a-z0-9._%+-]+\\.[a-z]{2,}',
      'how\\s+did\\s+you\\s+feel',
      'this\\s+is\\s+an\\s+online\\s+auto\\s+generated',
    ];
    const labelAlternation = labels.join('|');
    const stopAlternation = stop.join('|');
    const regex = new RegExp(
      `(?:${labelAlternation})\\s*[:\\n ]\\s*([\\s\\S]*?)(?=\\n\\s*(?:${stopAlternation})\\b|\\s+(?:${stopAlternation})\\b|$)`,
      'i',
    );
    const match = input.match(regex);
    return match?.[1]?.trim();
  }

  private sanitizeReference(value: string | undefined): string | undefined {
    if (!value) return undefined;
    let text = value
      .replace(/\s+/g, ' ')
      .trim();

    const stopPhrases = [
      'Account Number',
      'Transaction Date',
      'Your Branch',
      'How did you feel',
      'This is an online auto generated',
    ];
    for (const phrase of stopPhrases) {
      const idx = text.toLowerCase().indexOf(phrase.toLowerCase());
      if (idx >= 0) {
        text = text.slice(0, idx).trim();
      }
    }

    const canonicalRef = text.match(/[A-Z0-9][A-Z0-9/-]{4,}/i)?.[0];
    return canonicalRef || undefined;
  }

  private toSignedAmount(amount: number, transactionType: TransactionTypeEnum): number {
    if (!isFinite(amount) || amount === 0) return 0;
    const absAmount = Math.abs(amount);
    return transactionType === TransactionTypeEnum.DEBIT ? -absAmount : absAmount;
  }

  private async findBankByDomainHint(senderEmail: string): Promise<IBank | null> {
    const at = senderEmail.lastIndexOf('@');
    if (at < 0 || at === senderEmail.length - 1) return null;
    const domain = senderEmail.slice(at + 1).toLowerCase();
    const root = domain.replace(/^mail\./, '').replace(/^m\./, '');
    const compactDomain = root.replace(/[^a-z0-9]/g, '');
    if (!compactDomain) return null;

    const banks = await this.bankRepository.findAll();
    const ignored = new Set(['bank', 'plc', 'ltd', 'limited', 'nigeria', 'ng', 'group']);
    const matches = banks.filter((bank) => {
      const tokens = [bank.shortCode, bank.name]
        .join(' ')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 4 && !ignored.has(t));
      return tokens.some((token) => compactDomain.includes(token));
    });

    if (matches.length === 1) return matches[0] ?? null;
    return null;
  }

  private async getCachedCategories(): Promise<ICategory[]> {
    const now = Date.now();
    if (this.categoryCache && this.categoryCache.expiresAt > now) {
      return this.categoryCache.categories;
    }
    const categories = await this.categoryRepository.findActiveWithRegex();
    this.categoryCache = { categories, expiresAt: now + CATEGORY_CACHE_TTL_MS };
    return categories;
  }

  private async resolveCategory(
    merchant: string,
    bodyText: string,
    categories: ICategory[],
    learnedCategory: string | null | undefined,
    merchantIsNamed: boolean,
  ): Promise<CategoryResolution> {
    if (learnedCategory) {
      return { category: learnedCategory, source: 'learned', verified: true };
    }

    // Local regex rules may look at the narration as well as the merchant.
    const matchTarget = this.buildCategoryMatchTarget(merchant, bodyText);
    const categoriesOrdered = this.orderCategoriesForRegex(categories);
    for (const cat of categoriesOrdered) {
      if (!cat.regex) continue;
      try {
        const pattern = new RegExp(cat.regex, 'i');
        if (pattern.test(matchTarget)) {
          return { category: cat.slug, source: 'regex_rule', matchedRule: cat.regex, verified: false };
        }
      } catch {
        // skip malformed regex
      }
    }

    // The AI fallback only ever sees the clean merchant name, never email text.
    if (merchantIsNamed) {
      const aiCategory = await this.parserRuleService.inferCategoryFromText(
        merchant,
        merchant,
        categories.map((c) => c.slug),
      );
      if (aiCategory) {
        return { category: aiCategory, source: 'ai_fallback', verified: false };
      }
    }

    return { category: CategoryEnum.UNCATEGORIZED, source: 'default_uncategorized', verified: false };
  }

  private buildCategoryMatchTarget(merchant: string, body: string): string {
    const detail = this.extractFieldValue(body, [
      'description',
      'narration',
      'beneficiary\\s+name',
      'merchant',
      'payment\\s+to',
      'transfer\\s+to',
    ]);
    const merged = [merchant, detail]
      .filter((v) => !!v)
      .join(' ')
      .trim();
    return merged.toLowerCase();
  }

  private orderCategoriesForRegex(categories: ICategory[]): ICategory[] {
    const peerSlug = CategoryEnum.PEER_TO_PEER_TRANSFER;
    return [...categories].sort((a, b) => {
      if (a.slug === peerSlug && b.slug !== peerSlug) return 1;
      if (b.slug === peerSlug && a.slug !== peerSlug) return -1;
      return a.id - b.id;
    });
  }

  private extractEmail(from: string): string {
    const match = from.match(/<(.+)>/);
    return (match ? match[1] : from).toLowerCase().trim();
  }

  /**
   * Fetches a single message by id and runs it through processMessage - shared
   * by pollConnection's listing loop and the retryable sweep (fintrack-backend#168),
   * which fetches directly by id instead of re-listing.
   */
  private async fetchAndProcessMessage(
    gmail: gmail_v1.Gmail,
    connectionId: number,
    messageId: string,
  ): Promise<ProcessedTransaction | null> {
    const msgResp = await gmail.users.messages.get({
      userId: 'me',
      id: messageId,
      format: 'full',
    });

    const headers = msgResp.data.payload?.headers || [];
    const fromHeader = headers.find((h) => h.name?.toLowerCase() === 'from');
    const subjectHeader = headers.find((h) => h.name?.toLowerCase() === 'subject');
    const from = fromHeader?.value || '';
    const subject = subjectHeader?.value || '';
    const content: EmailContent = {
      html: this.findMimePart(msgResp.data.payload, 'text/html') || undefined,
      text: this.findMimePart(msgResp.data.payload, 'text/plain') || undefined,
    };
    const internalDateMs = Number(msgResp.data.internalDate);
    const receivedAt = Number.isFinite(internalDateMs) && internalDateMs > 0
      ? new Date(internalDateMs)
      : new Date();

    return this.processMessage(connectionId, messageId, content, subject, from, receivedAt);
  }

  /** Content-Type's charset param for a MIME part, e.g. 'iso-8859-1'. Defaults to utf-8. */
  private extractCharset(part: any): string {
    const headers: { name?: string; value?: string }[] = part?.headers || [];
    const contentType =
      headers.find((h) => (h.name || '').toLowerCase() === 'content-type')?.value || '';
    const match = contentType.match(/charset=["']?([^;"'\s]+)/i);
    return (match ? match[1] : 'utf-8').toLowerCase();
  }

  private findMimePart(payload: any, mimeType: string): string {
    if (!payload) return '';
    if (payload.mimeType === mimeType && payload.body?.data) {
      const buffer = Buffer.from(payload.body.data, 'base64');
      const charset = this.extractCharset(payload);
      if (charset !== 'utf-8' && charset !== 'utf8' && charset !== 'us-ascii' && iconv.encodingExists(charset)) {
        return iconv.decode(buffer, charset);
      }
      return buffer.toString('utf8');
    }
    if (payload.parts) {
      for (const part of payload.parts) {
        const result = this.findMimePart(part, mimeType);
        if (result) return result;
      }
    }
    return '';
  }

}

export default IngestionService;

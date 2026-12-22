import { inject, injectable } from 'tsyringe';
import { google } from 'googleapis';
import { CONSTANTS } from '@/common/configuration/constants';
import { tokenEncryptionService } from '@/common/utils/token-encryption';
import {
  InternalServerException,
  PlanLimitException,
  ResourceNotFoundException,
} from '@/common/exception';
import logger from '@/common/lib/logger';
import { IEmailConnectionRepository } from './email-connection.repository';
import { IIngestionRepository } from '@/modules/ingestion/ingestion.repository';
import { IConnectionStats } from '@/modules/ingestion/ingestion.interface';
import { IBudgetRepository } from '@/modules/budget/budget.repository';
import { IInsightRepository } from '@/modules/insight/insight.repository';
import AccountService, { IAccountService } from '@/modules/account/account.service';
import { IUserRepository } from '@/modules/user/user.repository';
import { getMaxEmailConnectionsForPlan } from '@/modules/user/user.constants';
import {
  GmailCallbackDTO,
  EmailConnectionResponseDTO,
} from './email-connection.dto';
import { IEmailConnection } from './email-connection.interface';
import { ConnectionStatusEnum } from './email-connection.enum';
import { IGeneralResponse } from '@/common/types/interface';
import { createOAuthState } from './oauth-state';
import { revokeGoogleGrant } from './google-revoke';
import { isGmailPushEnabled } from './gmail-push';
import { HttpError } from '@/common/exception/http-error';
import NotificationService, { INotificationService } from '@/modules/notification/notification.service';
import { ITrackedSenderRepository } from '@/modules/tracked-sender/tracked-sender.repository';
import { normalizeSender } from '@/modules/tracked-sender/tracked-sender.matching';

// Read-only: Vela can read messages but can't change, send or delete anything,
// or touch the user's labels and filters.
export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const GMAIL_SCOPES = [GMAIL_READONLY_SCOPE];

export class GmailAuthRevokedError extends Error {
  constructor(public readonly connectionId: number) {
    super(`Gmail auth revoked for connection ${connectionId} — user must reconnect`);
    this.name = 'GmailAuthRevokedError';
  }
}

export interface IEmailConnectionService {
  getAuthUrl(userId: number): string;
  handleCallback(userId: number, data: GmailCallbackDTO): Promise<EmailConnectionResponseDTO>;
  listConnections(userId: number): Promise<EmailConnectionResponseDTO[]>;
  getConnection(id: number, userId: number): Promise<EmailConnectionResponseDTO>;
  triggerSync(id: number, userId: number): Promise<IGeneralResponse<null>>;
  getStats(id: number, userId: number): Promise<IConnectionStats>;
  deleteConnectionData(id: number, userId: number): Promise<IGeneralResponse<null>>;
  deleteConnection(id: number, userId: number): Promise<IGeneralResponse<null>>;
  getOAuth2Client(connection: IEmailConnection): Promise<any>;
  trackSenderAndResync(userId: number, senderEmail: string, bankId?: number | null): Promise<void>;
  migrateLegacyConnections(): Promise<number>;
  startWatch(connection: IEmailConnection): Promise<void>;
  renewWatches(): Promise<number>;
  handleGmailPush(emailAddress: string): Promise<number>;
}

@injectable()
class EmailConnectionService implements IEmailConnectionService {
  constructor(
    @inject('IEmailConnectionRepository')
    private connectionRepository: IEmailConnectionRepository,
    @inject('IIngestionRepository')
    private ingestionRepository: IIngestionRepository,
    @inject('IBudgetRepository')
    private budgetRepository: IBudgetRepository,
    @inject('IInsightRepository')
    private insightRepository: IInsightRepository,
    @inject(AccountService)
    private accountService: IAccountService,
    @inject('IUserRepository')
    private userRepository: IUserRepository,
    @inject(NotificationService)
    private notificationService: INotificationService,
    @inject('ITrackedSenderRepository')
    private trackedSenderRepository: ITrackedSenderRepository,
  ) {}

  getAuthUrl(userId: number): string {
    logger.info(`[Gmail OAuth] GOOGLE_REDIRECT_URI = "${CONSTANTS.GOOGLE_REDIRECT_URI}"`);
    const oauth2Client = this.createOAuth2Client();
    const state = createOAuthState(userId);
    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: GMAIL_SCOPES,
      prompt: 'consent',
      state,
    });
    logger.info(`[Gmail OAuth] Generated auth URL redirect_uri param = "${new URL(url).searchParams.get('redirect_uri')}"`);
    return url;
  }

  async handleCallback(userId: number, data: GmailCallbackDTO): Promise<EmailConnectionResponseDTO> {
    try {
      const oauth2Client = this.createOAuth2Client(data.redirect_uri);
      const { tokens } = await oauth2Client.getToken(data.code);

      if (!tokens.access_token || !tokens.refresh_token) {
        throw new InternalServerException('Failed to retrieve OAuth tokens');
      }

      // Google lets users untick individual permissions on the consent screen.
      // Without read access there is nothing to sync, so drop the grant and say so.
      const granted = (tokens.scope ?? '').split(/\s+/);
      if (!granted.includes(GMAIL_READONLY_SCOPE)) {
        await revokeGoogleGrant(0, tokenEncryptionService.encrypt(tokens.refresh_token));
        throw new HttpError(
          400,
          'Bad Request',
          'Vela needs permission to read your bank emails. Please allow it on the Google screen.',
          'GMAIL_READONLY_NOT_GRANTED',
        );
      }

      oauth2Client.setCredentials(tokens);
      const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

      const profile = await gmail.users.getProfile({ userId: 'me' });
      const gmailAddress = profile.data.emailAddress as string;

      const existing = await this.connectionRepository.findByUserAndEmail(userId, gmailAddress);

      if (!existing) {
        // A brand-new distinct address: enforce the plan's connection cap here,
        // before touching the user's real Gmail account (label/filter), since
        // this is the authoritative gate — the frontend's own pre-check (if
        // any) may be stale or bypassed, and OAuth has already completed by
        // this point regardless.
        const user = await this.userRepository.findById(userId);
        const maxConnections = getMaxEmailConnectionsForPlan(user?.planTier ?? 'free');
        if (maxConnections !== null) {
          const userConnections = await this.connectionRepository.findAllByUser(userId);
          // Revoked connections don't count against the cap — the user can
          // reconnect the same address, or connect a different one, once
          // they've revoked the old one.
          const nonRevokedCount = userConnections.filter(
            (c) => c.status !== ConnectionStatusEnum.REVOKED,
          ).length;
          if (nonRevokedCount >= maxConnections) {
            throw new PlanLimitException(
              `Free plan is limited to ${maxConnections} email connection${maxConnections === 1 ? '' : 's'}. Upgrade to Pro for unlimited connections.`,
              'PLAN_LIMIT_EMAIL_CONNECTIONS',
            );
          }
        }
      }

      // Reconnecting a connection made with the old full-access grant: remove
      // the label and filter Vela created while the old tokens still allow it.
      if (existing?.gmailLabelId && (await this.connectionRepository.claimLegacy(existing.id, existing.gmailLabelId))) {
        await this.cleanUpLegacyGmailSetup(existing, existing.gmailLabelId);
        await revokeGoogleGrant(existing.id, existing.encryptedRefreshToken, existing.encryptedAccessToken);
      }

      const encryptedAccessToken = tokenEncryptionService.encrypt(tokens.access_token);
      const encryptedRefreshToken = tokenEncryptionService.encrypt(tokens.refresh_token);
      const tokenExpiresAt = new Date(tokens.expiry_date || Date.now() + 3600 * 1000);

      let connection: IEmailConnection;
      let alreadyConnected = false;

      if (existing) {
        // Refresh tokens for an existing connection (re-auth) without treating it as new.
        alreadyConnected = true;
        connection = await this.connectionRepository.update(existing.id, {
          encryptedAccessToken,
          encryptedRefreshToken,
          tokenExpiresAt,
          gmailLabelId: null,
          gmailLabelName: null,
          status: ConnectionStatusEnum.ACTIVE,
        });
      } else {
        connection = await this.connectionRepository.create({
          userId,
          gmailAddress,
          encryptedAccessToken,
          encryptedRefreshToken,
          tokenExpiresAt,
          gmailLabelId: null,
          gmailLabelName: null,
          status: ConnectionStatusEnum.ACTIVE,
        });
      }

      // Instant sync: Gmail pings us when this mailbox changes.
      void this.startWatch(connection);

      return { ...this.mapToDTO(connection), already_connected: alreadyConnected };
    } catch (error) {
      if (error instanceof PlanLimitException || error instanceof HttpError) throw error;
      logger.error(`Gmail callback error for userId ${userId} - ${error}`);
      throw new InternalServerException('Failed to connect Gmail account');
    }
  }

  async listConnections(userId: number): Promise<EmailConnectionResponseDTO[]> {
    try {
      const connections = await this.connectionRepository.findAllByUser(userId);
      return connections.map((c) => this.mapToDTO(c));
    } catch (error) {
      logger.error(`Error listing connections for user ${userId} - ${error}`);
      throw new InternalServerException('Failed to list email connections');
    }
  }

  async getConnection(id: number, userId: number): Promise<EmailConnectionResponseDTO> {
    try {
      const connection = await this.connectionRepository.findById(id, userId);
      if (!connection) throw new ResourceNotFoundException('Email connection not found');
      return this.mapToDTO(connection);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) throw error;
      logger.error(`Error fetching connection ${id} - ${error}`);
      throw new InternalServerException('Failed to fetch email connection');
    }
  }

  async triggerSync(id: number, userId: number): Promise<IGeneralResponse<null>> {
    try {
      const connection = await this.connectionRepository.findById(id, userId);
      if (!connection) throw new ResourceNotFoundException('Email connection not found');

      // Fetching is by tracked bank sender now, so nothing in the user's inbox
      // needs relabelling first.
      setImmediate(async () => {
        const { container } = require('tsyringe');
        const IngestionService = require('@/modules/ingestion/ingestion.service').default;
        const ingestionService = container.resolve(IngestionService);
        ingestionService.enqueuePoll(id, 'manual').catch((err: unknown) => {
          logger.error(`Background manual sync failed for connection ${id} - ${err}`);
        });
      });

      return { success: true, message: 'Sync started', data: null };
    } catch (error) {
      if (error instanceof ResourceNotFoundException) throw error;
      logger.error(`Error triggering sync for connection ${id} - ${error}`);
      throw new InternalServerException('Failed to trigger sync');
    }
  }

  async getStats(id: number, userId: number): Promise<IConnectionStats> {
    try {
      const connection = await this.connectionRepository.findById(id, userId);
      if (!connection) throw new ResourceNotFoundException('Email connection not found');
      return await this.ingestionRepository.getConnectionStats(id);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) throw error;
      logger.error(`Error fetching stats for connection ${id} - ${error}`);
      throw new InternalServerException('Failed to fetch connection stats');
    }
  }

  async deleteConnectionData(id: number, userId: number): Promise<IGeneralResponse<null>> {
    try {
      const connection = await this.connectionRepository.findById(id, userId);
      if (!connection) throw new ResourceNotFoundException('Email connection not found');
      await this.ingestionRepository.deleteConnectionData(id);
      // Not just accounts this connection's own transactions touched — any of the
      // user's accounts left with zero transactions afterward is orphaned junk,
      // regardless of which connection (or manual entry) originally fed it.
      const accounts = await this.accountService.listAccounts(userId);
      await Promise.all([
        this.budgetRepository.deleteAllForUser(userId),
        this.insightRepository.deleteAllForUser(userId),
        this.accountService.deactivateOrphaned(userId, accounts.map((a) => a.id)),
      ]);
      return { success: true, message: 'Connection data deleted', data: null };
    } catch (error) {
      if (error instanceof ResourceNotFoundException) throw error;
      logger.error(`Error deleting data for connection ${id} - ${error}`);
      throw new InternalServerException('Failed to delete connection data');
    }
  }

  async deleteConnection(id: number, userId: number): Promise<IGeneralResponse<null>> {
    try {
      const connection = await this.connectionRepository.findById(id, userId);
      if (!connection) throw new ResourceNotFoundException('Email connection not found');

      await this.stopWatch(connection);
      await revokeGoogleGrant(id, connection.encryptedRefreshToken, connection.encryptedAccessToken);

      await this.connectionRepository.delete(id, userId);
      return { success: true, message: 'Email connection removed', data: null };
    } catch (error) {
      if (error instanceof ResourceNotFoundException) throw error;
      logger.error(`Error deleting connection ${id} - ${error}`);
      throw new InternalServerException('Failed to delete email connection');
    }
  }

  /**
   * Starts tracking a sender for this user (used by the older report-sender
   * endpoint) and syncs its history. Nothing in the user's Gmail is changed.
   */
  async trackSenderAndResync(userId: number, senderEmail: string, bankId: number | null = null): Promise<void> {
    const sender = normalizeSender(senderEmail);
    if (!sender) return;
    await this.trackedSenderRepository.upsert({ userId, bankId, sender, source: 'manual' });
    const connections = await this.connectionRepository.findAllByUser(userId);
    const { container } = require('tsyringe');
    const IngestionService = require('@/modules/ingestion/ingestion.service').default;
    const ingestionService = container.resolve(IngestionService);
    for (const c of connections.filter((c) => c.status === ConnectionStatusEnum.ACTIVE)) {
      await ingestionService.enqueuePoll(c.id, 'manual', { delayMs: 5000, dedupeId: `senders-changed-${c.id}` });
    }
  }

  /**
   * One-time move of connections made with the old full-access grant
   * (gmail.modify + gmail.settings.basic) to read-only access. For each one:
   * delete the "Bank Transactions" filter and label Vela created (emails are
   * not touched), revoke the old grant, mark the connection revoked and ask the
   * user to reconnect. Safe to run repeatedly and from several instances: each
   * connection is claimed atomically first. Returns how many were migrated.
   */
  async migrateLegacyConnections(): Promise<number> {
    let migrated = 0;
    for (const connection of await this.connectionRepository.findLegacyLabelled()) {
      const labelId = connection.gmailLabelId;
      if (!labelId || !(await this.connectionRepository.claimLegacy(connection.id, labelId))) continue;
      try {
        const wasActive = connection.status === ConnectionStatusEnum.ACTIVE;
        if (wasActive) await this.cleanUpLegacyGmailSetup(connection, labelId);
        await revokeGoogleGrant(connection.id, connection.encryptedRefreshToken, connection.encryptedAccessToken);
        await this.connectionRepository.updateStatus(connection.id, ConnectionStatusEnum.REVOKED);
        if (wasActive) {
          await this.notificationService.create({
            userId: connection.userId,
            type: 'sync_failed',
            title: 'Reconnect Gmail',
            body: 'Vela now only needs read-only access to your bank emails. Reconnect Gmail to keep syncing. We removed the "Bank Transactions" label and filter we had created; your emails are untouched.',
            data: { connectionId: connection.id, reason: 'readonly_migration' },
          });
        }
        migrated++;
        logger.info(`[EmailConnection] Migrated legacy connection ${connection.id} to read-only (reconnect required)`);
      } catch (err) {
        logger.error(`[EmailConnection] Legacy migration failed for connection ${connection.id} - ${err}`);
      }
    }
    return migrated;
  }

  /**
   * Asks Gmail to notify our Pub/Sub topic whenever this mailbox changes.
   * Gmail ends a watch after 7 days, so renewWatches() runs daily. Best effort:
   * when it fails, the regular poll still syncs, just not instantly.
   */
  async startWatch(connection: IEmailConnection): Promise<void> {
    if (!isGmailPushEnabled()) return;
    try {
      const oauth2Client = await this.getOAuth2Client(connection);
      const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
      const res = await gmail.users.watch({
        userId: 'me',
        requestBody: { topicName: CONSTANTS.GMAIL_PUBSUB_TOPIC },
      });
      const expiresAt = res.data.expiration ? new Date(Number(res.data.expiration)) : null;
      await this.connectionRepository.updateWatchExpiry(connection.id, expiresAt);
      logger.info(`[GmailPush] Watching connection ${connection.id} until ${expiresAt?.toISOString() ?? 'unknown'}`);
    } catch (err) {
      logger.warn(`[GmailPush] Could not start watch for connection ${connection.id} - ${err}`);
    }
  }

  /** Renews watches that are missing or end within two days. Returns how many were attempted. */
  async renewWatches(): Promise<number> {
    if (!isGmailPushEnabled()) return 0;
    const due = await this.connectionRepository.findWatchesDueBefore(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000));
    for (const connection of due) await this.startWatch(connection);
    return due.length;
  }

  /**
   * A Gmail push for this address: sync each active connection for it now.
   * Bursts of changes collapse into one sync per connection. Fetching is still
   * limited to the user's tracked bank senders.
   */
  async handleGmailPush(emailAddress: string): Promise<number> {
    const connections = await this.connectionRepository.findActiveByGmailAddress(emailAddress);
    if (connections.length === 0) return 0;
    const { container } = require('tsyringe');
    const IngestionService = require('@/modules/ingestion/ingestion.service').default;
    const ingestionService = container.resolve(IngestionService);
    for (const c of connections) {
      await ingestionService.enqueuePoll(c.id, 'push', { delayMs: 2000, dedupeId: `push-${c.id}` });
    }
    return connections.length;
  }

  /** Stops Gmail push for a connection. Best effort; revoking the grant ends it anyway. */
  private async stopWatch(connection: IEmailConnection): Promise<void> {
    if (!connection.gmailWatchExpiresAt) return;
    try {
      const oauth2Client = await this.getOAuth2Client(connection);
      await google.gmail({ version: 'v1', auth: oauth2Client }).users.stop({ userId: 'me' });
    } catch (err) {
      logger.warn(`[GmailPush] Could not stop watch for connection ${connection.id} - ${err}`);
    }
  }

  /**
   * Deletes the Gmail filter(s) that file mail into Vela's label, then the label
   * itself. Deleting a label never deletes emails. Best effort: needs the old
   * full-access grant, and does nothing useful once that is gone.
   */
  private async cleanUpLegacyGmailSetup(connection: IEmailConnection, labelId: string): Promise<void> {
    try {
      const oauth2Client = await this.getOAuth2Client(connection);
      const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
      const filters = (await gmail.users.settings.filters.list({ userId: 'me' })).data.filter ?? [];
      for (const f of filters) {
        if (f.id && f.action?.addLabelIds?.includes(labelId)) {
          await gmail.users.settings.filters.delete({ userId: 'me', id: f.id });
        }
      }
      await gmail.users.labels.delete({ userId: 'me', id: labelId }).catch((err: { code?: number }) => {
        if (err?.code !== 404) throw err;
      });
      logger.info(`[EmailConnection] Removed legacy Gmail label/filter for connection ${connection.id}`);
    } catch (err) {
      logger.warn(`[EmailConnection] Could not remove legacy Gmail label/filter for connection ${connection.id} - ${err}`);
    }
  }

  async getOAuth2Client(connection: IEmailConnection): Promise<any> {
    const oauth2Client = this.createOAuth2Client();
    const accessToken = tokenEncryptionService.decrypt(connection.encryptedAccessToken);
    const refreshToken = tokenEncryptionService.decrypt(connection.encryptedRefreshToken);

    oauth2Client.setCredentials({
      access_token: accessToken,
      refresh_token: refreshToken,
      expiry_date: connection.tokenExpiresAt.getTime(),
    });

    if (connection.tokenExpiresAt < new Date()) {
      try {
        const { credentials } = await oauth2Client.refreshAccessToken();
        const newAccessToken = tokenEncryptionService.encrypt(credentials.access_token!);
        const newExpiry = new Date(credentials.expiry_date || Date.now() + 3600 * 1000);
        await this.connectionRepository.updateTokens(connection.id, newAccessToken, newExpiry);
        oauth2Client.setCredentials(credentials);
      } catch (err: any) {
        const isRevoked =
          err?.message?.includes('invalid_grant') ||
          err?.response?.data?.error === 'invalid_grant';
        if (isRevoked) {
          await this.connectionRepository.updateStatus(
            connection.id,
            ConnectionStatusEnum.REVOKED,
          );
          logger.warn(
            `[Gmail OAuth] invalid_grant for connection ${connection.id} — marked revoked`,
          );
          throw new GmailAuthRevokedError(connection.id);
        }
        throw err;
      }
    }

    return oauth2Client;
  }

  private createOAuth2Client(redirectUri?: string) {
    return new google.auth.OAuth2(
      CONSTANTS.GOOGLE_WEB_CLIENT_ID,
      CONSTANTS.GOOGLE_CLIENT_SECRET,
      redirectUri || CONSTANTS.GOOGLE_REDIRECT_URI,
    );
  }

  private mapToDTO(c: IEmailConnection): EmailConnectionResponseDTO {
    return {
      id: c.id,
      gmail_address: c.gmailAddress,
      status: c.status,
      gmail_label_id: c.gmailLabelId,
      gmail_label_name: c.gmailLabelName,
      last_synced_at: c.lastSyncedAt,
      created_at: c.createdAt,
      already_connected: false,
    };
  }
}

export default EmailConnectionService;

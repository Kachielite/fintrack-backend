import { inject, injectable } from 'tsyringe';
import { BadRequestException, InternalServerException, ResourceNotFoundException } from '@/common/exception';
import { HttpError } from '@/common/exception/http-error';
import logger from '@/common/lib/logger';
import { IBankRepository } from '@/modules/bank/bank.repository';
import { IIngestionRepository } from '@/modules/ingestion/ingestion.repository';
import { IEmailConnectionRepository } from '@/modules/email-connection/email-connection.repository';
import { ConnectionStatusEnum } from '@/modules/email-connection/email-connection.enum';
import { ITrackedSenderRepository } from './tracked-sender.repository';
import { ITrackedSenderWithBank } from './tracked-sender.interface';
import { normalizeSender } from './tracked-sender.matching';
import { AddSenderDTO, TrackedSenderResponseDTO } from './tracked-sender.dto';

export const MAX_TRACKED_SENDERS_PER_USER = 50;

// Tracking a whole personal-mail domain would mean reading the user's personal
// email. Individual addresses on these domains are still allowed.
const PERSONAL_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'outlook.com', 'hotmail.com', 'live.com',
  'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com',
  'gmx.de', 'mail.com', 'zoho.com', 'yandex.com', 'yandex.ru', 'mail.ru', 'qq.com', '163.com',
]);

export interface ITrackedSenderService {
  listSenders(userId: number): Promise<TrackedSenderResponseDTO[]>;
  pickBanks(userId: number, bankIds: number[]): Promise<TrackedSenderResponseDTO[]>;
  addSender(userId: number, data: AddSenderDTO): Promise<TrackedSenderResponseDTO>;
  setEnabled(id: number, userId: number, enabled: boolean): Promise<TrackedSenderResponseDTO>;
  removeSender(id: number, userId: number): Promise<{ success: true }>;
  removeBank(userId: number, bankId: number): Promise<{ success: true; removed: number }>;
}

@injectable()
class TrackedSenderService implements ITrackedSenderService {
  constructor(
    @inject('ITrackedSenderRepository') private repository: ITrackedSenderRepository,
    @inject('IBankRepository') private bankRepository: IBankRepository,
    @inject('IIngestionRepository') private ingestionRepository: IIngestionRepository,
    @inject('IEmailConnectionRepository') private connectionRepository: IEmailConnectionRepository,
  ) {}

  async listSenders(userId: number): Promise<TrackedSenderResponseDTO[]> {
    try {
      return (await this.repository.findAllByUser(userId)).map((s) => this.mapToDTO(s));
    } catch (error) {
      logger.error(`[TrackedSender] Error listing senders for user ${userId} - ${error}`);
      throw new InternalServerException('Failed to list tracked senders');
    }
  }

  /** Tracks every known sender address and domain of each picked bank. */
  async pickBanks(userId: number, bankIds: number[]): Promise<TrackedSenderResponseDTO[]> {
    try {
      const banks = await Promise.all([...new Set(bankIds)].map((id) => this.bankRepository.findById(id)));
      const missing = bankIds.filter((id) => !banks.some((b) => b?.id === id && b.isActive));
      if (missing.length) throw new ResourceNotFoundException(`Bank not found: ${missing.join(', ')}`);

      const toAdd = banks.flatMap((bank) => {
        const senders = [
          ...bank!.knownSenderEmails.map((e) => normalizeSender(e)),
          ...bank!.knownSenderDomains.map((d) => normalizeSender(`@${d.replace(/^@/, '')}`)),
        ].filter((s): s is string => !!s);
        return [...new Set(senders)].map((sender) => ({ bankId: bank!.id, sender }));
      });
      const noSenders = banks.filter((b) => !toAdd.some((a) => a.bankId === b!.id));
      if (noSenders.length) {
        throw new BadRequestException(
          `We don't know the alert address for ${noSenders.map((b) => b!.name).join(', ')} yet. Add it manually.`,
        );
      }

      await this.assertRoomFor(userId, toAdd.map((a) => a.sender));
      for (const a of toAdd) {
        await this.repository.upsert({ userId, bankId: a.bankId, sender: a.sender, source: 'picked' });
      }
      await this.requeueSkippedEmails(userId);
      return this.listSenders(userId);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      logger.error(`[TrackedSender] Error picking banks for user ${userId} - ${error}`);
      throw new InternalServerException('Failed to add banks');
    }
  }

  async addSender(userId: number, data: AddSenderDTO): Promise<TrackedSenderResponseDTO> {
    try {
      const sender = normalizeSender(data.sender);
      if (!sender) throw new BadRequestException('Enter an email address like alerts@yourbank.com, or a domain like yourbank.com');
      if (sender.startsWith('@') && PERSONAL_MAIL_DOMAINS.has(sender.slice(1))) {
        throw new BadRequestException(
          `${sender.slice(1)} is a personal email provider. Add your bank's exact alert address instead.`,
        );
      }

      let bankId: number | null = null;
      if (data.bank_id) {
        const bank = await this.bankRepository.findById(data.bank_id);
        if (!bank || !bank.isActive) throw new ResourceNotFoundException('Bank not found');
        bankId = bank.id;
      } else {
        // Link it to a known bank when the address or domain already belongs to one.
        const probe = sender.startsWith('@') ? `alerts${sender}` : sender;
        bankId = (await this.bankRepository.findBySenderEmail(probe))?.bank.id ?? null;
      }

      await this.assertRoomFor(userId, [sender]);
      const row = await this.repository.upsert({ userId, bankId, sender, source: 'manual' });
      await this.requeueSkippedEmails(userId);
      const withBank = (await this.repository.findAllByUser(userId)).find((s) => s.id === row.id);
      return this.mapToDTO(withBank ?? { ...row, bankName: null, bankLogoUrl: null });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      logger.error(`[TrackedSender] Error adding sender for user ${userId} - ${error}`);
      throw new InternalServerException('Failed to add sender');
    }
  }

  async setEnabled(id: number, userId: number, enabled: boolean): Promise<TrackedSenderResponseDTO> {
    try {
      const row = await this.repository.setEnabled(id, userId, enabled);
      if (!row) throw new ResourceNotFoundException('Tracked sender not found');
      if (enabled) await this.requeueSkippedEmails(userId);
      const withBank = (await this.repository.findAllByUser(userId)).find((s) => s.id === row.id);
      return this.mapToDTO(withBank ?? { ...row, bankName: null, bankLogoUrl: null });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      logger.error(`[TrackedSender] Error updating sender ${id} - ${error}`);
      throw new InternalServerException('Failed to update sender');
    }
  }

  async removeSender(id: number, userId: number): Promise<{ success: true }> {
    try {
      if (!(await this.repository.delete(id, userId))) throw new ResourceNotFoundException('Tracked sender not found');
      return { success: true };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      logger.error(`[TrackedSender] Error removing sender ${id} - ${error}`);
      throw new InternalServerException('Failed to remove sender');
    }
  }

  async removeBank(userId: number, bankId: number): Promise<{ success: true; removed: number }> {
    try {
      const removed = await this.repository.deleteByBank(userId, bankId);
      if (removed === 0) throw new ResourceNotFoundException('No tracked senders for that bank');
      return { success: true, removed };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      logger.error(`[TrackedSender] Error removing bank ${bankId} for user ${userId} - ${error}`);
      throw new InternalServerException('Failed to remove bank');
    }
  }

  private async assertRoomFor(userId: number, senders: string[]): Promise<void> {
    const existing = new Set((await this.repository.findAllByUser(userId)).map((s) => s.sender));
    const newCount = new Set(senders.filter((s) => !existing.has(s))).size;
    if (existing.size + newCount > MAX_TRACKED_SENDERS_PER_USER) {
      throw new BadRequestException(`You can track up to ${MAX_TRACKED_SENDERS_PER_USER} senders`);
    }
  }

  /**
   * Emails skipped earlier because their sender wasn't tracked get one more
   * pass from the retry sweep (every 30 minutes), now that the list changed.
   */
  private async requeueSkippedEmails(userId: number): Promise<void> {
    const count = await this.ingestionRepository.requeueUnknownSenderForUser(userId);
    if (count > 0) logger.info(`[TrackedSender] Requeued ${count} skipped email(s) for user ${userId}`);
    await this.syncHistory(userId);
  }

  /**
   * Fetching is by tracked sender, so a newly tracked bank's past alerts are
   * only read by a fresh history sync. Delayed and de-duplicated per connection
   * so several quick changes trigger one sync. Never throws: the sender is saved
   * either way, and the next scheduled poll picks up new mail.
   */
  protected async syncHistory(userId: number): Promise<void> {
    try {
      const connections = (await this.connectionRepository.findAllByUser(userId)).filter(
        (c) => c.status === ConnectionStatusEnum.ACTIVE,
      );
      if (connections.length === 0) return;
      // Resolved lazily: ingestion depends on half the app, and this keeps the
      // tracked-sender module importable on its own (and in tests).
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { container } = require('tsyringe');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const IngestionService = require('@/modules/ingestion/ingestion.service').default;
      const ingestion = container.resolve(IngestionService);
      for (const c of connections) {
        await ingestion.enqueuePoll(c.id, 'manual', { delayMs: 5000, dedupeId: `senders-changed-${c.id}` });
      }
    } catch (err) {
      logger.error(`[TrackedSender] Failed to start history sync for user ${userId} - ${err}`);
    }
  }

  private mapToDTO(s: ITrackedSenderWithBank): TrackedSenderResponseDTO {
    return {
      id: s.id,
      sender: s.sender,
      bank_id: s.bankId,
      bank_name: s.bankName,
      bank_logo_url: s.bankLogoUrl,
      source: s.source,
      enabled: s.enabled,
      created_at: s.createdAt,
    };
  }
}

export default TrackedSenderService;

import { inject, injectable } from 'tsyringe';
import { IBankRepository } from './bank.repository';
import { IBank } from './bank.interface';
import { BankResponseDTO } from './bank.dto';
import { InternalServerException, ResourceNotFoundException } from '@/common/exception';
import logger from '@/common/lib/logger';
import TrackedSenderService from '@/modules/tracked-sender/tracked-sender.service';
import { HttpError } from '@/common/exception/http-error';

export interface IBankService {
  listBanks(): Promise<BankResponseDTO[]>;
  getBank(id: number): Promise<BankResponseDTO>;
  reportSender(userId: number, senderEmail: string, bankName?: string): Promise<{ matched: boolean; bankName: string | null }>;
}

@injectable()
class BankService implements IBankService {
  constructor(
    @inject('IBankRepository') private bankRepository: IBankRepository,
    @inject(TrackedSenderService) private trackedSenderService: TrackedSenderService,
  ) {}

  async listBanks(): Promise<BankResponseDTO[]> {
    try {
      logger.info('[Bank] Listing all banks');
      const banks = await this.bankRepository.findAll();
      return banks.map((b) => this.mapToDTO(b));
    } catch (error) {
      logger.error(`Error listing banks - ${error}`);
      throw new InternalServerException('Failed to list banks');
    }
  }

  async getBank(id: number): Promise<BankResponseDTO> {
    try {
      logger.info(`[Bank] Fetching bank ${id}`);
      const bank = await this.bankRepository.findById(id);
      if (!bank) throw new ResourceNotFoundException('Bank not found');
      return this.mapToDTO(bank);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) throw error;
      logger.error(`Error fetching bank ${id} - ${error}`);
      throw new InternalServerException('Failed to fetch bank');
    }
  }

  /**
   * "This email is from my bank": starts tracking the sender for THIS user
   * only, linked to a known bank when we can tell which. Never edits the
   * shared bank list, so one user can't attach an address to everyone's bank
   * or create banks. Kept for the current app; tracked senders replace it.
   */
  async reportSender(userId: number, senderEmail: string, bankName?: string): Promise<{ matched: boolean; bankName: string | null }> {
    try {
      const normalized = senderEmail.toLowerCase().trim();

      // 1. Exact / domain match against known banks
      const match = await this.bankRepository.findBySenderEmail(normalized);
      if (match) {
        await this.trackedSenderService.addSender(userId, { sender: normalized, bank_id: match.bank.id });
        logger.info(`[Bank] reportSender: tracking sender for user ${userId}, matched "${match.bank.name}"`);
        return { matched: true, bankName: match.bank.name };
      }

      // 2. Name match among existing banks, when the user said which bank it is
      let named: IBank | undefined;
      if (bankName) {
        const query = bankName.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
        if (query) {
          named = (await this.bankRepository.findAll()).find((b) => {
            const name = b.name.toLowerCase().replace(/[^a-z0-9\s]/g, '');
            return name.includes(query) || query.includes(name);
          });
        }
      }

      await this.trackedSenderService.addSender(userId, { sender: normalized, bank_id: named?.id });
      logger.info(`[Bank] reportSender: tracking sender for user ${userId}${named ? `, linked to "${named.name}"` : ''}`);
      return { matched: false, bankName: named?.name ?? null };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      logger.error(`[Bank] reportSender error - ${error}`);
      throw new InternalServerException('Failed to report bank sender');
    }
  }

  private mapToDTO(bank: IBank): BankResponseDTO {
    return {
      id: bank.id,
      name: bank.name,
      short_code: bank.shortCode,
      country: bank.country,
      known_sender_emails: bank.knownSenderEmails,
      logo_url: bank.logoUrl,
      is_active: bank.isActive,
    };
  }
}

export default BankService;

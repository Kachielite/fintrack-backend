import { inject, injectable } from 'tsyringe';
import { IUserRepository } from './user.repository';
import { IUser, ICompleteOnboarding, IUpdateUser } from './user.interface';
import { UpdateUserDTO, CompleteOnboardingDTO, UserResponseDTO } from './user.dto';
import { IGeneralResponse } from '@/common/types/interface';
import { InternalServerException, ResourceNotFoundException } from '@/common/exception';
import logger from '@/common/lib/logger';
import { IEmailConnectionRepository } from '@/modules/email-connection/email-connection.repository';
import { revokeGoogleGrant } from '@/modules/email-connection/google-revoke';

const DELETION_GRACE_PERIOD_DAYS = 14;

export interface IUserService {
  getMe(userId: number): Promise<UserResponseDTO>;
  updateMe(userId: number, data: UpdateUserDTO): Promise<UserResponseDTO>;
  completeOnboarding(userId: number, data: CompleteOnboardingDTO): Promise<UserResponseDTO>;
  deleteMe(userId: number): Promise<IGeneralResponse<null>>;
  purgeScheduledDeletions(): Promise<void>;
}

@injectable()
class UserService implements IUserService {
  constructor(
    @inject('IUserRepository') private userRepository: IUserRepository,
    @inject('IEmailConnectionRepository') private emailConnectionRepository: IEmailConnectionRepository,
  ) {}

  async getMe(userId: number): Promise<UserResponseDTO> {
    try {
      logger.info(`[User] Fetching profile for user ${userId}`);
      const user = await this.userRepository.findById(userId);
      if (!user) throw new ResourceNotFoundException('User not found');
      return this.mapToDTO(user);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) throw error;
      logger.error(`Error fetching user ${userId} - ${error}`);
      throw new InternalServerException('Failed to fetch user profile');
    }
  }

  async updateMe(userId: number, data: UpdateUserDTO): Promise<UserResponseDTO> {
    try {
      logger.info(`[User] Updating profile for user ${userId}`);
      const updateData: Partial<IUpdateUser> = {};
      if (data.first_name) updateData.firstName = data.first_name;
      if (data.last_name !== undefined) updateData.lastName = data.last_name;
      if (data.ref_currency) updateData.refCurrency = data.ref_currency;
      if (data.advisor_tone) updateData.advisorTone = data.advisor_tone;
      if (data.goal_type) updateData.goalType = data.goal_type;
      if (data.income_range) updateData.incomeRange = data.income_range;
      if (data.pay_frequency) updateData.payFrequency = data.pay_frequency;

      const updated = await this.userRepository.updateUser(userId, updateData);
      return this.mapToDTO(updated);
    } catch (error) {
      logger.error(`Error updating user ${userId} - ${error}`);
      throw new InternalServerException('Failed to update user profile');
    }
  }

  async completeOnboarding(userId: number, data: CompleteOnboardingDTO): Promise<UserResponseDTO> {
    try {
      logger.info(`[User] Completing onboarding for user ${userId}`);
      const onboardingData: ICompleteOnboarding = {
        goalType: data.goal_type,
        incomeRange: data.income_range,
        payFrequency: data.pay_frequency,
        refCurrency: data.ref_currency,
      };
      const updated = await this.userRepository.completeOnboarding(userId, onboardingData);
      return this.mapToDTO(updated);
    } catch (error) {
      logger.error(`Error completing onboarding for user ${userId} - ${error}`);
      throw new InternalServerException('Failed to complete onboarding');
    }
  }

  async deleteMe(userId: number): Promise<IGeneralResponse<null>> {
    try {
      logger.info(`[User] Scheduling account deletion for user ${userId}`);
      const user = await this.userRepository.findById(userId);
      if (!user) throw new ResourceNotFoundException('User not found');
      await this.userRepository.scheduleDeletion(userId);
      return {
        success: true,
        message: 'Account scheduled for deletion. Log in within 14 days to cancel.',
        data: null,
      };
    } catch (error) {
      if (error instanceof ResourceNotFoundException) throw error;
      logger.error(`Error deleting user ${userId} - ${error}`);
      throw new InternalServerException('Failed to delete account');
    }
  }

  async purgeScheduledDeletions(): Promise<void> {
    try {
      logger.info('[User] Starting scheduled-deletion purge job');
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - DELETION_GRACE_PERIOD_DAYS);

      const pending = await this.userRepository.findPendingDeletionOlderThan(cutoff);
      for (const user of pending) {
        // Revoke Vela's Gmail access before the rows (and their tokens) disappear;
        // otherwise the grant would outlive the account in the user's Google settings.
        const connections = await this.emailConnectionRepository.findAllByUser(user.id);
        for (const c of connections) {
          await revokeGoogleGrant(c.id, c.encryptedRefreshToken, c.encryptedAccessToken);
        }
        await this.userRepository.hardDeleteUser(user.id);
        logger.info(`[User] Purged user ${user.id} after 14-day deletion grace period`);
      }
      logger.info(`[User] Scheduled-deletion purge job complete (${pending.length} user(s) purged)`);
    } catch (error) {
      logger.error(`Error purging scheduled deletions - ${error}`);
    }
  }

  private mapToDTO(user: IUser): UserResponseDTO {
    return {
      id: user.id,
      email: user.email,
      first_name: user.firstName,
      last_name: user.lastName,
      ref_currency: user.refCurrency,
      advisor_tone: user.advisorTone,
      goal_type: user.goalType,
      income_range: user.incomeRange,
      pay_frequency: user.payFrequency,
      onboarding_complete: user.onboardingComplete,
      plan_tier: user.planTier,
      created_at: user.createdAt,
    };
  }
}

export default UserService;

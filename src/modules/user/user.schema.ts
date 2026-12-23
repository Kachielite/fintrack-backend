import { boolean, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

export const UserSchema = pgTable('users', {
  id: serial('id').primaryKey(),
  email: text('email').notNull().unique(),
  firstName: text('first_name').notNull(),
  lastName: text('last_name'),
  refCurrency: text('ref_currency').default('NGN').notNull(),
  advisorTone: text('advisor_tone').default('warm').notNull(),
  goalType: text('goal_type'),
  incomeRange: text('income_range'),
  payFrequency: text('pay_frequency'),
  onboardingComplete: boolean('onboarding_complete').default(false).notNull(),
  // Only for people who signed in before auth_sessions existed; new sign-ins never set it.
  // Those refresh tokens last 30 days, after which this column can be dropped.
  refreshTokenHash: text('refresh_token_hash'),
  passwordHash: text('password_hash'),
  planTier: text('plan_tier').default('free').notNull(),
  dataRetentionMonths: integer('data_retention_months').default(3).notNull(),
  deletedAt: timestamp('deleted_at'),
  termsAcceptedAt: timestamp('terms_accepted_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

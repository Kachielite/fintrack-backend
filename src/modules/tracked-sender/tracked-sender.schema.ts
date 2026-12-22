import { boolean, index, integer, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { UserSchema } from '@/modules/user/user.schema';
import { BankSchema } from '@/modules/bank/bank.schema';

/**
 * The bank senders each user has chosen to track. Only email from these
 * senders is read for that user (plan BE-C2/C3).
 *
 * `sender` is either a full address (alerts@bank.com) or a whole domain
 * written as "@bank.com", which also covers its subdomains.
 */
export const TrackedSenderSchema = pgTable(
  'user_tracked_senders',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => UserSchema.id, { onDelete: 'cascade' })
      .notNull(),
    bankId: integer('bank_id').references(() => BankSchema.id, { onDelete: 'set null' }),
    sender: text('sender').notNull(),
    // picked: added by choosing a bank from the list; manual: typed in by the user;
    // discovered: confirmed from a "find my bank" scan.
    source: text('source').notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    userSenderUnique: uniqueIndex('user_tracked_senders_user_sender_unique').on(table.userId, table.sender),
    userIdx: index('user_tracked_senders_user_idx').on(table.userId),
  }),
);

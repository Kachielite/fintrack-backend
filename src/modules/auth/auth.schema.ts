import { index, integer, pgTable, serial, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { UserSchema } from '@/modules/user/user.schema';

export const AuthProviderSchema = pgTable('auth_providers', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => UserSchema.id, { onDelete: 'cascade' })
    .notNull(),
  provider: text('provider').notNull(),
  providerUserId: text('provider_user_id').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** One row per sign-in, so each device can stay signed in, and sign out, on its own. */
export const AuthSessionSchema = pgTable(
  'auth_sessions',
  {
    // Also the `sid` claim of the tokens issued for this sign-in.
    id: uuid('id').primaryKey(),
    userId: integer('user_id')
      .references(() => UserSchema.id, { onDelete: 'cascade' })
      .notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    expiresAt: timestamp('expires_at').notNull(),
  },
  (table) => [index('auth_sessions_user_idx').on(table.userId)],
);

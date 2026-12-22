import { z } from 'zod';
import { TransactionTypeEnum, TransactionStatusEnum } from './transaction.enum';

export const NOTE_MAX_LENGTH = 500;

export const CorrectTransactionSchema = z.object({
  merchant: z.string().min(1).optional(),
  category: z.string().min(1).optional(),
  transaction_type: z.nativeEnum(TransactionTypeEnum).optional(),
  // The amount's size; the sign comes from transaction_type (or the row's current
  // type), so a negative value is treated the same as its positive counterpart.
  amount: z
    .number()
    .refine((n) => n !== 0, { message: 'amount must not be zero' })
    .optional(),
  // Free-text note. An empty string or null clears it.
  note: z.string().trim().max(NOTE_MAX_LENGTH).nullable().optional(),
});
export type CorrectTransactionDTO = z.infer<typeof CorrectTransactionSchema>;

// The frontend's filter UI is inherently multi-select for category, currency,
// bank, and account - accept a comma-separated list for each (a single value
// with no comma still works as a 1-element list) rather than forcing the
// client to filter client-side against whatever's already loaded, which
// silently misses matches outside the current page cache. See
// fintrack-backend#138.
const stringList = z
  .string()
  .transform((val) => val.split(',').map((s) => s.trim()).filter(Boolean))
  .optional();
const numberList = z
  .string()
  .transform((val) => val.split(',').map((s) => Number(s.trim())).filter((n) => !isNaN(n)))
  .optional();

export const TransactionQuerySchema = z
  .object({
    page: z.coerce.number().default(1),
    limit: z.coerce.number().default(20),
    category: stringList,
    currency: stringList,
    bank_id: numberList,
    account_id: numberList,
    status: z.nativeEnum(TransactionStatusEnum).optional(),
    date_from: z.string().datetime().optional(),
    date_to: z.string().datetime().optional(),
    search: z.string().optional(),
    exclude_from_totals: z.coerce.boolean().optional(),
    // Money out (debit) or money in (credit).
    transaction_type: z.nativeEnum(TransactionTypeEnum).optional(),
    // Inclusive bounds on the payment's size in the user's reference currency
    // (refAmount, the value totals use), so one range works across currencies.
    amount_min: z.coerce.number().nonnegative().optional(),
    amount_max: z.coerce.number().nonnegative().optional(),
  })
  .refine(
    (q) => q.amount_min === undefined || q.amount_max === undefined || q.amount_min <= q.amount_max,
    { message: 'amount_min must not be greater than amount_max', path: ['amount_min'] },
  );
export type TransactionQueryDTO = z.infer<typeof TransactionQuerySchema>;

export const TransactionSummaryQuerySchema = z.object({
  year: z.coerce.number().optional(),
  month: z.coerce.number().min(1).max(12).optional(),
});

export const ChartDataQuerySchema = z.object({
  period: z.enum(['1m', '3m', '6m']).default('1m'),
});
export type ChartDataQueryDTO = z.infer<typeof ChartDataQuerySchema>;

export const BulkCategorySchema = z.object({
  ids: z.array(z.number().int().positive()).min(1),
  category: z.string().min(1),
});
export type BulkCategoryDTO = z.infer<typeof BulkCategorySchema>;

export const MarkTransferSchema = z.object({
  linked_transaction_id: z.number().int().positive().optional(),
  remember: z.boolean().optional(),
});
export type MarkTransferDTO = z.infer<typeof MarkTransferSchema>;

export const UnmarkTransferSchema = z.object({
  remember: z.boolean().optional(),
});
export type UnmarkTransferDTO = z.infer<typeof UnmarkTransferSchema>;

export const CreateManualTransactionSchema = z.object({
  merchant: z.string().min(1),
  category: z.string().min(1),
  transaction_type: z.nativeEnum(TransactionTypeEnum),
  amount: z.number().positive(),
  currency: z.string().length(3),
  transaction_date: z.string().datetime(),
  account_id: z.number().int().positive().optional(),
  reference: z.string().optional(),
  balance: z.number().optional(),
  note: z.string().trim().max(NOTE_MAX_LENGTH).optional(),
});
export type CreateManualTransactionDTO = z.infer<typeof CreateManualTransactionSchema>;


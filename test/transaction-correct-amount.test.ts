import 'reflect-metadata';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import TransactionService from '../src/modules/transaction/transaction.service';
import { ITransactionRepository } from '../src/modules/transaction/transaction.repository';
import { ITransaction } from '../src/modules/transaction/transaction.interface';
import { TransactionTypeEnum, TransactionStatusEnum, CategoryEnum } from '../src/modules/transaction/transaction.enum';
import { CorrectTransactionSchema } from '../src/modules/transaction/transaction.dto';

function makeTransaction(overrides: Partial<ITransaction> = {}): ITransaction {
  return {
    id: 1,
    userId: 1,
    emailConnectionId: null,
    bankId: 1,
    accountId: 1,
    gmailMessageId: null,
    merchant: 'Shoprite',
    category: CategoryEnum.GROCERIES,
    transactionType: TransactionTypeEnum.DEBIT,
    amount: -10,
    currency: 'EUR',
    refAmount: 11,
    refCurrency: 'USD',
    exchangeRateUsed: 1.1,
    transactionDate: new Date('2026-01-01T12:00:00Z'),
    status: TransactionStatusEnum.UNVERIFIED,
    originalMerchant: null,
    originalCategory: null,
    reference: null,
    balance: null,
    excludeFromTotals: false,
    reviewReasons: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

// EUR -> USD at 1.2 today (the row was stored at 1.1), so a recompute is visible.
const RATES: Record<string, number> = { 'EUR:USD': 1.2, 'USD:USD': 1 };

function setup(row: ITransaction) {
  const rows = [row];
  const repo = {
    async findById(id: number, userId: number) {
      return rows.find((t) => t.id === id && t.userId === userId) ?? null;
    },
    async update(id: number, userId: number, data: Partial<ITransaction>) {
      const t = rows.find((r) => r.id === id && r.userId === userId)!;
      Object.assign(t, data);
      return t;
    },
  };
  const userRepository = { async findById() { return { id: 1, refCurrency: 'USD' }; } };
  const exchangeRateService = {
    async getRate(from: string, to: string) { return RATES[`${from}:${to}`]; },
    async convert(amount: number, from: string, to: string) { return amount * RATES[`${from}:${to}`]; },
  };
  const service = new TransactionService(
    repo as unknown as ITransactionRepository,
    {} as any,
    userRepository as any,
    {} as any,
    exchangeRateService as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { service, row };
}

describe('PATCH /transactions/:id amount edit', () => {
  test('recomputes refAmount and exchangeRateUsed so totals pick up the new amount', async () => {
    const { service, row } = setup(makeTransaction());

    const result = await service.correctTransaction(1, 1, { amount: 25 });

    assert.equal(result.amount, -25);
    assert.equal(result.refAmount, 30);
    assert.equal(result.exchangeRateUsed, 1.2);
    assert.equal(result.refCurrency, 'USD');
    assert.equal(row.status, TransactionStatusEnum.CORRECTED);
  });

  test('a negative amount is read as its size; the sign follows the transaction type', async () => {
    const { service } = setup(makeTransaction({ transactionType: TransactionTypeEnum.CREDIT, amount: 10 }));

    const result = await service.correctTransaction(1, 1, { amount: -40 });

    assert.equal(result.amount, 40);
    assert.equal(result.refAmount, 48);
  });

  test('changing money out to money in flips the sign without touching refAmount', async () => {
    const { service } = setup(makeTransaction());

    const result = await service.correctTransaction(1, 1, { transaction_type: TransactionTypeEnum.CREDIT });

    assert.equal(result.amount, 10);
    assert.equal(result.refAmount, 11);
    assert.equal(result.exchangeRateUsed, 1.1);
  });

  test('amount and type together use the new type for the sign', async () => {
    const { service } = setup(makeTransaction({ transactionType: TransactionTypeEnum.CREDIT, amount: 10 }));

    const result = await service.correctTransaction(1, 1, { amount: 5, transaction_type: TransactionTypeEnum.DEBIT });

    assert.equal(result.amount, -5);
    assert.equal(result.refAmount, 6);
  });

  test('a merchant-only edit leaves the amounts alone', async () => {
    const { service } = setup(makeTransaction());

    const result = await service.correctTransaction(1, 1, { merchant: 'Spar' });

    assert.equal(result.amount, -10);
    assert.equal(result.refAmount, 11);
  });

  test('rejects a zero amount', () => {
    assert.equal(CorrectTransactionSchema.safeParse({ amount: 0 }).success, false);
    assert.equal(CorrectTransactionSchema.safeParse({ amount: 12.5 }).success, true);
  });
});

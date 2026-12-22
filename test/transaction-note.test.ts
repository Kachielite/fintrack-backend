import 'reflect-metadata';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import TransactionService from '../src/modules/transaction/transaction.service';
import { ITransactionRepository } from '../src/modules/transaction/transaction.repository';
import { ITransaction } from '../src/modules/transaction/transaction.interface';
import { TransactionTypeEnum, TransactionStatusEnum, CategoryEnum } from '../src/modules/transaction/transaction.enum';
import { CorrectTransactionSchema, CreateManualTransactionSchema } from '../src/modules/transaction/transaction.dto';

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
    currency: 'USD',
    refAmount: 10,
    refCurrency: 'USD',
    exchangeRateUsed: 1,
    transactionDate: new Date('2026-01-01T12:00:00Z'),
    status: TransactionStatusEnum.REVIEW,
    originalMerchant: null,
    originalCategory: null,
    reference: null,
    balance: null,
    note: null,
    excludeFromTotals: false,
    reviewReasons: ['merchant_missing'],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function setup(row: ITransaction) {
  const created: unknown[] = [];
  const repo = {
    async findById(id: number, userId: number) {
      return row.id === id && row.userId === userId ? row : null;
    },
    async update(_id: number, _userId: number, data: Partial<ITransaction>) {
      Object.assign(row, data);
      return row;
    },
    async create(data: Partial<ITransaction>) {
      created.push(data);
      return data as ITransaction;
    },
  };
  const user = { id: 1, refCurrency: 'USD' };
  const service = new TransactionService(
    repo as unknown as ITransactionRepository,
    {} as any,
    { async findById() { return user; } } as any,
    {} as any,
    { async convert(a: number) { return a; }, async getRate() { return 1; } } as any,
    {} as any,
    { async resolveOrCreate() { return { id: 7 }; } } as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { service, created };
}

describe('Transaction note', () => {
  test('PATCH with only a note saves it and keeps the review status', async () => {
    const row = makeTransaction();
    const { service } = setup(row);

    const result = await service.correctTransaction(1, 1, { note: 'Split with Ada' });

    assert.equal(result.note, 'Split with Ada');
    assert.equal(result.status, TransactionStatusEnum.REVIEW);
  });

  test('PATCH with a note and a category marks the row corrected', async () => {
    const row = makeTransaction();
    const { service } = setup(row);

    const result = await service.correctTransaction(1, 1, { note: 'Lunch', category: CategoryEnum.DINING_FOOD_DELIVERY });

    assert.equal(result.note, 'Lunch');
    assert.equal(result.status, TransactionStatusEnum.CORRECTED);
  });

  test('an empty string or null clears the note', async () => {
    for (const cleared of ['', null]) {
      const row = makeTransaction({ note: 'old' });
      const { service } = setup(row);

      const result = await service.correctTransaction(1, 1, { note: cleared });

      assert.equal(result.note, null);
    }
  });

  test('PATCH without a note leaves an existing note alone', async () => {
    const row = makeTransaction({ note: 'keep me' });
    const { service } = setup(row);

    const result = await service.correctTransaction(1, 1, { merchant: 'Spar' });

    assert.equal(result.note, 'keep me');
  });

  test('POST /transactions stores the note', async () => {
    const { service, created } = setup(makeTransaction());

    await service.createManualTransaction(1, {
      merchant: 'Cafe',
      category: CategoryEnum.DINING_FOOD_DELIVERY,
      transaction_type: TransactionTypeEnum.DEBIT,
      amount: 4,
      currency: 'USD',
      transaction_date: '2026-01-02T09:00:00.000Z',
      note: 'Paid cash',
    });

    assert.equal((created[0] as ITransaction).note, 'Paid cash');
  });

  test('notes are trimmed and capped at 500 characters', () => {
    assert.equal(CorrectTransactionSchema.parse({ note: '  hi  ' }).note, 'hi');
    assert.equal(CorrectTransactionSchema.safeParse({ note: 'x'.repeat(501) }).success, false);
    assert.equal(
      CreateManualTransactionSchema.safeParse({
        merchant: 'm',
        category: 'c',
        transaction_type: 'debit',
        amount: 1,
        currency: 'USD',
        transaction_date: '2026-01-02T09:00:00.000Z',
        note: 'x'.repeat(501),
      }).success,
      false,
    );
  });
});

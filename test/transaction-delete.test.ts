import 'reflect-metadata';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import TransactionService from '../src/modules/transaction/transaction.service';
import { ITransactionRepository } from '../src/modules/transaction/transaction.repository';
import { ITransaction } from '../src/modules/transaction/transaction.interface';
import { TransactionTypeEnum, TransactionStatusEnum, CategoryEnum } from '../src/modules/transaction/transaction.enum';
import { ResourceNotFoundException } from '../src/common/exception';

let nextId = 1;
function makeTransaction(overrides: Partial<ITransaction> = {}): ITransaction {
  return {
    id: nextId++,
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
    status: TransactionStatusEnum.VERIFIED,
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

function setup() {
  const rows: ITransaction[] = [];
  const repo = {
    async findById(id: number, userId: number) {
      return rows.find((t) => t.id === id && t.userId === userId) ?? null;
    },
    async delete(id: number, userId: number) {
      const i = rows.findIndex((t) => t.id === id && t.userId === userId);
      if (i >= 0) rows.splice(i, 1);
    },
  };
  const service = new TransactionService(
    repo as unknown as ITransactionRepository,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { service, rows };
}

describe('DELETE /transactions/:id', () => {
  test('removes the transaction', async () => {
    const { service, rows } = setup();
    const t = makeTransaction();
    rows.push(t, makeTransaction());

    await service.deleteTransaction(t.id, 1);

    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].id, t.id);
  });

  test("404s for another user's transaction and leaves it in place", async () => {
    const { service, rows } = setup();
    const t = makeTransaction({ userId: 2 });
    rows.push(t);

    await assert.rejects(() => service.deleteTransaction(t.id, 1), ResourceNotFoundException);
    assert.equal(rows.length, 1);
  });

  test('deleting one leg of a transfer leaves the other leg a transfer, out of totals', async () => {
    const { service, rows } = setup();
    const out = makeTransaction({ excludeFromTotals: true, category: CategoryEnum.SELF_TRANSFER });
    const into = makeTransaction({
      transactionType: TransactionTypeEnum.CREDIT,
      amount: 10,
      excludeFromTotals: true,
      category: CategoryEnum.SELF_TRANSFER,
    });
    rows.push(out, into);

    await service.deleteTransaction(out.id, 1);

    assert.deepEqual(rows.map((r) => r.id), [into.id]);
    assert.equal(into.excludeFromTotals, true);
    assert.equal(into.category, CategoryEnum.SELF_TRANSFER);
  });
});

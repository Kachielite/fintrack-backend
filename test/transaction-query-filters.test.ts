import 'reflect-metadata';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { drizzle } from 'drizzle-orm/node-postgres';
import { TransactionQuerySchema } from '../src/modules/transaction/transaction.dto';
import TransactionRepository from '../src/modules/transaction/transaction.repository';
import { ITransactionFilter } from '../src/modules/transaction/transaction.interface';
import Database from '../src/common/lib/database';

describe('TransactionQuerySchema multi-value filters (fintrack-backend#138)', () => {
  test('a single value still works as a 1-element array', () => {
    const result = TransactionQuerySchema.parse({ category: 'groceries', currency: 'NGN', bank_id: '1', account_id: '2' });

    assert.deepEqual(result.category, ['groceries']);
    assert.deepEqual(result.currency, ['NGN']);
    assert.deepEqual(result.bank_id, [1]);
    assert.deepEqual(result.account_id, [2]);
  });

  test('a comma-separated list parses into multiple values, matching the frontend filter UI\'s multi-select', () => {
    const result = TransactionQuerySchema.parse({
      category: 'groceries,transport',
      currency: 'NGN,USD',
      bank_id: '1,2,3',
      account_id: '4,5',
    });

    assert.deepEqual(result.category, ['groceries', 'transport']);
    assert.deepEqual(result.currency, ['NGN', 'USD']);
    assert.deepEqual(result.bank_id, [1, 2, 3]);
    assert.deepEqual(result.account_id, [4, 5]);
  });

  test('surrounding whitespace around commas is trimmed', () => {
    const result = TransactionQuerySchema.parse({ category: ' groceries , transport ', bank_id: ' 1 , 2 ' });

    assert.deepEqual(result.category, ['groceries', 'transport']);
    assert.deepEqual(result.bank_id, [1, 2]);
  });

  test('non-numeric entries in a number list are dropped rather than failing the whole request', () => {
    const result = TransactionQuerySchema.parse({ bank_id: '1,notanumber,3' });

    assert.deepEqual(result.bank_id, [1, 3]);
  });

  test('omitting a filter leaves it undefined - no filtering applied', () => {
    const result = TransactionQuerySchema.parse({});

    assert.equal(result.category, undefined);
    assert.equal(result.currency, undefined);
    assert.equal(result.bank_id, undefined);
    assert.equal(result.account_id, undefined);
  });
});

describe('TransactionQuerySchema money in/out and amount range (Vela Activity filter sheet)', () => {
  test('transaction_type accepts debit or credit and rejects anything else', () => {
    assert.equal(TransactionQuerySchema.parse({ transaction_type: 'debit' }).transaction_type, 'debit');
    assert.equal(TransactionQuerySchema.parse({ transaction_type: 'credit' }).transaction_type, 'credit');
    assert.equal(TransactionQuerySchema.safeParse({ transaction_type: 'out' }).success, false);
  });

  test('amount_min and amount_max are coerced from query strings', () => {
    const result = TransactionQuerySchema.parse({ amount_min: '10', amount_max: '49.99' });

    assert.equal(result.amount_min, 10);
    assert.equal(result.amount_max, 49.99);
  });

  test('a min above the max, a negative bound, or a non-number is rejected', () => {
    assert.equal(TransactionQuerySchema.safeParse({ amount_min: '50', amount_max: '10' }).success, false);
    assert.equal(TransactionQuerySchema.safeParse({ amount_min: '-1' }).success, false);
    assert.equal(TransactionQuerySchema.safeParse({ amount_max: 'lots' }).success, false);
  });

  test('equal bounds and a single bound are fine', () => {
    assert.equal(TransactionQuerySchema.safeParse({ amount_min: '20', amount_max: '20' }).success, true);
    assert.equal(TransactionQuerySchema.parse({ amount_min: '5' }).amount_max, undefined);
  });
});

describe('TransactionRepository.findAll money in/out and amount range', () => {
  // Runs the real query builder against a fake pg client that records the SQL,
  // so no database is touched.
  async function capture(filter: Partial<ITransactionFilter>) {
    const queries: { text: string; values: unknown[] }[] = [];
    const fakeClient = {
      // node-postgres' query() takes either a config object or (text, values).
      async query(q: string | { text: string; values?: unknown[] }, values?: unknown[]) {
        queries.push(typeof q === 'string' ? { text: q, values: values ?? [] } : { text: q.text, values: q.values ?? values ?? [] });
        return { rows: queries.length === 1 ? [[0]] : [], fields: [] };
      },
    };
    const repo = new TransactionRepository({ client: drizzle(fakeClient as never) } as unknown as Database);
    await repo.findAll({ userId: 1, page: 1, limit: 20, ...filter });
    return queries[0];
  }

  test('filters on transaction_type and bounds refAmount inclusively', async () => {
    const q = await capture({ transactionType: 'credit', refAmountMin: 10, refAmountMax: 50 });

    assert.match(q.text, /"transactions"\."transaction_type" = \$\d/);
    assert.match(q.text, /"transactions"\."ref_amount" >= \$\d/);
    assert.match(q.text, /"transactions"\."ref_amount" <= \$\d/);
    assert.deepEqual(q.values, [1, 'credit', 10, 50]);
  });

  test('adds no condition when the new filters are absent', async () => {
    const q = await capture({});

    assert.doesNotMatch(q.text, /transaction_type|ref_amount/);
    assert.deepEqual(q.values, [1]);
  });

  test('a zero lower bound still filters', async () => {
    const q = await capture({ refAmountMin: 0 });

    assert.match(q.text, /"ref_amount" >= \$2/);
    assert.deepEqual(q.values, [1, 0]);
  });
});

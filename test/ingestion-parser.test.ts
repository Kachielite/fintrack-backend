import 'reflect-metadata';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import IngestionService from '../src/modules/ingestion/ingestion.service';
import { TransactionStatusEnum, CategoryEnum } from '../src/modules/transaction/transaction.enum';

// processMessage with every dependency faked in memory: no database, no Gmail,
// and an AI category service that records what it was sent.

const BANK = { id: 7, name: 'Harbor Bank', shortCode: 'harbor' };
const RECEIVED_AT = new Date('2026-03-10T09:30:00Z');

function makeService(opts: { knownSender?: boolean; aiCategory?: string | null; tracked?: { sender: string; bankId: number | null }[] } = {}) {
  const service = Object.create(IngestionService.prototype) as IngestionService;
  const processed: { outcome: string; transactionId?: number }[] = [];
  const created: Record<string, unknown>[] = [];
  const aiCalls: unknown[][] = [];
  Object.assign(service as unknown as Record<string, unknown>, {
    categoryCache: null,
    connectionRepository: { findByIdOnly: async () => ({ id: 1, userId: 5 }) },
    ingestionRepository: {
      isAlreadyProcessedForUser: async () => false,
      markProcessed: async (row: { outcome: string; transactionId?: number }) => { processed.push(row); },
    },
    userRepository: { findById: async () => ({ id: 5, firstName: 'Ada', lastName: 'Obi', refCurrency: 'NGN' }) },
    bankRepository: {
      findBySenderEmail: async () => (opts.knownSender === false ? null : { bank: BANK, source: 'exact_sender_email' }),
      findAll: async () => [],
      findById: async (id: number) => (id === BANK.id ? BANK : null),
    },
    trackedSenderRepository: {
      findEnabledByUser: async () => (opts.tracked ?? []).map((t, i) => ({ id: i + 1, userId: 5, enabled: true, source: 'manual', ...t })),
    },
    categoryRepository: { findActiveWithRegex: async () => [{ id: 1, slug: 'groceries', regex: 'shoprite' }] },
    parserRuleService: {
      inferCategoryFromText: async (...args: unknown[]) => { aiCalls.push(args); return opts.aiCategory ?? null; },
    },
    transactionRepository: {
      findLearnedCategoryForMerchant: async () => null,
      existsSimilarTransaction: async () => false,
      create: async (data: Record<string, unknown>) => { created.push(data); return { id: 99, ...data }; },
    },
    exchangeRateService: { convert: async (a: number) => a, getRate: async () => 1 },
    accountService: { resolveOrCreate: async () => ({ id: 3 }) },
    transferDetectionService: { detectForTransaction: async () => undefined },
  });
  return { service, processed, created, aiCalls };
}

const table = (rows: [string, string][]) =>
  `<html><body><table>${rows.map(([l, v]) => `<tr><td>${l}</td><td>${v}</td></tr>`).join('')}</table></body></html>`;

const DEBIT_HTML = table([
  ['Account Number', '****1234'],
  ['Transaction Amount', 'NGN 4,500.00'],
  ['Transaction Type', 'Debit'],
  ['Description', 'POS PURCHASE SHOPRITE LEKKI'],
  ['Transaction Date', '10-Mar-2026'],
  ['Available Balance', 'NGN 120,000.00'],
]);

describe('processMessage with the rule-based parser', () => {
  test('saves a clear debit as a normal transaction, no AI involved', async () => {
    const { service, processed, created, aiCalls } = makeService();
    const res = await service.processMessage(1, 'm1', { html: DEBIT_HTML }, 'Debit Alert', 'Harbor <alerts@harborbank.example.ng>', RECEIVED_AT);

    assert.equal(created.length, 1);
    const tx = created[0];
    assert.equal(tx.amount, -4500);
    assert.equal(tx.currency, 'NGN');
    assert.equal(tx.bankId, 7);
    assert.equal(tx.balance, 120000);
    assert.equal(tx.category, 'groceries'); // local regex rule, not AI
    assert.equal(tx.status, TransactionStatusEnum.UNVERIFIED);
    assert.equal(tx.reviewReasons, undefined);
    assert.equal((tx.transactionDate as Date).toISOString(), RECEIVED_AT.toISOString());
    assert.deepEqual(aiCalls, []);
    assert.deepEqual(processed.map((p) => p.outcome), ['parsed']);
    assert.equal(res?.merchant, created[0].merchant);
  });

  test('a debit with no shop name is saved for review with its reason', async () => {
    const { service, created, aiCalls } = makeService();
    const html = table([
      ['Account Number', '****1234'],
      ['Transaction Amount', 'NGN 3,300.00'],
      ['Transaction Type', 'Debit'],
      ['Description', 'POS 4057PPL100000 REF 99887766'],
      ['Transaction Date', '09-Mar-2026'],
      ['Available Balance', 'NGN 100,000.00'],
    ]);
    await service.processMessage(1, 'm2', { html }, 'Debit Alert', 'alerts@harborbank.example.ng', RECEIVED_AT);

    assert.equal(created.length, 1);
    assert.equal(created[0].status, TransactionStatusEnum.REVIEW);
    assert.deepEqual(created[0].reviewReasons, ['merchant_missing']);
    assert.equal((created[0].transactionDate as Date).toISOString(), '2026-03-09T12:00:00.000Z');
    assert.deepEqual(aiCalls, [], 'no AI call for an unnamed merchant');
  });

  test('a transfer to the user themself is categorised as a self-transfer', async () => {
    const { service, created } = makeService();
    const html = table([
      ['Account Number', '****1234'],
      ['Transaction Amount', 'NGN 50,000.00'],
      ['Transaction Type', 'Debit'],
      ['Description', 'TRF//FRM ADA OBI TO ADA OBI'],
      ['Transaction Date', '10-Mar-2026'],
      ['Available Balance', 'NGN 70,000.00'],
    ]);
    await service.processMessage(1, 'm3', { html }, 'Debit Alert', 'alerts@harborbank.example.ng', RECEIVED_AT);

    assert.equal(created[0].category, CategoryEnum.SELF_TRANSFER);
    assert.equal(created[0].merchant, 'Own account transfer');
  });

  test('the AI category fallback receives only the merchant name', async () => {
    const { service, created, aiCalls } = makeService({ aiCategory: 'subscriptions' });
    const html = table([
      ['Account Number', '****1234'],
      ['Transaction Amount', 'USD 10.99'],
      ['Transaction Type', 'Debit'],
      ['Description', 'WEB PYMT SPOTIFY STOCKHOLM SE'],
      ['Transaction Date', '10-Mar-2026'],
      ['Available Balance', 'USD 500.00'],
    ]);
    await service.processMessage(1, 'm4', { html }, 'Debit Alert', 'alerts@harborbank.example.ng', RECEIVED_AT);

    assert.equal(aiCalls.length, 1);
    const [merchant, description] = aiCalls[0];
    assert.equal(merchant, created[0].merchant);
    assert.equal(description, created[0].merchant);
    assert.ok(!String(description).includes('1234'), 'no account number or email text sent');
    assert.equal(created[0].category, 'subscriptions');
  });

  test('an OTP email is not a transaction', async () => {
    const { service, processed, created } = makeService();
    await service.processMessage(1, 'm5', { text: 'Your one-time password is 482913. It expires in 5 minutes.' }, 'Your OTP', 'security@harborbank.example.ng', RECEIVED_AT);

    assert.equal(created.length, 0);
    assert.deepEqual(processed.map((p) => p.outcome), ['non_transaction']);
  });

  test('a transaction from an unknown sender is skipped, not saved', async () => {
    const { service, processed, created } = makeService({ knownSender: false });
    await service.processMessage(1, 'm6', { html: DEBIT_HTML }, 'Debit Alert', 'receipts@somestore.example.com', RECEIVED_AT);

    assert.equal(created.length, 0);
    assert.deepEqual(processed.map((p) => p.outcome), ['unknown_sender']);
  });

  test('a tracked sender for an unlisted bank is saved without a bank', async () => {
    const { service, processed, created } = makeService({
      knownSender: false,
      tracked: [{ sender: '@tinybank.example.co.ke', bankId: null }],
    });
    await service.processMessage(1, 'm7', { html: DEBIT_HTML }, 'Debit Alert', 'alerts@mail.tinybank.example.co.ke', RECEIVED_AT);

    assert.equal(created.length, 1);
    assert.equal(created[0].bankId, undefined);
    assert.deepEqual(processed.map((p) => p.outcome), ['parsed']);
  });

  test('a tracked sender linked to a bank uses that bank', async () => {
    const { service, created } = makeService({
      knownSender: false,
      tracked: [{ sender: 'alerts@renamed.example.ng', bankId: BANK.id }],
    });
    await service.processMessage(1, 'm8', { html: DEBIT_HTML }, 'Debit Alert', 'alerts@renamed.example.ng', RECEIVED_AT);

    assert.equal(created[0].bankId, BANK.id);
  });
});

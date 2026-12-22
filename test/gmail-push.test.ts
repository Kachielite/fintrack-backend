import 'reflect-metadata';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY || 'a'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.GMAIL_PUBSUB_TOPIC = 'projects/vela-test/topics/gmail';
process.env.GMAIL_PUSH_AUDIENCE = 'https://api.example.test/api/webhooks/gmail';
process.env.GMAIL_PUSH_SERVICE_ACCOUNT = 'gmail-push@vela-test.iam.gserviceaccount.com';

/* eslint-disable @typescript-eslint/no-require-imports */
const { google } = require('googleapis');
const { container } = require('tsyringe');
const EmailConnectionService = require('../src/modules/email-connection/email-connection.service').default;
const IngestionService = require('../src/modules/ingestion/ingestion.service').default;
const { transactionNotificationText } = require('../src/modules/ingestion/ingestion.service');
const { parseGmailPushBody, verifyGmailPushToken } = require('../src/modules/email-connection/gmail-push');
const { tokenEncryptionService } = require('../src/common/utils/token-encryption');
/* eslint-enable @typescript-eslint/no-require-imports */

const enc = (v: string) => tokenEncryptionService.encrypt(v);
const pushBody = (o: unknown) => ({ message: { data: Buffer.from(JSON.stringify(o)).toString('base64'), messageId: '1' } });

describe('push message parsing and verification', () => {
  test('decodes the address and history id', () => {
    assert.deepEqual(parseGmailPushBody(pushBody({ emailAddress: 'Ada@Example.com', historyId: 991 })), {
      emailAddress: 'ada@example.com',
      historyId: '991',
    });
  });

  test('rejects malformed bodies', () => {
    assert.equal(parseGmailPushBody({}), null);
    assert.equal(parseGmailPushBody({ message: { data: 'not base64 json' } }), null);
    assert.equal(parseGmailPushBody(pushBody({ historyId: 1 })), null);
  });

  const SA = 'gmail-push@vela-test.iam.gserviceaccount.com';
  test('accepts only a verified token from our push service account', async () => {
    const ok = async () => ({ email: SA, email_verified: true });
    assert.equal(await verifyGmailPushToken('Bearer t', ok), true);
    assert.equal(await verifyGmailPushToken(undefined, ok), false);
    assert.equal(await verifyGmailPushToken('Basic t', ok), false);
    assert.equal(await verifyGmailPushToken('Bearer t', async () => ({ email: 'someone@evil.test', email_verified: true })), false);
    assert.equal(await verifyGmailPushToken('Bearer t', async () => ({ email: SA, email_verified: false })), false);
    assert.equal(await verifyGmailPushToken('Bearer t', async () => { throw new Error('bad signature'); }), false);
  });

  test('passes the configured audience to the verifier', async () => {
    let seen = '';
    await verifyGmailPushToken('Bearer t', async (_t: string, aud: string) => { seen = aud; return undefined; });
    assert.equal(seen, 'https://api.example.test/api/webhooks/gmail');
  });
});

describe('Gmail watch lifecycle', () => {
  const originalGmail = google.gmail;
  let watchCalls: unknown[];
  let stopCalls: number;
  beforeEach(() => {
    watchCalls = [];
    stopCalls = 0;
    google.gmail = () => ({
      users: {
        watch: async (req: unknown) => { watchCalls.push(req); return { data: { historyId: '5', expiration: String(Date.UTC(2027, 0, 1)) } }; },
        stop: async () => { stopCalls++; return {}; },
      },
    });
  });
  afterEach(() => { google.gmail = originalGmail; });

  const conn = (id: number, extra: Record<string, unknown> = {}) => ({
    id, userId: 5, status: 'active', gmailAddress: 'ada@example.com',
    encryptedAccessToken: enc('a'), encryptedRefreshToken: enc('r'),
    tokenExpiresAt: new Date(Date.now() + 3600_000), ...extra,
  });

  function makeService(due: unknown[] = []) {
    const service = Object.create(EmailConnectionService.prototype);
    const expiries: [number, Date | null][] = [];
    let dueBefore: Date | null = null;
    Object.assign(service, {
      createOAuth2Client: () => ({ setCredentials: () => undefined }),
      connectionRepository: {
        updateWatchExpiry: async (id: number, d: Date | null) => { expiries.push([id, d]); },
        findWatchesDueBefore: async (d: Date) => { dueBefore = d; return due; },
      },
    });
    return { service, expiries, getDueBefore: () => dueBefore };
  }

  test('starting a watch targets our topic and stores Gmail\'s expiry', async () => {
    const { service, expiries } = makeService();
    await service.startWatch(conn(3));
    assert.deepEqual(watchCalls, [{ userId: 'me', requestBody: { topicName: 'projects/vela-test/topics/gmail' } }]);
    assert.deepEqual(expiries, [[3, new Date(Date.UTC(2027, 0, 1))]]);
  });

  test('a failing watch is logged, not thrown, so connecting still works', async () => {
    google.gmail = () => ({ users: { watch: async () => { throw new Error('topic not found'); } } });
    const { service, expiries } = makeService();
    await service.startWatch(conn(3));
    assert.deepEqual(expiries, []);
  });

  test('renewal re-watches connections ending within two days', async () => {
    const { service, getDueBefore } = makeService([conn(1), conn(2)]);
    const before = Date.now();
    assert.equal(await service.renewWatches(), 2);
    assert.equal(watchCalls.length, 2);
    const horizon = getDueBefore()!.getTime() - before;
    assert.ok(horizon >= 2 * 86400_000 - 1000 && horizon <= 2 * 86400_000 + 5000);
  });

  test('a push enqueues one deduped sync per active connection for that address', async () => {
    const enqueued: unknown[][] = [];
    const fakeIngestion = { enqueuePoll: async (...args: unknown[]) => { enqueued.push(args); } };
    container.registerInstance(IngestionService, fakeIngestion);
    const service = Object.create(EmailConnectionService.prototype);
    let asked = '';
    service.connectionRepository = {
      findActiveByGmailAddress: async (a: string) => { asked = a; return a === 'ada@example.com' ? [conn(7), conn(8)] : []; },
    };
    assert.equal(await service.handleGmailPush('ada@example.com'), 2);
    assert.equal(asked, 'ada@example.com');
    assert.deepEqual(enqueued, [
      [7, 'push', { delayMs: 2000, dedupeId: 'push-7' }],
      [8, 'push', { delayMs: 2000, dedupeId: 'push-8' }],
    ]);
    assert.equal(await service.handleGmailPush('stranger@example.com'), 0);
    assert.equal(enqueued.length, 2);
  });
});

describe('per-transaction notification text', () => {
  const base = { category: 'food_dining', refAmount: 4500, refCurrency: 'NGN', amount: 4500, currency: 'NGN', merchantNamed: true };

  test('spend at a named merchant', () => {
    assert.deepEqual(transactionNotificationText({ ...base, merchant: 'Shoprite', isCredit: false }), {
      title: '₦4,500 at Shoprite',
      body: 'Food Dining',
    });
  });

  test('money received from a named sender keeps cents', () => {
    const t = transactionNotificationText({ ...base, merchant: 'Ada Obi', isCredit: true, amount: 120.5, currency: 'USD', category: 'income' });
    assert.equal(t.title, '$120.50 from Ada Obi');
  });

  test('no merchant and needs review asks who it was', () => {
    const t = transactionNotificationText({ ...base, merchant: 'Unknown', merchantNamed: false, needsReview: true, isCredit: false });
    assert.equal(t.title, 'New ₦4,500 payment. Who was it?');
  });

  test('no merchant but confident says the amount only', () => {
    const t = transactionNotificationText({ ...base, merchant: 'Unknown', merchantNamed: false, isCredit: false });
    assert.equal(t.title, '₦4,500 spent');
  });
});

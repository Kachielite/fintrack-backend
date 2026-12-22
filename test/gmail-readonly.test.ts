import 'reflect-metadata';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// Test-only secrets, set before the config module loads.
process.env.TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY || 'a'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { google } = require('googleapis');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const EmailConnectionService = require('../src/modules/email-connection/email-connection.service').default;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { GMAIL_READONLY_SCOPE } = require('../src/modules/email-connection/email-connection.service');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { tokenEncryptionService } = require('../src/common/utils/token-encryption');

const enc = (v: string) => tokenEncryptionService.encrypt(v);

describe('read-only Gmail access', () => {
  const originalGmail = google.gmail;
  const originalFetch = global.fetch;
  let gmailCalls: string[];
  let revoked: string[];

  beforeEach(() => {
    gmailCalls = [];
    revoked = [];
    google.gmail = () => ({
      users: {
        getProfile: async () => ({ data: { emailAddress: 'ada@example.com' } }),
        labels: {
          create: async () => { gmailCalls.push('labels.create'); return { data: { id: 'L' } }; },
          list: async () => { gmailCalls.push('labels.list'); return { data: { labels: [] } }; },
          delete: async ({ id }: { id: string }) => { gmailCalls.push(`labels.delete:${id}`); return {}; },
        },
        settings: {
          filters: {
            create: async () => { gmailCalls.push('filters.create'); return {}; },
            list: async () => {
              gmailCalls.push('filters.list');
              return { data: { filter: [
                { id: 'F1', action: { addLabelIds: ['Label_7'] } },
                { id: 'F2', action: { addLabelIds: ['Label_other'] } },
              ] } };
            },
            delete: async ({ id }: { id: string }) => { gmailCalls.push(`filters.delete:${id}`); return {}; },
          },
        },
      },
    });
    global.fetch = (async (_url: string, init: { body: string }) => {
      revoked.push(new URLSearchParams(init.body).get('token') ?? '');
      return { ok: true, status: 200 };
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    google.gmail = originalGmail;
    global.fetch = originalFetch;
  });

  function makeService(opts: { existing?: Record<string, unknown> | null; scope?: string } = {}) {
    const service = Object.create(EmailConnectionService.prototype);
    const saved: Record<string, unknown>[] = [];
    const claims: [number, string][] = [];
    const statuses: [number, string][] = [];
    const notifications: Record<string, unknown>[] = [];
    Object.assign(service, {
      createOAuth2Client: () => ({
        getToken: async () => ({
          tokens: {
            access_token: 'new-access',
            refresh_token: 'new-refresh',
            expiry_date: Date.now() + 3600_000,
            scope: opts.scope ?? `${GMAIL_READONLY_SCOPE} openid`,
          },
        }),
        setCredentials: () => undefined,
        refreshAccessToken: async () => ({ credentials: { access_token: 'x' } }),
        generateAuthUrl: (o: { scope: string[] }) => `https://accounts.google.com/o?scope=${encodeURIComponent(o.scope.join(' '))}`,
      }),
      connectionRepository: {
        findByUserAndEmail: async () => opts.existing ?? null,
        findAllByUser: async () => [],
        create: async (d: Record<string, unknown>) => { saved.push(d); return { id: 1, ...d }; },
        update: async (id: number, d: Record<string, unknown>) => { saved.push(d); return { id, ...d }; },
        claimLegacy: async (id: number, label: string) => { claims.push([id, label]); return true; },
        updateStatus: async (id: number, status: string) => { statuses.push([id, status]); },
        updateTokens: async () => undefined,
      },
      userRepository: { findById: async () => ({ id: 5, planTier: 'pro' }) },
      notificationService: { create: async (n: Record<string, unknown>) => { notifications.push(n); } },
      mapToDTO: (c: Record<string, unknown>) => c,
    });
    return { service, saved, claims, statuses, notifications };
  }

  test('the auth URL asks for gmail.readonly and nothing else', () => {
    const { service } = makeService();
    const url = new URL(service.getAuthUrl(5));
    assert.deepEqual(url.searchParams.get('scope')?.split(' '), [GMAIL_READONLY_SCOPE]);
  });

  test('connecting creates no label and no filter in the user\'s Gmail', async () => {
    const { service, saved } = makeService();
    await service.handleCallback(5, { code: 'c', redirect_uri: 'r' });

    assert.deepEqual(gmailCalls, []);
    assert.equal(saved[0].gmailLabelId, null);
    assert.equal(saved[0].gmailLabelName, null);
  });

  test('if the user unticks Gmail access, the grant is revoked and a clear error code returned', async () => {
    const { service, saved } = makeService({ scope: 'openid email' });
    await assert.rejects(service.handleCallback(5, { code: 'c', redirect_uri: 'r' }), (e: { code?: string }) => e.code === 'GMAIL_READONLY_NOT_GRANTED');
    assert.deepEqual(revoked, ['new-refresh']);
    assert.equal(saved.length, 0);
  });

  test('reconnecting an old full-access connection removes Vela\'s filter and label and revokes the old grant', async () => {
    const existing = {
      id: 9, userId: 5, status: 'active', gmailLabelId: 'Label_7',
      encryptedAccessToken: enc('old-access'), encryptedRefreshToken: enc('old-refresh'),
      tokenExpiresAt: new Date(Date.now() + 3600_000),
    };
    const { service, saved, claims } = makeService({ existing });
    await service.handleCallback(5, { code: 'c', redirect_uri: 'r' });

    assert.deepEqual(claims, [[9, 'Label_7']]);
    assert.deepEqual(gmailCalls, ['filters.list', 'filters.delete:F1', 'labels.delete:Label_7']);
    assert.deepEqual(revoked, ['old-refresh']);
    assert.equal(saved[0].gmailLabelId, null);
  });

  test('the migration cleans up active legacy connections, revokes, marks revoked and asks the user to reconnect', async () => {
    const { service, statuses, notifications } = makeService();
    const legacy = [
      { id: 1, userId: 5, status: 'active', gmailLabelId: 'Label_7', encryptedAccessToken: enc('a1'), encryptedRefreshToken: enc('r1'), tokenExpiresAt: new Date(Date.now() + 3600_000) },
      { id: 2, userId: 6, status: 'revoked', gmailLabelId: 'Label_8', encryptedAccessToken: enc('a2'), encryptedRefreshToken: enc('r2'), tokenExpiresAt: new Date(Date.now() + 3600_000) },
      { id: 3, userId: 7, status: 'active', gmailLabelId: 'Label_9', encryptedAccessToken: enc('a3'), encryptedRefreshToken: enc('r3'), tokenExpiresAt: new Date(Date.now() + 3600_000) },
    ];
    service.connectionRepository.findLegacyLabelled = async () => legacy;
    // Connection 3 was already claimed by another instance.
    service.connectionRepository.claimLegacy = async (id: number) => id !== 3;

    const migrated = await service.migrateLegacyConnections();

    assert.equal(migrated, 2);
    assert.deepEqual(gmailCalls, ['filters.list', 'filters.delete:F1', 'labels.delete:Label_7']);
    assert.deepEqual(revoked, ['r1', 'r2']);
    assert.deepEqual(statuses, [[1, 'revoked'], [2, 'revoked']]);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].userId, 5);
  });
});

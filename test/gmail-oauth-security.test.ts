import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createOAuthState,
  verifyOAuthState,
  consumeOAuthState,
  InvalidOAuthStateError,
  OAUTH_STATE_TTL_SECONDS,
} from '../src/modules/email-connection/oauth-state';
import { redactEmails } from '../src/common/lib/logger';

const SECRET = 'test-secret-for-oauth-state';

describe('Gmail OAuth state', () => {
  test('round-trips the user id', async () => {
    const state = createOAuthState(42, SECRET);
    assert.equal(await consumeOAuthState(state, SECRET), 42);
  });

  test('rejects the old unsigned base64({ userId }) format', async () => {
    const forged = Buffer.from(JSON.stringify({ userId: 1 })).toString('base64url');
    await assert.rejects(consumeOAuthState(forged, SECRET), InvalidOAuthStateError);
  });

  test('rejects a state whose user id was swapped', async () => {
    const [body, sig] = createOAuthState(42, SECRET).split('.');
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    payload.u = 1;
    const tampered = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
    await assert.rejects(consumeOAuthState(tampered, SECRET), /bad signature/);
  });

  test('rejects a state signed with a different secret', async () => {
    const state = createOAuthState(42, 'some-other-secret');
    await assert.rejects(consumeOAuthState(state, SECRET), /bad signature/);
  });

  test('rejects an expired state', () => {
    const issuedAt = Date.now();
    const state = createOAuthState(42, SECRET, issuedAt);
    const later = issuedAt + (OAUTH_STATE_TTL_SECONDS + 1) * 1000;
    assert.throws(() => verifyOAuthState(state, SECRET, later), /expired/);
  });

  test('rejects a replayed state', async () => {
    const state = createOAuthState(42, SECRET);
    assert.equal(await consumeOAuthState(state, SECRET), 42);
    await assert.rejects(consumeOAuthState(state, SECRET), /already used/);
  });

  test('two states for the same user are independent', async () => {
    const a = createOAuthState(7, SECRET);
    const b = createOAuthState(7, SECRET);
    assert.notEqual(a, b);
    assert.equal(await consumeOAuthState(a, SECRET), 7);
    assert.equal(await consumeOAuthState(b, SECRET), 7);
  });

  test('rejects garbage', async () => {
    for (const s of ['', 'a.b.c', 'x'.repeat(600), 'abc.def']) {
      await assert.rejects(consumeOAuthState(s, SECRET), InvalidOAuthStateError);
    }
  });
});

describe('log redaction', () => {
  test('masks email addresses but keeps the domain', () => {
    assert.equal(
      redactEmails('Connection 5 (jane.doe@gmail.com) AI share is 40%'),
      'Connection 5 (j***@gmail.com) AI share is 40%',
    );
    assert.equal(redactEmails('Unknown sender alerts@bank.co.ke'), 'Unknown sender a***@bank.co.ke');
  });

  test('leaves text without addresses alone', () => {
    assert.equal(redactEmails('Synced 12 messages for connection 3'), 'Synced 12 messages for connection 3');
  });
});

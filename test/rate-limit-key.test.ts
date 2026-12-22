import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { clientKey } from '../src/middleware/traffic-filter.middleware';

describe('rate limit key', () => {
  test('uses the visitor address Cloudflare passes, not the edge server', () => {
    const a = clientKey({ ip: '172.68.1.1', headers: { 'cf-connecting-ip': '102.89.4.10' } });
    const b = clientKey({ ip: '172.68.1.1', headers: { 'cf-connecting-ip': '41.58.7.20' } });
    assert.equal(a, '102.89.4.10');
    assert.notEqual(a, b);
  });

  test('falls back to req.ip without the header or with a malformed one', () => {
    assert.equal(clientKey({ ip: '10.0.0.5', headers: {} }), '10.0.0.5');
    assert.equal(clientKey({ ip: '10.0.0.5', headers: { 'cf-connecting-ip': 'not-an-ip' } }), '10.0.0.5');
  });

  test('groups an IPv6 visitor by subnet so rotating addresses share one budget', () => {
    const a = clientKey({ ip: '172.68.1.1', headers: { 'cf-connecting-ip': '2001:db8:abcd:12::1' } });
    const b = clientKey({ ip: '172.68.1.1', headers: { 'cf-connecting-ip': '2001:db8:abcd:12::ffff' } });
    assert.equal(a, b);
  });
});

describe('rate limit by account', () => {
  process.env.JWT_SECRET ??= 'test-secret';
  // Loaded after the secret is set, since constants read the environment on import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { rateLimitKey, rateLimitFor, ACCOUNT_LIMIT, VISITOR_LIMIT } = require('../src/middleware/traffic-filter.middleware');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const jwt = require('jsonwebtoken');
  const secret = process.env.JWT_SECRET as string;
  const req = (token?: string, ip = '102.89.4.10') => ({
    ip: '172.68.1.1',
    headers: { 'cf-connecting-ip': ip, ...(token && { authorization: `Bearer ${token}` }) },
  });
  const access = (id: number) => jwt.sign({ id, email: 'a@b.c', type: 'access' }, secret, { expiresIn: '5m' });

  test('a signed-in request counts against the account, wherever it comes from', () => {
    assert.equal(rateLimitKey(req(access(6), '102.89.4.10')), 'user:6');
    assert.equal(rateLimitKey(req(access(6), '41.58.7.20')), 'user:6');
  });

  test('two accounts on one home connection get separate budgets', () => {
    assert.notEqual(rateLimitKey(req(access(6))), rateLimitKey(req(access(7))));
  });

  test('signed-in requests get the larger budget, signed-out ones the visitor budget', () => {
    assert.equal(rateLimitFor(req(access(6))), ACCOUNT_LIMIT);
    assert.equal(rateLimitFor(req()), VISITOR_LIMIT);
    assert.ok(ACCOUNT_LIMIT > VISITOR_LIMIT);
  });

  test('a forged, expired or refresh token falls back to the visitor address', () => {
    const forged = jwt.sign({ id: 6, type: 'access' }, 'not-the-secret');
    const expired = jwt.sign({ id: 6, type: 'access' }, secret, { expiresIn: -10 });
    const refresh = jwt.sign({ id: 6, type: 'refresh' }, secret);
    for (const t of [forged, expired, refresh, 'garbage']) {
      assert.equal(rateLimitKey(req(t)), 'ip:102.89.4.10');
      assert.equal(rateLimitFor(req(t)), VISITOR_LIMIT);
    }
  });
});

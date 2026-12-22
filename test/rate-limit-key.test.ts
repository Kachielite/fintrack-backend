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

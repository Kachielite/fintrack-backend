import crypto from 'crypto';
import { CONSTANTS } from '@/common/configuration/constants';
import { getRedisConnection } from '@/common/lib/redis';

/**
 * OAuth `state` for the Gmail connect flow.
 *
 * The Google callback is an unauthenticated GET, so the state is the only thing
 * telling us which Vela user the new Gmail connection belongs to. It used to be
 * a plain `base64({ userId })`, which anyone could forge to attach their own
 * Gmail to someone else's account. Now it is:
 *
 * - signed with an HMAC derived from JWT_SECRET (cannot be forged),
 * - valid for 10 minutes (cannot be stockpiled),
 * - single-use, tracked by nonce in Redis, or in process memory when Redis is
 *   not configured (cannot be replayed).
 */

export const OAUTH_STATE_TTL_SECONDS = 10 * 60;
const REDIS_KEY_PREFIX = 'gmail-oauth-state:';

export class InvalidOAuthStateError extends Error {
  constructor(reason: string) {
    super(`Invalid OAuth state: ${reason}`);
    this.name = 'InvalidOAuthStateError';
  }
}

interface StatePayload {
  u: number; // user id
  n: string; // nonce
  e: number; // expiry, epoch seconds
}

function signingKey(secret: string): Buffer {
  // Domain-separated so this HMAC can never be confused with a JWT signature.
  return crypto.createHash('sha256').update(`gmail-oauth-state:${secret}`).digest();
}

function sign(body: string, secret: string): string {
  return crypto.createHmac('sha256', signingKey(secret)).update(body).digest('base64url');
}

export function createOAuthState(
  userId: number,
  secret: string = CONSTANTS.JWT_SECRET,
  nowMs: number = Date.now(),
): string {
  if (!secret) throw new Error('JWT_SECRET is required to sign OAuth state');
  const payload: StatePayload = {
    u: userId,
    n: crypto.randomBytes(16).toString('base64url'),
    e: Math.floor(nowMs / 1000) + OAUTH_STATE_TTL_SECONDS,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body, secret)}`;
}

/** Checks signature and expiry only. Does not consume the nonce. */
export function verifyOAuthState(
  state: string,
  secret: string = CONSTANTS.JWT_SECRET,
  nowMs: number = Date.now(),
): { userId: number; nonce: string; expiresAt: number } {
  if (!secret) throw new Error('JWT_SECRET is required to verify OAuth state');
  if (typeof state !== 'string' || state.length > 512) throw new InvalidOAuthStateError('malformed');

  const parts = state.split('.');
  if (parts.length !== 2) throw new InvalidOAuthStateError('malformed');
  const [body, sig] = parts;

  const expected = Buffer.from(sign(body, secret));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    throw new InvalidOAuthStateError('bad signature');
  }

  let payload: StatePayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString());
  } catch {
    throw new InvalidOAuthStateError('malformed');
  }
  if (!Number.isInteger(payload.u) || payload.u <= 0 || typeof payload.n !== 'string' || !payload.n) {
    throw new InvalidOAuthStateError('malformed');
  }
  if (typeof payload.e !== 'number' || payload.e * 1000 <= nowMs) throw new InvalidOAuthStateError('expired');

  return { userId: payload.u, nonce: payload.n, expiresAt: payload.e };
}

// Fallback when Redis is not configured: nonce -> expiry (epoch ms). Only
// protects a single process, which is all a Redis-less deployment has anyway.
const usedNonces = new Map<string, number>();

async function markNonceUsed(nonce: string, ttlSeconds: number, nowMs: number): Promise<boolean> {
  const redis = getRedisConnection();
  if (redis) {
    const res = await redis.set(`${REDIS_KEY_PREFIX}${nonce}`, '1', 'EX', Math.max(1, ttlSeconds), 'NX');
    return res === 'OK';
  }
  for (const [n, exp] of usedNonces) if (exp <= nowMs) usedNonces.delete(n);
  if (usedNonces.has(nonce)) return false;
  usedNonces.set(nonce, nowMs + ttlSeconds * 1000);
  return true;
}

/**
 * Verifies the state and burns its nonce. Returns the user id it was issued to.
 * A second call with the same state throws.
 */
export async function consumeOAuthState(
  state: string,
  secret: string = CONSTANTS.JWT_SECRET,
  nowMs: number = Date.now(),
): Promise<number> {
  const { userId, nonce, expiresAt } = verifyOAuthState(state, secret, nowMs);
  const ttl = expiresAt - Math.floor(nowMs / 1000);
  if (!(await markNonceUsed(nonce, ttl, nowMs))) throw new InvalidOAuthStateError('already used');
  return userId;
}

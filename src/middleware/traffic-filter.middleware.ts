import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { CONSTANTS } from '@/common/configuration/constants';

const PROBE_PATHS = ['/wp-admin', '/wp-login', '/.env', '/phpinfo', '/config.php', '/admin.php'];

/**
 * The address to count requests against. Traffic reaches us through Cloudflare, so
 * req.ip is one of Cloudflare's edge servers, which many users share: keyed on it,
 * one busy edge used up the whole budget for everyone behind it. Cloudflare puts the
 * visitor's own address in CF-Connecting-IP. IPv6 addresses are grouped by /56.
 */
export function clientKey(req: Pick<Request, 'ip' | 'headers'>): string {
  const header = req.headers['cf-connecting-ip'];
  const cf = (Array.isArray(header) ? header[0] : header)?.trim();
  const ip = cf && isIP(cf) ? cf : req.ip ?? 'unknown';
  return isIP(ip) ? ipKeyGenerator(ip) : ip;
}

/** Requests per 15 minutes for one signed-in account. The app reloads each screen's data on every visit. */
export const ACCOUNT_LIMIT = 1500;
/** Requests per 15 minutes for one address when signed out: sign-in, sign-up, refresh, probes. */
export const VISITOR_LIMIT = 200;

type LimitRequest = Pick<Request, 'ip' | 'headers'>;
const accounts = new WeakMap<object, number | null>();

/** The account behind a valid access token, or null. Checked once per request. */
function accountOf(req: LimitRequest): number | null {
  if (accounts.has(req)) return accounts.get(req)!;
  let id: number | null = null;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    try {
      const p = jwt.verify(auth.slice(7), CONSTANTS.JWT_SECRET) as { id?: unknown; type?: unknown };
      if (p.type === 'access' && typeof p.id === 'number') id = p.id;
    } catch {
      id = null;
    }
  }
  accounts.set(req, id);
  return id;
}

/**
 * Signed-in requests count against the account, so people sharing a home or office
 * connection don't use up each other's budget. Everything else counts against the address.
 * The token's signature is checked, so a made-up user id can't open a fresh budget.
 */
export function rateLimitKey(req: LimitRequest): string {
  const id = accountOf(req);
  return id !== null ? `user:${id}` : `ip:${clientKey(req)}`;
}

export function rateLimitFor(req: LimitRequest): number {
  return accountOf(req) !== null ? ACCOUNT_LIMIT : VISITOR_LIMIT;
}

export const rateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: rateLimitFor,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { statusCode: 429, error: 'Too Many Requests', message: 'Rate limit exceeded' },
  // Gmail push arrives from a few shared Google addresses for every user, and
  // each request must carry Google's signed token, so the per-IP cap doesn't fit.
  skip: (req) => req.method === 'POST' && req.path === '/api/webhooks/gmail',
});

export function probeBlocker(req: Request, res: Response, next: NextFunction): void {
  if (PROBE_PATHS.some((p) => req.path.startsWith(p))) {
    res.status(403).json({ statusCode: 403, error: 'Forbidden', message: 'Access denied' });
    return;
  }
  next();
}

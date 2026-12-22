import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import { Request, Response, NextFunction } from 'express';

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

export const rateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientKey,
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

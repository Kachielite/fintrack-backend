import { OAuth2Client } from 'google-auth-library';
import { CONSTANTS } from '@/common/configuration/constants';
import logger from '@/common/lib/logger';

/**
 * Gmail push: Gmail tells a Pub/Sub topic that a mailbox changed, and Pub/Sub
 * POSTs that to /api/webhooks/gmail. The message holds only the address and a
 * history id, never email content. The backend then runs its normal
 * tracked-sender sync for that mailbox right away instead of waiting for the
 * next poll.
 */

export function isGmailPushEnabled(): boolean {
  return !!CONSTANTS.GMAIL_PUBSUB_TOPIC;
}

export interface GmailPushNotice {
  emailAddress: string;
  historyId: string;
}

/** Decodes a Pub/Sub push body. Returns null for anything malformed. */
export function parseGmailPushBody(body: unknown): GmailPushNotice | null {
  const data = (body as { message?: { data?: unknown } } | undefined)?.message?.data;
  if (typeof data !== 'string' || data.length > 10_000) return null;
  try {
    const decoded = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
    const emailAddress = typeof decoded?.emailAddress === 'string' ? decoded.emailAddress.trim().toLowerCase() : '';
    if (!emailAddress.includes('@')) return null;
    return { emailAddress, historyId: String(decoded.historyId ?? '') };
  } catch {
    return null;
  }
}

const verifier = new OAuth2Client();

/**
 * Checks the OIDC token Pub/Sub attaches to every push: signed by Google, for
 * our audience, on behalf of our push service account. Anything else is
 * rejected, so nobody can make the backend sync a mailbox on demand.
 */
export async function verifyGmailPushToken(
  authorizationHeader: string | undefined,
  verify: (idToken: string, audience: string) => Promise<{ email?: string; email_verified?: boolean } | undefined> = async (
    idToken,
    audience,
  ) => (await verifier.verifyIdToken({ idToken, audience })).getPayload(),
): Promise<boolean> {
  const audience = CONSTANTS.GMAIL_PUSH_AUDIENCE;
  const serviceAccount = CONSTANTS.GMAIL_PUSH_SERVICE_ACCOUNT;
  if (!audience || !serviceAccount) {
    logger.warn('[GmailPush] GMAIL_PUSH_AUDIENCE / GMAIL_PUSH_SERVICE_ACCOUNT not set; rejecting push');
    return false;
  }
  if (!authorizationHeader?.startsWith('Bearer ')) return false;
  try {
    const payload = await verify(authorizationHeader.slice(7), audience);
    return !!payload && payload.email_verified === true && payload.email === serviceAccount;
  } catch (err) {
    logger.warn(`[GmailPush] Push token rejected - ${err}`);
    return false;
  }
}

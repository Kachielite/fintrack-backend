import { tokenEncryptionService } from '@/common/utils/token-encryption';
import logger from '@/common/lib/logger';

const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

/**
 * Revokes the user's whole Gmail grant to Vela.
 *
 * Uses the refresh token: access tokens expire after an hour, so revoking with
 * a stored access token usually fails silently and leaves the grant in place.
 * Revoking the refresh token removes Vela from the user's Google Account
 * "Third-party access" list. The token goes in the POST body, not the URL, so
 * it never lands in proxy or access logs.
 *
 * Never throws: disconnecting or deleting an account must still succeed when
 * Google is unreachable or the grant was already revoked by the user.
 */
export async function revokeGoogleGrant(
  connectionId: number,
  encryptedRefreshToken: string | null | undefined,
  encryptedAccessToken?: string | null,
): Promise<boolean> {
  const encrypted = encryptedRefreshToken || encryptedAccessToken;
  if (!encrypted) return false;

  try {
    const token = tokenEncryptionService.decrypt(encrypted);
    const res = await fetch(GOOGLE_REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
    });
    // 400 invalid_token means the user (or Google) already revoked it: the goal is met.
    if (res.ok || res.status === 400) return true;
    logger.warn(`[Gmail OAuth] Revoke for connection ${connectionId} returned HTTP ${res.status}`);
    return false;
  } catch (err) {
    logger.warn(`[Gmail OAuth] Failed to revoke Google grant for connection ${connectionId} - ${err}`);
    return false;
  }
}

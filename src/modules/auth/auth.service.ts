import { inject, injectable } from 'tsyringe';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import jwksClient from 'jwks-rsa';
import { CONSTANTS } from '@/common/configuration/constants';
import {
  BadRequestException,
  ConflictException,
  InternalServerException,
  UnAuthorizedException,
} from '@/common/exception';
import logger from '@/common/lib/logger';
import { hashPassword, comparePassword } from '@/common/utils/password-encoder';
import { IAuthRepository } from './auth.repository';
import { IUserRepository } from '@/modules/user/user.repository';
import { IUser } from '@/modules/user/user.interface';
import { AuthResponseDTO, GoogleAuthDTO, AppleAuthDTO, RefreshTokenDTO, LoginDTO, RegisterDTO } from './auth.dto';
import { AuthProviderEnum } from './auth.enum';

const appleJwksClient = jwksClient({
  jwksUri: 'https://appleid.apple.com/auth/keys',
});

export interface IAuthService {
  googleAuth(data: GoogleAuthDTO): Promise<AuthResponseDTO>;
  appleAuth(data: AppleAuthDTO): Promise<AuthResponseDTO>;
  login(data: LoginDTO): Promise<AuthResponseDTO>;
  register(data: RegisterDTO): Promise<AuthResponseDTO>;
  refreshToken(data: RefreshTokenDTO): Promise<Pick<AuthResponseDTO, 'access_token'>>;
  /** Ends the session the access token belongs to. A missing or invalid token ends nothing. */
  logout(accessToken?: string): Promise<void>;
}

@injectable()
class AuthService implements IAuthService {
  private googleClient: OAuth2Client;

  constructor(
    @inject('IAuthRepository') private authRepository: IAuthRepository,
    @inject('IUserRepository') private userRepository: IUserRepository,
  ) {
    this.googleClient = new OAuth2Client();
  }

  async googleAuth(data: GoogleAuthDTO): Promise<AuthResponseDTO> {
    try {
      logger.info('[Auth] Google auth attempt');
      const ticket = await this.googleClient.verifyIdToken({
        idToken: data.id_token,
        audience: [CONSTANTS.GOOGLE_CLIENT_ID, CONSTANTS.GOOGLE_WEB_CLIENT_ID].filter(Boolean),
      });
      const payload = ticket.getPayload();
      if (!payload?.sub || !payload.email) {
        throw new BadRequestException('Invalid Google token');
      }

      return await this.upsertUserAndIssueTokens({
        provider: AuthProviderEnum.GOOGLE,
        providerUserId: payload.sub,
        email: payload.email,
        firstName: payload.given_name || payload.name || 'User',
        lastName: payload.family_name,
        termsAccepted: data.terms_accepted,
      });
    } catch (error) {
      if (error instanceof BadRequestException) {
        logger.warn(`Google auth rejected - ${error.message}`);
        throw error;
      }
      logger.error(`Google auth error - ${error}`);
      throw new InternalServerException('Google authentication failed');
    }
  }

  async appleAuth(data: AppleAuthDTO): Promise<AuthResponseDTO> {
    try {
      logger.info('[Auth] Apple auth attempt');
      const decoded = await this.verifyAppleToken(data.id_token);

      return await this.upsertUserAndIssueTokens({
        provider: AuthProviderEnum.APPLE,
        providerUserId: decoded.sub,
        email: decoded.email,
        firstName: data.first_name || 'User',
        lastName: data.last_name,
        termsAccepted: data.terms_accepted,
      });
    } catch (error) {
      if (error instanceof BadRequestException) {
        logger.warn(`Apple auth rejected - ${error.message}`);
        throw error;
      }
      logger.error(`Apple auth error - ${error}`);
      throw new InternalServerException('Apple authentication failed');
    }
  }

  async login(data: LoginDTO): Promise<AuthResponseDTO> {
    try {
      logger.info('[Auth] Login attempt');
      const user = await this.userRepository.findByEmail(data.email);
      if (!user || !user.passwordHash) {
        throw new UnAuthorizedException('Invalid email or password');
      }
      const valid = await comparePassword(data.password, user.passwordHash);
      if (!valid) {
        throw new UnAuthorizedException('Invalid email or password');
      }

      logger.info(`[Auth] Login for user ${user.id}`);
      return await this.issueTokensForUser(user);
    } catch (error) {
      if (error instanceof UnAuthorizedException) throw error;
      logger.error(`Login error - ${error}`);
      throw new InternalServerException('Login failed');
    }
  }

  async register(data: RegisterDTO): Promise<AuthResponseDTO> {
    try {
      logger.info('[Auth] Register attempt');
      const existingUser = await this.userRepository.findByEmail(data.email);
      if (existingUser) {
        throw new ConflictException('Email already registered');
      }

      const passwordHash = await hashPassword(data.password);
      const user = await this.userRepository.createUser({
        email: data.email,
        firstName: data.first_name,
        lastName: data.last_name,
        passwordHash,
        // Only reachable because RegisterSchema already rejected anything
        // other than `terms_accepted: true`.
        termsAcceptedAt: new Date(),
      });
      await this.authRepository.createAuthProvider({
        userId: user.id,
        provider: AuthProviderEnum.PASSWORD,
        providerUserId: user.email,
      });

      logger.info(`[Auth] Registered user ${user.id}`);
      return await this.issueTokensForUser(user);
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      logger.error(`Register error - ${error}`);
      throw new InternalServerException('Registration failed');
    }
  }

  async refreshToken(data: RefreshTokenDTO): Promise<Pick<AuthResponseDTO, 'access_token'>> {
    try {
      logger.info('[Auth] Refreshing access token');
      const decoded = jwt.verify(data.refresh_token, CONSTANTS.JWT_SECRET) as {
        id: number;
        type: string;
        sid?: string;
      };
      if (decoded.type !== 'refresh') throw new UnAuthorizedException('Invalid refresh token');

      const user = await this.userRepository.findById(decoded.id);
      if (!user) throw new UnAuthorizedException('User not found');

      // Tokens without a session id were issued before sessions were stored per
      // sign-in; their hash is still on the user row.
      const tokenHash = this.hashToken(data.refresh_token);
      const live = decoded.sid
        ? await this.authRepository.hasLiveSession(user.id, tokenHash)
        : user.refreshTokenHash === tokenHash;
      if (!live) {
        throw new UnAuthorizedException('Refresh token has been invalidated');
      }

      // A pending-deletion user's still-valid refresh token counts as "logging
      // back in" within the grace period — reactivate silently. Unlike login(),
      // this is a background token refresh, not a user-facing auth event, so we
      // don't surface a `reactivated` flag here; the frontend only needs to know
      // about reactivation when the user is actively signing in.
      if (user.deletedAt) {
        await this.userRepository.reactivate(user.id);
        logger.info(`[Auth] Reactivated account for user ${user.id} via refresh token`);
      }

      const accessToken = this.issueAccessToken(user.id, user.email, decoded.sid);
      return { access_token: accessToken };
    } catch (error) {
      if (error instanceof UnAuthorizedException) throw error;
      logger.error(`Refresh token error - ${error}`);
      throw new UnAuthorizedException('Invalid or expired refresh token');
    }
  }

  async logout(accessToken?: string): Promise<void> {
    const session = this.sessionToEnd(accessToken);
    if (!session) {
      logger.warn('[Auth] Logout without a usable access token, no session ended');
      return;
    }
    try {
      logger.info(`[Auth] Logging out user ${session.userId}`);
      if (session.sid) {
        await this.authRepository.deleteSession(session.userId, session.sid);
      } else {
        await this.userRepository.clearLegacyRefreshToken(session.userId);
      }
    } catch (error) {
      logger.error(`Logout error - ${error}`);
      throw new InternalServerException('Logout failed');
    }
  }

  /**
   * An expired token still names its session, so signing out after a long idle works.
   * Without a session id it must be current: an old one may come from a device whose
   * session was since replaced by another device's.
   */
  private sessionToEnd(accessToken?: string): { userId: number; sid?: string } | null {
    if (!accessToken) return null;
    try {
      const decoded = jwt.verify(accessToken, CONSTANTS.JWT_SECRET, { ignoreExpiration: true }) as {
        id: number;
        type: string;
        sid?: string;
        exp: number;
      };
      if (decoded.type !== 'access') return null;
      if (!decoded.sid && decoded.exp * 1000 <= Date.now()) return null;
      return { userId: decoded.id, sid: decoded.sid };
    } catch {
      return null;
    }
  }

  private async verifyAppleToken(idToken: string): Promise<{ sub: string; email: string }> {
    const header = JSON.parse(Buffer.from(idToken.split('.')[0], 'base64').toString());
    const key = await appleJwksClient.getSigningKey(header.kid);
    const publicKey = key.getPublicKey();
    const decoded = jwt.verify(idToken, publicKey, {
      algorithms: ['RS256'],
      issuer: 'https://appleid.apple.com',
      audience: CONSTANTS.APPLE_CLIENT_ID,
    }) as any;
    return { sub: decoded.sub, email: decoded.email };
  }

  private async upsertUserAndIssueTokens(params: {
    provider: AuthProviderEnum;
    providerUserId: string;
    email: string;
    firstName: string;
    lastName?: string;
    termsAccepted?: boolean;
  }): Promise<AuthResponseDTO> {
    const existing = await this.authRepository.findAuthProvider({
      provider: params.provider,
      providerUserId: params.providerUserId,
    });

    let user;
    if (existing) {
      user = await this.userRepository.findById(existing.userId);
      if (!user) throw new InternalServerException('User record missing');
    } else {
      let existingUser = await this.userRepository.findByEmail(params.email);
      if (!existingUser) {
        // A brand-new account created via OAuth bypasses RegisterSchema
        // entirely, so consent has to be enforced here too — the same
        // requirement as password-based registration, just checked
        // server-side instead of by the schema.
        if (!params.termsAccepted) {
          throw new BadRequestException(
            'You must accept the terms and privacy policy to create an account',
          );
        }
        existingUser = await this.userRepository.createUser({
          email: params.email,
          firstName: params.firstName,
          lastName: params.lastName,
          termsAcceptedAt: new Date(),
        });
      }
      await this.authRepository.createAuthProvider({
        userId: existingUser.id,
        provider: params.provider,
        providerUserId: params.providerUserId,
      });
      user = existingUser;
    }

    logger.info(`[Auth] Issued tokens for user ${user.id} (${existing ? 'existing' : 'new'})`);
    return await this.issueTokensForUser(user);
  }

  private async issueTokensForUser(user: IUser): Promise<AuthResponseDTO> {
    let reactivated = false;
    if (user.deletedAt) {
      await this.userRepository.reactivate(user.id);
      reactivated = true;
      logger.info(`[Auth] Reactivated account for user ${user.id} (login within 14-day grace period)`);
    }

    const sid = crypto.randomUUID();
    const accessToken = this.issueAccessToken(user.id, user.email, sid);
    const refreshToken = this.issueRefreshToken(user.id, sid);
    const { exp } = jwt.decode(refreshToken) as { exp: number };
    await this.authRepository.createSession({
      id: sid,
      userId: user.id,
      tokenHash: this.hashToken(refreshToken),
      expiresAt: new Date(exp * 1000),
    });

    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      user: {
        id: user.id,
        email: user.email,
        first_name: user.firstName,
        onboarding_complete: user.onboardingComplete,
      },
      ...(reactivated ? { reactivated: true } : {}),
    };
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /** `sid` is missing only when refreshing a session from before sessions were stored per sign-in. */
  private issueAccessToken(userId: number, email: string, sid?: string): string {
    return jwt.sign({ id: userId, email, type: 'access', ...(sid ? { sid } : {}) }, CONSTANTS.JWT_SECRET, {
      expiresIn: CONSTANTS.JWT_EXPIRES_IN,
    } as any);
  }

  private issueRefreshToken(userId: number, sid: string): string {
    return jwt.sign({ id: userId, type: 'refresh', sid }, CONSTANTS.JWT_SECRET, {
      expiresIn: CONSTANTS.JWT_REFRESH_EXPIRES_IN,
    } as any);
  }
}

export default AuthService;

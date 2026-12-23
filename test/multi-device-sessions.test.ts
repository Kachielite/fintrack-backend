import 'reflect-metadata';
process.env.JWT_SECRET = 'test-secret';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import AuthService from '../src/modules/auth/auth.service';
import AuthController from '../src/modules/auth/auth.controller';
import { ICreateAuthSession } from '../src/modules/auth/auth.interface';
import { hashPassword } from '../src/common/utils/password-encoder';

const SECRET = 'test-secret';
const EMAIL = 'ada@example.com';
const PASSWORD = 'correct horse';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** Tokens exactly as the previous release issued them: no session id. */
const oldRefreshToken = () => jwt.sign({ id: 1, type: 'refresh' }, SECRET, { expiresIn: '30d' });
const oldAccessToken = (expiresIn: number = 900) =>
  jwt.sign({ id: 1, email: EMAIL, type: 'access' }, SECRET, { expiresIn });

async function setup(refreshTokenHash: string | null = null) {
  const user = {
    id: 1, email: EMAIL, firstName: 'Ada', onboardingComplete: true, deletedAt: null as Date | null,
    passwordHash: await hashPassword(PASSWORD), refreshTokenHash,
  };
  let sessions: ICreateAuthSession[] = [];
  const authRepository = {
    async createSession(s: ICreateAuthSession) {
      assert.ok(!sessions.some((x) => x.id === s.id || x.tokenHash === s.tokenHash), 'session is unique');
      sessions.push(s);
    },
    async hasLiveSession(userId: number, tokenHash: string) {
      return sessions.some((s) => s.userId === userId && s.tokenHash === tokenHash && s.expiresAt > new Date());
    },
    async deleteSession(userId: number, id: string) {
      sessions = sessions.filter((s) => !(s.userId === userId && s.id === id));
    },
  };
  const userRepository = {
    async findByEmail(email: string) { return email === user.email ? { ...user } : null; },
    async findById(id: number) { return id === user.id ? { ...user } : null; },
    async clearLegacyRefreshToken(id: number) { if (id === user.id) user.refreshTokenHash = null; },
    async reactivate() { user.deletedAt = null; },
  };
  const service = new AuthService(authRepository as any, userRepository as any);
  // Sign out through the controller: the shipped app sends only its access token.
  const controller = new AuthController(express.Router(), service);
  const signOut = (accessToken?: string) =>
    controller.logout({ headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {} } as any);
  const signIn = () => service.login({ email: EMAIL, password: PASSWORD });
  const refresh = (refresh_token: string) => service.refreshToken({ refresh_token });
  return { user, signIn, signOut, refresh, sessions: () => sessions };
}

const signedOut = { message: 'Refresh token has been invalidated' };

describe('several devices on one account', () => {
  test('two devices signed in, even within the same second, both keep refreshing', async () => {
    const { signIn, refresh } = await setup();
    const [iphone, android] = [await signIn(), await signIn()];

    assert.notEqual(iphone.refresh_token, android.refresh_token);
    assert.ok((await refresh(iphone.refresh_token)).access_token);
    assert.ok((await refresh(android.refresh_token)).access_token);
  });

  test('signing out on one device leaves the other signed in', async () => {
    const { signIn, signOut, refresh } = await setup();
    const [iphone, android] = [await signIn(), await signIn()];

    assert.deepEqual(await signOut(android.access_token), {
      success: true, message: 'Logged out successfully', data: null,
    });

    await assert.rejects(refresh(android.refresh_token), signedOut);
    assert.ok((await refresh(iphone.refresh_token)).access_token);
  });

  test('a refreshed access token still identifies its own device at sign-out', async () => {
    const { signIn, signOut, refresh } = await setup();
    const [iphone, android] = [await signIn(), await signIn()];

    const { access_token } = await refresh(android.refresh_token);
    await signOut(access_token);

    await assert.rejects(refresh(android.refresh_token), signedOut);
    assert.ok((await refresh(iphone.refresh_token)).access_token);
  });

  test('signing out with an expired access token still ends that device', async () => {
    const { signIn, signOut, refresh } = await setup();
    const phone = await signIn();
    const { exp: _exp, iat: _iat, ...claims } = jwt.decode(phone.access_token) as jwt.JwtPayload;

    await signOut(jwt.sign(claims, SECRET, { expiresIn: -60 }));

    await assert.rejects(refresh(phone.refresh_token), signedOut);
  });

  test('a session is stored with the expiry of its refresh token, and only as a hash', async () => {
    const { signIn, sessions } = await setup();
    const phone = await signIn();
    const { exp } = jwt.decode(phone.refresh_token) as jwt.JwtPayload;

    assert.equal(sessions()[0].expiresAt.getTime(), exp! * 1000);
    assert.equal(sessions()[0].tokenHash, sha256(phone.refresh_token));
  });

  test('sign-out without a valid token ends nothing and still answers success', async () => {
    const { signIn, signOut, refresh } = await setup();
    const phone = await signIn();
    const { exp: _exp, iat: _iat, ...claims } = jwt.decode(phone.access_token) as jwt.JwtPayload;

    assert.equal((await signOut()).success, true);
    assert.equal((await signOut(jwt.sign(claims, 'someone-elses-secret'))).success, true);
    assert.ok((await refresh(phone.refresh_token)).access_token);
  });

  test('the sign-in response keeps its shape', async () => {
    const { signIn } = await setup();
    assert.deepEqual(Object.keys(await signIn()).sort(), ['access_token', 'refresh_token', 'user']);
  });
});

describe('people signed in before sessions were stored per device', () => {
  test('their token keeps working, also after another device signs in', async () => {
    const old = oldRefreshToken();
    const { signIn, refresh } = await setup(sha256(old));

    assert.ok((await refresh(old)).access_token);
    const android = await signIn();
    assert.ok((await refresh(old)).access_token);
    assert.ok((await refresh(android.refresh_token)).access_token);
  });

  test('signing out ends the old session and not the new device', async () => {
    const old = oldRefreshToken();
    const { signIn, signOut, refresh } = await setup(sha256(old));
    const android = await signIn();

    const { access_token } = await refresh(old);
    await signOut(access_token);

    await assert.rejects(refresh(old), signedOut);
    assert.ok((await refresh(android.refresh_token)).access_token);
  });

  test('a new device signing out does not end the old session', async () => {
    const old = oldRefreshToken();
    const { signIn, signOut, refresh } = await setup(sha256(old));
    const android = await signIn();

    await signOut(android.access_token);

    assert.ok((await refresh(old)).access_token);
  });

  test('an expired old access token, which could be from a replaced device, ends nothing', async () => {
    const old = oldRefreshToken();
    const { signOut, refresh } = await setup(sha256(old));

    await signOut(oldAccessToken(-60));

    assert.ok((await refresh(old)).access_token);
  });

  test('an old token that had already been replaced stays rejected', async () => {
    const { refresh } = await setup(sha256('the newer token'));
    await assert.rejects(refresh(oldRefreshToken()), signedOut);
  });
});

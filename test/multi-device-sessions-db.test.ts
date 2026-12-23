import 'reflect-metadata';
/**
 * The same flows against a real, throwaway Postgres, starting from the schema as it
 * was before auth_sessions and then running the migration. Needs an EMPTY local database:
 *   TEST_DATABASE_URL=postgres://localhost:5432/vela_test npm run test:multi-device-sessions-db
 * Never uses DATABASE_URL, which points at production in a developer's .env.
 */
const url = process.env.TEST_DATABASE_URL;
const isLocal = !!url && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
if (url && !isLocal) throw new Error('TEST_DATABASE_URL must be a local database');
process.env.JWT_SECRET = 'test-secret';
process.env.DATABASE_URL = url ?? 'postgres://localhost:1/unused';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import jwt from 'jsonwebtoken';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import Database from '../src/common/lib/database';
import AuthService from '../src/modules/auth/auth.service';
import AuthRepositoryImpl from '../src/modules/auth/auth.repository';
import UserRepositoryImpl from '../src/modules/user/user.repository';
import { hashPassword } from '../src/common/utils/password-encoder';

const MIGRATION = '0029_auth_sessions';
const EMAIL = 'ada@example.com';
const PASSWORD = 'correct horse';
const invalidated = { message: 'Refresh token has been invalidated' };

test('sessions per device on a migrated database', { skip: url ? false : 'TEST_DATABASE_URL is not set' }, async (t) => {
  const db = new Database();
  const users = new UserRepositoryImpl(db);
  const auth = new AuthService(new AuthRepositoryImpl(db), users);
  const signIn = () => auth.login({ email: EMAIL, password: PASSWORD });
  const refresh = (refresh_token: string) => auth.refreshToken({ refresh_token });
  const count = async () =>
    Number((await db.client.execute(sql`select count(*) as n from auth_sessions`)).rows[0].n);
  let oldToken = '';
  let userId = 0;

  before(async () => {
    const tables = await db.client.execute(sql`select 1 from pg_tables where schemaname = 'public'`);
    assert.equal(tables.rows.length, 0, 'TEST_DATABASE_URL must be an empty database');

    // Migrate to just before this change, and sign someone in the old way.
    const folder = mkdtempSync(join(tmpdir(), 'vela-migrations-'));
    cpSync('drizzle', folder, { recursive: true });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    const at = journal.entries.findIndex((e: { tag: string }) => e.tag === MIGRATION);
    assert.ok(at > 0, 'migration is in the journal');
    journal.entries = journal.entries.slice(0, at);
    writeFileSync(journalPath, JSON.stringify(journal));
    await migrate(db.client, { migrationsFolder: folder });
    rmSync(folder, { recursive: true });

    userId = (await users.createUser({ email: EMAIL, firstName: 'Ada', passwordHash: await hashPassword(PASSWORD) })).id;
    oldToken = jwt.sign({ id: userId, type: 'refresh' }, 'test-secret', { expiresIn: '30d' });
    const hash = crypto.createHash('sha256').update(oldToken).digest('hex');
    await db.client.execute(sql`update users set refresh_token_hash = ${hash} where id = ${userId}`);

    await db.migrate();
  });
  after(() => db.close());

  await t.test('a token from before the migration still works, next to new devices', async () => {
    const [a, b] = [await signIn(), await signIn()];
    for (const token of [oldToken, a.refresh_token, b.refresh_token]) assert.ok((await refresh(token)).access_token);

    await auth.logout(a.access_token);
    await assert.rejects(refresh(a.refresh_token), invalidated);
    assert.ok((await refresh(b.refresh_token)).access_token);
    assert.ok((await refresh(oldToken)).access_token);

    await auth.logout((await refresh(oldToken)).access_token);
    await assert.rejects(refresh(oldToken), invalidated);
    assert.ok((await refresh(b.refresh_token)).access_token);
  });

  await t.test('an expired session is refused, and removed at the next sign-in', async () => {
    const phone = await signIn();
    await db.client.execute(sql`update auth_sessions set expires_at = now() - interval '2 days'`);
    await assert.rejects(refresh(phone.refresh_token), invalidated);
    await signIn();
    assert.equal(await count(), 1);
  });

  await t.test('scheduling deletion ends every session, so no other phone can cancel it', async () => {
    const hash = crypto.createHash('sha256').update(oldToken).digest('hex');
    await db.client.execute(sql`update users set refresh_token_hash = ${hash} where id = ${userId}`);
    const [a, b] = [await signIn(), await signIn()];

    await users.scheduleDeletion(userId);

    for (const token of [oldToken, a.refresh_token, b.refresh_token]) await assert.rejects(refresh(token), invalidated);
    assert.ok((await users.findById(userId))!.deletedAt, 'still scheduled for deletion');

    const back = await signIn();
    assert.equal(back.reactivated, true);
    assert.ok((await refresh(back.refresh_token)).access_token);
  });

  await t.test('purging the account removes its sessions', async () => {
    assert.ok((await count()) > 0);
    await users.hardDeleteUser(userId);
    assert.equal(await count(), 0);
  });
});

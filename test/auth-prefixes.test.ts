import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { authPrefixes } from '../src/middleware/authentication.middleware';

// Controllers with their own authentication: /auth is the sign-in API itself,
// /admin uses adminAuthMiddleware.
const PUBLIC_OR_SEPARATELY_AUTHED = new Set(['/auth', '/admin']);

test('every user-scoped controller prefix requires authentication', () => {
  const modulesDir = join(__dirname, '..', 'src', 'modules');
  const prefixes: string[] = [];
  for (const mod of readdirSync(modulesDir)) {
    for (const file of readdirSync(join(modulesDir, mod)).filter((f) => f.endsWith('.controller.ts'))) {
      const m = readFileSync(join(modulesDir, mod, file), 'utf8').match(/@Controller\('([^']+)'\)/);
      if (m) prefixes.push(m[1]);
    }
  }
  assert.ok(prefixes.length > 10, 'found the controllers');

  const unprotected = prefixes.filter(
    (p) => !PUBLIC_OR_SEPARATELY_AUTHED.has(p) && !authPrefixes.some((a) => `/api${p}`.startsWith(a)),
  );
  assert.deepEqual(unprotected, [], `add these to authPrefixes: ${unprotected.join(', ')}`);
});

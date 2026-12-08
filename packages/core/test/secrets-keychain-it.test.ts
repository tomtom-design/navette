/*
 * Integration test against the REAL login keychain (/usr/bin/security). Opt-in only:
 *   NAVETTE_KEYCHAIN_IT=1 pnpm --filter @navette/core exec vitest run test/secrets-keychain-it.test.ts
 * Creates, reads, updates and deletes a throwaway generic password (service `navette.test.<random>`),
 * and deletes it in `finally` whatever happens.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createSecretResolver, keychainRef } from '../src/index.js';

const enabled = process.env.NAVETTE_KEYCHAIN_IT === '1';

describe.skipIf(!enabled)('macOS Keychain (real security CLI)', () => {
  it('creates, reads, updates and deletes a throwaway item', async () => {
    const service = `navette.test.${randomBytes(6).toString('hex')}`;
    const account = 'navette-it';
    const ref = keychainRef(service, account);
    // Only the system `security` tool: no PATH lookup surprises.
    const resolver = createSecretResolver({ env: { ...process.env, PATH: '/usr/bin:/bin' }, fallbackDirs: { op: [], security: ['/usr/bin'] } });
    const first = `it-${randomBytes(8).toString('hex')}-"quote" 'single' & space`;
    const second = `it-${randomBytes(8).toString('hex')}`;
    try {
      await resolver.keychainSetPassword(service, account, first);
      expect(await resolver.resolve(ref)).toBe(first);

      await resolver.keychainSetPassword(service, account, second);
      expect(await resolver.resolve(ref)).toBe(second);

      expect(await resolver.keychainDeletePassword(service, account)).toBe(true);
      expect(await resolver.keychainDeletePassword(service, account)).toBe(false);
      await expect(resolver.resolve(ref)).rejects.toMatchObject({ code: 'SECRET_NOT_FOUND' });
    } finally {
      await resolver.keychainDeletePassword(service, account).catch(() => undefined);
    }
  }, 60_000);
});

import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyOpStderr,
  clearSecretCache,
  createSecretResolver,
  defaultSecretResolver,
  evictSecret,
  isSecretRef,
  Job,
  keychainRef,
  parseSecretRef,
  resolveSecret,
  serializeError,
  sftpKeychainRef,
  WPE_API_KEYCHAIN_SERVICE,
} from '../src/index.js';
import type { JobEvent, SecretResolver } from '../src/index.js';
import { createFakeSecretTools } from './helpers/fake-secret-tools.js';
import type { FakeSecretTools } from './helpers/fake-secret-tools.js';

const SECRET = 'pa$$-W0rd!"quoted" & spaced';
const OP_REF = 'op://Private/WP Engine API/credential';

let tools: FakeSecretTools;

beforeEach(async () => {
  tools = await createFakeSecretTools();
});
afterEach(async () => {
  await tools.cleanup();
});

/** Resolver that can only ever see the fake binaries (PATH = fake dir, no fallback dirs). */
function resolver(extra: Record<string, string> = {}, opts: { opTimeoutMs?: number; path?: string } = {}): SecretResolver {
  const env = tools.env({ FAKE_SECRET: SECRET, ...extra });
  if (opts.path !== undefined) env.PATH = opts.path;
  return createSecretResolver({
    env,
    fallbackDirs: { op: [], security: [] },
    ...(opts.opTimeoutMs !== undefined ? { opTimeoutMs: opts.opTimeoutMs } : {}),
  });
}

async function rejection(p: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await p;
  } catch (err) {
    return err as Error & { code?: string };
  }
  throw new Error('expected a rejection');
}

function expectNoLeak(err: unknown): void {
  const text = JSON.stringify(serializeError(err, { includeStack: true })) + String(err);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain(Buffer.from(SECRET).toString('hex'));
}

describe('secret references', () => {
  it('accepts op:// (3-4 segments, spaces, query) and keychain:<service>/<account>', () => {
    expect(isSecretRef(OP_REF)).toBe(true);
    expect(isSecretRef('op://vault/item/section/field')).toBe(true);
    expect(isSecretRef('op://app-prod/db/one-time password?attribute=otp')).toBe(true);
    expect(parseSecretRef('keychain:navette.wpengine.api/1234-abcd')).toEqual({
      kind: 'keychain',
      ref: 'keychain:navette.wpengine.api/1234-abcd',
      service: 'navette.wpengine.api',
      account: '1234-abcd',
    });
    expect(keychainRef(WPE_API_KEYCHAIN_SERVICE, 'user-1')).toBe('keychain:navette.wpengine.api/user-1');
  });

  it('SFTP passwords: keychain:navette.sftp/<user>@<host>:<port>, parsed back', () => {
    expect(sftpKeychainRef('deploy', 'ftp.example.com')).toBe('keychain:navette.sftp/deploy@ftp.example.com:22');
    expect(sftpKeychainRef('web_1', '203.0.113.5', 2222)).toBe('keychain:navette.sftp/web_1@203.0.113.5:2222');
    expect(parseSecretRef(sftpKeychainRef('deploy', 'ftp.example.com', 2222))).toEqual({
      kind: 'keychain',
      ref: 'keychain:navette.sftp/deploy@ftp.example.com:2222',
      service: 'navette.sftp',
      account: 'deploy@ftp.example.com:2222',
    });
    for (const [user, host, port] of [['a b', 'h', 22], ['u', 'h;rm', 22], ['u', 'h', 0], ['u', 'h', 1.5]] as const) {
      expect(() => sftpKeychainRef(user, host, port)).toThrow(expect.objectContaining({ code: 'SECRET_REF_INVALID' }));
    }
  });

  it('rejects malformed references without echoing them', () => {
    for (const bad of ['', 'hunter2', 'op://vault/item', 'op://a//b', 'op://a/b/c/d/e', 'keychain:svc', 'keychain:/acct', 'keychain:svc/has space', 'op://a/b/c\nd']) {
      expect(isSecretRef(bad)).toBe(false);
    }
    try {
      parseSecretRef('my-actual-password');
      expect.unreachable();
    } catch (err) {
      expect(err).toMatchObject({ code: 'SECRET_REF_INVALID' });
      expect(String((err as Error).message)).not.toContain('my-actual-password');
    }
    expect(() => keychainRef('svc', 'a b')).toThrow(expect.objectContaining({ code: 'SECRET_REF_INVALID' }));
  });

  it('the process-wide resolveSecret validates before running anything', async () => {
    clearSecretCache();
    await expect(resolveSecret('not a ref')).rejects.toMatchObject({ code: 'SECRET_REF_INVALID' });
  });
});

describe('1Password provider (fake op)', () => {
  it('reads the value with `op read --no-newline <ref>` and never logs it', async () => {
    const job = new Job<string>({ kind: 'test' });
    const events: JobEvent[] = [];
    job.subscribe((e) => events.push(e));
    const r = resolver({ FAKE_OP_MODE: 'ok' });
    await job.run(async (ctx) => {
      const v = await r.resolve(OP_REF, { ctx });
      ctx.info(`got ${v}`); // a careless log line is redacted because the value was registered
      return v;
    });
    expect(job.result).toBe(SECRET);
    expect(await tools.calls()).toEqual([`read --no-newline ${OP_REF}`]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(JSON.stringify(events)).toContain('got ***');
  });

  it('strips one trailing newline (older CLIs)', async () => {
    expect(await resolver({ FAKE_OP_MODE: 'ok-newline' }).resolve(OP_REF)).toBe(SECRET);
  });

  it('caches values in memory: one `op read` per reference until the cache is cleared', async () => {
    const r = resolver({ FAKE_OP_MODE: 'ok' });
    const [a, b] = await Promise.all([r.resolve(OP_REF), r.resolve(OP_REF)]);
    expect(await r.resolve(OP_REF)).toBe(SECRET);
    expect([a, b]).toEqual([SECRET, SECRET]);
    expect(await tools.calls()).toHaveLength(1);
    r.clearCache();
    await r.resolve(OP_REF);
    expect(await tools.calls()).toHaveLength(2);
    // nothing written anywhere but the fake's own call log
    expect(await readdir(tools.store)).toEqual([]);
  });

  it('maps "not installed" to SECRET_OP_UNAVAILABLE', async () => {
    const err = await rejection(resolver({}, { path: tools.emptyDir }).resolve(OP_REF));
    expect(err).toMatchObject({ code: 'SECRET_OP_UNAVAILABLE' });
    expect(err.message).toMatch(/brew install 1password-cli/);
  });

  it.each([
    ['not-signed-in', 'SECRET_OP_NOT_SIGNED_IN', /not signed in or 1Password is locked/],
    ['locked', 'SECRET_OP_NOT_SIGNED_IN', /Integrate with 1Password CLI/],
    ['cancelled', 'SECRET_OP_CANCELLED', /approve the prompt/],
    ['not-found', 'SECRET_NOT_FOUND', /not found for op:\/\/Private\/WP Engine API\/credential/],
    ['empty', 'SECRET_NOT_FOUND', /is empty/],
    ['weird', 'SECRET_OP_UNAVAILABLE', /something unexpected happened/],
  ])('maps op failure "%s" to %s without leaking the value', async (mode, code, message) => {
    const r = resolver({ FAKE_OP_MODE: mode });
    const err = await rejection(r.resolve(OP_REF));
    expect(err).toMatchObject({ code });
    expect(err.message).toMatch(message);
    expectNoLeak(err);
    // failures are not cached: the next call runs op again
    await rejection(r.resolve(OP_REF));
    expect(await tools.calls()).toHaveLength(2);
  });

  it('gives up with SECRET_OP_CANCELLED when the Touch ID prompt is not answered in time', async () => {
    const err = await rejection(resolver({ FAKE_OP_MODE: 'slow' }, { opTimeoutMs: 200 }).resolve(OP_REF));
    expect(err).toMatchObject({ code: 'SECRET_OP_CANCELLED' });
  });

  it('a cancelled job aborts `op read`', async () => {
    const ac = new AbortController();
    const p = resolver({ FAKE_OP_MODE: 'slow' }).resolve(OP_REF, { signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    const err = await rejection(p);
    expect(err.name).toBe('AbortError');
  });

  it('classifies op messages without being fooled by vault/item names', () => {
    expect(classifyOpStderr(`"Locked Stuff" isn't an item in the "Private" vault.`)).toBe('SECRET_NOT_FOUND');
    expect(classifyOpStderr(`could not read secret 'op://Unlock/x/y': account is not signed in`)).toBe('SECRET_OP_NOT_SIGNED_IN');
    expect(classifyOpStderr('More than one item matches "db".')).toBe('SECRET_REF_INVALID');
    expect(classifyOpStderr('error initializing client: connecting to desktop app: authorization prompt dismissed')).toBe('SECRET_OP_CANCELLED');
    expect(classifyOpStderr('boom')).toBeUndefined();
  });
});

describe('1Password account (?account=)', () => {
  const OTP = 'op://Private/Example Item/one-time password';

  it('parses ?account= out of the reference and keeps the other query parameters', () => {
    expect(parseSecretRef(`${OP_REF}?account=my`)).toEqual({ kind: 'op', ref: OP_REF, account: 'my' });
    expect(parseSecretRef(`${OTP}?attribute=otp&account=example.1password.com`)).toEqual({ kind: 'op', ref: `${OTP}?attribute=otp`, account: 'example.1password.com' });
    expect(parseSecretRef(`${OTP}?account=AAAAAAAAAAAAAAAAAAAAAAAAAA&attribute=otp`)).toEqual({ kind: 'op', ref: `${OTP}?attribute=otp`, account: 'AAAAAAAAAAAAAAAAAAAAAAAAAA' });
    // without an account: unchanged, no `account` key
    expect(parseSecretRef(OP_REF)).toStrictEqual({ kind: 'op', ref: OP_REF });
    expect(parseSecretRef(`${OTP}?attribute=otp`)).toStrictEqual({ kind: 'op', ref: `${OTP}?attribute=otp` });
  });

  it('rejects an invalid or repeated account with SECRET_REF_INVALID, without echoing it', () => {
    const bad = ['', '=', 'my_team', '-my', 'a b', 'my;rm', 'my%2Eteam', 'someone@example.com', '..', 'a'.repeat(256)];
    for (const q of [...bad.map((a) => (a === '=' ? 'account' : `account=${a}`)), 'account=my&account=my', 'account=my&attribute=otp&account=other']) {
      const ref = `${OP_REF}?${q}`;
      expect(isSecretRef(ref), q).toBe(false);
      try {
        parseSecretRef(ref);
        expect.unreachable(q);
      } catch (err) {
        expect(err).toMatchObject({ code: 'SECRET_REF_INVALID' });
        expect((err as Error).message).toMatch(/\?account=/);
        if (q.length > 12) expect((err as Error).message).not.toContain(q);
      }
    }
  });

  it('passes the account as `op read --account <a> --no-newline <reference without it>`', async () => {
    const r = resolver({ FAKE_OP_MODE: 'ok' });
    expect(await r.resolve(`${OP_REF}?account=my`)).toBe(SECRET);
    expect(await r.resolve(`${OTP}?account=example.1password.com&attribute=otp`)).toBe(SECRET);
    expect(await tools.calls()).toEqual([`read --account my --no-newline ${OP_REF}`, `read --account example.1password.com --no-newline ${OTP}?attribute=otp`]);
  });

  it('several accounts and none named: SECRET_OP_ACCOUNT_REQUIRED, with the shorthands and sign-in domains only', async () => {
    const err = await rejection(resolver({ FAKE_OP_MODE: 'needs-account' }).resolve(OP_REF));
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ code: 'SECRET_OP_ACCOUNT_REQUIRED', details: { accounts: ['my', 'example.1password.com', 'example-team.1password.ca'] } });
    expect(err.message).toMatch(/^Several 1Password accounts are signed in: add \?account=<shorthand> to the reference/);
    expect(err.message).not.toMatch(/password is wrong|incorrect/i);
    const text = JSON.stringify(serializeError(err, { includeStack: true }));
    for (const personal of ['someone@example.com', 'other@example.org', 'AAAAAAAAAAAAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBBBBBBBBBBBB', 'CCCC', 'DDDD']) expect(text).not.toContain(personal);
    expectNoLeak(err);
    expect(await tools.calls()).toEqual([`read --no-newline ${OP_REF}`, 'account list --format=json']);
    // naming the account fixes it
    expect(await resolver({ FAKE_OP_MODE: 'needs-account' }).resolve(`${OP_REF}?account=my`)).toBe(SECRET);
  });

  it('omits the account list when `op account list` fails', async () => {
    const err = await rejection(resolver({ FAKE_OP_MODE: 'multiple-accounts', FAKE_OP_ACCOUNTS: 'fail' }).resolve(OP_REF));
    expect(err).toMatchObject({ code: 'SECRET_OP_ACCOUNT_REQUIRED' });
    expect((err as { details?: unknown }).details).toBeUndefined();
  });

  it('an account matching several accounts, or none, is said in plain words', async () => {
    const ambiguous = await rejection(resolver({ FAKE_OP_MODE: 'ambiguous-account' }).resolve(`${OP_REF}?account=example.1password.com`));
    expect(ambiguous).toMatchObject({ code: 'SECRET_OP_ACCOUNT_REQUIRED' });
    expect(ambiguous.message).toMatch(/"example\.1password\.com" matches several signed-in 1Password accounts/);
    const unknown = await rejection(resolver({ FAKE_OP_MODE: 'unknown-account' }).resolve(`${OP_REF}?account=nowhere.1password.com`));
    expect(unknown).toMatchObject({ code: 'SECRET_OP_NOT_SIGNED_IN' });
    expect(unknown.message).toMatch(/1Password account "nowhere\.1password\.com" is not signed in/);
  });

  it.each([
    '[ERROR] 2026/12/09 10:00:00 multiple accounts found. Use the --account flag or set the OP_ACCOUNT environment variable to select an account.',
    '[ERROR] 2026/12/09 10:00:00 found multiple accounts for filter "example.1password.com"',
    '[ERROR] 2026/12/09 10:00:00 account is not specified: more than one account is configured, use --account',
    'You have more than one account. Please specify an account with the --account flag.',
  ])('classifies %j as SECRET_OP_ACCOUNT_REQUIRED', (stderr) => {
    expect(classifyOpStderr(stderr)).toBe('SECRET_OP_ACCOUNT_REQUIRED');
  });

  it('is not fooled by vault or item names about accounts', () => {
    expect(classifyOpStderr(`"Multiple Accounts" isn't a vault in this account.`)).toBe('SECRET_NOT_FOUND');
    expect(classifyOpStderr(`could not read secret 'op://Several accounts/x/y': account is not signed in`)).toBe('SECRET_OP_NOT_SIGNED_IN');
    expect(classifyOpStderr('found no accounts for filter "nowhere.1password.com"')).toBe('SECRET_OP_NOT_SIGNED_IN');
  });
});

describe('cache eviction and fresh reads', () => {
  const OTHER = 'op://Private/Other Item/password';

  it('evict(ref): the next resolve runs op again; other references stay cached', async () => {
    const r = resolver({ FAKE_OP_MODE: 'ok' });
    await r.resolve(OP_REF);
    await r.resolve(OTHER);
    r.evict(OP_REF);
    await r.resolve(OP_REF);
    await r.resolve(OTHER);
    expect(await tools.calls()).toEqual([`read --no-newline ${OP_REF}`, `read --no-newline ${OTHER}`, `read --no-newline ${OP_REF}`]);
  });

  it('the cache key is the reference with its account, whatever the parameter order', async () => {
    const r = resolver({ FAKE_OP_MODE: 'ok' });
    const withAccount = `${OP_REF}?attribute=otp&account=my`;
    const sameOtherOrder = `${OP_REF}?account=my&attribute=otp`;
    const noAccount = `${OP_REF}?attribute=otp`;
    await r.resolve(withAccount);
    await r.resolve(sameOtherOrder);
    await r.resolve(noAccount);
    expect(await tools.calls()).toHaveLength(2);
    r.evict(sameOtherOrder);
    await r.resolve(withAccount);
    await r.resolve(noAccount);
    expect((await tools.calls()).slice(2)).toEqual([`read --account my --no-newline ${OP_REF}?attribute=otp`]);
  });

  it('evict ignores an invalid reference; evictSecret acts on the process-wide resolver', () => {
    expect(() => resolver().evict('not a reference')).not.toThrow();
    const spy = vi.spyOn(defaultSecretResolver, 'evict');
    try {
      evictSecret(OP_REF);
      expect(spy).toHaveBeenCalledWith(OP_REF);
      expect(() => evictSecret('not a reference')).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it('fresh: skips and drops the cached value, and caches nothing', async () => {
    const r = resolver({ FAKE_OP_MODE: 'ok' });
    await r.resolve(OP_REF);
    expect(await r.resolve(OP_REF, { fresh: true })).toBe(SECRET);
    expect(await tools.calls()).toHaveLength(2);
    await r.resolve(OP_REF);
    await r.resolve(OP_REF);
    expect(await tools.calls()).toHaveLength(3);
  });

  it('allowEmpty returns an empty value (never cached); without it an empty value stays SECRET_NOT_FOUND', async () => {
    const r = resolver({ FAKE_OP_MODE: 'empty' });
    expect(await r.resolve(OP_REF, { fresh: true, allowEmpty: true })).toBe('');
    await expect(r.resolve(OP_REF)).rejects.toMatchObject({ code: 'SECRET_NOT_FOUND' });
    const k = resolver();
    await writeFile(path.join(tools.store, 'navette.ftp.u@ftp.example.test:21'), ''); // an empty fake Keychain item
    expect(await k.resolve('keychain:navette.ftp/u@ftp.example.test:21', { fresh: true, allowEmpty: true })).toBe('');
    await expect(k.resolve('keychain:navette.ftp/u@ftp.example.test:21')).rejects.toMatchObject({ code: 'SECRET_NOT_FOUND' });
  });
});

describe('Keychain provider (fake security)', () => {
  const REF = 'keychain:navette.wpengine.api/user-1';

  it('saves without putting the password on argv, reads it back, deletes it', async () => {
    const r = resolver();
    await r.keychainSetPassword('navette.wpengine.api', 'user-1', SECRET);
    expect(await r.resolve(REF)).toBe(SECRET);
    const calls = await tools.calls();
    expect(calls[0]).toBe('-i'); // command + hex password went through stdin
    expect(calls).toContain('find-generic-password -s navette.wpengine.api -a user-1 -w');
    expect(calls.join('\n')).not.toContain(SECRET);
    expect(calls.join('\n')).not.toContain(Buffer.from(SECRET).toString('hex'));

    // update invalidates the cached value
    await r.keychainSetPassword('navette.wpengine.api', 'user-1', 'second');
    expect(await r.resolve(REF)).toBe('second');

    expect(await r.keychainDeletePassword('navette.wpengine.api', 'user-1')).toBe(true);
    expect(await r.keychainDeletePassword('navette.wpengine.api', 'user-1')).toBe(false);
    await expect(r.resolve(REF)).rejects.toMatchObject({ code: 'SECRET_NOT_FOUND' });
  });

  it('maps a missing item to SECRET_NOT_FOUND and a refusal to SECRET_KEYCHAIN_DENIED', async () => {
    const missing = await rejection(resolver().resolve('keychain:navette.wpengine.api/nobody'));
    expect(missing).toMatchObject({ code: 'SECRET_NOT_FOUND' });
    expect(missing.message).toMatch(/service "navette.wpengine.api", account "nobody"/);

    const denied = await rejection(resolver({ FAKE_SEC_MODE: 'denied' }).resolve(REF));
    expect(denied).toMatchObject({ code: 'SECRET_KEYCHAIN_DENIED' });
    expect(denied.message).toMatch(/allow access when macOS asks/);

    const saveDenied = await rejection(resolver({ FAKE_SEC_MODE: 'denied' }).keychainSetPassword('navette.wpengine.api', 'user-1', SECRET));
    expect(saveDenied).toMatchObject({ code: 'SECRET_KEYCHAIN_DENIED' });
    expectNoLeak(saveDenied);
  });

  it('refuses unsafe service/account names and empty passwords', async () => {
    const r = resolver();
    await expect(r.keychainSetPassword('svc', 'a b', SECRET)).rejects.toMatchObject({ code: 'SECRET_REF_INVALID' });
    await expect(r.keychainSetPassword('svc', 'acct', '')).rejects.toMatchObject({ code: 'SECRET_REF_INVALID' });
    expect(await tools.calls()).toEqual([]);
  });
});

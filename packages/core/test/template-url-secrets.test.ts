/*
 * A token in a template repository URL's username (`https://<token>@host/org/repo.git`, no colon) is a
 * secret too, not just a password (`https://user:<token>@host/...`). Covers `urlSecrets` (what gets
 * redacted from logs and errors) and `displayRepoUrl` (what gets printed), plus an end-to-end check that
 * a failed clone never leaks the token through applyTemplate's / checkTemplate's error or job log.
 * Offline: no real network, no real git host (contract: .teams/shared/CONTRACTS.md#site-templates).
 */
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyTemplate, checkTemplate, displayRepoUrl, NavetteError, parseSiteTemplate, SiteSchema, urlSecrets } from '../src/index.js';
import type { ApplyTemplateOptions, LocalTarget, Site } from '../src/index.js';
import { testCtx } from './helpers/ctx.js';
import { isolatedGitEnv, starterTemplate } from './helpers/template-repo.js';

const FAKE_TOKEN = 'ghp_FAKEexampleTOKEN0000';

describe('urlSecrets', () => {
  it('returns the password of an https URL (raw, and percent-decoded when different)', () => {
    expect(urlSecrets(`https://host.example/x.git`)).toEqual([]);
    expect(urlSecrets(`https://user:${FAKE_TOKEN}@host.example/x.git`)).toContain(FAKE_TOKEN);
    // a short username next to the password is not itself registered
    expect(urlSecrets(`https://user:${FAKE_TOKEN}@host.example/x.git`)).not.toContain('user');
  });

  it('percent-decodes a password that needed encoding', () => {
    const raw = 'tok%40en%2Fwith%2Fslashes';
    const decoded = decodeURIComponent(raw);
    const secrets = urlSecrets(`https://user:${raw}@host.example/x.git`);
    expect(secrets).toContain(raw);
    expect(secrets).toContain(decoded);
  });

  it('registers a long username (>= 8 chars) as a secret: a token in the username-only form', () => {
    const secrets = urlSecrets(`https://${FAKE_TOKEN}@host.example/org/repo.git`);
    expect(secrets).toContain(FAKE_TOKEN);
  });

  it('does not register a short username: ordinary names like "git" or "oauth2" stay out of the redaction list', () => {
    expect(urlSecrets(`https://git@host.example/org/repo.git`)).toEqual([]);
    expect(urlSecrets(`https://oauth2@host.example/org/repo.git`)).toEqual([]);
  });

  it('percent-decodes a long username that needed encoding', () => {
    const raw = 'ghp%5FFAKEtoken12345'; // %5F = "_"
    const decoded = decodeURIComponent(raw);
    const secrets = urlSecrets(`https://${raw}@host.example/x.git`);
    expect(secrets).toContain(raw);
    expect(secrets).toContain(decoded);
  });

  it('ssh://, scp-like and local paths return []: an ssh user is not a secret', () => {
    expect(urlSecrets(`ssh://${FAKE_TOKEN}@host.example/x.git`)).toEqual([]);
    expect(urlSecrets(`${FAKE_TOKEN}@host.example:x.git`)).toEqual([]);
    expect(urlSecrets('/Users/x/repos/starter.git')).toEqual([]);
    expect(urlSecrets('file:///repos/starter.git')).toEqual([]);
  });
});

describe('urlSecrets with malformed percent-encoding', () => {
  it('keeps the raw token instead of throwing', () => {
    const url = 'https://ghp_FAKE%zzTOKEN0000@git.example.test/org/repo.git';
    expect(() => urlSecrets(url)).not.toThrow();
    expect(urlSecrets(url)).toContain(new URL(url).username);
  });
});

describe('displayRepoUrl', () => {
  it('masks the whole userinfo of an https URL with a username-only token', () => {
    expect(displayRepoUrl(`https://${FAKE_TOKEN}@host.example/org/repo.git`)).toBe('https://***@host.example/org/repo.git');
  });

  it('masks the whole userinfo of an https URL with user:password', () => {
    expect(displayRepoUrl(`https://user:${FAKE_TOKEN}@host.example/org/repo.git`)).toBe('https://***@host.example/org/repo.git');
  });

  it('leaves an https URL with no userinfo unchanged', () => {
    expect(displayRepoUrl('https://host.example/org/repo.git')).toBe('https://host.example/org/repo.git');
  });

  it('leaves ssh://, scp-like and local forms unchanged (not an https/http URL)', () => {
    expect(displayRepoUrl(`ssh://${FAKE_TOKEN}@host.example/x.git`)).toBe(`ssh://${FAKE_TOKEN}@host.example/x.git`);
    expect(displayRepoUrl(`${FAKE_TOKEN}@host.example:x.git`)).toBe(`${FAKE_TOKEN}@host.example:x.git`);
    expect(displayRepoUrl('/Users/x/repos/starter.git')).toBe('/Users/x/repos/starter.git');
  });
});

// ---------------------------------------------------------------------------
// End-to-end: a failed clone never leaks the token
// ---------------------------------------------------------------------------

/** 127.0.0.1 on a port nothing listens on: git fails fast (ECONNREFUSED), offline and deterministic. */
const UNREACHABLE_URL = `https://${FAKE_TOKEN}@127.0.0.1:1/org/repo.git`;

let base: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'navette-tpl-url-secrets-')));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function makeSite(): Promise<Site> {
  const root = path.join(base, 'acme-blog');
  const docroot = path.join(root, 'app', 'public');
  await mkdir(docroot, { recursive: true });
  return SiteSchema.parse({
    id: 'site_acme',
    slug: 'acme-blog',
    name: 'Acme Blog',
    root,
    docroot,
    localUrl: 'https://acme-blog.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.2', webserver: 'nginx-fpm', database: { type: 'mysql', version: '8.0' } },
    environments: [],
  });
}

describe('applyTemplate / checkTemplate: a token never leaks through a failed clone', () => {
  it('applyTemplate: TEMPLATE_STEP_FAILED error and the job log never contain the token', async () => {
    const site = await makeSite();
    const template = parseSiteTemplate(starterTemplate(UNREACHABLE_URL));
    const ctx = testCtx();
    const opts: ApplyTemplateOptions = {
      runtime: { localTarget: () => ({ site, docroot: site.docroot, wp: () => Promise.reject(new Error('not reached')) }) as unknown as LocalTarget },
      dataDir: path.join(base, 'data'),
      processEnv: isolatedGitEnv(),
      cloneTimeoutMs: 10_000,
    };
    const err = await applyTemplate(site, template, { slug: 'acme-blog', name: 'Acme Blog' }, ctx, opts).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(NavetteError);
    const navetteErr = err as NavetteError;
    expect(navetteErr.code).toBe('TEMPLATE_STEP_FAILED');
    expect(navetteErr.message).not.toContain(FAKE_TOKEN);
    for (const line of ctx.lines) expect(line).not.toContain(FAKE_TOKEN);
  });

  it('checkTemplate: TEMPLATE_CLONE_FAILED error never contains the token', async () => {
    const template = parseSiteTemplate(starterTemplate(UNREACHABLE_URL));
    const result = await checkTemplate(template, { processEnv: isolatedGitEnv(), cloneTimeoutMs: 10_000 });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('TEMPLATE_CLONE_FAILED');
    expect(result.error?.message).not.toContain(FAKE_TOKEN);
  });
});

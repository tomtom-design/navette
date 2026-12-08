/*
 * CLI e2e: `navette pull/push` with the real SshTransport against test/remotes (ssh-wp) and the
 * docker local-wp site as LocalTarget. Gated by NAVETTE_E2E=1; expects the remotes to be up (test/remotes/up.sh).
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SiteRegistry } from '@navette/core';
import { runCli } from '../src/program.js';
import { syncCliDeps } from '../src/commands/sync.js';
import type { CliIO } from '../src/io.js';
import { composeFile, DockerLocalTarget, localSiteFixture, resetLocalSite } from '../../core/test/helpers/docker-local-target.js';

const E2E = process.env.NAVETTE_E2E === '1';

describe.skipIf(!E2E)('navette pull/push e2e (ssh-wp <-> local-wp)', { timeout: 300_000 }, () => {
  let dataDir: string;
  let controlDir: string;

  const io = (): CliIO & { stdout: () => string; stderr: () => string } => {
    const out: string[] = [];
    const err: string[] = [];
    return { out: (t) => out.push(t), err: (t) => err.push(t), env: { NAVETTE_DATA_DIR: dataDir }, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
  };

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'navette-cli-e2e-'));
    controlDir = await mkdtemp(path.join(tmpdir(), 'nvcm-'));
    const conn = JSON.parse(readFileSync(path.join(path.dirname(composeFile), 'connection.json'), 'utf8')) as {
      sshWp: { host: string; port: number; user: string; keyPath: string };
    };
    const ssh = { identityFile: conn.sshWp.keyPath, options: { IdentityAgent: 'none', StrictHostKeyChecking: 'no', UserKnownHostsFile: '/dev/null' } };
    const host = { type: 'wpengine' as const, install: 'testsite', gateway: { host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user }, ssh };
    const { id: _id, environments: _e, createdAt: _c, updatedAt: _u, ...base } = localSiteFixture();
    await new SiteRegistry({ dataDir }).addSite({
      ...base,
      environments: [
        { name: 'staging', host },
        { name: 'production', host },
      ],
    });
    await resetLocalSite();
    syncCliDeps.localTarget = (site) => new DockerLocalTarget(site);
    syncCliDeps.transportOptions = { ssh: { controlDir } };
  }, 300_000);

  afterAll(async () => {
    delete syncCliDeps.localTarget;
    delete syncCliDeps.transportOptions;
    await rm(dataDir, { recursive: true, force: true });
    await rm(controlDir, { recursive: true, force: true });
  });

  it('pull --files --db --yes brings the remote content locally', async () => {
    const t = io();
    const code = await runCli(['pull', 'e2e-local', 'staging', '--files', '--db', '--yes'], t);
    expect(t.stderr()).not.toMatch(/^navette:/m);
    expect(code).toBe(0);
    expect(t.stdout()).toContain('Pull staging → local  (e2e-local)');
    expect(t.stdout()).toMatch(/ok {2}local siteurl: http:\/\/localhost:8083/);
    expect(await (await fetch('http://localhost:8083/')).text()).toContain('SSH Remote Alpha Post');
  });

  it('push to production without --confirm is refused; --dry-run works', async () => {
    const t = io();
    expect(await runCli(['push', 'e2e-local', 'production', '--db', '--yes'], t)).toBe(1);
    expect(t.stderr()).toContain('pass --confirm testsite');
    const d = io();
    expect(await runCli(['push', 'e2e-local', 'production', '--files', 'wp-content/themes', '--db', '--dry-run'], d)).toBe(0);
    expect(d.stdout()).toContain('Confirmation required: type "testsite"');
    expect(d.stdout()).toContain('Dry run: nothing changed.');
  });

  it('sync history shows the pull', async () => {
    const t = io();
    expect(await runCli(['sync', 'history', 'e2e-local'], t)).toBe(0);
    expect(t.stdout()).toMatch(/pull\s+staging\s+files\+db\s+succeeded/);
  });
});

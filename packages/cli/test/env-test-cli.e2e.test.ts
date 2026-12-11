/*
 * T135 CLI e2e: `navette env test` with core's real SSH connection test against test/remotes (ssh-wp, as a
 * generic SSH host and as the fake WP Engine gateway). Gated by NAVETTE_E2E=1; expects the remotes to be up.
 * Read-only on the remote; host keys go to a scratch known_hosts file.
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SiteRegistry } from '@navette/core';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';
import { composeFile, localSiteFixture } from '../../core/test/helpers/docker-local-target.js';

const E2E = process.env.NAVETTE_E2E === '1';

describe.skipIf(!E2E)('navette env test e2e (ssh-wp)', () => {
  let dir: string;
  let dataDir: string;

  const io = (): CliIO & { stdout: () => string; stderr: () => string } => {
    const out: string[] = [];
    const err: string[] = [];
    return { out: (t) => out.push(t), err: (t) => err.push(t), env: { NAVETTE_DATA_DIR: dataDir }, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
  };

  beforeAll(async () => {
    // No spaces: ssh reads `-o UserKnownHostsFile=<value>` as a list of space-separated files.
    dir = await mkdtemp(path.join(tmpdir(), 'nv-env-test-e2e-'));
    dataDir = path.join(dir, 'data');
    const conn = JSON.parse(readFileSync(path.join(path.dirname(composeFile), 'connection.json'), 'utf8')) as {
      sshWp: { host: string; port: number; user: string; keyPath: string; root: string };
    };
    const ssh = { identityFile: conn.sshWp.keyPath, options: { IdentityAgent: 'none', UserKnownHostsFile: path.join(dir, 'known_hosts') } };
    const generic = { type: 'ssh' as const, host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user, root: conn.sshWp.root, ssh };
    const { id: _id, environments: _e, createdAt: _c, updatedAt: _u, ...base } = localSiteFixture();
    await new SiteRegistry({ dataDir }).addSite({
      ...base,
      environments: [
        { name: 'staging', host: { type: 'wpengine', install: 'testsite', gateway: { host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user }, ssh } },
        { name: 'development', host: generic },
        { name: 'nocli', host: { ...generic, wpCliPath: 'navette-no-wp' } },
      ],
    });
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('a WP Engine and a generic SSH environment pass (exit 0)', async () => {
    const t = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'staging'], t)).toBe(0);
    expect(t.stdout()).toMatch(/Host key:\s+SHA256:\S+ \(new: saved/);
    expect(t.stdout()).toMatch(/^OK/m);

    const j = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'development', '--json'], j)).toBe(0);
    expect(JSON.parse(j.stdout())).toMatchObject({ ok: true, hostType: 'ssh', result: { hostKey: { status: 'known' }, root: { looksLikeWordPress: true }, wpCli: { ok: true } } });
  });

  it('no WP-CLI: exit 1 with the reason', async () => {
    const t = io();
    expect(await runCli(['env', 'test', 'e2e-local', 'nocli'], t)).toBe(1);
    expect(t.stdout()).toMatch(/WP-CLI \(navette-no-wp\) was not found/);
  });
});

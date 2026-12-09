/*
 * Updates report e2e against test/remotes: ssh-wp as a WP Engine install (over the gateway emulation) and
 * as a generic SSH host, local-wp as the local site, sftp-wp as a host without a shell. Read-only: the
 * remote's files, plugins, themes, core and options (WordPress's own update caches aside) must not change.
 * Gated by NAVETTE_E2E=1. Run after `test/remotes/reset-ssh.sh` (local-wp is installed here).
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readUpdatesReport, SiteSchema, updatesReport, UPDATES_WP_COMMANDS } from '../../src/index.js';
import type { Environment, RuntimeSiteStatus, Site } from '../../src/index.js';
import { createTestContext } from '../helpers/fake-context.js';
import { composeFile, localSiteFixture, resetLocalSite } from '../helpers/docker-local-target.js';
import type { DockerLocalTarget } from '../helpers/docker-local-target.js';

const run = promisify(execFile);
const E2E = process.env.NAVETTE_E2E === '1';
const REMOTES = path.dirname(composeFile);
const REMOTE_ROOT = '/sites/testsite';

interface Conn {
  sshWp: { host: string; port: number; user: string; keyPath: string; root: string; url: string };
  sftpWp: { host: string; port: number; user: string; root: string; url: string };
}

/** Run a command in ssh-wp as the site user (independent of the code under test). */
async function remote(cmd: string): Promise<string> {
  const { stdout } = await run('docker', ['compose', '-f', composeFile, 'exec', '-T', '-u', 'testsite', 'ssh-wp', 'bash', '-c', cmd], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}
const remoteWp = (args: string): Promise<string> => remote(`cd ${REMOTE_ROOT} && wp ${args}`);

/** Login sessions of user 1 (the first administrator): WP-CLI's admin context would create one. */
const SESSION_TOKENS_SQL = "SELECT COUNT(*) FROM wp_usermeta WHERE user_id = 1 AND meta_key = 'session_tokens'";
const SESSION_TOKENS_QUERY = `db query "${SESSION_TOKENS_SQL}" --skip-column-names`;

/**
 * Everything the report must not change on the remote: every file, plugins/themes (no update check),
 * core version, every table but the options, and every option except transients (WordPress's update
 * caches `_site_transient_update_*`, which `wp plugin|theme list` refresh like the dashboard does).
 */
async function remoteState(): Promise<{ files: string; plugins: string; themes: string; core: string; tables: string; options: string }> {
  const md5 = (s: string): string => createHash('md5').update(s).digest('hex');
  const tables = (await remoteWp('db tables --all-tables-with-prefix'))
    .trim()
    .split('\n')
    .filter((t) => !t.endsWith('_options'));
  return {
    files: await remote(`cd ${REMOTE_ROOT} && find . -type f ! -path './_wpeprivate/*' -print0 | sort -z | xargs -0 md5sum | md5sum`),
    // --context=cli: these reads must not log in an administrator themselves (admin context does)
    plugins: await remoteWp('plugin list --skip-update-check --context=cli --fields=name,status,version --format=json'),
    themes: await remoteWp('theme list --skip-update-check --context=cli --fields=name,status,version --format=json'),
    core: await remoteWp('core version'),
    // every table but the options, wp_usermeta included (an admin-context login writes session_tokens there)
    tables: await remoteWp(`db query "CHECKSUM TABLE ${tables.join(',')}" --skip-column-names`),
    options: md5(
      await remoteWp(`db query "SELECT option_name, MD5(option_value) FROM wp_options WHERE option_name NOT LIKE '%transient%' ORDER BY option_name" --skip-column-names`),
    ),
  };
}

describe.skipIf(!E2E)('updates report e2e (ssh-wp, local-wp, sftp-wp)', () => {
  let site: Site;
  let local: DockerLocalTarget;
  let dataDir: string;
  let controlDir: string;
  const running = { status: (): Promise<RuntimeSiteStatus> => Promise.resolve({ state: 'running' }), localTarget: () => local };

  beforeAll(async () => {
    const conn = JSON.parse(readFileSync(path.join(REMOTES, 'connection.json'), 'utf8')) as Conn;
    const ssh = {
      identityFile: conn.sshWp.keyPath,
      options: { IdentityAgent: 'none', IdentitiesOnly: 'yes', StrictHostKeyChecking: 'no', UserKnownHostsFile: '/dev/null' },
    };
    const envWpe: Environment = {
      id: 'env-wpe',
      name: 'production',
      protected: true,
      host: { type: 'wpengine', install: 'testsite', gateway: { host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user }, ssh },
    };
    const envSsh: Environment = {
      id: 'env-ssh',
      name: 'development',
      host: { type: 'ssh', host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user, root: conn.sshWp.root, ssh },
    };
    const envSftp: Environment = {
      id: 'env-sftp',
      name: 'shared',
      host: { type: 'sftp', host: conn.sftpWp.host, port: conn.sftpWp.port, user: conn.sftpWp.user, root: conn.sftpWp.root, secretRef: 'keychain:navette.sftp/none', publicUrl: conn.sftpWp.url },
    };
    site = SiteSchema.parse({ ...localSiteFixture(), environments: [envWpe, envSsh, envSftp] });
    dataDir = await mkdtemp(path.join(tmpdir(), 'navette-updates-e2e-'));
    controlDir = await mkdtemp(path.join(tmpdir(), 'nvcm-'));
    local = await resetLocalSite();
  }, 300_000);

  afterAll(async () => {
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    if (controlDir) await rm(controlDir, { recursive: true, force: true });
  });

  it('reports core, plugins and themes per location, changes nothing on the remote, caches the report', async () => {
    const before = await remoteState();
    const ctx = createTestContext();
    const t0 = Date.now();
    const report = await updatesReport(site, { dataDir, local, runtime: running, transportOptions: { ssh: { controlDir } } }, ctx);
    const took = Date.now() - t0;
    const after = await remoteState();

    console.log('updates e2e: total', took, 'ms; per command:\n' + ctx.lines.filter((l) => / \d+ ms$/.test(l)).join('\n'));
    console.log('updates e2e: report', JSON.stringify(report, null, 1));

    expect(report.locations.map((l) => [l.location === 'local' ? 'local' : l.location.envName, l.status, l.error?.code])).toEqual([
      ['local', 'ok', undefined],
      ['production', 'ok', undefined],
      ['development', 'ok', undefined],
      ['shared', 'unavailable', 'NO_SHELL'],
    ]);
    const installed = JSON.parse(before.plugins) as Array<{ name: string; version: string; status: string }>;
    const themes = JSON.parse(before.themes) as Array<{ name: string; version: string; status: string }>;
    for (const l of report.locations.slice(1, 3)) {
      expect(l.core?.version).toBe(before.core.trim());
      expect(l.plugins!.map((p) => [p.name, p.version, p.status])).toEqual(installed.map((p) => [p.name, p.version, p.status]));
      expect(l.themes!.map((t) => [t.name, t.version, t.status])).toEqual(themes.map((t) => [t.name, t.version, t.status]));
      expect(l.themes!.find((t) => t.name === 'navette-test')?.status).toBe('active');
    }
    const lc = report.locations[0]!;
    expect(lc.core?.version).toMatch(/^\d+\.\d+/);
    expect(lc.plugins?.length).toBeGreaterThan(0);
    expect(lc.themes?.some((t) => t.status === 'active')).toBe(true);

    // read-only: nothing but WordPress's own update caches changed on the remote
    expect(after).toEqual(before);
    // never logged in: no session token left for the first administrator, on the remote or locally
    expect((await remoteWp(SESSION_TOKENS_QUERY)).trim()).toBe('0');
    expect((await local.wp(['db', 'query', SESSION_TOKENS_SQL, '--skip-column-names'])).stdout.trim()).toBe('0');
    // never a write command
    for (const args of Object.values(UPDATES_WP_COMMANDS)) expect(['core version', 'core check-update', 'plugin list', 'theme list']).toContain(args.slice(0, 2).join(' '));

    expect(await readUpdatesReport(dataDir, site.id)).toEqual(report);
    expect((await stat(path.join(dataDir, 'updates', `${site.id}.json`))).mode & 0o777).toBe(0o600);
  }, 300_000);

  it('a location that does not answer in time is a timeout; its ssh is killed', async () => {
    const report = await updatesReport(
      site,
      {
        dataDir,
        local,
        runtime: running,
        environments: ['env-ssh'],
        // 1 ms: nothing can answer in time
        timeoutMs: 1,
        transportOptions: { ssh: { controlDir } },
      },
      createTestContext(),
    );
    expect(report.locations.map((l) => l.status)).toEqual(['timeout', 'timeout']);
    expect(report.locations[1]!.error?.code).toBe('UPDATES_TIMEOUT');
    const { stdout } = await run('pgrep', ['-fl', controlDir]).catch(() => ({ stdout: '' }));
    expect(stdout.trim()).toBe('');
  }, 60_000);
});

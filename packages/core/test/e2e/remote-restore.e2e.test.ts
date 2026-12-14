/*
 * Remote restore e2e (T136, contract backups-remote-restore) against test/remotes only: a real push (theme
 * files with delete, the whole database), then the push's backups put back with planRemoteRestore /
 * executeRemoteRestore; the remote's files and database must be as before the push, the files and the
 * table the push added gone. Then the restore itself is undone the same way.
 *
 *   ssh  : ssh-wp as a WP Engine environment (gateway override) <-> local-wp          (reset-ssh.sh)
 *   sftp : sftp-wp (PHP DB bridge)                              <-> sftp local stand-in (reset-sftp.sh)
 *   ftp  : ftp-wp (FTPS, PHP DB bridge)                         <-> sftp local stand-in (reset-ftp.sh)
 *
 * Gated by NAVETTE_E2E=1; NAVETTE_E2E_REMOTE_RESTORE=ssh,sftp,ftp picks the hosts (default all). Each suite
 * resets its remote first unless NAVETTE_E2E_NO_RESET=1. From a git worktree set NAVETTE_REMOTES_DIR=<main
 * checkout>/test/remotes. Test SSH keys only (IdentitiesOnly=yes, IdentityAgent=none); no real host.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeRemoteRestore, executeSync, pinFtpTlsCertificate, planRemoteRestore, planSync, readAddedList, readSyncHistory, SiteSchema } from '../../src/index.js';
import type { Environment, RemoteRestoreDeps, Site, SyncDeps, TransportOptions } from '../../src/index.js';
import { createTestContext } from '../helpers/fake-context.js';
import { composeFile, DEFAULT_STAND_IN, localSiteFixture, resetLocalSite } from '../helpers/docker-local-target.js';
import type { DockerLocalTarget, LocalStandIn } from '../helpers/docker-local-target.js';

const run = promisify(execFile);
const E2E = process.env.NAVETTE_E2E === '1';
const REMOTES = path.dirname(composeFile);
const OWN_REMOTES = path.resolve(import.meta.dirname, '../../../../test/remotes');
const HOSTS = (process.env.NAVETTE_E2E_REMOTE_RESTORE ?? 'ssh,sftp,ftp').split(',').map((h) => h.trim());
const THEME = 'wp-content/themes/navette-test';
const SFTP_STAND_IN: LocalStandIn = {
  composeFile: path.join(OWN_REMOTES, 'docker-compose.sftp-local.yml'),
  docroot: path.join(OWN_REMOTES, '.sftp-local-site'),
  url: 'http://localhost:8084',
};

interface Conn {
  sshWp: { host: string; port: number; user: string; keyPath: string; root: string; url: string };
  sftpWp: { host: string; port: number; user: string; password: string; root: string; url: string };
  ftpWp?: { host: string; port: number; user: string; password: string; root: string; url: string; tlsFingerprint256: string };
}

interface HostCase {
  name: 'ssh' | 'sftp' | 'ftp';
  service: string;
  user: string;
  docroot: string;
  url: string;
  reset: string;
  standIn: LocalStandIn;
  env: (conn: Conn) => Environment;
  options: (dataDir: string, controlDir: string, conn: Conn) => TransportOptions;
  prepare?: (dataDir: string, conn: Conn) => Promise<void>;
}

const CASES: HostCase[] = [
  {
    name: 'ssh',
    service: 'ssh-wp',
    user: 'testsite',
    docroot: '/sites/testsite',
    url: 'http://localhost:8081',
    reset: 'reset-ssh.sh',
    standIn: DEFAULT_STAND_IN,
    env: (conn) => ({
      id: 'env-wpe',
      name: 'staging',
      url: 'http://localhost:8081',
      host: {
        type: 'wpengine',
        install: 'testsite',
        gateway: { host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user },
        ssh: {
          identityFile: conn.sshWp.keyPath,
          options: { IdentitiesOnly: 'yes', IdentityAgent: 'none', StrictHostKeyChecking: 'no', UserKnownHostsFile: '/dev/null' },
        },
      },
    }),
    options: (dataDir, controlDir) => ({ ssh: { controlDir, tmpDir: path.join(dataDir, 'scratch') } }),
  },
  {
    name: 'sftp',
    service: 'sftp-wp',
    user: 'sftpuser',
    docroot: '/home/sftpuser/public_html',
    url: 'http://localhost:8082',
    reset: 'reset-sftp.sh',
    standIn: SFTP_STAND_IN,
    env: (conn) => ({
      id: 'env-sftp',
      name: 'staging',
      host: { type: 'sftp', host: conn.sftpWp.host, port: conn.sftpWp.port, user: conn.sftpWp.user, root: conn.sftpWp.root, secretRef: 'keychain:navette-e2e/sftpuser', publicUrl: conn.sftpWp.url },
    }),
    options: (dataDir, _c, conn) => ({
      sftp: {
        knownHostsFile: path.join(dataDir, 'sftp_known_hosts.json'),
        bridgeJournalFile: path.join(dataDir, 'sftp_bridges.json'),
        secretResolver: { resolve: () => Promise.resolve(process.env.NAVETTE_SFTP_PASSWORD ?? conn.sftpWp.password) },
      },
    }),
  },
  {
    name: 'ftp',
    service: 'ftp-wp',
    user: 'ftpuser',
    docroot: '/home/ftpuser/public_html',
    url: 'http://localhost:8085',
    reset: 'reset-ftp.sh',
    standIn: SFTP_STAND_IN,
    env: (conn) => ({
      id: 'env-ftp',
      name: 'staging',
      host: { type: 'ftp', host: conn.ftpWp!.host, port: conn.ftpWp!.port, user: conn.ftpWp!.user, root: conn.ftpWp!.root, secretRef: 'keychain:navette-e2e/ftpuser', publicUrl: conn.ftpWp!.url },
    }),
    options: (dataDir, _c, conn) => ({
      ftp: {
        tlsPinsFile: path.join(dataDir, 'ftp_tls_pins.json'),
        bridgeJournalFile: path.join(dataDir, 'ftp_bridges.json'),
        mtimeRecordFile: path.join(dataDir, 'ftp_mtimes.json'),
        secretResolver: { resolve: () => Promise.resolve(conn.ftpWp!.password) },
      },
    }),
    prepare: (dataDir, conn) => pinFtpTlsCertificate(path.join(dataDir, 'ftp_tls_pins.json'), conn.ftpWp!.host, conn.ftpWp!.port, conn.ftpWp!.tlsFingerprint256),
  },
];

const readConn = (): Conn | undefined => {
  try {
    return JSON.parse(readFileSync(path.join(REMOTES, 'connection.json'), 'utf8')) as Conn;
  } catch {
    return undefined;
  }
};

for (const c of CASES) {
  const enabled = E2E && HOSTS.includes(c.name) && (c.name !== 'ftp' || readConn()?.ftpWp !== undefined);

  describe.skipIf(!enabled)(`remote restore e2e (${c.service})`, () => {
    let conn: Conn;
    let site: Site;
    let env: Environment;
    let local: DockerLocalTarget;
    let dataDir: string;
    let controlDir: string;

    /** A command in the remote container as the site user (independent of the code under test). */
    const remote = async (cmd: string): Promise<string> => {
      const { stdout } = await run('docker', ['compose', '-f', composeFile, 'exec', '-T', '-u', c.user, c.service, 'bash', '-c', cmd], { maxBuffer: 64 * 1024 * 1024 });
      return stdout;
    };
    const remoteWp = (args: string): Promise<string> => remote(`cd ${c.docroot} && wp ${args}`);
    const exists = async (rel: string): Promise<boolean> => (await remote(`test -e ${c.docroot}/${rel} && echo yes || echo no`)).trim() === 'yes';
    const tables = async (): Promise<string[]> => (await remoteWp('db tables --all-tables-with-prefix')).trim().split('\n').filter(Boolean).sort();

    /**
     * Files (content and mode of every file under the docroot), the theme's folders and their modes, tables,
     * each table's checksum but the options', and the options without transients (cron is off on the test
     * remotes; a page view may still set one).
     */
    const remoteState = async (): Promise<string> => {
      const files = await remote(
        `cd ${c.docroot} && find . -type f ! -path './_wpeprivate/*' -printf '%p %m\\n' | sort && find ./${THEME} -type d -printf '%p %m\\n' | sort && find . -type f ! -path './_wpeprivate/*' -print0 | sort -z | xargs -0 md5sum`,
      );
      const all = await tables();
      const others = all.filter((t) => !t.endsWith('_options'));
      const sums = await remoteWp(`db query "CHECKSUM TABLE ${others.join(',')}" --skip-column-names`);
      const options = await remoteWp(
        `db query "SELECT COUNT(*), SUM(CRC32(CONCAT_WS('|', option_name, option_value, autoload))) FROM wp_options WHERE option_name NOT LIKE '%transient%'" --skip-column-names`,
      );
      return [files, all.join(','), sums, options].join('\n');
    };

    const syncDeps = (): SyncDeps => ({ site, env, local, dataDir, transportOptions: c.options(dataDir, controlDir, conn) });
    const restoreDeps = (): RemoteRestoreDeps => ({ site, dataDir, transportOptions: c.options(dataDir, controlDir, conn) });

    beforeAll(async () => {
      if (process.env.NAVETTE_E2E_NO_RESET !== '1') {
        const script = [path.join(OWN_REMOTES, c.reset), path.join(REMOTES, c.reset)].find((p) => existsSync(p));
        if (!script) throw new Error(`no ${c.reset}`);
        await run(script, { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, NAVETTE_REMOTES_DIR: REMOTES } });
      }
      conn = readConn()!;
      env = c.env(conn);
      site = SiteSchema.parse({ ...localSiteFixture(c.standIn), environments: [env] });
      dataDir = await mkdtemp(path.join(tmpdir(), `navette-rrestore-${c.name}-e2e-`));
      controlDir = await mkdtemp(path.join(tmpdir(), 'nvcm-'));
      await c.prepare?.(dataDir, conn);
      local = await resetLocalSite(c.standIn);
    }, 600_000);

    afterAll(async () => {
      if (dataDir) await rm(dataDir, { recursive: true, force: true });
      if (controlDir) await rm(controlDir, { recursive: true, force: true });
      if (c.standIn !== DEFAULT_STAND_IN && process.env.NAVETTE_E2E_KEEP !== '1') {
        await run('docker', ['compose', '-f', c.standIn.composeFile, 'down', '-v', '--remove-orphans'], { maxBuffer: 16 * 1024 * 1024 }).catch(() => undefined);
        await rm(c.standIn.docroot, { recursive: true, force: true });
      }
    }, 300_000);

    it('push, then restore its backups: files and database as before the push, what it added removed; the restore undoes too', async () => {
      const ctx = createTestContext();
      // The remote theme copied to the local site, then changed: style.css edited, functions.php gone (the
      // push deletes it), a file and a folder added; the remote has a file the local theme lacks (deleted too).
      const theme = path.join(c.standIn.docroot, THEME);
      await mkdir(theme, { recursive: true });
      for (const f of ['style.css', 'index.php']) await writeFile(path.join(theme, f), await remote(`cat ${c.docroot}/${THEME}/${f}`));
      await writeFile(path.join(theme, 'style.css'), `${await readFile(path.join(theme, 'style.css'), 'utf8')}\n/* pushed by the e2e */\n`);
      await writeFile(path.join(theme, 'added-by-push.txt'), 'added by the push\n');
      await mkdir(path.join(theme, 'pushed-dir'), { recursive: true });
      await writeFile(path.join(theme, 'pushed-dir', 'inner.txt'), 'inner\n');
      await remote(`echo 'only on the remote' > ${c.docroot}/${THEME}/remote-only.txt`);
      // A private (0700) folder on the remote, one of its files overwritten by the push: the restores write
      // into it and never widen it (T136 follow-up).
      await remote(`mkdir -p ${c.docroot}/${THEME}/private && echo 'private, remote' > ${c.docroot}/${THEME}/private/secret.txt && chmod 700 ${c.docroot}/${THEME}/private`);
      await mkdir(path.join(theme, 'private'), { recursive: true });
      await writeFile(path.join(theme, 'private', 'secret.txt'), 'private, pushed by the e2e\n');
      await local.wp(['option', 'update', 'blogname', 'Pushed Title']);
      await local.wp(['db', 'query', 'CREATE TABLE wp_pushed_extra (id INT PRIMARY KEY); INSERT INTO wp_pushed_extra VALUES (1)']);
      // The first page view after a reset writes the theme's mods (an option): made now, so the restore's
      // own check of the site (a GET, T136 follow-up) leaves the options as the backup has them.
      const home = (await remoteWp('option get home')).trim();
      expect((await fetch(`${home}/`).then(async (r) => (await r.arrayBuffer(), r.status))) < 400).toBe(true);
      const before = await remoteState();
      const titleBefore = (await remoteWp('option get blogname')).trim();
      expect(titleBefore).not.toBe('Pushed Title');

      // 1. the push
      const plan = await planSync({ siteId: site.id, envId: env.id, direction: 'push', files: { paths: [THEME], delete: true }, db: { mode: 'full' } }, syncDeps(), ctx);
      expect(plan.blockers).toEqual([]);
      await executeSync(plan, ctx, syncDeps());
      const [pushEntry] = await readSyncHistory(dataDir, site.id);
      expect(pushEntry).toMatchObject({ direction: 'push', status: 'succeeded' });
      expect(pushEntry!.endpoint).toMatchObject({ type: env.host.type });
      expect((await readAddedList(pushEntry!.files!.addedList!)).map((a) => a.path).sort()).toEqual(
        [`${THEME}/added-by-push.txt`, `${THEME}/pushed-dir/`, `${THEME}/pushed-dir/inner.txt`].sort(),
      );
      expect(await exists(`${THEME}/added-by-push.txt`)).toBe(true);
      expect(await exists(`${THEME}/functions.php`)).toBe(false);
      expect(await exists(`${THEME}/remote-only.txt`)).toBe(false);
      expect((await remoteWp('option get blogname')).trim()).toBe('Pushed Title');
      expect(await tables()).toContain('wp_pushed_extra');
      // An SSH push gives the folders above the files it writes the local folders' modes (rsync's implied
      // folders): the remote's owner makes the private folder private again; no restore may widen it.
      await remote(`chmod 700 ${c.docroot}/${THEME}/private`);
      const pushed = await remoteState();
      expect(pushed).not.toBe(before);

      // 2. the restore of its backups
      const rplan = await planRemoteRestore(restoreDeps(), { siteId: site.id, historyEntryId: pushEntry!.id }, ctx);
      expect(rplan.problems).toEqual([]);
      expect(rplan.requiresConfirmation).toBe(false);
      expect(rplan.db).toMatchObject({ home: c.url, dropTables: ['wp_pushed_extra'] });
      expect(rplan.files!.upload).toEqual(expect.arrayContaining([`${THEME}/style.css`, `${THEME}/functions.php`, `${THEME}/remote-only.txt`]));
      expect(rplan.files!.remove).toEqual([`${THEME}/added-by-push.txt`, `${THEME}/pushed-dir/inner.txt`]);
      expect(await remoteState()).toBe(pushed); // the preview wrote nothing
      const result = await executeRemoteRestore(rplan, restoreDeps(), {}, ctx);
      expect(result.restored).toMatchObject({ db: true, filesRemoved: 2 });
      expect(result.backups.map((b) => b.kind)).toEqual(['remote-db', 'remote-files']);
      expect(result.verification).toMatchObject({ ok: true });
      expect(result.warnings.join('\n')).not.toMatch(/Verification failed/);
      expect((await remote(`stat -c %a ${c.docroot}/${THEME}/private`)).trim()).toBe('700');
      expect(await remoteState()).toBe(before);
      expect(await exists(`${THEME}/pushed-dir`)).toBe(false);
      expect((await remoteWp('option get blogname')).trim()).toBe(titleBefore);
      expect(await (await fetch(`${c.url}/`)).text()).toContain(titleBefore);
      const [restoreEntry] = await readSyncHistory(dataDir, site.id);
      expect(restoreEntry).toMatchObject({ id: result.historyId, kind: 'restore', direction: 'push', status: 'succeeded', endpoint: pushEntry!.endpoint });

      // 3. the restore undone by its own backups: the pushed state again
      const uplan = await planRemoteRestore(restoreDeps(), { siteId: site.id, historyEntryId: result.historyId }, ctx);
      expect(uplan.problems).toEqual([]);
      await executeRemoteRestore(uplan, restoreDeps(), {}, ctx);
      expect(await remoteState()).toBe(pushed);
    }, 600_000);

    it('a push cancelled midway through its file transfer: its restore removes the files it had added', async () => {
      // Many new files: the push is cancelled as soon as the first one is on the remote.
      const bulk = path.join(c.standIn.docroot, THEME, 'bulk');
      await mkdir(bulk, { recursive: true });
      const COUNT = 80;
      for (let i = 0; i < COUNT; i++) await writeFile(path.join(bulk, `file-${String(i).padStart(2, '0')}.bin`), Buffer.alloc(256 * 1024, i));
      const before = await remoteState();
      const ctx = createTestContext();
      const info = ctx.info.bind(ctx);
      ctx.info = (m: string) => {
        info(m);
        if (/^added .*\/bulk\/file-/.test(m)) ctx.abort();
      };
      const plan = await planSync({ siteId: site.id, envId: env.id, direction: 'push', files: { paths: [`${THEME}/bulk`] } }, syncDeps(), createTestContext());
      expect(plan.blockers).toEqual([]);
      await expect(executeSync(plan, ctx, syncDeps())).rejects.toThrow();
      const [pushEntry] = await readSyncHistory(dataDir, site.id);
      expect(pushEntry).toMatchObject({ direction: 'push', status: 'cancelled' });
      expect(pushEntry!.files?.addedList).toBeDefined();
      // listed by the transfer step that stopped (not after a finished transfer)
      expect(ctx.lines.join('\n')).toMatch(/may have added before it stopped/);
      const onRemote = Number((await remote(`find ${c.docroot}/${THEME}/bulk -type f -name 'file-*' 2>/dev/null | wc -l`)).trim());
      expect(onRemote).toBeGreaterThan(0);

      const rctx = createTestContext();
      const rplan = await planRemoteRestore(restoreDeps(), { siteId: site.id, historyEntryId: pushEntry!.id }, rctx);
      expect(rplan.problems).toEqual([]);
      expect(rplan.files!.count.remove).toBe(onRemote);
      expect(rplan.files!.changed).toBeUndefined();
      const result = await executeRemoteRestore(rplan, restoreDeps(), {}, rctx);
      expect(result.restored.filesRemoved).toBe(onRemote);
      expect(await exists(`${THEME}/bulk`)).toBe(false);
      expect(await remoteState()).toBe(before);
      await rm(bulk, { recursive: true, force: true });
    }, 600_000);
  });
}

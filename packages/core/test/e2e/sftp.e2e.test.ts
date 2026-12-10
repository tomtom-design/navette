/*
 * SFTP transport e2e: sftp-wp (SFTP-only host, chrooted, DB reached through the temporary PHP bridge)
 * <-> a dedicated local stand-in (test/remotes/docker-compose.sftp-local.yml, port 8084), so this suite
 * never touches ssh-wp or local-wp. Gated by NAVETTE_E2E=1. Recreates only sftp-wp + sftp-db first
 * (test/remotes/reset-sftp.sh) unless NAVETTE_E2E_NO_RESET=1; tears its stand-in down afterwards
 * unless NAVETTE_E2E_KEEP=1. From a git worktree set NAVETTE_REMOTES_DIR=<main checkout>/test/remotes.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addNavetteIgnorePath,
  executeSync,
  inspectDumpFile,
  planSync,
  readSyncHistory,
  removeNavetteIgnorePath,
  serializeError,
  SiteSchema,
  sftpEndpointLabel,
  SftpTransport,
  testSftpConnection,
} from '../../src/index.js';
import type { Environment, JobContext, Site, SftpHost, SftpTestHost, SftpTransportOptions, SyncDeps, SyncRequest } from '../../src/index.js';
import { createTestContext } from '../helpers/fake-context.js';
import { composeFile, localSiteFixture, resetLocalSite } from '../helpers/docker-local-target.js';
import type { DockerLocalTarget, LocalStandIn } from '../helpers/docker-local-target.js';

const run = promisify(execFile);
const E2E = process.env.NAVETTE_E2E === '1';
/** The running remotes (connection.json, shared compose file): NAVETTE_REMOTES_DIR or this checkout's test/remotes. */
const REMOTES = path.dirname(composeFile);
/** This checkout's test/remotes: the stand-in compose file and reset-sftp.sh (passed REMOTES through the env). */
const OWN_REMOTES = path.resolve(import.meta.dirname, '../../../../test/remotes');
const REMOTE_DOCROOT = '/home/sftpuser/public_html'; // inside the container; SFTP sees it as /public_html
const REMOTE_URL = 'http://localhost:8082';
const STAND_IN: LocalStandIn = {
  composeFile: path.join(OWN_REMOTES, 'docker-compose.sftp-local.yml'),
  docroot: path.join(OWN_REMOTES, '.sftp-local-site'),
  url: 'http://localhost:8084',
};
const LOCAL_URL = STAND_IN.url;
const docroot = STAND_IN.docroot;
/** Bridge files and their request-state files (`.nvb-<hex>` in the docroot, `nvb-<hex>` in temp dirs). */
const BRIDGE_RE = /^[a-z2-7]{32}\.php$|^\.?nvb-[a-f0-9]{32}$/;

interface Conn {
  sftpWp: { host: string; port: number; user: string; password: string; root: string; url: string };
}

/** Run a command in sftp-wp as the site user (independent of the code under test). */
async function remote(cmd: string): Promise<string> {
  const { stdout } = await run('docker', ['compose', '-f', composeFile, 'exec', '-T', '-u', 'sftpuser', 'sftp-wp', 'bash', '-c', cmd], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}
const remoteWp = (args: string): Promise<string> => remote(`cd ${REMOTE_DOCROOT} && wp ${args}`);

/** Bridge files and request-state files left on the remote (docroot and temp dirs). */
async function remoteLeftovers(): Promise<string[]> {
  const out = await remote(`ls -A ${REMOTE_DOCROOT}; ls -A /tmp 2>/dev/null | grep '^nvb-' || true`);
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => BRIDGE_RE.test(l));
}
const remoteTempFiles = async (): Promise<string> => (await remote(`find ${REMOTE_DOCROOT} -name '.*.navette-*.tmp' | wc -l`)).trim();

async function remoteState(): Promise<string> {
  const files = await remote(`cd ${REMOTE_DOCROOT} && find . -type f -print0 | sort -z | xargs -0 md5sum | md5sum`);
  const tables = (await remoteWp('db tables --all-tables-with-prefix')).trim().split('\n').join(',');
  return files + (await remoteWp(`db query "CHECKSUM TABLE ${tables}" --skip-column-names`));
}

async function localState(target: DockerLocalTarget): Promise<string> {
  const h = createHash('sha256');
  const walk = async (d: string): Promise<void> => {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) h.update(p).update(await readFile(p));
    }
  };
  await walk(docroot);
  const tables = (await target.wp(['db', 'tables', '--all-tables-with-prefix'])).stdout.trim().split('\n').join(',');
  return h.digest('hex') + (await target.wp(['db', 'query', `CHECKSUM TABLE ${tables}`, '--skip-column-names'])).stdout;
}

/** Aborts the job as soon as some bytes of a file transfer have moved. */
function abortOnFirstBytes(ctx: JobContext & { abort(): void }): void {
  ctx.progress = (current, _total, opts) => {
    if (opts?.unit === 'bytes' && current > 0) ctx.abort();
  };
}

describe.skipIf(!E2E)('SFTP transport e2e (sftp-wp <-> sftp local stand-in)', () => {
  let site: Site;
  let env: Environment;
  let envProd: Environment;
  let local: DockerLocalTarget;
  let dataDir: string;
  let password: string;
  const resolved: string[] = [];
  const timings: Record<string, number> = {};

  const sftpOpts = (extra: Partial<SftpTransportOptions> = {}): SftpTransportOptions => ({
    knownHostsFile: path.join(dataDir, 'sftp_known_hosts.json'),
    bridgeJournalFile: path.join(dataDir, 'sftp_bridges.json'),
    secretResolver: {
      resolve: (ref) => {
        resolved.push(ref);
        return Promise.resolve(password);
      },
    },
    ...extra,
  });
  const deps = (e: Environment, extra: Partial<SftpTransportOptions> = {}): SyncDeps => ({
    site,
    env: e,
    local,
    dataDir,
    transportOptions: { sftp: sftpOpts(extra) },
  });
  const request = (e: Environment, direction: 'pull' | 'push', r: Partial<SyncRequest>): SyncRequest => ({ siteId: site.id, envId: e.id, direction, ...r });
  const timed = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    try {
      return await fn();
    } finally {
      timings[name] = Date.now() - t0;
    }
  };

  beforeAll(async () => {
    if (process.env.NAVETTE_E2E_NO_RESET !== '1') {
      await timed('reset sftp remote', () => run(path.join(OWN_REMOTES, 'reset-sftp.sh'), { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, NAVETTE_REMOTES_DIR: REMOTES } }));
    }
    const conn = JSON.parse(readFileSync(path.join(REMOTES, 'connection.json'), 'utf8')) as Conn;
    password = process.env.NAVETTE_SFTP_PASSWORD ?? conn.sftpWp.password;
    env = {
      id: 'env-sftp',
      name: 'staging',
      host: {
        type: 'sftp',
        host: conn.sftpWp.host,
        port: conn.sftpWp.port,
        user: conn.sftpWp.user,
        root: conn.sftpWp.root,
        secretRef: 'keychain:navette-e2e/sftpuser',
        publicUrl: conn.sftpWp.url,
      },
    };
    envProd = { ...env, id: 'env-sftp-prod', name: 'production' };
    site = SiteSchema.parse({ ...localSiteFixture(STAND_IN), environments: [env, envProd] });
    dataDir = await mkdtemp(path.join(tmpdir(), 'navette-sftp-e2e-'));
    local = await timed('reset local stand-in', () => resetLocalSite(STAND_IN));
  });

  afterAll(async () => {
    console.log('sftp e2e timings (ms):', JSON.stringify(timings, null, 1));
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    if (process.env.NAVETTE_E2E_KEEP !== '1') {
      await run('docker', ['compose', '-f', STAND_IN.composeFile, 'down', '-v', '--remove-orphans'], { maxBuffer: 16 * 1024 * 1024 }).catch(() => undefined);
      await rm(docroot, { recursive: true, force: true });
    }
  });

  it('pulls files + DB over SFTP and the PHP bridge', async () => {
    const ctx = createTestContext();
    const plan = await timed('plan pull', () => planSync(request(env, 'pull', { files: { paths: [] }, db: { mode: 'full' } }), deps(env), ctx));
    expect(plan.blockers).toEqual([]);
    expect(plan.remote.url).toBe(REMOTE_URL);
    expect(plan.remote.absPath).toBe(REMOTE_DOCROOT);
    expect(plan.local.url).toBe(LOCAL_URL);
    expect(plan.files!.counts.add).toBeGreaterThanOrEqual(4);
    expect(plan.files!.counts.delete).toBe(0);
    expect(plan.files!.entries.some((e) => e.path === 'wp-content/themes/navette-test/style.css')).toBe(true);
    expect(plan.files!.entries.some((e) => e.path === 'wp-config.php')).toBe(false);
    expect(plan.db!.searchReplace).toContainEqual({ from: '//localhost:8082', to: '//localhost:8084', boundary: 'host' });
    expect(plan.db!.searchReplace).toContainEqual({ from: REMOTE_DOCROOT, to: '/var/www/html' });
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    expect(await remoteLeftovers()).toEqual([]);

    const wpConfigBefore = await readFile(path.join(docroot, 'wp-config.php'), 'utf8');
    const result = await timed('execute pull (files+db)', () => executeSync(plan, ctx, deps(env)));
    expect(result.verification.ok).toBe(true);
    expect(result.backups.map((b) => b.kind)).toContain('local-db-snapshot');
    expect(result.files!.counts.add).toBe(plan.files!.counts.add);

    expect(await (await fetch(`${LOCAL_URL}/`)).text()).toContain('SFTP Remote Gamma Post');
    const ser = JSON.parse((await local.wp(['option', 'get', 'navette_serialized', '--format=json'])).stdout) as { url: string; nested: { a: string; b: unknown[] } };
    expect(ser).toEqual({ url: LOCAL_URL, nested: { a: LOCAL_URL, b: [1, 2, LOCAL_URL] } });
    expect((await local.wp(['option', 'get', 'home'])).stdout.trim()).toBe(LOCAL_URL);
    expect((await local.wp(['option', 'get', 'navette_flavor'])).stdout.trim()).toBe('sftp');
    expect(await readFile(path.join(docroot, 'wp-config.php'), 'utf8')).toBe(wpConfigBefore);
    expect(existsSync(path.join(docroot, 'wp-content/themes/navette-test/index.php'))).toBe(true);

    expect(await remoteLeftovers()).toEqual([]);
    expect(resolved.length).toBeGreaterThan(0);
    expect(ctx.lines.join('\n')).not.toContain(password);
    const history = await readSyncHistory(dataDir, site.id);
    expect(history[0]).toMatchObject({ status: 'succeeded', direction: 'pull', envName: 'staging' });

    // mtimes preserved: nothing left to pull
    const again = await planSync(request(env, 'pull', { files: { paths: [] } }), deps(env), ctx);
    expect(again.files!.counts).toMatchObject({ add: 0, update: 0, delete: 0 });
  });

  it('a public URL on the www alias of the home host: no blocker, the bridge goes through the home origin (plan and execute)', async () => {
    // The fake's home URL is http://localhost:8082; www.localhost resolves to the loopback too.
    const WWW_URL = REMOTE_URL.replace('//', '//www.');
    const www: Environment = { ...env, id: 'env-sftp-www', name: 'staging-www', host: { ...(env.host as SftpHost), publicUrl: WWW_URL } };
    const wwwSite = SiteSchema.parse({ ...site, environments: [...site.environments, www] });
    const urls: string[] = [];
    const recording: typeof fetch = (input, init) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return fetch(input, init);
    };
    const d: SyncDeps = { ...deps(www, { fetch: recording }), site: wwwSite };
    const ctx = createTestContext();
    const plan = await planSync(request(www, 'pull', { db: { mode: 'tables', include: ['wp_options'] } }), d, ctx);
    expect(plan.blockers).toEqual([]);
    expect(plan.detectedPublicUrl).toEqual({ url: REMOTE_URL, relation: 'www-alias' });
    expect(ctx.lines.some((l) => l.startsWith('[info] ') && /the same site .* through http:\/\/localhost:8082/.test(l))).toBe(true);
    // The probe found the home URL through the public URL; every bridge request after it went to the home origin.
    const switched = urls.findIndex((u) => u.startsWith(`${REMOTE_URL}/`));
    expect(switched).toBeGreaterThan(0);
    expect(urls.slice(0, switched).filter((u) => !u.startsWith(`${WWW_URL}/`))).toEqual([]);
    expect(urls.slice(switched).filter((u) => !u.startsWith(`${REMOTE_URL}/`))).toEqual([]);

    // A fresh session (executeSync): the plan carries the origin, the www host is never used.
    urls.length = 0;
    const result = await executeSync(plan, ctx, d);
    expect(result.verification.ok).toBe(true);
    expect(result.db?.tables).toBe(1);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((u) => !u.startsWith(`${REMOTE_URL}/`))).toEqual([]);
    expect(await remoteLeftovers()).toEqual([]);
    expect((await local.wp(['option', 'get', 'home'])).stdout.trim()).toBe(LOCAL_URL);
  });

  it('pushes local changes (files + DB) with a pre-push backup', async () => {
    const ctx = createTestContext();
    await local.wp(['post', 'create', '--post_status=publish', '--post_title=Pushed Over SFTP Post', `--post_content=See ${LOCAL_URL}/about/`]);
    const theme = path.join(docroot, 'wp-content/themes/navette-test');
    await writeFile(path.join(theme, 'pushed.txt'), 'pushed from local\n');
    await writeFile(path.join(theme, 'style.css'), '/*\nTheme Name: Navette Test\nVersion: 2.0\n*/\n');

    const plan = await planSync(request(env, 'push', { files: { paths: ['wp-content/themes'] }, db: { mode: 'full' } }), deps(env), ctx);
    expect(plan.requiresConfirmation).toBe(false);
    expect(plan.db!.searchReplace).toContainEqual({ from: '//localhost:8084', to: '//localhost:8082', boundary: 'host' });
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: 'wp-content/themes/navette-test/pushed.txt', action: 'add' }));
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: 'wp-content/themes/navette-test/style.css', action: 'update' }));

    // Small import chunks: many requests/connections, so dump transactions and session SETs span chunks.
    const result = await timed('execute push (themes+db)', () => executeSync(plan, ctx, deps(env, { importChunkBytes: 16 * 1024 })));
    const imported = ctx.lines.find((l) => l.includes('Remote database imported'));
    expect(imported).toMatch(/imported \((?:[1-9]\d*) statements/);
    expect(result.verification.ok).toBe(true);

    expect(await (await fetch(`${REMOTE_URL}/`)).text()).toContain('Pushed Over SFTP Post');
    expect((await remoteWp('option get home')).trim()).toBe(REMOTE_URL);
    expect((await remoteWp('option get siteurl')).trim()).toBe(REMOTE_URL);
    const ser = JSON.parse(await remoteWp('option get navette_serialized --format=json')) as unknown;
    expect(ser).toEqual({ url: REMOTE_URL, nested: { a: REMOTE_URL, b: [1, 2, REMOTE_URL] } });
    expect(await remoteWp('post list --title="Pushed Over SFTP Post" --field=post_content')).toContain(`${REMOTE_URL}/about/`);
    expect(await remote(`cat ${REMOTE_DOCROOT}/wp-content/themes/navette-test/pushed.txt`)).toBe('pushed from local\n');

    const dbBackup = result.backups.find((b) => b.kind === 'remote-db')!;
    expect(dbBackup.path).toMatch(/-staging-pre-push\.sql\.gz$/);
    expect(await inspectDumpFile(dbBackup.path!)).toMatchObject({ complete: true, hasCreateTable: true });
    const filesBackup = result.backups.find((b) => b.kind === 'remote-files')!;
    expect(await readFile(path.join(filesBackup.path!, 'wp-content/themes/navette-test/style.css'), 'utf8')).toContain('Version: 1.0');

    expect(await remoteLeftovers()).toEqual([]);
    expect(await remoteTempFiles()).toBe('0');
  });

  it('dry runs change nothing on either side (and leave no bridge)', async () => {
    const ctx = createTestContext();
    await writeFile(path.join(docroot, 'wp-content/themes/navette-test/local-only.txt'), 'x');
    await remote(`echo y > ${REMOTE_DOCROOT}/wp-content/themes/navette-test/remote-only.txt`);
    const beforeRemote = await remoteState();
    const beforeLocal = await localState(local);
    for (const direction of ['pull', 'push'] as const) {
      for (const e of [env, envProd]) {
        const plan = await planSync(request(e, direction, { files: { paths: [], delete: true }, db: { mode: 'full' }, dryRun: true }), deps(e), ctx);
        expect(plan.files!.counts.delete).toBeGreaterThan(0);
        await expect(executeSync(plan, ctx, deps(e))).rejects.toMatchObject({ code: 'SYNC_DRY_RUN' });
      }
    }
    expect(await remoteState()).toBe(beforeRemote);
    expect(await localState(local)).toBe(beforeLocal);
    expect(await remoteLeftovers()).toEqual([]);
  });

  it('honours delete in both directions; wp-config.php is never touched', async () => {
    const ctx = createTestContext();
    const themeRel = 'wp-content/themes/navette-test';
    let plan = await planSync(request(env, 'pull', { files: { paths: [themeRel], delete: true } }), deps(env), ctx);
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: `${themeRel}/local-only.txt`, action: 'delete' }));
    await executeSync(plan, ctx, deps(env));
    expect(existsSync(path.join(docroot, themeRel, 'local-only.txt'))).toBe(false);
    expect(await readFile(path.join(docroot, themeRel, 'remote-only.txt'), 'utf8')).toBe('y\n');

    await remote(`echo remote > ${REMOTE_DOCROOT}/${themeRel}/remote-extra.txt`);
    plan = await planSync(request(env, 'push', { files: { paths: [themeRel], delete: true } }), deps(env), ctx);
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: `${themeRel}/remote-extra.txt`, action: 'delete' }));
    const result = await executeSync(plan, ctx, deps(env));
    expect((await remote(`test -e ${REMOTE_DOCROOT}/${themeRel}/remote-extra.txt && echo yes || echo no`)).trim()).toBe('no');
    const dir = result.backups.find((b) => b.kind === 'remote-files')!.path!;
    expect(await readFile(path.join(dir, themeRel, 'remote-extra.txt'), 'utf8')).toBe('remote\n');
    expect((await remote(`test -e ${REMOTE_DOCROOT}/wp-config.php && echo yes`)).trim()).toBe('yes');
  });

  it('T122: remote names that are one file on this Mac: a default pull refuses with the groups, keep-newest pulls only the newest', async () => {
    const ctx = createTestContext();
    const up = 'wp-content/uploads/forms';
    const rdir = `${REMOTE_DOCROOT}/${up}`;
    const ldir = path.join(docroot, up);
    await rm(ldir, { recursive: true, force: true });
    await remote(
      `mkdir -p ${rdir} && printf 'newer report\\n' > ${rdir}/Report.pdf && printf 'older one\\n' > ${rdir}/report.pdf && echo plain > ${rdir}/plain.txt` +
        ` && touch -d @1700000500 ${rdir}/Report.pdf && touch -d @1700000100 ${rdir}/report.pdf`,
    );
    const pair = [`${up}/Report.pdf`, `${up}/report.pdf`];
    const folders = [
      { path: 'wp-content/uploads', groups: 1 },
      { path: up, groups: 1 },
    ];

    await expect(planSync(request(env, 'pull', { files: { paths: [up] } }), deps(env), ctx)).rejects.toMatchObject({
      code: 'SYNC_NAME_COLLISION',
      details: { paths: [pair], groups: [{ paths: pair, kind: 'files' }], folders, resolvable: true },
    });
    expect(existsSync(ldir)).toBe(false);

    const plan = await planSync(request(env, 'pull', { files: { paths: [up], collisions: 'keep-newest' } }), deps(env), ctx);
    const leftOut = { path: `${up}/report.pdf`, action: 'add', kind: 'file', reason: 'name-collision', kept: `${up}/Report.pdf` };
    expect(plan.files!.nameCollisions).toEqual({ groups: [{ paths: pair, kind: 'files', kept: `${up}/Report.pdf` }], folders });
    expect(plan.files!.skipped).toEqual([leftOut]);
    const planned = plan.files!.entries.map((e) => `${e.action} ${e.path}`);
    expect(planned).toEqual(expect.arrayContaining([`add ${up}/Report.pdf`, `add ${up}/plain.txt`]));
    expect(planned).not.toContain(`add ${up}/report.pdf`);
    expect(plan.warnings).toContain(`Left out ${up}/report.pdf: same name as ${up}/Report.pdf on this Mac, which is newer`);

    const result = await executeSync(plan, ctx, deps(env));
    expect((await readdir(ldir)).sort()).toEqual(['Report.pdf', 'plain.txt']);
    expect(await readFile(path.join(ldir, 'Report.pdf'), 'utf8')).toBe('newer report\n');
    expect(result.skipped).toEqual([leftOut]);
    expect((await readSyncHistory(dataDir, site.id))[0]).toMatchObject({ status: 'succeeded', direction: 'pull', skipped: [leftOut] });
    expect(await remoteLeftovers()).toEqual([]);

    await remote(`rm -rf ${rdir}`);
    await rm(ldir, { recursive: true, force: true });
  });

  it('T126: two remote folders that are one on this Mac refuse (kind folders, no parent folder); ignoring one spelling leaves the other out and the local folder untouched', async () => {
    const ctx = createTestContext();
    const up = 'wp-content/uploads/t126';
    const rdir = `${REMOTE_DOCROOT}/${up}`;
    const ldir = path.join(docroot, up);
    const ignoreFile = path.join(docroot, '.navette-ignore');
    const hadIgnoreFile = existsSync(ignoreFile);
    await rm(ldir, { recursive: true, force: true });
    await remote(`mkdir -p ${rdir}/Docs ${rdir}/docs && echo remote-Docs > ${rdir}/Docs/a.txt && echo remote-docs > ${rdir}/docs/a.txt && echo plain > ${rdir}/plain.txt`);
    await mkdir(path.join(ldir, 'Docs'), { recursive: true });
    await writeFile(path.join(ldir, 'Docs/a.txt'), 'local a\n');
    try {
      await expect(planSync(request(env, 'pull', { files: { paths: [up] } }), deps(env), ctx)).rejects.toMatchObject({
        code: 'SYNC_NAME_COLLISION',
        details: { groups: [{ paths: [`${up}/Docs`, `${up}/docs`], kind: 'folders' }], folders: [], resolvable: false },
      });
      expect(await addNavetteIgnorePath({ docroot }, `${up}/Docs/`)).toMatchObject({ added: true });
      const plan = await planSync(request(env, 'pull', { files: { paths: [up], delete: true } }), deps(env), ctx);
      expect(plan.files!.entries.filter((e) => e.kind !== 'dir').map((e) => `${e.action} ${e.path}`)).toEqual([`add ${up}/plain.txt`]);
      expect(ctx.lines).toContain(`[warn] ${up}/docs/ is the same name on this Mac as the excluded ${up}/Docs/: left out`);
      await executeSync(plan, ctx, deps(env));
      expect((await readdir(ldir)).sort()).toEqual(['Docs', 'plain.txt']);
      expect(await readdir(path.join(ldir, 'Docs'))).toEqual(['a.txt']);
      expect(await readFile(path.join(ldir, 'Docs/a.txt'), 'utf8')).toBe('local a\n');
      expect(await remoteLeftovers()).toEqual([]);
    } finally {
      if (hadIgnoreFile) await removeNavetteIgnorePath({ docroot }, `${up}/Docs/`);
      else await rm(ignoreFile, { force: true });
      await remote(`rm -rf ${rdir}`);
      await rm(ldir, { recursive: true, force: true });
    }
  });

  it('cancelling a push mid-file leaves no partial remote file', async () => {
    const big = path.join(docroot, 'wp-content/uploads/navette-big.bin');
    await mkdir(path.dirname(big), { recursive: true });
    await writeFile(big, randomBytes(32 * 1024 * 1024));
    const ctx = createTestContext();
    const plan = await planSync(request(env, 'push', { files: { paths: ['wp-content/uploads'] } }), deps(env), ctx);
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: 'wp-content/uploads/navette-big.bin', action: 'add' }));
    abortOnFirstBytes(ctx);
    await expect(executeSync(plan, ctx, deps(env))).rejects.toThrow();
    expect(await remoteTempFiles()).toBe('0');
    expect((await remote(`test -e ${REMOTE_DOCROOT}/wp-content/uploads/navette-big.bin && echo yes || echo no`)).trim()).toBe('no');
    expect((await readSyncHistory(dataDir, site.id, { limit: 1 }))[0]?.status).toBe('cancelled');
    await rm(big, { force: true });
  });

  it('cancelling a pull mid-file leaves no partial local file', async () => {
    await remote(`head -c 33554432 /dev/urandom > ${REMOTE_DOCROOT}/wp-content/uploads/navette-big-remote.bin`);
    const ctx = createTestContext();
    const plan = await planSync(request(env, 'pull', { files: { paths: ['wp-content/uploads'] } }), deps(env), ctx);
    abortOnFirstBytes(ctx);
    await expect(executeSync(plan, ctx, deps(env))).rejects.toThrow();
    const uploads = path.join(docroot, 'wp-content/uploads');
    expect((await readdir(uploads)).filter((n) => n.includes('navette-big-remote.bin'))).toEqual([]);
    expect((await readdir(uploads, { recursive: true })).filter((n) => String(n).includes('.navette-'))).toEqual([]);
    await remote(`rm -f ${REMOTE_DOCROOT}/wp-content/uploads/navette-big-remote.bin`);
  });

  it('cancelling while the DB bridge is deployed removes the bridge', async () => {
    for (const direction of ['pull', 'push'] as const) {
      const ctx = createTestContext();
      const plan = await planSync(request(env, direction, { db: { mode: 'full' } }), deps(env), ctx);
      let deployed = '';
      const cancelling = deps(env, {
        onBridgeDeployed: (p) => {
          deployed = p;
          ctx.abort();
        },
      });
      await expect(executeSync(plan, ctx, cancelling)).rejects.toThrow();
      expect(deployed).toMatch(/^\/public_html\/[a-z2-7]{32}\.php$/);
      expect(await remoteLeftovers()).toEqual([]);
    }
    expect((await remoteWp('option get home')).trim()).toBe(REMOTE_URL);
  });

  it('transport-level DB export streams a complete dump and removes the bridge', async () => {
    const ctx = createTestContext();
    const t = new SftpTransport(env, sftpOpts());
    const dest = path.join(dataDir, 'direct.sql.gz');
    // T89: the bridge's probe reports the database server (sftp-db: mariadb:11), as SELECT VERSION() does.
    const raw = (await remoteWp('db query "SELECT VERSION()" --skip-column-names')).trim();
    const version = /^\d+\.\d+\.\d+(?=-MariaDB)/.exec(raw)?.[0];
    expect(version, raw).toBeDefined();
    try {
      expect((await t.probe(ctx)).db).toEqual({ type: 'mariadb', version });
      const tables = await t.dbTables(ctx);
      expect(tables.map((x) => x.name)).toContain('wp_options');
      await timed('transport db export', () => t.dbExport(dest, ctx));
      expect(t.leftoverBridges).toEqual([]);
    } finally {
      await t.close();
    }
    expect(await inspectDumpFile(dest)).toMatchObject({ complete: true, hasCreateTable: true });
    expect(await remoteLeftovers()).toEqual([]);
    // every bridge of the suite was verified deleted, so none is left in the local record
    expect((JSON.parse(await readFile(path.join(dataDir, 'sftp_bridges.json'), 'utf8')) as { endpoints: object }).endpoints).toEqual({});
  });

  it('a bridge left behind by a crashed run is deleted at the next connection', async () => {
    const name = 'a'.repeat(32);
    const state = `.nvb-${'0'.repeat(32)}`;
    await remote(`echo '<?php http_response_code(410);' > ${REMOTE_DOCROOT}/${name}.php && touch ${REMOTE_DOCROOT}/${state}`);
    const journalFile = path.join(dataDir, 'crashed-run.json');
    const entry = { path: `${(env.host as SftpHost).root}/${name}.php`, stateFile: state, expires: 1, pid: 999_999, recordedAt: '' };
    await writeFile(journalFile, JSON.stringify({ version: 1, endpoints: { [sftpEndpointLabel(env.host as SftpHost)]: [entry] } }));
    const ctx = createTestContext();
    const t = new SftpTransport(env, sftpOpts({ bridgeJournalFile: journalFile }));
    try {
      await t.connect(ctx);
    } finally {
      await t.close();
    }
    expect(await remoteLeftovers()).toEqual([]);
    expect(ctx.lines.join('\n')).toMatch(/Deleted a DB bridge left behind by an earlier run/);
  });
});

describe.skipIf(!E2E)('SFTP connection test e2e (sftp-wp, read-only)', () => {
  let conn: Conn['sftpWp'];
  let host: SftpTestHost;
  let password: string;
  let dir: string;

  /** Every entry of the SFTP chroot (path, type, size, mtime, ctime, mode): any write on the remote changes it. */
  const remoteSnapshot = (): Promise<string> => remote(`find /home/sftpuser -printf '%p %y %s %T@ %C@ %m\\n' | sort`);

  beforeAll(async () => {
    conn = (JSON.parse(readFileSync(path.join(REMOTES, 'connection.json'), 'utf8')) as Conn).sftpWp;
    password = process.env.NAVETTE_SFTP_PASSWORD ?? conn.password;
    host = { type: 'sftp', host: conn.host, port: conn.port, user: conn.user, root: conn.root, publicUrl: conn.url };
    dir = await mkdtemp(path.join(tmpdir(), 'navette-sftp-conntest-e2e-'));
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('checks the WordPress root without changing the remote: pinned new, then known', async () => {
    const knownHostsFile = path.join(dir, 'known.json');
    const before = await remoteSnapshot();
    expect(before.split('\n').length).toBeGreaterThan(100);

    const first = await testSftpConnection(host, { knownHostsFile, protected: true, password });
    expect(first.hostKey.pinned).toBe('new');
    expect(first.hostKey.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(first.root).toEqual({ path: conn.root, exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] });
    const pins = JSON.parse(await readFile(knownHostsFile, 'utf8')) as { hosts: Record<string, { fingerprint: string }> };
    expect(pins.hosts[`[${conn.host}]:${conn.port}`]?.fingerprint).toBe(first.hostKey.fingerprint);

    const second = await testSftpConnection({ ...host, root: `${conn.root}/` }, { knownHostsFile, protected: false, password });
    expect(second).toEqual({ ...first, hostKey: { fingerprint: first.hostKey.fingerprint, pinned: 'known' } });

    expect(JSON.stringify([first, second])).not.toContain(password);
    expect(await remoteSnapshot()).toBe(before);
    expect(await remoteLeftovers()).toEqual([]);
    expect(await remoteTempFiles()).toBe('0');
  });

  it('a missing root is reported (exists: false), not thrown', async () => {
    const res = await testSftpConnection({ ...host, root: `${conn.root}/navette-missing-dir` }, { knownHostsFile: path.join(dir, 'missing.json'), protected: false, password });
    expect(res.root).toEqual({ path: `${conn.root}/navette-missing-dir`, exists: false, looksLikeWordPress: false, found: [] });
    expect(res.hostKey.pinned).toBe('new');
  });

  it('a wrong password gives SFTP_AUTH_FAILED (and is never echoed)', async () => {
    const wrong = `wrong-${randomBytes(8).toString('hex')}`;
    const err = await testSftpConnection(host, { knownHostsFile: path.join(dir, 'auth.json'), protected: false, password: wrong }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'SFTP_AUTH_FAILED' });
    expect(JSON.stringify(serializeError(err, { includeStack: true }))).not.toContain(wrong);
  });

  it('a tampered pin gives SFTP_HOSTKEY_MISMATCH with both fingerprints', async () => {
    const knownHostsFile = path.join(dir, 'tampered.json');
    const { hostKey } = await testSftpConnection(host, { knownHostsFile, protected: false, password });
    const pins = JSON.parse(await readFile(knownHostsFile, 'utf8')) as { hosts: Record<string, { fingerprint: string }> };
    const forged = `SHA256:${'A'.repeat(43)}`;
    pins.hosts[`[${conn.host}]:${conn.port}`]!.fingerprint = forged;
    await writeFile(knownHostsFile, JSON.stringify(pins));
    await expect(testSftpConnection(host, { knownHostsFile, protected: false, password })).rejects.toMatchObject({
      code: 'SFTP_HOSTKEY_MISMATCH',
      details: { host: conn.host, port: conn.port, expectedFingerprint: forged, actualFingerprint: hostKey.fingerprint },
    });
  });
});

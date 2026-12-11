/*
 * FTP transport e2e: ftp-wp (FTP/FTPS-only host, proftpd, chrooted, DB reached through the temporary
 * PHP bridge) <-> the SFTP suite's local stand-in (test/remotes/docker-compose.sftp-local.yml, port
 * 8084; e2e files run one at a time, and each suite resets it). Gated by NAVETTE_E2E=1; under it, a
 * connection.json without its `ftpWp` / `ftpStrict` entry (after the reset) FAILS the suite, never skips
 * it. Recreates only ftp-wp + ftp-db (and ftp-strict) first (reset-ftp.sh,
 * from this checkout or NAVETTE_REMOTES_DIR) unless NAVETTE_E2E_NO_RESET=1; tears the stand-in down
 * afterwards unless NAVETTE_E2E_KEEP=1. From a git worktree set NAVETTE_REMOTES_DIR=<main checkout>/test/remotes.
 * The last block runs against ftp-strict (FTPS requiring TLS session reuse on data connections,
 * connection.json `ftpStrict`): transfers only, nothing of its own to reset.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addNavetteIgnorePath,
  executeSync,
  FtpSession,
  FtpTransport,
  inspectDumpFile,
  pinFtpTlsCertificate,
  PLAIN_FTP_WARNING,
  planSync,
  readSyncHistory,
  removeNavetteIgnorePath,
  serializeError,
  SiteSchema,
  testFtpConnection,
} from '../../src/index.js';
import type { Environment, FtpHost, FtpSecurity, FtpTestHost, FtpTransportOptions, Site, SyncDeps, SyncRequest } from '../../src/index.js';
import { createTestContext } from '../helpers/fake-context.js';
import { withoutDataSessionOffer } from '../helpers/mini-ftp-server.js';
import { composeFile, localSiteFixture, resetLocalSite } from '../helpers/docker-local-target.js';
import type { DockerLocalTarget, LocalStandIn } from '../helpers/docker-local-target.js';

const run = promisify(execFile);
const E2E = process.env.NAVETTE_E2E === '1';
/** The running remotes (connection.json, shared compose file): NAVETTE_REMOTES_DIR or this checkout's test/remotes. */
const REMOTES = path.dirname(composeFile);
/** This checkout's test/remotes: the stand-in compose file. */
const OWN_REMOTES = path.resolve(import.meta.dirname, '../../../../test/remotes');
const RESET_SCRIPT = [path.join(OWN_REMOTES, 'reset-ftp.sh'), path.join(REMOTES, 'reset-ftp.sh')].find((p) => existsSync(p));
const SERVICE = 'ftp-wp';
const RUN_USER = 'ftpuser';
const REMOTE_DOCROOT = '/home/ftpuser/public_html'; // inside the container; FTP sees it as /public_html
const STAND_IN: LocalStandIn = {
  composeFile: path.join(OWN_REMOTES, 'docker-compose.sftp-local.yml'),
  docroot: path.join(OWN_REMOTES, '.sftp-local-site'),
  url: 'http://localhost:8084',
};
const LOCAL_URL = STAND_IN.url;
const docroot = STAND_IN.docroot;
/** Bridge files and their request-state files (`.nvb-<hex>` in the docroot, `nvb-<hex>` in temp dirs). */
const BRIDGE_RE = /^[a-z2-7]{32}\.php$|^\.?nvb-[a-f0-9]{32}$/;

interface FtpConn {
  kind: 'ftp';
  host: string;
  port: number;
  implicitPort: number;
  user: string;
  password: string;
  root: string;
  url: string;
  tlsFingerprint256: string;
  tlsSubjectCN: string;
}

function readConn(entry: 'ftpWp' | 'ftpStrict' = 'ftpWp'): FtpConn | undefined {
  try {
    return (JSON.parse(readFileSync(path.join(REMOTES, 'connection.json'), 'utf8')) as Record<string, FtpConn | undefined>)[entry];
  } catch {
    return undefined;
  }
}
/** A connection.json entry a suite needs: missing under NAVETTE_E2E=1 is a failure, not a skip. */
function requireConn(entry: 'ftpWp' | 'ftpStrict'): FtpConn {
  const conn = readConn(entry);
  if (!conn) throw new Error(`test/remotes connection.json has no "${entry}" entry: run test/remotes/reset-ftp.sh (or up.sh)`);
  return conn;
}

/** Run a command in ftp-wp as the site user (independent of the code under test). */
async function remote(cmd: string): Promise<string> {
  const { stdout } = await run('docker', ['compose', '-f', composeFile, 'exec', '-T', '-u', RUN_USER, SERVICE, 'bash', '-c', cmd], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}
const remoteWp = (args: string): Promise<string> => remote(`cd ${REMOTE_DOCROOT} && wp ${args}`);

async function remoteLeftovers(): Promise<string[]> {
  const out = await remote(`ls -A ${REMOTE_DOCROOT}; ls -A /tmp 2>/dev/null | grep '^nvb-' || true`);
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => BRIDGE_RE.test(l));
}
const remoteTempFiles = async (): Promise<string> => (await remote(`find ${REMOTE_DOCROOT} -name '.*.navette-*.tmp' | wc -l`)).trim();
/** Every entry of the FTP chroot (path, type, size, mtime, ctime, mode): any write on the remote changes it. */
const remoteSnapshot = (): Promise<string> => remote(`find /home/${RUN_USER} -printf '%p %y %s %T@ %C@ %m\\n' | sort`);

describe.skipIf(!E2E)('FTP transport e2e (ftp-wp <-> local stand-in)', () => {
  let conn: FtpConn;
  let site: Site;
  let env: Environment;
  let envProd: Environment;
  let local: DockerLocalTarget;
  let dataDir: string;
  let pinsFile: string;
  const timings: Record<string, number> = {};

  const ftpOpts = (extra: Partial<FtpTransportOptions> = {}): FtpTransportOptions => ({
    tlsPinsFile: pinsFile,
    bridgeJournalFile: path.join(dataDir, 'ftp_bridges.json'),
    mtimeRecordFile: path.join(dataDir, 'ftp_mtimes.json'),
    secretResolver: { resolve: () => Promise.resolve(conn.password) },
    ...extra,
  });
  const deps = (e: Environment, extra: Partial<FtpTransportOptions> = {}): SyncDeps => ({ site, env: e, local, dataDir, transportOptions: { ftp: ftpOpts(extra) } });
  const request = (e: Environment, direction: 'pull' | 'push', r: Partial<SyncRequest>): SyncRequest => ({ siteId: site.id, envId: e.id, direction, ...r });
  const timed = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    try {
      return await fn();
    } finally {
      timings[name] = Date.now() - t0;
    }
  };
  const hostOf = (over: Partial<FtpHost> = {}): FtpHost => ({
    type: 'ftp',
    host: conn.host,
    port: conn.port,
    user: conn.user,
    root: conn.root,
    secretRef: 'keychain:navette-e2e/ftpuser',
    publicUrl: conn.url,
    ...over,
  });
  const testHost = (over: Partial<FtpTestHost> = {}): FtpTestHost => {
    const { secretRef: _ignored, ...h } = hostOf();
    return { ...h, ...over };
  };

  beforeAll(async () => {
    if (process.env.NAVETTE_E2E_NO_RESET !== '1' && RESET_SCRIPT) {
      await timed('reset ftp remote', () => run(RESET_SCRIPT, { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, NAVETTE_REMOTES_DIR: REMOTES } }));
    }
    conn = requireConn('ftpWp');
    dataDir = await mkdtemp(path.join(tmpdir(), 'navette-ftp-e2e-'));
    pinsFile = path.join(dataDir, 'ftp_tls_pins.json');
    env = { id: 'env-ftp', name: 'staging', host: hostOf() };
    envProd = { ...env, id: 'env-ftp-prod', name: 'production' };
    site = SiteSchema.parse({ ...localSiteFixture(STAND_IN), environments: [env, envProd] });
    local = await timed('reset local stand-in', () => resetLocalSite(STAND_IN));
  });

  afterAll(async () => {
    console.log('ftp e2e timings (ms):', JSON.stringify(timings, null, 1));
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    if (process.env.NAVETTE_E2E_KEEP !== '1') {
      await run('docker', ['compose', '-f', STAND_IN.composeFile, 'down', '-v', '--remove-orphans'], { maxBuffer: 16 * 1024 * 1024 }).catch(() => undefined);
      await rm(docroot, { recursive: true, force: true });
    }
  });

  it('explicit FTPS: an unpinned certificate is untrusted (fingerprint as in connection.json); pinned, the read-only test passes', async () => {
    const before = await remoteSnapshot();
    expect(before.split('\n').length).toBeGreaterThan(100);
    const err = await testFtpConnection(testHost(), { tlsPinsFile: pinsFile, protected: false, password: conn.password }).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'FTP_TLS_UNTRUSTED',
      details: { host: conn.host, port: conn.port, fingerprint256: conn.tlsFingerprint256, subject: `CN=${conn.tlsSubjectCN}` },
    });
    expect(['self-signed', 'hostname-mismatch']).toContain((err as { details: { reason: string } }).details.reason);
    expect(existsSync(pinsFile)).toBe(false); // nothing pinned implicitly

    await pinFtpTlsCertificate(pinsFile, conn.host, conn.port, (err as { details: { fingerprint256: string } }).details.fingerprint256);
    const res = await timed('connection test (explicit)', () => testFtpConnection(testHost(), { tlsPinsFile: pinsFile, protected: true, password: conn.password }));
    expect(res.tls).toMatchObject({ security: 'ftps-explicit', trust: 'pinned', fingerprint256: conn.tlsFingerprint256, subject: `CN=${conn.tlsSubjectCN}` });
    expect(res.tls.protocol).toMatch(/^TLSv1\.[23]$/);
    expect(res.root).toEqual({ path: conn.root, exists: true, looksLikeWordPress: true, found: ['wp-config.php', 'wp-includes', 'wp-content'] });
    const missing = await testFtpConnection(testHost({ root: `${conn.root}/navette-missing-dir` }), { tlsPinsFile: pinsFile, protected: false, password: conn.password });
    expect(missing.root).toEqual({ path: `${conn.root}/navette-missing-dir`, exists: false, looksLikeWordPress: false, found: [] });
    expect(JSON.stringify([res, missing])).not.toContain(conn.password);
    expect(await remoteSnapshot()).toBe(before);
  });

  it('a wrong pin gives FTP_TLS_PIN_MISMATCH; a wrong password FTP_AUTH_FAILED (never echoed)', async () => {
    const wrongPins = path.join(dataDir, 'wrong-pins.json');
    const forged = Array.from({ length: 32 }, () => 'AB').join(':');
    await pinFtpTlsCertificate(wrongPins, conn.host, conn.port, forged);
    await expect(testFtpConnection(testHost(), { tlsPinsFile: wrongPins, protected: false, password: conn.password })).rejects.toMatchObject({
      code: 'FTP_TLS_PIN_MISMATCH',
      details: { host: conn.host, port: conn.port, expectedFingerprint256: forged, fingerprint256: conn.tlsFingerprint256 },
    });
    const wrong = 'wrong-ftp-password-e2e';
    const err = await testFtpConnection(testHost(), { tlsPinsFile: pinsFile, protected: false, password: wrong }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'FTP_AUTH_FAILED' });
    expect(JSON.stringify(serializeError(err, { includeStack: true }))).not.toContain(wrong);
  });

  it('implicit FTPS on the implicit port', async () => {
    await expect(testFtpConnection(testHost({ security: 'ftps-implicit', port: conn.implicitPort }), { tlsPinsFile: pinsFile, protected: false, password: conn.password })).rejects.toMatchObject({
      code: 'FTP_TLS_UNTRUSTED',
      details: { port: conn.implicitPort, fingerprint256: conn.tlsFingerprint256 },
    });
    await pinFtpTlsCertificate(pinsFile, conn.host, conn.implicitPort, conn.tlsFingerprint256);
    const res = await testFtpConnection(testHost({ security: 'ftps-implicit', port: conn.implicitPort }), { tlsPinsFile: pinsFile, protected: false, password: conn.password });
    expect(res.tls).toMatchObject({ security: 'ftps-implicit', trust: 'pinned' });
    expect(res.root.looksLikeWordPress).toBe(true);
    // A transfer over implicit FTPS (data connections included).
    const t = new FtpTransport({ ...env, host: hostOf({ security: 'ftps-implicit', port: conn.implicitPort }) }, ftpOpts());
    try {
      const plan = await t.planFiles({ direction: 'pull', localRoot: docroot, filters: [{ type: 'include', pattern: '/wp-content/' }, { type: 'include', pattern: '/wp-content/themes/***' }, { type: 'exclude', pattern: '*' }], delete: false }, createTestContext());
      expect(plan.changes.some((c) => c.path.startsWith('wp-content/themes/navette-test/'))).toBe(true);
    } finally {
      await t.close();
    }
  });

  it('plain FTP: refused without the opt-in, allowed with it (T120: protected environments too) with one warning per job', async () => {
    const plain = hostOf({ security: 'plain', allowInsecureFtp: true });
    const plainEnv: Environment = { ...env, id: 'env-ftp-plain', name: 'plain-staging', host: plain };
    const plainProd: Environment = { ...env, id: 'env-ftp-plain-prod', name: 'plain-live', protected: true, host: plain };
    const noOptIn: Environment = { ...env, id: 'env-ftp-plain-no-opt-in', name: 'plain-unconfirmed', host: hostOf({ security: 'plain' }) };
    // A host without the opt-in can't be saved (the schema refuses it): built by hand, as a bypass would.
    const plainSite: Site = { ...SiteSchema.parse({ ...site, environments: [...site.environments, plainEnv, plainProd] }), environments: [...site.environments, plainEnv, plainProd, noOptIn] };
    const plainDeps = (e: Environment): SyncDeps => ({ ...deps(e), site: plainSite });
    const req = (e: Environment): SyncRequest => ({ siteId: plainSite.id, envId: e.id, direction: 'pull', files: { paths: ['wp-content/themes'] } });

    await expect(planSync(req(noOptIn), plainDeps(noOptIn), createTestContext())).rejects.toMatchObject({ code: 'FTP_INSECURE' });
    for (const e of [plainEnv, plainProd]) {
      const ctx = createTestContext();
      const plan = await planSync(req(e), plainDeps(e), ctx);
      expect(plan.blockers).toEqual([]);
      expect(plan.transport.kind).toBe('ftp');
      expect(plan.securityWarnings).toEqual([{ code: 'PLAIN_FTP', message: PLAIN_FTP_WARNING }]);
      expect(plan.warnings).not.toContain(PLAIN_FTP_WARNING);
      expect(ctx.lines.filter((l) => l === `[warn] ${PLAIN_FTP_WARNING}`)).toHaveLength(1);
      expect(ctx.lines.join('\n')).not.toContain(conn.password);
    }
  });

  it('pulls files + DB over FTPS and the PHP bridge', async () => {
    const ctx = createTestContext();
    const plan = await timed('plan pull', () => planSync(request(env, 'pull', { files: { paths: [] }, db: { mode: 'full' } }), deps(env), ctx));
    expect(plan.blockers).toEqual([]);
    expect(plan.env.hostType).toBe('ftp');
    expect(plan.remote.url).toBe(conn.url);
    expect(plan.remote.absPath).toBe(REMOTE_DOCROOT);
    expect(plan.files!.counts.add).toBeGreaterThanOrEqual(4);
    expect(plan.files!.entries.some((e) => e.path === 'wp-content/themes/navette-test/style.css')).toBe(true);
    expect(plan.files!.entries.some((e) => e.path === 'wp-config.php')).toBe(false);
    expect(plan.db!.searchReplace).toContainEqual({ from: '//localhost:8085', to: '//localhost:8084', boundary: 'host' });
    expect(plan.db!.searchReplace).toContainEqual({ from: REMOTE_DOCROOT, to: '/var/www/html' });
    expect(await remoteLeftovers()).toEqual([]);

    const result = await timed('execute pull (files+db)', () => executeSync(plan, ctx, deps(env)));
    expect(result.verification.ok).toBe(true);
    expect(result.files!.counts.add).toBe(plan.files!.counts.add);
    expect(await (await fetch(`${LOCAL_URL}/`)).text()).toContain('FTP Remote Delta Post');
    const ser = JSON.parse((await local.wp(['option', 'get', 'navette_serialized', '--format=json'])).stdout) as unknown;
    expect(ser).toEqual({ url: LOCAL_URL, nested: { a: LOCAL_URL, b: [1, 2, LOCAL_URL] } });
    expect((await local.wp(['option', 'get', 'home'])).stdout.trim()).toBe(LOCAL_URL);
    expect((await local.wp(['option', 'get', 'navette_flavor'])).stdout.trim()).toBe('ftp');
    expect(existsSync(path.join(docroot, 'wp-content/themes/navette-test/index.php'))).toBe(true);
    expect(await remoteLeftovers()).toEqual([]);
    expect(ctx.lines.join('\n')).not.toContain(conn.password);
    expect((await readSyncHistory(dataDir, site.id))[0]).toMatchObject({ status: 'succeeded', direction: 'pull', envName: 'staging' });

    // exact mtimes: nothing left to pull
    const again = await planSync(request(env, 'pull', { files: { paths: [] } }), deps(env), createTestContext());
    expect(again.files!.counts).toMatchObject({ add: 0, update: 0, delete: 0 });
  });

  it('pushes local changes (files + DB) with search-replace and a pre-push backup; nothing left to push after', async () => {
    const ctx = createTestContext();
    await local.wp(['post', 'create', '--post_status=publish', '--post_title=Pushed Over FTP Post', `--post_content=See ${LOCAL_URL}/about/`]);
    const theme = path.join(docroot, 'wp-content/themes/navette-test');
    await writeFile(path.join(theme, 'pushed.txt'), 'pushed from local\n');
    await writeFile(path.join(theme, 'style.css'), '/*\nTheme Name: Navette Test\nVersion: 2.0\n*/\n');

    const plan = await planSync(request(env, 'push', { files: { paths: ['wp-content/themes'] }, db: { mode: 'full' } }), deps(env), ctx);
    expect(plan.requiresConfirmation).toBe(false);
    expect(plan.db!.searchReplace).toContainEqual({ from: '//localhost:8084', to: '//localhost:8085', boundary: 'host' });
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: 'wp-content/themes/navette-test/pushed.txt', action: 'add' }));
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: 'wp-content/themes/navette-test/style.css', action: 'update' }));

    const result = await timed('execute push (themes+db)', () => executeSync(plan, ctx, deps(env, { importChunkBytes: 16 * 1024 })));
    expect(result.verification.ok).toBe(true);
    expect(await (await fetch(`${conn.url}/`)).text()).toContain('Pushed Over FTP Post');
    expect((await remoteWp('option get home')).trim()).toBe(conn.url);
    expect((await remoteWp('option get siteurl')).trim()).toBe(conn.url);
    expect(JSON.parse(await remoteWp('option get navette_serialized --format=json')) as unknown).toEqual({ url: conn.url, nested: { a: conn.url, b: [1, 2, conn.url] } });
    expect(await remoteWp('post list --title="Pushed Over FTP Post" --field=post_content')).toContain(`${conn.url}/about/`);
    expect(await remote(`cat ${REMOTE_DOCROOT}/wp-content/themes/navette-test/pushed.txt`)).toBe('pushed from local\n');

    const dbBackup = result.backups.find((b) => b.kind === 'remote-db')!;
    expect(await inspectDumpFile(dbBackup.path!)).toMatchObject({ complete: true, hasCreateTable: true });
    const filesBackup = result.backups.find((b) => b.kind === 'remote-files')!;
    expect(await readFile(path.join(filesBackup.path!, 'wp-content/themes/navette-test/style.css'), 'utf8')).toContain('Version: 1.0');

    expect(await remoteLeftovers()).toEqual([]);
    expect(await remoteTempFiles()).toBe('0');
    const again = await planSync(request(env, 'push', { files: { paths: ['wp-content/themes'] } }), deps(env), createTestContext());
    expect(again.files!.counts).toMatchObject({ add: 0, update: 0, delete: 0 });
  });

  it('honours delete in both directions; wp-config.php is never touched', async () => {
    const ctx = createTestContext();
    const themeRel = 'wp-content/themes/navette-test';
    await writeFile(path.join(docroot, themeRel, 'local-only.txt'), 'x');
    await remote(`echo remote > ${REMOTE_DOCROOT}/${themeRel}/remote-extra.txt`);
    let plan = await planSync(request(env, 'push', { files: { paths: [themeRel], delete: true } }), deps(env), ctx);
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: `${themeRel}/remote-extra.txt`, action: 'delete' }));
    await executeSync(plan, ctx, deps(env));
    expect((await remote(`test -e ${REMOTE_DOCROOT}/${themeRel}/remote-extra.txt && echo yes || echo no`)).trim()).toBe('no');
    expect(await remote(`cat ${REMOTE_DOCROOT}/${themeRel}/local-only.txt`)).toBe('x');

    await remote(`rm ${REMOTE_DOCROOT}/${themeRel}/local-only.txt`);
    plan = await planSync(request(env, 'pull', { files: { paths: [themeRel], delete: true } }), deps(env), ctx);
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: `${themeRel}/local-only.txt`, action: 'delete' }));
    await executeSync(plan, ctx, deps(env));
    expect(existsSync(path.join(docroot, themeRel, 'local-only.txt'))).toBe(false);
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

  it('cancelling while the DB bridge is deployed removes the bridge', async () => {
    for (const direction of ['pull', 'push'] as const) {
      const ctx = createTestContext();
      const plan = await planSync(request(env, direction, { db: { mode: 'full' } }), deps(env), ctx);
      let deployed = '';
      await expect(
        executeSync(
          plan,
          ctx,
          deps(env, {
            onBridgeDeployed: (p) => {
              deployed = p;
              ctx.abort();
            },
          }),
        ),
      ).rejects.toThrow();
      expect(deployed).toMatch(/^\/public_html\/[a-z2-7]{32}\.php$/);
      expect(await remoteLeftovers()).toEqual([]);
    }
    expect((await remoteWp('option get home')).trim()).toBe(conn.url);
    // every bridge of the suite was verified deleted, so none is left in the local record
    expect((JSON.parse(await readFile(path.join(dataDir, 'ftp_bridges.json'), 'utf8')) as { endpoints: object }).endpoints).toEqual({});
  });

  it('T120: a protected environment on plain FTP with the opt-in pulls and pushes (files + DB); typed confirmation and backups as with FTPS, the warning in every job and on plan, result and history', async () => {
    const PLAIN = [{ code: 'PLAIN_FTP', message: PLAIN_FTP_WARNING }];
    const themeRel = 'wp-content/themes/navette-test';
    const plainProd: Environment = { ...env, id: 'env-ftp-plain-live', name: 'plain-live', protected: true, host: hostOf({ security: 'plain', allowInsecureFtp: true }) };
    const plainSite = SiteSchema.parse({ ...site, environments: [...site.environments, plainProd] });
    const plainDeps = (extra: Partial<FtpTransportOptions> = {}): SyncDeps => ({ ...deps(plainProd, extra), site: plainSite, env: plainProd });
    const req = (direction: 'pull' | 'push'): SyncRequest => ({ siteId: plainSite.id, envId: plainProd.id, direction, files: { paths: [themeRel] }, db: { mode: 'full' } });
    const warnCount = (lines: readonly string[]): number => lines.filter((l) => l === `[warn] ${PLAIN_FTP_WARNING}`).length;
    const historyBefore = (await readSyncHistory(dataDir, site.id)).length;

    // Pull: a file only the server has comes down, over plain FTP.
    await remote(`echo 'plain ftp v1' > ${REMOTE_DOCROOT}/${themeRel}/plain-ftp.txt`);
    const pullPlanCtx = createTestContext();
    const pullPlan = await planSync(req('pull'), plainDeps(), pullPlanCtx);
    expect(pullPlan.blockers).toEqual([]);
    expect(pullPlan.env).toMatchObject({ hostType: 'ftp', protected: true });
    expect(pullPlan.transport.label).toMatch(/^ftp:\/\//);
    expect(pullPlan.securityWarnings).toEqual(PLAIN);
    expect(pullPlan.warnings).not.toContain(PLAIN_FTP_WARNING);
    expect(pullPlan.files!.entries).toContainEqual(expect.objectContaining({ path: `${themeRel}/plain-ftp.txt`, action: 'add' }));
    expect(warnCount(pullPlanCtx.lines)).toBe(1);
    const pullCtx = createTestContext();
    const pulled = await timed('execute pull (plain FTP, protected)', () => executeSync(pullPlan, pullCtx, plainDeps()));
    expect(pulled.verification.ok).toBe(true);
    expect(pulled.securityWarnings).toEqual(PLAIN);
    expect(pulled.backups.map((b) => b.kind)).toContain('local-db-snapshot');
    expect(await readFile(path.join(docroot, themeRel, 'plain-ftp.txt'), 'utf8')).toBe('plain ftp v1\n');
    expect(warnCount(pullCtx.lines)).toBe(1);

    // Push: still needs the typed phrase; the remote DB and the overwritten file are backed up first.
    await writeFile(path.join(docroot, themeRel, 'plain-ftp.txt'), 'plain ftp v2\n');
    const pushPlanCtx = createTestContext();
    const pushPlan = await planSync(req('push'), plainDeps(), pushPlanCtx);
    expect(pushPlan.blockers).toEqual([]);
    expect(pushPlan.requiresConfirmation).toBe(true);
    expect(pushPlan.confirmationPhrase).toBe(plainSite.slug);
    expect(pushPlan.securityWarnings).toEqual(PLAIN);
    expect(pushPlan.files!.entries).toContainEqual(expect.objectContaining({ path: `${themeRel}/plain-ftp.txt`, action: 'update' }));
    expect(warnCount(pushPlanCtx.lines)).toBe(1);
    const refusedCtx = createTestContext();
    await expect(executeSync(pushPlan, refusedCtx, plainDeps())).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_REQUIRED' });
    expect(warnCount(refusedCtx.lines)).toBe(1);
    expect(await remote(`cat ${REMOTE_DOCROOT}/${themeRel}/plain-ftp.txt`)).toBe('plain ftp v1\n');

    const pushCtx = createTestContext();
    const pushed = await timed('execute push (plain FTP, protected)', () => executeSync(pushPlan, pushCtx, { ...plainDeps(), confirmation: plainSite.slug }));
    expect(pushed.verification.ok).toBe(true);
    expect(pushed.securityWarnings).toEqual(PLAIN);
    expect(pushed.warnings).not.toContain(PLAIN_FTP_WARNING);
    expect(await remote(`cat ${REMOTE_DOCROOT}/${themeRel}/plain-ftp.txt`)).toBe('plain ftp v2\n');
    const dbBackup = pushed.backups.find((b) => b.kind === 'remote-db')!;
    expect(await inspectDumpFile(dbBackup.path!)).toMatchObject({ complete: true, hasCreateTable: true });
    const filesBackup = pushed.backups.find((b) => b.kind === 'remote-files')!;
    expect(await readFile(path.join(filesBackup.path!, themeRel, 'plain-ftp.txt'), 'utf8')).toBe('plain ftp v1\n');
    expect(warnCount(pushCtx.lines)).toBe(1);
    expect([pullPlanCtx, pullCtx, pushPlanCtx, pushCtx].flatMap((c) => c.lines).join('\n')).not.toContain(conn.password);

    // History: both syncs carry the structured warning.
    const history = await readSyncHistory(dataDir, site.id);
    const entries = history.slice(0, history.length - historyBefore);
    expect(entries.map((e) => [e.direction, e.status, e.envName, e.securityWarnings])).toEqual([
      ['push', 'succeeded', 'plain-live', PLAIN],
      ['pull', 'succeeded', 'plain-live', PLAIN],
    ]);
    expect(await remoteLeftovers()).toEqual([]);
    await remote(`rm -f ${REMOTE_DOCROOT}/${themeRel}/plain-ftp.txt`);
  });
});

describe.skipIf(!E2E)('FTPS requiring TLS session reuse (ftp-strict)', () => {
  let strict: FtpConn;
  let dir: string;
  let tlsPinsFile: string;
  const STRICT_DOCROOT = '/home/ftpuser/public_html'; // inside the container; FTP sees it as /public_html

  /** Run a command in ftp-strict as the FTP user (independent of the code under test). */
  async function strictRemote(cmd: string): Promise<string> {
    const { stdout } = await run('docker', ['compose', '-f', composeFile, 'exec', '-T', '-u', RUN_USER, 'ftp-strict', 'bash', '-c', cmd]);
    return stdout;
  }

  async function drain(it: AsyncIterable<Buffer>): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of it) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  }

  const open = (security: FtpSecurity, port: number): Promise<FtpSession> =>
    FtpSession.open({ host: strict.host, port, username: strict.user, password: strict.password, security, tlsPinsFile });

  beforeAll(async () => {
    strict = requireConn('ftpStrict');
    dir = await mkdtemp(path.join(tmpdir(), 'navette-ftp-strict-e2e-'));
    tlsPinsFile = path.join(dir, 'ftp_tls_pins.json');
    await pinFtpTlsCertificate(tlsPinsFile, strict.host, strict.port, strict.tlsFingerprint256);
    await pinFtpTlsCertificate(tlsPinsFile, strict.host, strict.implicitPort, strict.tlsFingerprint256);
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it.each(['ftps-explicit', 'ftps-implicit'] as const)('%s: listings, an upload and downloads succeed (every data connection resumes the control session)', async (security) => {
    const session = await open(security, security === 'ftps-explicit' ? strict.port : strict.implicitPort);
    const name = `navette-strict-${security}-${process.pid}.txt`;
    const file = `${strict.root}/${name}`;
    try {
      expect(session.tls.protocol).toBe('TLSv1.3');
      expect((await session.list(strict.root)).map((e) => e.name)).toContain('wp-load.php');
      await session.upload(file, [Buffer.from(`uploaded over ${security}\n`)]);
      expect(await strictRemote(`cat ${STRICT_DOCROOT}/${name}`)).toBe(`uploaded over ${security}\n`);
      expect(await drain(session.download(file))).toBe(`uploaded over ${security}\n`);
      expect((await session.list(strict.root)).map((e) => e.name)).toContain(name);
      expect(await drain(session.download(`${strict.root}/wp-load.php`))).toBe(await strictRemote(`cat ${STRICT_DOCROOT}/wp-load.php`));
      expect(await session.unlinkMaybe(file)).toBe(true);
    } finally {
      await session.end();
    }
  });

  it('a data connection that does not resume the session is refused by the server: FTP_TLS_SESSION_REUSE, the session stays usable', async () => {
    const session = await open('ftps-explicit', strict.port);
    try {
      const restore = withoutDataSessionOffer();
      let err: unknown;
      try {
        err = await session.list(strict.root).catch((e: unknown) => e);
      } finally {
        restore();
      }
      expect(err).toMatchObject({
        code: 'FTP_TLS_SESSION_REUSE',
        message: `${strict.user}@${strict.host}:${strict.port}: the server requires TLS session reuse on data connections, which this connection could not provide`,
        details: { reply: '425 Unable to build data connection: Operation not permitted' },
      });
      expect(session.alive).toBe(true);
      expect((await session.list(strict.root)).map((e) => e.name)).toContain('wp-load.php');
    } finally {
      await session.end();
    }
  });
});

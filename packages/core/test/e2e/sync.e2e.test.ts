/*
 * Sync engine e2e against test/remotes (ssh-wp = fake WP Engine / SSH host, local-wp = local site).
 * Gated by NAVETTE_E2E=1. Resets the fake remotes first (./reset.sh) unless NAVETTE_E2E_NO_RESET=1.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeSync, inspectDumpFile, planSync, readSyncHistory, SiteSchema, SshTransport, SyncSession } from '../../src/index.js';
import type { Environment, Site, SyncDeps, SyncPlan, SyncRequest } from '../../src/index.js';
import { createTestContext } from '../helpers/fake-context.js';
import { composeFile, localDocroot, localSiteFixture, resetLocalSite } from '../helpers/docker-local-target.js';
import type { DockerLocalTarget } from '../helpers/docker-local-target.js';

const run = promisify(execFile);
const E2E = process.env.NAVETTE_E2E === '1';
const REMOTES = path.dirname(composeFile);
const REMOTE_ROOT = '/sites/testsite';
const REMOTE_URL = 'http://localhost:8081';
const LOCAL_URL = 'http://localhost:8083';

interface Conn {
  sshWp: { host: string; port: number; user: string; keyPath: string; root: string; url: string };
}

/** Run a command in ssh-wp as the site user (independent of the code under test). */
async function remote(cmd: string): Promise<string> {
  const { stdout } = await run('docker', ['compose', '-f', composeFile, 'exec', '-T', '-u', 'testsite', 'ssh-wp', 'bash', '-c', cmd], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}
const remoteWp = (args: string): Promise<string> => remote(`cd ${REMOTE_ROOT} && wp ${args}`);

async function remoteState(): Promise<string> {
  const files = await remote(`cd ${REMOTE_ROOT} && find . -type f ! -path './_wpeprivate/*' -print0 | sort -z | xargs -0 md5sum | md5sum`);
  const tables = (await remoteWp('db tables --all-tables-with-prefix')).trim().split('\n').join(',');
  const db = await remoteWp(`db query "CHECKSUM TABLE ${tables}" --skip-column-names`);
  return files + db;
}

async function localFilesHash(dir: string): Promise<string> {
  const h = createHash('sha256');
  const walk = async (d: string): Promise<void> => {
    const entries = (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) h.update(p).update(await readFile(p));
    }
  };
  await walk(dir);
  return h.digest('hex');
}

async function localState(target: DockerLocalTarget): Promise<string> {
  const tables = (await target.wp(['db', 'tables', '--all-tables-with-prefix'])).stdout.trim().split('\n').join(',');
  const db = (await target.wp(['db', 'query', `CHECKSUM TABLE ${tables}`, '--skip-column-names'])).stdout;
  return (await localFilesHash(localDocroot)) + db;
}

async function processesUsing(marker: string): Promise<string[]> {
  try {
    const { stdout } = await run('pgrep', ['-fl', marker]);
    return stdout.trim().split('\n').filter(Boolean);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
}

describe.skipIf(!E2E)('sync engine e2e (ssh-wp <-> local-wp)', () => {
  let site: Site;
  let envWpe: Environment;
  let envSsh: Environment;
  let envProd: Environment;
  let local: DockerLocalTarget;
  let dataDir: string;
  let controlDir: string;
  const timings: Record<string, number> = {};

  const deps = (env: Environment, extra: Partial<SyncDeps> = {}): SyncDeps => ({
    site,
    env,
    local,
    dataDir,
    transportOptions: { ssh: { controlDir, tmpDir: path.join(dataDir, 'scratch') } },
    ...extra,
  });
  const request = (env: Environment, direction: 'pull' | 'push', r: Partial<SyncRequest>): SyncRequest => ({
    siteId: site.id,
    envId: env.id,
    direction,
    ...r,
  });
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
      await timed('reset remotes', () => run(path.join(REMOTES, 'reset.sh'), { maxBuffer: 64 * 1024 * 1024 }));
    }
    const conn = JSON.parse(readFileSync(path.join(REMOTES, 'connection.json'), 'utf8')) as Conn;
    const ssh = {
      identityFile: conn.sshWp.keyPath,
      options: { IdentityAgent: 'none', StrictHostKeyChecking: 'no', UserKnownHostsFile: '/dev/null' },
    };
    envWpe = {
      id: 'env-wpe',
      name: 'staging',
      url: REMOTE_URL,
      host: { type: 'wpengine', install: 'testsite', gateway: { host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user }, ssh },
    };
    envSsh = {
      id: 'env-ssh',
      name: 'development',
      host: { type: 'ssh', host: conn.sshWp.host, port: conn.sshWp.port, user: conn.sshWp.user, root: conn.sshWp.root, ssh },
    };
    envProd = { ...envWpe, id: 'env-prod', name: 'production' };
    site = SiteSchema.parse({ ...localSiteFixture(), environments: [envWpe, envSsh, envProd] });
    dataDir = await mkdtemp(path.join(tmpdir(), 'navette-sync-e2e-'));
    controlDir = await mkdtemp(path.join(tmpdir(), 'nvcm-'));
    local = await timed('reset local', () => resetLocalSite());
  });

  afterAll(async () => {
    console.log('e2e timings (ms):', JSON.stringify(timings, null, 1));
    await rm(dataDir, { recursive: true, force: true });
    await rm(controlDir, { recursive: true, force: true });
  });

  it('pulls files + DB through the wpengine host type (gateway override)', async () => {
    const ctx = createTestContext();
    // Look-alike hosts next to the real one, in a serialized option: host-boundary search-replace (T2).
    const lookalike = {
      real: `${REMOTE_URL}/x`,
      json: 'http:\\/\\/localhost:8081\\/j',
      alike: ['http://localhost:80812/x', '//localhost:8081.nip.io/y', 'http://localhost:8081-old/z'],
    };
    await remoteWp(`option update navette_lookalike '${JSON.stringify(lookalike)}' --format=json`);
    const plan = await timed('plan pull wpe', () =>
      planSync(request(envWpe, 'pull', { files: { paths: [] }, db: { mode: 'full' } }), deps(envWpe), ctx),
    );
    expect(plan.blockers).toEqual([]);
    expect(plan.remote.root).toBe(REMOTE_ROOT);
    expect(plan.remote.url).toBe(REMOTE_URL);
    expect(plan.local.url).toBe(LOCAL_URL);
    // WP core is identical on both sides (same image, same mtimes): only theme + uploads differ.
    expect(plan.files!.counts.add).toBeGreaterThanOrEqual(4);
    expect(plan.files!.counts.delete).toBe(0);
    expect(plan.files!.entries.some((e) => e.path === 'wp-content/themes/navette-test/style.css')).toBe(true);
    expect(plan.files!.entries.some((e) => e.path === 'wp-config.php')).toBe(false);
    expect(plan.db!.searchReplace).toContainEqual({ from: '//localhost:8081', to: '//localhost:8083', boundary: 'host' });
    expect(plan.db!.searchReplace).toContainEqual({ from: REMOTE_ROOT, to: '/var/www/html' });
    expect(plan.requiresConfirmation).toBe(false);
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan); // serializable

    const wpConfigBefore = await readFile(path.join(localDocroot, 'wp-config.php'), 'utf8');
    const result = await timed('execute pull wpe (files+db)', () => executeSync(plan, ctx, deps(envWpe)));
    expect(result.verification.ok).toBe(true);
    expect(result.backups.map((b) => b.kind)).toContain('local-db-snapshot');
    expect(result.files!.counts.add).toBe(plan.files!.counts.add);

    const html = await (await fetch(`${LOCAL_URL}/`)).text();
    expect(html).toContain('SSH Remote Alpha Post');
    const ser = JSON.parse((await local.wp(['option', 'get', 'navette_serialized', '--format=json'])).stdout) as {
      url: string;
      nested: { a: string; b: unknown[] };
    };
    expect(ser.url).toBe(LOCAL_URL);
    expect(ser.nested.a).toBe(LOCAL_URL);
    expect(ser.nested.b[2]).toBe(LOCAL_URL);
    const alike = JSON.parse((await local.wp(['option', 'get', 'navette_lookalike', '--format=json'])).stdout) as typeof lookalike;
    expect(alike).toEqual({ real: `${LOCAL_URL}/x`, json: 'http:\\/\\/localhost:8083\\/j', alike: lookalike.alike });
    const markers = await local.wp(['db', 'query', "SELECT COUNT(*) FROM wp_options WHERE LOCATE('__NAVETTE_SR_', option_value) > 0", '--skip-column-names']);
    expect(markers.stdout.trim()).toBe('0');
    expect((await local.wp(['option', 'get', 'home'])).stdout.trim()).toBe(LOCAL_URL);
    expect((await local.wp(['option', 'get', 'siteurl'])).stdout.trim()).toBe(LOCAL_URL);
    expect(await readFile(path.join(localDocroot, 'wp-config.php'), 'utf8')).toBe(wpConfigBefore);
    expect(existsSync(path.join(localDocroot, 'wp-content/themes/navette-test/style.css'))).toBe(true);

    const history = await readSyncHistory(dataDir, site.id);
    expect(history[0]).toMatchObject({ status: 'succeeded', direction: 'pull', envName: 'staging' });
    expect(await processesUsing(controlDir)).toEqual([]);
    expect(await readdir(controlDir)).toEqual([]);
  });

  it('pulls selected paths + DB through the ssh host type', async () => {
    local = await resetLocalSite();
    const ctx = createTestContext();
    const plan = await planSync(
      request(envSsh, 'pull', { files: { paths: ['wp-content/themes/navette-test'] }, db: { mode: 'full' } }),
      deps(envSsh),
      ctx,
    );
    expect(plan.files!.entries.every((e) => e.path.startsWith('wp-content/'))).toBe(true);
    expect(plan.files!.counts.add).toBe(3);
    const result = await timed('execute pull ssh (theme+db)', () => executeSync(plan, ctx, deps(envSsh)));
    expect(result.verification.ok).toBe(true);
    expect(await (await fetch(`${LOCAL_URL}/`)).text()).toContain('SSH Remote Alpha Post');
    expect(existsSync(path.join(localDocroot, 'wp-content/themes/navette-test/index.php'))).toBe(true);
    expect(result.files!.counts).toMatchObject({ add: 3, update: 0, delete: 0 });
  });

  it('a full DB pull drops local tables with the site prefix that the remote lacks; tables mode leaves them', async () => {
    const localTablesNow = async (): Promise<string[]> => (await local.wp(['db', 'tables', '--all-tables'])).stdout.trim().split('\n');
    await local.wp(['db', 'query', 'CREATE TABLE wp_navette_stale (id int); CREATE TABLE legacy_navette_keep (id int);']);
    const ctx = createTestContext();
    const plan = await planSync(request(envSsh, 'pull', { db: { mode: 'full' } }), deps(envSsh), ctx);
    expect(plan.blockers).toEqual([]);
    expect(plan.db).toMatchObject({ dropLocalTables: ['wp_navette_stale'], keptLocalTables: ['legacy_navette_keep'] });
    expect(plan.warnings.join('\n')).toMatch(/will be DROPPED \(snapshot kept\): wp_navette_stale/);
    const result = await timed('execute full DB pull with a stale table', () => executeSync(plan, ctx, deps(envSsh)));
    expect(result.verification.ok).toBe(true);
    expect(result.db!.droppedTables).toEqual(['wp_navette_stale']);
    let tables = await localTablesNow();
    expect(tables).not.toContain('wp_navette_stale');
    expect(tables).toContain('legacy_navette_keep');
    expect(tables.filter((t) => t.startsWith('wp_')).sort()).toEqual(
      (await remoteWp('db tables --all-tables-with-prefix')).trim().split('\n').sort(),
    );

    // tables mode: import only, other local tables untouched
    await local.wp(['db', 'query', 'CREATE TABLE wp_navette_stale (id int)']);
    const plan2 = await planSync(request(envSsh, 'pull', { db: { mode: 'tables', include: ['wp_options'] } }), deps(envSsh), ctx);
    expect(plan2.db!.dropLocalTables).toBeUndefined();
    await executeSync(plan2, ctx, deps(envSsh));
    tables = await localTablesNow();
    expect(tables).toContain('wp_navette_stale');
    await local.wp(['db', 'query', 'DROP TABLE wp_navette_stale, legacy_navette_keep']);
  });

  it('pushes local changes (files + DB) back with a pre-push backup', async () => {
    const ctx = createTestContext();
    // Local is a copy of the remote (previous test). Make local changes.
    await local.wp(['post', 'create', '--post_status=publish', '--post_title=Pushed From Local Post', `--post_content=See ${LOCAL_URL}/about/`]);
    const theme = path.join(localDocroot, 'wp-content/themes/navette-test');
    await writeFile(path.join(theme, 'pushed.txt'), 'pushed from local\n');
    await writeFile(path.join(theme, 'style.css'), '/*\nTheme Name: Navette Test\nVersion: 2.0\n*/\n');

    const plan = await planSync(request(envSsh, 'push', { files: { paths: ['wp-content/themes'] }, db: { mode: 'full' } }), deps(envSsh), ctx);
    expect(plan.requiresConfirmation).toBe(false);
    expect(plan.db!.searchReplace).toContainEqual({ from: '//localhost:8083', to: '//localhost:8081', boundary: 'host' });
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: 'wp-content/themes/navette-test/pushed.txt', action: 'add' }));
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: 'wp-content/themes/navette-test/style.css', action: 'update' }));

    const result = await timed('execute push ssh (themes+db)', () => executeSync(plan, ctx, deps(envSsh)));
    expect(result.verification.ok).toBe(true);

    const html = await (await fetch(`${REMOTE_URL}/`)).text();
    expect(html).toContain('Pushed From Local Post');
    expect((await remoteWp('option get home')).trim()).toBe(REMOTE_URL);
    expect((await remoteWp('option get siteurl')).trim()).toBe(REMOTE_URL);
    const ser = JSON.parse(await remoteWp('option get navette_serialized --format=json')) as { url: string; nested: { b: unknown[] } };
    expect(ser.url).toBe(REMOTE_URL);
    expect(ser.nested.b[2]).toBe(REMOTE_URL);
    const content = await remoteWp('post list --title="Pushed From Local Post" --field=post_content');
    expect(content).toContain(`${REMOTE_URL}/about/`);
    expect(await remote(`cat ${REMOTE_ROOT}/wp-content/themes/navette-test/pushed.txt`)).toBe('pushed from local\n');

    const dbBackup = result.backups.find((b) => b.kind === 'remote-db')!;
    expect(dbBackup.path).toMatch(/-development-pre-push\.sql\.gz$/);
    const info = await inspectDumpFile(dbBackup.path!);
    expect(info).toMatchObject({ complete: true, hasCreateTable: true });
    const filesBackup = result.backups.find((b) => b.kind === 'remote-files')!;
    expect(await readFile(path.join(filesBackup.path!, 'wp-content/themes/navette-test/style.css'), 'utf8')).toContain('Theme Name: Navette Test');
    // no remote temp files left
    expect((await remote(`ls -A /home/testsite/.navette-tmp 2>/dev/null || true`)).trim()).toBe('');
  });

  it('dry runs change nothing on either side', async () => {
    const ctx = createTestContext();
    await writeFile(path.join(localDocroot, 'wp-content/themes/navette-test/local-only.txt'), 'x');
    await remote(`echo y > ${REMOTE_ROOT}/wp-content/themes/navette-test/remote-only.txt`);
    const beforeRemote = await remoteState();
    const beforeLocal = await localState(local);
    for (const direction of ['pull', 'push'] as const) {
      for (const env of [envSsh, envProd]) {
        const plan = await planSync(
          request(env, direction, { files: { paths: [], delete: true }, db: { mode: 'full' }, dryRun: true }),
          deps(env),
          ctx,
        );
        expect(plan.files!.counts.delete).toBeGreaterThan(0);
        await expect(executeSync(plan, ctx, deps(env))).rejects.toMatchObject({ code: 'SYNC_DRY_RUN' });
      }
    }
    expect(await remoteState()).toBe(beforeRemote);
    expect(await localState(local)).toBe(beforeLocal);
  });

  it('refuses a push to a protected environment without the exact phrase', async () => {
    const ctx = createTestContext();
    const plan = await planSync(request(envProd, 'push', { db: { mode: 'full' } }), deps(envProd), ctx);
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.confirmationPhrase).toBe('testsite');
    const before = await remoteState();
    await expect(executeSync(plan, ctx, deps(envProd))).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_REQUIRED' });
    await expect(executeSync(plan, ctx, { ...deps(envProd), confirmation: 'production' })).rejects.toMatchObject({
      code: 'SYNC_CONFIRMATION_MISMATCH',
    });
    // A tampered plan cannot lower the protection.
    const tampered: SyncPlan = { ...plan, requiresConfirmation: false };
    await expect(executeSync(tampered, ctx, deps(envProd))).rejects.toMatchObject({ code: 'SYNC_CONFIRMATION_REQUIRED' });
    expect(await remoteState()).toBe(before);
  });

  it('honours --delete in both directions and backs up what it deletes', async () => {
    const ctx = createTestContext();
    const themeRel = 'wp-content/themes/navette-test';
    // pull without delete keeps local-only files
    let plan = await planSync(request(envSsh, 'pull', { files: { paths: [themeRel] } }), deps(envSsh), ctx);
    expect(plan.files!.counts.delete).toBe(0);
    await executeSync(plan, ctx, deps(envSsh));
    expect(existsSync(path.join(localDocroot, themeRel, 'local-only.txt'))).toBe(true);
    expect(existsSync(path.join(localDocroot, themeRel, 'remote-only.txt'))).toBe(true);

    // pull with delete removes them and keeps a tar.gz backup
    await writeFile(path.join(localDocroot, themeRel, 'local-only.txt'), 'local only');
    plan = await planSync(request(envSsh, 'pull', { files: { paths: [themeRel], delete: true } }), deps(envSsh), ctx);
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: `${themeRel}/local-only.txt`, action: 'delete' }));
    let result = await executeSync(plan, ctx, deps(envSsh));
    expect(existsSync(path.join(localDocroot, themeRel, 'local-only.txt'))).toBe(false);
    const tarball = result.backups.find((b) => b.kind === 'local-files')!.path!;
    const { stdout: listing } = await run('tar', ['-tzf', tarball]);
    expect(listing).toContain(`${themeRel}/local-only.txt`);

    // push with delete removes remote-only files and downloads them first
    await remote(`echo remote > ${REMOTE_ROOT}/${themeRel}/remote-extra.txt`);
    plan = await planSync(request(envSsh, 'push', { files: { paths: [themeRel], delete: true } }), deps(envSsh), ctx);
    expect(plan.files!.entries).toContainEqual(expect.objectContaining({ path: `${themeRel}/remote-extra.txt`, action: 'delete' }));
    result = await executeSync(plan, ctx, deps(envSsh));
    expect((await remote(`test -e ${REMOTE_ROOT}/${themeRel}/remote-extra.txt && echo yes || echo no`)).trim()).toBe('no');
    const dir = result.backups.find((b) => b.kind === 'remote-files')!.path!;
    expect(await readFile(path.join(dir, themeRel, 'remote-extra.txt'), 'utf8')).toBe('remote\n');
    // wp-config.php and _wpeprivate are never deleted
    expect((await remote(`test -e ${REMOTE_ROOT}/wp-config.php && echo yes`)).trim()).toBe('yes');
  });

  it('applies only the preview: destination changes made between plan and execute are left alone and reported (T69)', async () => {
    const ctx = createTestContext();
    const themeRel = 'wp-content/themes/navette-test';
    const rdir = `${REMOTE_ROOT}/${themeRel}`;
    const ldir = path.join(localDocroot, themeRel);
    const rexists = async (rel: string): Promise<boolean> => (await remote(`test -e ${rdir}/${rel} && echo yes || echo no`)).trim() === 'yes';
    await writeFile(path.join(ldir, 't69-update.txt'), 'local version two\n');
    await writeFile(path.join(ldir, 't69-add.txt'), 'ours\n');
    await remote(`echo v1 > ${rdir}/t69-update.txt && echo del > ${rdir}/t69-delete.txt && echo gone > ${rdir}/t69-gone.txt`);

    // push with delete
    const plan = await planSync(request(envSsh, 'push', { files: { paths: [themeRel], delete: true } }), deps(envSsh), ctx);
    const planned = plan.files!.entries.map((e) => `${e.action} ${e.path}`);
    for (const e of ['add t69-add.txt', 'update t69-update.txt', 'delete t69-delete.txt', 'delete t69-gone.txt']) {
      expect(planned).toContain(e.replace(' ', ` ${themeRel}/`));
    }
    // The server changes after the preview: an extra file (rsync --delete would delete it), a planned
    // deletion already gone, a planned new file that now exists there.
    await remote(`echo extra > ${rdir}/t69-extra.txt && rm ${rdir}/t69-gone.txt && echo theirs > ${rdir}/t69-add.txt`);
    const result = await timed('execute push with changes since the preview', () => executeSync(plan, ctx, deps(envSsh)));
    expect(await remote(`cat ${rdir}/t69-extra.txt`)).toBe('extra\n');
    expect(await remote(`cat ${rdir}/t69-add.txt`)).toBe('theirs\n');
    expect(await remote(`cat ${rdir}/t69-update.txt`)).toBe('local version two\n');
    expect(await rexists('t69-delete.txt')).toBe(false);
    const text = result.warnings.join('\n');
    expect(text).toMatch(new RegExp(`not in the preview.*deleting ${themeRel}/t69-extra\\.txt`));
    expect(text).toMatch(new RegExp(`changed since the preview.*deleting ${themeRel}/t69-gone\\.txt`));
    expect(text).toMatch(new RegExp(`${themeRel}/t69-add\\.txt: previewed as a new file`));
    const backup = result.backups.find((b) => b.kind === 'remote-files')!.path!;
    expect((await readdir(path.join(backup, themeRel))).sort()).toEqual(['t69-delete.txt', 't69-update.txt']);

    // pull with delete onto the APFS docroot: a case-only pair is one file updated in place (local spelling
    // kept), a local file added after the preview is not deleted.
    const up = 'wp-content/uploads/t69';
    await mkdir(path.join(localDocroot, up), { recursive: true });
    await writeFile(path.join(localDocroot, up, 'logo.png'), 'local logo\n');
    await remote(`mkdir -p ${REMOTE_ROOT}/${up} && echo remote logo v2 > ${REMOTE_ROOT}/${up}/Logo.png`);
    const pull = await planSync(request(envSsh, 'pull', { files: { paths: [up], delete: true } }), deps(envSsh), ctx);
    expect(pull.files!.entries.map((e) => `${e.action} ${e.path}`)).toEqual([`update ${up}/logo.png`]);
    await writeFile(path.join(localDocroot, up, 'mine.txt'), 'mine\n');
    const pulled = await executeSync(pull, ctx, deps(envSsh));
    expect((await readdir(path.join(localDocroot, up))).sort()).toEqual(['logo.png', 'mine.txt']);
    expect(await readFile(path.join(localDocroot, up, 'logo.png'), 'utf8')).toBe('remote logo v2\n');
    expect(pulled.warnings.join('\n')).toMatch(new RegExp(`not in the preview.*deleting ${up}/mine\\.txt`));

    // remote names that would merge into one local file refuse the pull before any write
    await remote(`echo other > ${REMOTE_ROOT}/${up}/LOGO.png`);
    await expect(planSync(request(envSsh, 'pull', { files: { paths: [up] } }), deps(envSsh), ctx)).rejects.toMatchObject({ code: 'SYNC_NAME_COLLISION' });

    // T69 review (9): a push from the APFS docroot whose plan touches that remote pair (local logo.png is
    // one file there) refuses before any write; a push that does not touch it goes ahead.
    await expect(planSync(request(envSsh, 'push', { files: { paths: [up] } }), deps(envSsh), ctx)).rejects.toMatchObject({
      code: 'SYNC_NAME_COLLISION',
      details: { paths: [[`${up}/LOGO.png`, `${up}/Logo.png`]] },
    });
    await writeFile(path.join(ldir, 't69-push.txt'), 'push me\n');
    const untouched = await planSync(request(envSsh, 'push', { files: { paths: [themeRel] } }), deps(envSsh), ctx);
    expect(untouched.files!.entries.map((e) => `${e.action} ${e.path}`)).toContain(`add ${themeRel}/t69-push.txt`);

    await remote(`rm -rf ${REMOTE_ROOT}/${up} ${rdir}/t69-*`);
    await rm(path.join(localDocroot, up), { recursive: true, force: true });
    for (const f of ['t69-update.txt', 't69-add.txt', 't69-push.txt']) await rm(path.join(ldir, f), { force: true });
  });

  it('T122: remote names that are one file on this Mac: a default pull refuses with the groups, keep-newest pulls only the newest', async () => {
    const ctx = createTestContext();
    const up = 'wp-content/uploads/forms';
    const rdir = `${REMOTE_ROOT}/${up}`;
    const ldir = path.join(localDocroot, up);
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

    await expect(planSync(request(envSsh, 'pull', { files: { paths: [up] } }), deps(envSsh), ctx)).rejects.toMatchObject({
      code: 'SYNC_NAME_COLLISION',
      details: { paths: [pair], groups: [{ paths: pair, kind: 'files' }], folders, resolvable: true },
    });
    expect(existsSync(ldir)).toBe(false);

    const plan = await planSync(request(envSsh, 'pull', { files: { paths: [up], collisions: 'keep-newest' } }), deps(envSsh), ctx);
    const leftOut = { path: `${up}/report.pdf`, action: 'add', kind: 'file', reason: 'name-collision', kept: `${up}/Report.pdf` };
    expect(plan.files!.nameCollisions).toEqual({ groups: [{ paths: pair, kind: 'files', kept: `${up}/Report.pdf` }], folders });
    expect(plan.files!.skipped).toEqual([leftOut]);
    const planned = plan.files!.entries.map((e) => `${e.action} ${e.path}`);
    expect(planned).toEqual(expect.arrayContaining([`add ${up}/Report.pdf`, `add ${up}/plain.txt`]));
    expect(planned).not.toContain(`add ${up}/report.pdf`);
    expect(plan.warnings).toContain(`Left out ${up}/report.pdf: same name as ${up}/Report.pdf on this Mac, which is newer`);

    const result = await executeSync(plan, ctx, deps(envSsh));
    expect((await readdir(ldir)).sort()).toEqual(['Report.pdf', 'plain.txt']);
    expect(await readFile(path.join(ldir, 'Report.pdf'), 'utf8')).toBe('newer report\n');
    expect(result.skipped).toEqual([leftOut]);
    expect((await readSyncHistory(dataDir, site.id))[0]).toMatchObject({ status: 'succeeded', direction: 'pull', skipped: [leftOut] });

    await remote(`rm -rf ${rdir}`);
    await rm(ldir, { recursive: true, force: true });
  });

  it('T87-2: a rename whose add is skipped (source removed between plan and execute) keeps the old file, reported', async () => {
    const ctx = createTestContext();
    const dir = 'wp-content/uploads/navette-t87';
    const ldir = path.join(localDocroot, dir);
    const rdir = `${REMOTE_ROOT}/${dir}`;
    await mkdir(ldir, { recursive: true });
    await writeFile(path.join(ldir, 'new.txt'), 'moved\n');
    await remote(`mkdir -p ${rdir} && echo moved > ${rdir}/old.txt`);
    const plan = await planSync(request(envSsh, 'push', { files: { paths: [dir], delete: true } }), deps(envSsh), ctx);
    expect(plan.files!.entries.map((e) => `${e.action} ${e.path}`).sort()).toEqual([`add ${dir}/new.txt`, `delete ${dir}/old.txt`]);
    await rm(path.join(ldir, 'new.txt')); // the add's source is removed before execute: a half-finished rename
    const result = await executeSync(plan, ctx, deps(envSsh));
    expect((await remote(`cat ${rdir}/old.txt`)).trim()).toBe('moved'); // withheld: the rename's old side is not lost
    expect(result.warnings.join('\n')).toMatch(/source changed during the sync: run it again/);
    await remote(`rm -rf ${rdir}`);
    await rm(ldir, { recursive: true, force: true });
  });

  it('shares one ssh master between plan and execute in a session', async () => {
    const ctx = createTestContext();
    // A file change so the plan is not T92's "nothing to do" (that's refused before reusing anything).
    const themeDir = 'wp-content/themes/navette-test';
    await remote(`echo session-test > ${REMOTE_ROOT}/${themeDir}/.navette-session-test.tmp`);
    const session = new SyncSession(deps(envSsh));
    try {
      const plan = await session.plan(request(envSsh, 'pull', { files: { paths: [themeDir] } }), ctx);
      expect(plan.planEmpty).toBeFalsy();
      expect((await readdir(controlDir)).length).toBe(1);
      await session.execute(plan, ctx);
      expect(ctx.lines.filter((l) => l.includes('Connecting to')).length).toBe(1);
    } finally {
      await session.close();
    }
    expect(await readdir(controlDir)).toEqual([]);
    await remote(`rm -f ${REMOTE_ROOT}/${themeDir}/.navette-session-test.tmp`);
    await rm(path.join(localDocroot, themeDir, '.navette-session-test.tmp'), { force: true });
  });

  it('cancelling a push mid-transfer leaves no processes and no remote temp files', async () => {
    const big = path.join(localDocroot, 'wp-content/uploads/navette-big.bin');
    await mkdir(path.dirname(big), { recursive: true });
    await writeFile(big, randomBytes(24 * 1024 * 1024));
    const ctx = createTestContext();
    const slow = { transportOptions: { ssh: { controlDir, tmpDir: path.join(dataDir, 'scratch'), extraRsyncArgs: ['--bwlimit=1000'] } } };
    const plan = await planSync(request(envSsh, 'push', { files: { paths: ['wp-content/uploads'] }, db: { mode: 'full' } }), deps(envSsh, slow), ctx);
    const running = executeSync(plan, ctx, deps(envSsh, slow));
    // wait until rsync is actually sending the big file
    const t0 = Date.now();
    while (Date.now() - t0 < 60_000) {
      const tmpFiles = await remote(`find ${REMOTE_ROOT}/wp-content/uploads -name '.navette-big.bin.*' | wc -l`).catch(() => '0');
      if (Number(tmpFiles.trim()) > 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    ctx.abort();
    await expect(running).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 1500));
    expect(await processesUsing(controlDir)).toEqual([]);
    expect((await remote(`find ${REMOTE_ROOT} -name '.navette-big.bin.*' | wc -l`)).trim()).toBe('0');
    expect((await remote(`test -e ${REMOTE_ROOT}/wp-content/uploads/navette-big.bin && echo yes || echo no`)).trim()).toBe('no');
    expect((await remote(`ls -A /home/testsite/.navette-tmp 2>/dev/null; ls -A ${REMOTE_ROOT}/_wpeprivate 2>/dev/null; ps -eo args | grep -c '[r]sync --server' || true`)).trim()).toBe('0');
    const history = await readSyncHistory(dataDir, site.id, { limit: 1 });
    expect(history[0]?.status).toBe('cancelled');
    expect(await stat(path.join(dataDir, 'tmp')).then((s) => s.isDirectory())).toBe(true);
    expect(await readdir(path.join(dataDir, 'tmp'))).toEqual([]);
    await rm(big, { force: true });
  });

  it('cancelling a pull mid-transfer leaves no processes and no partial local files', async () => {
    await remote(`head -c 25165824 /dev/urandom > ${REMOTE_ROOT}/wp-content/uploads/navette-big-remote.bin`);
    const ctx = createTestContext();
    const slow = { transportOptions: { ssh: { controlDir, tmpDir: path.join(dataDir, 'scratch'), extraRsyncArgs: ['--bwlimit=1000'] } } };
    const plan = await planSync(request(envSsh, 'pull', { files: { paths: ['wp-content/uploads'] } }), deps(envSsh, slow), ctx);
    const uploads = path.join(localDocroot, 'wp-content/uploads');
    const running = executeSync(plan, ctx, deps(envSsh, slow));
    const partial = async (): Promise<string[]> => (await readdir(uploads).catch(() => [])).filter((n) => n.startsWith('.navette-big-remote.bin'));
    const t0 = Date.now();
    while (Date.now() - t0 < 60_000 && (await partial()).length === 0) await new Promise((r) => setTimeout(r, 200));
    expect((await partial()).length).toBe(1); // rsync's temp file exists mid-transfer
    ctx.abort();
    await expect(running).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 1500));
    expect(await processesUsing(controlDir)).toEqual([]);
    expect(await partial()).toEqual([]);
    expect(existsSync(path.join(uploads, 'navette-big-remote.bin'))).toBe(false);
    expect((await remote(`ps -eo args | grep -c '[r]sync --server' || true`)).trim()).toBe('0');
    await remote(`rm -f ${REMOTE_ROOT}/wp-content/uploads/navette-big-remote.bin`);
  });

  it('restricted-shell fallback: DB export through a private remote file, removed afterwards', async () => {
    const ctx = createTestContext();
    const t = new SshTransport(envWpe, { controlDir, tmpDir: path.join(dataDir, 'scratch'), dbExportStrategy: 'file' });
    const dest = path.join(dataDir, 'fallback.sql.gz');
    try {
      await timed('db export via _wpeprivate file', () => t.dbExport(dest, ctx));
    } finally {
      await t.close();
    }
    expect(await inspectDumpFile(dest)).toMatchObject({ complete: true, hasCreateTable: true });
    expect(ctx.lines.join('\n')).toMatch(/exported through \/sites\/testsite\/_wpeprivate\/navette-/);
    expect((await remote(`ls -A ${REMOTE_ROOT}/_wpeprivate`)).trim()).toBe('');
    expect(await processesUsing(controlDir)).toEqual([]);
  });

  it('T176: a known_hosts list whose second file holds a WRONG key for the host: pulls and pushes are refused (accept-new)', async () => {
    // No spaces in dataDir: the two paths are ssh's list of known_hosts files, as the user wrote them.
    const empty = path.join(dataDir, 'kh-list-empty');
    const wrong = path.join(dataDir, 'kh-list-wrong');
    const key = path.join(dataDir, 'kh-list-other');
    await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'other', '-f', key]);
    const [type, blob] = (await readFile(`${key}.pub`, 'utf8')).trim().split(' ');
    const sshHost = envSsh.host as Extract<Environment['host'], { type: 'ssh' }>;
    await writeFile(empty, '');
    await writeFile(wrong, `[${sshHost.host}]:${sshHost.port} ${type} ${blob}\n`);
    // Navette's default StrictHostKeyChecking (accept-new): only the two files decide.
    const env: Environment = {
      ...envSsh,
      id: 'env-kh-list',
      name: 'kh-list',
      host: { ...sshHost, ssh: { identityFile: sshHost.ssh!.identityFile!, options: { IdentityAgent: 'none', UserKnownHostsFile: `${empty} ${wrong}` } } },
    };
    const listSite = SiteSchema.parse({ ...site, environments: [...site.environments, env] });
    const before = await remoteState();
    for (const direction of ['pull', 'push'] as const) {
      const ctx = createTestContext();
      const err = await planSync(
        { siteId: listSite.id, envId: env.id, direction, files: { paths: ['wp-content/themes/navette-test'] } },
        { ...deps(env), site: listSite },
        ctx,
      ).then(
        () => undefined,
        (e: unknown) => e as { code?: string; message?: string },
      );
      expect(err?.code, `${direction}: ${err?.message}`).toBe('SSH_CONNECT_FAILED');
      expect(err?.message).toMatch(/Host key verification failed|HOST IDENTIFICATION HAS CHANGED/);
    }
    // Nothing was accepted into the first file, nothing changed on the remote.
    expect(await readFile(empty, 'utf8')).toBe('');
    expect(await remoteState()).toBe(before);
  });

  it('T111: a step that times out kills its ssh child; cleanup reuses the real master, which still answers; nothing is left behind', async () => {
    const ctx = createTestContext();
    // 1 ms: the import step times out on its first command (the private dir's mkdir), over the live master.
    const t = new SshTransport(envSsh, { controlDir, tmpDir: path.join(dataDir, 'scratch'), stepTimeoutsMs: { 'db-import': 1 } });
    const sql = path.join(dataDir, 't111.sql');
    await writeFile(sql, '-- nothing to import\n');
    try {
      await t.probe(ctx);
      const err = await t.dbImport(sql, ctx).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'db-import', endpoint: t.label } });
      expect(ctx.lines).toContain(`[debug] The ssh connection to ${t.label} still answers: cleaning up over it`);
      expect((await t.run('echo still-up', ctx)).stdout.trim()).toBe('still-up');
    } finally {
      await t.close();
    }
    expect(await processesUsing(controlDir)).toEqual([]);
    expect(await readdir(controlDir)).toEqual([]);
    expect((await remote('ls -A /home/testsite/.navette-tmp 2>/dev/null || true')).trim()).toBe('');
    await rm(sql, { force: true });
  });

  it('T89: the probe reports the DB server; a DB push translates only the collations the remote does not know', async () => {
    // ssh-wp's server (mariadb:11 in docker-compose.yml), read independently of the code under test.
    const raw = (await remoteWp('db query "SELECT VERSION()" --skip-column-names')).trim();
    const m = /^(\d+)\.(\d+)\.\d+(?=-MariaDB)/.exec(raw);
    expect(m, raw).not.toBeNull();
    const server = { type: 'mariadb', version: m![0] };
    for (const env of [envSsh, envWpe]) {
      const t = new SshTransport(env, { controlDir, tmpDir: path.join(dataDir, 'scratch') });
      try {
        expect((await t.probe(createTestContext())).db).toEqual(server);
      } finally {
        await t.close();
      }
    }

    // A local table with MariaDB-only (uca1400) and MySQL 8 (0900) collations; its name is in its data too.
    const table = 'wp_navette_t89';
    const showCreate = `SHOW CREATE TABLE ${table}`;
    await local.wp([
      'db', 'query',
      `DROP TABLE IF EXISTS ${table}; CREATE TABLE ${table} (id int PRIMARY KEY, name varchar(40), ` +
        `code varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_uca1400_ai_ci; ` +
        `INSERT INTO ${table} VALUES (1, 'utf8mb4_uca1400_ai_ci', 'x')`,
    ]);
    const localShow = (await local.wp(['db', 'query', showCreate, '--skip-column-names'])).stdout;
    expect(localShow).toContain('utf8mb4_uca1400_ai_ci');
    expect(localShow).toContain('utf8mb4_0900_ai_ci');
    const req = request(envSsh, 'push', { db: { mode: 'tables', include: [table] } });
    try {
      // 1. The real remote (MariaDB >= 11.4 knows both): pushed as is, nothing logged.
      expect(Number(m![1]) * 100 + Number(m![2])).toBeGreaterThanOrEqual(1104);
      const ctx = createTestContext();
      const result = await timed('execute push ssh (collations, MariaDB remote)', async () => executeSync(await planSync(req, deps(envSsh), ctx), ctx, deps(envSsh)));
      expect(result.verification.ok).toBe(true);
      expect(result.backups.map((b) => b.kind)).toEqual(['remote-db']);
      expect(ctx.lines.filter((l) => /collation|database server/i.test(l))).toEqual([]);
      expect(await remoteWp(`db query "${showCreate}" --skip-column-names`)).toBe(localShow);

      // 2. The same remote reported as MySQL 8.0.36: uca1400 → utf8mb4_0900_ai_ci on the uploaded copy, after
      //    the backup; the real import accepts it (MariaDB 11.4.5+ knows the 0900 names), row data untouched.
      const t = new SshTransport(envSsh, { controlDir, tmpDir: path.join(dataDir, 'scratch') });
      const probe = t.probe.bind(t);
      t.probe = async (c, o) => ({ ...(await probe(c, o)), db: { type: 'mysql', version: '8.0.36' } });
      const ctx2 = createTestContext();
      try {
        const d = deps(envSsh, { transport: t });
        const r2 = await timed('execute push ssh (collations, as MySQL 8)', async () => executeSync(await planSync(req, d, ctx2), ctx2, d));
        expect(r2.verification.ok).toBe(true);
        expect(r2.backups.map((b) => b.kind)).toEqual(['remote-db']);
      } finally {
        await t.close();
      }
      const translated = ctx2.lines.filter((l) => l.includes('Translated'));
      expect(translated).toEqual([expect.stringMatching(/^\[info\] Translated (\d+) MariaDB collations? for MySQL 8\.0\.36 \(utf8mb4_uca1400_ai_ci → utf8mb4_0900_ai_ci ×\1\)$/)]);
      const backupLine = ctx2.lines.findIndex((l) => l.startsWith('[info] Backup: ') && l.includes('pre-push.sql.gz'));
      expect(backupLine).toBeGreaterThanOrEqual(0);
      expect(backupLine).toBeLessThan(ctx2.lines.indexOf(translated[0]!));
      const remoteShow = await remoteWp(`db query "${showCreate}" --skip-column-names`);
      expect(remoteShow).not.toContain('uca1400');
      expect(remoteShow).toContain('COLLATE=utf8mb4_0900_ai_ci');
      expect((await remoteWp(`db query "SELECT name, code FROM ${table}" --skip-column-names`)).trim()).toBe('utf8mb4_uca1400_ai_ci\tx');
      expect((await remote(`ls -A /home/testsite/.navette-tmp 2>/dev/null || true`)).trim()).toBe('');
      expect(await readdir(path.join(dataDir, 'tmp'))).toEqual([]);
    } finally {
      await local.wp(['db', 'query', `DROP TABLE IF EXISTS ${table}`]);
      await remoteWp(`db query "DROP TABLE IF EXISTS ${table}"`);
    }
  });
});

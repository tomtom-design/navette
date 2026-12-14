/*
 * `navette backups restore <slug> <push> --remote` (T136, contract backups-remote-restore): a real push through
 * the CLI against an in-memory remote, then its backups put back. Scratch data dir and docroot only (mkdtemp).
 */
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listSiteBackups, readSyncHistory, RemoteRestorePlanSchema, SiteRegistry } from '@navette/core';
import type { Site } from '@navette/core';
import { runCli } from '../src/program.js';
import { backupsCliDeps } from '../src/commands/backups.js';
import { syncCliDeps } from '../src/commands/sync.js';
import type { CliIO } from '../src/io.js';
import { FakeLocal } from '../../core/test/helpers/fake-sync.js';
import { MemRemote, memDump } from '../../core/test/helpers/mem-remote.js';

let dir: string;
let dataDir: string;
let site: Site;
let mem: MemRemote;
let prePush: ReturnType<MemRemote['state']>;
let prompts: string[];
let answers: string[];

const THEME = 'wp-content/themes/acme';
const T0 = Date.parse('2026-01-01T00:00:00Z');

class PushLocal extends FakeLocal {
  override async exportWithReplacements(_pairs: { from: string; to: string }[], destFile: string): Promise<void> {
    await writeFile(destFile, memDump('https://acme.com', ['wp_options', 'wp_posts', 'wp_newplugin'], 'Local title'));
  }
}

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: { NAVETTE_DATA_DIR: dataDir },
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-remote-restore-cli-'));
  dataDir = path.join(dir, 'data');
  const root = path.join(dir, 'acme');
  const docroot = path.join(root, 'app', 'public');
  await mkdir(path.join(docroot, THEME), { recursive: true });
  await writeFile(path.join(docroot, THEME, 'style.css'), 'local style, longer');
  await writeFile(path.join(docroot, THEME, 'new.php'), 'local new');
  await writeFile(path.join(docroot, THEME, 'keep.php'), 'same keep');
  await utimes(path.join(docroot, THEME, 'keep.php'), T0 / 1000, T0 / 1000);
  const registry = new SiteRegistry({ dataDir });
  site = await registry.addSite({
    slug: 'acme',
    name: 'Acme',
    root,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [
      { name: 'production', host: { type: 'wpengine', install: 'acmeprod' } },
      { name: 'staging', host: { type: 'wpengine', install: 'acmestg' } },
    ],
  });
  mem = new MemRemote();
  mem.put(`${THEME}/style.css`, 'remote style');
  mem.put(`${THEME}/old.php`, 'remote old');
  mem.put(`${THEME}/keep.php`, 'same keep');
  prePush = mem.state();
  prompts = [];
  answers = [];
  syncCliDeps.localTarget = (s) => new PushLocal(s, s.docroot);
  syncCliDeps.transport = () => mem;
  syncCliDeps.httpStatus = () => Promise.resolve(200); // the verify steps: never a real request
  backupsCliDeps.prompt = (q) => {
    prompts.push(q);
    return Promise.resolve(answers.shift() ?? '');
  };
});

afterEach(async () => {
  delete syncCliDeps.localTarget;
  delete syncCliDeps.transport;
  delete syncCliDeps.httpStatus;
  delete backupsCliDeps.prompt;
  await rm(dir, { recursive: true, force: true });
});

/** A push of the theme (delete on) and the database through the CLI; returns its history id. */
async function push(env = 'staging'): Promise<string> {
  const io = memoryIO();
  const args = ['push', 'acme', env, '--files', THEME, '--db', '--delete', '--yes', ...(env === 'production' ? ['--confirm', 'acmeprod'] : [])];
  expect(await runCli(args, io), io.stderr()).toBe(0);
  const [entry] = await readSyncHistory(dataDir, site.id);
  expect(entry?.direction).toBe('push');
  mem.calls.length = 0;
  return entry!.id;
}

const ops = (): string[] => mem.calls.map((c) => c.split(':')[0]!);

describe('navette backups restore --remote', () => {
  it('--dry-run previews the restore of a push and changes nothing; --json prints the plan', async () => {
    const id = await push();
    const pushed = mem.state();
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote', '--dry-run'], io), io.stderr()).toBe(0);
    const out = io.stdout();
    expect(out).toContain(`Restore staging (acme) from the backups of ${id}`);
    expect(out).toMatch(/Database: REPLACED by .*staging-pre-push\.sql\.gz \(home https:\/\/acme\.com\)/);
    expect(out).toContain('x wp_newplugin');
    expect(out).toContain(`~ ${THEME}/old.php`);
    expect(out).toContain(`~ ${THEME}/style.css`);
    expect(out).toContain('Files the push added: 1 REMOVED');
    expect(out).toContain(`- ${THEME}/new.php`);
    expect(out).toMatch(/Before the restore: Before writing anything, Navette backs up the staging database/);
    expect(out).toContain('Dry run: nothing changed.');
    expect(mem.state()).toEqual(pushed);
    expect(ops()).not.toContain('dbExport');
    expect(prompts).toEqual([]);

    const json = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote', '--dry-run', '--json'], json)).toBe(0);
    const plan = RemoteRestorePlanSchema.parse(JSON.parse(json.stdout()));
    expect(plan).toMatchObject({ envName: 'staging', requiresConfirmation: false, files: { count: { upload: 2, remove: 1 } } });
  });

  it('the preview lists the added files that changed on the remote since (left in place)', async () => {
    const id = await push();
    mem.files.get(`${THEME}/new.php`)!.data = 'rewritten on the server, longer';
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote', '--dry-run'], io), io.stderr()).toBe(0);
    const out = io.stdout();
    expect(out).toContain('Files the push added that changed on staging since: 1 left in place');
    expect(out).toContain(`= ${THEME}/new.php`);
    expect(out).not.toContain('Files the push added: 1 REMOVED');
  });

  it('restores after asking, prints the backups and the undo command; the remote is as before the push', async () => {
    const id = await push();
    answers = ['y'];
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote'], io), io.stderr()).toBe(0);
    expect(prompts[0]).toContain('Restore staging from these backups? [y/N]');
    expect(mem.state()).toEqual(prePush);
    const [entry] = await readSyncHistory(dataDir, site.id);
    expect(entry).toMatchObject({ kind: 'restore', direction: 'push', envName: 'staging', status: 'succeeded' });
    expect(io.stdout()).toContain('Restored on staging: the database, 2 file(s) written, 1 added file(s) removed');
    expect(io.stdout()).toMatch(/Before the restore: .*staging-pre-restore\.sql\.gz, .*staging-pre-restore-files/);
    expect(io.stdout()).toContain(`To undo: navette backups restore acme ${entry!.id} --remote`);

    // the undo command puts the pushed state back
    const undo = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', entry!.id, '--remote', '--yes'], undo), undo.stderr()).toBe(0);
    expect(mem.state().files).toContain(`${THEME}/new.php=local new`);
  });

  it('answering no changes nothing; --json needs --yes; not interactive needs --yes', async () => {
    const id = await push();
    const pushed = mem.state();
    answers = ['n'];
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote'], io)).toBe(0);
    expect(io.stdout()).toContain('Nothing done.');
    const json = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote', '--json'], json)).toBe(1);
    expect(json.stderr()).toContain('--json: pass --yes to restore');
    delete backupsCliDeps.prompt;
    const tty = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote'], tty)).toBe(1);
    expect(tty.stderr()).toContain('not interactive: pass --yes to restore');
    expect(mem.state()).toEqual(pushed);
    expect(ops()).not.toContain('dbImport');
  });

  it('--json --yes prints { plan, result }', async () => {
    const id = await push();
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote', '--yes', '--json'], io), io.stderr()).toBe(0);
    const out = JSON.parse(io.stdout()) as { plan: unknown; result: { restored: unknown; backups: { kind: string }[] } };
    expect(out.result.restored).toEqual({ db: true, filesUploaded: 2, filesRemoved: 1 });
    expect(out.result.backups.map((b) => b.kind)).toEqual(['remote-db', 'remote-files']);
  });

  it('a protected environment needs --confirm with its phrase (not --yes)', async () => {
    const id = await push('production');
    const pushed = mem.state();
    const json = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote', '--yes', '--json'], json)).toBe(1);
    expect(json.stderr()).toContain('"production" is protected: pass --confirm acmeprod');
    const wrong = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote', '--confirm', 'production'], wrong)).toBe(1);
    expect(wrong.stderr()).toMatch(/does not match "acmeprod"/);
    expect(mem.state()).toEqual(pushed);
    expect(ops()).not.toContain('dbExport');

    answers = ['acmeprod'];
    const typed = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote'], typed), typed.stderr()).toBe(0);
    expect(prompts[0]).toContain('Type "acmeprod" to restore it');
    expect(mem.state()).toEqual(prePush);
  });

  it('item ids restore only those backups of the push (the database alone keeps the added files, says so)', async () => {
    const id = await push();
    const inv = await listSiteBackups(dataDir, site);
    const db = inv.items.find((i) => i.historyEntryId === id && i.kind === 'remote-db')!;
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', db.id, '--remote', '--yes'], io), io.stderr()).toBe(0);
    expect(io.stdout()).toMatch(/Only the database is restored: the files the push added stay on staging/);
    expect(mem.state().tables).toEqual(prePush.tables);
    expect(mem.state().files).toContain(`${THEME}/new.php=local new`);
  });

  it('refuses refs that are not a push or its remote backups, and --keep-added / --confirm in the wrong mode', async () => {
    const id = await push();
    const cases: [string[], RegExp][] = [
      [['backups', 'restore', 'acme', 'nope', '--remote'], /no backup or sync history entry "nope"/],
      [['backups', 'restore', 'acme', id, '--remote', '--keep-added'], /--keep-added and --remove-added are for local restores/],
      [['backups', 'restore', 'acme', id, '--remote', '--remove-added'], /--keep-added and --remove-added are for local restores/],
      [['backups', 'restore', 'acme', id, '--confirm', 'x'], /--confirm is for --remote/],
    ];
    for (const [args, msg] of cases) {
      const io = memoryIO();
      expect(await runCli(args, io)).toBe(1);
      expect(io.stderr()).toMatch(msg);
    }
    // without --remote, a push has no local backup to restore
    const local = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--yes'], local)).toBe(1);
    expect(local.stderr()).toMatch(/no local backup to restore/);
  });

  it('a failed import names the way back with --remote', async () => {
    const id = await push();
    mem.failImport = new Error('mysql: connection lost');
    const io = memoryIO();
    expect(await runCli(['backups', 'restore', 'acme', id, '--remote', '--yes'], io)).toBe(1);
    expect(io.stderr()).toMatch(/PARTLY applied/);
    const [entry] = await readSyncHistory(dataDir, site.id);
    expect(io.stderr()).toContain(`To go back: navette backups restore acme ${entry!.id} --remote`);
  });
});

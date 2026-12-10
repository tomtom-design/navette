/*
 * T111: named per-step timeouts of the SSH transport and of the WP Engine API steps (contract
 * ftp-real-host-followups, T111 additions).
 *
 * SSH flows run through a local fake ssh that can stall: a bash script on `sshPath` that sleeps instead of
 * running the remote command when one of the STALL patterns is in its argv (else it runs it through the
 * fake WP Engine gateway, helpers/wpe-gateway.ts, real bash and rsync), plus a stub remote `wp` whose
 * WP_MODE stalls or slows the probe, exports, import, cache flush and the delete helper. The fake keeps a
 * "control socket" file per ControlPath (created by a command, removed by `-O exit`) like a master would.
 * - every step class has a named timeout: connect, probe, list (rsync dry run), transfer, backup,
 *   db-export (stream and through a file), db-import (upload and remote import), remote-delete,
 *   cache-flush, verify (SSH probe and HTTP check), wpe-backup-point, cache-purge;
 * - a timeout kills the stalled child and fails with SYNC_STEP_TIMEOUT { step, seconds, endpoint };
 * - streaming steps count only time without progress: a slow transfer, export or remote delete that keeps
 *   moving is not cut; a remote delete that stops keeps its report (done / unknown state / not tried);
 * - fixed ceilings where a step legitimately says nothing for long: the rsync dry run of a plan (silent while
 *   it compares unchanged files), the remote `wp db import` (at least 6 h: past the point of no return; a
 *   timeout there says the database may be partially imported, and the engine names its backup);
 * - cleanup after a timeout: remote temp files are removed over the master when it still answers, else the
 *   stuck master is stopped and cleanup runs over a fresh connection.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EnvironmentSchema,
  executeSync,
  NavetteError,
  planSync,
  readSyncHistory,
  shQuote,
  SiteSchema,
  sshImportBudgetMs,
  SshTransport,
  SSH_DRY_RUN_CEILING_MS,
  SSH_IMPORT_MIN_BYTES_PER_S,
  SSH_IMPORT_MIN_CEILING_MS,
  SSH_STEP_TIMEOUTS_MS,
  SYNC_STEP_TIMEOUTS_MS,
  WpeApiError,
} from '../src/index.js';
import type { Environment, FileChange, PlannedFileChanges, Site, SshTransportOptions, SyncDeps, SyncStepName, WaitForBackupOptions, WpeBackup, WpeCacheType } from '../src/index.js';
import { createWpeBackupPoint, purgeWpeCaches } from '../src/sync/wpe.js';
import { createTestContext } from './helpers/fake-context.js';
import { FakeLocal, FakeTransport } from './helpers/fake-sync.js';
import { FakeWpeApi } from './helpers/fake-wpe.js';

const RSYNC = ['/opt/homebrew/bin/rsync', '/usr/local/bin/rsync', '/usr/bin/rsync'].find((p) => existsSync(p));
const PHP = ['/opt/homebrew/bin/php', '/usr/local/bin/php', '/usr/bin/php'].find((p) => existsSync(p));
/** Budget of the step that stalls in a test (the others keep their defaults). */
const STEP_MS = 600;

let tmp: string;
let root: string;
let remoteHome: string;
let localRoot: string;
let logs: string;
let ctrl: string;
let sshBin: string;
let slowRsyncBin: string;

type Mode =
  | 'stall-export'
  | 'slow-export'
  | 'stall-file-export'
  | 'slow-file-export'
  | 'stall-import'
  | 'stall-import-wedge'
  | 'slow-import'
  | 'stall-flush'
  | 'stall-delete'
  | 'slow-delete'
  | 'stall-delete-after-2';

const sshEnv = (): Environment => EnvironmentSchema.parse({ id: 'env-ssh', name: 'staging', host: { type: 'ssh', host: 'fake.test', user: 'deploy', root } });
const label = (): string => `deploy@fake.test:${root}`;

const transport = (steps: Partial<Record<SyncStepName, number>> = {}, extra: Partial<SshTransportOptions> = {}): SshTransport =>
  new SshTransport(sshEnv(), { sshPath: sshBin, controlDir: path.join(tmp, 'cm'), tmpDir: path.join(tmp, 'scratch'), home: tmp, stepTimeoutsMs: steps, ...extra });

/** The fake ssh sleeps (instead of running anything) when its argv contains one of these. */
const stall = (...patterns: string[]): Promise<void> => writeFile(path.join(ctrl, 'STALL'), patterns.join('\n') + '\n');
const mode = (m: Mode): Promise<void> => writeFile(path.join(ctrl, 'WP_MODE'), m);
/** The fake ssh first sleeps `seconds` (silently, then runs the command) when its argv contains `pattern`. */
const delay = (seconds: number, pattern: string): Promise<void> => writeFile(path.join(ctrl, 'DELAY'), `${seconds} ${pattern}\n`);
const lines = async (file: string): Promise<string[]> => (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);
const sshCalls = (): Promise<string[]> => lines(path.join(logs, 'ssh-calls.log'));
const wpCalls = (): Promise<string[]> => lines(path.join(logs, 'wp-calls.log'));
const controlPathOf = (call: string): string | undefined => /ControlPath=(\S+)/.exec(call)?.[1];
const remoteTmp = async (): Promise<string[]> => readdir(path.join(remoteHome, '.navette-tmp')).catch(() => []);

/** Resolves with what `p` rejected with (fails the test when it resolves). */
async function failure(p: Promise<unknown>): Promise<Error & { code?: string; details?: Record<string, unknown> }> {
  return p.then(
    () => {
      throw new Error('expected a failure');
    },
    (e: unknown) => e as Error & { code?: string; details?: Record<string, unknown> },
  );
}

/** SYNC_STEP_TIMEOUT for `step` after `ms`, raised soon after the budget (kill grace included). */
async function expectStepTimeout(p: Promise<unknown>, step: SyncStepName, ms = STEP_MS, endpoint = label()): Promise<Error> {
  const t0 = Date.now();
  const err = await failure(p);
  const elapsed = Date.now() - t0;
  expect(err).toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step, seconds: ms / 1000, endpoint } });
  expect(err.message).toContain(`Timed out after ${ms / 1000} s`);
  expect(elapsed).toBeLessThan(ms + 8_000);
  return err;
}

/** Every process the fake parked on a stall (ssh or wp) is gone: the timeout killed it. */
async function expectStalledKilled(): Promise<void> {
  const pids = (await lines(path.join(ctrl, 'stalled.pids'))).map(Number);
  expect(pids.length).toBeGreaterThan(0);
  const alive = (): number[] =>
    pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  const t0 = Date.now();
  while (alive().length > 0 && Date.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 50));
  expect(alive()).toEqual([]);
}

async function put(base: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(base, rel);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, content);
  }
}

const allowedOf = (changes: readonly FileChange[]): PlannedFileChanges => ({
  add: new Set(changes.filter((c) => c.action === 'add').map((c) => c.path)),
  update: new Set(changes.filter((c) => c.action === 'update').map((c) => c.path)),
  delete: new Set(changes.filter((c) => c.action === 'delete').map((c) => c.path)),
});

/** Kills what a test parked on a stall but did not time out (a failed assertion), so no sleep outlives it. */
async function killStalled(): Promise<void> {
  for (const pid of (await lines(path.join(ctrl, 'stalled.pids'))).map(Number)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
}

async function fakeRemote(): Promise<void> {
  tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'nvst-')));
  root = path.join(tmp, 'remote', 'site');
  remoteHome = path.join(tmp, 'remote', 'home');
  localRoot = path.join(tmp, 'local', 'site');
  logs = path.join(tmp, 'logs');
  ctrl = path.join(tmp, 'ctrl');
  const bin = path.join(tmp, 'remote-bin');
  for (const d of [logs, ctrl, bin, path.join(tmp, 'cm')]) await mkdir(d, { recursive: true });
  const q = shQuote;
  // Stub WP-CLI on the "remote" (run in the root, argv logged). WP_MODE stalls (`stall`: the process parks
  // on a sleep; `stall wedge`: every later ssh command over the same master parks too) or slows a command.
  await writeFile(
    path.join(bin, 'wp'),
    [
      '#!/bin/bash',
      `LOGS=${q(logs)}; CTRL=${q(ctrl)}`,
      `printf '%s\\n' "$*" >> "$LOGS/wp-calls.log"`,
      `[ "$PWD" = ${q(root)} ] || { echo "wp: not in the WordPress root ($PWD)" >&2; exit 1; }`,
      'mode=$(cat "$CTRL/WP_MODE" 2>/dev/null)',
      'stall() {',
      '  if [ "${1:-}" = wedge ]; then printf \'ControlPath=%s\\n\' "$NAVETTE_FAKE_CP" > "$CTRL/STALL"; fi',
      '  echo $$ >> "$CTRL/stalled.pids"',
      '  exec sleep 600',
      '}',
      // In a subshell ($$ is the parent's there): the sleep itself records its pid.
      `stall_sub() { exec sh -c 'echo $$ >> "$0/stalled.pids"; exec sleep 600' "$CTRL"; }`,
      'noise() { head -c "$1" /dev/urandom | base64 | sed \'s/^/-- /\'; }',
      "head_sql() { echo '-- MariaDB dump 10.19'; echo \"REPLACE INTO wp_options VALUES (1,'siteurl','https://remote.test','yes');\"; }",
      "tail_sql() { echo '-- Dump completed on 2026-12-09 12:00:00'; }",
      'while [ "${1:-}" = --skip-plugins ] || [ "${1:-}" = --skip-themes ]; do shift; done',
      'case "$1 ${2:-}" in',
      "  'eval-file -')",
      '    if [ "${3:-}" = --skip-wordpress ]; then',
      '      code=$(cat; echo x); code=${code%x}',
      "      if printf '%s' \"$code\" | grep -q '^// Navette (SSH sync): delete'; then",
      '        case "$mode" in',
      '          stall-delete) stall ;;',
      // The helper's answers (one line per path, as it goes) reach the client 0.3 s apart.
      `          slow-delete) printf '%s' "$code" | ${q(PHP ?? 'php')} | while IFS= read -r l; do printf '%s\\n' "$l"; sleep 0.3; done; exit 0 ;;`,
      // The helper answers (its first, empty line and) two paths, then goes silent.
      `          stall-delete-after-2) printf '%s' "$code" | ${q(PHP ?? 'php')} | { for i in 1 2 3; do IFS= read -r l; printf '%s\\n' "$l"; done; stall_sub; } ;;`,
      '        esac',
      '      fi',
      `      printf '%s' "$code" | ${q(PHP ?? 'php')}; exit $?`,
      '    fi',
      '    cat > /dev/null',
      '    printf \'NAVETTE_JSON:{"home":"https://remote.test/","siteurl":"https://remote.test","abspath":"%s","prefix":"wp_","multisite":false,"version":"6.8"}\\n\' "$PWD" ;;',
      "  'db size') echo '[{\"Name\":\"wp_options\",\"Size\":\"2048 B\"}]' ;;",
      "  'db export')",
      '    if [ "$3" = - ]; then',
      '      head_sql',
      '      case "$mode" in',
      '        stall-export) noise 98304; stall ;;',
      '        slow-export) for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18; do noise 98304; sleep 0.2; done ;;',
      '      esac',
      '      tail_sql',
      '    else',
      '      head_sql > "$3"',
      '      case "$mode" in',
      '        stall-file-export) noise 1000 >> "$3"; stall ;;',
      '        slow-file-export) for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18; do noise 2000 >> "$3"; sleep 0.2; done ;;',
      '      esac',
      '      tail_sql >> "$3"',
      '    fi ;;',
      "  'db import')",
      '    case "$mode" in stall-import) stall ;; stall-import-wedge) stall wedge ;; slow-import) sleep 2 ;; esac',
      '    cp "$3" "$LOGS/imported.sql" ;;',
      "  'cache flush') [ \"$mode\" = stall-flush ] && stall; echo 'Success: The cache was flushed.' ;;",
      '  *) echo "wp: unexpected $*" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  // Fake ssh: logs its argv; `-O exit|check` act on the ControlPath file; parks on a STALL pattern; else
  // creates the ControlPath file (a master is up) and runs the command through the fake gateway.
  const helper = fileURLToPath(new URL('./helpers/wpe-gateway.ts', import.meta.url));
  sshBin = path.join(tmp, 'ssh');
  await writeFile(
    sshBin,
    [
      '#!/bin/bash',
      `CTRL=${q(ctrl)}`,
      `printf '%s\\n' "$*" >> ${q(path.join(logs, 'ssh-calls.log'))}`,
      'cp=""; op=""; prev=""',
      'for a in "$@"; do',
      '  if [ "$prev" = -o ]; then case "$a" in ControlPath=*) cp="${a#ControlPath=}" ;; esac; fi',
      '  if [ "$prev" = -O ]; then op="$a"; fi',
      '  prev="$a"',
      'done',
      'case "$op" in',
      '  exit) rm -f "$cp"; exit 0 ;;',
      '  check) [ -e "$cp" ] && exit 0; exit 255 ;;',
      'esac',
      'if [ -f "$CTRL/STALL" ]; then',
      '  while IFS= read -r pat; do',
      '    if [ -n "$pat" ] && [[ "$*" == *"$pat"* ]]; then echo $$ >> "$CTRL/stalled.pids"; exec sleep 600; fi',
      '  done < "$CTRL/STALL"',
      'fi',
      'if [ -f "$CTRL/DELAY" ]; then',
      '  while read -r secs pat; do',
      '    if [ -n "$pat" ] && [[ "$*" == *"$pat"* ]]; then sleep "$secs"; fi',
      '  done < "$CTRL/DELAY"',
      'fi',
      '[ -n "$cp" ] && : > "$cp"',
      'export NAVETTE_FAKE_CP="$cp"',
      `export NAVETTE_FAKE_REMOTE_HOME=${q(remoteHome)}`,
      `export NAVETTE_FAKE_REMOTE_PATH=${q(`${bin}:/usr/bin:/bin:/usr/sbin:/sbin`)}`,
      `exec ${q(process.execPath)} ${q(helper)} "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  // Local rsync that keeps printing (progress-like lines, 0.2 s apart, 3 s in all) before each
  // --files-from run: a transfer that moves slowly, but moves.
  slowRsyncBin = path.join(tmp, 'rsync-slow');
  await writeFile(
    slowRsyncBin,
    [
      '#!/bin/bash',
      'for a in "$@"; do case "$a" in --files-from=*)',
      '  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do printf \'      32768  %d%%   16.00kB/s    0:00:01\\r\' "$((i * 6))"; sleep 0.2; done ;;',
      'esac; done',
      `exec ${q(RSYNC ?? 'rsync')} "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

describe('SSH step budgets', () => {
  it('SSH defaults: the shared ones, except a 90 s connect (1Password approval)', () => {
    expect(SSH_STEP_TIMEOUTS_MS).toEqual({ ...SYNC_STEP_TIMEOUTS_MS, connect: 90_000 });
    expect(SYNC_STEP_TIMEOUTS_MS).toMatchObject({
      probe: 60_000,
      list: 120_000,
      transfer: 120_000,
      backup: 120_000,
      'db-export': 300_000,
      'db-import': 300_000,
      'remote-delete': 120_000,
      'cache-flush': 60_000,
      verify: 60_000,
      'wpe-backup-point': 1_800_000,
      'cache-purge': 180_000,
    });
  });

  it('the remote import (no progress while it runs, past the point of no return) gets at least 6 h, more for a dump that needs it', () => {
    expect(SSH_IMPORT_MIN_CEILING_MS).toBe(6 * 3600_000); // the limit before T111
    expect(sshImportBudgetMs(300_000, 1024)).toBe(6 * 3600_000);
    expect(sshImportBudgetMs(300_000, 1024 ** 3)).toBe(6 * 3600_000);
    const huge = 10 * 1024 ** 3;
    expect(sshImportBudgetMs(300_000, huge)).toBe(Math.ceil((huge / SSH_IMPORT_MIN_BYTES_PER_S) * 1000));
    expect(sshImportBudgetMs(300_000, huge)).toBeGreaterThan(6 * 3600_000);
    expect(sshImportBudgetMs(300_000, 1024, 1_000)).toBe(300_000); // a lower floor (importMinCeilingMs): never below the step's
    expect(sshImportBudgetMs(0, huge)).toBe(0); // no timeout stays none
  });

  it('the rsync dry run of a plan has a fixed 6 h ceiling (it is silent while it compares unchanged files)', () => {
    expect(SSH_DRY_RUN_CEILING_MS).toBe(6 * 3600_000);
  });
});

describe.skipIf(!RSYNC || !PHP)('SshTransport steps through a fake ssh that stalls (real rsync, stub wp)', () => {
  beforeAll(() => fakeRemote());
  afterAll(async () => {
    await killStalled();
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  beforeEach(async () => {
    for (const d of [path.join(tmp, 'remote'), path.join(tmp, 'local'), path.join(tmp, 'scratch')]) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    for (const f of ['STALL', 'DELAY', 'WP_MODE', 'stalled.pids']) await rm(path.join(ctrl, f), { force: true });
    for (const f of await readdir(logs)) await rm(path.join(logs, f), { force: true });
    await put(root, { 'wp-config.php': '<?php // remote\n', 'wp-content/uploads/a.txt': 'remote a\n', 'old.txt': 'old\n' });
    await mkdir(remoteHome, { recursive: true });
    await put(localRoot, { 'wp-content/uploads/new.txt': 'local new\n' });
  });
  afterEach(() => killStalled());

  it('connect: an ssh that never answers is killed (SYNC_STEP_TIMEOUT connect), its master stopped', async () => {
    await stall('echo navette-ok');
    const t = transport({ connect: STEP_MS });
    const ctx = createTestContext();
    const err = await expectStepTimeout(t.connect(ctx), 'connect');
    expect(err.message).toBe(`Timed out after 0.6 s while connecting to ${label()}`);
    await expectStalledKilled();
    // The next attempt opens a fresh connection (another control path).
    await rm(path.join(ctrl, 'STALL'));
    await t.connect(ctx);
    const paths = new Set((await sshCalls()).filter((c) => c.includes('echo navette-ok')).map(controlPathOf));
    expect(paths.size).toBe(2);
    await t.close();
    expect(await readdir(path.join(tmp, 'cm'))).toEqual([]);
  });

  it('probe: WP-CLI that never answers (SYNC_STEP_TIMEOUT probe); the verify probe after a push is the verify step', async () => {
    const t = transport({ probe: STEP_MS, verify: STEP_MS });
    const ctx = createTestContext();
    await stall('--skip-themes eval-file');
    await expectStepTimeout(t.probe(ctx), 'probe');
    await expectStalledKilled();
    await rm(path.join(ctrl, 'STALL'));
    expect(await t.probe(ctx)).toMatchObject({ home: 'https://remote.test', root });
    await stall('--skip-themes eval-file');
    await expectStepTimeout(t.probe(ctx, { refresh: true, step: 'verify' }), 'verify');
    await t.close();
  });

  it('list: an rsync dry run that never answers (SYNC_STEP_TIMEOUT list, at its fixed ceiling)', async () => {
    const t = transport({}, { dryRunCeilingMs: STEP_MS });
    const ctx = createTestContext();
    await t.connect(ctx);
    await stall('rsync --server');
    const err = await expectStepTimeout(t.planFiles({ direction: 'pull', localRoot, filters: [], delete: false }, ctx), 'list');
    expect(err.message).toBe(`Timed out after 0.6 s while listing the files on ${label()}`); // a ceiling, not inactivity
    await expectStalledKilled();
    await t.close();
  });

  it("list: a dry run that stays silent longer than the list step's inactivity budget is not cut (push and pull)", async () => {
    const t = transport({ list: STEP_MS });
    const ctx = createTestContext();
    await t.connect(ctx);
    await delay(2, 'rsync --server'); // nothing comes back for 2 s: the remote side compares the tree
    let t0 = Date.now();
    const push = await t.planFiles({ direction: 'push', localRoot, filters: [], delete: false }, ctx);
    expect(Date.now() - t0).toBeGreaterThan(2_000);
    expect(push.changes.map((c) => `${c.action} ${c.path}`)).toEqual(['add wp-content/uploads/new.txt']);
    t0 = Date.now();
    const pull = await t.planFiles({ direction: 'pull', localRoot, filters: [], delete: false }, ctx);
    expect(Date.now() - t0).toBeGreaterThan(2_000);
    expect(pull.changes.map((c) => `${c.action} ${c.path}`)).toEqual(expect.arrayContaining(['add old.txt', 'add wp-content/uploads/a.txt']));
    await t.close();
  });

  it('transfer: a planned push whose rsync stalls (SYNC_STEP_TIMEOUT transfer); its local list file is removed', async () => {
    const t = transport({ transfer: STEP_MS });
    const ctx = createTestContext();
    const spec = { direction: 'push' as const, localRoot, filters: [], delete: false };
    const plan = await t.planFiles(spec, ctx);
    expect(plan.changes.map((c) => `${c.action} ${c.path}`)).toEqual(['add wp-content/uploads/new.txt']);
    await stall('rsync --server');
    await expectStepTimeout(t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) }), 'transfer');
    await expectStalledKilled();
    expect((await readdir(path.join(tmp, 'scratch'))).filter((n) => n.startsWith('files-from-'))).toEqual([]);
    expect(existsSync(path.join(root, 'wp-content/uploads/new.txt'))).toBe(false);
    await t.close();
  });

  it('transfer: a slow transfer that keeps printing progress is not cut', async () => {
    const t = transport({ transfer: 1_500 }, { rsyncPath: slowRsyncBin });
    const ctx = createTestContext();
    const spec = { direction: 'push' as const, localRoot, filters: [], delete: false };
    const plan = await t.planFiles(spec, ctx);
    const t0 = Date.now();
    const res = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) });
    expect(Date.now() - t0).toBeGreaterThan(3_000); // twice the budget, but never silent for 1.5 s
    expect(res.counts.add).toBe(1);
    expect(await readFile(path.join(root, 'wp-content/uploads/new.txt'), 'utf8')).toBe('local new\n');
    await t.close();
  });

  it('backup: a push backup download that stalls (SYNC_STEP_TIMEOUT backup)', async () => {
    const t = transport({ backup: STEP_MS });
    const ctx = createTestContext();
    await t.connect(ctx);
    await stall('rsync --server --sender');
    await expectStepTimeout(t.downloadFiles(['wp-content/uploads/a.txt'], path.join(tmp, 'local', 'backup'), ctx), 'backup');
    await expectStalledKilled();
    await t.close();
  });

  it('db-export: a stream that stops sending (SYNC_STEP_TIMEOUT db-export), no fallback through a file, no partial dump left', async () => {
    await mode('stall-export');
    const t = transport({ 'db-export': STEP_MS });
    const ctx = createTestContext();
    const dest = path.join(tmp, 'local', 'pull.sql.gz');
    await expectStepTimeout(t.dbExport(dest, ctx), 'db-export');
    await expectStalledKilled();
    expect(existsSync(dest)).toBe(false);
    expect((await wpCalls()).filter((c) => c.startsWith('db export'))).toEqual(['db export - --replace']);
    await t.close();
  });

  it('db-export: a slow stream that keeps sending is not cut', async () => {
    await mode('slow-export');
    const t = transport({ 'db-export': 1_500 });
    const ctx = createTestContext();
    const dest = path.join(tmp, 'local', 'pull.sql.gz');
    const t0 = Date.now();
    await t.dbExport(dest, ctx);
    expect(Date.now() - t0).toBeGreaterThan(3_000);
    expect(gunzipSync(await readFile(dest)).toString()).toContain('-- Dump completed');
    await t.close();
  });

  it('db-export through a file: an export that stops writing times out; the remote temp file is removed', async () => {
    await mode('stall-file-export');
    const t = transport({ 'db-export': STEP_MS }, { dbExportStrategy: 'file' });
    const ctx = createTestContext();
    await expectStepTimeout(t.dbExport(path.join(tmp, 'local', 'pull.sql.gz'), ctx), 'db-export');
    await expectStalledKilled();
    expect(await remoteTmp()).toEqual([]);
    await t.close();
  });

  it('db-export through a file: the growing remote file is progress', async () => {
    await mode('slow-file-export');
    const t = transport({ 'db-export': 1_200 }, { dbExportStrategy: 'file' });
    const ctx = createTestContext();
    const dest = path.join(tmp, 'local', 'pull.sql.gz');
    const t0 = Date.now();
    await t.dbExport(dest, ctx);
    expect(Date.now() - t0).toBeGreaterThan(3_000);
    expect(gunzipSync(await readFile(dest)).toString()).toContain('-- Dump completed');
    expect((await sshCalls()).some((c) => / wc -c \S+\/\.navette-tmp\/navette-\S+\.sql$/.test(c))).toBe(true);
    expect(await remoteTmp()).toEqual([]);
    await t.close();
  });

  it('db-import: an upload that stalls (SYNC_STEP_TIMEOUT db-import); the remote temp file is removed', async () => {
    const t = transport({ 'db-import': STEP_MS });
    const ctx = createTestContext();
    const sql = path.join(tmp, 'local', 'push.sql');
    await writeFile(sql, 'REPLACE INTO wp_options VALUES (2);\n');
    await t.probe(ctx);
    await stall('rsync --server');
    await expectStepTimeout(t.dbImport(sql, ctx), 'db-import');
    await expectStalledKilled();
    expect(await remoteTmp()).toEqual([]);
    expect((await sshCalls()).some((c) => / rm -f \S+\/\.navette-tmp\/navette-\S+\.sql$/.test(c))).toBe(true);
    await t.close();
  });

  it('db-import: a remote import slower than the step budget is not cut (past the point of no return: at least 6 h)', async () => {
    await mode('slow-import');
    const t = transport({ 'db-import': STEP_MS });
    const ctx = createTestContext();
    const sql = path.join(tmp, 'local', 'push.sql');
    await writeFile(sql, 'REPLACE INTO wp_options VALUES (2);\n');
    const t0 = Date.now();
    await t.dbImport(sql, ctx);
    expect(Date.now() - t0).toBeGreaterThan(2_000);
    expect(await readFile(path.join(logs, 'imported.sql'), 'utf8')).toBe('REPLACE INTO wp_options VALUES (2);\n');
    expect(await remoteTmp()).toEqual([]);
    await t.close();
  });

  it('db-import: a remote import that never ends times out at its ceiling, saying the database may be partially imported; cleanup reuses the master, which still answers', async () => {
    await mode('stall-import');
    const t = transport({ 'db-import': STEP_MS }, { importMinCeilingMs: STEP_MS });
    const ctx = createTestContext();
    const sql = path.join(tmp, 'local', 'push.sql');
    await writeFile(sql, 'REPLACE INTO wp_options VALUES (2);\n');
    const err = await expectStepTimeout(t.dbImport(sql, ctx), 'db-import');
    expect(err.message).toBe(
      `Timed out after 0.6 s while importing the database into ${label()}. The database on ${label()} may be partially imported (the import may also still be running): check the site before syncing again`,
    );
    expect(err).toMatchObject({ details: { importStarted: true } });
    await expectStalledKilled();
    expect(await remoteTmp()).toEqual([]);
    expect(ctx.lines).toContain(`[warn] The import may still be running on ${label()}: check the site before syncing again`);
    expect(ctx.lines).toContain(`[debug] The ssh connection to ${label()} still answers: cleaning up over it`);
    const calls = await sshCalls();
    const importPath = controlPathOf(calls.find((c) => c.includes(' wp db import '))!);
    const rmPath = controlPathOf(calls.find((c) => / rm -f /.test(c))!);
    expect(rmPath).toBe(importPath);
    await t.close();
  });

  it('cleanup after a timeout opens a fresh connection when the master no longer answers (the stuck one is stopped)', async () => {
    await mode('stall-import-wedge'); // the import parks, and so does every later command over its master
    const t = transport({ 'db-import': STEP_MS, connect: 2_000 }, { importMinCeilingMs: STEP_MS });
    const ctx = createTestContext();
    const sql = path.join(tmp, 'local', 'push.sql');
    await writeFile(sql, 'REPLACE INTO wp_options VALUES (2);\n');
    await expectStepTimeout(t.dbImport(sql, ctx), 'db-import');
    expect(await remoteTmp()).toEqual([]);
    expect(ctx.lines).toContain(`[info] The ssh connection to ${label()} no longer answers: cleaning up over a fresh connection`);
    const calls = await sshCalls();
    const stuck = controlPathOf(calls.find((c) => c.includes(' wp db import '))!);
    expect(calls.some((c) => c.includes(' -O exit ') && controlPathOf(c) === stuck)).toBe(true);
    const rm = calls.filter((c) => / rm -f /.test(c));
    expect(rm.length).toBe(1);
    expect(controlPathOf(rm[0]!)).not.toBe(stuck);
    await expectStalledKilled();
    await t.close();
    expect(await readdir(path.join(tmp, 'cm'))).toEqual([]);
  });

  it('remote-delete: a delete helper call that never answers (SYNC_STEP_TIMEOUT remote-delete); nothing is reported deleted', async () => {
    const t = transport({ 'remote-delete': STEP_MS });
    const ctx = createTestContext();
    const spec = { direction: 'push' as const, localRoot, filters: [], delete: true };
    const plan = await t.planFiles(spec, ctx);
    const deletes = plan.changes.filter((c) => c.action === 'delete').map((c) => c.path);
    expect(deletes).toEqual(expect.arrayContaining(['old.txt']));
    await mode('stall-delete');
    const err = await expectStepTimeout(t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) }), 'remote-delete');
    const details = (err as { details?: { done?: number; unknown?: string[]; notTried?: string[] } }).details;
    expect(details).toMatchObject({ done: 0, notTried: [] });
    expect([...(details?.unknown ?? [])].sort()).toEqual([...deletes].sort());
    await expectStalledKilled();
    expect(await readFile(path.join(root, 'old.txt'), 'utf8')).toBe('old\n');
    expect(await readFile(path.join(root, 'wp-content/uploads/new.txt'), 'utf8')).toBe('local new\n'); // writes come first
    await t.close();
  });

  it('remote-delete: a helper that keeps answering is not cut (each answer is progress)', async () => {
    await put(root, Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [`gone-${i}.txt`, `gone ${i}\n`])));
    const t = transport({ 'remote-delete': 1_000 });
    const ctx = createTestContext();
    const spec = { direction: 'push' as const, localRoot, filters: [], delete: true };
    const plan = await t.planFiles(spec, ctx);
    const deletes = plan.changes.filter((c) => c.action === 'delete').map((c) => c.path);
    expect(deletes.length).toBeGreaterThanOrEqual(8);
    await mode('slow-delete'); // one answer every 0.3 s: about 3 s in all
    const t0 = Date.now();
    const res = await t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) });
    expect(Date.now() - t0).toBeGreaterThan(2_000); // twice the budget, but never silent for 1 s
    expect(res.counts.delete).toBe(deletes.length);
    for (const p of deletes) expect(existsSync(path.join(root, p))).toBe(false);
    await t.close();
  });

  it('remote-delete: a helper that stops answering half-way times out with its report (done / unknown state / not tried)', async () => {
    await put(root, Object.fromEntries([1, 2, 3, 4].map((i) => [`gone-${i}.txt`, `gone ${i}\n`])));
    const t = transport({ 'remote-delete': STEP_MS });
    const ctx = createTestContext();
    const spec = { direction: 'push' as const, localRoot, filters: [], delete: true };
    const plan = await t.planFiles(spec, ctx);
    const deletes = plan.changes.filter((c) => c.action === 'delete').map((c) => c.path);
    await mode('stall-delete-after-2');
    const err = await expectStepTimeout(t.transferFiles(spec, ctx, { allowed: allowedOf(plan.changes) }), 'remote-delete');
    const details = (err as { details?: { done?: number; unknown?: string[]; notTried?: string[] } }).details;
    expect(details).toMatchObject({ step: 'remote-delete', done: 2, notTried: [] });
    expect(details?.unknown).toHaveLength(deletes.length - 2);
    const head = `Timed out after 0.6 s without progress while deleting files on ${label()}. 2 path(s) done before it stopped; unknown state: `;
    expect(err.message.startsWith(head), err.message).toBe(true);
    await expectStalledKilled();
    await t.close();
  });

  it('cache-flush: a flush that never ends is a warning that names the step (never a failed push)', async () => {
    await mode('stall-flush');
    const t = transport({ 'cache-flush': STEP_MS });
    const ctx = createTestContext();
    await t.connect(ctx);
    const warnings = await t.flushCaches(ctx);
    expect(warnings).toEqual([`Object cache flush failed: Timed out after 0.6 s while flushing the caches of ${label()}`]);
    await expectStalledKilled();
    await t.close();
  });
}, 60_000);

// ---------------------------------------------------------------------------
// WP Engine API steps and the engine's verify (fake transport, fake API)
// ---------------------------------------------------------------------------

/** Never answers until the call's signal aborts (then rejects with its reason, like the real client). */
function hang(signal: AbortSignal | undefined, seen: AbortSignal[]): Promise<never> {
  if (signal) seen.push(signal);
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')), { once: true });
  });
}

class HangingWpeApi extends FakeWpeApi {
  hangBackup = false;
  waitError: Error | undefined;
  backupDelayMs = 0;
  hangPurge: WpeCacheType[] = [];
  readonly signals: AbortSignal[] = [];
  override waitForBackup(installName: string, backupId: string, opts: WaitForBackupOptions): Promise<WpeBackup> {
    if (this.hangBackup) return hang(opts.signal, this.signals);
    if (this.waitError) return Promise.reject(this.waitError);
    const done = super.waitForBackup(installName, backupId, opts);
    return new Promise((r) => setTimeout(r, this.backupDelayMs)).then(() => done);
  }
  override purgeCache(installName: string, type: WpeCacheType, opts?: { signal?: AbortSignal }): Promise<void> {
    if (this.hangPurge.includes(type)) return hang(opts?.signal, this.signals);
    return super.purgeCache(installName, type);
  }
}

describe('WP Engine API steps and the verify step', () => {
  let dir: string;
  let site: Site;
  let fake: FakeTransport;
  let local: FakeLocal;
  let wpe: HangingWpeApi;
  const steps = (): { client: HangingWpeApi; install: string; backupPoint: boolean; purgeCache: boolean } => ({ client: wpe, install: 'acmestg', backupPoint: true, purgeCache: true });
  const deps = (extra: Partial<SyncDeps> = {}): SyncDeps => ({
    site,
    env: site.environments[0]!,
    local,
    dataDir: path.join(dir, 'data'),
    transport: fake,
    wpeApi: wpe,
    httpStatus: () => Promise.resolve(200),
    ...extra,
  });
  const push = { siteId: 'site-acme', envId: 'env-stg', direction: 'push' as const, files: { paths: [], delete: false }, db: { mode: 'full' as const } };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'navette-t111-'));
    const docroot = path.join(dir, 'public');
    await mkdir(docroot, { recursive: true });
    site = SiteSchema.parse({
      id: 'site-acme',
      slug: 'acme',
      name: 'Acme',
      root: dir,
      docroot,
      localUrl: 'https://acme.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      environments: [{ id: 'env-stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' } }],
    });
    fake = new FakeTransport();
    local = new FakeLocal(site, docroot);
    wpe = new HangingWpeApi(fake.calls);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('wpe-backup-point: a backup point that never completes is SYNC_STEP_TIMEOUT (the request is aborted)', async () => {
    wpe.hangBackup = true;
    const ctx = createTestContext();
    await expectStepTimeout(createWpeBackupPoint(steps(), 'files', site, ctx, { timeoutMs: 300 }), 'wpe-backup-point', 300, 'acmestg');
    expect(wpe.signals.every((s) => s.aborted)).toBe(true);
    expect(ctx.lines).toContain('[warn] WP Engine backup point of acmestg timed out: push aborted, nothing was written');
  });

  it("wpe-backup-point: the client's own deadline is the same step timeout; a slow backup within the ceiling completes", async () => {
    wpe.waitError = new WpeApiError('WPE_BACKUP_TIMEOUT', 'still "in_progress"');
    const err = await expectStepTimeout(createWpeBackupPoint(steps(), 'files', site, createTestContext(), { timeoutMs: 300 }), 'wpe-backup-point', 300, 'acmestg');
    expect(err.message).toBe('Timed out after 0.3 s while waiting for the WP Engine backup point of acmestg');
    wpe.waitError = undefined;
    wpe.backupDelayMs = 150;
    await expect(createWpeBackupPoint(steps(), 'files', site, createTestContext(), { timeoutMs: 1_000 })).resolves.toMatchObject({ kind: 'wpe-backup-point', name: 'bk-1' });
    expect(fake.calls).toContain('wpe:waitForBackup:acmestg:bk-1:1000');
  });

  it('a push whose backup point times out stops before anything is written (history: SYNC_STEP_TIMEOUT)', async () => {
    const plan = await planSync(push, deps(), createTestContext());
    fake.calls.length = 0;
    wpe.hangBackup = true;
    await expectStepTimeout(executeSync(plan, createTestContext(), deps({ stepTimeoutsMs: { 'wpe-backup-point': 300 } })), 'wpe-backup-point', 300, 'acmestg');
    const ops = fake.calls.map((c) => c.split(':')[0]);
    expect(ops).not.toContain('transferFiles');
    expect(ops).not.toContain('dbImport');
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    expect(entry).toMatchObject({ status: 'failed', error: { code: 'SYNC_STEP_TIMEOUT' } });
  });

  it('db-import: a remote import that timed out once started fails the push with the database backup taken before it', async () => {
    const timedOut = `Timed out after 21600 s while importing the database into ${fake.label}. The database on ${fake.label} may be partially imported (the import may also still be running): check the site before syncing again`;
    class ImportTimesOut extends FakeTransport {
      override async dbImport(srcFile: string): Promise<void> {
        await super.dbImport(srcFile);
        throw new NavetteError('SYNC_STEP_TIMEOUT', timedOut, { details: { step: 'db-import', seconds: 21600, endpoint: this.label, importStarted: true } });
      }
    }
    fake = new ImportTimesOut();
    wpe = new HangingWpeApi(fake.calls);
    const plan = await planSync(push, deps(), createTestContext());
    const err = await failure(executeSync(plan, createTestContext(), deps()));
    const [entry] = await readSyncHistory(path.join(dir, 'data'), site.id);
    const backup = entry?.backups.find((b) => b.kind === 'remote-db')?.path;
    expect(backup).toMatch(/pre-push\.sql\.gz$/);
    expect(err).toMatchObject({ code: 'SYNC_STEP_TIMEOUT', details: { step: 'db-import', importStarted: true, backup } });
    expect(err.message).toBe(`${timedOut}. Its database from before the push is backed up in ${backup}`);
    expect(entry).toMatchObject({ status: 'failed', error: { code: 'SYNC_STEP_TIMEOUT', message: err.message } });
  });

  it('db-import: any other import failure keeps its own message', async () => {
    fake.failImport = true;
    const plan = await planSync(push, deps(), createTestContext());
    const err = await failure(executeSync(plan, createTestContext(), deps()));
    expect(err.message).toBe('import failed');
  });

  it('cache-purge: a purge that never answers is a warning naming the step; the other purge still runs', async () => {
    wpe.hangPurge = ['object'];
    const ctx = createTestContext();
    const warnings = await purgeWpeCaches(steps(), ctx, { dataDir: path.join(dir, 'data'), stepTimeoutMs: 300 });
    expect(warnings).toEqual(['WP Engine object cache purge failed: Timed out after 0.3 s while purging the WP Engine cache of acmestg']);
    expect(fake.calls).toContain('wpe:purgeCache:acmestg:page');
    expect(wpe.signals.every((s) => s.aborted)).toBe(true);
  });

  it('verify: a site that never answers is a failed check naming the step (the push itself succeeded)', async () => {
    const plan = await planSync(push, deps(), createTestContext());
    const seen: AbortSignal[] = [];
    const httpStatus = (_url: string, opts?: { signal?: AbortSignal }): Promise<number> => hang(opts?.signal, seen);
    const result = await executeSync(plan, createTestContext(), deps({ httpStatus, stepTimeoutsMs: { verify: 300 } }));
    const check = result.verification.checks.find((c) => c.name === 'remote site responds');
    expect(check).toEqual({ name: 'remote site responds', ok: false, detail: 'GET https://acme.com/ failed: Timed out after 0.3 s while verifying https://acme.com' });
    expect(result.warnings).toContain('Verification failed: check the site');
    expect(seen.length).toBe(1);
    expect(seen[0]?.aborted).toBe(true);
    expect(fake.calls).toContain('probe:refresh'); // the remote probe of the verify step (SSH: its own `verify` timeout)
  });
});

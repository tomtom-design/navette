/*
 * Remote command lines vs WP Engine's SSH gateway, which splits the command line shell-style once more
 * (quote removal, no expansion) and re-joins the words with spaces before `bash -c` (T25). Every remote
 * command must be invariant under that split + re-join (so the gateway and a normal sshd run the same
 * thing) and still be a valid single shell command. The SshTransport flows also run end to end through a
 * local fake gateway (helpers/wpe-gateway.ts as `ssh`, a stub `wp`, real rsync and bash).
 */
import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertSafeRemotePath,
  EnvironmentSchema,
  exportTableArgs,
  isPlainRemoteWord,
  probeCommand,
  PROBE_PHP,
  PROBE_PHP_FILE,
  parseProbeHome,
  remoteCommand,
  remoteWpCommand,
  remoteWpWords,
  resolveSshEndpoint,
  shQuote,
  SshTransport,
} from '../src/index.js';
import type { Environment } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { gatewayRejoin, gatewaySplit } from './helpers/wpe-gateway.js';
import type { GatewayLogEntry } from './helpers/wpe-gateway.js';

const run = promisify(execFile);
const env = (host: Environment['host']): Environment => EnvironmentSchema.parse({ id: 'e1', name: 'staging', host });
const wpe = resolveSshEndpoint(env({ type: 'wpengine', install: 'acmedev' }));

/** `bash -n -c <cmd>`: syntax check only, nothing runs. */
function bashSyntax(cmd: string): { ok: boolean; stderr: string } {
  const r = spawnSync('/bin/bash', ['-n', '-c', cmd], { encoding: 'utf8' });
  return { ok: r.status === 0, stderr: r.stderr };
}

/** Invariant under the gateway's split + re-join, and a valid shell command. */
function expectGatewaySafe(cmd: string): void {
  expect(gatewayRejoin(cmd)).toBe(cmd);
  expect(bashSyntax(cmd)).toEqual({ ok: true, stderr: '' });
}

describe('gateway emulation (Python shlex.split, POSIX mode)', () => {
  // Expected values computed with python3 shlex.split in the test/remotes image.
  const cases: Array<[string, string[]]> = [
    [`cd /sites/x && wp eval 'echo "a" . f(1);'`, ['cd', '/sites/x', '&&', 'wp', 'eval', 'echo "a" . f(1);']],
    [`printf '[%s]' 'a b' "c\\"d" e\\ f; echo`, ['printf', '[%s]', 'a b', 'c"d', 'e f;', 'echo']],
    [`a "x\\ny" 'it'\\''s' ""`, ['a', 'x\\ny', "it's", '']],
    ['  lead   trail  ', ['lead', 'trail']],
    [`a"b"c 'd'e`, ['abc', 'de']],
    ['echo "\\$HOME" \'$HOME\' $HOME `id` $(id)', ['echo', '\\$HOME', '$HOME', '$HOME', '`id`', '$(id)']],
    [`x\\\\y "p\\\\q" 'r\\\\s'`, ['x\\y', 'p\\q', 'r\\\\s']],
    ['a\tb\nc', ['a', 'b', 'c']],
    ["'' x ''", ['', 'x', '']],
    ['a#b # c', ['a#b', '#', 'c']],
  ];
  it.each(cases)('splits %j like shlex', (input, words) => {
    expect(gatewaySplit(input)).toEqual(words);
  });

  it('rejects unbalanced quotes and a trailing backslash', () => {
    expect(() => gatewaySplit(`echo 'x`)).toThrow(/No closing quotation/);
    expect(() => gatewaySplit('echo x\\')).toThrow(/No escaped character/);
  });

  it('reproduces the WP Engine failure of the old probe command (dry run log, 2026-12-07)', () => {
    // The probe PHP of that day (PROBE_PHP has gained the database server since, T89) ...
    const probePhp =
      'echo "\\nNAVETTE_JSON:" . json_encode(array("home" => get_option("home"), "siteurl" => get_option("siteurl"), ' +
      '"abspath" => untrailingslashit(ABSPATH), "prefix" => $GLOBALS["wpdb"]->prefix, ' +
      '"multisite" => is_multisite(), "version" => get_bloginfo("version"))) . "\\n";';
    expect(PROBE_PHP.startsWith(probePhp.slice(0, probePhp.indexOf('"version"')))).toBe(true);
    // ... what the old code sent (remoteWpCommand used to shell-quote the PHP) ...
    const old = `cd /sites/acmedev && wp --skip-plugins --skip-themes eval ${shQuote(probePhp)}`;
    expect(bashSyntax(old).ok).toBe(true); // fine for a normal sshd
    // ... and the exact line bash -c reported on WP Engine.
    const fromLog =
      'cd /sites/acmedev && wp --skip-plugins --skip-themes eval echo "\\nNAVETTE_JSON:" . json_encode(array("home" => get_option("home"), ' +
      '"siteurl" => get_option("siteurl"), "abspath" => untrailingslashit(ABSPATH), "prefix" => $GLOBALS["wpdb"]->prefix, ' +
      '"multisite" => is_multisite(), "version" => get_bloginfo("version"))) . "\\n";';
    expect(gatewayRejoin(old)).toBe(fromLog);
    const syntax = bashSyntax(fromLog);
    expect(syntax.ok).toBe(false);
    expect(syntax.stderr).toContain("syntax error near unexpected token `('");
  });
});

describe('remote command builders are gateway-safe', () => {
  it('probe: PHP on stdin (wp eval-file -), plain words on the command line', () => {
    const cmd = probeCommand(wpe);
    expect(cmd).toBe('cd /sites/acmedev && wp --skip-plugins --skip-themes eval-file -');
    expectGatewaySafe(cmd);
    expect(PROBE_PHP_FILE.startsWith('<?php\n')).toBe(true);
    expect(PROBE_PHP_FILE).toContain(PROBE_PHP);

    const ssh = resolveSshEndpoint(env({ type: 'ssh', host: 'vps', user: 'deploy', root: '/srv/www/acme~1', wpCliPath: '/usr/local/bin/wp' }));
    const sshCmd = probeCommand(ssh);
    expect(sshCmd).toBe('echo NAVETTE_HOME: ; cd && pwd ; cd /srv/www/acme~1 && /usr/local/bin/wp --skip-plugins --skip-themes eval-file -');
    expectGatewaySafe(sshCmd);
  });

  it('parses $HOME after the marker line', () => {
    expect(parseProbeHome('motd line\nNAVETTE_HOME:\n/home/deploy\nNAVETTE_JSON:{}\n')).toBe('/home/deploy');
    expect(parseProbeHome('NAVETTE_HOME:\r\n/home/x\r\n')).toBe('/home/x');
    expect(parseProbeHome('NAVETTE_HOME:\nNAVETTE_JSON:{}\n')).toBeUndefined();
    expect(parseProbeHome('nothing')).toBeUndefined();
  });

  it('WP-CLI commands (tables, exports, import, caches)', () => {
    const cmds = [
      remoteWpCommand(wpe, ['db', 'size', '--tables', '--all-tables', '--size_format=b', '--format=json']),
      remoteCommand([...remoteWpWords(wpe, ['db', 'export', '-', '--replace', ...exportTableArgs({ tables: ['wp_posts', 'wp_options'] })]), '|', 'gzip', '-c']),
      remoteWpCommand(wpe, ['db', 'export', '/sites/acmedev/_wpeprivate/navette-20261207T120000Z-abc123.sql', '--replace', ...exportTableArgs({ excludeTables: ['wp_x'] })]),
      remoteWpCommand(wpe, ['db', 'import', '/sites/acmedev/_wpeprivate/navette-20261207T120000Z-abc123.sql']),
      remoteWpCommand(wpe, ['cache', 'flush']),
      remoteWpCommand(wpe, ['page-cache', 'flush']),
      remoteCommand(['mkdir', '-p', '-m', '700', '/home/deploy/.navette-tmp']),
      remoteCommand(['rm', '-f', '/home/deploy/.navette-tmp/navette-20261207T120000Z-abc123.sql']),
      remoteCommand(['echo', 'navette-ok']),
    ];
    for (const c of cmds) expectGatewaySafe(c);
    expect(cmds[1]).toBe('cd /sites/acmedev && wp db export - --replace --tables=wp_posts,wp_options | gzip -c');
  });

  it('refuses words that would need quoting (no silent mangling on the gateway)', () => {
    for (const bad of ['a b', "it's", 'x"y', '$HOME', '$(id)', '`id`', 'a;b', 'a&b', 'a|b', '*', 'x?', '[a]', '{a,b}', '~/x', '#c', 'a\\b', '']) {
      expect(isPlainRemoteWord(bad), bad).toBe(false);
      expect(() => remoteCommand(['echo', bad]), bad).toThrow(/Unsupported remote command argument/);
    }
    expect(() => remoteWpCommand(wpe, ['eval', 'echo "x";'])).toThrow(/SSH gateway/);
    expect(() => exportTableArgs({ tables: ['wp_$x'] })).toThrow(/table name/);
    expect(() => exportTableArgs({ excludeTables: ['a,b'] })).toThrow(/comma/);
    expect(() => resolveSshEndpoint(env({ type: 'ssh', host: 'h', user: 'u', root: '/srv/a', wpCliPath: '/opt/wp cli/wp' }))).toThrow(/WP-CLI path/);
  });

  it('remote paths accepted by assertSafeRemotePath are plain words', () => {
    for (const p of ['/sites/acme', '/home/u/.navette-tmp', '/srv/www/a+b@c~d-e_f.g', '/']) {
      const safe = assertSafeRemotePath(p);
      expect(isPlainRemoteWord(safe)).toBe(true);
      expectGatewaySafe(remoteCommand(['rm', '-f', safe]));
    }
  });
});

const RSYNC = ['/opt/homebrew/bin/rsync', '/usr/local/bin/rsync', '/usr/bin/rsync'].find((p) => existsSync(p));

describe.skipIf(!RSYNC)('SshTransport through a fake WP Engine gateway (local bash + rsync)', () => {
  const helper = fileURLToPath(new URL('./helpers/wpe-gateway.ts', import.meta.url));
  let tmp: string;
  let root: string;
  let remoteHome: string;
  let logs: string;
  let gatewayLog: string;
  let sshBin: string;

  const transport = (opts: { dbExportStrategy?: 'stream' | 'file' } = {}): SshTransport =>
    new SshTransport(env({ type: 'ssh', host: 'fake.test', user: 'deploy', root }), {
      sshPath: sshBin,
      controlDir: path.join(tmp, 'cm'),
      tmpDir: path.join(tmp, 'scratch'),
      home: tmp,
      ...opts,
    });
  const gatewayCalls = async (): Promise<GatewayLogEntry[]> =>
    (await readFile(gatewayLog, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as GatewayLogEntry);
  const wpCalls = async (): Promise<string[]> => (await readFile(path.join(logs, 'wp-calls.log'), 'utf8')).split('\n').filter(Boolean);

  beforeAll(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'nvgw-')));
    root = path.join(tmp, 'remote', 'site');
    remoteHome = path.join(tmp, 'remote', 'home');
    logs = path.join(tmp, 'logs');
    gatewayLog = path.join(logs, 'gateway.jsonl');
    const bin = path.join(tmp, 'remote-bin');
    for (const d of [root, path.join(root, 'wp-content', 'uploads'), remoteHome, logs, bin, path.join(tmp, 'local')]) await mkdir(d, { recursive: true });
    await writeFile(path.join(root, 'wp-config.php'), '<?php // remote\n');
    await writeFile(path.join(root, 'wp-content', 'uploads', 'a.txt'), 'remote a\n');
    // Stub WP-CLI on the "remote": checks it runs in the root, logs its argv, answers like WP-CLI.
    await writeFile(
      path.join(bin, 'wp'),
      `#!/bin/bash
LOGS=${shQuote(logs)}
printf '%s\\n' "$*" >> "$LOGS/wp-calls.log"
[ "$PWD" = ${shQuote(root)} ] || { echo "wp: not in the WordPress root ($PWD)" >&2; exit 1; }
while [ "\${1:-}" = --skip-plugins ] || [ "\${1:-}" = --skip-themes ]; do shift; done
dump() {
  cat <<'SQL'
-- MariaDB dump 10.19
REPLACE INTO wp_options VALUES (1,'siteurl','https://remote.test','yes');
-- Dump completed on 2026-12-07 12:00:00
SQL
}
case "$1 \${2:-}" in
  'eval-file -')
    cat > "$LOGS/eval-stdin.php"
    printf 'PHP Notice: noise\\nNAVETTE_JSON:{"home":"https://remote.test/","siteurl":"https://remote.test","abspath":"%s","prefix":"wp_","multisite":false,"version":"6.8","dbserver":"8.0.36"}\\n' "$PWD" ;;
  'db size') echo '[{"Name":"wp_options","Size":"2048 B"},{"Name":"wp_posts","Size":"1024 B"}]' ;;
  'db export') if [ "$3" = - ]; then dump; else dump > "$3"; fi ;;
  'db import') cp "$3" "$LOGS/imported.sql" ;;
  'cache flush') echo 'Success: The cache was flushed.' ;;
  *) echo "wp: unexpected $*" >&2; exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    sshBin = path.join(tmp, 'ssh');
    await writeFile(
      sshBin,
      `#!/bin/bash
export NAVETTE_FAKE_GATEWAY_LOG=${shQuote(gatewayLog)}
export NAVETTE_FAKE_REMOTE_HOME=${shQuote(remoteHome)}
export NAVETTE_FAKE_REMOTE_PATH=${shQuote(`${bin}:/usr/bin:/bin:/usr/sbin:/sbin`)}
exec ${shQuote(process.execPath)} ${shQuote(helper)} "$@"
`,
      { mode: 0o755 },
    );
  });

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it('the old quoted probe fails on the fake gateway exactly like on WP Engine', async () => {
    const t = transport();
    const ctx = createTestContext();
    const old = `cd ${root} && wp --skip-plugins --skip-themes eval ${shQuote(PROBE_PHP)}`;
    await expect(t.run(old, ctx)).rejects.toMatchObject({ result: { stderr: expect.stringContaining("syntax error near unexpected token `('") } });
    await t.close();
  });

  it('probe, DB export (stream and file), import, file plan/transfer, backup download, cache flush', { timeout: 60_000 }, async () => {
    await rm(gatewayLog, { force: true });
    const ctx = createTestContext();
    const t = transport();

    const info = await t.probe(ctx);
    expect(info).toMatchObject({ home: 'https://remote.test', siteUrl: 'https://remote.test', absPath: root, tablePrefix: 'wp_', wpVersion: '6.8' });
    expect(info.db).toEqual({ type: 'mysql', version: '8.0.36' }); // T89
    expect(await readFile(path.join(logs, 'eval-stdin.php'), 'utf8')).toBe(PROBE_PHP_FILE);
    expect(await t.privateDir(ctx)).toBe(`${remoteHome}/.navette-tmp`);

    expect(await t.dbTables(ctx)).toEqual([
      { name: 'wp_options', bytes: 2048 },
      { name: 'wp_posts', bytes: 1024 },
    ]);

    const streamed = path.join(tmp, 'local', 'stream.sql.gz');
    await t.dbExport(streamed, ctx, { tables: ['wp_options', 'wp_posts'] });
    expect(gunzipSync(await readFile(streamed)).toString()).toContain('REPLACE INTO wp_options');

    const viaFile = transport({ dbExportStrategy: 'file' });
    const filed = path.join(tmp, 'local', 'file.sql.gz');
    await viaFile.dbExport(filed, ctx, { excludeTables: ['wp_posts'] });
    expect(gunzipSync(await readFile(filed)).toString()).toContain('-- Dump completed');
    await viaFile.close();

    const sql = path.join(tmp, 'local', 'push.sql');
    await writeFile(sql, 'REPLACE INTO wp_options VALUES (2);\n');
    await t.dbImport(sql, ctx);
    expect(await readFile(path.join(logs, 'imported.sql'), 'utf8')).toBe('REPLACE INTO wp_options VALUES (2);\n');
    expect((await run('ls', ['-A', path.join(remoteHome, '.navette-tmp')])).stdout).toBe(''); // remote temp files removed

    const localRoot = path.join(tmp, 'local', 'site');
    await mkdir(localRoot, { recursive: true });
    const pull = { direction: 'pull' as const, localRoot, filters: [], delete: false };
    const plan = await t.planFiles(pull, ctx);
    expect(plan.changes.map((c) => c.path)).toEqual(expect.arrayContaining(['wp-config.php', 'wp-content/uploads/a.txt']));
    await t.transferFiles(pull, ctx);
    expect(await readFile(path.join(localRoot, 'wp-content', 'uploads', 'a.txt'), 'utf8')).toBe('remote a\n');

    await writeFile(path.join(localRoot, 'wp-content', 'uploads', 'b.txt'), 'local b\n');
    await t.transferFiles({ ...pull, direction: 'push' }, ctx);
    expect(await readFile(path.join(root, 'wp-content', 'uploads', 'b.txt'), 'utf8')).toBe('local b\n');

    const backup = path.join(tmp, 'local', 'backup');
    await t.downloadFiles(['wp-content/uploads/a.txt', 'wp-config.php'], backup, ctx);
    expect(await readFile(path.join(backup, 'wp-content', 'uploads', 'a.txt'), 'utf8')).toBe('remote a\n');

    expect(await t.flushCaches(ctx)).toEqual([]);
    await t.close();

    const wp = await wpCalls();
    expect(wp).toEqual(
      expect.arrayContaining([
        '--skip-plugins --skip-themes eval-file -',
        'db export - --replace --tables=wp_options,wp_posts',
        expect.stringMatching(/^db export \S+\/\.navette-tmp\/navette-\S+\.sql --replace --exclude_tables=wp_posts$/),
        expect.stringMatching(/^db import \S+\/\.navette-tmp\/navette-\S+\.sql$/),
        'cache flush',
      ]),
    );

    // Every command that crossed the gateway came out of its split + re-join unchanged and is valid shell.
    const calls = await gatewayCalls();
    for (const c of calls) {
      expect(c.joined, c.command).toBe(c.command);
      expect(bashSyntax(c.command), c.command).toEqual({ ok: true, stderr: '' });
    }
    const shapes = new Set(calls.map((c) => c.command.split(' ').slice(0, 2).join(' ')));
    expect([...shapes]).toEqual(expect.arrayContaining(['echo navette-ok', 'echo NAVETTE_HOME:', `cd ${root}`, 'mkdir -p', 'rm -f', 'rsync --server']));
  });
});

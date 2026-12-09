import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  countUpdates,
  enqueueUpdatesReport,
  ExecError,
  JobManager,
  mapPluginStatus,
  mapThemeStatus,
  parseCoreCheckUpdate,
  parseCoreVersion,
  parsePluginList,
  parseThemeList,
  readUpdatesReport,
  SiteSchema,
  updatesReport,
  updatesReportFile,
  UPDATES_WP_COMMANDS,
  UPDATES_WP_GLOBAL_FLAGS,
  UpdatesReportSchema,
  writeUpdatesReport,
} from '../src/index.js';
import type { Environment, ExecResult, JobContext, LocalTarget, RuntimeSiteStatus, Site, UpdatesRemote, UpdatesReport } from '../src/index.js';

// ---------------------------------------------------------------------------
// wp-cli JSON fixtures (what WP-CLI 3 prints with --format=json)
// ---------------------------------------------------------------------------

const CORE_VERSION = '7.1.5\n';
/** Two offers (minor + major): the newest wins. */
const CORE_CHECK_UPDATE =
  '[{"version":"7.2","update_type":"major","package_url":"https:\\/\\/downloads.wordpress.org\\/release\\/wordpress-7.2.zip"},' +
  '{"version":"7.1.6","update_type":"minor","package_url":"https:\\/\\/downloads.wordpress.org\\/release\\/wordpress-7.1.6.zip"}]';
const CORE_UP_TO_DATE_EMPTY = '';
const CORE_UP_TO_DATE_JSON = '[]';
const CORE_UP_TO_DATE_OLD_CLI = 'Success: WordPress is at the latest version.\n';

const PLUGINS = JSON.stringify([
  { name: 'akismet', title: 'Akismet Anti-spam: Spam Protection', status: 'active', version: '5.7.2', update_version: '5.8' },
  { name: 'hello', title: 'Hello Dolly', status: 'inactive', version: '1.7.2', update_version: '' },
  { name: 'acme-network-tools', title: 'Acme Network Tools', status: 'active-network', version: '2.0.0', update_version: null },
  { name: 'acme-loader', title: 'Acme Loader', status: 'must-use', version: '1.0', update_version: '' },
  { name: 'object-cache.php', title: 'Example Object Cache', status: 'dropin', version: '', update_version: '' },
]);
const PLUGINS_NONE = JSON.stringify([{ name: 'hello', title: 'Hello Dolly', status: 'inactive', version: '1.7.2', update_version: '' }]);

const THEMES = JSON.stringify([
  { name: 'acme-child', title: 'Acme Child', status: 'active', version: '1.0.0', update_version: '' },
  { name: 'twentytwentyfive', title: 'Twenty Twenty-Five', status: 'parent', version: '1.2', update_version: '1.5' },
  { name: 'twentytwentyfour', title: 'Twenty Twenty-Four', status: 'inactive', version: '1.6', update_version: '' },
]);

const ok = (stdout: string): ExecResult => ({ command: 'wp', exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 });
const failed = (stderr: string): ExecError =>
  new ExecError('EXEC_NONZERO', `Command failed (exit code 1): wp\n${stderr}`, { command: 'wp', exitCode: 1, signal: null, stdout: '', stderr, durationMs: 1 });

type CommandKey = keyof typeof UPDATES_WP_COMMANDS;
/** Answers per command (by its first two words), defaulting to the "updates available" fixtures. */
type Answers = Partial<Record<CommandKey, (signal: AbortSignal, args: readonly string[]) => Promise<ExecResult>>>;

const DEFAULT_OUTPUT: Record<CommandKey, string> = { coreVersion: CORE_VERSION, coreCheck: CORE_CHECK_UPDATE, plugins: PLUGINS, themes: THEMES };

function answer(args: readonly string[], answers: Answers, signal: AbortSignal): Promise<ExecResult> {
  const k = (Object.keys(UPDATES_WP_COMMANDS) as CommandKey[]).find((key) => UPDATES_WP_COMMANDS[key].slice(0, 2).join(' ') === args.slice(0, 2).join(' '));
  if (!k) return Promise.reject(new Error(`unexpected wp ${args.join(' ')}`));
  const custom = answers[k];
  return custom ? custom(signal, args) : Promise.resolve(ok(DEFAULT_OUTPUT[k]));
}

/** An older WP-CLI: refuses these flags like WP-CLI does ("unknown --<name> parameter"), else answers as usual. */
function oldWpCli(unknown: readonly string[]): Answers {
  const a: Answers = {};
  for (const k of Object.keys(UPDATES_WP_COMMANDS) as CommandKey[]) {
    a[k] = (_signal, args) => {
      const bad = args.filter((x) => unknown.includes(x.split('=')[0]!));
      if (bad.length > 0) return Promise.reject(failed(`Error: Parameter errors:\n${bad.map((b) => ` unknown ${b.split('=')[0]} parameter`).join('\n')}`));
      return Promise.resolve(ok(DEFAULT_OUTPUT[k]));
    };
  }
  return a;
}

/** Never answers; rejects when the signal aborts (a hung host). */
const hang = (signal: AbortSignal): Promise<ExecResult> =>
  new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new ExecError('EXEC_ABORTED', 'Aborted: wp')), { once: true }));

interface FakeLocal {
  local: LocalTarget;
  calls: Array<{ args: string[]; readOnly: boolean | undefined }>;
}

function fakeLocal(site: Site, answers: Answers = {}): FakeLocal {
  const calls: FakeLocal['calls'] = [];
  const local = {
    site,
    docroot: site.docroot,
    wp: (args: string[], ctx?: JobContext, o?: { readOnly?: boolean }) => {
      calls.push({ args, readOnly: o?.readOnly });
      return answer(args, answers, ctx?.signal ?? new AbortController().signal);
    },
  } as unknown as LocalTarget;
  return { local, calls };
}

interface FakeRuntime {
  runtime: { status: (s: Site) => Promise<RuntimeSiteStatus>; localTarget: (s: Site) => LocalTarget };
  statusCalls: number;
  started: boolean;
}

/** Only `status` and `localTarget` exist: nothing could start the site. */
function fakeRuntime(local: LocalTarget, state: RuntimeSiteStatus['state'] = 'running'): FakeRuntime {
  const r: FakeRuntime = {
    statusCalls: 0,
    started: false,
    runtime: {
      status: () => {
        r.statusCalls++;
        return Promise.resolve({ state });
      },
      localTarget: () => local,
    },
  };
  return r;
}

interface FakeRemote {
  remote: UpdatesRemote;
  calls: string[][];
  connected: number;
  closed: number;
}

function fakeRemote(answers: Answers = {}): FakeRemote {
  const r: FakeRemote = {
    calls: [],
    connected: 0,
    closed: 0,
    remote: {
      connect: () => {
        r.connected++;
        return Promise.resolve();
      },
      wp: (args, ctx) => {
        r.calls.push(args);
        return answer(args, answers, ctx?.signal ?? new AbortController().signal);
      },
      close: () => {
        r.closed++;
        return Promise.resolve();
      },
    },
  };
  return r;
}

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'navette-updates-'));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const ENV_STAGING: Environment = { id: 'env-stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' } };
const ENV_SSH: Environment = { id: 'env-dev', name: 'development', host: { type: 'ssh', host: 'dev.example.test', user: 'deploy', root: '/srv/acme' } };
const ENV_SFTP: Environment = {
  id: 'env-sftp',
  name: 'shared',
  host: { type: 'sftp', host: 'sftp.example.test', user: 'acme', root: '/public_html', secretRef: 'keychain:navette.sftp/acme@sftp.example.test', publicUrl: 'https://acme.example.test' },
};
const ENV_FTP: Environment = {
  id: 'env-ftp',
  name: 'legacy',
  host: { type: 'ftp', host: 'ftp.example.test', user: 'acme', root: '/public_html', secretRef: 'keychain:navette.ftp/acme@ftp.example.test', publicUrl: 'https://legacy.example.test' },
};

function makeSite(environments: Environment[] = []): Site {
  return SiteSchema.parse({
    id: 'site_acme',
    slug: 'acme-blog',
    name: 'Acme Blog',
    root: path.join(dataDir, 'sites', 'acme-blog'),
    docroot: path.join(dataDir, 'sites', 'acme-blog', 'app', 'public'),
    localUrl: 'https://acme-blog.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.2', webserver: 'nginx-fpm', database: { type: 'mysql', version: '8.0' } },
    environments,
  });
}

const NOW = new Date('2026-12-09T15:00:00.000Z');

describe('wp-cli output parsing', () => {
  it('core version and check-update: the newest offer, none when up to date (empty, [], old "Success:")', () => {
    expect(parseCoreVersion(CORE_VERSION)).toBe('7.1.5');
    expect(parseCoreVersion('PHP Notice: something\n7.1.5')).toBe('7.1.5');
    expect(() => parseCoreVersion('Error: not WordPress')).toThrow(expect.objectContaining({ code: 'UPDATES_PARSE_FAILED' }));
    expect(parseCoreCheckUpdate(CORE_CHECK_UPDATE)).toBe('7.2');
    expect(parseCoreCheckUpdate(CORE_UP_TO_DATE_EMPTY)).toBeUndefined();
    expect(parseCoreCheckUpdate(CORE_UP_TO_DATE_JSON)).toBeUndefined();
    expect(parseCoreCheckUpdate(CORE_UP_TO_DATE_OLD_CLI)).toBeUndefined();
    expect(parseCoreCheckUpdate(`PHP Deprecated: old code in a plugin\n${CORE_CHECK_UPDATE}`)).toBe('7.2');
    expect(() => parseCoreCheckUpdate('<html>gateway error</html>')).toThrow(expect.objectContaining({ code: 'UPDATES_PARSE_FAILED' }));
  });

  it('plugins: update available or not, active-network, must-use, dropin', () => {
    expect(parsePluginList(PLUGINS)).toEqual([
      { name: 'akismet', title: 'Akismet Anti-spam: Spam Protection', version: '5.7.2', update: '5.8', status: 'active' },
      { name: 'hello', title: 'Hello Dolly', version: '1.7.2', status: 'inactive' },
      { name: 'acme-network-tools', title: 'Acme Network Tools', version: '2.0.0', status: 'active' },
      { name: 'acme-loader', title: 'Acme Loader', version: '1.0', status: 'must-use' },
      { name: 'object-cache.php', title: 'Example Object Cache', version: '', status: 'dropin' },
    ]);
    expect(parsePluginList(PLUGINS_NONE).filter((p) => p.update)).toEqual([]);
    expect(parsePluginList('[]')).toEqual([]);
    expect(() => parsePluginList('')).toThrow(expect.objectContaining({ code: 'UPDATES_PARSE_FAILED' }));
    expect(() => parsePluginList('{"name":"x"}')).toThrow(expect.objectContaining({ code: 'UPDATES_PARSE_FAILED' }));
  });

  it('themes: active child, parent with an update, inactive', () => {
    expect(parseThemeList(THEMES)).toEqual([
      { name: 'acme-child', title: 'Acme Child', version: '1.0.0', status: 'active' },
      { name: 'twentytwentyfive', title: 'Twenty Twenty-Five', version: '1.2', update: '1.5', status: 'parent' },
      { name: 'twentytwentyfour', title: 'Twenty Twenty-Four', version: '1.6', status: 'inactive' },
    ]);
  });

  it('status mapping', () => {
    expect(['active', 'active-network', 'inactive', 'must-use', 'dropin', 'recently-active', undefined, null].map(mapPluginStatus)).toEqual([
      'active',
      'active',
      'inactive',
      'must-use',
      'dropin',
      'inactive',
      'inactive',
      'inactive',
    ]);
    expect(['active', 'parent', 'inactive', 'network', undefined].map(mapThemeStatus)).toEqual(['active', 'parent', 'inactive', 'inactive', 'inactive']);
  });

  it('every command is read-only, with --skip-plugins --skip-themes --context=cli (never admin context), plain words (WP Engine gateway)', () => {
    expect(UPDATES_WP_GLOBAL_FLAGS).toEqual(['--skip-plugins', '--skip-themes', '--context=cli']);
    for (const args of Object.values(UPDATES_WP_COMMANDS)) {
      expect(args.slice(-3)).toEqual(['--skip-plugins', '--skip-themes', '--context=cli']);
      expect(args).toContain('--context=cli');
      for (const a of args) expect(a).toMatch(/^[A-Za-z0-9_/.,:=@%+-]+$/);
      expect(['core version', 'core check-update', 'plugin list', 'theme list']).toContain(args.slice(0, 2).join(' '));
    }
    expect(UPDATES_WP_COMMANDS.plugins).toContain('--fields=name,title,status,version,update_version');
    expect(UPDATES_WP_COMMANDS.themes).toContain('--fields=name,title,status,version,update_version');
  });
});

describe('updatesReport', () => {
  it('local + WP Engine + SSH environments ok; SFTP and FTP unavailable (no shell); read-only local calls', async () => {
    const site = makeSite([ENV_STAGING, ENV_SSH, ENV_SFTP, ENV_FTP]);
    const l = fakeLocal(site);
    const rt = fakeRuntime(l.local);
    const remotes = new Map<string, FakeRemote>([
      ['env-stg', fakeRemote()],
      ['env-dev', fakeRemote({ coreCheck: () => Promise.resolve(ok(CORE_UP_TO_DATE_JSON)), plugins: () => Promise.resolve(ok(PLUGINS_NONE)) })],
    ]);
    const report = await updatesReport(site, { dataDir, runtime: rt.runtime, remote: (env) => remotes.get(env.id)!.remote, now: () => NOW });

    expect(report.generatedAt).toBe(NOW.toISOString());
    expect(report.locations.map((l) => [l.location === 'local' ? 'local' : l.location.envName, l.status, l.error?.code])).toEqual([
      ['local', 'ok', undefined],
      ['staging', 'ok', undefined],
      ['development', 'ok', undefined],
      ['shared', 'unavailable', 'NO_SHELL'],
      ['legacy', 'unavailable', 'NO_SHELL'],
    ]);
    const [local, staging, dev, sftp] = report.locations;
    expect(local).toMatchObject({ location: 'local', core: { version: '7.1.5', update: '7.2' } });
    expect(local!.plugins!.filter((p) => p.update).map((p) => `${p.name} ${p.version} -> ${p.update} (${p.status})`)).toEqual(['akismet 5.7.2 -> 5.8 (active)']);
    expect(local!.themes!.find((t) => t.status === 'parent')).toMatchObject({ name: 'twentytwentyfive', update: '1.5' });
    expect(staging).toMatchObject({ location: { envId: 'env-stg', envName: 'staging' }, core: { version: '7.1.5', update: '7.2' } });
    expect(dev!.core).toEqual({ version: '7.1.5' });
    expect(countUpdates(dev!)).toEqual({ core: 0, plugins: 0, themes: 1 });
    expect(sftp).toEqual({ location: { envId: 'env-sftp', envName: 'shared' }, status: 'unavailable', error: { code: 'NO_SHELL', message: 'Not available without a shell (SFTP)' } });
    expect(countUpdates(report)).toEqual({ core: 2, plugins: 2, themes: 3 });

    // local: the four commands, all promised read-only; remote: one connection each, closed
    expect(l.calls.map((c) => c.args)).toEqual([UPDATES_WP_COMMANDS.coreVersion, UPDATES_WP_COMMANDS.coreCheck, UPDATES_WP_COMMANDS.plugins, UPDATES_WP_COMMANDS.themes]);
    expect(l.calls.every((c) => c.readOnly === true)).toBe(true);
    expect(l.calls.every((c) => c.args.includes('--context=cli'))).toBe(true);
    for (const r of remotes.values()) {
      expect(r.calls).toEqual([UPDATES_WP_COMMANDS.coreVersion, UPDATES_WP_COMMANDS.coreCheck, UPDATES_WP_COMMANDS.plugins, UPDATES_WP_COMMANDS.themes]);
      expect([r.connected, r.closed]).toEqual([1, 1]);
    }
    expect(UpdatesReportSchema.parse(report)).toEqual(report);
  });

  it('a stopped local site is unavailable (SITE_NOT_RUNNING): never started, no wp call', async () => {
    const site = makeSite([ENV_STAGING]);
    const l = fakeLocal(site);
    const rt = fakeRuntime(l.local, 'stopped');
    const r = fakeRemote();
    const report = await updatesReport(site, { dataDir, runtime: rt.runtime, remote: () => r.remote });
    expect(report.locations[0]).toMatchObject({ location: 'local', status: 'unavailable', error: { code: 'SITE_NOT_RUNNING' } });
    expect(report.locations[0]!.core).toBeUndefined();
    expect(report.locations[0]!.error!.message).toMatch(/not running \(stopped\)/);
    expect(rt.statusCalls).toBe(1);
    expect(l.calls).toEqual([]);
    expect(report.locations[1]!.status).toBe('ok');
  });

  it('a hung location times out alone (its command aborted); the others are reported', async () => {
    const site = makeSite([ENV_STAGING, ENV_SSH]);
    const l = fakeLocal(site);
    let aborted = false;
    const slow = fakeRemote({
      plugins: (signal) => {
        signal.addEventListener('abort', () => (aborted = true), { once: true });
        return hang(signal);
      },
    });
    const fast = fakeRemote();
    const t0 = Date.now();
    const report = await updatesReport(site, {
      dataDir,
      runtime: fakeRuntime(l.local).runtime,
      remote: (env) => (env.id === 'env-stg' ? slow.remote : fast.remote),
      timeoutMs: 150,
    });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(report.locations.map((x) => x.status)).toEqual(['ok', 'timeout', 'ok']);
    expect(report.locations[1]).toMatchObject({ error: { code: 'UPDATES_TIMEOUT' }, core: { version: '7.1.5', update: '7.2' } });
    expect(report.locations[1]!.plugins).toBeUndefined();
    expect(aborted).toBe(true);
    expect(slow.closed).toBe(1);
  });

  it("exec's own timeout is a timeout too", async () => {
    const site = makeSite();
    const l = fakeLocal(site, { themes: () => Promise.reject(new ExecError('EXEC_TIMEOUT', 'Timed out after 1000 ms: wp')) });
    const report = await updatesReport(site, { dataDir, local: l.local, runtime: fakeRuntime(l.local).runtime });
    expect(report.locations[0]).toMatchObject({ status: 'timeout', error: { code: 'UPDATES_TIMEOUT' } });
  });

  it('a failing command is an error for that location only, with what was read before it', async () => {
    const site = makeSite([ENV_SSH]);
    const l = fakeLocal(site, { plugins: () => Promise.reject(failed('PHP Warning: x\nError: Error establishing a database connection.')) });
    const notWp = fakeRemote({ coreVersion: () => Promise.reject(failed("Error: This does not seem to be a WordPress installation.\nPass --path=`path/to/wordpress` or run `wp core download`.")) });
    const report = await updatesReport(site, { dataDir, runtime: fakeRuntime(l.local).runtime, remote: () => notWp.remote });
    expect(report.locations[0]).toMatchObject({ status: 'error', error: { code: 'WP_CLI_FAILED' }, core: { version: '7.1.5', update: '7.2' } });
    expect(report.locations[0]!.error!.message).toMatch(/^wp plugin list failed: .*Error establishing a database connection/);
    expect(report.locations[0]!.themes).toBeUndefined();
    expect(report.locations[1]).toMatchObject({ status: 'error', error: { code: 'NOT_WORDPRESS' } });
    expect(notWp.closed).toBe(1);
  });

  it('a connection failure keeps its code', async () => {
    const site = makeSite([ENV_STAGING]);
    const l = fakeLocal(site);
    const r = fakeRemote();
    r.remote.connect = () => Promise.reject(Object.assign(new Error('Cannot connect to acmestg@acmestg.ssh.wpengine.net: Permission denied'), { code: 'SSH_CONNECT_FAILED' }));
    const report = await updatesReport(site, { dataDir, runtime: fakeRuntime(l.local).runtime, remote: () => r.remote });
    expect(report.locations[1]).toMatchObject({ status: 'error', error: { code: 'SSH_CONNECT_FAILED' } });
    expect(r.calls).toEqual([]);
    expect(r.closed).toBe(1);
  });

  it('an old WP-CLI without --force-check: retried once without it, --context=cli kept', async () => {
    const site = makeSite();
    const l = fakeLocal(site, { coreCheck: oldWpCli(['--force-check']).coreCheck! });
    const report = await updatesReport(site, { dataDir, runtime: fakeRuntime(l.local).runtime });
    expect(report.locations[0]).toMatchObject({ status: 'ok', core: { version: '7.1.5', update: '7.2' } });
    const checks = l.calls.filter((c) => c.args[1] === 'check-update').map((c) => c.args);
    expect(checks).toEqual([UPDATES_WP_COMMANDS.coreCheck, UPDATES_WP_COMMANDS.coreCheck.filter((a) => a !== '--force-check')]);
    expect(checks[1]).toContain('--context=cli');
  });

  it('an old WP-CLI without --context (pre-2.5, always cli context): retried once without it, then left out for that location', async () => {
    const site = makeSite([ENV_SSH]);
    const l = fakeLocal(site);
    const old = fakeRemote(oldWpCli(['--context']));
    const report = await updatesReport(site, { dataDir, runtime: fakeRuntime(l.local).runtime, remote: () => old.remote });
    expect(report.locations[1]).toMatchObject({ status: 'ok', core: { version: '7.1.5', update: '7.2' } });
    expect(report.locations[1]!.plugins).toHaveLength(5);
    expect(report.locations[1]!.themes).toHaveLength(3);
    const without = (args: readonly string[]): readonly string[] => args.filter((a) => a !== '--context=cli');
    expect(old.calls).toEqual([
      UPDATES_WP_COMMANDS.coreVersion,
      without(UPDATES_WP_COMMANDS.coreVersion),
      without(UPDATES_WP_COMMANDS.coreCheck),
      without(UPDATES_WP_COMMANDS.plugins),
      without(UPDATES_WP_COMMANDS.themes),
    ]);
    // the local site (a current WP-CLI) keeps it on every command
    expect(l.calls.every((c) => c.args.includes('--context=cli'))).toBe(true);
  });

  it('both unknown at once: one retry without both; any other parameter error is not retried', async () => {
    const site = makeSite();
    const both = fakeLocal(site, { coreCheck: oldWpCli(['--force-check', '--context']).coreCheck! });
    const report = await updatesReport(site, { dataDir, runtime: fakeRuntime(both.local).runtime });
    expect(report.locations[0]!.status).toBe('ok');
    const checks = both.calls.filter((c) => c.args[1] === 'check-update').map((c) => c.args);
    expect(checks).toHaveLength(2);
    expect(checks[1]).not.toContain('--force-check');
    expect(checks[1]).not.toContain('--context=cli');
    expect(both.calls.find((c) => c.args[0] === 'plugin')!.args).not.toContain('--context=cli');

    const other = fakeLocal(site, { plugins: () => Promise.reject(failed('Error: Parameter errors:\n unknown --fields parameter')) });
    const r2 = await updatesReport(site, { dataDir, runtime: fakeRuntime(other.local).runtime });
    expect(r2.locations[0]).toMatchObject({ status: 'error', error: { code: 'WP_CLI_FAILED' } });
    expect(other.calls.filter((c) => c.args[0] === 'plugin')).toHaveLength(1);
  });

  it('only the chosen environments; an unknown id is refused before anything runs', async () => {
    const site = makeSite([ENV_STAGING, ENV_SSH]);
    const l = fakeLocal(site);
    const seen: string[] = [];
    const report = await updatesReport(site, {
      dataDir,
      runtime: fakeRuntime(l.local).runtime,
      environments: ['env-dev'],
      remote: (env) => {
        seen.push(env.id);
        return fakeRemote().remote;
      },
    });
    expect(report.locations.map((x) => (x.location === 'local' ? 'local' : x.location.envId))).toEqual(['local', 'env-dev']);
    expect(seen).toEqual(['env-dev']);
    await expect(updatesReport(site, { dataDir, runtime: fakeRuntime(l.local).runtime, environments: ['env-nope'] })).rejects.toMatchObject({ code: 'ENV_NOT_FOUND' });
  });

  it('a cancel throws and caches nothing', async () => {
    const site = makeSite();
    const ac = new AbortController();
    const l = fakeLocal(site, {
      plugins: (signal) => {
        setTimeout(() => ac.abort(), 10);
        return hang(signal);
      },
    });
    await expect(updatesReport(site, { dataDir, runtime: fakeRuntime(l.local).runtime, signal: ac.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(await readUpdatesReport(dataDir, site.id)).toBeUndefined();
  });

  it('as a job: kind site.updates, exclusive per site, serializable result, progress per location', async () => {
    const site = makeSite([ENV_STAGING]);
    const l = fakeLocal(site);
    const jobs = new JobManager();
    const job = enqueueUpdatesReport(jobs, site, { dataDir, runtime: fakeRuntime(l.local).runtime, remote: () => fakeRemote().remote, now: () => NOW });
    const snap = await job.done;
    expect(snap.status).toBe('succeeded');
    expect(job.kind).toBe('site.updates');
    expect(JSON.parse(JSON.stringify(snap.result))).toEqual(job.result);
    const progress = job.getEvents().flatMap((e) => (e.type === 'progress' ? [`${e.current}/${e.total ?? ''}`] : []));
    expect(progress).toEqual(['0/2', '1/2', '2/2']);
    const logs = job.getEvents().flatMap((e) => (e.type === 'log' ? [e.message] : []));
    expect(logs.some((m) => m.startsWith('[staging] '))).toBe(true);
  });
});

describe('updates cache', () => {
  const report: UpdatesReport = {
    generatedAt: NOW.toISOString(),
    locations: [{ location: 'local', status: 'ok', core: { version: '7.1.5', update: '7.2' }, plugins: [], themes: [] }],
  };

  it('updatesReport caches the report: <dataDir>/updates/<siteId>.json, mode 0600, read back as is', async () => {
    const site = makeSite();
    const l = fakeLocal(site);
    const made = await updatesReport(site, { dataDir, runtime: fakeRuntime(l.local).runtime, now: () => NOW });
    const file = path.join(dataDir, 'updates', 'site_acme.json');
    expect(updatesReportFile(dataDir, site.id)).toBe(file);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readUpdatesReport(dataDir, site.id)).toEqual(made);
  });

  it('round-trip; missing, corrupt or invalid files read as undefined', async () => {
    await writeUpdatesReport(dataDir, 'site_acme', report);
    expect(await readUpdatesReport(dataDir, 'site_acme')).toEqual(report);
    expect(await readUpdatesReport(dataDir, 'site_other')).toBeUndefined();
    const file = updatesReportFile(dataDir, 'site_acme');
    await writeFile(file, '{"generatedAt": "2026-12-09T15:00:00.000Z", "locations": [');
    expect(await readUpdatesReport(dataDir, 'site_acme')).toBeUndefined();
    await writeFile(file, JSON.stringify({ generatedAt: 'yesterday', locations: [{ location: 'local', status: 'fine' }] }));
    expect(await readUpdatesReport(dataDir, 'site_acme')).toBeUndefined();
    expect(await readUpdatesReport(dataDir, '../escape')).toBeUndefined();
    expect(() => updatesReportFile(dataDir, '../escape')).toThrow(expect.objectContaining({ code: 'INVALID_ID' }));
  });

  it('a failed cache write is a warning: the report is still returned', async () => {
    const site = makeSite();
    const l = fakeLocal(site);
    await mkdir(path.join(dataDir, 'updates'), { recursive: true });
    await chmod(path.join(dataDir, 'updates'), 0o500);
    try {
      const jobs = new JobManager();
      const job = enqueueUpdatesReport(jobs, site, { dataDir, runtime: fakeRuntime(l.local).runtime });
      const snap = await job.done;
      expect(snap.status).toBe('succeeded');
      expect(job.getEvents().some((e) => e.type === 'log' && e.level === 'warn' && /Could not cache the updates report/.test(e.message))).toBe(true);
    } finally {
      await chmod(path.join(dataDir, 'updates'), 0o700);
    }
    expect(await readFile(path.join(dataDir, 'updates', 'site_acme.json'), 'utf8').catch(() => 'none')).toBe('none');
  });
});

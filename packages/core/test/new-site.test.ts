/*
 * New site (contract: .teams/shared/CONTRACTS.md#new-site): planNewSite blockers, createSite steps,
 * the admin password kept out of argv / logs / plan / result / registry, registry only after
 * success, rollback on failure and cancel, and the clone variant through the sync engine (fake
 * transport + fake local target). Temp dirs and a mocked DDEV exec only: no real DDEV or Docker.
 */
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSite,
  DdevRuntime,
  Job,
  NEW_SITE_STEPS,
  newSiteWpConfig,
  parseWpConfig,
  planNewSite,
  readSyncHistory,
  SiteRegistry,
  siteSetupState,
} from '../src/index.js';
import type {
  CreateSiteOptions,
  ExecFn,
  ExecOptions,
  ExecResult,
  JobContext,
  JobEvent,
  NewSiteInput,
  NewSitePlan,
  NewSiteResult,
  Site,
} from '../src/index.js';
import { testCtx } from './helpers/ctx.js';
import { reachedAt } from './helpers/ddev-docker.js';
import { FakeLocal, FakeTransport } from './helpers/fake-sync.js';
import { gated, holdLockElsewhere, lockHolder } from './helpers/site-lock.js';

const PASSWORD = 'Pa55 w0rd-$ecret\'"`';
const URL_8443 = 'https://acme.ddev.site:8443';

let base: string;
let sitesRoot: string;
let registry: SiteRegistry;
let home: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-new-site-'));
  sitesRoot = path.join(base, 'Sites Root');
  registry = new SiteRegistry({ dataDir: path.join(base, 'data') });
  home = path.join(base, 'home');
  await mkdir(path.join(home, '.ddev'), { recursive: true });
  await writeFile(path.join(home, '.ddev', 'global_config.yaml'), 'project_tld: ddev.site\nrouter_https_port: "8443"\n');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const envelope = (raw: unknown): string => JSON.stringify({ level: 'info', msg: '', raw });

interface Call {
  cmd: string;
  args: string[];
  cwd?: string;
  input?: string;
}

/**
 * DDEV mock: `ddev list` returns `projects`, Docker is up, `describe` says running at `url`, curl answers `http`.
 * `fail` makes the first call whose argv contains it throw (message `failMessage`, default `"<fail> failed"`);
 * `cancelOn` cancels the current job there. `languageList` answers `wp language core list --format=json`.
 */
function ddevMock(
  o: {
    projects?: unknown[];
    url?: string;
    state?: string;
    http?: string;
    fail?: string;
    failMessage?: string;
    listFails?: boolean;
    cancelOn?: string;
    languageList?: Array<{ language: string; english_name: string }>;
    onCall?: (c: Call) => void;
  } = {},
) {
  const calls: Call[] = [];
  let failed = false;
  const fn: ExecFn = (cmd, args = [], opts: ExecOptions = {}) => {
    const call: Call = {
      cmd,
      args: [...args],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.input !== undefined ? { input: String(opts.input) } : {}),
    };
    calls.push(call);
    o.onCall?.(call);
    const ok = (stdout = ''): Promise<ExecResult> => Promise.resolve({ command: cmd, exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 });
    const joined = args.join(' ');
    if (o.cancelOn && joined.includes(o.cancelOn)) currentJob?.cancel();
    if (o.fail && !failed && joined.includes(o.fail)) {
      failed = true;
      return Promise.reject(new Error(o.failMessage ?? `${o.fail} failed`));
    }
    if (cmd === 'curl') return ok(o.http ?? '200');
    if (args[0] === 'list') return o.listFails ? Promise.reject(new Error('ddev not installed')) : ok(envelope(o.projects ?? []));
    if (args[0] === 'describe') return ok(envelope({ name: 'acme', status: o.state ?? 'running', httpsurl: o.url ?? URL_8443 }));
    // `ddev start` decides: exit 0 = running, URL from the line it prints last
    if (args[0] === 'start') return ok(reachedAt(o.url ?? URL_8443));
    if (joined.includes('language core list')) return ok(JSON.stringify(o.languageList ?? []));
    if (joined.includes('core version')) return ok('6.8\n');
    return ok('');
  };
  return { calls, fn };
}

let currentJob: Job<NewSiteResult> | undefined;

const runtimeWith = (fn: ExecFn): DdevRuntime =>
  new DdevRuntime({ binaries: { ddev: '/bin/ddev', mkcert: '/bin/mkcert', docker: '/bin/docker' }, exec: fn, home });

const blankInput = (over: Partial<NewSiteInput> = {}): NewSiteInput => ({
  name: 'Acme Corp',
  source: { kind: 'blank', admin: { user: 'admin', email: 'admin@example.com', password: PASSWORD } },
  ...over,
});

async function plan(input: NewSiteInput, fn: ExecFn = ddevMock().fn): Promise<NewSitePlan> {
  return planNewSite(input, { runtime: runtimeWith(fn), registry, sitesRoot });
}

async function run(p: NewSitePlan, input: NewSiteInput, fn: ExecFn, extra: Partial<CreateSiteOptions> = {}) {
  const job = new Job<NewSiteResult>({ kind: 'site.create' });
  currentJob = job;
  const events: JobEvent[] = [];
  job.subscribe((e) => events.push(e));
  const snap = await job.run((ctx) => createSite(p, input, ctx, { runtime: runtimeWith(fn), registry, sitesRoot, verifyTimeoutMs: 0, ...extra }));
  const starts = events.flatMap((e) => (e.type === 'step-start' ? [e] : []));
  const titles = starts.filter((e) => !e.parentStepId).map((e) => e.title);
  const stepProgress = events.flatMap((e) => (e.type === 'progress' && e.unit === 'step' ? [[e.current, e.total, e.message]] : []));
  const failed = events.find((e) => e.type === 'step-end' && e.status !== 'succeeded' && !starts.find((s) => s.stepId === e.stepId)?.parentStepId);
  const failedTitle = failed?.type === 'step-end' ? starts.find((s) => s.stepId === failed.stepId)?.title : undefined;
  return { snap, job, events, titles, stepProgress, failedTitle };
}

const exists = (p: string): Promise<boolean> => lstat(p).then(
  () => true,
  () => false,
);

describe('planNewSite (read-only)', () => {
  it('plans a blank site: slug from the name, Local layout under the sites root, DDEV URL, defaults, steps; writes nothing', async () => {
    const mock = ddevMock();
    const p = await plan(blankInput(), mock.fn);
    expect(p).toMatchObject({
      slug: 'acme-corp',
      name: 'Acme Corp',
      root: path.join(sitesRoot, 'acme-corp'),
      docroot: path.join(sitesRoot, 'acme-corp', 'app', 'public'),
      url: 'https://acme-corp.ddev.site:8443',
      runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
      source: { kind: 'blank', locale: 'en_US', wpVersion: 'latest' },
      blockers: [],
    });
    expect(p.siteId).toMatch(/^site_[a-z0-9]+$/);
    expect(p.steps).toEqual(['folders', 'configure', 'start', 'download', 'install', 'verify'].map((id) => ({ id, title: NEW_SITE_STEPS[id as keyof typeof NEW_SITE_STEPS] })));
    expect(p.warnings.join('\n')).toContain('does not exist yet');
    expect(p.suggestedFolderName).toBeUndefined();
    expect(JSON.stringify(p)).not.toContain(PASSWORD);
    expect(await exists(sitesRoot)).toBe(false);
    expect(mock.calls.map((c) => c.args.join(' '))).toEqual(['list -j']);
  });

  it('honours slug, folder, runtime, locale and version', async () => {
    const p = await plan(
      blankInput({
        slug: 'acme',
        folderName: 'acme_site',
        runtime: { php: '8.3', webserver: 'apache-fpm', database: { type: 'mariadb', version: '10.11' } },
        source: { kind: 'blank', locale: 'fr_FR', wpVersion: '6.7.1', admin: { user: 'boss', email: 'b@example.com', password: 'x' } },
      }),
    );
    expect(p).toMatchObject({
      slug: 'acme',
      root: path.join(sitesRoot, 'acme_site'),
      url: 'https://acme.ddev.site:8443',
      runtime: { php: '8.3', webserver: 'apache-fpm', database: { type: 'mariadb', version: '10.11' } },
      source: { kind: 'blank', locale: 'fr_FR', wpVersion: '6.7.1' },
      blockers: [],
    });
  });

  it('an existing folder is a blocker with the first free suggestion', async () => {
    await mkdir(path.join(sitesRoot, 'acme-corp', 'mine'), { recursive: true });
    await mkdir(path.join(sitesRoot, 'acme-corp-2'), { recursive: true });
    const p = await plan(blankInput());
    expect(p.suggestedFolderName).toBe('acme-corp-3');
    expect(p.blockers).toEqual([`${path.join(sitesRoot, 'acme-corp')} already exists: use another folder name, e.g. acme-corp-3`]);
    expect(await readdir(path.join(sitesRoot, 'acme-corp'))).toEqual(['mine']);
    expect((await plan(blankInput({ folderName: 'acme-corp-3' }))).blockers).toEqual([]);
  });

  it('a slug taken in the registry or by another DDEV project is a blocker; an unreachable DDEV is only a warning', async () => {
    await registry.addSite({
      slug: 'acme-corp',
      name: 'Acme',
      root: path.join(base, 'elsewhere', 'acme'),
      docroot: path.join(base, 'elsewhere', 'acme', 'app', 'public'),
      localUrl: URL_8443,
      runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    });
    expect((await plan(blankInput())).blockers).toEqual([expect.stringContaining('a site with slug "acme-corp" already exists in Navette')]);

    const ddev = ddevMock({ projects: [{ name: 'other', approot: '/x' }, { name: 'acme', approot: '/somewhere/acme' }] });
    expect((await plan(blankInput({ slug: 'acme' }), ddev.fn)).blockers).toEqual([
      'a DDEV project named "acme" already exists at /somewhere/acme: choose another slug',
    ]);

    const down = await plan(blankInput({ slug: 'acme' }), ddevMock({ listFails: true }).fn);
    expect(down.blockers).toEqual([]);
    expect(down.warnings.join('\n')).toContain('could not list DDEV projects');
  });

  it('invalid input is reported as blockers (never echoing the password), not thrown', async () => {
    const p = await plan({
      name: 'Bad',
      slug: 'Bad_Slug',
      folderName: '../escape',
      runtime: { php: '8' },
      source: { kind: 'blank', locale: 'french', admin: { user: ' x', email: 'not-an-email', password: 'line1\nline2' } },
    });
    const text = p.blockers.join('\n');
    expect(text).toContain('(slug)');
    expect(text).toContain('(folderName)');
    expect(text).toContain('(runtime.php)');
    expect(text).toContain('(source.locale)');
    expect(text).toContain('(source.admin.user)');
    expect(text).toContain('(source.admin.email)');
    expect(text).toContain('admin password must not contain control characters');
    expect(JSON.stringify(p)).not.toContain('line1');
    expect((await plan({ name: '  ', source: { kind: 'blank', admin: { user: 'a', email: 'a@b.co', password: 'p' } } })).blockers.join()).toContain('name is required');
  });

  it('a site folder overlapping a registered site (or its Local folder) is a blocker', async () => {
    const root = path.join(sitesRoot, 'acme-corp');
    await registry.addSite({
      slug: 'parent',
      name: 'Parent',
      root: sitesRoot,
      docroot: path.join(sitesRoot, 'app', 'public'),
      localUrl: URL_8443,
      runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    });
    expect((await plan(blankInput())).blockers).toEqual([`destination ${root} overlaps the folder of site "parent" (${sitesRoot})`]);
  });

  it('plans a clone from an environment; one without a WP Engine install name, or SFTP, is blocked', async () => {
    const env = { name: 'production', host: { type: 'wpengine' as const, install: 'acmeprod' } };
    const p = await plan({ name: 'Acme Clone', source: { kind: 'environment', environment: env } });
    expect(p).toMatchObject({
      slug: 'acme-clone',
      source: { kind: 'environment', envName: 'production', label: 'acmeprod@acmeprod.ssh.wpengine.net:/sites/acmeprod' },
      blockers: [],
    });
    expect(p.steps.map((s) => s.id)).toEqual(['folders', 'configure', 'start', 'pull', 'verify']);

    const noInstall = await plan({ name: 'Acme Clone', source: { kind: 'environment', environment: { name: 'staging', host: { type: 'wpengine' } } } });
    expect(noInstall.blockers).toEqual(['environment "staging" has no WP Engine install name yet: set it before cloning']);
    expect(noInstall.source).toMatchObject({ kind: 'environment', envName: 'staging' });

    const sftp = await plan({
      name: 'Acme Clone',
      source: {
        kind: 'environment',
        environment: { name: 'prod', host: { type: 'sftp', host: 'h', user: 'u', root: '/public_html', secretRef: 'keychain:x', publicUrl: 'https://acme.com' } },
      },
    });
    expect(sftp.blockers.join()).toContain('SFTP');

    // T176: an ssh user or host starting with "-" is refused where the environment is typed in.
    const dash = await plan({ name: 'Acme Clone', source: { kind: 'environment', environment: { name: 'live', host: { type: 'ssh', host: '-oProxyCommand=x', user: 'u', root: '/srv/www' } } } });
    expect(dash.blockers.join('\n')).toMatch(/\(source\.environment\.host\.host\): must not start with "-"/);
    // T180: so is an ambiguous known_hosts list (a path with spaces mixed with other files, unquoted).
    const kh = await plan({
      name: 'Acme Clone',
      source: {
        kind: 'environment',
        environment: { name: 'live', host: { type: 'ssh', host: 'h', user: 'u', root: '/srv/www', ssh: { options: { UserKnownHostsFile: '/srv/my keys/kh ~/.ssh/known_hosts' } } } },
      },
    });
    expect(kh.blockers.join('\n')).toMatch(/\(source\.environment\.host\.ssh\.options\.UserKnownHostsFile\): .*quote or escape the file whose path has spaces/);
  });
});

describe('createSite: blank WordPress (mocked DDEV)', () => {
  it('creates folders, configures and starts DDEV, downloads and installs WordPress, verifies, then registers', async () => {
    const input = blankInput({ source: { kind: 'blank', locale: 'fr_FR', wpVersion: '6.7', admin: { user: 'boss', email: 'boss@example.com', password: PASSWORD } } });
    const p = await plan(input);
    const root = path.join(sitesRoot, 'acme-corp');
    let registryDuringRun: Site[] | undefined;
    const mock = ddevMock({
      onCall: (c) => {
        if (c.cmd === 'curl') void registry.listSites().then((s) => (registryDuringRun = s));
      },
    });
    const r = await run(p, input, mock.fn);

    expect(r.snap.error?.message).toBeUndefined();
    expect(r.snap.status).toBe('succeeded');
    const order = ['folders', 'configure', 'start', 'download', 'install', 'verify'] as const;
    expect(r.titles).toEqual(order.map((id) => NEW_SITE_STEPS[id]));
    expect(r.stepProgress).toEqual(order.map((id, i) => [i, 6, NEW_SITE_STEPS[id]]));

    // Local layout + a Local-style wp-config (database "db") + the DDEV project files
    expect((await readdir(root)).sort()).toEqual(['.ddev', 'app']);
    expect((await readdir(path.join(root, 'app'))).sort()).toEqual(['public', 'sql']);
    const cfg = parseWpConfig(await readFile(path.join(root, 'app', 'public', 'wp-config.php'), 'utf8'));
    expect(cfg.constants.DB_NAME).toEqual({ kind: 'literal', value: 'db' });
    expect(cfg.tablePrefix).toBe('wp_');
    const meta = JSON.parse(await readFile(path.join(root, '.ddev', 'navette.json'), 'utf8')) as { dbName: string; projectName: string };
    expect(meta).toMatchObject({ dbName: 'db', projectName: 'acme-corp' });
    expect(await readFile(path.join(root, '.ddev', 'config.yaml'), 'utf8')).toContain('docroot: "app/public"');

    // DDEV runs in the new folder; WP-CLI calls
    const ddev = mock.calls.filter((c) => c.cmd === '/bin/ddev' && c.args[0] !== 'list');
    for (const c of ddev) expect(c.cwd).toBe(root);
    const download = ddev.find((c) => c.args.includes('download'))!;
    // always en_US, whatever the target locale (WordPress.org's localized package can lag, T83)
    expect(download.args).toEqual(['exec', '--raw', '-d', '/var/www/html/app/public', '--', 'wp', 'core', 'download', '--locale=en_US', '--version=6.7']);
    const install = ddev.find((c) => c.args.join(' ').includes('core') && c.args.join(' ').includes('install'))!;
    // stdin is only forwarded without --raw: one bash word list, every argument single-quoted
    expect(install.args.slice(0, 3)).toEqual(['exec', '-d', '/var/www/html/app/public']);
    expect(install.args[3]).toBe(
      "'wp' 'core' 'install' '--url=https://acme.ddev.site:8443' '--title=Acme Corp' '--admin_user=boss' " +
        "'--admin_email=boss@example.com' '--skip-email' '--prompt=admin_password'",
    );
    expect(install.input).toBe(`${PASSWORD}\n`);
    // the locale is installed and activated separately, after the (always en_US) install
    const language = ddev.find((c) => c.args.includes('language'))!;
    expect(language.args).toEqual(['exec', '--raw', '-d', '/var/www/html/app/public', '--', 'wp', 'language', 'core', 'install', 'fr_FR', '--activate']);
    expect(mock.calls.find((c) => c.cmd === 'curl')?.args).toContain('acme.ddev.site:8443:127.0.0.1');

    // the password: only ever on stdin
    for (const c of mock.calls) expect(c.args.join(' ')).not.toContain('Pa55');
    expect(JSON.stringify(r.events)).not.toContain('Pa55');

    // registry: only after verify
    expect(registryDuringRun).toEqual([]);
    const result = r.job.result!;
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(JSON.stringify(result)).not.toContain('Pa55');
    expect(result).toMatchObject({ url: URL_8443, warnings: [], site: { id: p.siteId, slug: 'acme-corp', name: 'Acme Corp', root, localUrl: URL_8443, environments: [] } });
    expect(await registry.requireSite('acme-corp')).toEqual(result.site);
    expect(await readFile(registry.filePath, 'utf8')).not.toContain('Pa55');
    expect(await siteSetupState(result.site)).toBe('set-up');
  });

  it('en_US (the default): no language install call at all', async () => {
    const input = blankInput(); // no locale given: defaults to en_US
    const mock = ddevMock();
    const r = await run(await plan(input), input, mock.fn);
    expect(r.snap.status).toBe('succeeded');
    expect(r.job.result?.warnings).toEqual([]);
    expect(mock.calls.some((c) => c.args.includes('language'))).toBe(false);
  });

  it("a locale with no language pack yet for this WordPress version: kept in English, one warning, WPLANG set anyway so updates pick it up", async () => {
    const input = blankInput({ source: { kind: 'blank', locale: 'fr_FR', admin: { user: 'admin', email: 'admin@example.com', password: PASSWORD } } });
    const p = await plan(input);
    const mock = ddevMock({
      fail: 'language',
      failMessage: "Warning: Language 'fr_FR' not available.\nError: Language not installed.",
      languageList: [{ language: 'fr_FR', english_name: 'French (France)' }],
    });
    const r = await run(p, input, mock.fn);

    expect(r.snap.status).toBe('succeeded'); // never fatal for a blank site
    expect(r.failedTitle).toBeUndefined();
    const result = r.job.result!;
    expect(result.warnings).toEqual(["French (France) translation not available yet for WordPress 6.8; WordPress will update it when it's published"]);
    const warned = r.events.flatMap((e) => (e.type === 'log' && e.level === 'warn' ? [e.message] : []));
    expect(warned).toContain(result.warnings[0]);

    // WPLANG set anyway: the sanitize_option() guard is bypassed with a WPLANG constant in wp-config.php
    const cfg = await readFile(path.join(sitesRoot, 'acme-corp', 'app', 'public', 'wp-config.php'), 'utf8');
    expect(cfg).toContain("define( 'WPLANG', 'fr_FR' );");
    expect(mock.calls.some((c) => c.args.join(' ').includes("option update WPLANG fr_FR"))).toBe(true);
    expect(await registry.requireSite('acme-corp')).toEqual(result.site); // kept and registered, like any blank site that installs fine
  });

  it('any other failure of the language install (network…) is only a warning too, locale set anyway', async () => {
    const input = blankInput({ source: { kind: 'blank', locale: 'fr_FR', admin: { user: 'admin', email: 'admin@example.com', password: PASSWORD } } });
    const p = await plan(input);
    const mock = ddevMock({ fail: 'language', failMessage: 'cURL error 6: Could not resolve host' });
    const r = await run(p, input, mock.fn);

    expect(r.snap.status).toBe('succeeded');
    const result = r.job.result!;
    // no "language core list" entry configured: falls back to the locale code as the label
    expect(result.warnings).toEqual(['could not install the fr_FR language pack (cURL error 6: Could not resolve host); the site is set up in English for now']);
    const cfg = await readFile(path.join(sitesRoot, 'acme-corp', 'app', 'public', 'wp-config.php'), 'utf8');
    expect(cfg).toContain("define( 'WPLANG', 'fr_FR' );");
  });

  it('never logs the password, even without the job redaction', async () => {
    const input = blankInput();
    const p = await plan(input);
    const ctx = testCtx(); // records raw lines: no secret redaction
    const mock = ddevMock();
    const res = await createSite(p, input, ctx, { runtime: runtimeWith(mock.fn), registry, sitesRoot });
    expect(res.url).toBe(URL_8443);
    expect(ctx.lines.join('\n')).not.toContain('Pa55');
    expect(ctx.lines.join('\n')).toContain(NEW_SITE_STEPS.install);
  });

  it('a failed install rolls back: DDEV project and folders removed, registry untouched; a retry works', async () => {
    const input = blankInput();
    const p = await plan(input);
    const mock = ddevMock({ fail: 'install' });
    const r = await run(p, input, mock.fn);
    expect(r.snap.status).toBe('failed');
    expect(r.failedTitle).toBe(NEW_SITE_STEPS.install);
    expect(mock.calls.some((c) => c.args.join(' ') === 'delete --omit-snapshot --yes' && c.cwd === path.join(sitesRoot, 'acme-corp'))).toBe(true);
    expect(await exists(sitesRoot)).toBe(false); // created by the job, empty again: removed too
    expect(await registry.listSites()).toEqual([]);
    expect(JSON.stringify(r.events)).not.toContain('Pa55');

    const again = await run(await plan(input), input, ddevMock().fn);
    expect(again.snap.status).toBe('succeeded');
  });

  it('a verify failure (home page not 2xx/3xx) rolls back a blank site: the registry is only written after success', async () => {
    await mkdir(path.join(sitesRoot, 'keep-me'), { recursive: true });
    const input = blankInput();
    const p = await plan(input);
    const r = await run(p, input, ddevMock({ http: '500' }).fn);
    expect(r.snap.error?.code).toBe('SITE_CREATE_FAILED');
    expect(r.snap.error?.message).toContain('answered 500, expected 2xx or 3xx');
    expect(r.failedTitle).toBe(NEW_SITE_STEPS.verify);
    expect(await readdir(sitesRoot)).toEqual(['keep-me']); // the pre-existing sites root and its content stay
    expect(await registry.listSites()).toEqual([]);
  });

  it('verify accepts any 2xx or 3xx (a redirecting home page is a working site)', async () => {
    const input = blankInput();
    const r = await run(await plan(input), input, ddevMock({ http: '302' }).fn);
    expect(r.snap.status).toBe('succeeded');
    expect(r.job.result?.warnings).toEqual([]);
    expect(await registry.requireSite('acme-corp')).toEqual(r.job.result?.site);
  });

  it('a cancel mid-way rolls back (the cleanup still runs on a cancelled job)', async () => {
    const input = blankInput();
    const p = await plan(input);
    const mock = ddevMock({ cancelOn: 'download' });
    const r = await run(p, input, mock.fn);
    expect(r.snap.status).toBe('cancelled');
    expect(mock.calls.some((c) => c.args[0] === 'delete')).toBe(true);
    expect(await exists(path.join(sitesRoot, 'acme-corp'))).toBe(false);
    expect(await registry.listSites()).toEqual([]);
  });

  it('a failed `ddev start` fails the start step and rolls back', async () => {
    const input = blankInput();
    const r = await run(await plan(input), input, ddevMock({ fail: 'start -y' }).fn);
    expect(r.snap.status).toBe('failed');
    expect(r.snap.error?.message).toContain('start -y failed');
    expect(r.failedTitle).toBe(NEW_SITE_STEPS.start);
    expect(await exists(path.join(sitesRoot, 'acme-corp'))).toBe(false);
  });

  it('refuses before writing anything: existing folder, slug taken (registry or DDEV), bad input, stale plan', async () => {
    const input = blankInput();
    const p = await plan(input);

    await mkdir(path.join(sitesRoot, 'acme-corp', 'mine'), { recursive: true });
    const m1 = ddevMock();
    const dest = await run(p, input, m1.fn);
    expect(dest.snap.error?.code).toBe('SITE_CREATE_DEST_EXISTS');
    expect(dest.snap.error?.details).toMatchObject({ suggestedFolderName: 'acme-corp-2' });
    expect(dest.titles).toEqual([]);
    expect(m1.calls.every((c) => c.args[0] === 'list')).toBe(true);
    expect(await readdir(path.join(sitesRoot, 'acme-corp'))).toEqual(['mine']); // never touched, never rolled back
    await rm(path.join(sitesRoot, 'acme-corp'), { recursive: true });

    const ddev = await run(p, input, ddevMock({ projects: [{ name: 'acme-corp', approot: '/elsewhere' }] }).fn);
    expect(ddev.snap.error?.code).toBe('SITE_CREATE_SLUG_TAKEN');

    await registry.addSite({
      slug: 'acme-corp',
      name: 'Acme',
      root: path.join(base, 'elsewhere'),
      docroot: path.join(base, 'elsewhere', 'app', 'public'),
      localUrl: URL_8443,
      runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    });
    const taken = await run(p, input, ddevMock().fn);
    expect(taken.snap.error?.code).toBe('SITE_CREATE_SLUG_TAKEN');

    const badPw = blankInput({ slug: 'other', source: { kind: 'blank', admin: { user: 'a', email: 'a@b.co', password: 'Pa55\nword' } } });
    const bad = await run(await plan(badPw), badPw, ddevMock().fn);
    expect(bad.snap.error?.code).toBe('SITE_CREATE_BAD_INPUT');
    expect(bad.snap.error?.message).not.toContain('Pa55');

    const stale = await run(p, blankInput({ slug: 'renamed' }), ddevMock().fn);
    expect(stale.snap.error).toMatchObject({ code: 'SITE_CREATE_BAD_INPUT', message: 'the plan does not match this input: plan again' });
    expect((await readdir(sitesRoot)).sort()).toEqual([]);
  });

  it('newSiteWpConfig: fresh salts, the given prefix, refuses unsafe prefixes', () => {
    const a = newSiteWpConfig();
    const b = newSiteWpConfig('wpx_');
    expect(parseWpConfig(b).tablePrefix).toBe('wpx_');
    expect(parseWpConfig(a).constants.AUTH_KEY).not.toEqual(parseWpConfig(b).constants.AUTH_KEY);
    expect(parseWpConfig(a).constants.AUTH_KEY).toMatchObject({ kind: 'literal' });
    expect(() => newSiteWpConfig("x'; evil")).toThrow(/unsupported table prefix/);
  });
});

describe('createSite: clone from an environment (fake transport + fake local, real sync engine)', () => {
  class RecordingLocal extends FakeLocal {
    inputs: Array<{ args: string[]; input?: string }> = [];
    override wp(args: string[], _ctx?: JobContext, opts: { input?: string } = {}): Promise<ExecResult> {
      this.inputs.push({ args, ...(opts.input !== undefined ? { input: opts.input } : {}) });
      return super.wp(args);
    }
  }

  function cloneFixture(o: { prefix?: string; multisite?: boolean; failImport?: boolean } = {}) {
    const transport = new FakeTransport();
    transport.info = { ...transport.info, tablePrefix: o.prefix ?? 'wpx_', multisite: o.multisite ?? false, wpVersion: '6.6.2' };
    transport.changes = [{ path: 'wp-content/themes/acme/style.css', action: 'add', kind: 'file', bytes: 10 }];
    let local: RecordingLocal | undefined;
    const localTarget = (site: Site): RecordingLocal => {
      local = new RecordingLocal(site, site.docroot);
      local.home = site.localUrl;
      local.prefix = o.prefix ?? 'wpx_';
      local.failImport = o.failImport ?? false;
      return local;
    };
    const input: NewSiteInput = {
      name: 'Acme Clone',
      source: { kind: 'environment', environment: { name: 'production', url: 'https://acme.com', host: { type: 'wpengine', install: 'acmeprod' } } },
    };
    const extra: Partial<CreateSiteOptions> = { transport, localTarget, httpStatus: () => Promise.resolve(200), dataDir: path.join(base, 'data') };
    return { transport, input, extra, local: () => local! };
  }

  it('creates the skeleton with the remote table prefix, pulls files + DB (snapshot first), attaches the environment', async () => {
    const fx = cloneFixture();
    const p = await plan(fx.input);
    const mock = ddevMock();
    const r = await run(p, fx.input, mock.fn, fx.extra);
    expect(r.snap.error?.message).toBeUndefined();
    expect(r.titles).toEqual(['folders', 'configure', 'start', 'pull', 'verify'].map((id) => NEW_SITE_STEPS[id as keyof typeof NEW_SITE_STEPS]));
    // the sync engine's own steps are nested under "pull"
    const pullStep = r.events.find((e) => e.type === 'step-start' && e.title === NEW_SITE_STEPS.pull);
    const nested = r.events.flatMap((e) => (e.type === 'step-start' && pullStep?.type === 'step-start' && e.parentStepId === pullStep.stepId ? [e.title] : []));
    expect(nested).toEqual(expect.arrayContaining(['Back up destination', 'Transfer files', 'Database', 'Verify']));

    const root = path.join(sitesRoot, 'acme-clone');
    expect(parseWpConfig(await readFile(path.join(root, 'app', 'public', 'wp-config.php'), 'utf8')).tablePrefix).toBe('wpx_');
    // a full pull: files with --delete, then the whole database, local snapshot first
    expect(fx.transport.calls).toEqual(expect.arrayContaining(['probe', 'planFiles:pull:true', 'transferFiles:pull', 'dbExport:pull.sql.gz']));
    expect(fx.transport.calls).not.toContain('close'); // injected: owned by the caller
    const localCalls = fx.local().calls;
    expect(localCalls.findIndex((c) => c.startsWith('snapshot:navette-'))).toBeLessThan(localCalls.indexOf('dbImport'));
    expect(localCalls.some((c) => c.startsWith('searchReplace:'))).toBe(true);

    // placeholder WordPress first (same version as the remote), its random password only on stdin
    const download = fx.local().inputs.find((i) => i.args[1] === 'download')!;
    expect(download.args).toEqual(['core', 'download', '--locale=en_US', '--version=6.6.2']);
    const install = fx.local().inputs.find((i) => i.args[1] === 'install')!;
    expect(install.args).toContain('--prompt=admin_password');
    expect(install.input).toMatch(/^.{32}\n$/);
    const placeholder = install.input!.trim();
    expect(JSON.stringify(r.events)).not.toContain(placeholder);
    for (const i of fx.local().inputs) expect(i.args.join(' ')).not.toContain(placeholder);

    const site = await registry.requireSite('acme-clone');
    expect(site.environments).toEqual([{ id: expect.stringMatching(/^env_/), name: 'production', url: 'https://acme.com', host: { type: 'wpengine', install: 'acmeprod' } }]);
    expect(r.job.result).toMatchObject({ url: URL_8443, warnings: [], site: { id: p.siteId, environments: site.environments } });
    expect(await readSyncHistory(path.join(base, 'data'), p.siteId)).toEqual([
      expect.objectContaining({ direction: 'pull', status: 'succeeded', envName: 'production', db: { mode: 'full', tables: 2 } }),
    ]);
  });

  it('a clone whose home page answers 503 after the pull is registered and kept, with a warning (no rollback)', async () => {
    const fx = cloneFixture();
    const mock = ddevMock();
    const r = await run(await plan(fx.input), fx.input, mock.fn, { ...fx.extra, httpStatus: () => Promise.resolve(503) });
    expect(r.snap.error?.message).toBeUndefined();
    expect(r.snap.status).toBe('succeeded');
    expect(r.failedTitle).toBeUndefined();
    const result = r.job.result!;
    expect(result.warnings).toEqual([expect.stringContaining('answered 503, expected 2xx or 3xx')]);
    expect(result.warnings[0]).toContain('kept');
    const warned = r.events.flatMap((e) => (e.type === 'log' && e.level === 'warn' ? [e.message] : []));
    expect(warned).toContain(result.warnings[0]);
    expect(warned.join('\n')).not.toContain('removing the DDEV project');
    expect(mock.calls.some((c) => c.args[0] === 'delete')).toBe(false);
    expect(await exists(path.join(sitesRoot, 'acme-clone', 'app', 'public', 'wp-config.php'))).toBe(true);
    const site = await registry.requireSite('acme-clone');
    expect(site.environments).toEqual([expect.objectContaining({ name: 'production', host: { type: 'wpengine', install: 'acmeprod' } })]);
    expect(result.site).toEqual(site);
  });

  it('a clone whose home page redirects (301) succeeds without warnings', async () => {
    const fx = cloneFixture();
    const r = await run(await plan(fx.input), fx.input, ddevMock().fn, { ...fx.extra, httpStatus: () => Promise.resolve(301) });
    expect(r.snap.status).toBe('succeeded');
    expect(r.job.result?.warnings).toEqual([]);
    expect((await registry.requireSite('acme-clone')).environments).toHaveLength(1);
  });

  it('a failing pull rolls back (local snapshot restored by the engine, then the DDEV project and folder removed)', async () => {
    const fx = cloneFixture({ failImport: true });
    const mock = ddevMock();
    const r = await run(await plan(fx.input), fx.input, mock.fn, fx.extra);
    expect(r.snap.status).toBe('failed');
    expect(r.failedTitle).toBe(NEW_SITE_STEPS.pull);
    expect(fx.local().calls.some((c) => c.startsWith('restore:navette-'))).toBe(true);
    expect(mock.calls.some((c) => c.args[0] === 'delete')).toBe(true);
    expect(await exists(path.join(sitesRoot, 'acme-clone'))).toBe(false);
    expect(await registry.listSites()).toEqual([]);
  });

  it('pulls under its own create lock (the sync engine does not refuse itself) and releases it', async () => {
    const fx = cloneFixture();
    const p = await plan(fx.input);
    const seen: Array<Record<string, unknown> | undefined> = [];
    // called by the pull's own verify and by createSite's: both inside the job
    const httpStatus = async (): Promise<number> => (seen.push(await lockHolder(registry.dataDir, p.siteId)), 200);
    const r = await run(p, fx.input, ddevMock().fn, { ...fx.extra, httpStatus });
    expect(r.snap.error?.message).toBeUndefined();
    expect(fx.transport.calls).toContain('dbExport:pull.sql.gz');
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const holder of seen) expect(holder).toMatchObject({ op: 'create', jobId: r.job.id, pid: process.pid });
    expect(await lockHolder(registry.dataDir, p.siteId)).toBeUndefined();
    expect(await readSyncHistory(registry.dataDir, p.siteId)).toEqual([expect.objectContaining({ direction: 'pull', status: 'succeeded' })]);
  });

  it('refuses a multisite remote at configure, before DDEV starts', async () => {
    const fx = cloneFixture({ multisite: true });
    const mock = ddevMock();
    const r = await run(await plan(fx.input), fx.input, mock.fn, fx.extra);
    expect(r.snap.error?.code).toBe('SITE_CREATE_FAILED');
    expect(r.failedTitle).toBe(NEW_SITE_STEPS.configure);
    expect(mock.calls.some((c) => c.args[0] === 'start')).toBe(false);
    expect(await exists(path.join(sitesRoot, 'acme-clone'))).toBe(false);
    await expect(stat(sitesRoot)).rejects.toThrow();
  });
});

describe('createSite: per-site lock', () => {
  it('create vs create on the same plan: the second is refused naming the first, before doing anything; released after', async () => {
    const input = blankInput();
    const p = await plan(input);
    const g = gated(ddevMock().fn, (_cmd, args) => args[0] === 'start');
    const first = run(p, input, g.fn);
    const job = currentJob!;
    await g.reached;
    expect(await lockHolder(registry.dataDir, p.siteId)).toMatchObject({ op: 'create', pid: process.pid, jobId: job.id });

    const second = ddevMock();
    await expect(createSite(p, input, testCtx(), { runtime: runtimeWith(second.fn), registry, sitesRoot })).rejects.toMatchObject({
      code: 'SYNC_SITE_BUSY',
      message: expect.stringMatching(/^Another operation \(create, this process, since [^)]+\) is already running on this site$/),
    });
    expect(second.calls).toEqual([]);
    g.open();
    expect((await first).snap.status).toBe('succeeded');
    expect(await lockHolder(registry.dataDir, p.siteId)).toBeUndefined();
  });

  it('held by another process: refused before writing anything, naming the holder', async () => {
    const input = blankInput();
    const p = await plan(input);
    const pid = await holdLockElsewhere(registry.dataDir, p.siteId, 'create');
    const mock = ddevMock();
    const r = await run(p, input, mock.fn);
    expect(r.snap.error).toMatchObject({ code: 'SYNC_SITE_BUSY', message: `Another operation (create, pid ${pid}, since 2026-12-07T10:00:00.000Z) is running on this site` });
    expect(r.titles).toEqual([]);
    expect(mock.calls).toEqual([]);
    expect(await exists(sitesRoot)).toBe(false);
  });

  it('released after a failure (once the rollback ran) and after a cancel', async () => {
    const input = blankInput();
    const p = await plan(input);
    const failing = ddevMock({ fail: 'install' });
    let duringRollback: Record<string, unknown> | undefined;
    const fn: ExecFn = async (cmd, args = [], opts = {}) => {
      if (args[0] === 'delete') duringRollback = await lockHolder(registry.dataDir, p.siteId);
      return failing.fn(cmd, args, opts);
    };
    expect((await run(p, input, fn)).snap.status).toBe('failed');
    expect(duringRollback).toMatchObject({ op: 'create' });
    expect(await lockHolder(registry.dataDir, p.siteId)).toBeUndefined();

    expect((await run(p, input, ddevMock({ cancelOn: 'download' }).fn)).snap.status).toBe('cancelled');
    expect(await lockHolder(registry.dataDir, p.siteId)).toBeUndefined();
  });
});

describe('DdevLocalTarget stdin', () => {
  it('commands with input run through the container shell (ddev exec --raw drops stdin); others stay --raw', async () => {
    const mock = ddevMock();
    const site = { slug: 'acme', root: '/r', docroot: '/r/app/public' } as Site;
    const target = runtimeWith(mock.fn).localTarget(site);
    const ctx = testCtx();
    await target.wp(['eval', "echo 'x';"], ctx, { input: 'secret\n' });
    await target.wp(['option', 'get', 'home'], ctx);
    expect(mock.calls[0]).toMatchObject({ args: ['exec', '-d', '/var/www/html/app/public', `'wp' 'eval' 'echo '\\''x'\\'';'`], input: 'secret\n' });
    expect(mock.calls[1]!.args).toEqual(['exec', '--raw', '-d', '/var/www/html/app/public', '--', 'wp', 'option', 'get', 'home']);
  });
});

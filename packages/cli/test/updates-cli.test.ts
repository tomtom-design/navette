import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readUpdatesReport, SiteRegistry, UpdatesReportSchema } from '@navette/core';
import type { ExecResult, LocalTarget, RuntimeSiteStatus, Site, UpdatesRemote } from '@navette/core';
import { runCli } from '../src/program.js';
import { registerUpdatesCommand } from '../src/commands/updates.js';
import type { UpdatesCliDeps } from '../src/commands/updates.js';
import type { CliIO } from '../src/io.js';

let dataDir: string;
let site: Site;

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (t) => out.push(t), err: (t) => err.push(t), env: { NAVETTE_DATA_DIR: dataDir }, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
}

const runtimeBlock = { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' } as const;

async function addSite(registry: SiteRegistry, slug: string, environments: Parameters<SiteRegistry['addSite']>[0]['environments'] = []): Promise<Site> {
  const root = path.join(dataDir, 'sites', slug);
  return registry.addSite({ slug, name: slug, root, docroot: path.join(root, 'app', 'public'), localUrl: `https://${slug}.ddev.site:8443`, runtime: runtimeBlock, environments });
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'navette-cli-updates-'));
  site = await addSite(new SiteRegistry({ dataDir }), 'acme', [
    { id: 'env-stg', name: 'staging', host: { type: 'wpengine', install: 'acmestg' } },
    {
      id: 'env-sftp',
      name: 'shared',
      host: { type: 'sftp', host: 'sftp.example.test', user: 'acme', root: '/public_html', secretRef: 'keychain:navette.sftp/acme@sftp.example.test', publicUrl: 'https://acme.example.test' },
    },
  ]);
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

// wp-cli JSON fixtures
const OUT: Record<string, string> = {
  'core version': '7.1.5\n',
  'core check-update': '[{"version":"7.2","update_type":"major","package_url":"https:\\/\\/downloads.wordpress.org\\/release\\/wordpress-7.2.zip"}]',
  'plugin list': JSON.stringify([
    { name: 'akismet', title: 'Akismet Anti-spam: Spam Protection', status: 'active', version: '5.7.2', update_version: '5.8' },
    { name: 'hello', title: 'Hello Dolly', status: 'inactive', version: '1.7.2', update_version: '' },
  ]),
  'theme list': JSON.stringify([
    { name: 'acme-child', title: 'Acme Child', status: 'active', version: '1.0.0', update_version: '' },
    { name: 'twentytwentyfive', title: 'Twenty Twenty-Five', status: 'parent', version: '1.2', update_version: '1.5' },
  ]),
};
const UP_TO_DATE: Record<string, string> = { ...OUT, 'core check-update': '[]', 'plugin list': '[]', 'theme list': JSON.stringify([{ name: 'acme-child', status: 'active', version: '1.0.0', update_version: '' }]) };

function wpAnswer(answers: Record<string, string>) {
  return (args: string[]): Promise<ExecResult> =>
    Promise.resolve({ command: 'wp', exitCode: 0, signal: null, stdout: answers[args.slice(0, 2).join(' ')] ?? '', stderr: '', durationMs: 1 });
}

function deps(state: RuntimeSiteStatus['state'] = 'running', remoteAnswers = UP_TO_DATE): UpdatesCliDeps & { wpCalls: string[][] } {
  const wpCalls: string[][] = [];
  const local = { wp: (args: string[]) => (wpCalls.push(args), wpAnswer(OUT)(args)) } as unknown as LocalTarget;
  const remote: UpdatesRemote = { connect: () => Promise.resolve(), wp: wpAnswer(remoteAnswers), close: () => Promise.resolve() };
  return {
    wpCalls,
    runtime: () => ({ status: () => Promise.resolve<RuntimeSiteStatus>({ state }), localTarget: () => local }),
    remote: () => remote,
    now: () => new Date('2026-12-09T15:00:00.000Z'),
  };
}

/** The updates command alone, with fakes (never a real site or host). */
async function run(argv: string[], d: UpdatesCliDeps): Promise<{ code: number; io: ReturnType<typeof memoryIO> }> {
  const io = memoryIO();
  const program = new Command('navette')
    .option('--data-dir <dir>')
    .option('--verbose')
    .exitOverride()
    .configureOutput({ writeOut: (s) => io.out(s), writeErr: (s) => io.err(s) });
  registerUpdatesCommand(program, io, d);
  try {
    await program.parseAsync(argv, { from: 'user' });
    return { code: 0, io };
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return { code: 1, io };
  }
}

describe('navette updates', () => {
  it('is registered', async () => {
    const help = memoryIO();
    await runCli(['--help'], help);
    expect(help.stdout()).toMatch(/updates \[options\] \[slug\]/);
  });

  it('table: core version → update, plugins/themes with an update, unavailable SFTP, summary line', async () => {
    const { code, io } = await run(['updates', 'acme'], deps());
    expect(code).toBe(0);
    expect(io.stdout()).toBe(
      [
        'acme: updates checked 2026-12-09 15:00:00 UTC',
        '',
        'local (ok)',
        '  WordPress 7.1.5 → 7.2',
        '  TYPE    NAME              INSTALLED  AVAILABLE  STATUS',
        '  ------  ----------------  ---------  ---------  ------',
        '  plugin  akismet           5.7.2      5.8        active',
        '  theme   twentytwentyfive  1.2        1.5        parent',
        '',
        'staging (ok)',
        '  WordPress 7.1.5 (up to date)',
        '  Plugins and themes up to date (0 plugins, 1 theme)',
        '',
        'shared (unavailable): Not available without a shell (SFTP)',
        '',
        'Summary: 3 locations (2 ok, 1 unavailable); updates: 1 core, 1 plugin, 1 theme',
      ].join('\n'),
    );
    // the job's progress lines go to stderr, the report to stdout
    expect(io.stderr()).toMatch(/Checking for updates \(read-only\): local, staging, shared/);
  });

  it('--json: the report (cached too); --cached reads it back without running anything', async () => {
    const d = deps();
    const { code, io } = await run(['updates', 'acme', '--json'], d);
    expect(code).toBe(0);
    const report = UpdatesReportSchema.parse(JSON.parse(io.stdout()));
    expect(report.locations.map((l) => l.status)).toEqual(['ok', 'ok', 'unavailable']);
    expect(await readUpdatesReport(dataDir, site.id)).toEqual(report);

    const again = deps();
    const cached = await run(['updates', 'acme', '--cached', '--json'], again);
    expect(JSON.parse(cached.io.stdout())).toEqual(report);
    expect(again.wpCalls).toEqual([]);
  });

  it('--cached with no report yet', async () => {
    const { code, io } = await run(['updates', 'acme', '--cached'], deps());
    expect(code).toBe(0);
    expect(io.stdout()).toBe('acme: no updates report yet (run: navette updates acme)');
    expect((await run(['updates', 'acme', '--cached', '--json'], deps())).io.stdout()).toBe('null');
  });

  it('a stopped local site is reported unavailable, never started', async () => {
    const d = deps('stopped');
    const { code, io } = await run(['updates', 'acme'], d);
    expect(code).toBe(0);
    expect(io.stdout()).toMatch(/^local \(unavailable\): acme is not running \(stopped\): start it to check its updates$/m);
    expect(d.wpCalls).toEqual([]);
  });

  it('--all: every site, JSON array or text with an all-sites line', async () => {
    await addSite(new SiteRegistry({ dataDir }), 'globex');
    const json = await run(['updates', '--all', '--json'], deps());
    expect(json.code).toBe(0);
    const list = JSON.parse(json.io.stdout()) as Array<{ site: string; siteId: string; report: unknown }>;
    expect(list.map((x) => x.site)).toEqual(['acme', 'globex']);
    for (const x of list) UpdatesReportSchema.parse(x.report);

    const text = await run(['updates', '--all'], deps());
    expect(text.io.stdout()).toMatch(/^acme: updates checked/m);
    expect(text.io.stdout()).toMatch(/^globex: updates checked/m);
    expect(text.io.stdout()).toMatch(/^All sites: 2\/2 sites reported; updates: 2 core, 2 plugins, 2 themes$/m);
  });

  it('usage errors', async () => {
    expect((await run(['updates'], deps())).io.stderr()).toMatch(/give a site slug, or --all/);
    expect((await run(['updates', 'acme', '--all'], deps())).io.stderr()).toMatch(/not both/);
    expect((await run(['updates', 'acme', '--timeout', 'soon'], deps())).io.stderr()).toMatch(/--timeout: expected a number of seconds/);
    expect((await run(['updates', 'nope'], deps())).code).toBe(1);
  });
});

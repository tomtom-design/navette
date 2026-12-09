import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminLoginDir, SiteRegistry, writeProjectFiles } from '@navette/core';
import type { LocalTarget, RuntimeSiteStatus, Site } from '@navette/core';
import { runCli } from '../src/program.js';
import { registerWpAdminCommand } from '../src/commands/wp-admin.js';
import type { WpAdminDeps } from '../src/commands/wp-admin.js';
import type { CliIO } from '../src/io.js';

let dataDir: string;
let site: Site;

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (t) => out.push(t), err: (t) => err.push(t), env: { NAVETTE_DATA_DIR: dataDir }, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'navette-cli-wpadmin-'));
  const root = path.join(dataDir, 'sites', 'acme');
  const docroot = path.join(root, 'app', 'public');
  await mkdir(docroot, { recursive: true });
  await writeFile(path.join(docroot, 'wp-config.php'), "<?php\ndefine( 'DB_NAME', 'local' );\n");
  site = await new SiteRegistry({ dataDir }).addSite({
    slug: 'acme',
    name: 'Acme',
    root,
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.2', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
  });
  await writeProjectFiles(site);
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const USERS_JSON = '[{"user_login":"admin-two","display_name":"Admin Two","user_email":"two@example.test"}]';

function fakeRuntime(state: RuntimeSiteStatus['state'] = 'running'): NonNullable<WpAdminDeps['runtime']> {
  const wp = () => Promise.resolve({ stdout: USERS_JSON, stderr: '', exitCode: 0, durationMs: 1 } as never);
  return () => ({
    status: () => Promise.resolve<RuntimeSiteStatus>({ state, url: 'https://acme.ddev.site:8443' }),
    localTarget: () => ({ wp }) as unknown as LocalTarget,
  });
}

/** The wp-admin command alone, with a fake runtime and opener (never a real browser). */
async function run(argv: string[], deps: WpAdminDeps): Promise<{ code: number; io: ReturnType<typeof memoryIO> }> {
  const io = memoryIO();
  const program = new Command('navette')
    .option('--data-dir <dir>')
    .exitOverride()
    .configureOutput({ writeOut: (s) => io.out(s), writeErr: (s) => io.err(s) });
  registerWpAdminCommand(program, io, deps);
  try {
    await program.parseAsync(argv, { from: 'user' });
    return { code: 0, io };
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return { code: 1, io };
  }
}

/** The token files in `.ddev/navette-login/` (one per token). */
const storedEntries = async (): Promise<Array<{ hash: string; user?: string }>> => {
  const dir = adminLoginDir(site);
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.json'));
  return Promise.all(names.map(async (n) => JSON.parse(await readFile(path.join(dir, n), 'utf8')) as { hash: string; user?: string }));
};

describe('navette wp-admin', () => {
  it('is registered, and fails clearly for an unknown site', async () => {
    const help = memoryIO();
    await runCli(['--help'], help);
    expect(help.stdout()).toContain('wp-admin');
    const sub = memoryIO();
    await runCli(['wp-admin', '--help'], sub);
    for (const flag of ['--user', '--print', '--list-users']) expect(sub.stdout()).toContain(flag);
    const io = memoryIO();
    expect(await runCli(['wp-admin', 'nope', '--print'], io)).toBe(1);
    expect(io.stderr()).toMatch(/nope/);
  });

  it('--print prints the single-use URL; its token is stored hashed', async () => {
    const opened: string[] = [];
    const { code, io } = await run(['wp-admin', 'acme', '--print'], { runtime: fakeRuntime(), open: (u) => Promise.resolve(void opened.push(u)) });
    expect(code).toBe(0);
    expect(opened).toEqual([]);
    const url = io.stdout().trim();
    expect(url).toMatch(/^https:\/\/acme\.ddev\.site:8443\/\?navette_login=[A-Za-z0-9_-]{43}$/);
    const token = new URL(url).searchParams.get('navette_login') ?? '';
    expect(await storedEntries()).toEqual([expect.objectContaining({ hash: createHash('sha256').update(token).digest('hex') })]);
  });

  it('opens the URL (injected opener) and never prints it; --user is passed on', async () => {
    const opened: string[] = [];
    const { code, io } = await run(['wp-admin', 'acme', '--user', 'editor-one'], { runtime: fakeRuntime(), open: (u) => Promise.resolve(void opened.push(u)) });
    expect(code).toBe(0);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/\/\?navette_login=/);
    expect(io.stdout()).toBe('acme: opened WP Admin as editor-one (single-use link, valid 60 s)');
    expect(io.stdout()).not.toContain('navette_login');
    expect(await storedEntries()).toEqual([expect.objectContaining({ user: 'editor-one' })]);
  });

  it('--list-users prints the administrators (table or --json)', async () => {
    const text = await run(['wp-admin', 'acme', '--list-users'], { runtime: fakeRuntime() });
    expect(text.code).toBe(0);
    expect(text.io.stdout()).toMatch(/LOGIN\s+NAME\s+EMAIL/);
    expect(text.io.stdout()).toMatch(/admin-two\s+Admin Two\s+two@example\.test/);
    const json = await run(['wp-admin', 'acme', '--list-users', '--json'], { runtime: fakeRuntime() });
    expect(JSON.parse(json.io.stdout())).toEqual([{ login: 'admin-two', displayName: 'Admin Two', email: 'two@example.test' }]);
  });

  it('refuses a stopped site (nothing opened, no token written)', async () => {
    const opened: string[] = [];
    const { code, io } = await run(['wp-admin', 'acme'], { runtime: fakeRuntime('stopped'), open: (u) => Promise.resolve(void opened.push(u)) });
    expect(code).toBe(1);
    expect(io.stderr()).toMatch(/not running/);
    expect(opened).toEqual([]);
    expect(await storedEntries()).toEqual([]);
  });
});

/*
 * Agent driver for the Navette desktop app: `pnpm --filter desktop drive <command>`.
 *
 * Session model: `launch` starts the BUILT app (dist/) on scratch data with demo engines and a dev
 * CDP port (NAVETTE_DEBUG_PORT), in the background (NAVETTE_BACKGROUND=1, LSUIElement copy of
 * Electron: no window on screen, no focus change, no Dock icon), and records {pid, port} in
 * <session>/session.json. Every other
 * command reconnects over CDP (chromium.connectOverCDP), acts, and disconnects, so successive
 * commands hit the same running app. `attach <port>` records a session for an app someone else
 * started (read-only unless --allow-input). `quit` ends the session.
 *
 * Session folder: --session <dir>, else $NAVETTE_DRIVE_DIR, else <os tmp>/navette-drive.
 * Output is compact text: agents read it.
 */
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Browser, Page } from '@playwright/test';
import { chromium } from '@playwright/test';
import { debugState, findAppPage, waitForAppReady } from './lib/app.ts';
import { APP_DIR, appEnv, assertBuilt, assertScratchDir, electronBinary, scratchLayout, seedScratch } from './lib/scratch.ts';

const USAGE = `navette drive <command> [args] [--session <dir>]

  launch [--port N] [--fresh]         start the built app on scratch data (demo engines, in the background)
  attach <port> [--allow-input]       use an app already running with NAVETTE_DEBUG_PORT=<port>
  status                              session info, whether the app is alive
  snapshot [--all] [--selector css] [--depth N]
                                      aria snapshot (YAML-like text); an open dialog only, unless --all
  click <role> <name> [--exact] [--nth N] [--snap] [--timeout ms]
  fill <role> <name> <text> [--exact] [--nth N] [--snap]
  press <key> [--snap]                key in the page, e.g. Escape, Enter, Meta+K
  wait <role> <name> [--gone] [--timeout ms]
  screenshot <file.png>               capture the window
  state [key.path] [--json] [--full]  renderer store (dev hook window.__navetteDebug)
  logs [--lines N]                    main-process log tail + renderer console
  ipc <method> [json-args]            call the service through the real IPC bridge, e.g.
                                      ipc sites.list   ipc sites.theme '["<siteId>"]'
  quit [--keep]                       stop a launched app (and delete its scratch data unless --keep)

<name> is a case-insensitive substring of the accessible name; /regex/i works too.
Roles: button, link, textbox, checkbox, radio, tab, menuitem, dialog, heading, row, cell, ...`;

interface Session {
  mode: 'launched' | 'attached';
  port: number;
  pid?: number;
  root?: string;
  dataDir?: string;
  mainLog?: string;
  allowInput?: boolean;
  startedAt: string;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(['fresh', 'exact', 'snap', 'json', 'full', 'keep', 'gone', 'allow-input', 'all', 'help']);

function parseArgs(argv: string[]): { positional: string[]; flags: Map<string, string | true> } {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const [key, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (inline !== undefined) flags.set(key, inline);
      else if (BOOLEAN_FLAGS.has(key)) flags.set(key, true);
      else {
        const v = argv[++i];
        if (v === undefined) throw new UsageError(`--${key} needs a value`);
        flags.set(key, v);
      }
    } else positional.push(a);
  }
  return { positional, flags };
}

class UsageError extends Error {}

function intFlag(flags: Map<string, string | true>, name: string): number | undefined {
  const v = flags.get(name);
  if (v === undefined) return undefined;
  const n = typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} expects a non-negative integer`);
  return n;
}

// ---------------------------------------------------------------------------
// Session file
// ---------------------------------------------------------------------------

function sessionDir(flags: Map<string, string | true>): string {
  const flag = flags.get('session');
  const dir = typeof flag === 'string' ? flag : process.env.NAVETTE_DRIVE_DIR?.trim() || path.join(tmpdir(), 'navette-drive');
  return assertScratchDir(dir);
}

const sessionFile = (dir: string) => path.join(dir, 'session.json');

async function readSession(dir: string): Promise<Session | undefined> {
  try {
    return JSON.parse(await readFile(sessionFile(dir), 'utf8')) as Session;
  } catch {
    return undefined;
  }
}

async function requireSession(dir: string): Promise<Session> {
  const s = await readSession(dir);
  if (!s) throw new UsageError(`no session in ${dir}: run \`drive launch\` (or \`drive attach <port>\`) first`);
  return s;
}

/**
 * True while `pid` is still the app this driver launched (`<electron> <apps/desktop>`): a stale
 * session whose pid was reused by another process must never be signalled.
 */
function alive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 1) return false;
  try {
    const command = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    return command.includes(APP_DIR);
  } catch {
    return false; // no such process
  }
}

async function cdpUp(port: number): Promise<{ Browser?: string } | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok ? ((await res.json()) as { Browser?: string }) : undefined;
  } catch {
    return undefined;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => (addr && typeof addr === 'object' ? resolve(addr.port) : reject(new Error('no port'))));
    });
  });
}

function tail(file: string | undefined, lines: number): string[] {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-lines);
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

/** Default timeout for page actions (--timeout ms). */
let actionTimeout = 5_000;

async function withPage<T>(session: Session, fn: (page: Page, browser: Browser) => Promise<T>): Promise<T> {
  if (!(await cdpUp(session.port))) {
    throw new Error(`app not reachable on 127.0.0.1:${session.port}${session.mode === 'launched' ? ' (did it quit? `drive status`, `drive logs`)' : ''}`);
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${session.port}`, { timeout: 10_000 });
  try {
    const page = await findAppPage(browser);
    page.setDefaultTimeout(actionTimeout);
    return await fn(page, browser);
  } finally {
    // Over CDP this only disconnects: the app keeps running.
    await browser.close().catch(() => undefined);
  }
}

function nameMatcher(name: string): string | RegExp {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(name);
  return m ? new RegExp(m[1]!, m[2]) : name;
}

type Role = Parameters<Page['getByRole']>[0];

function byRole(page: Page, role: string, name: string, flags: Map<string, string | true>) {
  const loc = page.getByRole(role as Role, { name: nameMatcher(name), exact: flags.has('exact') });
  const nth = intFlag(flags, 'nth');
  return nth !== undefined ? loc.nth(nth) : loc;
}

function requireInput(session: Session): void {
  if (session.mode === 'attached' && !session.allowInput) {
    throw new UsageError(
      'attached session is read-only (it may be a real instance on real data): snapshot/state/logs/screenshot only. ' +
        'Re-attach with --allow-input only when the person running it asks for it.',
    );
  }
}

/**
 * Aria snapshot of the window. While a dialog (sheet) is open only the dialog is shown, since the
 * page behind it is inert (--all for everything).
 */
async function snapshotText(page: Page, flags: Map<string, string | true>): Promise<string> {
  const selector = flags.get('selector');
  const depth = intFlag(flags, 'depth');
  const opts = { timeout: 10_000, ...(depth !== undefined ? { depth } : {}) };
  if (typeof selector === 'string') return page.locator(selector).first().ariaSnapshot(opts);
  const dialogs = page.getByRole('dialog');
  const open = flags.has('all') ? 0 : await dialogs.count();
  if (open === 0) return page.locator('body').ariaSnapshot(opts);
  const parts = [`(dialog open: showing it only; --all for the whole window)`];
  for (let i = 0; i < open; i++) parts.push(await dialogs.nth(i).ariaSnapshot(opts));
  return parts.join('\n');
}

async function afterAction(page: Page, flags: Map<string, string | true>, done: string): Promise<void> {
  console.log(done);
  if (!flags.has('snap')) return;
  await page.waitForTimeout(250); // let React commit and transitions start
  console.log(await snapshotText(page, flags));
}

// ---------------------------------------------------------------------------
// State summary
// ---------------------------------------------------------------------------

interface DebugState {
  info?: { name: string; version: string; electron: string; backend: string; dataDir: string; isDev: boolean };
  settings?: Record<string, unknown>;
  sites: Array<{ id: string; slug: string; name: string; environments: Array<{ id: string; name: string; host: { type: string; install?: string; host?: string } }> }>;
  sitesLoaded: boolean;
  statuses: Record<string, { state: string }>;
  jobs: Record<string, { id: string; kind: string; status: string; title?: string; meta?: { siteId?: string }; progress?: { current: number; total?: number } }>;
  jobEvents: Record<string, unknown[]>;
  selectedSiteId?: string;
  sheet?: Record<string, unknown>;
  quickOpen: boolean;
  activity: { open: boolean; jobId?: string };
  toasts: Array<{ kind: string; title: string; message?: string }>;
  [key: string]: unknown;
}

function summarizeState(s: DebugState): string {
  const out: string[] = [];
  const i = s.info;
  if (i) out.push(`app: ${i.name} ${i.version} · electron ${i.electron} · backend ${i.backend}${i.isDev ? ' · dev' : ''} · data ${i.dataDir}`);
  const selected = s.sites.find((x) => x.id === s.selectedSiteId);
  out.push(
    `ui: site=${selected ? selected.slug : '-'} · sheet=${s.sheet ? JSON.stringify(s.sheet) : '-'} · activity=${s.activity.open ? `open${s.activity.jobId ? ` (${s.activity.jobId})` : ''}` : 'closed'} · quickOpen=${s.quickOpen}`,
  );
  out.push(`sites (${s.sites.length}${s.sitesLoaded ? '' : ', loading'}):`);
  for (const site of s.sites) {
    const envs = site.environments.map((e) => `${e.name}[${e.host.type}${e.host.install ? `:${e.host.install}` : e.host.host ? `:${e.host.host}` : ''}]`).join(' ');
    out.push(`  ${site.id}  ${site.slug}  ${s.statuses[site.id]?.state ?? '?'}  ${envs}`);
  }
  const jobs = Object.values(s.jobs);
  out.push(`jobs (${jobs.length}):`);
  for (const j of jobs.slice(-12)) {
    const p = j.progress ? ` ${j.progress.current}/${j.progress.total ?? '?'}` : '';
    out.push(`  ${j.id}  ${j.kind}  ${j.status}${p}  site=${j.meta?.siteId ?? '-'}  events=${s.jobEvents[j.id]?.length ?? 0}`);
  }
  if (s.toasts.length) out.push(`toasts: ${s.toasts.map((t) => `${t.kind}: ${t.title}${t.message ? ` (${t.message})` : ''}`).join(' | ')}`);
  return out.join('\n');
}

function pick(obj: unknown, keyPath: string): unknown {
  let cur = obj;
  for (const k of keyPath.split('.').filter(Boolean)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdLaunch(dir: string, flags: Map<string, string | true>): Promise<void> {
  const existing = await readSession(dir);
  if (existing && (existing.mode === 'attached' ? await cdpUp(existing.port) : alive(existing.pid) && (await cdpUp(existing.port)))) {
    console.log(`already ${existing.mode}: port ${existing.port}${existing.pid ? ` pid ${existing.pid}` : ''} (drive quit first for a new one)`);
    return;
  }
  assertBuilt();
  if (flags.has('fresh')) await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const scratch = scratchLayout(dir);
  await seedScratch(scratch);

  const port = intFlag(flags, 'port') ?? (await freePort());
  const mainLog = path.join(dir, 'main.log');
  const fd = openSync(mainLog, 'a');
  const child = spawn(electronBinary(), [APP_DIR], {
    cwd: APP_DIR,
    // NAVETTE_EXPERIMENTAL_FTP=1 in the driver's env turns FTP on in the app it launches (appEnv strips it otherwise).
    env: appEnv(scratch, { NAVETTE_DEBUG_PORT: String(port), ...(process.env.NAVETTE_EXPERIMENTAL_FTP ? { NAVETTE_EXPERIMENTAL_FTP: process.env.NAVETTE_EXPERIMENTAL_FTP } : {}) }),
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  child.unref();
  const session: Session = { mode: 'launched', port, pid: child.pid, root: dir, dataDir: scratch.dataDir, mainLog, startedAt: new Date().toISOString() };
  await writeFile(sessionFile(dir), JSON.stringify(session, null, 2) + '\n');

  const end = Date.now() + 30_000;
  while (!(await cdpUp(port))) {
    if (!alive(child.pid)) throw new Error(`app exited during launch:\n${tail(mainLog, 20).join('\n')}`);
    if (Date.now() > end) throw new Error(`no CDP on 127.0.0.1:${port} after 30 s:\n${tail(mainLog, 20).join('\n')}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  await withPage(session, (page) => waitForAppReady(page, 30_000));
  console.log(`launched pid ${child.pid} · cdp 127.0.0.1:${port} · demo engines · background (no window on screen)`);
  console.log(`session ${dir} (data ${scratch.dataDir}, log ${mainLog})`);
}

async function cmdAttach(dir: string, positional: string[], flags: Map<string, string | true>): Promise<void> {
  const port = Number(positional[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError('attach <port>: the NAVETTE_DEBUG_PORT of the running app');
  const version = await cdpUp(port);
  if (!version) throw new Error(`nothing answers CDP on 127.0.0.1:${port} (start the app with NAVETTE_DEBUG_PORT=${port}, unpackaged)`);
  const existing = await readSession(dir);
  if (existing?.mode === 'launched' && alive(existing.pid)) throw new UsageError(`session ${dir} has a launched app: drive quit first, or use --session`);
  await mkdir(dir, { recursive: true });
  const session: Session = { mode: 'attached', port, allowInput: flags.has('allow-input'), startedAt: new Date().toISOString() };
  await withPage(session, () => Promise.resolve());
  await writeFile(sessionFile(dir), JSON.stringify(session, null, 2) + '\n');
  console.log(`attached to 127.0.0.1:${port} (${version.Browser ?? 'Electron'})${session.allowInput ? '' : ' · read-only'}`);
}

async function cmdStatus(dir: string): Promise<void> {
  const s = await readSession(dir);
  if (!s) {
    console.log(`no session in ${dir}`);
    return;
  }
  const up = !!(await cdpUp(s.port));
  console.log(`${s.mode} · port ${s.port}${s.pid ? ` · pid ${s.pid} ${alive(s.pid) ? 'alive' : 'dead'}` : ''} · cdp ${up ? 'up' : 'down'} · since ${s.startedAt}`);
  if (s.dataDir) console.log(`data ${s.dataDir} · log ${s.mainLog ?? '-'}`);
}

async function cmdQuit(dir: string, flags: Map<string, string | true>): Promise<void> {
  const s = await readSession(dir);
  if (!s) {
    console.log(`no session in ${dir}`);
    return;
  }
  if (s.mode === 'attached') {
    await rm(sessionFile(dir), { force: true });
    console.log(`detached from port ${s.port} (the app keeps running)`);
    return;
  }
  if (s.pid && alive(s.pid)) {
    process.kill(s.pid, 'SIGTERM');
    const end = Date.now() + 8_000;
    while (alive(s.pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 150));
    try {
      // Still there: kill its whole process group (spawned detached, so the group is the app's).
      if (alive(s.pid)) process.kill(-s.pid, 'SIGKILL');
    } catch {
      // gone meanwhile
    }
  }
  if (flags.has('keep')) {
    await rm(sessionFile(dir), { force: true });
    console.log(`quit pid ${s.pid} · kept ${dir}`);
  } else {
    await rm(dir, { recursive: true, force: true });
    console.log(`quit pid ${s.pid} · removed ${dir}`);
  }
}

interface RemoteValue {
  type: string;
  value?: unknown;
  description?: string;
  unserializableValue?: string;
  className?: string;
  preview?: { subtype?: string; overflow?: boolean; properties?: Array<{ name: string; value?: string }> };
}

interface ConsoleLine {
  ts: number;
  text: string;
}

/** Local HH:MM:SS.mmm */
function clock(ts: number): string {
  const d = new Date(ts);
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

async function rendererLogs(page: Page, limit: number): Promise<string[]> {
  // A fresh CDP session replays the console messages V8 kept for the page (up to ~1000).
  const cdp = await page.context().newCDPSession(page);
  const lines: ConsoleLine[] = [];
  const fmt = (a: RemoteValue): string => {
    if (a.value !== undefined) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
    const p = a.preview;
    if (p?.properties) {
      const more = p.overflow ? ', …' : '';
      return p.subtype === 'array'
        ? `[${p.properties.map((x) => x.value).join(', ')}${more}]`
        : `${a.className && a.className !== 'Object' ? `${a.className} ` : ''}{${p.properties.map((x) => `${x.name}: ${x.value}`).join(', ')}${more}}`;
    }
    return a.description ?? a.unserializableValue ?? a.type;
  };
  cdp.on('Runtime.consoleAPICalled', (e) => {
    lines.push({ ts: e.timestamp, text: `[renderer:${e.type}] ${e.args.map(fmt).join(' ')}` });
  });
  cdp.on('Runtime.exceptionThrown', (e) => {
    const d = e.exceptionDetails;
    const where = d.url ? ` (${d.url}:${d.lineNumber + 1})` : '';
    lines.push({ ts: e.timestamp, text: `[renderer:exception] ${d.exception?.description ?? d.text}${where}` });
  });
  await cdp.send('Runtime.enable');
  await page.waitForTimeout(300);
  await cdp.detach().catch(() => undefined);
  return lines
    .sort((a, b) => a.ts - b.ts)
    .slice(-limit)
    .map((l) => `${clock(l.ts)} ${l.text}`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  if (!command || command === 'help' || flags.has('help')) {
    console.log(USAGE);
    return;
  }
  const dir = sessionDir(flags);
  actionTimeout = intFlag(flags, 'timeout') ?? actionTimeout;

  switch (command) {
    case 'launch':
      return cmdLaunch(dir, flags);
    case 'attach':
      return cmdAttach(dir, positional, flags);
    case 'status':
      return cmdStatus(dir);
    case 'quit':
      return cmdQuit(dir, flags);
  }

  const session = await requireSession(dir);
  switch (command) {
    case 'snapshot':
      return withPage(session, async (page) => console.log(await snapshotText(page, flags)));

    case 'click': {
      requireInput(session);
      const [role, name] = positional;
      if (!role || name === undefined) throw new UsageError('click <role> <name>');
      return withPage(session, async (page) => {
        await byRole(page, role, name, flags).click();
        await afterAction(page, flags, `clicked ${role} "${name}"`);
      });
    }

    case 'fill': {
      requireInput(session);
      const [role, name, text] = positional;
      if (!role || name === undefined || text === undefined) throw new UsageError('fill <role> <name> <text>');
      return withPage(session, async (page) => {
        await byRole(page, role, name, flags).fill(text);
        await afterAction(page, flags, `filled ${role} "${name}"`);
      });
    }

    case 'press': {
      requireInput(session);
      const [key] = positional;
      if (!key) throw new UsageError('press <key>');
      return withPage(session, async (page) => {
        await page.keyboard.press(key);
        await afterAction(page, flags, `pressed ${key}`);
      });
    }

    case 'wait': {
      const [role, name] = positional;
      if (!role || name === undefined) throw new UsageError('wait <role> <name> [--gone]');
      const timeout = intFlag(flags, 'timeout') ?? 10_000; // waiting is the point: longer default
      return withPage(session, async (page) => {
        await byRole(page, role, name, flags).first().waitFor({ state: flags.has('gone') ? 'hidden' : 'visible', timeout });
        console.log(`${flags.has('gone') ? 'gone' : 'visible'}: ${role} "${name}"`);
      });
    }

    case 'screenshot': {
      const [file] = positional;
      if (!file) throw new UsageError('screenshot <file.png>');
      const out = assertScratchDir(path.resolve(file));
      await mkdir(path.dirname(out), { recursive: true });
      return withPage(session, async (page) => {
        await page.screenshot({ path: out, timeout: 15_000 });
        console.log(`saved ${out}`);
      });
    }

    case 'state':
      return withPage(session, async (page) => {
        const raw = await debugState<DebugState>(page);
        if (!raw) throw new Error('window.__navetteDebug is missing: not a dev build, or the renderer has not finished loading');
        const [key] = positional;
        if (!key && !flags.has('json') && !flags.has('full')) {
          console.log(summarizeState(raw));
          return;
        }
        // Job logs can hold thousands of events: counted unless --full.
        if (!flags.has('full')) raw.jobEvents = Object.fromEntries(Object.entries(raw.jobEvents).map(([id, ev]) => [id, [`${ev.length} events (--full to include)`]]));
        console.log(JSON.stringify(key ? pick(raw, key) : raw, null, 2) ?? 'undefined');
      });

    case 'logs': {
      const lines = intFlag(flags, 'lines') ?? 40;
      const main = tail(session.mainLog, lines);
      if (session.mode === 'launched') {
        console.log(`--- main (${session.mainLog}) ---`);
        console.log(main.length ? main.join('\n') : '(empty)');
      } else {
        console.log('--- main: not captured in attach mode (see the terminal running the app) ---');
      }
      return withPage(session, async (page) => {
        const renderer = await rendererLogs(page, lines);
        console.log('--- renderer console ---');
        console.log(renderer.length ? renderer.join('\n') : '(empty)');
      });
    }

    case 'ipc': {
      const [method, json] = positional;
      if (!method || !/^[a-z]+\.[A-Za-z]+$/.test(method)) throw new UsageError('ipc <namespace.method> [json-args]');
      const readOnly = /^[a-z]+\.(list|get|info|status|statusAll|health|hints|theme|states|history|events|editors|terminals|tables|planLocal)$/.test(method);
      if (!readOnly) requireInput(session);
      let args: unknown[] = [];
      if (json !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(json);
        } catch {
          throw new UsageError(`ipc: args must be JSON (an array of arguments, or one argument): ${json}`);
        }
        args = Array.isArray(parsed) ? parsed : [parsed];
      }
      return withPage(session, async (page) => {
        // The preload bridge (window.navette) → ipcMain → the same zod validation as the UI's calls.
        const result = await page.evaluate(
          async ([m, a]) => {
            const [ns, name] = m.split('.') as [string, string];
            const bridge = (globalThis as unknown as { navette?: Record<string, Record<string, unknown>> }).navette;
            const fn = bridge?.[ns]?.[name];
            if (typeof fn !== 'function') return { ok: false, error: { code: 'UNKNOWN_METHOD', message: `no bridge method ${m}` } };
            return await (fn as (...x: unknown[]) => Promise<unknown>)(...a);
          },
          [method, args] as [string, unknown[]],
        );
        console.log(JSON.stringify(result, null, flags.has('json') ? 2 : undefined));
      });
    }

    default:
      throw new UsageError(`unknown command ${command}\n\n${USAGE}`);
  }
}

/** Playwright errors carry a long call log: keep the gist (first line, target, what blocked it). */
function compactError(message: string): string {
  // eslint-disable-next-line no-control-regex
  const lines = message.replace(/\u001b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const keep = [lines[0] ?? 'error'];
  for (const re of [/^- waiting for /, /resolved to /, /intercepts pointer events/, /element is not (visible|enabled|stable)/]) {
    const hit = lines.find((l) => re.test(l));
    if (hit && !keep.includes(hit)) keep.push(`  ${hit.replace(/^- /, '')}`);
  }
  return keep.join('\n');
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err instanceof UsageError ? err.message : `error: ${compactError(err instanceof Error ? err.message : String(err))}`);
    process.exit(err instanceof UsageError ? 2 : 1);
  },
);

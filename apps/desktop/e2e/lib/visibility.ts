/*
 * Evidence that an agent-launched app stays out of the user's way (NAVETTE_BACKGROUND=1): for the
 * app's main process, no window on screen (CoreGraphics), no Dock icon (LaunchServices application
 * type "Foreground"), and never the frontmost app. macOS only; read-only queries (no Screen
 * Recording permission needed: only window owner pids, layers and bounds are read).
 *
 * Used by the e2e fixtures (sampled for the whole run) and by e2e/check-invisible.ts (any launch
 * command, sampled from the first millisecond). Plain-node compatible: erasable TypeScript only.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface LsApp {
  name: string;
  pid: number;
  /** "Foreground" (Dock icon, can be frontmost), "UIElement" (accessory), "BackgroundOnly" (prohibited). */
  type: string;
  front: boolean;
  executable?: string;
}

export interface CgWindow {
  pid: number;
  owner: string;
  layer: number;
  bounds: { X: number; Y: number; Width: number; Height: number };
}

export interface Sample {
  at: number;
  front?: { name: string; pid: number };
  apps: LsApp[];
  windows: CgWindow[];
}

/** Every app registered with LaunchServices (`lsappinfo list`): name, pid, type, frontmost. */
export async function listApps(): Promise<LsApp[]> {
  const { stdout } = await execFileAsync('/usr/bin/lsappinfo', ['list'], { maxBuffer: 16 * 1024 * 1024 });
  const apps: LsApp[] = [];
  // Each app starts with ` N) "Name" ASN:0x0-0x…: [(in front)]`.
  for (const block of stdout.split(/\n(?=\s*\d+\) ")/)) {
    const head = /^\s*\d+\) "(.*)" ASN:\S+(.*)$/m.exec(block);
    const pid = /\bpid = (\d+)/.exec(block);
    if (!head || !pid) continue;
    const type = /\btype="([^"]*)"/.exec(block)?.[1] ?? '?';
    const executable = /executable path="([^"]*)"/.exec(block)?.[1];
    apps.push({ name: head[1]!, pid: Number(pid[1]), type, front: head[2]!.includes('(in front)'), ...(executable ? { executable } : {}) });
  }
  return apps;
}

const CG_SCRIPT = `
ObjC.import('CoreGraphics');
function run() {
  const info = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID);
  const list = ObjC.deepUnwrap(ObjC.castRefToObject(info)) || [];
  return JSON.stringify(list.map((w) => ({ pid: w.kCGWindowOwnerPID, owner: w.kCGWindowOwnerName || '', layer: w.kCGWindowLayer, bounds: w.kCGWindowBounds })));
}`;

/** Every on-screen window (any layer, menu-bar items included) with its owner pid. */
export async function onScreenWindows(): Promise<CgWindow[]> {
  const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', CG_SCRIPT], { maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(stdout) as CgWindow[];
}

export async function sample(): Promise<Sample> {
  const [apps, windows] = await Promise.all([listApps(), onScreenWindows()]);
  const front = apps.find((a) => a.front);
  return { at: Date.now(), ...(front ? { front: { name: front.name, pid: front.pid } } : {}), apps, windows };
}

/** Main processes of Electron / Navette apps (helpers excluded), from `ps`. */
export async function electronMainPids(): Promise<Array<{ pid: number; command: string }>> {
  const { stdout } = await execFileAsync('/bin/ps', ['-axww', '-o', 'pid=,command='], { maxBuffer: 16 * 1024 * 1024 });
  const out: Array<{ pid: number; command: string }> = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m && /\/Contents\/MacOS\/(?:Electron|Navette)(?: (?!Helper)|$)/.test(m[2]!)) out.push({ pid: Number(m[1]), command: m[2]! });
  }
  return out;
}

export interface VisibilityFinding {
  at: number;
  pid: number;
  what: 'on-screen window' | 'dock icon' | 'frontmost';
  detail: string;
}

/** What in one sample makes any of `pids` visible to the user. */
export function findings(s: Sample, pids: readonly number[]): VisibilityFinding[] {
  const out: VisibilityFinding[] = [];
  for (const pid of pids) {
    for (const w of s.windows.filter((x) => x.pid === pid)) {
      out.push({ at: s.at, pid, what: 'on-screen window', detail: `layer ${w.layer} at ${w.bounds.X},${w.bounds.Y} ${w.bounds.Width}x${w.bounds.Height}` });
    }
    const app = s.apps.find((a) => a.pid === pid);
    if (app?.type === 'Foreground') out.push({ at: s.at, pid, what: 'dock icon', detail: `LaunchServices type "Foreground" (${app.name})` });
    if (s.front?.pid === pid) out.push({ at: s.at, pid, what: 'frontmost', detail: `"${s.front.name}" is the active app` });
  }
  return out;
}

export interface VisibilityReport {
  samples: number;
  /** Frontmost app when the watch started and at its last sample. */
  frontBefore?: string;
  frontAfter?: string;
  /** LaunchServices types seen per app pid ("not registered" when it never checked in). */
  types: Record<number, string[]>;
  /** Max on-screen windows seen per app pid. */
  maxWindows: Record<number, number>;
  findings: VisibilityFinding[];
}

/**
 * Samples every `intervalMs` until stopped. `pids` returns the app pids to judge (they can appear
 * after the watch started, e.g. a launch command's Electron child).
 */
export class VisibilityWatch {
  private readonly samples: Sample[] = [];
  private readonly seen = new Map<number, { types: Set<string>; maxWindows: number }>();
  private readonly found: VisibilityFinding[] = [];
  private stopped = false;
  private loop: Promise<void> | undefined;
  private count = 0;

  private readonly pids: () => readonly number[] | Promise<readonly number[]>;
  private readonly intervalMs: number;

  constructor(pids: () => readonly number[] | Promise<readonly number[]>, intervalMs = 400) {
    this.pids = pids;
    this.intervalMs = intervalMs;
  }

  start(): this {
    this.loop = (async () => {
      while (!this.stopped) {
        await this.tick().catch(() => undefined);
        if (!this.stopped) await new Promise((r) => setTimeout(r, this.intervalMs));
      }
    })();
    return this;
  }

  /** One sample now (also used for a last look before stopping). */
  async tick(): Promise<void> {
    const [s, pids] = await Promise.all([sample(), this.pids()]);
    this.samples.push(s);
    if (this.samples.length > 2) this.samples.splice(1, 1); // keep the first and the last only
    for (const pid of pids) {
      const entry = this.seen.get(pid) ?? { types: new Set<string>(), maxWindows: 0 };
      entry.types.add(s.apps.find((a) => a.pid === pid)?.type ?? 'not registered');
      entry.maxWindows = Math.max(entry.maxWindows, s.windows.filter((w) => w.pid === pid).length);
      this.seen.set(pid, entry);
    }
    this.found.push(...findings(s, pids));
    this.count++;
  }

  async stop(): Promise<VisibilityReport> {
    this.stopped = true;
    await this.loop;
    return this.report();
  }

  report(): VisibilityReport {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    return {
      samples: this.count,
      ...(first?.front ? { frontBefore: first.front.name } : {}),
      ...(last?.front ? { frontAfter: last.front.name } : {}),
      types: Object.fromEntries([...this.seen].map(([pid, e]) => [pid, [...e.types]])),
      maxWindows: Object.fromEntries([...this.seen].map(([pid, e]) => [pid, e.maxWindows])),
      findings: this.found,
    };
  }
}

export function formatReport(r: VisibilityReport): string {
  const lines = [
    `samples: ${r.samples} · frontmost before: ${r.frontBefore ?? '?'} · after: ${r.frontAfter ?? '?'}`,
    ...Object.keys(r.types).map((pid) => `app pid ${pid}: LaunchServices type ${r.types[Number(pid)]!.join(' → ')} · max on-screen windows ${r.maxWindows[Number(pid)]}`),
  ];
  if (!Object.keys(r.types).length) lines.push('no app process seen');
  if (r.findings.length) {
    lines.push(`VISIBLE (${r.findings.length}):`);
    const t0 = r.findings[0]!.at;
    for (const f of r.findings.slice(0, 20)) lines.push(`  +${f.at - t0}ms pid ${f.pid} ${f.what}: ${f.detail}`);
  } else lines.push('invisible: no on-screen window, no Dock icon, never frontmost');
  return lines.join('\n');
}

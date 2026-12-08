/*
 * Runs a launch command and proves the app it starts stays invisible (NAVETTE_BACKGROUND=1):
 * samples, from the first millisecond until the command exits (or --timeout), every NEW Electron /
 * Navette main process for on-screen windows, a Dock icon (LaunchServices "Foreground") and
 * frontmost status. Exit code 1 if anything was visible.
 *
 *   node e2e/check-invisible.ts [--interval ms] [--timeout ms] [--linger ms] [--pid N] -- <command> [args...]
 *   node e2e/check-invisible.ts -- pnpm --filter desktop drive launch
 *   node e2e/check-invisible.ts --timeout 25000 -- pnpm --filter desktop dev     (env: NAVETTE_BACKGROUND=1 …)
 *
 * Processes already running when it starts (the user's own Navette, other agents' instances) are
 * ignored, except `--pid N` (repeatable): an app already running, e.g. a `drive launch`ed one while
 * `drive click …` commands run. Plain-node compatible.
 */
import { spawn } from 'node:child_process';
import { electronMainPids, formatReport, VisibilityWatch } from './lib/visibility.ts';

function usage(): never {
  console.error('usage: node e2e/check-invisible.ts [--interval ms] [--timeout ms] [--linger ms] [--pid N] -- <command> [args...]');
  process.exit(2);
}

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
if (sep < 0 || sep === argv.length - 1) usage();
const opts = new Map<string, number>();
const appPids = new Set<number>();
for (let i = 0; i < sep; i += 2) {
  const key = argv[i]?.replace(/^--/, '');
  const value = Number(argv[i + 1]);
  if (!key || !['interval', 'timeout', 'linger', 'pid'].includes(key) || !Number.isInteger(value) || value < 0) usage();
  if (key === 'pid') appPids.add(value);
  else opts.set(key, value);
}
const [cmd, ...args] = argv.slice(sep + 1) as [string, ...string[]];

const before = new Set((await electronMainPids()).map((p) => p.pid));
const watch = new VisibilityWatch(async () => {
  for (const p of await electronMainPids()) if (!before.has(p.pid)) appPids.add(p.pid);
  return [...appPids];
}, opts.get('interval') ?? 50);
await watch.tick(); // the "before" sample
watch.start();

const child = spawn(cmd, args, { stdio: 'inherit', detached: true });
const timeout = opts.get('timeout');
const timer = timeout
  ? setTimeout(() => {
      console.error(`[check-invisible] --timeout ${timeout} ms: stopping the command`);
      try {
        process.kill(-child.pid!, 'SIGTERM');
      } catch {
        // already gone
      }
    }, timeout)
  : undefined;
const code = await new Promise<number>((resolve) => child.on('exit', (c, sig) => resolve(c ?? (sig ? 128 : 1))));
if (timer) clearTimeout(timer);
// Keep watching a little: a launched app (drive launch) outlives its command.
await new Promise((r) => setTimeout(r, opts.get('linger') ?? 1500));
const report = await watch.stop();
console.log(`[check-invisible] ${cmd} ${args.join(' ')} → exit ${code}`);
console.log(formatReport(report));
process.exit(report.findings.length ? 1 : code);

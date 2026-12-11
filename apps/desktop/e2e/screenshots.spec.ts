/*
 * Screenshot mode keeps working on fresh scratch data: every scene reports ready (main logs
 * "N/N scenes ready" and exits 0; a scene that is not ready makes it exit 1). Two data setups run at
 * once: an empty data dir (screenshot mode's synthetic sites and Local install only) and the e2e /
 * driver seed (Atelier Nord + its synthetic Local install). Light pass only, to stay well under a
 * minute; the full light + dark run is in the drive-navette skill. Watched for visibility like the
 * smoke suite (screenshot mode always runs in the background).
 */
import { spawn } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { SCREENSHOT_SCENES } from '../src/shared/screenshots.ts';
import { APP_DIR, appEnv, assertBuilt, createScratchRoot, electronBinary, scratchLayout, seedScratch } from './lib/scratch.ts';
import type { Scratch } from './lib/scratch.ts';
import { formatReport, VisibilityWatch } from './lib/visibility.ts';

/** One run's limit, scaled with the scenes (122 took 248 s for one light pass at load ~120, T148): 4 s a scene, at least 240 s. */
const RUN_LIMIT_MS = Math.max(240_000, SCREENSHOT_SCENES.length * 4_000);

interface Run {
  name: string;
  code: number | null;
  output: string;
  shots: string;
}

/** One light-pass screenshot run; `seeded`: the e2e seed, else an empty data dir and no Local install. */
async function screenshotRun(name: string, s: Scratch, seeded: boolean, pids: Set<number>): Promise<Run> {
  const shots = path.join(s.root, 'shots');
  const env = appEnv(s, { NAVETTE_SCREENSHOT_DIR: shots, NAVETTE_SCREENSHOT_THEMES: 'light' });
  if (!seeded) {
    delete env.NAVETTE_LOCAL_DIR;
    delete env.NAVETTE_LOCAL_LOGS_DIR;
  }
  delete env.NAVETTE_SCREENSHOT_ONLY;
  const child = spawn(electronBinary(), [APP_DIR], { cwd: APP_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (child.pid) pids.add(child.pid);
  let output = '';
  child.stdout.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr.on('data', (d: Buffer) => (output += d.toString()));
  const code = await new Promise<number | null>((resolve) => {
    // About 72 s with the git deploy scenes (a demo deploy followed to its failed run takes ~7 s), ~88 s since the redeploy scenes
    // (a redeploy followed to its end, then a push: ~14 s). Two runs side by side on a busy machine took over 120 s (T93: about
    // 111 s for one light pass alone at load 40): RUN_LIMIT_MS leaves room as scenes are added.
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_LIMIT_MS);
    child.on('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  return { name, code, output, shots };
}

test('screenshot mode: every scene reports ready on empty and seeded scratch data', async () => {
  // Above the runs' own limit, so a slow run reports its output instead of a bare test timeout.
  test.setTimeout(RUN_LIMIT_MS + 20_000);
  assertBuilt();
  const empty = scratchLayout(await createScratchRoot('navette-shots-empty-'));
  const seeded = scratchLayout(await createScratchRoot('navette-shots-seeded-'));
  const pids = new Set<number>();
  const visibility = new VisibilityWatch(() => [...pids], 500).start();
  try {
    await seedScratch(seeded);
    const runs = await Promise.all([screenshotRun('empty', empty, false, pids), screenshotRun('seeded', seeded, true, pids)]);
    const total = SCREENSHOT_SCENES.length;
    for (const run of runs) {
      // Everything but the "saved <file>" lines: not-ready scenes, the summary, errors.
      const lines = run.output.split('\n').filter((l) => l.trim() && !l.startsWith('[screenshots] saved '));
      const context = `${run.name} data (exit ${run.code}):\n${lines.slice(-30).join('\n')}`;
      expect(lines.find((l) => l.includes('scenes ready')), context).toBe(`[screenshots] ${total}/${total} scenes ready`);
      expect(run.code, context).toBe(0);
      expect((await readdir(run.shots)).filter((f) => f.endsWith('.png'))).toHaveLength(total);
    }
    await visibility.tick();
    const report = visibility.report();
    expect(report.findings, formatReport(report)).toEqual([]);
  } finally {
    await visibility.stop();
    await rm(empty.root, { recursive: true, force: true });
    await rm(seeded.root, { recursive: true, force: true });
  }
});

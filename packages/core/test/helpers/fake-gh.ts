/*
 * A fake `gh` executable for git-deploy tests: never talks to GitHub. It replays JSON from a state file:
 *   auth          `gh auth status` succeeds when true
 *   runList       queue of `gh run list` outputs (the last one repeats)
 *   runView       per run id, queue of `gh run view <id>` outputs (the last one repeats)
 *   workflowRun   queue of `gh workflow run` results (the last one repeats): `{ "stdout": "..." }`, or nothing
 *                 printed when absent (gh prints nothing when not on a terminal)
 *   repoView      `gh repo view` output (default `{ "nameWithOwner": "acme/acme-theme" }`)
 * An entry `{ "__exit": n, "stderr": "..." }` makes that call fail. Every call's argv is appended to `calls`.
 */
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface FakeGhState {
  auth: boolean;
  runList?: unknown[];
  runView?: Record<string, unknown[]>;
  workflowRun?: unknown[];
  repoView?: unknown;
}

export interface FakeGh {
  /** Directory holding the `gh` executable (put it first on PATH). */
  binDir: string;
  bin: string;
  /** Environment for the deploy functions (`processEnv`): PATH with the fake first + the state file. */
  env: NodeJS.ProcessEnv;
  setState(state: FakeGhState): Promise<void>;
  /** argv of every call so far. */
  calls(): Promise<string[][]>;
}

const SCRIPT = String.raw`
const fs = require('fs');
const statePath = process.env.FAKE_GH_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(statePath + '.calls', JSON.stringify(args) + '\n');
const take = (queue) => {
  if (!Array.isArray(queue) || queue.length === 0) return undefined;
  const v = queue.length > 1 ? queue.shift() : queue[0];
  fs.writeFileSync(statePath, JSON.stringify(state));
  return v;
};
const reply = (v, fallback) => {
  if (v && typeof v === 'object' && '__exit' in v) {
    process.stderr.write(String(v.stderr || 'fake gh failure') + '\n');
    process.exit(v.__exit);
  }
  process.stdout.write(JSON.stringify(v === undefined ? fallback : v) + '\n');
  process.exit(0);
};
if (args[0] === '--version') { process.stdout.write('gh version 2.98.0 (fake)\n'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  if (state.auth) { process.stderr.write('github.com\n  Logged in to github.com account fake (keyring)\n'); process.exit(0); }
  process.stderr.write('You are not logged into any GitHub hosts. To log in, run: gh auth login\n');
  process.exit(1);
}
if (args[0] === 'run' && args[1] === 'list') reply(take(state.runList), []);
if (args[0] === 'workflow' && args[1] === 'run') {
  const v = take(state.workflowRun);
  if (v && typeof v === 'object' && '__exit' in v) reply(v);
  if (v && typeof v === 'object' && typeof v.stdout === 'string') process.stdout.write(v.stdout);
  process.exit(0);
}
if (args[0] === 'repo' && args[1] === 'view') reply(state.repoView, { nameWithOwner: 'acme/acme-theme' });
if (args[0] === 'run' && args[1] === 'view') {
  const id = args[2];
  const queue = (state.runView || {})[id];
  if (!queue) { process.stderr.write('could not find any workflow run with ID ' + id + '\n'); process.exit(1); }
  reply(take(queue), null);
}
process.stderr.write('fake gh: unexpected arguments: ' + args.join(' ') + '\n');
process.exit(2);
`;

/** Write the fake gh into `dir/bin/gh` (shebang: this Node binary). */
export async function installFakeGh(dir: string, state: FakeGhState): Promise<FakeGh> {
  const binDir = path.join(dir, 'bin');
  await mkdir(binDir, { recursive: true });
  const bin = path.join(binDir, 'gh');
  await writeFile(bin, `#!${process.execPath}\n${SCRIPT}`, { mode: 0o755 });
  await chmod(bin, 0o755);
  const statePath = path.join(dir, 'fake-gh-state.json');
  const setState = (s: FakeGhState): Promise<void> => writeFile(statePath, JSON.stringify(s));
  await setState(state);
  return {
    binDir,
    bin,
    env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`, FAKE_GH_STATE: statePath },
    setState,
    calls: async () => {
      try {
        return (await readFile(`${statePath}.calls`, 'utf8'))
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as string[]);
      } catch {
        return [];
      }
    },
  };
}

/** A JSON fixture of test/fixtures/gh, with `headSha`, `databaseId`, `createdAt` (runs) replaced when given. */
export function ghFixture(name: string, overrides: { headSha?: string; databaseId?: number; createdAt?: string } = {}): unknown {
  const data = JSON.parse(readFileSync(new URL(`../fixtures/gh/${name}.json`, import.meta.url), 'utf8')) as unknown;
  const patch = (o: Record<string, unknown>): Record<string, unknown> => ({
    ...o,
    ...(overrides.headSha && 'headSha' in o ? { headSha: overrides.headSha } : {}),
    ...(overrides.databaseId !== undefined && 'headSha' in o ? { databaseId: overrides.databaseId } : {}),
    ...(overrides.createdAt !== undefined && 'createdAt' in o ? { createdAt: overrides.createdAt } : {}),
  });
  return Array.isArray(data) ? data.map((r) => patch(r as Record<string, unknown>)) : data;
}

/** Raw text of a fixture (parser tests). */
export function ghFixtureText(name: string): string {
  return readFileSync(new URL(`../fixtures/gh/${name}.json`, import.meta.url), 'utf8');
}

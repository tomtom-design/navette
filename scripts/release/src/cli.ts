#!/usr/bin/env node
/*
 * Entry point: `pnpm release <version> [--dry-run] [--yes] [--skip-gates]` (root package.json runs
 * `node scripts/release/src/cli.ts`; Node runs the TypeScript directly). See ../README.md.
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Cmd } from './exec.ts';
import { main } from './main.ts';
import { isMountPoint } from './ramdisk.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const pnpm = (...args: string[]): Cmd => ({ cmd: 'pnpm', args, label: ['pnpm', ...args].join(' ') });

const code = await main(process.argv.slice(2), {
  repoRoot,
  env: process.env,
  stdout: process.stdout,
  stderr: process.stderr,
  stdin: process.stdin,
  stdinIsTTY: Boolean(process.stdin.isTTY),
  gates: [pnpm('-r', 'build'), pnpm('-r', 'test'), pnpm('lint'), pnpm('typecheck'), pnpm('privacy')],
  desktop: {
    build: (mode) => pnpm('--filter', 'desktop', mode === 'signed' ? 'release:build' : 'release:build:unsigned'),
    fusesCheck: (appPath) => pnpm('--filter', 'desktop', 'fuses:check', appPath),
  },
  now: () => new Date(),
  signals: process,
  isMountPoint,
  tmpDir: os.tmpdir(),
});

// Let piped output drain, then exit (a pending stdin read or an aborted child must not keep us alive).
const flush = (s: NodeJS.WriteStream) => new Promise<void>((resolve) => s.write('', () => resolve()));
await Promise.all([flush(process.stdout), flush(process.stderr)]);
process.exit(code);

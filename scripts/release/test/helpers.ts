/**
 * Release test fixture: a temp repo + bare origin (fictional names), a temp bin dir of fakes on
 * PATH, an isolated git config (GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM, HOME in the temp dir) and
 * an optional throwaway ssh signing key (no agent).
 */
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Deps } from '../src/context.ts';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const FAKE_BUILDER = path.join(FIXTURES, 'fake-builder.mjs');
export const FAKE_FUSES = path.join(FIXTURES, 'fake-fuses.mjs');
const FAKE_CMD = path.join(FIXTURES, 'fake-cmd.mjs');
const FAKE_NAMES = ['gh', 'op', 'security', 'codesign', 'spctl', 'xcrun', 'hdiutil', 'diskutil', 'newfs_hfs', 'ditto'];

export const REFS = {
  NAVETTE_NOTARY_KEY_REF: 'op://Example Vault/Example Notary Key/AuthKey.p8',
  NAVETTE_NOTARY_KEY_ID_REF: 'op://Example Vault/Example Notary Key/key id',
  NAVETTE_NOTARY_ISSUER_REF: 'op://Example Vault/Example Notary Key/issuer',
};
export const FAKE_KEY = [
  '-----BEGIN PRIVATE KEY-----',
  'FAKEKEYLINEONEabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMN',
  'FAKEKEYLINETWOzyxwvutsrqponmlkjihgfedcba9876543210ZYXWVUTSRQPON',
  'FAKETAIL',
  '-----END PRIVATE KEY-----',
].join('\n');
export const FAKE_KEY_ID = 'FAKEKEYID9';
export const FAKE_ISSUER = '00000000-fake-issuer-0000-000000000000';
export const IDENTITY = 'Developer ID Application: Example Org (ABCDE12345)';

export interface FakeConfig {
  ghAuthExit?: number;
  ghReleaseExists?: boolean;
  ghCreateExit?: number;
  opWhoamiExit?: number;
  opValues?: Record<string, string>;
  identities?: string;
  buildFail?: boolean;
  ymlVersion?: string;
  fusesExit?: number;
  /** Fake ditto extracts an empty directory (no Navette.app), to exercise the zip-contents check. */
  dittoNoApp?: boolean;
}

export interface Fixture {
  base: string;
  repo: string;
  origin: string;
  logs: string;
  env: NodeJS.ProcessEnv;
  /** Env for a real-mode run: notary refs set, CSC_LINK / APPLE_* inherited (to check stripping). */
  realEnv: NodeJS.ProcessEnv;
  setConfig(cfg: FakeConfig): void;
  git(args: string[], cwd?: string): string;
  /** argv lines a fake recorded, or [] if it never ran. */
  calls(name: string): string[][];
  readLog(name: string): string;
  /** Every file of the work tree (not .git, not apps/desktop/release) with its bytes. */
  snapshot(): Map<string, Buffer>;
  cleanup(): void;
}

function pkg(obj: Record<string, unknown>): string {
  return JSON.stringify(obj, null, 2) + '\n';
}

export function createFixture(opts: { signing?: boolean; noTag?: boolean } = {}): Fixture {
  const base = mkdtempSync(path.join(os.tmpdir(), 'navette-release-test-'));
  const repo = path.join(base, 'repo');
  const origin = path.join(base, 'origin.git');
  const bin = path.join(base, 'bin');
  const logs = path.join(base, 'logs');
  const configFile = path.join(base, 'fake-config.json');
  const gitconfig = path.join(base, 'gitconfig');
  for (const d of [repo, bin, logs]) mkdirSync(d, { recursive: true });

  for (const name of FAKE_NAMES) {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(FAKE_CMD).href)}).then((m) => m.run(${JSON.stringify(name)}));\n`);
    chmodSync(file, 0o755);
  }

  let config = '[user]\n\tname = Release Tester\n\temail = release-tester@example.com\n[init]\n\tdefaultBranch = main\n';
  config += '[commit]\n\tgpgsign = false\n[advice]\n\tdetachedHead = false\n';
  if (opts.signing) {
    const key = path.join(base, 'signing_key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'release-tester@example.com', '-f', key]);
    const pub = readFileSync(`${key}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');
    writeFileSync(path.join(base, 'allowed_signers'), `release-tester@example.com ${pub}\n`);
    config = config.replace('\tgpgsign = false', '\tgpgsign = true');
    config += `[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tallowedSignersFile = "${path.join(base, 'allowed_signers')}"\n`;
    config += `[user]\n\tsigningkey = "${key}"\n`;
  }
  writeFileSync(gitconfig, config);

  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: base,
    TMPDIR: os.tmpdir(),
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    FAKE_LOG_DIR: logs,
    FAKE_CONFIG: configFile,
  };
  const realEnv: NodeJS.ProcessEnv = {
    ...env,
    ...REFS,
    NAVETTE_MAC_IDENTITY: IDENTITY,
    CSC_LINK: '/nonexistent/example-cert.p12',
    CSC_KEY_PASSWORD: 'example-p12-password',
    APPLE_ID: 'inherited@example.com',
    APPLE_APP_SPECIFIC_PASSWORD: 'example-app-password',
  };

  const git = (args: string[], cwd = repo) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commitFile = (rel: string, content: string, subject: string) => {
    mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    writeFileSync(path.join(repo, rel), content);
    git(['add', '--', rel]);
    git(['commit', '-q', '-m', subject]);
  };

  git(['init', '-q', '--bare', '-b', 'main', origin], base);
  git(['init', '-q', '-b', 'main']);
  const files: Record<string, string> = {
    'package.json': pkg({ name: 'example-monorepo', private: true, type: 'module', scripts: { test: 'echo ok' } }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n  - apps/*\n  - tools/release\n\nallowBuilds:\n  example: true\n',
    'packages/core/package.json': pkg({ name: '@example/core', version: '0.1.0', private: true, type: 'module' }),
    'packages/cli/package.json': pkg({ name: '@example/cli', version: '0.1.0', private: true, dependencies: {} }),
    'apps/desktop/package.json': pkg({ name: 'desktop', version: '0.1.0', private: true, scripts: { build: 'true' } }),
    'tools/release/package.json': pkg({ name: '@example/release', version: '0.1.0', private: true }),
    '.gitignore': 'node_modules/\napps/desktop/release/\n',
    'README.md': '# Example\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    writeFileSync(path.join(repo, rel), content);
  }
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'Initial commit']);
  commitFile('foo.txt', 'foo\n', 'T1: Add foo');
  if (!opts.noTag) git(['tag', '-a', 'v0.1.0', '-m', 'Example v0.1.0']);
  commitFile('bar.txt', 'bar\n', 'T2: Fix bar');
  commitFile('baz.txt', 'baz\n', 'T3: Add baz');
  commitFile('README.md', '# Example\n\nDocs.\n', 'Tweak docs wording');
  git(['remote', 'add', 'origin', origin]);
  git(['push', '-q', '-u', 'origin', 'main', '--tags']);

  const fx: Fixture = {
    base,
    repo,
    origin,
    logs,
    env,
    realEnv,
    setConfig(cfg) {
      writeFileSync(configFile, JSON.stringify({ opValues: defaultOpValues(), ...cfg }));
    },
    git,
    calls(name) {
      const file = path.join(logs, `${name}.log`);
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[]);
    },
    readLog(name) {
      const file = path.join(logs, name);
      return existsSync(file) ? readFileSync(file, 'utf8') : '';
    },
    snapshot() {
      const out = new Map<string, Buffer>();
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const abs = path.join(dir, entry.name);
          const rel = path.relative(repo, abs);
          if (rel === '.git' || rel === path.join('apps', 'desktop', 'release')) continue;
          if (entry.isDirectory()) walk(abs);
          else out.set(rel, readFileSync(abs));
        }
      };
      walk(repo);
      return out;
    },
    cleanup() {
      rmSync(base, { recursive: true, force: true });
    },
  };
  fx.setConfig({});
  return fx;
}

function defaultOpValues(): Record<string, string> {
  return {
    [REFS.NAVETTE_NOTARY_KEY_REF]: FAKE_KEY,
    [REFS.NAVETTE_NOTARY_KEY_ID_REF]: FAKE_KEY_ID,
    [REFS.NAVETTE_NOTARY_ISSUER_REF]: FAKE_ISSUER,
  };
}

class Collector extends Writable {
  chunks: string[] = [];
  /** Resolvers waiting for some text to appear. */
  waiters: Array<{ text: string; resolve: () => void }> = [];

  override _write(chunk: Buffer | string, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.chunks.push(chunk.toString());
    const all = this.text();
    this.waiters = this.waiters.filter((w) => {
      if (!all.includes(w.text)) return true;
      w.resolve();
      return false;
    });
    cb();
  }

  text(): string {
    return this.chunks.join('');
  }

  waitFor(text: string): Promise<void> {
    if (this.text().includes(text)) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ text, resolve }));
  }
}

export interface Harness {
  deps: Deps;
  stdout: Collector;
  stderr: Collector;
  stdin: PassThrough;
  signals: EventEmitter;
  output(): string;
}

export function harness(fx: Fixture, over: Partial<Deps> = {}): Harness {
  const stdout = new Collector();
  const stderr = new Collector();
  const stdin = new PassThrough();
  const signals = new EventEmitter();
  const deps: Deps = {
    repoRoot: fx.repo,
    env: fx.env,
    stdout,
    stderr,
    stdin,
    stdinIsTTY: false,
    gates: [{ cmd: process.execPath, args: ['-e', 'console.log("gate output")'], label: 'fake gate' }],
    desktop: {
      build: (mode) => ({ cmd: process.execPath, args: [FAKE_BUILDER, mode], label: `fake build ${mode}` }),
      fusesCheck: (appPath) => ({ cmd: process.execPath, args: [FAKE_FUSES, appPath] }),
    },
    now: () => new Date(2026, 11, 8, 12, 0, 0),
    signals,
    isMountPoint: () => true,
    tmpDir: fx.base,
    ...over,
  };
  return { deps, stdout, stderr, stdin, signals, output: () => stdout.text() + stderr.text() };
}

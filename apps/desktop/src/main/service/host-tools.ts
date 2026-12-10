/*
 * Host tools (T94): the PATH of host commands that run the user's own tooling (its folders, for core's
 * `extraPath` from T76), and Settings › Runtime › Node and npm: the first `node` and `npm` executable in
 * those folders, the folder shown with `~`, and `node --version` (one spawn, no shell, short timeout,
 * cached per binary until Read Again). No Electron import; tests pass a fake probe and PATH.
 */
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { exec } from '@navette/core';
import { HOST_TOOL_NAMES } from '../../shared/host-tools.js';
import type { HostToolView, HostToolsView } from '../../shared/host-tools.js';
import type { LoginPath } from '../login-path.js';

export const NODE_VERSION_TIMEOUT_MS = 2000;
const VERSION_RE = /^v?(\d{1,4}\.\d{1,4}\.\d{1,6}(?:[-+][0-9A-Za-z.-]{1,40})?)$/;

/** What the lookup reads (never writes). */
export interface HostToolsProbe {
  /** A regular file this user may execute. */
  isExecutableFile: (file: string) => Promise<boolean>;
  /** stdout of `<bin> --version` run with `dirs` as its PATH (shims need it), or undefined when it failed or timed out. */
  version: (bin: string, dirs: readonly string[]) => Promise<string | undefined>;
}

/** The login PATH, read at launch and kept; one longer re-read after a timeout; Read Again (src/main/login-path.ts LoginPathCache). */
export interface LoginPathSource {
  get(): Promise<LoginPath>;
  refresh(): Promise<LoginPath>;
}

/** The real probe: fs.stat + access(X_OK), and core's exec (spawn, never a shell) for `--version`. */
export function nodeHostToolsProbe(): HostToolsProbe {
  return {
    isExecutableFile: async (file) => {
      try {
        if (!(await stat(file)).isFile()) return false;
        await access(file, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    version: (bin, dirs) =>
      exec(bin, ['--version'], {
        // Nothing of Navette's environment is passed on: HOME, and the host command PATH (asdf / Volta shims need it).
        inheritEnv: false,
        env: { HOME: process.env.HOME, PATH: dirs.join(path.delimiter) },
        timeoutMs: NODE_VERSION_TIMEOUT_MS,
        killGraceMs: 200,
        maxCaptureBytes: 4096,
        logCommand: false,
      }).then(
        (r) => r.stdout,
        () => undefined,
      ),
  };
}

/** The first `name` in `dirs` that is an executable file, or undefined. */
export async function findInDirs(name: string, dirs: readonly string[], isExecutableFile: HostToolsProbe['isExecutableFile']): Promise<string | undefined> {
  for (const dir of dirs) {
    const file = path.join(dir, name);
    if (await isExecutableFile(file)) return file;
  }
  return undefined;
}

/** `~` for the home folder and what is inside it; other folders as they are. */
export function displayDir(dir: string, home: string): string {
  const h = home.replace(/\/+$/, '');
  if (!h) return dir;
  if (dir === h) return '~';
  return dir.startsWith(`${h}/`) ? `~${dir.slice(h.length)}` : dir;
}

/** `v22.12.0` from `node --version`'s first line, or undefined when it does not look like a version. */
export function parseNodeVersion(stdout: string | undefined): string | undefined {
  const line = stdout?.split('\n')[0]?.trim() ?? '';
  const m = VERSION_RE.exec(line);
  return m ? `v${m[1]}` : undefined;
}

/** Screenshot mode's Node and npm (fictional nvm folder, never this Mac's). */
export const FIXTURE_HOST_TOOLS: HostToolsView = {
  tools: [
    { name: 'node', dir: '~/.nvm/versions/node/v22.12.0/bin', version: 'v22.12.0' },
    { name: 'npm', dir: '~/.nvm/versions/node/v22.12.0/bin' },
  ],
  source: 'login-shell',
};

export interface HostToolsOptions {
  path: LoginPathSource;
  probe: HostToolsProbe;
  home: string;
  /** Screenshot mode: this view, whatever the PATH holds (no lookup, no spawn). */
  fixture?: HostToolsView;
}

export class HostTools {
  /** `node --version` per binary: at most one spawn each, until Read Again. */
  private readonly versions = new Map<string, Promise<string | undefined>>();

  constructor(private readonly opts: HostToolsOptions) {}

  /** Absolute folders for host commands that run the user's tooling (login shell's PATH, else the fallback). */
  async dirs(): Promise<string[]> {
    return [...(await this.opts.path.get()).dirs];
  }

  /** Settings › Runtime › Node and npm; `readAgain` asks the login shell again (Read Again). */
  async view(opts: { readAgain?: boolean } = {}): Promise<HostToolsView> {
    if (this.opts.fixture) return this.opts.fixture;
    const lp = opts.readAgain ? await this.opts.path.refresh() : await this.opts.path.get();
    if (opts.readAgain) this.versions.clear();
    const tools: HostToolView[] = [];
    for (const name of HOST_TOOL_NAMES) {
      const bin = await findInDirs(name, lp.dirs, this.opts.probe.isExecutableFile);
      if (!bin) {
        tools.push({ name });
        continue;
      }
      const tool: HostToolView = { name, dir: displayDir(path.dirname(bin), this.opts.home) };
      if (name === 'node') {
        const version = await this.nodeVersion(bin, lp.dirs);
        if (version) tool.version = version;
      }
      tools.push(tool);
    }
    return { tools, source: lp.source, ...(lp.source === 'fallback' && lp.reason ? { note: lp.reason } : {}) };
  }

  private nodeVersion(bin: string, dirs: readonly string[]): Promise<string | undefined> {
    let v = this.versions.get(bin);
    if (!v) {
      v = this.opts.probe.version(bin, dirs).then(parseNodeVersion, () => undefined);
      this.versions.set(bin, v);
    }
    return v;
  }
}

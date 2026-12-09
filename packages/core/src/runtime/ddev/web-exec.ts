/*
 * Read-only commands in a project's web container through `docker exec` (≈0.1 s) instead of
 * `ddev exec --raw` (≈0.6–1 s: DDEV loads the project, checks the container, runs `echo $PATH`
 * in it, then the command). Same user, working dir and environment as `ddev exec --raw`
 * (DDEV v1.25 cmd/ddev/cmd/exec.go + pkg/ddevapp/exec_env.go):
 *  - user: the container's own (`ddev exec` passes none for web either);
 *  - working dir: `-d` → `-w`;
 *  - PATH: what `bash -c 'set -eu && ( echo $PATH )'` prints in the container (bash reads
 *    BASH_ENV, which adds ~/bin, vendor/bin…), looked up once per container;
 *  - the host's AI-agent variables DDEV forwards (`-e NAME` copies the host value).
 * A project with pre-/post-exec hooks or bare `web_environment` names goes through `ddev exec`.
 * Every failure to reach the container returns undefined: the caller runs `ddev exec` instead.
 */
import type { ExecOptions, ExecResult } from '../../util/exec.js';
import { ExecError } from '../../util/exec.js';
import type { Site } from '../../types/index.js';
import type { DdevCli } from './cli.js';
import { containerName, isProjectContainer, psByName, readDdevConfig } from './containers.js';
import { ddevEnv } from './health.js';
import { projectName } from './paths.js';

/** pkg/ddevapp/exec_env.go `aiAgentEnvVars` (DDEV v1.25.6), forwarded when set on the host. */
const AI_AGENT_ENV_VARS = [
  'AI_AGENT', 'AMP_CURRENT_THREAD_ID', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CLI_ALIAS', 'AUGMENT_AGENT', 'CLAUDECODE',
  'CLAUDE_CODE', 'CLAUDE_CODE_IS_COWORK', 'CLINE_ACTIVE', 'CODEX_CI', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED',
  'CODEX_THREAD_ID', 'COPILOT_ALLOW_ALL', 'COPILOT_CLI', 'COPILOT_MODEL', 'CURSOR_AGENT', 'GEMINI_CLI', 'GOOSE_TERMINAL',
  'GROK_PLUGIN_DATA', 'GROK_PLUGIN_ROOT', 'JUNIE_DATA', 'JUNIE_SHIM_PATH', 'KIMI_PLUGIN_ROOT', 'KIRO_AGENT_PATH',
  'MATTERHORN_SESSION_ID', 'OPENCLAW_SHELL', 'OPENCODE', 'OPENCODE_CLIENT', 'PI_CODING_AGENT', 'REPL_ID',
];

/** `docker exec` exit codes of Docker itself (daemon error, cannot invoke, not found), not of the command. */
const DOCKER_EXEC_FAILURES = new Set([125, 126, 127]);

export class WebExec {
  /** `ddev exec`'s PATH per container id (a restarted project gets new containers, so new ids). */
  private readonly paths = new Map<string, string>();

  constructor(private readonly cli: DdevCli) {}

  /** Id of the site's running web container, verified by its DDEV labels; undefined if none. */
  async container(site: Site): Promise<string | undefined> {
    const project = projectName(site.slug);
    const { docker } = await this.cli.bins();
    let rows;
    try {
      rows = await psByName(this.cli.run, docker, [containerName(project, 'web')]);
    } catch {
      return undefined;
    }
    const row = rows.find((r) => r.state === 'running');
    return row && (await isProjectContainer(row, project, 'web', site.root)) ? row.id : undefined;
  }

  private async pathIn(id: string, docker: string): Promise<string | undefined> {
    const known = this.paths.get(id);
    if (known) return known;
    try {
      const r = await this.cli.run(docker, ['exec', id, 'bash', '-c', 'set -eu && ( echo $PATH )'], {
        env: ddevEnv(),
        timeoutMs: 20_000,
        logCommand: false,
      });
      const value = r.stdout.trim().split('\n').pop()?.trim();
      if (!value) return undefined;
      this.paths.set(id, value);
      return value;
    } catch {
      return undefined;
    }
  }

  /**
   * Run `argv` in the web container with `dir` as working dir, like `ddev exec --raw -d dir -- argv`.
   * Undefined when the container can't be used (not found, not verified, Docker refused the exec):
   * run it through `ddev exec` then. A command that ran and failed rejects as usual.
   */
  async run(site: Site, dir: string, argv: readonly string[], opts: ExecOptions = {}): Promise<ExecResult | undefined> {
    const config = await readDdevConfig(site.root);
    if (!config || config.execHooks || config.hostEnvNames.length > 0) return undefined;
    const id = await this.container(site);
    if (!id) return undefined;
    const { docker } = await this.cli.bins();
    const envPath = await this.pathIn(id, docker);
    if (!envPath) return undefined;
    const forwarded = AI_AGENT_ENV_VARS.filter((n) => process.env[n] !== undefined).flatMap((n) => ['-e', n]);
    try {
      return await this.cli.run(docker, ['exec', '-w', dir, '-e', `PATH=${envPath}`, ...forwarded, id, ...argv], {
        ...opts,
        env: { ...ddevEnv(), ...opts.env },
      });
    } catch (err) {
      if (err instanceof ExecError && (err.code === 'EXEC_SPAWN_FAILED' || (err.code === 'EXEC_NONZERO' && DOCKER_EXEC_FAILURES.has(err.result?.exitCode ?? -1)))) {
        this.paths.delete(id);
        opts.log?.log('debug', `docker exec could not run in ${id}: falling back to ddev exec`, { stream: 'system' });
        return undefined;
      }
      throw err;
    }
  }
}

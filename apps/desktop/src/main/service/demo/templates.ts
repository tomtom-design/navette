/*
 * Demo site templates (T76): an in-memory store seeded with two fictional templates (validated with core's
 * schema, like the real TemplateStore), a simulated Check and a simulated `site.template` job with core's step
 * ids and titles. Never runs git, a command or WP-CLI, nor touches the disk or the network.
 *
 * Deterministic paths (screenshots, tests, e2e):
 *  - a repository whose host ends in `.invalid` fails to clone (Check and apply);
 *  - a theme path is found when it is `.` or under wp-content/themes/;
 *  - a command whose program is not in DEMO_INSTALLED_COMMANDS fails the commands step with core's
 *    "is not installed (not found on PATH …)" reason: the `classic-yarn` template (yarn) shows it.
 * Like core (T113), a result carries the template's notes and manual steps (T115): `atelier-starter` has both,
 * `classic-yarn` notes only (its card falls back to the steps Navette derives).
 */
import path from 'node:path';
import { displayRepoUrl, formatCommand, NavetteError, parseSiteTemplate, TEMPLATE_STEP_IDS, TEMPLATE_STEPS } from '@navette/core';
import type { CheckTemplateResult, JobContext, Site, SiteTemplate, SiteTemplateInput, TemplateInputs, TemplateResult, TemplateStepId, TemplateStepResult } from '@navette/core';
import { THEME_SLUG_RE } from '../../../shared/templates.js';
import type { TemplateBackend, TemplateStoreLike } from '../backends.js';
import { sleep } from './sleep.js';

/** Fictional templates the demo starts with (ids used by the screenshot scenes, src/shared/screenshots.ts). */
export const DEMO_TEMPLATES: readonly SiteTemplateInput[] = [
  {
    id: 'atelier-starter',
    name: 'Atelier Starter',
    repo: { url: 'git@github.com:example-studio/atelier-starter.git', branch: 'main' },
    themePath: 'wp-content/themes/atelier-starter',
    copyPlugins: true,
    copyMuPlugins: true,
    replacements: [
      { files: ['style.css'], find: 'Atelier Starter', with: '{name}' },
      { files: ['**/*.php', 'package.json'], find: 'atelier-starter', with: '{slug}' },
      { files: ['vite.config.js'], find: 'https://atelier-starter.ddev.site', with: '{localUrl}' },
    ],
    gitMode: 'fresh',
    commands: [
      ['npm', 'install'],
      ['npm', 'run', 'build'],
    ],
    activate: { theme: true, plugins: ['starter-blocks'] },
    notes: 'The studio’s boilerplate for brochure sites: a block theme built with Vite, and the starter-blocks plugin for its custom blocks.',
    manualSteps: [
      'Enter the Forms Pro license key in WP Admin › Forms › Settings.',
      'Replace the placeholder logo in Appearance › Editor › Header.',
      'Set the time zone and the date format in Settings › General.',
      'Add the client’s repository as the theme’s git remote before the first push.',
    ],
  },
  {
    id: 'classic-yarn',
    name: 'Classic Theme (Yarn)',
    repo: { url: 'https://github.com/example-studio/classic-theme.git' },
    themePath: '.',
    copyPlugins: false,
    copyMuPlugins: false,
    replacements: [{ files: ['style.css'], find: 'Classic Theme', with: '{name}' }],
    gitMode: 'none',
    commands: [
      ['yarn', 'install'],
      ['yarn', 'build'],
    ],
    activate: { theme: true, plugins: [] },
    notes: 'Older classic theme, kept for sites that still use the classic editor. Its build needs Yarn 1.',
  },
];

/** Programs the demo pretends are installed; any other one fails the commands step. */
export const DEMO_INSTALLED_COMMANDS: ReadonlySet<string> = new Set(['npm', 'npx', 'node', 'composer', 'php', 'git', 'make']);
/** Plugins the demo pretends the template repositories hold (copyPlugins). */
const DEMO_PLUGINS = ['starter-blocks', 'forms-pro'];
const DEMO_MU_PLUGINS = ['studio-tweaks.php'];
/** Core's default fallback folders for commands (apply-template.ts COMMAND_FALLBACK_DIRS). */
const FALLBACK_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

/** The real TemplateStore's rules (validated put, add or replace by id, remove) without a file. */
export class MemoryTemplateStore implements TemplateStoreLike {
  private templates: SiteTemplate[];

  constructor(private readonly seed: readonly SiteTemplateInput[] = []) {
    this.templates = seed.map((t) => parseSiteTemplate(t));
  }

  list(): Promise<SiteTemplate[]> {
    return Promise.resolve(this.templates.map((t) => structuredClone(t)));
  }

  get(id: string): Promise<SiteTemplate | undefined> {
    const t = this.templates.find((x) => x.id === id);
    return Promise.resolve(t ? structuredClone(t) : undefined);
  }

  put(template: SiteTemplateInput): Promise<SiteTemplate> {
    try {
      const valid = parseSiteTemplate(template);
      const i = this.templates.findIndex((t) => t.id === valid.id);
      if (i === -1) this.templates.push(valid);
      else this.templates[i] = valid;
      return Promise.resolve(structuredClone(valid));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  remove(id: string): Promise<boolean> {
    const before = this.templates.length;
    this.templates = this.templates.filter((t) => t.id !== id);
    return Promise.resolve(this.templates.length !== before);
  }

  reset(): void {
    this.templates = this.seed.map((t) => parseSiteTemplate(t));
  }
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return /^(?:[^@/]+@)?([^:/]+):/.exec(url)?.[1];
  }
}

function where(t: SiteTemplate): string {
  return `${displayRepoUrl(t.repo.url)}${t.repo.branch ? ` (branch ${t.repo.branch})` : ''}`;
}

function cloneProblem(t: SiteTemplate): string | undefined {
  const host = hostOf(t.repo.url);
  if (!host?.endsWith('.invalid')) return undefined;
  return `git clone failed (exit 128): fatal: unable to access '${displayRepoUrl(t.repo.url)}': Could not resolve host: ${host}`;
}

const themeFound = (t: SiteTemplate) => t.themePath === '.' || t.themePath.startsWith('wp-content/themes/');

export class DemoTemplates implements TemplateBackend {
  readonly store: MemoryTemplateStore;
  private readonly speed: number;

  constructor(opts: { speed?: number; templates?: readonly SiteTemplateInput[] } = {}) {
    this.speed = opts.speed ?? 1;
    this.store = new MemoryTemplateStore(opts.templates ?? DEMO_TEMPLATES);
  }

  reset(): void {
    this.store.reset();
  }

  async check(template: SiteTemplate, opts: { extraPath: readonly string[]; signal?: AbortSignal }): Promise<CheckTemplateResult> {
    let t: SiteTemplate;
    try {
      t = parseSiteTemplate(template);
    } catch (err) {
      return { ok: false, themePathFound: false, error: { code: 'TEMPLATE_INVALID', message: (err as Error).message } };
    }
    await sleep(700 * this.speed, opts.signal);
    const clone = cloneProblem(t);
    if (clone) return { ok: false, themePathFound: false, error: { code: 'TEMPLATE_CLONE_FAILED', message: clone } };
    if (!themeFound(t)) return { ok: false, themePathFound: false, error: { code: 'TEMPLATE_THEME_NOT_FOUND', message: `${t.themePath} is not a folder in ${where(t)}` } };
    return { ok: true, themePathFound: true };
  }

  async apply(site: Site, template: SiteTemplate, inputs: TemplateInputs, ctx: JobContext, opts: { extraPath: readonly string[] }): Promise<TemplateResult & { demo: true }> {
    const t = parseSiteTemplate(template);
    if (!THEME_SLUG_RE.test(inputs.slug)) throw new NavetteError('TEMPLATE_INVALID', `invalid theme slug "${inputs.slug}": lowercase letters, digits, "-" and "_"`);
    if (!inputs.name.trim()) throw new NavetteError('TEMPLATE_INVALID', 'the name cannot be empty');
    const d = (ms: number) => sleep(ms * this.speed, ctx.signal);
    const themeDir = path.join(site.docroot, 'wp-content', 'themes', inputs.slug);
    const results = new Map<TemplateStepId, TemplateStepResult>();
    const record = (id: TemplateStepId, status: TemplateStepResult['status'], detail?: string) => results.set(id, { id, status, ...(detail ? { detail } : {}) });
    const ordered = () => TEMPLATE_STEP_IDS.map((id) => results.get(id) ?? { id, status: 'skipped' as const, detail: 'not run' });
    let current: TemplateStepId = 'clone';
    const step = async (id: TemplateStepId, fn: () => Promise<string>) => {
      current = id;
      ctx.progress(TEMPLATE_STEP_IDS.indexOf(id), TEMPLATE_STEP_IDS.length, { unit: 'step', message: TEMPLATE_STEPS[id] });
      record(id, 'ok', await ctx.step(TEMPLATE_STEPS[id], fn, { id }));
    };
    const skip = (id: TemplateStepId, why: string) => {
      record(id, 'skipped', why);
      ctx.info(`${TEMPLATE_STEPS[id]}: skipped (${why})`);
    };

    try {
      await step('clone', async () => {
        ctx.info(`cloning ${where(t)} into a temporary folder`);
        await d(500);
        const problem = cloneProblem(t);
        if (problem) throw new NavetteError('TEMPLATE_CLONE_FAILED', problem);
        ctx.info(`cloned ${where(t)} at 3f9c2ab`);
        return `${where(t)} at 3f9c2ab`;
      });
      await step('theme', async () => {
        if (!themeFound(t)) throw new NavetteError('TEMPLATE_THEME_NOT_FOUND', `${t.themePath} is not a folder in the repository`);
        await d(350);
        const detail = `148 file(s) copied from ${t.themePath === '.' ? 'the repository root' : t.themePath} to wp-content/themes/${inputs.slug}`;
        ctx.info(detail);
        return detail;
      });
      for (const [id, rel, names] of [
        ['plugins', 'wp-content/plugins', DEMO_PLUGINS],
        ['mu-plugins', 'wp-content/mu-plugins', DEMO_MU_PLUGINS],
      ] as const) {
        if (!(id === 'plugins' ? t.copyPlugins : t.copyMuPlugins)) {
          skip(id, `the template does not copy ${rel}`);
          continue;
        }
        await step(id, async () => {
          await d(250);
          ctx.info(`${rel}: added ${names.join(', ')}`);
          return `${names.length} added, 0 already there (kept)`;
        });
      }
      if (t.replacements.length === 0) skip('replace', 'no replacements in the template');
      else
        await step('replace', async () => {
          await d(200);
          for (const r of t.replacements) ctx.info(`${r.files[0]}: replaced 1 × "${r.find}"`);
          return `${t.replacements.length} file(s) changed`;
        });
      if (t.gitMode === 'none') skip('git', 'git mode is none');
      else
        await step('git', async () => {
          await d(200);
          ctx.info('git repository created in the theme folder: initial commit 5e1d0a7 by Navette <navette@example.invalid> (no remote)');
          return 'initial commit 5e1d0a7';
        });
      if (t.commands.length === 0) skip('commands', 'no commands in the template');
      else await step('commands', () => this.commands(t, ctx, opts, d));
      if (!t.activate.theme && t.activate.plugins.length === 0) skip('activate', 'nothing to activate');
      else
        await step('activate', async () => {
          await d(300);
          const done: string[] = [];
          if (t.activate.theme) {
            ctx.log('info', `Success: Switched to '${inputs.name}' theme.`, { stream: 'stdout' });
            done.push(`theme ${inputs.slug}`);
          }
          if (t.activate.plugins.length) {
            ctx.log('info', `Success: Activated ${t.activate.plugins.length} of ${t.activate.plugins.length} plugins.`, { stream: 'stdout' });
            done.push(`${t.activate.plugins.length} plugin(s)`);
          }
          return `activated ${done.join(' and ')}`;
        });
      ctx.info('Demo backend: nothing was cloned, copied or run');
      // Like core: the template's notes and manual steps, when it has them.
      return { steps: ordered(), themeDir, ...(t.notes ? { notes: t.notes } : {}), ...(t.manualSteps?.length ? { manualSteps: t.manualSteps } : {}), demo: true };
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      record(current, 'failed', reason);
      for (const id of TEMPLATE_STEP_IDS) if (!results.has(id)) record(id, 'skipped', `not run: ${current} failed`);
      ctx.error(`${TEMPLATE_STEPS[current]} failed: ${reason}`);
      throw new NavetteError('TEMPLATE_STEP_FAILED', `${TEMPLATE_STEPS[current]} failed: ${reason}`, {
        cause: err,
        details: { step: current, reason, steps: ordered(), themeDir },
      });
    }
  }

  /** Each command "runs" when its program is a known one; another fails like core (not found on PATH). */
  private async commands(t: SiteTemplate, ctx: JobContext, opts: { extraPath: readonly string[] }, d: (ms: number) => Promise<void>): Promise<string> {
    // The real lookup searches these first (main's host command PATH); never listed here: they are this Mac's folders.
    ctx.debug(`searching ${opts.extraPath.length} folder(s) of the host command PATH first`);
    for (const argv of t.commands) {
      const [cmd, ...args] = argv as [string, ...string[]];
      const name = path.basename(cmd);
      if (!DEMO_INSTALLED_COMMANDS.has(name)) {
        throw new NavetteError(
          'TEMPLATE_COMMAND_NOT_FOUND',
          `${cmd} is not installed (not found on PATH nor in ${FALLBACK_DIRS.join(', ')}): install it, or change the template's commands`,
        );
      }
      ctx.info(`$ ${formatCommand(cmd, args)}`);
      await d(450);
      const out = args[0] === 'install' ? 'added 812 packages, and audited 813 packages in 14s' : args.includes('build') ? '✓ built in 2.31s' : 'done';
      ctx.log('info', out, { stream: 'stdout' });
    }
    return `${t.commands.length} command(s) run`;
  }
}

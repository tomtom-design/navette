/*
 * Site templates (T76, CONTRACTS.md#site-templates): a new blank site's theme from a boilerplate git
 * repository. Settings › Templates edits them (core's TemplateStore in the data dir, through main), New
 * Site offers them under "Start from", and a `site.template` job applies one after the site is created.
 * Renderer-safe: type-only imports from core, plus copies of core's step ids, titles and theme slug rule
 * (test/templates.test.ts keeps them equal).
 *
 * A repository URL may carry a token (`https://user:token@host/…`, or T117 `https://token@host/…`): main only ever
 * sends it masked (`***`), and a draft that sends the masked URL back keeps the stored one; an edited URL keeps the
 * stored credential behind its `***` on the same host, and the mask itself is never saved.
 *
 * T115 (engine T113): a template may hold notes (plain text) and manual steps (what is left to do by hand after it
 * ran). The result card's "Left to do" lists the template's manual steps when it has any, else the ones Navette
 * derives from what ran (licenses, a git remote…); its notes follow as a short paragraph.
 */
import type { JobEvent, JobSnapshot, SerializedError, SiteTemplate, TemplateReplacement, TemplateStepId, TemplateStepResult } from '@navette/core';

export type { SiteTemplate, TemplateReplacement, TemplateStepId, TemplateStepResult } from '@navette/core';

/** Core's TEMPLATE_JOB_KIND. */
export const TEMPLATE_JOB_KIND = 'site.template';

/** Core's TEMPLATE_STEP_IDS (run order; job step ids = result step ids). */
export const TEMPLATE_STEP_ORDER: readonly TemplateStepId[] = ['clone', 'theme', 'plugins', 'mu-plugins', 'replace', 'git', 'commands', 'activate'];

/** Core's TEMPLATE_STEPS: plain labels, also the job's step titles. */
export const TEMPLATE_STEP_TITLES: Record<TemplateStepId, string> = {
  clone: 'Clone the template repository',
  theme: 'Copy the theme',
  plugins: 'Copy the plugins',
  'mu-plugins': 'Copy the must-use plugins',
  replace: 'Apply the replacements',
  git: 'Start a fresh git repository',
  commands: 'Run the template commands',
  activate: 'Activate the theme and plugins',
};

export function templateSteps(): Array<{ id: TemplateStepId; title: string }> {
  return TEMPLATE_STEP_ORDER.map((id) => ({ id, title: TEMPLATE_STEP_TITLES[id] }));
}

export function isTemplateStepId(v: unknown): v is TemplateStepId {
  return typeof v === 'string' && (TEMPLATE_STEP_ORDER as readonly string[]).includes(v);
}

/** Core's theme slug rule (apply-template.ts THEME_SLUG_RE): the theme folder name and `{slug}`. */
export const THEME_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const TEMPLATE_NAME_MAX = 200;
export const THEME_NAME_MAX = 200;
/** Core's default commands (DEFAULT_TEMPLATE_COMMANDS). */
export const DEFAULT_TEMPLATE_COMMANDS: readonly (readonly string[])[] = [
  ['npm', 'install'],
  ['npm', 'run', 'build'],
];
/** Placeholders a replacement's `with` may hold (core's TEMPLATE_PLACEHOLDERS). */
export const TEMPLATE_PLACEHOLDERS = ['{slug}', '{name}', '{localUrl}'] as const;
/** Core's SiteTemplateSchema limits (T113): notes, one manual step (trimmed), manual steps per template. */
export const TEMPLATE_NOTES_MAX = 4000;
export const TEMPLATE_MANUAL_STEP_MAX = 500;
export const TEMPLATE_MANUAL_STEPS_MAX = 50;

// ---------------------------------------------------------------------------
// IPC shapes
// ---------------------------------------------------------------------------

/** A stored template as the renderer sees it: `repo.url` masked when it carries a password or a username token. */
export interface SiteTemplateView extends SiteTemplate {
  /** The stored URL holds a password or token, shown as `***`: sending the URL back (`***` kept) keeps it. */
  repoCredentials?: true;
}

/** What Settings › Templates sends to save or check. No `id`: a new template (main derives one from the name). */
export interface TemplateDraft {
  id?: string;
  name: string;
  repo: { url: string; branch?: string };
  themePath: string;
  copyPlugins: boolean;
  copyMuPlugins: boolean;
  replacements: TemplateReplacement[];
  gitMode: 'fresh' | 'none';
  commands: string[][];
  activate: { theme: boolean; plugins: string[] };
  /** Plain text about the template (TEMPLATE_NOTES_MAX characters at most); absent: none. */
  notes?: string;
  /** What is left to do by hand once it ran, in order (each 1-TEMPLATE_MANUAL_STEP_MAX characters, TEMPLATE_MANUAL_STEPS_MAX at most). */
  manualSteps?: string[];
}

/** "Check": a shallow clone that only looks for the theme path (core's checkTemplate), as the renderer shows it. */
export interface TemplateCheckView {
  ok: boolean;
  themePathFound: boolean;
  /** The repository checked (credentials masked). */
  repo: string;
  branch?: string;
  themePath: string;
  error?: { code: string; message: string };
}

/** New Site › Start from a template: the template and its inputs (the theme folder and `{name}`). */
export interface NewSiteTemplateChoice {
  id: string;
  /** Theme folder name in wp-content/themes, and `{slug}`. Default: the site's slug. */
  slug: string;
  /** `{name}`, e.g. the theme's display name. Default: the site's name. */
  name: string;
}

/** What the New Site plan says about its template (read-only: nothing is cloned while planning). */
export interface NewSiteTemplatePlan {
  id: string;
  name: string;
  /** Repository, credentials masked. */
  repo: string;
  branch?: string;
  themePath: string;
  slug: string;
  themeName: string;
  /** `<docroot>/wp-content/themes/<slug>`. */
  themeDir: string;
  steps: Array<{ id: TemplateStepId; title: string }>;
  /** T117: the template's commands as command lines (run in the theme folder, on the Mac), shown before Create. */
  commands: string[];
  /**
   * T117: main's keyed hash of the template previewed; `sites.create` sends it back (`templateHash`) and main refuses
   * a template that changed since (TEMPLATE_CHANGED): what runs is what the preview showed.
   */
  hash: string;
}

/** `meta` of a `site.template` job (set by main; display only). */
export interface TemplateJobMeta {
  siteId: string;
  templateId: string;
  templateName: string;
  themeSlug: string;
  themeName: string;
  /** The `site.create` job it follows (New Site). */
  createJobId?: string;
  copyPlugins: boolean;
  copyMuPlugins: boolean;
  gitMode: 'fresh' | 'none';
  /** The template's commands, as command lines (display). */
  commands: string[];
  activateTheme: boolean;
  activatePlugins: string[];
  /**
   * The notes and manual steps of the template it ran (T115): a failed job has no result to carry them
   * (TEMPLATE_STEP_FAILED's details do not), so the card reads them here.
   */
  notes?: string;
  manualSteps?: string[];
}

/** The template part of a `site.create` result (main adds it): the job that applies it, or why none was queued. */
export interface NewSiteTemplateOutcome {
  templateJobId?: string;
  templateError?: SerializedError;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** A job's meta read as TemplateJobMeta (undefined when it is not one). */
export function templateJobMeta(job: Pick<JobSnapshot, 'kind' | 'meta'> | undefined): TemplateJobMeta | undefined {
  const m = job?.kind === TEMPLATE_JOB_KIND ? job.meta : undefined;
  if (!m || typeof m.siteId !== 'string' || typeof m.templateId !== 'string') return undefined;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const manualSteps = strings(m.manualSteps).filter((x) => x.trim());
  return {
    siteId: m.siteId,
    templateId: m.templateId,
    templateName: str(m.templateName) ?? m.templateId,
    themeSlug: str(m.themeSlug) ?? '',
    themeName: str(m.themeName) ?? '',
    ...(str(m.createJobId) ? { createJobId: str(m.createJobId)! } : {}),
    copyPlugins: m.copyPlugins === true,
    copyMuPlugins: m.copyMuPlugins === true,
    gitMode: m.gitMode === 'fresh' ? 'fresh' : 'none',
    commands: strings(m.commands),
    activateTheme: m.activateTheme === true,
    activatePlugins: strings(m.activatePlugins),
    ...(str(m.notes)?.trim() ? { notes: str(m.notes)! } : {}),
    ...(manualSteps.length ? { manualSteps } : {}),
  };
}

// ---------------------------------------------------------------------------
// Form helpers: commands as lines, lists as comma-separated text
// ---------------------------------------------------------------------------

/** `npm run build`; an argument with spaces or quotes is quoted (`"my arg"`). */
export function formatCommandLine(argv: readonly string[]): string {
  return argv.map((a) => (a === '' || /[\s"'\\]/.test(a) ? `"${a.replace(/(["\\])/g, '\\$1')}"` : a)).join(' ');
}

/**
 * One command line → argv (no shell: no variables, pipes or globs). Words split on spaces; "…" and '…'
 * group, `\` escapes the next character. Undefined when a quote is left open or the line is empty.
 */
export function parseCommandLine(line: string): string[] | undefined {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '\\' && quote !== "'" && i + 1 < line.length) {
      cur += line[++i];
      has = true;
    } else if (quote) {
      if (ch === quote) quote = undefined;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) return undefined;
  if (has) out.push(cur);
  return out.length ? out : undefined;
}

/** The commands field (one command per line) → argv arrays; `problem` names the first bad line. */
export function parseCommands(text: string): { commands: string[][]; problem?: string } {
  const commands: string[][] = [];
  for (const [i, raw] of text.split('\n').entries()) {
    if (!raw.trim()) continue;
    const argv = parseCommandLine(raw.trim());
    if (!argv) return { commands, problem: `Line ${i + 1}: a quote is not closed.` };
    const cmd = argv[0]!;
    if (cmd.includes('/') && !cmd.startsWith('/')) return { commands, problem: `Line ${i + 1}: the program must be a command name (npm) or an absolute path.` };
    commands.push(argv);
  }
  return { commands };
}

/** `a, b c` → ['a', 'b', 'c'] (commas or spaces), empty entries dropped. */
export function splitList(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The notes field's problem in plain words, or undefined (core: TEMPLATE_NOTES_MAX characters; the form sends them
 * trimmed, none when blank).
 */
export function templateNotesProblem(notes: string): string | undefined {
  const n = notes.trim().length;
  return n > TEMPLATE_NOTES_MAX ? `Notes: ${TEMPLATE_NOTES_MAX.toLocaleString('en-US')} characters at most (now ${n.toLocaleString('en-US')}).` : undefined;
}

/**
 * The manual steps' first problem in plain words, or undefined. Blank steps are dropped when saved (core trims each
 * one and refuses an empty one).
 */
export function manualStepsProblem(steps: readonly string[]): string | undefined {
  const kept = steps.map((x) => x.trim()).filter(Boolean);
  if (kept.length > TEMPLATE_MANUAL_STEPS_MAX) return `Manual steps: ${TEMPLATE_MANUAL_STEPS_MAX} at most (now ${kept.length}).`;
  const long = steps.findIndex((x) => x.trim().length > TEMPLATE_MANUAL_STEP_MAX);
  if (long !== -1) return `Manual step ${long + 1}: ${TEMPLATE_MANUAL_STEP_MAX} characters at most (now ${steps[long]!.trim().length}).`;
  return undefined;
}

/** A theme slug problem, or undefined. */
export function themeSlugProblem(slug: string): string | undefined {
  if (!slug) return 'Enter the theme folder name.';
  return THEME_SLUG_RE.test(slug) ? undefined : 'Lowercase letters, digits, - and _ (64 max), starting with a letter or digit.';
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;

export function themeNameProblem(name: string): string | undefined {
  const n = name.trim();
  if (!n) return 'Enter the theme name.';
  if (n.length > THEME_NAME_MAX) return `At most ${THEME_NAME_MAX} characters.`;
  if (CONTROL_RE.test(n)) return 'The name must be a single line.';
  return undefined;
}

// ---------------------------------------------------------------------------
// Progress and the result card
// ---------------------------------------------------------------------------

export type TemplateStepState = 'pending' | 'active' | 'done' | 'skipped' | 'failed' | 'cancelled' | 'not-run';

/** The steps a finished job reports: its result's, or (TEMPLATE_STEP_FAILED) its error's details. */
export function finishedTemplateSteps(job: Pick<JobSnapshot, 'status' | 'result' | 'error'> | undefined): TemplateStepResult[] | undefined {
  const raw = job?.status === 'succeeded' ? (job.result as { steps?: unknown } | undefined)?.steps : job?.status === 'failed' ? job.error?.details?.steps : undefined;
  if (!Array.isArray(raw)) return undefined;
  const steps = raw.filter(
    (s): s is TemplateStepResult => !!s && typeof s === 'object' && isTemplateStepId((s as { id?: unknown }).id) && ['ok', 'skipped', 'failed'].includes((s as { status?: unknown }).status as string),
  );
  return steps.length ? steps : undefined;
}

/** Each step's state: from the finished job's steps when it has them, else from its live events (by step id). */
export function templateStepStates(
  job: Pick<JobSnapshot, 'status' | 'result' | 'error'> | undefined,
  events: readonly JobEvent[] | undefined,
): Record<TemplateStepId, TemplateStepState> {
  const out = Object.fromEntries(TEMPLATE_STEP_ORDER.map((id) => [id, 'pending'])) as Record<TemplateStepId, TemplateStepState>;
  const finished = finishedTemplateSteps(job);
  if (finished) {
    for (const s of finished) {
      out[s.id] = s.status === 'ok' ? 'done' : s.status === 'failed' ? 'failed' : s.detail?.startsWith('not run') ? 'not-run' : 'skipped';
    }
    return out;
  }
  let last = -1;
  for (const e of events ?? []) {
    if (e.type === 'step-start' && !e.parentStepId && isTemplateStepId(e.stepId)) {
      out[e.stepId] = 'active';
      last = Math.max(last, TEMPLATE_STEP_ORDER.indexOf(e.stepId));
    } else if (e.type === 'step-end' && isTemplateStepId(e.stepId)) {
      out[e.stepId] = e.status === 'succeeded' ? 'done' : e.status === 'cancelled' ? 'cancelled' : e.status === 'skipped' ? 'skipped' : 'failed';
    }
  }
  // Steps the template turns off never start: those before the last one that started were skipped.
  for (let i = 0; i < last; i++) if (out[TEMPLATE_STEP_ORDER[i]!] === 'pending') out[TEMPLATE_STEP_ORDER[i]!] = 'skipped';
  if (job?.status === 'cancelled' || job?.status === 'failed') {
    for (const id of TEMPLATE_STEP_ORDER) if (out[id] === 'pending') out[id] = 'not-run';
  }
  return out;
}

export interface TemplateCardLine {
  id: TemplateStepId;
  title: string;
  detail?: string;
}

/** The done state's card (T76): what was done, what was not, and what is left to do by hand. */
export interface TemplateCard {
  outcome: 'applied' | 'failed' | 'cancelled';
  done: TemplateCardLine[];
  /** Turned off by the template, or nothing to do. */
  skipped: TemplateCardLine[];
  failed?: TemplateCardLine & {
    reason: string;
    /** The commands step: its reason usually says a program is not on PATH; link to Settings › Runtime › Node and npm. */
    nodeTools: boolean;
  };
  /** Not run because a step failed or the job was stopped. */
  notRun: TemplateCardLine[];
  /**
   * What is left to do by hand: the template's own manual steps when it has any (`manualFrom: 'template'`), else
   * what Navette derives from what ran (licenses, activation, the build, a git remote).
   */
  manual: string[];
  manualFrom: 'template' | 'navette';
  /** The template's notes (plain text). */
  notes?: string;
}

/** The card of a finished `site.template` job (undefined while it runs). */
export function templateCard(
  job: Pick<JobSnapshot, 'status' | 'result' | 'error'> | undefined,
  events: readonly JobEvent[] | undefined,
  meta: TemplateJobMeta,
): TemplateCard | undefined {
  if (!job || (job.status !== 'succeeded' && job.status !== 'failed' && job.status !== 'cancelled')) return undefined;
  const finished = finishedTemplateSteps(job);
  const states = templateStepStates(job, events);
  const detailOf = (id: TemplateStepId) => finished?.find((s) => s.id === id)?.detail;
  const line = (id: TemplateStepId): TemplateCardLine => {
    const detail = detailOf(id);
    return { id, title: TEMPLATE_STEP_TITLES[id], ...(detail && states[id] !== 'not-run' ? { detail } : {}) };
  };
  const pick = (...want: TemplateStepState[]) => TEMPLATE_STEP_ORDER.filter((id) => want.includes(states[id])).map(line);
  const failedId = TEMPLATE_STEP_ORDER.find((id) => states[id] === 'failed');
  const details = job.error?.details;
  const reason = typeof details?.reason === 'string' ? details.reason : (job.error?.message ?? 'unknown error');
  const ok = (id: TemplateStepId) => states[id] === 'done';
  const notDone = (id: TemplateStepId) => states[id] === 'failed' || states[id] === 'not-run' || states[id] === 'cancelled';

  const manual: string[] = [];
  if (ok('plugins')) manual.push('Enter the license keys of the premium plugins the template copied, in WP Admin.');
  if (meta.commands.length && notDone('commands')) {
    manual.push(`Run ${meta.commands.join(', then ')} in the theme folder.`);
  }
  if (meta.activateTheme ? notDone('activate') : ok('theme')) {
    manual.push(`Activate the ${meta.themeName || meta.themeSlug} theme in WP Admin › Appearance › Themes.`);
  }
  if (meta.activatePlugins.length && notDone('activate')) manual.push(`Activate ${meta.activatePlugins.join(', ')} in WP Admin › Plugins.`);
  if (ok('git')) manual.push('Add a remote to the theme’s new git repository before you push it: Navette adds none.');

  // The template's own (T115): its result carries them; a failed or stopped job has none, so the template it ran (meta).
  const result = job.status === 'succeeded' ? (job.result as { notes?: unknown; manualSteps?: unknown } | undefined) : undefined;
  const fromResult = Array.isArray(result?.manualSteps) ? result.manualSteps.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
  const templateSteps = fromResult.length ? fromResult : (meta.manualSteps ?? []);
  const notes = (typeof result?.notes === 'string' && result.notes.trim() ? result.notes : meta.notes)?.trim();
  // Shown once the template did something (it succeeded, or the theme was copied): a template that never applied
  // leaves nothing to do but fix it.
  const showManual = job.status === 'succeeded' || ok('theme');

  return {
    outcome: job.status === 'succeeded' ? 'applied' : job.status === 'cancelled' ? 'cancelled' : 'failed',
    done: pick('done'),
    skipped: pick('skipped'),
    ...(failedId ? { failed: { ...line(failedId), reason, nodeTools: failedId === 'commands' } } : {}),
    notRun: pick('not-run', 'cancelled', 'pending'),
    manual: showManual ? (templateSteps.length ? templateSteps : manual) : [],
    manualFrom: templateSteps.length ? 'template' : 'navette',
    ...(notes ? { notes } : {}),
  };
}

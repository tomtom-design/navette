/*
 * New site (CONTRACTS.md "new-site"): a blank WordPress or a clone of an environment, created in
 * `<sitesRoot>/<folderName>/` and run with DDEV. Core's types plus the renderer-safe helpers the
 * sheet needs (type-only imports from core).
 *
 * The admin password never travels with a plan: the renderer plans a NewSiteDraft (core's input
 * without the password), main keeps the plan and the draft under the plan id, and the password is
 * sent once, with `sites.create`. It is a job secret from then on and is never sent back.
 *
 * `slugify`, the step order and the regexes are copies of core's (the renderer cannot load core's
 * runtime code); test/new-site.test.ts keeps them equal.
 */
import type { EnvironmentInput, NewSiteInput, NewSitePlan, NewSiteStepId, Runtime, RuntimeChoices } from '@navette/core';
import { runtimeProblemHint } from './runtime-problem.js';
import type { NewSiteTemplateChoice, NewSiteTemplatePlan } from './templates.js';

export type { NewSiteInput, NewSitePlan, NewSiteResult, NewSiteSource, NewSiteStepId } from '@navette/core';

/** Blank source as the renderer sends it: the admin password is not part of a plan. */
export interface NewSiteBlankDraft {
  kind: 'blank';
  locale?: string;
  wpVersion?: string;
  admin: { user: string; email: string };
}

export interface NewSiteEnvironmentDraft {
  kind: 'environment';
  environment: EnvironmentInput;
}

/** What `sites.planNew` takes: core's NewSiteInput without the admin password. No paths (folder name only). */
export interface NewSiteDraft extends Omit<NewSiteInput, 'source'> {
  source: NewSiteBlankDraft | NewSiteEnvironmentDraft;
  /**
   * T76, blank sites only: "Start from" a site template, applied by a `site.template` job once the site is created
   * (main reads the template from its store; the renderer sends its id and inputs).
   */
  template?: NewSiteTemplateChoice;
}

/** Sent once with `sites.create` (blank sites only); never stored, logged or returned. */
export interface NewSiteCreateOptions {
  adminPassword?: string;
  /** T117: the previewed template's hash (`NewSiteTemplatePlan.hash`); required when the plan has a template. */
  templateHash?: string;
}

/** Core's plan as the renderer sees it; the plan (and its draft) stay in main under `id`. */
export interface NewSitePlanView extends NewSitePlan {
  id: string;
  /** Planned by the demo backend (nothing will be created on disk or in DDEV). */
  demo?: boolean;
  /** T76: the template applied after the creation steps (nothing is cloned while planning). */
  template?: NewSiteTemplatePlan;
}

/** What the installed DDEV supports, and what a new site gets when nothing is picked. */
export interface NewSiteChoicesView extends RuntimeChoices {
  defaults: Omit<Runtime, 'provider'>;
}

// ---------------------------------------------------------------------------
// Copies of core's rules (live feedback while typing; main and core check again)
// ---------------------------------------------------------------------------

/** Core's SLUG_RE: DNS label, also the DDEV project name. */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** WordPress locales: `en_US`, `fr_CA`, `de_DE_formal`, `fi` (core's LOCALE_RE). */
export const LOCALE_RE = /^[a-z]{2,3}(?:_[A-Z]{2})?(?:_[a-z0-9]+)?$/;
/** WordPress logins (core's ADMIN_USER_RE). */
export const ADMIN_USER_RE = /^[A-Za-z0-9_.@-](?:[A-Za-z0-9_.@ -]{0,58}[A-Za-z0-9_.@-])?$/;
/** WP Engine install names (core's WPE_INSTALL_RE). */
export const INSTALL_RE = /^[a-z][a-z0-9]{2,13}$/;
export const NAME_MAX = 200;
export const PASSWORD_MAX = 1000;

/** Core's slugify (importers/local/plan.ts). */
export function slugify(input: string): string {
  const s = input
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
  return s || 'site';
}

/** Core's step order per source (new-site.ts BLANK_STEPS / ENVIRONMENT_STEPS); titles are NEW_SITE_STEPS. */
export const NEW_SITE_STEP_ORDER: Record<'blank' | 'environment', readonly NewSiteStepId[]> = {
  blank: ['folders', 'configure', 'start', 'download', 'install', 'verify'],
  environment: ['folders', 'configure', 'start', 'pull', 'verify'],
};

/** Core's NEW_SITE_STEPS (stable titles = the job's step-start titles). */
export const NEW_SITE_STEP_TITLES: Record<NewSiteStepId, string> = {
  folders: 'Create the site folders',
  configure: 'Configure the DDEV project',
  start: 'Start the DDEV project',
  download: 'Download WordPress',
  install: 'Install WordPress',
  pull: 'Pull files and database from the environment',
  verify: 'Verify the home page',
};

export function newSiteSteps(kind: 'blank' | 'environment'): { id: NewSiteStepId; title: string }[] {
  return NEW_SITE_STEP_ORDER[kind].map((id) => ({ id, title: NEW_SITE_STEP_TITLES[id] }));
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;

export function nameProblem(name: string): string | undefined {
  const n = name.trim();
  if (!n) return 'Name the site.';
  if (n.length > NAME_MAX) return `At most ${NAME_MAX} characters.`;
  if (CONTROL_RE.test(n)) return 'The name must be a single line.';
  return undefined;
}

export function slugProblem(slug: string): string | undefined {
  if (!slug) return 'Enter a slug.';
  if (!SLUG_RE.test(slug)) return 'Lowercase letters, digits and dashes (63 max), starting and ending with a letter or digit.';
  return undefined;
}

export function localeProblem(locale: string): string | undefined {
  return LOCALE_RE.test(locale) ? undefined : 'A WordPress locale, like en_US or fr_CA.';
}

export function adminUserProblem(user: string): string | undefined {
  if (!user) return 'Enter the admin user name.';
  return ADMIN_USER_RE.test(user) ? undefined : 'Letters, digits, spaces and _ . - @ only (60 max).';
}

/** Never quotes the password. */
export function passwordProblem(password: string): string | undefined {
  if (!password) return 'Enter the admin password, or generate one.';
  if (password.length > PASSWORD_MAX) return `At most ${PASSWORD_MAX} characters.`;
  if (CONTROL_RE.test(password)) return 'No tabs or line breaks.';
  return undefined;
}

const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_.!@#%*';

/** Strong random password for the WordPress admin (Web Crypto: renderer and Node). */
export function generatePassword(length = 20, random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => globalThis.crypto.getRandomValues(b)): string {
  // Rejection sampling: no modulo bias.
  const limit = 256 - (256 % PASSWORD_ALPHABET.length);
  let out = '';
  while (out.length < length) {
    for (const b of random(new Uint8Array(length * 2))) {
      if (b < limit) out += PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
}

/** Common WordPress locales offered in the Language field (any valid locale may be typed). */
export const COMMON_LOCALES: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'en_US', label: 'English (United States)' },
  { code: 'en_CA', label: 'English (Canada)' },
  { code: 'fr_CA', label: 'Français du Canada' },
  { code: 'fr_FR', label: 'Français' },
  { code: 'es_ES', label: 'Español' },
  { code: 'de_DE', label: 'Deutsch' },
  { code: 'it_IT', label: 'Italiano' },
  { code: 'pt_BR', label: 'Português do Brasil' },
  { code: 'nl_NL', label: 'Nederlands' },
];

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** What to do about a new-site error, by code (shown above the message). */
export function newSiteErrorHint(code: string | undefined): { hint: string; action?: 'back' | 'sites-folder' | 'connections' } | undefined {
  switch (code) {
    case 'SITE_CREATE_DEST_EXISTS':
      return { hint: 'A folder with this name is already in the sites folder. Navette never overwrites it: choose another folder name.', action: 'back' };
    case 'SITE_CREATE_SLUG_TAKEN':
      return { hint: 'Another site or DDEV project already uses this slug. Choose another one.', action: 'back' };
    case 'SITE_CREATE_BAD_INPUT':
    case 'SITE_CREATE_BLOCKED':
      return { hint: 'Navette refused these settings. Go back and check the form.', action: 'back' };
    case 'SITE_CREATE_FAILED':
      return { hint: 'Navette removed the folder and the DDEV project this attempt created. Check Docker Desktop, then retry.' };
    case 'DOCKER_NOT_RUNNING':
      return { hint: runtimeProblemHint(code)! };
    case 'SSH_CONNECT_FAILED':
      return { hint: 'Navette could not connect to the environment. Check the host, the user and the SSH key, then retry.', action: 'back' };
    case 'SSH_IDENTITY_MISSING':
    case 'SSH_AGENT_UNAVAILABLE':
      return { hint: 'Navette’s SSH key is not available. Fix it in Settings › Connections, then retry.', action: 'connections' };
    case 'SYNC_BLOCKED':
      return { hint: 'The pull from the environment was refused. Nothing was kept.', action: 'back' };
    case 'TEMPLATE_NOT_FOUND':
      return { hint: 'The template was removed meanwhile. Choose another one under Start from.', action: 'back' };
    case 'PLAN_EXPIRED':
    case 'PLAN_NOT_FOUND':
      return { hint: 'The preview is out of date. Check it again before creating the site.', action: 'back' };
    default:
      return undefined;
  }
}

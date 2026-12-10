/*
 * Settings › Templates (T76): list, save, remove and Check site templates through the TemplateBackend's store
 * (real: core's TemplateStore in the data dir). Main never sends a repository credential: URLs go out masked
 * (maskRepoUrl: on http(s) exactly as core's own `displayRepoUrl` — `***@host`, no password — so the renderer, the
 * logs and core agree; any other scheme masks the password and a username token independently), and a draft that
 * sends the masked URL back keeps the stored one; an edited URL keeps the stored credential behind its `***` on the
 * same host (T117: the mask itself is never saved). A new template's id is derived from its name. Check passes main's host
 * command PATH (T94) as core's `extraPath`, so git found there is the one used. New Site's preview carries a keyed
 * hash of the template (`contentHash`, T117) that Create sends back. No Electron import: tested in Node.
 */
import { createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';
import { createRedactor, describeTemplateIssues, displayRepoUrl, IdSchema, NavetteError, REDACTED, SiteTemplateSchema, slugify } from '@navette/core';
import type { Redactor, SiteTemplate, SiteTemplateInput } from '@navette/core';
import { z } from 'zod';
import { TEMPLATE_NAME_MAX, THEME_NAME_MAX, THEME_SLUG_RE } from '../../shared/templates.js';
import type { SiteTemplateView, TemplateCheckView, TemplateDraft } from '../../shared/templates.js';
import type { TemplateBackend } from './backends.js';

/** A Check gives up after this long (the clone itself is bounded too). */
export const TEMPLATE_CHECK_TIMEOUT_MS = 120_000;

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;

/**
 * A template as Settings › Templates sends it (save, Check): core's schema, every field required but the
 * branch, the id optional (absent: a new template). Unknown keys are refused at the top level.
 */
export const TemplateDraftSchema = SiteTemplateSchema.omit({ id: true, commands: true, name: true })
  .extend({
    id: IdSchema.optional(),
    name: z.string().trim().min(1).max(TEMPLATE_NAME_MAX).refine((v) => !CONTROL_RE.test(v), 'must be a single line'),
    commands: SiteTemplateSchema.shape.commands.unwrap(),
  })
  .strict();

/** New Site › Start from a template: its id, the theme folder name and the theme name (`{slug}`, `{name}`). */
export const NewSiteTemplateChoiceSchema = z
  .object({
    id: IdSchema,
    slug: z.string().regex(THEME_SLUG_RE, 'lowercase letters, digits, - and _ (64 max), starting with a letter or digit'),
    name: z.string().trim().min(1).max(THEME_NAME_MAX).refine((v) => !CONTROL_RE.test(v), 'must be a single line'),
  })
  .strict();

// ---------------------------------------------------------------------------
// Credentials in a repository URL (T117)
// ---------------------------------------------------------------------------

/** Passwords hosts take next to a token given as the username (GitHub's x-oauth-basic, Bitbucket's x-token-auth). */
const TOKEN_PASSWORDS: ReadonlySet<string> = new Set(['x-oauth-basic', 'x-token-auth']);

function decoded(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Which parts of a repository URL's userinfo are secrets: its password, and on http(s) its username when that is a
 * token (no password, or a placeholder one: `https://<token>@host/…`). Undefined for scp-like URLs and local paths;
 * an ssh:// login (`git@`) is not a secret.
 */
function credentialParts(url: string): { u: URL; user: boolean; password: boolean } | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined; // scp-like (git@host:owner/repo.git) or a local path: nothing to hide
  }
  const http = u.protocol === 'https:' || u.protocol === 'http:';
  const password = u.password !== '';
  const user = http && u.username !== '' && (!password || TOKEN_PASSWORDS.has(decoded(u.password).toLowerCase()));
  return { u, user, password };
}

/**
 * The URL for display: on http(s), exactly core's `displayRepoUrl` (the whole userinfo collapses to `***@host`,
 * the password dropped even next to a plain username) — core runs the job and logs the URL the same way, so main
 * and core must show the same text. Any other scheme keeps the finer mask instead: only a real credential is
 * hidden, independently — the password, and/or a username that is itself a token (no password, or a login host's
 * password placeholder) — because ssh's `git@host` login is never a secret.
 */
export function maskRepoUrl(url: string): string {
  const p = credentialParts(url);
  if (!p) return url;
  if (p.u.protocol === 'https:' || p.u.protocol === 'http:') return displayRepoUrl(url);
  if (!p.user && !p.password) return url;
  if (p.user) p.u.username = REDACTED;
  if (p.password) p.u.password = REDACTED;
  return p.u.toString();
}

/** The secrets a repository URL holds, as written and decoded: a template job's secrets, redacted from what it says. */
export function repoUrlSecrets(url: string): string[] {
  const p = credentialParts(url);
  if (!p) return [];
  const raw = [...(p.user ? [p.u.username] : []), ...(p.password ? [p.u.password] : [])];
  return [...new Set(raw.flatMap((s) => [s, decoded(s)]))].filter(Boolean);
}

/** `text` with the URL shown masked, then any of its secrets left elsewhere (a message quoting it in another form). */
export function redactRepoText(text: string, url: string): string {
  const shown = maskRepoUrl(url);
  return createRedactor(repoUrlSecrets(url))(shown === url ? text : text.split(url).join(shown));
}

/** `value` with every string redacted (plain objects and arrays walked): a job's result, an error's details. */
export function redactDeep<T>(value: T, redact: Redactor): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redact(v);
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const proto: unknown = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  };
  return walk(value) as T;
}

/**
 * Run a `site.template` job body with the repository URL's secrets redacted from its result and its error (message,
 * details, stack): the job only redacts log lines, progress and error messages (give it `repoUrlSecrets` as its
 * secrets for those), while a result's step details and TEMPLATE_STEP_FAILED's details quote the repository as is.
 */
export async function redactingRepoSecrets<R>(url: string, run: () => Promise<R>): Promise<R> {
  const secrets = repoUrlSecrets(url);
  if (!secrets.length) return run();
  const redact = createRedactor(secrets);
  try {
    return redactDeep(await run(), redact);
  } catch (err) {
    if (err instanceof Error) {
      err.message = redact(err.message);
      if (err.stack) err.stack = redact(err.stack);
      const e = err as { details?: unknown };
      if (e.details && typeof e.details === 'object') e.details = redactDeep(e.details, redact);
    }
    throw err;
  }
}

/** The stored template with its URL masked (no credential ever leaves main). */
export function templateView(t: SiteTemplate): SiteTemplateView {
  const url = maskRepoUrl(t.repo.url);
  return { ...t, repo: { ...t.repo, url }, ...(url !== t.repo.url ? { repoCredentials: true as const } : {}) };
}

/** JSON with object keys sorted (a template read twice hashes the same, whatever its key order). */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
    return `{${entries
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Absolute folders only, without the PATH delimiter (core refuses anything else in `extraPath`). */
export function usableExtraPath(dirs: readonly string[]): string[] {
  return dirs.filter((d) => path.isAbsolute(d) && !d.includes(path.delimiter));
}

export interface TemplatesDeps {
  backend: () => TemplateBackend;
  /** Main's host command PATH (T94: the login shell's, read at launch). */
  hostCommandPath: () => Promise<string[]>;
}

export class TemplatesService {
  /** This process's key for `contentHash` (previews live in memory: a restart drops them anyway). */
  private readonly hashKey = randomBytes(32);

  constructor(private readonly deps: TemplatesDeps) {}

  /**
   * A keyed digest (HMAC-SHA256) of everything a stored template holds: New Site's preview carries it and Create
   * refuses a template whose digest changed since (T117). Keyed, so it says nothing about the URL's credentials.
   */
  contentHash(t: SiteTemplate): string {
    return createHmac('sha256', this.hashKey).update(stableJson(t)).digest('hex');
  }

  async list(): Promise<SiteTemplateView[]> {
    return (await this.deps.backend().store.list()).map(templateView);
  }

  /** The stored template (not masked): New Site plans and applies with it. */
  async get(id: string): Promise<SiteTemplate | undefined> {
    return this.deps.backend().store.get(id);
  }

  async require(id: string): Promise<SiteTemplate> {
    const t = await this.get(id);
    if (!t) throw new NavetteError('TEMPLATE_NOT_FOUND', 'This template no longer exists. Choose another one, or add it again in Settings › Templates.');
    return t;
  }

  /** Add (no id: one derived from the name) or replace a template; core validates it (TEMPLATE_INVALID). */
  async save(draft: TemplateDraft): Promise<SiteTemplateView> {
    const store = this.deps.backend().store;
    const input = await this.resolve(draft, { mustExist: true });
    const saved = await store.put(input);
    return templateView(saved);
  }

  async remove(id: string): Promise<void> {
    if (!(await this.deps.backend().store.remove(id))) throw new NavetteError('TEMPLATE_NOT_FOUND', 'This template was already removed.');
  }

  /** Core's checkTemplate on the draft (saved or not): a shallow clone that only looks for the theme path. */
  async check(draft: TemplateDraft): Promise<TemplateCheckView> {
    const backend = this.deps.backend();
    const t = await this.resolve(draft, { mustExist: false });
    const view = { repo: maskRepoUrl(t.repo.url), ...(t.repo.branch ? { branch: t.repo.branch } : {}), themePath: t.themePath };
    const parsed = SiteTemplateSchema.safeParse(t);
    if (!parsed.success) return { ...view, ok: false, themePathFound: false, error: { code: 'TEMPLATE_INVALID', message: `invalid template: ${describeTemplateIssues(parsed.error)}` } };
    const signal = AbortSignal.timeout(TEMPLATE_CHECK_TIMEOUT_MS);
    const extraPath = usableExtraPath(await this.deps.hostCommandPath());
    try {
      const r = await backend.check(parsed.data, { extraPath, signal });
      return { ...view, ok: r.ok, themePathFound: r.themePathFound, ...(r.error ? { error: { code: r.error.code, message: redactRepoText(r.error.message, t.repo.url) } } : {}) };
    } catch (err) {
      if (!signal.aborted) throw err;
      return {
        ...view,
        ok: false,
        themePathFound: false,
        error: { code: 'TEMPLATE_CLONE_FAILED', message: `The clone took longer than ${TEMPLATE_CHECK_TIMEOUT_MS / 1000} s: check the URL and your network.` },
      };
    }
  }

  /**
   * The template a draft describes: its id (given, or a free one from the name), and its stored URL when the draft
   * sends the masked one back. `mustExist`: an id that is not stored is refused (saving an edit of a removed template).
   */
  private async resolve(draft: TemplateDraft, opts: { mustExist: boolean }): Promise<SiteTemplateInput> {
    const store = this.deps.backend().store;
    const { id: givenId, ...rest } = draft;
    const stored = givenId ? await store.get(givenId) : undefined;
    if (givenId && !stored && opts.mustExist) throw new NavetteError('TEMPLATE_NOT_FOUND', 'This template was removed meanwhile. Add it again.');
    const id = givenId ?? freeId(slugify(draft.name) || 'template', new Set((await store.list()).map((t) => t.id)));
    const url = stored && draft.repo.url === maskRepoUrl(stored.repo.url) ? stored.repo.url : unmaskedUrl(draft.repo.url, stored?.repo.url);
    return { ...rest, id, repo: { ...rest.repo, url } };
  }
}

/**
 * An edited URL whose credential is still the mask: the stored one behind it, on the same host (scheme, host and
 * port); never the mask itself (T117). On http(s) the mask is core's whole-userinfo form (`***@host`, no
 * password): it means "keep the stored username and password", restored together. Any other scheme keeps the
 * finer mask (password and/or username token, each independently `***`), restored piece by piece. Another host,
 * or a mask with nothing stored behind it (a new template, or one stored without that credential): TEMPLATE_INVALID,
 * the credential to type again.
 */
function unmaskedUrl(url: string, storedUrl: string | undefined): string {
  const draft = credentialParts(url);
  if (!draft) return url;
  if (draft.u.protocol === 'https:' || draft.u.protocol === 'http:') {
    if (draft.u.username !== REDACTED || draft.u.password !== '') return url; // a literal credential, not the mask
    const stored = storedUrl ? credentialParts(storedUrl) : undefined;
    if (!stored || (stored.u.username === '' && stored.u.password === '')) {
      throw new NavetteError('TEMPLATE_INVALID', `Type the repository password or token in place of ${REDACTED}.`);
    }
    if (stored.u.protocol !== draft.u.protocol || stored.u.host !== draft.u.host) {
      throw new NavetteError('TEMPLATE_INVALID', `The repository host changed: type the password or token again in place of ${REDACTED}.`);
    }
    draft.u.username = stored.u.username;
    draft.u.password = stored.u.password;
    return draft.u.toString();
  }
  const maskedUser = draft.u.username === REDACTED;
  const maskedPassword = draft.u.password === REDACTED;
  if (!maskedUser && !maskedPassword) return url;
  const stored = storedUrl ? credentialParts(storedUrl) : undefined;
  if (!stored || (maskedUser && !stored.user) || (maskedPassword && !stored.password)) {
    throw new NavetteError('TEMPLATE_INVALID', `Type the repository password or token in place of ${REDACTED}.`);
  }
  if (stored.u.protocol !== draft.u.protocol || stored.u.host !== draft.u.host) {
    throw new NavetteError('TEMPLATE_INVALID', `The repository host changed: type the password or token again in place of ${REDACTED}.`);
  }
  if (maskedUser) draft.u.username = stored.u.username;
  if (maskedPassword) draft.u.password = stored.u.password;
  return draft.u.toString();
}

/** `base`, else `base-2`, `base-3`… (64 characters at most, core's IdSchema). */
function freeId(base: string, taken: Set<string>): string {
  const root = base.slice(0, 58).replace(/-+$/, '') || 'template';
  if (!taken.has(root)) return root;
  for (let i = 2; ; i++) if (!taken.has(`${root}-${i}`)) return `${root}-${i}`;
}


/*
 * Settings › Templates (T76): list, save, remove and Check site templates through the TemplateBackend's store
 * (real: core's TemplateStore in the data dir). Main never sends a repository password: URLs go out masked
 * (core's displayRepoUrl), and a draft that sends a masked URL back keeps the stored one. A new template's id
 * is derived from its name. Check passes main's host command PATH (T94) as core's `extraPath`, so git found
 * there is the one used. No Electron import: tested in Node.
 */
import path from 'node:path';
import { describeTemplateIssues, displayRepoUrl, IdSchema, NavetteError, SiteTemplateSchema, slugify } from '@navette/core';
import type { SiteTemplate, SiteTemplateInput } from '@navette/core';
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

/** The stored template with its URL masked (no password ever leaves main). */
export function templateView(t: SiteTemplate): SiteTemplateView {
  const url = displayRepoUrl(t.repo.url);
  return { ...t, repo: { ...t.repo, url }, ...(url !== t.repo.url ? { repoCredentials: true as const } : {}) };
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
  constructor(private readonly deps: TemplatesDeps) {}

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
    const view = { repo: displayRepoUrl(t.repo.url), ...(t.repo.branch ? { branch: t.repo.branch } : {}), themePath: t.themePath };
    const parsed = SiteTemplateSchema.safeParse(t);
    if (!parsed.success) return { ...view, ok: false, themePathFound: false, error: { code: 'TEMPLATE_INVALID', message: `invalid template: ${describeTemplateIssues(parsed.error)}` } };
    const signal = AbortSignal.timeout(TEMPLATE_CHECK_TIMEOUT_MS);
    const extraPath = usableExtraPath(await this.deps.hostCommandPath());
    try {
      const r = await backend.check(parsed.data, { extraPath, signal });
      return { ...view, ok: r.ok, themePathFound: r.themePathFound, ...(r.error ? { error: { code: r.error.code, message: displayRepoMessage(r.error.message, t.repo.url) } } : {}) };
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
    const url = stored && draft.repo.url === displayRepoUrl(stored.repo.url) ? stored.repo.url : draft.repo.url;
    return { ...rest, id, repo: { ...rest.repo, url } };
  }
}

/** `base`, else `base-2`, `base-3`… (64 characters at most, core's IdSchema). */
function freeId(base: string, taken: Set<string>): string {
  const root = base.slice(0, 58).replace(/-+$/, '') || 'template';
  if (!taken.has(root)) return root;
  for (let i = 2; ; i++) if (!taken.has(`${root}-${i}`)) return `${root}-${i}`;
}

/** Core already masks the password in its messages; this is defence in depth for a message quoting the raw URL. */
function displayRepoMessage(message: string, url: string): string {
  const shown = displayRepoUrl(url);
  return shown === url ? message : message.split(url).join(shown);
}


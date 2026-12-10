/*
 * Site templates (contract: .teams/shared/CONTRACTS.md#site-templates): a new site's theme from a
 * boilerplate git repository. Templates are user configuration, stored in `<dataDir>/templates.json`
 * (atomic writes, mode 0600, zod-validated); none ship in the code. `applyTemplate` / `checkTemplate`
 * (sites/apply-template.ts) use them.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError } from '../errors.js';
import { IdSchema } from '../types/common.js';
import { atomicWriteFile, isNotFound } from '../util/fs.js';

export const TEMPLATES_FILE = 'templates.json';

/** Commands run when a template lists none: `npm install`, then `npm run build`. */
export const DEFAULT_TEMPLATE_COMMANDS: readonly (readonly string[])[] = [
  ['npm', 'install'],
  ['npm', 'run', 'build'],
];

/** Placeholders a replacement's `with` may contain (replaced by the inputs and the site). */
export const TEMPLATE_PLACEHOLDERS = ['{slug}', '{name}', '{localUrl}'] as const;

const NO_CONTROL = /^[^\0\r\n]*$/;

/**
 * Accepted repository URLs: https://…, ssh://…, scp-like `[user@]host:path`, file:///… or an absolute
 * local path (tests). Never a leading `-` (option injection) nor another git transport (`ext::`, git://, http://).
 */
export function isTemplateRepoUrl(url: string): boolean {
  if (!NO_CONTROL.test(url) || url.startsWith('-')) return false;
  if (/^[A-Za-z0-9+.-]+::/.test(url)) return false; // `<transport>::<address>`: git remote helpers (ext::…)
  if (/^(https|ssh):\/\//i.test(url)) {
    try {
      const u = new URL(url);
      return u.hostname !== '' && !u.hostname.startsWith('-');
    } catch {
      return false;
    }
  }
  if (url.startsWith('file:///')) return true;
  if (url.startsWith('/')) return true;
  // scp-like: [user@]host:path (an ssh config alias works as the host)
  return /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*:(?!\/\/)\S+$/.test(url);
}

/** A git branch name we pass to `git clone --branch`: no leading `-`, no `..`, no spaces. */
const BRANCH_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;

/** A path relative to the repository (or theme folder): no leading `/`, no `..` segment, no control characters. */
function isSafeRelative(p: string): boolean {
  if (!NO_CONTROL.test(p) || p.startsWith('/') || p.includes('\\')) return false;
  return !p.split('/').includes('..');
}

const RelativeRepoPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine(isSafeRelative, 'must be a path inside the repository (relative, no "..")')
  .refine((p) => !p.split('/').includes('.git'), 'must not be inside .git')
  .transform((p) => path.posix.normalize(p).replace(/\/+$/, '') || '.');

const GlobSchema = z.string().min(1).max(512).refine(isSafeRelative, 'must be a glob relative to the theme folder (no leading "/", no "..")');

/** A plugin as `wp plugin activate` takes it: the plugin's folder (or single-file) name. */
const PluginNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/, 'must be a plugin folder name');

/** argv: the program is a bare name looked up on PATH or an absolute path, never a path into the repository. */
const CommandSchema = z
  .array(z.string().min(1).max(8192).refine((a) => !a.includes('\0'), 'must not contain NUL'))
  .min(1)
  .max(200)
  .refine(([cmd]) => cmd !== undefined && (path.isAbsolute(cmd) || !cmd.includes('/')), 'the program must be a command name or an absolute path');

export const TemplateReplacementSchema = z.object({
  /** Globs relative to the new theme folder (`style.css`, `**\/*.php`). Text files only. */
  files: z.array(GlobSchema).min(1).max(100),
  find: z.string().min(1).max(4096),
  /** Literal text; `{slug}`, `{name}` and `{localUrl}` are replaced by the inputs and the site's local URL. */
  with: z.string().max(4096),
});
export type TemplateReplacement = z.infer<typeof TemplateReplacementSchema>;

export const SiteTemplateSchema = z.object({
  id: IdSchema,
  name: z.string().trim().min(1).max(200),
  repo: z.object({
    /** git URL: https, ssh (or scp-like), or a local path (tests). */
    url: z.string().trim().min(1).max(2048).refine(isTemplateRepoUrl, 'must be an https or ssh git URL, or an absolute local path'),
    /** Default: the repository's default branch. */
    branch: z.string().regex(BRANCH_RE, 'must be a git branch name').optional(),
  }),
  /** The theme folder in the repository, e.g. `wp-content/themes/starter` (`.` = the repository is the theme). */
  themePath: RelativeRepoPathSchema,
  /** Copy the repository's wp-content/plugins (never overwrites what the site has). */
  copyPlugins: z.boolean(),
  /** Copy the repository's wp-content/mu-plugins (never overwrites). */
  copyMuPlugins: z.boolean(),
  replacements: z.array(TemplateReplacementSchema).max(200),
  /** `fresh`: a new git repository in the theme folder with one initial commit (never pushed). */
  gitMode: z.enum(['fresh', 'none']),
  /** argv arrays run in the theme folder on the host (spawn, no shell). Only from here, never from the repository. */
  commands: z
    .array(CommandSchema)
    .max(50)
    .default(() => DEFAULT_TEMPLATE_COMMANDS.map((c) => [...c])),
  activate: z.object({
    theme: z.boolean(),
    plugins: z.array(PluginNameSchema).max(200),
  }),
  /** Free-form notes about the template, shown by `navette templates show` (plain text, e.g. what it is for). */
  notes: z.string().max(4000).optional(),
  /** Steps a person must still do by hand after the template runs; printed at the end of `navette new --template`. */
  manualSteps: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
});
/** A validated template (defaults applied). */
export type SiteTemplate = z.infer<typeof SiteTemplateSchema>;
/** What `TemplateStore.put` accepts (`commands` may be omitted). */
export type SiteTemplateInput = z.input<typeof SiteTemplateSchema>;

const TemplatesFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    templates: z.array(SiteTemplateSchema),
  })
  .superRefine((f, c) => {
    const seen = new Set<string>();
    for (const t of f.templates) {
      if (seen.has(t.id)) c.addIssue({ code: 'custom', message: `duplicate template id "${t.id}"`, path: ['templates'] });
      seen.add(t.id);
    }
  });
type TemplatesFile = z.infer<typeof TemplatesFileSchema>;

/** Zod issues as one line: `repo.url: must be …; themePath: …`. */
export function describeTemplateIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.length ? i.path.join('.') + ': ' : ''}${i.message}`).join('; ');
}

/** Validate a template (defaults applied). Throws TEMPLATE_INVALID listing the problems. */
export function parseSiteTemplate(input: unknown): SiteTemplate {
  const r = SiteTemplateSchema.safeParse(input);
  if (!r.success) throw new NavetteError('TEMPLATE_INVALID', `invalid template: ${describeTemplateIssues(r.error)}`);
  return r.data;
}

/**
 * `<dataDir>/templates.json`, shared by the CLI and the desktop app. Every write re-reads the file,
 * validates the whole document and replaces it atomically (mode 0600: a repo URL may carry a token).
 * Writes from one instance are serialized.
 */
export class TemplateStore {
  readonly dataDir: string;
  readonly filePath: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, TEMPLATES_FILE);
  }

  async list(): Promise<SiteTemplate[]> {
    return (await this.read()).templates;
  }

  async get(id: string): Promise<SiteTemplate | undefined> {
    return (await this.read()).templates.find((t) => t.id === id);
  }

  /** Add the template, or replace the one with the same id. Returns the stored (validated) template. */
  async put(template: SiteTemplateInput): Promise<SiteTemplate> {
    const valid = parseSiteTemplate(template);
    return this.mutate((file) => {
      const i = file.templates.findIndex((t) => t.id === valid.id);
      if (i === -1) file.templates.push(valid);
      else file.templates[i] = valid;
      return valid;
    });
  }

  /** Remove a template. False when there was none with this id. */
  async remove(id: string): Promise<boolean> {
    return this.mutate((file) => {
      const before = file.templates.length;
      file.templates = file.templates.filter((t) => t.id !== id);
      return file.templates.length !== before;
    });
  }

  private async read(): Promise<TemplatesFile> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if (isNotFound(err)) return { schemaVersion: 1, templates: [] };
      throw err;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new NavetteError('TEMPLATE_STORE_INVALID', `${this.filePath} is not valid JSON`, { cause: err });
    }
    const r = TemplatesFileSchema.safeParse(raw);
    if (!r.success) throw new NavetteError('TEMPLATE_STORE_INVALID', `${this.filePath}: ${describeTemplateIssues(r.error)}`);
    return r.data;
  }

  private mutate<T>(fn: (file: TemplatesFile) => T): Promise<T> {
    const next = this.chain.then(async () => {
      const file = await this.read();
      const out = fn(file);
      const valid = TemplatesFileSchema.parse(file);
      await atomicWriteFile(this.filePath, JSON.stringify(valid, null, 2) + '\n', { mode: 0o600 });
      return out;
    });
    this.chain = next.catch(() => undefined);
    return next;
  }
}

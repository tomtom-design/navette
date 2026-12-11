import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { NavetteError } from '../errors.js';
import { EnvironmentEditSchema, EnvironmentSchema, SiteSchema } from '../types/site.js';
import type { Environment, Site } from '../types/site.js';
import { atomicWriteFile, isNotFound } from '../util/fs.js';
import { newId } from '../util/ids.js';
import { defaultDataDir } from './paths.js';
import { emptyRegistry, REGISTRY_MIGRATIONS, REGISTRY_SCHEMA_VERSION, RegistryFileSchema } from './schema.js';
import type { RegistryFile } from './schema.js';

export type RegistryErrorCode =
  | 'REGISTRY_NOT_FOUND'
  | 'REGISTRY_CONFLICT'
  | 'REGISTRY_INVALID'
  | 'REGISTRY_CORRUPT'
  | 'REGISTRY_UNSUPPORTED_VERSION';

export class RegistryError extends NavetteError {
  declare readonly code: RegistryErrorCode;
  constructor(code: RegistryErrorCode, message: string, options?: { cause?: unknown }) {
    super(code, message, options);
    this.name = 'RegistryError';
  }
}

/** Site to add: id/timestamps are generated when omitted. Environment ids too. */
export type SiteInput = Omit<Site, 'id' | 'createdAt' | 'updatedAt' | 'environments'> & {
  id?: string;
  environments?: EnvironmentInput[];
};
export type EnvironmentInput = Omit<Environment, 'id'> & { id?: string };
/** The slug is immutable: it names the site's backups folder and its DDEV project (updateSite refuses a new one). */
export type SitePatch = Partial<Omit<Site, 'id' | 'slug' | 'environments' | 'createdAt' | 'updatedAt'>>;
export type EnvironmentPatch = Partial<Omit<Environment, 'id'>>;

export interface SiteRegistryOptions {
  /** Defaults to `$NAVETTE_DATA_DIR` or `~/Library/Application Support/Navette`. */
  dataDir?: string;
  fileName?: string;
  now?: () => Date;
}

/**
 * JSON-file registry of sites and environments.
 * Every mutation re-reads the file, applies the change, validates the whole document and writes
 * it atomically. Mutations from one instance are serialized.
 */
export class SiteRegistry {
  readonly dataDir: string;
  readonly filePath: string;
  private readonly now: () => Date;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: SiteRegistryOptions = {}) {
    this.dataDir = path.resolve(opts.dataDir ?? defaultDataDir());
    this.filePath = path.join(this.dataDir, opts.fileName ?? 'sites.json');
    this.now = opts.now ?? (() => new Date());
  }

  /** Read, migrate and validate the registry file (empty registry if the file does not exist). */
  async read(): Promise<RegistryFile> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if (isNotFound(err)) return emptyRegistry();
      throw err;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new RegistryError('REGISTRY_CORRUPT', `Registry file is not valid JSON: ${this.filePath}`, { cause: err });
    }
    if (typeof raw !== 'object' || raw === null || typeof (raw as { schemaVersion?: unknown }).schemaVersion !== 'number') {
      throw new RegistryError('REGISTRY_CORRUPT', `Registry file has no schemaVersion: ${this.filePath}`);
    }
    let data = raw as Record<string, unknown>;
    let version = data.schemaVersion as number;
    if (version > REGISTRY_SCHEMA_VERSION) {
      throw new RegistryError(
        'REGISTRY_UNSUPPORTED_VERSION',
        `Registry schemaVersion ${version} is newer than supported (${REGISTRY_SCHEMA_VERSION}). Upgrade Navette.`,
      );
    }
    while (version < REGISTRY_SCHEMA_VERSION) {
      const migrate = REGISTRY_MIGRATIONS[version];
      if (!migrate) throw new RegistryError('REGISTRY_UNSUPPORTED_VERSION', `No migration from schemaVersion ${version}`);
      data = { ...migrate(data), schemaVersion: version + 1 };
      version++;
    }
    return validate(RegistryFileSchema, data, `Invalid registry file ${this.filePath}`);
  }

  async listSites(): Promise<Site[]> {
    return (await this.read()).sites;
  }

  async getSite(idOrSlug: string): Promise<Site | undefined> {
    return findSite(await this.read(), idOrSlug);
  }

  async requireSite(idOrSlug: string): Promise<Site> {
    const site = await this.getSite(idOrSlug);
    if (!site) throw new RegistryError('REGISTRY_NOT_FOUND', `No site "${idOrSlug}"`);
    return site;
  }

  async addSite(input: SiteInput): Promise<Site> {
    const [site] = await this.addSites([input]);
    return site!;
  }

  /** Add several sites in a single atomic write (all or nothing). */
  async addSites(inputs: readonly SiteInput[]): Promise<Site[]> {
    return this.mutate((data) => {
      const ts = this.now().toISOString();
      const added: Site[] = [];
      for (const input of inputs) {
        const environments = (input.environments ?? []).map((e) => ({ ...e, id: e.id ?? newId('env') }));
        // New environments get the edit-time checks too (EnvironmentEditSchema), then the stored shape.
        environments.forEach((e, i) => validate(EnvironmentEditSchema, e, `Invalid site "${input.slug}": environment ${i} ("${e.name}")`));
        const site = validate(
          SiteSchema,
          { ...input, id: input.id ?? newId('site'), environments, createdAt: ts, updatedAt: ts },
          `Invalid site "${input.slug}"`,
        );
        if (data.sites.some((s) => s.id === site.id)) {
          throw new RegistryError('REGISTRY_CONFLICT', `A site with id "${site.id}" already exists`);
        }
        if (data.sites.some((s) => s.slug === site.slug)) {
          throw new RegistryError('REGISTRY_CONFLICT', `A site with slug "${site.slug}" already exists`);
        }
        data.sites.push(site);
        added.push(site);
      }
      return added;
    });
  }

  /** Throws REGISTRY_INVALID for a patch (from untyped callers) that carries another slug: the slug never changes. */
  async updateSite(idOrSlug: string, patch: SitePatch): Promise<Site> {
    return this.mutate((data) => {
      const idx = indexOfSite(data, idOrSlug);
      const current = data.sites[idx]!;
      if ('slug' in patch && (patch as { slug?: unknown }).slug !== current.slug) {
        throw new RegistryError(
          'REGISTRY_INVALID',
          `Invalid update for site "${current.slug}": the slug cannot change (it names the backups folder and the DDEV project)`,
        );
      }
      const next = validate(
        SiteSchema,
        { ...current, ...patch, id: current.id, slug: current.slug, environments: current.environments, updatedAt: this.now().toISOString() },
        `Invalid update for site "${current.slug}"`,
      );
      data.sites[idx] = next;
      return next;
    });
  }

  async removeSite(idOrSlug: string): Promise<Site> {
    return this.mutate((data) => {
      const idx = indexOfSite(data, idOrSlug);
      const [removed] = data.sites.splice(idx, 1);
      return removed!;
    });
  }

  async addEnvironment(siteIdOrSlug: string, input: EnvironmentInput): Promise<Environment> {
    return this.mutate((data) => {
      const idx = indexOfSite(data, siteIdOrSlug);
      const site = data.sites[idx]!;
      const env = validate(EnvironmentEditSchema, { ...input, id: input.id ?? newId('env') }, 'Invalid environment');
      data.sites[idx] = this.touch(site, [...site.environments, env]);
      return env;
    });
  }

  /**
   * A patch that contains `url` clears `urlSource` (the URL is now the caller's), unless it sets `urlSource` too.
   * A patch that contains `host` is checked as an edit (EnvironmentEditSchema).
   */
  async updateEnvironment(siteIdOrSlug: string, envIdOrName: string, patch: EnvironmentPatch): Promise<Environment> {
    return this.mutate((data) => {
      const idx = indexOfSite(data, siteIdOrSlug);
      const site = data.sites[idx]!;
      const envIdx = indexOfEnv(site, envIdOrName);
      const current = site.environments[envIdx]!;
      const merged: Environment = { ...current, ...patch, id: current.id };
      if ('url' in patch && !('urlSource' in patch)) delete merged.urlSource;
      // A patch that sets the host gets the edit-time checks; other edits of an environment saved by an
      // earlier build with an unsafe ssh name (rename, URL, protection) stay possible.
      const env = validate('host' in patch ? EnvironmentEditSchema : EnvironmentSchema, merged, 'Invalid environment');
      const envs = [...site.environments];
      envs[envIdx] = env;
      data.sites[idx] = this.touch(site, envs);
      return env;
    });
  }

  /**
   * Store `url` (with `urlSource: 'sync'`) on an environment that has no `url` at write time: the check
   * runs under the registry lock, so a URL set concurrently is never overwritten. Returns whether it
   * was stored (nothing is written when it was not). Throws REGISTRY_NOT_FOUND / REGISTRY_INVALID.
   */
  async setEnvironmentUrlIfUnset(siteIdOrSlug: string, envIdOrName: string, url: string): Promise<boolean> {
    return this.mutate(
      (data) => {
        const idx = indexOfSite(data, siteIdOrSlug);
        const site = data.sites[idx]!;
        const envIdx = indexOfEnv(site, envIdOrName);
        const current = site.environments[envIdx]!;
        if (current.url !== undefined) return false;
        const env = validate(EnvironmentSchema, { ...current, url, urlSource: 'sync', id: current.id }, 'Invalid environment');
        const envs = [...site.environments];
        envs[envIdx] = env;
        data.sites[idx] = this.touch(site, envs);
        return true;
      },
      { write: (stored) => stored },
    );
  }

  async removeEnvironment(siteIdOrSlug: string, envIdOrName: string): Promise<Environment> {
    return this.mutate((data) => {
      const idx = indexOfSite(data, siteIdOrSlug);
      const site = data.sites[idx]!;
      const envIdx = indexOfEnv(site, envIdOrName);
      const envs = [...site.environments];
      const [removed] = envs.splice(envIdx, 1);
      data.sites[idx] = this.touch(site, envs);
      return removed!;
    });
  }

  private touch(site: Site, environments: Environment[]): Site {
    return validate(
      SiteSchema,
      { ...site, environments, updatedAt: this.now().toISOString() },
      `Invalid site "${site.slug}"`,
    );
  }

  /** Serialized read → modify → validate → atomic write (skipped when `opts.write(out)` is false). */
  private mutate<T>(fn: (data: RegistryFile) => T, opts: { write?: (out: T) => boolean } = {}): Promise<T> {
    const run = async (): Promise<T> => {
      const data = await this.read();
      const out = fn(data);
      if (opts.write && !opts.write(out)) return out;
      const next = validate(RegistryFileSchema, data, 'Registry would become invalid');
      await atomicWriteFile(this.filePath, JSON.stringify(next, null, 2) + '\n');
      return out;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }
}

function findSite(data: RegistryFile, idOrSlug: string): Site | undefined {
  return data.sites.find((s) => s.id === idOrSlug) ?? data.sites.find((s) => s.slug === idOrSlug);
}

function indexOfSite(data: RegistryFile, idOrSlug: string): number {
  let idx = data.sites.findIndex((s) => s.id === idOrSlug);
  if (idx === -1) idx = data.sites.findIndex((s) => s.slug === idOrSlug);
  if (idx === -1) throw new RegistryError('REGISTRY_NOT_FOUND', `No site "${idOrSlug}"`);
  return idx;
}

function indexOfEnv(site: Site, idOrName: string): number {
  let idx = site.environments.findIndex((e) => e.id === idOrName);
  if (idx === -1) idx = site.environments.findIndex((e) => e.name === idOrName);
  if (idx === -1) throw new RegistryError('REGISTRY_NOT_FOUND', `Site "${site.slug}" has no environment "${idOrName}"`);
  return idx;
}

function validate<S extends z.ZodType>(schema: S, value: unknown, context: string): z.infer<S> {
  const res = schema.safeParse(value);
  if (!res.success) {
    throw new RegistryError('REGISTRY_INVALID', `${context}:\n${z.prettifyError(res.error)}`, { cause: res.error });
  }
  return res.data;
}

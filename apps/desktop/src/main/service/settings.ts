import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, DEFAULT_SITES_ROOT, IdSchema, isNotFound, NavetteError } from '@navette/core';
import { z } from 'zod';
import { BROWSER_BUNDLE_IDS } from '../../shared/browsers.js';
import { MAX_FAVORITES, pruneFavorites, withFavorite } from '../../shared/favorites.js';
import { cleanVersion, isVersion } from '../../shared/release-notes.js';
import type { Settings, SettingsPatch, SshIdentitySettings } from '../../shared/types.js';
import { claudeCommandProblem, DEFAULT_CLAUDE_COMMAND, normalizeClaudeCommand } from './theme.js';

/** `claude` + plain flags (see claudeCommandProblem): never an arbitrary shell command. */
export const ClaudeCommandSchema = z
  .string()
  .max(300)
  .superRefine((v, ctx) => {
    const problem = claudeCommandProblem(v);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  })
  .transform(normalizeClaudeCommand);

/** `~`, `~/…` or an absolute path, without `..` segments. Only main sets it (folder picker / reset). */
export const SitesRootSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((v) => v === '~' || v.startsWith('~/') || path.isAbsolute(v), 'must be absolute or start with ~/')
  .refine((v) => !v.split('/').includes('..'), 'must not contain ..');

/** Characters an ssh_config argument cannot hold (core refuses them with SSH_IDENTITY_BAD_PATH). */
// eslint-disable-next-line no-control-regex
const SSH_CONFIG_UNSAFE_RE = /["\\%\u0000-\u001f\u007f]|\$\{/;

/** `~/…` or absolute, without `..` segments nor characters ssh config files cannot hold. */
const SshPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((v) => v.startsWith('~/') || path.isAbsolute(v), 'must be absolute or start with ~/')
  .refine((v) => !v.split('/').includes('..'), 'must not contain ..')
  .refine((v) => !SSH_CONFIG_UNSAFE_RE.test(v), 'contains characters ssh config files cannot hold');
const SshPublicKeyPathSchema = SshPathSchema.refine((v) => v.endsWith('.pub'), 'must be a .pub file');

/** Navette's SSH identity as main sets it (Settings > Connections: file picker in main, resets). Absent = core's default. */
export const SshIdentityInputSchema = z.object({ publicKeyPath: SshPublicKeyPathSchema.optional(), agentSocket: SshPathSchema.optional() }).strict();

/** On read: a bad field (hand-edited file) falls back to core's default for that field only. */
const StoredSshIdentitySchema = z.object({
  publicKeyPath: SshPublicKeyPathSchema.optional().catch(undefined),
  agentSocket: SshPathSchema.optional().catch(undefined),
});

/**
 * Favorite site ids. On read, entries that are not ids and repeats are dropped, the rest kept (a
 * hand-edited file loses only its bad entries).
 */
const StoredFavoriteSitesSchema = z
  .array(z.unknown())
  .transform((ids) => [...new Set(ids.filter((v): v is string => IdSchema.safeParse(v).success))].slice(0, MAX_FAVORITES));

/** Settings › Open sites in (T64): `system` or a known browser's bundle id, never a path or another app. */
export const SiteBrowserSchema = z.enum(['system', ...BROWSER_BUNDLE_IDS]);

/** Sites whose "Found on WP Engine" card was dismissed: read like the favorites (bad entries dropped, the rest kept). */
const StoredDismissedSchema = StoredFavoriteSitesSchema;

/** An app version as Navette records it (`1.2.3`, a `v` dropped). */
export const AppVersionSchema = z
  .string()
  .max(64)
  .refine(isVersion, 'must be a version (1.2.3)')
  .transform((v) => cleanVersion(v)!);

export const SettingsSchema = z.object({
  theme: z.enum(['system', 'light', 'dark']),
  editor: z.enum(['auto', 'vscode', 'cursor']),
  defaultPerformanceMode: z.enum(['none', 'mutagen']),
  terminal: z.enum(['warp']),
  claudeCommand: ClaudeCommandSchema,
  openAtLogin: z.boolean(),
  sitesRoot: SitesRootSchema,
  sshIdentity: StoredSshIdentitySchema,
  checkForUpdates: z.boolean(),
  favoriteSites: StoredFavoriteSitesSchema,
  dismissedWpeSuggestions: StoredDismissedSchema,
  showSiteIcons: z.boolean(),
  siteBrowser: SiteBrowserSchema,
  notifyBackgroundJobs: z.boolean(),
  wpAdminAutoLogin: z.boolean(),
  lastSeenVersion: AppVersionSchema.nullable(),
});

/**
 * What the renderer may patch: everything but sitesRoot and sshIdentity (paths never come from the
 * renderer), favoriteSites (settings.setFavorite) and dismissedWpeSuggestions
 * (settings.setWpeSuggestionsDismissed), both checked against the registry in main, and lastSeenVersion
 * (main records the running version itself: app.dismissWhatsNew).
 */
export const SettingsPatchSchema = SettingsSchema.omit({ sitesRoot: true, sshIdentity: true, favoriteSites: true, dismissedWpeSuggestions: true, lastSeenVersion: true })
  .partial()
  .strict();

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  editor: 'auto',
  defaultPerformanceMode: 'none',
  terminal: 'warp',
  claudeCommand: DEFAULT_CLAUDE_COMMAND,
  openAtLogin: false,
  sitesRoot: DEFAULT_SITES_ROOT,
  sshIdentity: {},
  // Absent from files written before T38: read field by field, so they get this default.
  checkForUpdates: true,
  // Absent from files written before T47: no favorites.
  favoriteSites: [],
  // Absent from files written before T49: no dismissed "Found on WP Engine" card.
  dismissedWpeSuggestions: [],
  // Absent from files written before T58: site icons shown.
  showSiteIcons: true,
  // Absent from files written before T64 (or naming a browser Navette no longer knows): the default browser.
  siteBrowser: 'system',
  // Absent from files written before T71: job notifications on.
  notifyBackgroundJobs: true,
  // Absent from files written before T74: WP Admin logs in by itself (running sites set up in Navette).
  wpAdminAutoLogin: true,
  // Absent from files written before T88 (or not a version): never recorded. The launch decision
  // (src/main/service/whats-new.ts) tells an earlier version's data from a fresh install.
  lastSeenVersion: null,
};

/** Desktop preferences, `<dataDir>/desktop-settings.json` (no secrets ever go here). */
export class SettingsStore {
  readonly filePath: string;
  private cache: Settings | undefined;
  /** Writes run one at a time (favorites are pruned in the background while the user changes settings). */
  private writes: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'desktop-settings.json');
  }

  async get(): Promise<Settings> {
    if (this.cache) return this.cache;
    let raw: unknown = {};
    try {
      raw = JSON.parse(await readFile(this.filePath, 'utf8'));
    } catch (err) {
      if (!isNotFound(err)) raw = {}; // corrupt file: fall back to defaults, rewrite on next save
    }
    // Field by field: one bad value (hand-edited file, older version) only resets that field.
    const stored = isObject(raw) ? raw : {};
    const out: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    for (const [key, schema] of Object.entries(SettingsSchema.shape)) {
      const parsed = (schema as z.ZodType).safeParse(stored[key]);
      if (parsed.success) out[key] = parsed.data;
    }
    this.cache = SettingsSchema.parse(out);
    return this.cache;
  }

  update(patch: SettingsPatch): Promise<Settings> {
    return this.write((current) => ({ ...current, ...SettingsPatchSchema.parse(patch) }));
  }

  /** Main only (folder picker / reset): `~/…` or absolute. */
  setSitesRoot(sitesRoot: string): Promise<Settings> {
    return this.write((current) => ({ ...current, sitesRoot: SitesRootSchema.parse(sitesRoot) }));
  }

  /** Main only (Settings > Connections): `~/…` or absolute paths; an absent field means core's default. */
  setSshIdentity(sshIdentity: SshIdentitySettings): Promise<Settings> {
    return this.write((current) => ({ ...current, sshIdentity: SshIdentityInputSchema.parse(sshIdentity) }));
  }

  /** Main only (What's New, T88): the app version last launched and acknowledged. No change, no write. */
  async setLastSeenVersion(version: string): Promise<Settings> {
    const next = AppVersionSchema.parse(version);
    return this.write((current) => (current.lastSeenVersion === next ? undefined : { ...current, lastSeenVersion: next }));
  }

  /** Main only, once it checked the site is in the registry: add (last) or remove a favorite. No change, no write. */
  async setFavorite(siteId: string, favorite: boolean): Promise<Settings> {
    const id = IdSchema.parse(siteId);
    return this.write((current) => {
      const ids = withFavorite(current.favoriteSites, id, favorite);
      if (ids === current.favoriteSites) return undefined;
      if (ids.length > MAX_FAVORITES) throw new NavetteError('FAVORITES_FULL', `Navette keeps at most ${MAX_FAVORITES} favorites.`);
      return { ...current, favoriteSites: [...ids] };
    });
  }

  /**
   * Main only, once it checked the site is in the registry (to hide it): hide (Not Now) or show again a
   * site's "Found on WP Engine" card. No change, no write.
   */
  async setWpeSuggestionsDismissed(siteId: string, dismissed: boolean): Promise<Settings> {
    const id = IdSchema.parse(siteId);
    return this.write((current) => {
      const ids = withFavorite(current.dismissedWpeSuggestions, id, dismissed);
      if (ids === current.dismissedWpeSuggestions) return undefined;
      // Bounded like the favorites: the oldest dismissals go first (each is a registered site anyway).
      return { ...current, dismissedWpeSuggestions: ids.slice(-MAX_FAVORITES) };
    });
  }

  /**
   * Drop the favorites and dismissed suggestions whose site is not in the registry (`knownIds`, read
   * once this write's turn comes). Resolves with the new settings, or undefined when none was dropped.
   */
  async pruneFavorites(knownIds: () => Promise<Iterable<string>>): Promise<Settings | undefined> {
    let changed = false;
    const next = await this.write(async (current) => {
      const known = new Set(await knownIds());
      const favorites = pruneFavorites(current.favoriteSites, known);
      const dismissed = pruneFavorites(current.dismissedWpeSuggestions, known);
      if (favorites === current.favoriteSites && dismissed === current.dismissedWpeSuggestions) return undefined;
      changed = true;
      return { ...current, favoriteSites: [...favorites], dismissedWpeSuggestions: [...dismissed] };
    });
    return changed ? next : undefined;
  }

  /**
   * One write at a time: `change` gets the current settings and returns the next ones (validated
   * before anything is written), or undefined to leave the file alone.
   */
  private write(change: (current: Settings) => Settings | undefined | Promise<Settings | undefined>): Promise<Settings> {
    const run = this.writes.then(async () => {
      const current = await this.get();
      const proposed = await change(current);
      if (!proposed) return current;
      const next = SettingsSchema.parse(proposed);
      await atomicWriteFile(this.filePath, JSON.stringify(next, null, 2) + '\n');
      this.cache = next;
      return next;
    });
    this.writes = run.catch(() => undefined);
    return run;
  }
}


function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

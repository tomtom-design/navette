import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, DEFAULT_SITES_ROOT, isNotFound } from '@navette/core';
import { z } from 'zod';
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
});

/** What the renderer may patch: everything but sitesRoot and sshIdentity (paths never come from the renderer). */
export const SettingsPatchSchema = SettingsSchema.omit({ sitesRoot: true, sshIdentity: true }).partial().strict();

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
};

/** Desktop preferences, `<dataDir>/desktop-settings.json` (no secrets ever go here). */
export class SettingsStore {
  readonly filePath: string;
  private cache: Settings | undefined;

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

  async update(patch: SettingsPatch): Promise<Settings> {
    const next = SettingsSchema.parse({ ...(await this.get()), ...SettingsPatchSchema.parse(patch) });
    await atomicWriteFile(this.filePath, JSON.stringify(next, null, 2) + '\n');
    this.cache = next;
    return next;
  }

  /** Main only (folder picker / reset): `~/…` or absolute. */
  async setSitesRoot(sitesRoot: string): Promise<Settings> {
    const next = SettingsSchema.parse({ ...(await this.get()), sitesRoot: SitesRootSchema.parse(sitesRoot) });
    await atomicWriteFile(this.filePath, JSON.stringify(next, null, 2) + '\n');
    this.cache = next;
    return next;
  }

  /** Main only (Settings > Connections): `~/…` or absolute paths; an absent field means core's default. */
  async setSshIdentity(sshIdentity: SshIdentitySettings): Promise<Settings> {
    const next = SettingsSchema.parse({ ...(await this.get()), sshIdentity: SshIdentityInputSchema.parse(sshIdentity) });
    await atomicWriteFile(this.filePath, JSON.stringify(next, null, 2) + '\n');
    this.cache = next;
    return next;
  }
}


function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

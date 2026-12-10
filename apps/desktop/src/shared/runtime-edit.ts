/*
 * Runtime edits of a set-up site (CONTRACTS.md "runtime-edits"): PHP version (+ web server),
 * database type/version, local hostname. Core's types plus the pure display helpers the sheet
 * needs. Renderer-safe: type-only imports from core.
 *
 * `localHostnameProblem` is a copy of core's `checkLocalHostname` (the renderer cannot load core's
 * runtime code) for live feedback while typing; main re-checks with core's own function at the IPC
 * boundary and when planning. test/runtime-edit.test.ts keeps the two equal.
 */
import type {
  RuntimeChange,
  RuntimeChangePlan,
  RuntimeChoices,
  RuntimeEndpoint,
  RuntimeRevertStepId,
  SearchReplacePair,
  SerializedError,
} from '@navette/core';
import type { SiteSetupState } from './adopt.js';

export type {
  DatabaseChangeMethod,
  RuntimeChange,
  RuntimeChangePlan,
  RuntimeChangeResult,
  RuntimeChoices,
  RuntimeEndpoint,
  RuntimeRevertStepId,
  RuntimeStepId,
  SearchReplacePair,
} from '@navette/core';

/** Which part of the runtime the sheet edits. */
export type RuntimeEditMode = RuntimeChange['kind'];
export type Webserver = RuntimeEndpoint['webserver'];
export type DatabaseType = RuntimeEndpoint['database']['type'];

/** What the installed DDEV supports, plus the hostnames the Local URL field starts from. */
export interface RuntimeChoicesView extends RuntimeChoices {
  siteId: string;
  /** `<slug>.ddev.site`: DDEV always serves it, nothing to set up. */
  defaultHostname: string;
  /** Hostname of the site's current local URL. */
  currentHostname: string;
}

/**
 * Core's plan as the renderer sees it. The plan itself stays in main under `id`:
 * `runtime.applyChange` / `runtime.revertChange` take that id, never a plan or a path.
 */
export interface RuntimeChangePlanView extends Omit<RuntimeChangePlan, 'site'> {
  id: string;
  /** Steps of "Restore Previous Setup" for this change (core's revertSteps). */
  revertSteps: { id: RuntimeRevertStepId; title: string }[];
  /** Planned by the demo backend (nothing will change on disk or in DDEV). */
  demo?: boolean;
}

// ---------------------------------------------------------------------------
// Hostnames (copy of core's runtime/ddev/hostname.ts rules)
// ---------------------------------------------------------------------------

export const DDEV_SITE_TLD = 'ddev.site';
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOSTNAME_RE = new RegExp(`^(?:${LABEL}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$`);

/** Why a typed hostname cannot be used (core's checkLocalHostname reasons), or undefined when valid. */
export function localHostnameProblem(input: string): string | undefined {
  const hostname = normalizeHostname(input);
  if (hostname === '') return 'the hostname is empty';
  if (hostname.length > 253) return 'the hostname is longer than 253 characters';
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(hostname) || hostname.includes('/')) {
    return `"${input}" is a URL: give only the hostname (e.g. acme.test)`;
  }
  if (!HOSTNAME_RE.test(hostname)) {
    return `"${input}" is not a valid hostname: use lowercase letters, digits, dashes and dots, with at least one dot (e.g. acme.test or acme.ddev.site)`;
  }
  if (hostname === 'local' || hostname.endsWith('.local')) {
    return '.local hostnames are reserved for mDNS (Bonjour) and resolve slowly on macOS: use .test or .ddev.site';
  }
  if (hostname === DDEV_SITE_TLD) return 'ddev.site itself is not a site hostname: use <name>.ddev.site';
  return undefined;
}

export function normalizeHostname(input: string): string {
  return input.trim().toLowerCase();
}

/** `x.ddev.site`: public DNS answers 127.0.0.1, no /etc/hosts line and no administrator password. */
export function isDdevSiteHostname(hostname: string): boolean {
  return hostname.endsWith(`.${DDEV_SITE_TLD}`);
}

/** The hostname DDEV always serves a site at. */
export function defaultLocalHostname(slug: string): string {
  return `${slug}.${DDEV_SITE_TLD}`;
}

export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

export const dbLabel = (type: string): string => (type === 'mysql' ? 'MySQL' : type === 'mariadb' ? 'MariaDB' : type);
export const webserverLabel = (ws: string): string => (ws === 'nginx-fpm' ? 'nginx' : ws === 'apache-fpm' ? 'Apache' : ws);

export const RUNTIME_EDIT_TITLES: Record<RuntimeEditMode, string> = {
  php: 'Change PHP',
  database: 'Change Database',
  localUrl: 'Change Local URL',
};

/** "PHP 8.3 · nginx", "MariaDB 11.4", "acme.test:8443". */
export function describeEndpoint(e: RuntimeEndpoint, mode: RuntimeEditMode): string {
  switch (mode) {
    case 'php':
      return `PHP ${e.php} · ${webserverLabel(e.webserver)}`;
    case 'database':
      return `${dbLabel(e.database.type)} ${e.database.version}`;
    case 'localUrl':
      try {
        return new URL(e.localUrl).host;
      } catch {
        return e.localUrl;
      }
  }
}

/** Numeric `major.minor` comparison (`10.11` > `10.6`), as core's compareVersions. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** True when the change would leave the site as it is (no plan needed: nothing to apply). */
export function isNoopChange(change: RuntimeChange, current: RuntimeEndpoint): boolean {
  switch (change.kind) {
    case 'php':
      return change.php === current.php && (change.webserver ?? current.webserver) === current.webserver;
    case 'database':
      return change.type === current.database.type && change.version === current.database.version;
    case 'localUrl':
      return normalizeHostname(change.hostname) === hostnameOf(current.localUrl);
  }
}

/**
 * Pairs as a person reads them: core turns overlapping pairs into two phases through unique
 * placeholder tokens (`a → token`, then `token → b`); those are folded back into `a → b`.
 */
export function readablePairs(pairs: readonly SearchReplacePair[]): Array<{ from: string; to: string }> {
  const tokens = new Map<string, string>();
  for (const p of pairs) if (pairs.some((q) => q.to === p.from)) tokens.set(p.from, p.to);
  return pairs.filter((p) => !tokens.has(p.from)).map((p) => ({ from: p.from, to: tokens.get(p.to) ?? p.to }));
}

/** Why the Edit… actions of a site are disabled, or undefined when they may open. */
export function runtimeEditBlocker(setupState: SiteSetupState | undefined, activeJob?: { title: string }): string | undefined {
  if (setupState !== undefined && setupState !== 'set-up') {
    return 'Set the site up in Navette first: PHP, the database and the local URL are changed on its DDEV copy.';
  }
  if (activeJob) return `Wait for “${activeJob.title}” to finish.`;
  return undefined;
}

/** The pre-change snapshot of a failed change (core: `error.details.snapshot`), when it can be restored. */
export function restorableSnapshot(error: SerializedError | undefined): string | undefined {
  if (!error || error.code !== 'RUNTIME_CHANGE_FAILED') return undefined;
  const snapshot = error.details?.snapshot;
  return typeof snapshot === 'string' && snapshot !== '' ? snapshot : undefined;
}

/** What to do about a runtime-change error, by core error code (shown above the message). */
export function runtimeErrorHint(code: string | undefined): string | undefined {
  switch (code) {
    case 'RUNTIME_ADMIN_CANCELLED':
      return 'Cancelled in the macOS dialog. Nothing was changed.';
    case 'RUNTIME_CHANGE_FAILED':
      return 'The change did not finish. The database was saved in a snapshot first: Restore Previous Setup puts the site back as it was.';
    case 'RUNTIME_CHANGE_BLOCKED':
      return 'Navette refused this change. Check the preview again.';
    case 'RUNTIME_HOSTNAME_INVALID':
      return 'This hostname cannot be used. Use a name under .ddev.site, or another name such as acme.test (never .local).';
    case 'PLAN_EXPIRED':
    case 'PLAN_NOT_FOUND':
      return 'The preview is out of date. Check it again before applying.';
    default:
      return undefined;
  }
}

/**
 * Core's and the demo's database-engine-switch warning ("switching from MySQL to MariaDB[: note]
 * (the snapshot keeps the current data)", core's collationSwitchNote) names the collations
 * translated during the import; the sheet shows a neutral note instead (T90), so this pulls it out
 * of `warnings` and returns the text to show in its place, plus the remaining warnings unchanged.
 */
export function splitDatabaseSwitchNote(warnings: readonly string[]): { note: string | undefined; rest: string[] } {
  const i = warnings.findIndex((w) => /^switching from /i.test(w));
  if (i === -1) return { note: undefined, rest: [...warnings] };
  const m = /^switching from (.+?) to ([^:(]+)/i.exec(warnings[i]!);
  if (!m) return { note: undefined, rest: [...warnings] };
  const [, from, to] = m;
  return {
    note: `Switching from ${from!.trim()} to ${to!.trim()}: Navette exports the database and converts MySQL 8 / MariaDB-only collations while importing; a snapshot is taken first.`,
    rest: [...warnings.slice(0, i), ...warnings.slice(i + 1)],
  };
}

import type { Command } from 'commander';
import { createWpeApiClient, suggestWpeEnvironments, WpeApiSettingsSchema, wpeSuggestSiteFromSite } from '@navette/core';
import type { ResolveSecretOptions, WpeApiClient, WpeApiSettings, WpeInstall, WpeSiteSuggestion } from '@navette/core';
import { registryFrom } from '../context.js';
import { table } from '../format.js';
import type { CliIO } from '../io.js';

/** Overridable dependencies (tests inject fetch / secret resolution / a whole client). */
export const wpeCliDeps: {
  fetch?: typeof fetch;
  resolveSecret?: (ref: string, opts?: ResolveSecretOptions) => Promise<string>;
  client?: (settings: WpeApiSettings) => WpeApiClient;
} = {};

const ENV_HELP =
  'set NAVETTE_WPE_API_USER (API user id or secret reference) and NAVETTE_WPE_API_PASSWORD ' +
  '(secret reference: op://<vault>/<item>/<field> or keychain:navette.wpengine.api/<user id>), ' +
  'plus NAVETTE_WPE_NOTIFY_EMAIL for backup points';

/** WP Engine API settings from the environment; undefined when not configured at all. */
export function wpeSettingsFromEnv(env: NodeJS.ProcessEnv): WpeApiSettings | undefined {
  const user = env.NAVETTE_WPE_API_USER?.trim();
  const password = env.NAVETTE_WPE_API_PASSWORD?.trim();
  const email = env.NAVETTE_WPE_NOTIFY_EMAIL?.trim();
  if (!user && !password) return undefined;
  if (!user || !password) throw new Error(`incomplete WP Engine API settings: ${ENV_HELP}`);
  const parsed = WpeApiSettingsSchema.safeParse({ user, password, ...(email ? { notificationEmail: email } : {}) });
  if (!parsed.success) {
    // zod issue messages never echo the input (a mistyped reference may be a pasted password).
    const why = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid WP Engine API settings (${why}): ${ENV_HELP}`);
  }
  return parsed.data;
}

/** API client from the environment, or undefined when NAVETTE_WPE_API_* are not set. */
export function wpeClientFromEnv(env: NodeJS.ProcessEnv): WpeApiClient | undefined {
  const settings = wpeSettingsFromEnv(env);
  if (!settings) return undefined;
  if (wpeCliDeps.client) return wpeCliDeps.client(settings);
  return createWpeApiClient(settings, {
    ...(wpeCliDeps.fetch ? { fetch: wpeCliDeps.fetch } : {}),
    ...(wpeCliDeps.resolveSecret ? { resolveSecret: wpeCliDeps.resolveSecret } : {}),
  });
}

function requireClient(io: CliIO): WpeApiClient {
  const client = wpeClientFromEnv(io.env);
  if (!client) throw new Error(`WP Engine API credentials are not configured: ${ENV_HELP}`);
  return client;
}

export function registerWpeCommands(program: Command, io: CliIO): void {
  const wpe = program.command('wpe').description('WP Engine API (credentials from NAVETTE_WPE_API_USER / NAVETTE_WPE_API_PASSWORD)');

  wpe
    .command('test')
    .description('Check the WP Engine API credentials')
    .action(async () => {
      const client = requireClient(io);
      const res = await client.testConnection();
      io.out(`WP Engine API: OK (${res.accountCount} account(s))`);
      io.out(
        client.notificationEmail
          ? `Backup points: enabled (WP Engine notifies ${client.notificationEmail})`
          : 'Backup points: disabled (set NAVETTE_WPE_NOTIFY_EMAIL: WP Engine requires a notification email)',
      );
    });

  wpe
    .command('installs')
    .description('List WP Engine installs (all, or those of the WP Engine site of a Navette site)')
    .option('--site <slug>', 'only installs of the WP Engine site (wpeSiteId) of this Navette site')
    .option('--json', 'print JSON')
    .action(async (opts: { site?: string; json?: boolean }, cmd: Command) => {
      const client = requireClient(io);
      let installs: WpeInstall[];
      const usedBy = new Map<string, string[]>();
      if (opts.site) {
        const site = await registryFrom(cmd, io).requireSite(opts.site);
        const siteIds = new Set<string>();
        for (const env of site.environments) {
          if (env.host.type !== 'wpengine') continue;
          if (env.host.wpeSiteId) siteIds.add(env.host.wpeSiteId);
          if (env.host.install) usedBy.set(env.host.install, [...(usedBy.get(env.host.install) ?? []), env.name]);
        }
        if (siteIds.size === 0) throw new Error(`site "${site.slug}" has no WP Engine site id (wpeSiteId) on its WP Engine environments`);
        installs = [];
        for (const siteId of siteIds) installs.push(...(await client.listInstalls({ siteId })));
      } else {
        installs = await client.listInstalls();
      }
      if (opts.json) {
        io.out(JSON.stringify(installs, null, 2));
        return;
      }
      if (installs.length === 0) {
        io.out('No installs.');
        return;
      }
      const headers = ['NAME', 'ENVIRONMENT', 'SITE ID', 'DOMAIN', 'PHP', 'STATUS', ...(opts.site ? ['NAVETTE ENV'] : [])];
      const rows = [...installs]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((i) => [
          i.name,
          i.environment ?? '-',
          i.siteId ?? '-',
          i.primaryDomain ?? i.cname ?? '-',
          i.phpVersion ?? '-',
          i.status ?? '-',
          ...(opts.site ? [usedBy.get(i.name)?.join(', ') ?? ''] : []),
        ]);
      io.out(table(headers, rows));
      io.out(`\n${installs.length} install(s)`);
    });

  wpe
    .command('suggest <site>')
    .description("Suggest WP Engine environments for a site from the API's install list (read-only: adds nothing)")
    .option('--json', 'print JSON')
    .action(async (slug: string, opts: { json?: boolean }, cmd: Command) => {
      const client = requireClient(io);
      const site = await registryFrom(cmd, io).requireSite(slug);
      const suggestions = suggestWpeEnvironments(wpeSuggestSiteFromSite(site), await client.listInstalls());
      if (opts.json) {
        io.out(JSON.stringify(suggestions, null, 2));
        return;
      }
      if (site.environments.length > 0) {
        io.out(`Note: "${site.slug}" already has ${site.environments.length} environment(s): ${site.environments.map((e) => e.name).join(', ')}.\n`);
      }
      if (suggestions.length === 0) {
        io.out(`No WP Engine install matches "${site.slug}".`);
        return;
      }
      suggestions.forEach((s, i) => {
        if (i > 0) io.out('');
        io.out(formatWpeSuggestion(s, `${i + 1}. `));
      });
      io.out('\nRead-only: nothing was added. Add the environments you trust from the site page in the app.');
    });
}

/** A WP Engine site suggestion as a heading line plus an indented table of its installs. */
export function formatWpeSuggestion(s: WpeSiteSuggestion, prefix = '', indent = ''): string {
  const site = s.siteName ? `"${s.siteName}"` : 'site';
  const head = `${indent}${prefix}WP Engine ${site} (${s.wpeSiteId ?? 'no site id'}): ${s.confidence} confidence. ${s.reason}`;
  const rows = s.environments.map((e) => [e.environment, e.install, e.domain ?? '-', e.confidence, e.match, e.reason]);
  const body = table(['ENVIRONMENT', 'INSTALL', 'DOMAIN', 'CONFIDENCE', 'MATCH', 'WHY'], rows)
    .split('\n')
    .map((l) => `${indent}   ${l}`);
  return [head, ...body].join('\n');
}

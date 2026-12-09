import type { Command } from 'commander';
import { adminLoginUrl, adminUsers, DdevRuntime, exec } from '@navette/core';
import type { RuntimeProvider, SiteRegistry } from '@navette/core';
import { registryFrom } from '../context.js';
import { table } from '../format.js';
import type { CliIO } from '../io.js';

export interface WpAdminDeps {
  /** Default: a DdevRuntime over the registry. */
  runtime?: (registry: SiteRegistry) => Pick<RuntimeProvider, 'status' | 'localTarget'>;
  /** Default: macOS `open <url>` (the default browser). Tests inject their own: never a real browser. */
  open?: (url: string) => Promise<void>;
}

/** `open <url>`; the URL (a login secret) is redacted from any error. */
async function openInBrowser(url: string): Promise<void> {
  await exec('open', [url], { timeoutMs: 30_000, logCommand: false, redact: [url, new URL(url).searchParams.get('navette_login')] });
}

export function registerWpAdminCommand(program: Command, io: CliIO, deps: WpAdminDeps = {}): void {
  program
    .command('wp-admin <slug>')
    .description("Log into a running local site's WP Admin with a single-use link (valid 60 s), opened in the default browser")
    .option('--user <login>', 'log in as this user (login or email; default: the first administrator)')
    .option('--print', 'print the link instead of opening it (it logs in once, for 60 s: keep it private)')
    .option('--list-users', "list the site's administrators instead")
    .option('--json', 'with --list-users: print JSON')
    .action(async (slug: string, opts: { user?: string; print?: boolean; listUsers?: boolean; json?: boolean }, cmd: Command) => {
      const registry = registryFrom(cmd, io);
      const site = await registry.requireSite(slug);
      const runtime = deps.runtime?.(registry) ?? new DdevRuntime({ listSites: () => registry.listSites() });
      if (opts.listUsers) {
        const users = await adminUsers(site, { runtime });
        if (opts.json) io.out(JSON.stringify(users, null, 2));
        else if (users.length === 0) io.out(`${slug}: no administrators`);
        else io.out(table(['LOGIN', 'NAME', 'EMAIL'], users.map((u) => [u.login, u.displayName, u.email])));
        return;
      }
      const { url } = await adminLoginUrl(site, { dataDir: registry.dataDir, runtime, ...(opts.user !== undefined ? { user: opts.user } : {}) });
      if (opts.print) {
        io.out(url);
        return;
      }
      await (deps.open ?? openInBrowser)(url);
      io.out(`${slug}: opened WP Admin as ${opts.user?.trim() || 'the first administrator'} (single-use link, valid 60 s)`);
    });
}

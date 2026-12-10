import type { Command } from 'commander';
import { addNavetteIgnorePath, readNavetteIgnore, removeNavetteIgnorePath } from '@navette/core';
import { registryFrom } from '../context.js';
import type { CliIO } from '../io.js';

const ACTIONS = ['add', 'list', 'remove'] as const;

/**
 * `navette ignore <site> add|list|remove [<path>]`: the site's `.navette-ignore` (its local docroot), one
 * docroot-relative path at a time (a trailing `/` = a folder), e.g. a folder of remote names that are one
 * file on this Mac (contract sync-name-collisions). Plans honour it for pushes and pulls.
 */
export function registerIgnoreCommand(program: Command, io: CliIO): void {
  program
    .command('ignore <slug> <action> [path]')
    .description("Add, list or remove a path in the site's .navette-ignore (never synced, either way); a trailing / means a folder")
    .option('--json', 'list: print JSON')
    .action(async (slug: string, action: string, relPath: string | undefined, opts: { json?: boolean }, cmd: Command) => {
      if (!(ACTIONS as readonly string[]).includes(action)) throw new Error(`unknown action "${action}": add, list or remove`);
      const site = await registryFrom(cmd, io).requireSite(slug);
      if (action === 'list') {
        const r = await readNavetteIgnore(site);
        if (opts.json) {
          io.out(JSON.stringify(r, null, 2));
          return;
        }
        if (!r.exists) {
          io.out(`No .navette-ignore in ${site.docroot} (only Navette's default exclusions apply)`);
          return;
        }
        io.out(r.file);
        if (r.entries.length === 0) io.out('  (no rules)');
        for (const e of r.entries) io.out(`  ${String(e.line).padStart(3)}  ${e.text}`);
        return;
      }
      if (relPath === undefined) throw new Error(`navette ignore ${slug} ${action} <path>: give a path relative to the docroot (a trailing / means a folder)`);
      const file = (await readNavetteIgnore(site)).file;
      if (action === 'add') {
        const r = await addNavetteIgnorePath(site, relPath);
        io.out(r.added ? `Added ${r.line} to ${file}` : `Already ignored: ${r.line} (${file})`);
        return;
      }
      const r = await removeNavetteIgnorePath(site, relPath);
      if (!r.removed) throw new Error(`no rule for /${relPath} in ${file}`);
      io.out(`Removed /${relPath} from ${file}`);
    });
}

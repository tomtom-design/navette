import type { Command } from 'commander';
import { addNavetteIgnorePath, isTopLevelIgnorePath, NavetteError, readNavetteIgnore, removeNavetteIgnorePath } from '@navette/core';
import { registryFrom } from '../context.js';
import type { CliIO } from '../io.js';
import { ttyPrompt } from './sync.js';

const ACTIONS = ['add', 'list', 'remove'] as const;

/** Overridable dependency (tests inject a prompt, same shape as syncCliDeps/deployCliDeps/ftpCliDeps). */
export const ignoreCliDeps: {
  /** Ask a question on the terminal; undefined when not interactive. */
  prompt?: (question: string) => Promise<string>;
} = {};

/** T132: why `ignore add` refuses a top-level path (e.g. `wp-content/`, `debug.log`) without `--top-level` or a typed yes. */
function topLevelProblem(relPath: string): string {
  return `${relPath} is at the top of the site folder: every later pull and push of this site would leave it out, with everything in it. Add it with --top-level if that is what you want.`;
}

/**
 * `navette ignore <site> add|list|remove [<path>]`: the site's `.navette-ignore` (its local docroot), one
 * docroot-relative path at a time (a trailing `/` = a folder), e.g. a folder of remote names that are one
 * file on this Mac (contract sync-name-collisions). Plans honour it for pushes and pulls.
 *
 * T132: `add` of a top-level path (isTopLevelIgnorePath) refuses unless `--top-level` is given or the user
 * types yes to the TTY question (stdin and stdout both TTYs, never with `--json`): every later pull and
 * push would leave the whole thing out.
 */
export function registerIgnoreCommand(program: Command, io: CliIO): void {
  program
    .command('ignore <slug> <action> [path]')
    .description("Add, list or remove a path in the site's .navette-ignore (never synced, either way); a trailing / means a folder")
    .option('--json', 'list: print JSON')
    .option('--top-level', 'add: skip the confirmation for a path at the top of the site folder')
    .action(async (slug: string, action: string, relPath: string | undefined, opts: { json?: boolean; topLevel?: boolean }, cmd: Command) => {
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
        if (isTopLevelIgnorePath(relPath) && !opts.topLevel) {
          const prompt = opts.json ? undefined : ignoreCliDeps.prompt ?? (process.stdin.isTTY && process.stdout.isTTY ? ttyPrompt : undefined);
          if (!prompt) throw new NavetteError('IGNORE_TOP_LEVEL', topLevelProblem(relPath), { details: { path: relPath } });
          const answer = (
            await prompt(`${relPath} is at the top of the site folder: every later pull and push of this site leaves it out, with everything in it. Add it? [y/N] `)
          )
            .trim()
            .toLowerCase();
          if (answer !== 'y' && answer !== 'yes') {
            io.out('Nothing done.');
            return;
          }
        }
        const r = await addNavetteIgnorePath(site, relPath);
        io.out(r.added ? `Added ${r.line} to ${file}` : `Already ignored: ${r.line} (${file})`);
        return;
      }
      const r = await removeNavetteIgnorePath(site, relPath);
      if (!r.removed) throw new Error(`no rule for /${relPath} in ${file}`);
      io.out(`Removed /${relPath} from ${file}`);
    });
}

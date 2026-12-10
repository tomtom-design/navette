import { readFile } from 'node:fs/promises';
import type { Command } from 'commander';
import { displayRepoUrl, slugify, TemplateStore } from '@navette/core';
import type { SiteTemplate, SiteTemplateInput } from '@navette/core';
import { registryFrom } from '../context.js';
import { table } from '../format.js';
import type { CliIO } from '../io.js';

/** The template store of `--data-dir` / `$NAVETTE_DATA_DIR` / the default data dir (same file as the app). */
export function templateStoreFrom(cmd: Command, io: CliIO): TemplateStore {
  return new TemplateStore(registryFrom(cmd, io).dataDir);
}

export function registerTemplateCommands(program: Command, io: CliIO): void {
  const templates = program
    .command('templates')
    .description('Site templates: a theme boilerplate git repository applied by "navette new <name> --template <id>"');

  templates
    .command('list')
    .description('List the site templates')
    .option('--json', 'print JSON')
    .action(async (opts: { json?: boolean }, cmd: Command) => {
      const list = await templateStoreFrom(cmd, io).list();
      if (opts.json) {
        io.out(JSON.stringify(list.map(redactedTemplate), null, 2));
        return;
      }
      if (list.length === 0) {
        io.out('No site templates. Add one with: navette templates add <file.json>');
        return;
      }
      io.out(table(['ID', 'NAME', 'REPOSITORY', 'THEME PATH'], list.map((t) => [t.id, t.name, repoLabel(t), t.themePath])));
    });

  templates
    .command('show <id>')
    .description('Print a site template (JSON)')
    .action(async (id: string, _opts: unknown, cmd: Command) => {
      const t = await templateStoreFrom(cmd, io).get(id);
      if (!t) throw new Error(`no template "${id}" (see navette templates list)`);
      io.out(JSON.stringify(redactedTemplate(t), null, 2));
    });

  templates
    .command('add <file>')
    .description('Add a site template from a JSON file (id defaults to a slug of its name; commands default to npm install + npm run build)')
    .option('--replace', 'replace the template with the same id')
    .action(async (file: string, opts: { replace?: boolean }, cmd: Command) => {
      const input = await readTemplateFile(file);
      const store = templateStoreFrom(cmd, io);
      const id = typeof input.id === 'string' && input.id ? input.id : slugify(typeof input.name === 'string' ? input.name : '');
      if (!opts.replace && (await store.get(id))) throw new Error(`a template "${id}" already exists: pass --replace to replace it`);
      const t = await store.put({ ...input, id } as SiteTemplateInput);
      io.out(`template ${t.id} (${t.name}) saved: ${repoLabel(t)}, theme ${t.themePath}`);
    });

  templates
    .command('remove <id>')
    .description('Remove a site template')
    .action(async (id: string, _opts: unknown, cmd: Command) => {
      if (!(await templateStoreFrom(cmd, io).remove(id))) throw new Error(`no template "${id}"`);
      io.out(`template ${id} removed`);
    });
}

function repoLabel(t: SiteTemplate): string {
  return `${displayRepoUrl(t.repo.url)}${t.repo.branch ? ` (${t.repo.branch})` : ''}`;
}

/** `t` with `repo.url` masked (see `displayRepoUrl`): a template is only ever dumped as JSON this way. */
function redactedTemplate(t: SiteTemplate): SiteTemplate {
  return { ...t, repo: { ...t.repo, url: displayRepoUrl(t.repo.url) } };
}

async function readTemplateFile(file: string): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file}: not a readable JSON file (${err instanceof Error ? err.message : String(err)})`, { cause: err });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file}: expected one template (a JSON object)`);
  return raw as Record<string, unknown>;
}

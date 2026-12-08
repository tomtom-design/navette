import type { Command } from 'commander';
import { environmentNeedsInstall, tildify } from '@navette/core';
import type { Site } from '@navette/core';
import { table } from '../format.js';
import type { CliIO } from '../io.js';
import { registryFrom } from '../context.js';

export function registerSitesCommands(program: Command, io: CliIO): void {
  const sites = program.command('sites').description('Manage Navette sites');

  sites
    .command('list')
    .description('List sites in the Navette registry')
    .option('--json', 'print JSON')
    .action(async (opts: { json?: boolean }, cmd: Command) => {
      const registry = registryFrom(cmd, io);
      const list = await registry.listSites();
      if (opts.json) {
        io.out(JSON.stringify(list, null, 2));
        return;
      }
      if (list.length === 0) {
        io.out(`No sites in ${registry.filePath}`);
        return;
      }
      io.out(
        table(
          ['SLUG', 'NAME', 'PHP', 'DB', 'ENVIRONMENTS', 'ROOT'],
          list.map((s) => [s.slug, s.name, s.runtime.php, dbLabel(s), envsLabel(s), tildify(s.root)]),
        ),
      );
      io.out(`\n${list.length} site(s) in ${registry.filePath}`);
    });
}

function dbLabel(s: Site): string {
  return `${s.runtime.database.type} ${s.runtime.database.version}`;
}

function envsLabel(s: Site): string {
  if (s.environments.length === 0) return '-';
  return s.environments
    .map((e) => {
      if (e.host.type === 'wpengine') return `${e.name}=${environmentNeedsInstall(e) ? '?' : e.host.install}`;
      return `${e.name}(${e.host.type})`;
    })
    .join(', ');
}

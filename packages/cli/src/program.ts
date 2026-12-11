import { Command } from 'commander';
import { registerBackupsCommands } from './commands/backups.js';
import { registerDeployCommands } from './commands/deploy.js';
import { registerEnvCommands } from './commands/env.js';
import { registerFtpCommands } from './commands/ftp.js';
import { registerIgnoreCommand } from './commands/ignore.js';
import { registerImportCommands } from './commands/import-local.js';
import { registerNewSiteCommands } from './commands/new-site.js';
import { registerRuntimeCommands } from './commands/runtime.js';
import { registerSitesCommands } from './commands/sites.js';
import { registerSshCommands } from './commands/ssh.js';
import { registerSyncCommands } from './commands/sync.js';
import { registerTemplateCommands } from './commands/templates.js';
import { registerUpdatesCommand } from './commands/updates.js';
import { registerWpAdminCommand } from './commands/wp-admin.js';
import { registerWpeCommands } from './commands/wpe.js';
import { processIO } from './io.js';
import type { CliIO } from './io.js';

export const VERSION = '0.1.0';

export function buildProgram(io: CliIO = processIO): Command {
  const program = new Command('navette')
    .description('Navette: local WordPress sites + push/pull (WP Engine, SSH, SFTP, FTP)')
    .version(VERSION)
    .option('--data-dir <dir>', 'Navette data dir (default: $NAVETTE_DATA_DIR or ~/Library/Application Support/Navette)')
    .option('--verbose', 'show raw job output too: command echoes, full child stdout/stderr, debug-level log lines')
    .configureOutput({ writeOut: (s) => io.out(s), writeErr: (s) => io.err(s) })
    .showHelpAfterError();

  registerSitesCommands(program, io);
  registerImportCommands(program, io);
  registerRuntimeCommands(program, io);
  registerWpAdminCommand(program, io);
  registerUpdatesCommand(program, io);
  registerNewSiteCommands(program, io);
  registerTemplateCommands(program, io);
  registerSyncCommands(program, io);
  registerBackupsCommands(program, io);
  registerIgnoreCommand(program, io);
  registerEnvCommands(program, io);
  registerSshCommands(program, io);
  registerFtpCommands(program, io);
  registerWpeCommands(program, io);
  registerDeployCommands(program, io);
  return program;
}

/** Run the CLI; returns the process exit code. */
export async function runCli(argv: string[], io: CliIO = processIO): Promise<number> {
  const program = buildProgram(io).exitOverride();
  try {
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (err) {
    const e = err as { code?: unknown; exitCode?: unknown; message?: unknown };
    if (typeof e.code === 'string' && e.code.startsWith('commander.')) {
      return typeof e.exitCode === 'number' ? e.exitCode : 1;
    }
    io.err(`navette: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

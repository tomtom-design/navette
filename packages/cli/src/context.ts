import type { Command } from 'commander';
import { defaultDataDir, SiteRegistry } from '@navette/core';
import type { CliIO } from './io.js';

/** Registry honoring `--data-dir`, then `$NAVETTE_DATA_DIR`, then the default location. */
export function registryFrom(cmd: Command, io: CliIO): SiteRegistry {
  const { dataDir } = cmd.optsWithGlobals<{ dataDir?: string }>();
  return new SiteRegistry({ dataDir: dataDir ?? defaultDataDir(io.env) });
}

export interface CliDataDir {
  dataDir: string;
  /** Neither `--data-dir` nor `$NAVETTE_DATA_DIR`: the user's own data dir (transport files migrate there from ~/.navette). */
  isDefault: boolean;
}

/** Navette's data dir: `--data-dir` (`flag`), then `$NAVETTE_DATA_DIR`, then the default location. */
export function cliDataDir(io: CliIO, flag?: string): CliDataDir {
  const fromEnv = io.env.NAVETTE_DATA_DIR?.trim();
  return { dataDir: flag ?? defaultDataDir(io.env), isDefault: flag === undefined && !fromEnv };
}

/** cliDataDir with the command's `--data-dir`. */
export function dataDirFrom(cmd: Command, io: CliIO): CliDataDir {
  return cliDataDir(io, cmd.optsWithGlobals<{ dataDir?: string }>().dataDir);
}

/** Whether `--verbose` was passed: shows raw job output (command echoes, child stdout/stderr, debug logs). */
export function verboseFrom(cmd: Command): boolean {
  return cmd.optsWithGlobals<{ verbose?: boolean }>().verbose === true;
}

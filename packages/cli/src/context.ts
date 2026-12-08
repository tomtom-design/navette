import type { Command } from 'commander';
import { defaultDataDir, SiteRegistry } from '@navette/core';
import type { CliIO } from './io.js';

/** Registry honoring `--data-dir`, then `$NAVETTE_DATA_DIR`, then the default location. */
export function registryFrom(cmd: Command, io: CliIO): SiteRegistry {
  const { dataDir } = cmd.optsWithGlobals<{ dataDir?: string }>();
  return new SiteRegistry({ dataDir: dataDir ?? defaultDataDir(io.env) });
}

/** Whether `--verbose` was passed: shows raw job output (command echoes, child stdout/stderr, debug logs). */
export function verboseFrom(cmd: Command): boolean {
  return cmd.optsWithGlobals<{ verbose?: boolean }>().verbose === true;
}

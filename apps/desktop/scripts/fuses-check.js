/*
 * `pnpm --filter desktop fuses:check [<path to .app>]` (CONTRACTS.md#release): reads the fuses of a
 * packaged Navette back with @electron/fuses and compares them with the policy in scripts/fuses.js.
 * Prints one line per fuse; exit 0 when every policy fuse matches, 1 on a mismatch, 2 on a usage
 * error (no such bundle). Read-only. Default bundle: release/mac-arm64/Navette.app.
 *
 * A relative path is resolved from the directory pnpm was started in (INIT_CWD), then from
 * apps/desktop (pnpm runs package scripts there).
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electronFuses from '@electron/fuses';
import { checkFuseWire } from './fuses.js';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_APP = path.join(APP_DIR, 'release', 'mac-arm64', 'Navette.app');

function resolveApp(arg) {
  if (!arg) return DEFAULT_APP;
  if (path.isAbsolute(arg)) return path.resolve(arg);
  const bases = [process.env.INIT_CWD, process.cwd()].filter(Boolean);
  return bases.map((b) => path.resolve(b, arg)).find((p) => existsSync(p)) ?? path.resolve(bases[0], arg);
}

const args = process.argv.slice(2).filter((a) => a !== '--');
if (args.length > 1 || args.some((a) => a.startsWith('-'))) {
  console.error('usage: pnpm --filter desktop fuses:check [<path to .app>]');
  process.exit(2);
}
const app = resolveApp(args[0]);
const framework = path.join(app, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework');
if (!app.endsWith('.app') || !existsSync(framework)) {
  console.error(`fuses:check: not an Electron app bundle: ${app}`);
  process.exit(2);
}

const { getCurrentFuseWire, FuseV1Options } = electronFuses;
const wire = await getCurrentFuseWire(app);
const { ok, lines } = checkFuseWire(wire, FuseV1Options);
console.log(`fuses of ${app} (wire version ${wire.version}):`);
for (const line of lines) console.log(`  ${line}`);
console.log(ok ? 'fuses:check: ok, every fuse matches the policy' : 'fuses:check: FAILED, see MISMATCH above');
process.exit(ok ? 0 : 1);

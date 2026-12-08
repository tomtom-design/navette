// Fake `pnpm --filter desktop fuses:check <app>`: logs argv, exits per $FAKE_CONFIG (fusesExit).
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const cfgFile = process.env.FAKE_CONFIG;
const cfg = cfgFile && existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')) : {};
appendFileSync(path.join(process.env.FAKE_LOG_DIR, 'fuses.log'), JSON.stringify(process.argv.slice(2)) + '\n');
console.log(cfg.fusesExit ? 'fuse mismatch: RunAsNode' : 'fuses OK');
process.exitCode = cfg.fusesExit ?? 0;

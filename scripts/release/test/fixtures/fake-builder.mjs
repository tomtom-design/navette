// Fake desktop build (`node fake-builder.mjs <signed|unsigned>`, cwd = repo root). Records the env it
// got, PRINTS the notary values and the key (the release script must redact them), then writes the
// contract's artifacts to apps/desktop/release unless $FAKE_CONFIG says to fail.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const mode = process.argv[2];
const env = process.env;
const cfgFile = env.FAKE_CONFIG;
const cfg = cfgFile && existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')) : {};

const record = {
  mode,
  cwd: process.cwd(),
  CSC_LINK: env.CSC_LINK ?? null,
  CSC_KEY_PASSWORD: env.CSC_KEY_PASSWORD ?? null,
  CSC_NAME: env.CSC_NAME ?? null,
  CSC_IDENTITY_AUTO_DISCOVERY: env.CSC_IDENTITY_AUTO_DISCOVERY ?? null,
  APPLE_ID: env.APPLE_ID ?? null,
  APPLE_API_KEY: env.APPLE_API_KEY ?? null,
  APPLE_API_KEY_ID: env.APPLE_API_KEY_ID ?? null,
  APPLE_API_ISSUER: env.APPLE_API_ISSUER ?? null,
  key: null,
  keyMode: null,
  dirMode: null,
};
if (env.APPLE_API_KEY) {
  record.key = readFileSync(env.APPLE_API_KEY, 'utf8');
  record.keyMode = statSync(env.APPLE_API_KEY).mode & 0o777;
  record.dirMode = statSync(path.dirname(env.APPLE_API_KEY)).mode & 0o777;
}
appendFileSync(path.join(env.FAKE_LOG_DIR, 'builder.log'), JSON.stringify(record) + '\n');

console.log(`APPLE_API_KEY_ID=${env.APPLE_API_KEY_ID ?? ''}`);
console.log(`APPLE_API_ISSUER=${env.APPLE_API_ISSUER ?? ''}`);
if (record.key) process.stdout.write(record.key);
console.error(`notarizing with key ${env.APPLE_API_KEY_ID ?? '(none)'} for team ABCDE12345`);

if (cfg.buildFail) {
  console.error('fake build failed');
  process.exit(1);
}

const v = JSON.parse(readFileSync('apps/desktop/package.json', 'utf8')).version;
const dir = path.join('apps', 'desktop', 'release');
mkdirSync(path.join(dir, 'mac-arm64', 'Navette.app', 'Contents'), { recursive: true });
for (const name of [`Navette-${v}-arm64.dmg`, `Navette-${v}-arm64.zip`]) {
  writeFileSync(path.join(dir, name), `fake ${name}\n`);
  writeFileSync(path.join(dir, `${name}.blockmap`), `fake blockmap ${name}\n`);
}
writeFileSync(
  path.join(dir, 'latest-mac.yml'),
  `version: ${cfg.ymlVersion ?? v}
files:
  - url: Navette-${v}-arm64.zip
    sha512: ZmFrZQ==
    size: 10
  - url: Navette-${v}-arm64.dmg
    sha512: ZmFrZQ==
    size: 10
path: Navette-${v}-arm64.zip
sha512: ZmFrZQ==
releaseDate: '2026-12-08T12:00:00.000Z'
`,
);
console.log(`built ${mode} ${v}`);

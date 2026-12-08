#!/usr/bin/env node
// Seeds "Atelier Nord", a synthetic demo site for the e2e suite and the agent driver: its active theme
// holds agent teams (.teams/teams.json + a previous run), so the site view shows "Teams (resume) in
// Warp", and its theme folder holds a generated favicon.svg (T58: the site header shows it instead of the
// initials). Screenshot mode adds the same site itself when missing (src/main/screenshot-fixture.ts).
//
//   NAVETTE_DATA_DIR=<scratch data dir> node scripts/seed-demo-site.js <scratch folder for site files>
//
// Writes the site files under the given folder and one registry entry in NAVETTE_DATA_DIR. Refuses
// the default data dir (the user's real registry) and anything under ~/LocalSites. Idempotent.
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isPathInside, SiteRegistry } from '@navette/core';

const DEMO_SITE_SLUG = 'atelier-nord';

/** Same file as ATELIER_FAVICON_SVG in src/main/fixture-icons.ts (drawn by hand: mountains and a sun). */
const ATELIER_FAVICON_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
  '<rect width="64" height="64" fill="#0f3d3e"/>',
  '<circle cx="45" cy="19" r="6" fill="#f2b84b"/>',
  '<path d="M6 50 L24 22 L33 36 L40 27 L58 50 Z" fill="#e8f1ee"/>',
  '<path d="M24 22 L29.5 30.5 L26 29 L22 32 L19.5 29 Z" fill="#9cc9bf"/>',
  '</svg>',
  '',
].join('\n');

const dataDir = process.env.NAVETTE_DATA_DIR;
const target = process.argv[2];
if (!dataDir || !target) {
  console.error('usage: NAVETTE_DATA_DIR=<scratch data dir> node scripts/seed-demo-site.js <scratch folder>');
  process.exit(2);
}
const realData = path.join(homedir(), 'Library', 'Application Support', 'Navette');
const realSites = path.join(homedir(), 'LocalSites');
if (isPathInside(path.resolve(dataDir), realData) || isPathInside(path.resolve(target), realSites)) {
  console.error('refusing: use scratch folders, not the real Navette data or ~/LocalSites');
  process.exit(2);
}

const root = path.resolve(target, DEMO_SITE_SLUG);
const docroot = path.join(root, 'app', 'public');
const themes = path.join(docroot, 'wp-content', 'themes');

async function theme(slug, name, extra = {}) {
  const dir = path.join(themes, slug);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'style.css'), `/*\nTheme Name: ${name}\nAuthor: Navette demo\nVersion: 1.0.0\n*/\n`);
  await writeFile(path.join(dir, 'functions.php'), '<?php\n// Synthetic demo theme.\n');
  if (extra.teams) {
    await mkdir(path.join(dir, '.teams', '.state', 'sessions'), { recursive: true });
    await writeFile(path.join(dir, '.teams', 'teams.json'), JSON.stringify({ teams: ['manager', 'front', 'back'] }, null, 2) + '\n');
    await writeFile(path.join(dir, '.teams', '.state', 'run.json'), JSON.stringify({ id: 'demo-run', started: '2026-12-06T15:00:00Z' }) + '\n');
  }
}

await theme('twentytwentyfive', 'Twenty Twenty-Five');
await theme('atelier-nord', 'Atelier Nord', { teams: true });
await writeFile(path.join(themes, 'atelier-nord', 'favicon.svg'), ATELIER_FAVICON_SVG);
await writeFile(path.join(docroot, 'index.php'), '<?php\n// Synthetic demo site.\n');

const registry = new SiteRegistry({ dataDir });
const existing = await registry.getSite(DEMO_SITE_SLUG);
if (existing) {
  console.log(`${DEMO_SITE_SLUG} already registered (${existing.id}); files refreshed under ${root}`);
} else {
  const site = await registry.addSite({
    slug: DEMO_SITE_SLUG,
    name: 'Atelier Nord',
    root,
    docroot,
    localUrl: `https://${DEMO_SITE_SLUG}.ddev.site:8443`,
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [
      { name: 'production', url: 'https://ateliernord.example', host: { type: 'wpengine', install: 'ateliernord' } },
      { name: 'staging', url: 'https://ateliernordstg.wpenginepowered.com', host: { type: 'wpengine', install: 'ateliernordstg' } },
    ],
  });
  console.log(`registered ${site.name} (${site.id}) with files under ${root}`);
}

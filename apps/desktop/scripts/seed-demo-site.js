#!/usr/bin/env node
// Seeds "Atelier Nord", a synthetic demo site for the e2e suite and the agent driver: its active theme
// holds agent teams (.teams/teams.json + a previous run), so the site view shows "Teams (resume) in
// Warp". Screenshot mode adds the same site itself when missing (src/main/screenshot-fixture.ts).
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

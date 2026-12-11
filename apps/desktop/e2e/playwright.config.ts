import { tmpdir } from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

/*
 * Electron e2e for the BUILT app (dist/): `pnpm --filter desktop e2e` builds core and the app, then
 * runs the smoke project. Not part of `pnpm -r test` (vitest only collects test/**).
 * `pnpm --filter desktop e2e:packaged` builds the unsigned release (release:build:unsigned) and checks it.
 */
export default defineConfig({
  testDir: '.',
  // One Electron app at a time: each spec file shares one app across its tests (worker fixture).
  workers: 1,
  fullyParallel: false,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  // Failure screenshots and traces go to the OS temp dir, never into the repo.
  outputDir: path.join(tmpdir(), 'navette-e2e-results'),
  projects: [
    // screenshots.spec.ts: screenshot mode on fresh scratch data, every scene ready (about 50 s).
    // favorites.spec.ts: its own app (its last test relaunches it on the same scratch data).
    // wpe-suggest.spec.ts: its own app (it saves demo WP Engine API references).
    // quit-guard.spec.ts: its own app (it ends by quitting it, T67).
    // job-logs.spec.ts: its own app (its second test relaunches it on the same scratch data, T70; T112's tests run on that one).
    // notifications.spec.ts: its own app (it imports a site and scripts the recorded notifications' focus, T71).
    // release-notes.spec.ts: its own app (scripted "updated from 0.1.4" settings; its last test relaunches it, T88).
    // templates.spec.ts: its own app (it adds a template and creates sites from templates, T76).
    // site-updates.spec.ts: the shared app fixture (the updates report's section, sheet and overview, T78).
    // database.spec.ts: the shared app fixture (Export / Import Database…, Take Snapshot; scripted panels, T147).
    // prerequisites.spec.ts: its own app, a first launch with no site and demo health problems (T148).
    {
      name: 'smoke',
      testMatch: [
        'smoke.spec.ts',
        'favorites.spec.ts',
        'wpe-suggest.spec.ts',
        'quit-guard.spec.ts',
        'job-logs.spec.ts',
        'notifications.spec.ts',
        'release-notes.spec.ts',
        'templates.spec.ts',
        'site-updates.spec.ts',
        'database.spec.ts',
        'prerequisites.spec.ts',
        'screenshots.spec.ts',
      ],
    },
    // delete-site.spec.ts: its own app (it deletes and removes demo sites, T72). delete-ddev.spec.ts: real DDEV,
    // skipped unless NAVETTE_E2E_DDEV=1 (a throwaway project, its own app on the real engines).
    { name: 'delete', testMatch: ['delete-site.spec.ts', 'delete-ddev.spec.ts'] },
    { name: 'packaged', testMatch: 'packaged.spec.ts' },
  ],
});

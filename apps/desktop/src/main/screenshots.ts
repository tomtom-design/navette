/*
 * Screenshot mode runner (NAVETTE_SCREENSHOT_DIR, dev only). Adding a scene:
 *  1. append its name to SCREENSHOT_SCENES in src/shared/screenshots.ts (capture order);
 *  2. implement it in src/renderer/src/lib/screenshot.ts (`scenes` is typed by that list, so a missing
 *     one does not compile): stage its own state on a synthetic site (SHOT_SITES role; add a role and
 *     its site in src/main/screenshot-fixture.ts when none fits), never on a state a previous scene left,
 *     and return true only once the intended state is on screen;
 *  3. guard: the run ends with "N/M scenes ready" and exits 1 if one is not ready; e2e/screenshots.spec.ts
 *     (in `pnpm --filter desktop e2e`) fails then.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeTheme } from 'electron';
import type { BrowserWindow } from 'electron';
import { SCREENSHOT_SCENES, SHOT_DB_DUMP, SHOT_NEW_SITES } from '../shared/screenshots.js';
import type { ScreenshotScene } from '../shared/screenshots.js';

/** `NAVETTE_SCREENSHOT_ONLY=runtime-,site` stages only the scenes whose name starts with one of these (iteration). */
function selectedScenes(): Array<[number, ScreenshotScene]> {
  const only = process.env.NAVETTE_SCREENSHOT_ONLY?.split(',').map((x) => x.trim()).filter(Boolean);
  return [...SCREENSHOT_SCENES.entries()].filter(([, scene]) => !only?.length || only.some((prefix) => scene.startsWith(prefix)));
}

const THEMES = ['light', 'dark'] as const;

/** `NAVETTE_SCREENSHOT_THEMES=light` captures only the light pass (the e2e check, iteration). Default: both. */
function selectedThemes(): Array<(typeof THEMES)[number]> {
  const wanted = process.env.NAVETTE_SCREENSHOT_THEMES?.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const themes = THEMES.filter((t) => !wanted?.length || wanted.includes(t));
  return themes.length ? themes : [...THEMES];
}

/** Process env set while a scene is staged and captured (the demo engines read it on each call). */
const SCENE_ENV: Partial<Record<ScreenshotScene, Record<string, string>>> = {
  // Demo SSH identity (service/demo/ssh-identity.ts): Navette's public key not exported yet.
  'settings-connections-missing': { NAVETTE_DEMO_SSH_IDENTITY: 'missing' },
  'sync-ssh-key-missing': { NAVETTE_DEMO_SSH_IDENTITY: 'missing' },
  // Demo deploys (service/demo/deploy.ts): the GitHub Actions run fails in its deploy job (read when the job starts).
  'deploy-running': { NAVETTE_DEMO_DEPLOY: 'run-fails' },
  'deploy-failed': { NAVETTE_DEMO_DEPLOY: 'run-fails' },
  // Nothing new to push: the deploy sheet offers a redeploy, or says why it can't (no workflow_dispatch trigger).
  'redeploy-offer': { NAVETTE_DEMO_DEPLOY: 'up-to-date' },
  'redeploy-unavailable': { NAVETTE_DEMO_DEPLOY: 'up-to-date-no-dispatch' },
  'redeploy-running': { NAVETTE_DEMO_DEPLOY: 'up-to-date' },
  'recent-syncs-deploys': { NAVETTE_DEMO_DEPLOY: 'up-to-date' },
  // Demo SFTP (service/demo/sftp.ts): the server presents a new host key (read on each connection).
  'env-sftp-hostkey-changed': { NAVETTE_DEMO_SFTP: 'hostkey-changed' },
  // Demo FTP (service/demo/ftp.ts): the server presents a self-signed certificate no authority vouches for.
  'env-ftp-untrusted': { NAVETTE_DEMO_FTP: 'self-signed' },
  // Demo 1Password (service/demo/op.ts): two accounts signed in; a field whose value has spaces around it.
  'env-sftp-op-account': { NAVETTE_DEMO_OP: 'accounts' },
  'env-sftp-secret-padded': { NAVETTE_DEMO_OP: 'padded' },
  'sync-op-account': { NAVETTE_DEMO_OP: 'accounts' },
  // Demo sync (service/demo/sync.ts): the home URL the SFTP server's WordPress reports (read on each preview).
  'sync-www-alias': { NAVETTE_DEMO_SYNC_HOME: 'www' },
  'sync-site-mismatch': { NAVETTE_DEMO_SYNC_HOME: 'other-site' },
  // Demo WP Admin login (service/demo/admin-login.ts): the login URL fails (read on each call), /wp-admin/ opens instead.
  'wp-admin-fallback': { NAVETTE_DEMO_ADMIN_LOGIN: 'fail' },
  // Demo sync (service/demo/sync.ts): core's safety outcomes (read on each preview and run).
  'sync-name-collision': { NAVETTE_DEMO_SYNC: 'name-collision' },
  'sync-backup-failed': { NAVETTE_DEMO_SYNC: 'backup-failed' },
  'sync-skipped': { NAVETTE_DEMO_SYNC: 'skipped' },
  'recent-syncs-skipped': { NAVETTE_DEMO_SYNC: 'skipped' },
  'sync-listed-empty': { NAVETTE_DEMO_SYNC: 'listed-empty' },
  // T109: the DB bridge never answers (SYNC_STEP_TIMEOUT call-bridge); two DB bridges left on each SFTP/FTP server.
  'sync-step-timeout': { NAVETTE_DEMO_SYNC: 'step-timeout' },
  'job-log-preview': { NAVETTE_DEMO_SYNC: 'step-timeout' },
  'env-bridge-leftovers': { NAVETTE_DEMO_SYNC: 'bridge-leftovers' },
  // Demo FTP: the login works, the passive data ports never answer (FTP_DATA_UNREACHABLE); T112: that test's saved log.
  'env-ftp-data-unreachable': { NAVETTE_DEMO_FTP: 'data-unreachable' },
  'env-ftp-test-log': { NAVETTE_DEMO_FTP: 'data-unreachable' },
  // Demo Delete Site (service/demo/delete-site.ts): the Trash fails right after the simulated DDEV project removal.
  'delete-site-trash-failed': { NAVETTE_DEMO_DELETE: 'trash-fails' },
  // T118 (engine T116): the SFTP staging's folder holds production's WordPress; a database push's ssh link drops mid-import.
  'sync-delete-mismatch': { NAVETTE_DEMO_SYNC_HOME: 'other-site' },
  'sync-import-interrupted': { NAVETTE_DEMO_SYNC: 'import-interrupted' },
  // T123: names this Mac's disk would merge, Keep the Newest of Each, Skip a Folder… and the site's ignore list.
  'sync-name-collision-actions': { NAVETTE_DEMO_SYNC: 'name-collision' },
  'sync-keep-newest': { NAVETTE_DEMO_SYNC: 'name-collision' },
  'sync-ignore-list': { NAVETTE_DEMO_SYNC: 'name-collision' },
  // T142: demo backups (service/demo/backups.ts, read on each list): the site's snapshots cannot be listed.
  'site-backups-unreachable': { NAVETTE_DEMO_BACKUPS: 'snapshots-unreachable' },
  // T147: Demo database (service/demo/database.ts): the import fails, the snapshot taken first is restored.
  'db-import-restored': { NAVETTE_DEMO_DB: 'import-fails' },
  // T148: demo health (service/demo/runtime.ts, read on each check): what this Mac lacks; first run, the SSH key too.
  'first-run-checklist': { NAVETTE_DEMO_HEALTH: 'docker-stopped,ca-untrusted', NAVETTE_DEMO_SSH_IDENTITY: 'missing' },
  'prerequisite-ddev-missing': { NAVETTE_DEMO_HEALTH: 'ddev-missing' },
  'prerequisite-docker-missing': { NAVETTE_DEMO_HEALTH: 'docker-missing' },
  'prerequisite-docker-stopped': { NAVETTE_DEMO_HEALTH: 'docker-stopped' },
  'prerequisite-mkcert-missing': { NAVETTE_DEMO_HEALTH: 'mkcert-missing' },
  'prerequisite-ca-untrusted': { NAVETTE_DEMO_HEALTH: 'ca-untrusted' },
  'prerequisite-check-timed-out': { NAVETTE_DEMO_HEALTH: 'docker-check-timeout' },
  'prerequisite-check-failed': { NAVETTE_DEMO_HEALTH: 'mkcert-check-failed' },
  'prerequisite-homebrew-missing': { NAVETTE_DEMO_HEALTH: 'ddev-missing,homebrew-missing' },
};

/**
 * Files the database panels answer with while a scene is staged (T147; a background launch never shows a panel):
 * paths under the fixture's stand-in home, which stageScreenshotFixture writes. Other scenes: every panel cancelled.
 */
const SCENE_PANELS: Partial<Record<ScreenshotScene, string[]>> = {
  'db-import-confirm': [SHOT_DB_DUMP],
  'db-import-restored': [SHOT_DB_DUMP],
};

/**
 * Sites a scene creates, by slug, removed once its PNG is saved (T76 cleanup): otherwise the site
 * stays in the sidebar for every later scene and pass. The same removal screenshot-fixture.ts runs
 * at launch for a run an earlier interrupted one left behind.
 */
const SCENE_CLEANUP: Partial<Record<ScreenshotScene, string>> = {
  'new-site-template-done': SHOT_NEW_SITES.template.slug,
  'new-site-template-failed': SHOT_NEW_SITES.templateFailed.slug,
  'delete-site-trash-failed': SHOT_NEW_SITES.deleteTrashFailed.slug,
};

function withSceneEnv(vars: Record<string, string> | undefined): () => void {
  if (!vars) return () => undefined;
  const saved = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, vars);
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

export interface ScreenshotRun {
  files: string[];
  /** Scenes staged (every theme pass). */
  total: number;
  /** `<theme>/<scene>` of the scenes that did not report ready (captured as they were). */
  notReady: string[];
}

/** `56/56 scenes ready`: the summary line main logs at the end (e2e/screenshots.spec.ts reads it). */
export function screenshotSummary(run: Pick<ScreenshotRun, 'total' | 'notReady'>): string {
  const ready = `${run.total - run.notReady.length}/${run.total} scenes ready`;
  return run.notReady.length ? `${ready} (not ready: ${run.notReady.join(', ')})` : ready;
}

/**
 * Dev-only capture mode (NAVETTE_SCREENSHOT_DIR): stage each scene in light then dark mode, save
 * PNGs with capturePage(), then quit. `beforePass` runs before each theme pass (main: back to the
 * demo launch states, so both passes stage the same sites).
 */
export async function runScreenshots(
  win: BrowserWindow,
  dir: string,
  log: (m: string) => void,
  opts: {
    beforePass?: (() => void | Promise<void>) | undefined;
    /** Removes a site by slug (SCENE_CLEANUP); best-effort, called once a scene's PNG is saved. */
    removeSite?: ((slug: string) => Promise<unknown>) | undefined;
    /** The database panels' answers for the next scene (SCENE_PANELS, home-relative; empty: cancelled). */
    scriptPanels?: ((homeRelative: string[]) => void) | undefined;
    /**
     * Called once a scene's env is set, and again once restored (T148: main drops its kept health answer, so the
     * scene and the next one get one for the env they run under).
     */
    onSceneEnv?: (() => void) | undefined;
  } = {},
): Promise<ScreenshotRun> {
  await mkdir(dir, { recursive: true });
  const files: string[] = [];
  const notReady: string[] = [];
  let total = 0;
  for (const theme of selectedThemes()) {
    await opts.beforePass?.();
    nativeTheme.themeSource = theme;
    await delay(300);
    for (const [i, scene] of selectedScenes()) {
      total++;
      const sceneEnv = SCENE_ENV[scene];
      const restoreEnv = withSceneEnv(sceneEnv);
      if (sceneEnv) opts.onSceneEnv?.();
      opts.scriptPanels?.(SCENE_PANELS[scene] ?? []);
      // Bounded: a renderer reload (e.g. Vite re-optimizing deps on a first dev run) must not hang the run.
      const ok: unknown = await Promise.race([
        win.webContents.executeJavaScript(`window.__navetteScreenshot ? window.__navetteScreenshot(${JSON.stringify(scene)}) : false`, true),
        delay(30_000).then(() => 'timeout'),
      ]);
      if (ok !== true) {
        notReady.push(`${theme}/${scene}`);
        log(`scene ${scene} did not report ready${ok === 'timeout' ? ' (timed out)' : ''}`);
      }
      await delay(250);
      const image = await win.webContents.capturePage();
      restoreEnv();
      if (sceneEnv) opts.onSceneEnv?.();
      const file = path.join(dir, `${theme}-${String(i + 1).padStart(2, '0')}-${scene}.png`);
      await writeFile(file, image.toPNG());
      files.push(file);
      log(`saved ${file}`);
      const cleanupSlug = SCENE_CLEANUP[scene];
      if (cleanupSlug) await opts.removeSite?.(cleanupSlug).catch(() => undefined);
    }
  }
  return { files, total, notReady };
}

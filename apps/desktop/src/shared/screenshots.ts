/*
 * Screenshot mode (NAVETTE_SCREENSHOT_DIR, dev only): its scenes, and its synthetic sites by role.
 * Main adds the sites to the scratch registry when missing and pins their demo states
 * (src/main/screenshot-fixture.ts), then captures each scene (src/main/screenshots.ts); the renderer
 * stages each scene on those sites by slug (src/renderer/src/lib/screenshot.ts), whatever else the
 * data dir holds.
 */

/** Scenes, in capture order (the renderer implements every one: src/renderer/src/lib/screenshot.ts). */
export const SCREENSHOT_SCENES = [
  'site',
  'site-theme',
  'site-needs-install',
  'site-not-set-up',
  'setup-plan',
  'setup-folder-taken',
  'setup-progress',
  'site-after-setup',
  'push-preview',
  'pull-stopped',
  'activity',
  'import',
  'settings',
  'settings-wpe-empty',
  'settings-wpe-connected',
  'settings-wpe-error',
  // "Find on WP Engine…" from a card whose environment has no install name (T60: its sheet, the list open).
  'env-find-install',
  'settings-connections',
  'settings-connections-missing',
  'env-ssh-identity',
  'sync-ssh-key-missing',
  'runtime-php',
  'runtime-database',
  'runtime-url-admin',
  'runtime-progress',
  'runtime-failed',
  'runtime-disabled',
  'quick-open',
  'new-site-blank',
  'new-site-environment',
  'new-site-folder-exists',
  'new-site-progress',
  'new-site-success',
  'env-code-deploy',
  'deploy-preview',
  'deploy-running',
  'deploy-failed',
  'push-code-excluded',
  'redeploy-offer',
  'redeploy-unavailable',
  'redeploy-running',
  'recent-syncs-deploys',
  'about',
  // Auto-update (T38): a staged update status (screenshot mode never runs the real updater).
  'update-available',
  'update-ready',
  'update-error',
  // SFTP-only environments (T40): the edit form, Test Connection (key trusted on first use), a changed host key.
  'env-sftp',
  'env-sftp-test-ok',
  'env-sftp-hostkey-changed',
  // FTP environments (T54): the edit form (FTPS by default), the plain-FTP opt-in warning, an untrusted certificate.
  'env-ftp',
  'env-ftp-plain',
  'env-ftp-untrusted',
  // Favorites (T47): two sites pinned at the top of the sidebar, the selected one's star on. Other scenes show none.
  'sidebar-favorites',
  // Start/Stop on each sidebar row (T57): a running row under the pointer, its Stop button over the badge slot.
  'sidebar-row-hover',
  // WP Engine environment suggestions (T49): the import's suggestions (strong preselected, possible, tie), the site
  // page's "Found on WP Engine" card, and its Settings hint when the API is not connected (the import scene shows
  // the import's hint).
  'import-wpe-suggestions',
  'site-wpe-suggestion',
  'site-wpe-hint',
  // Site icons (T58): a header showing the site's own icon (favicon.ico's embedded PNG), and Quick Open
  // listing sites with their icons (generated fixtures) and without (status dot only).
  'site-icon',
  'quick-open-icons',
  // Find on WP Engine in Add Environment (T60): this site's WP Engine site first, its environments' installs
  // shown as already added, the best match for the preselected name, then every other install.
  'env-add-find-install',
  // Open sites in (T64): Settings › General set to a Gecko browser (fixture list, generic icons), with its certificate hint.
  'settings-browser',
  // Saved job logs (T70): a finished pull's log searched (matching lines, highlighted), and the runtime-failed
  // scene's failed change as its saved log shows it (error box, the end of the log).
  'job-log',
  'job-log-failed',
  // Release notes (T88): Help › Release Notes (the bundled CHANGELOG.md), What's New after an update from two
  // versions back (staged: main offers it only to launches a person made), and a downloaded update's notes
  // before Restart to Update (a staged release body, its checksums left out).
  'release-notes',
  'whats-new',
  'update-ready-notes',
  // Delete Site (T72): a set-up site's sheet (the steps, the name typed, Delete Site enabled), and a Local site
  // not set up yet, which gets Remove from Navette (nothing deleted on disk). Neither runs: demo, nothing deleted.
  'delete-site',
  'remove-from-navette',
  // Node and npm (T94): Settings › Runtime with the node and npm main found in the host command PATH (fixture values).
  'settings-runtime',
  // Nothing to push (T93): a files-only push of Themes to a staging whose theme GitHub deploys finds nothing to
  // send; the preview says so (what was compared, the theme left out) and Push stays disabled.
  'push-nothing-to-do',
  // Environment sheet (T100): Edit Environment closed (Escape) after switching the host type, unsaved: it asks
  // "Discard changes?" (Keep Editing the default); a test whose root isn't WordPress offers the folder that is.
  'env-discard-prompt',
  'env-ftp-suggested-roots',
  // 1Password accounts (T105): with two accounts signed in, Test Connection offers "Use <account>"; a good test says
  // which account answered (?account=); a value with spaces around it is flagged next to the refused login; a
  // preview offers the same choice and saves it on the environment.
  'env-sftp-op-account',
  'env-ftp-secret-account',
  'env-sftp-secret-padded',
  'sync-op-account',
  // The site the DB bridge found (T107): Studio Pivot's SFTP server answers at https://www.… (the same site: "Use
  // https://www.…" in the pull preview), or its root holds another environment's WordPress (blocker, both URLs and
  // Edit Environment).
  'sync-www-alias',
  'sync-site-mismatch',
  // WP Admin logs in directly (T74): Log In As… listing a running site's administrators (fictional demo users), WP
  // Admin falling back to the login page with its quiet note (the demo's login fails: a prepend that isn't Navette's),
  // and Settings › General › "Log in to WP Admin automatically".
  'login-as',
  'wp-admin-fallback',
  'settings-wp-admin',
  // Sync safety (T81, engine T62): a pull preview refused because names on Studio Pivot's server would overwrite each
  // other on this Mac (each group listed); a pull stopped before writing anything because a file couldn't be backed
  // up (Activity); a pull that skipped files changed after its preview (Activity, the list open) and the same pull in
  // Recent Syncs; a preview whose remote uploads/2024 was listed empty (red callout first: local files would be deleted).
  'sync-name-collision',
  'sync-backup-failed',
  'sync-skipped',
  'recent-syncs-skipped',
  'sync-listed-empty',
  // Site templates (T76, the demo's fictional templates): Settings › Templates listing them, one edited with its Check
  // found; New Site starting from Atelier Starter (theme folder and name from the site), its result card once created
  // (what was done, and what is left: since T115 the template's own manual steps, then its notes), and Classic Theme
  // (Yarn), whose commands step fails (yarn is not installed: core's PATH reason, and a link to Settings › Runtime ›
  // Node and npm; no manual steps in it, so Navette's own, and its notes from the template it ran).
  'settings-templates',
  'settings-template-edit',
  'new-site-template',
  'new-site-template-done',
  'new-site-template-failed',
  // Updates report (T78, engine T77): the showcase's Updates section on its page (one pill per location, development
  // timed out), its table from the cached report (versions that differ and updates highlighted, the timeout's reason),
  // Studio Pivot stopped and SFTP-only checked again (both locations unavailable, each with its plain reason), and All
  // Sites › Site Updates (the sites whose cached report has updates; it checks Studio Pivot itself, so it does not
  // depend on the scene before). Demo data: fictional plugins and themes.
  'site-updates-section',
  'site-updates',
  'site-updates-unavailable',
  'updates-overview',
  // Transport follow-ups (T109, engine T108/T111): Studio Pivot's pull preview stopped by a step's own timeout (the DB
  // bridge never answered: the step in plain words and the server), its saved preview log (Activity › Show Log), an
  // FTPS host whose transfer ports a firewall blocks (Test Connection), and the SFTP environment card's line for DB
  // bridges an earlier run left on the server.
  'sync-step-timeout',
  'job-log-preview',
  'env-ftp-data-unreachable',
  'env-bridge-leftovers',
  // Test Connection's Show Log (T112): an FTPS staging being added on Studio Pivot (nothing saved), its test failed on the
  // transfer ports; the test's saved log (password source, connect, TLS, login, then the error) opens over the
  // environment sheet, which keeps the form as typed underneath (Done or Escape goes back to it).
  'env-ftp-test-log',
  // Template notes and manual steps (T115, engine T113): Settings › Templates editing Atelier Starter, scrolled to its
  // Notes and its Manual steps (each one moved up or down, removed; Add Step).
  'settings-template-notes',
  // A Trash failure after the DDEV project is removed (T117, NAVETTE_DEMO_DELETE=trash-fails): Delete Site reopened
  // on its own demo site, the resume banner ("…moving the folder to the Trash failed: …"), Try Again and Remove
  // from Navette both enabled.
  'delete-site-trash-failed',
  // Engine T116's desktop side (T118): Studio Pivot's unprotected SFTP staging (added by the scene, removed before any
  // other scene) whose folder holds production's WordPress: a files-only push with Delete extraneous files on is
  // refused there in plain words, with Push Without Deleting next to Edit Environment; then a database push to the
  // showcase's staging that loses its ssh link once the remote import started (NAVETTE_DEMO_SYNC=import-interrupted):
  // Activity says the database may be partly imported, core's message names the backup, the log has the heartbeats.
  'sync-delete-mismatch',
  'sync-import-interrupted',
  // Name collisions on pull (T123, engine T122; NAVETTE_DEMO_SYNC=name-collision on Studio Pivot's SFTP server): the
  // red panel with Keep the Newest of Each and Skip a Folder… (its chooser open, the Gravity Forms folder picked);
  // the keep-newest preview (per set, the file kept and the ones left out, in full; T127: CV.pdf / cv.pdf have the same
  // time, so that set says the first by name is kept and core's line stays among the warnings); then the site's ignore list
  // (Gravity Forms skipped by the scene) open under "Always excluded" in a keep-newest preview.
  'sync-name-collision-actions',
  'sync-keep-newest',
  'sync-ignore-list',
  // Plain FTP on a protected environment (T121, engine T120): an FTP staging being added on Studio Pivot, Protection
  // on, then Plain FTP chosen: "Use plain FTP for this protected environment?" (Use Plain FTP / Cancel); then a push
  // preview to Studio Pivot's protected plain-FTP environment (added by the scene, removed before any other scene),
  // "FTP (not encrypted)" in red above its typed confirmation.
  'env-ftp-plain-protected',
  'sync-plain-ftp',
  // Backups in Recent Syncs (T141): Marché Lumière's past pull and push (the demo's, no other scene syncs that site), both
  // rows' backups shown: the local database snapshot's name and the archive of local files (Reveal in Finder), then the
  // production database (Reveal in Finder), the remote files' folder deleted since (Missing) and the WP Engine backup
  // point's id with its description.
  'recent-syncs-backups',
  // A site's backups (T142) on the same site: the Backups sheet, newest first, every kind (snapshot, archive of local
  // files, copies of the remote database and files) and every case (Yours, Not in this site's sync history, Missing,
  // Removed by cleanup), sizes, Reveal in Finder and Show Backups Folder; then its snapshots not listable
  // (NAVETTE_DEMO_BACKUPS=snapshots-unreachable): the note and the history's snapshots shown as Unknown.
  'site-backups',
  'site-backups-unreachable',
  // Import Database… (T147) on the showcase site: the confirmation naming the site and the file (Cancel the default);
  // then the import failing (NAVETTE_DEMO_DB=import-fails), Activity saying the snapshot taken first was restored.
  'db-import-confirm',
  'db-import-restored',
  // What Navette needs on this Mac (T148, NAVETTE_DEMO_HEALTH): first launch with no sites, the empty state's checklist
  // with Docker stopped (so `ddev list` fails: the window loads all the same), local HTTPS not trusted yet and Navette's
  // SSH key not set up (optional, neutral), each item's status and fix; then all green, the checklist gone; then the main
  // window's banner above a stopped site for each health problem on its own: Docker missing with Get Docker Desktop, a
  // check that timed out, one that failed with core's reason, and DDEV missing on a Mac without Homebrew (brew.sh).
  'first-run-checklist',
  'first-run-ready',
  'prerequisite-ddev-missing',
  'prerequisite-docker-missing',
  'prerequisite-docker-stopped',
  'prerequisite-mkcert-missing',
  'prerequisite-ca-untrusted',
  'prerequisite-check-timed-out',
  'prerequisite-check-failed',
  'prerequisite-homebrew-missing',
] as const;

export type ScreenshotScene = (typeof SCREENSHOT_SCENES)[number];

/** Slug of each synthetic site (stable: scenes find their site by slug). */
export const SHOT_SITES = {
  /** Set up and running; protected WP Engine production, staging and development (site view, previews). */
  showcase: 'club-sportif-laval',
  /**
   * Active theme with agent teams (the e2e / driver seed, scripts/seed-demo-site.js, registers the same site).
   * Its theme deploys with GitHub Actions (demo detection): scenes showing it set or clear its environments'
   * code deploy settings themselves.
   */
  theme: 'atelier-nord',
  /**
   * Set up, running, MySQL: the demo's MySQL → MariaDB change fails after its snapshot (runtime scenes).
   * Its docroot holds a generated favicon.ico with an embedded 128 px PNG (site-icon scene); the showcase
   * has an apple-touch-icon.png and the theme site a favicon.svg in its theme; the others show initials.
   */
  runtime: 'marche-lumiere',
  /** Local site not set up yet (setup callout and plan, disabled runtime edits). */
  notSetUp: 'cafe-du-port',
  /** Not set up, and an earlier copy already holds its folder name in the sites folder. */
  folderTaken: 'fondation-horizon',
  /** Not set up: the setup-progress scene sets it up (in each theme pass, after the demo reset). */
  toSetUp: 'sports-nautiques-nord',
  /** WP Engine environments with a WP Engine site id from Local but no install name. */
  needsInstall: 'galerie-boreale',
  /** Set up, stopped, on a generic SSH host (pull offers "Start Site and Pull"). */
  stopped: 'cabinet-tremblay',
  /** Set up, stopped, on an SFTP-only host (the activity scene starts it for the job list; the FTP scenes add a staging). */
  sftp: 'studio-pivot',
  /** No environment; the demo WP Engine API lists installs named after it (site page "Found on WP Engine" card). */
  wpeSuggest: 'ferme-lavoie',
} as const;

export type ShotSiteRole = keyof typeof SHOT_SITES;

/**
 * Stand-in home of the synthetic sites, relative to the scratch data dir: their folders and the
 * synthetic Local install live under it (`Sites/<slug>`, `Local Sites/<slug>`, `Library/…`).
 */
export const SHOT_HOME_DIR = 'screenshot-fixture/home';

/**
 * What screenshot mode shows instead of its scratch folders (display only, the renderer's `tildify`):
 * the stand-in home as `~` and the data dir as the default one, so captures never show a scratch path.
 * Longest prefix first. `dataDir`: absolute, as main resolved it (AppInfo.dataDir).
 */
export function shotPathAliases(dataDir: string): Array<{ prefix: string; label: string }> {
  const root = dataDir.replace(/\/+$/, '');
  return [
    { prefix: `${root}/${SHOT_HOME_DIR}`, label: '~' },
    { prefix: root, label: '~/Library/Application Support/Navette' },
  ];
}

/** T147: the dump Import Database…'s scenes choose (main's panel script answers with it), under the stand-in home. */
export const SHOT_DB_DUMP = 'Downloads/club-sportif-laval-2026-12-01.sql.gz';

/** Quick Open query of the quick-open scene (matches two synthetic sites). */
export const SHOT_QUICK_QUERY = 'sport';

/**
 * Sites the New Site scenes create (names unlike the synthetic Local install's, which the import scene lists) (demo: added to the scratch registry, removed again by the demo
 * reset before each theme pass, and at launch by the fixture if an interrupted run left one).
 */
export const SHOT_NEW_SITES = {
  /** Blank WordPress form. */
  blank: { name: 'Bluebird Pottery', slug: 'bluebird-pottery', locale: 'fr_CA' },
  /** Copy of a WP Engine production install (form, progress, success). */
  clone: { name: 'Lakeside Yoga', slug: 'lakeside-yoga', install: 'lakesideyoga' },
  /** Its folder name is one the demo pretends is already in the sites folder (DEMO_EXISTING_FOLDERS). */
  folderTaken: { name: 'Sandbox' },
  /** T76: blank, started from a demo template (src/main/service/demo/templates.ts DEMO_TEMPLATES ids). */
  template: { name: 'Maison Tilleul', slug: 'maison-tilleul', templateId: 'atelier-starter' },
  /** T76: its template's commands step fails (yarn is not one of the demo's installed commands). */
  templateFailed: { name: 'Verger Rouge', slug: 'verger-rouge', templateId: 'classic-yarn' },
  /** T117: deleted here (NAVETTE_DEMO_DELETE=trash-fails stops it right after the DDEV project is removed). */
  deleteTrashFailed: { name: 'Studio Argile', slug: 'studio-argile' },
} as const;

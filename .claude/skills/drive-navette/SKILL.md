---
name: drive-navette
description: Launch, drive and inspect the Navette Electron desktop app (apps/desktop) on scratch data. Covers aria snapshots, clicks and typing, screenshots, renderer store state, main and renderer logs, and IPC calls through the real bridge. Also covers the Playwright e2e smoke suite, screenshot mode, and attaching read-only to a dev instance Simon has open (NAVETTE_DEBUG_PORT). Use it to see or verify desktop UI behaviour, reproduce a UI bug Simon reports, or run or extend apps/desktop/e2e.
---

# Drive the Navette desktop app

Everything here runs the **built** app (`apps/desktop/dist`, electron-vite output) on **scratch data** with
**demo engines**: in-memory DDEV and sync that never touch Docker, DDEV or a server, and **in the background**
(`NAVETTE_BACKGROUND=1`): no window on screen, no focus change, no Dock or menu-bar icon. Simon works on this Mac
while you drive the app; you see it only through `snapshot`, `state` and `screenshot`.

**The app defaults to the REAL backend** (DDEV + actual sync) whenever `NAVETTE_BACKEND` is unset. The driver
(`drive launch`), the e2e suite and screenshot mode all force `NAVETTE_BACKEND=demo` for you, in code (not just by
convention), so the recipes below are already safe. The one place this matters to you: if you ever start the app
yourself some other way (see the dev-instance and gotchas sections), you must set `NAVETTE_BACKEND=demo` explicitly
or it will try to run real DDEV/Docker/sync on scratch data.

## Hard rules (from the root CLAUDE.md, binding)

- **Never use the real data dir** `~/Library/Application Support/Navette`, Local's data in `~/Library/Application Support/Local`, or anything in `~/LocalSites/<site>`. `drive launch` and the e2e suite always set `NAVETTE_DATA_DIR`, `NAVETTE_LOCAL_DIR` and `NAVETTE_LOCAL_LOGS_DIR` to a scratch folder. They refuse those folders, `~/navette-stable` and `~/.ssh`.
- **No real DDEV, no real sync.** The app defaults to the real backend; the driver forces `NAVETTE_BACKEND=demo`. Never start the app with `NAVETTE_BACKEND=real` yourself, and never run `pnpm --filter desktop dev` (or any other way of starting the app) without setting `NAVETTE_BACKEND=demo` explicitly, plus a scratch `NAVETTE_DATA_DIR`.
- **`~/navette-stable` is Simon's stable checkout.** It is a detached-HEAD git worktree of this repo at the last stable commit, with its own `node_modules` and `dist`, and Simon runs his everyday Navette from it (`Electron .`, his real data). Never edit, build, `git` or run anything there, and never kill its Electron process. When you look for leftover processes, match your own scratch path, not "Electron".
- Never click buttons that open host apps or native dialogs: **Open Site, WP Admin, Mailpit, Database, Finder, Editor, Theme Folder, Teams/Claude in Warp, Reveal, Choose…** (they launch Finder, Warp, editors or a browser on Simon's Mac).
- **Never launch the app visibly.** Every launch you make runs in the background (see "Background mode" below). The driver, both e2e suites and screenshot mode do it in code; anything you start yourself needs `NAVETTE_BACKGROUND=1`.
- Other agents may run their own instance (`pnpm --filter desktop dev` with a scratch `NAVETTE_DATA_DIR`, `NAVETTE_BACKEND=demo` **and** `NAVETTE_BACKGROUND=1`, all explicit). Never stop processes you did not start.
- Demo is unmistakable when it's on: the window title says "Navette (demo)" and the toolbar shows a "Demo: nothing is real" badge. If you don't see either, you are not on the demo backend.

## Build once

```bash
pnpm --filter @navette/core build   # scripts/seed-demo-site.js imports core's dist
pnpm --filter desktop build         # electron-vite, about 2 s; rebuild after every app change
```

Electron binary missing ("Electron failed to install correctly")? Run `pnpm --filter desktop exec install-electron`.
pnpm blocks very new package releases on purpose: never bypass that check, pick an older version.

## Driver: `pnpm --filter desktop drive <command>`

A launched app keeps running between commands. Each command reconnects over the Chrome DevTools
Protocol (`chromium.connectOverCDP`) to the port recorded in `<session>/session.json`, acts, then disconnects.

- Session folder: `--session <dir>`, else `$NAVETTE_DRIVE_DIR`, else `<os tmp>/navette-drive`. **Set `NAVETTE_DRIVE_DIR` to a folder in your own scratchpad**, so parallel agents don't share a session.
- Quiet output (no `$ node …` echo): `pnpm --reporter=silent --filter desktop drive <cmd>`, or `node e2e/drive.ts <cmd>` from `apps/desktop`.
- Exit code 0 means ok, 1 means it failed (the Playwright call log is cut down to the useful lines), 2 means a usage error.

```bash
export NAVETTE_DRIVE_DIR="$SCRATCHPAD/navette-drive"     # your scratchpad, absolute path
pnpm --filter desktop drive launch            # seeds scratch data, starts the app, waits until loaded (~2 s)
pnpm --filter desktop drive snapshot          # aria snapshot: cheapest way to "see" the window
pnpm --filter desktop drive click button "Push" --nth 0 --snap
pnpm --filter desktop drive quit              # stops the app, deletes the session folder (--keep keeps it)
```

Seeded data: **Atelier Nord** (registry, running, set up, WP Engine production `ateliernord` with protection, plus staging `ateliernordstg`). Its active theme has agent teams, so the theme card shows "Teams (resume) in Warp". T141: the demo sync gives every site with an environment two past syncs in Recent Syncs (a pull two days ago, a push six days ago) whose backups cover every kind (snapshot, archive, database, files folder, WP Engine backup point); their stand-in files are written in `<data>/backups/<slug>/` (scratch data only), except the push's files folder, which shows as Missing. T173: plus, a day ago, a restore of the pull's local backups (core's `kind: 'restore'`): its row reads "Restored local backup", then "Database + Files" (`[data-recent-row="restore"]`; T179: "Restore of local backup" with a Failed or Cancelled badge when it didn't succeed, and no "Taken before …", which core can't yet tell for a restore of a restore), and the staging card (`[data-env-card="<env id>"] [data-env-last]`) still says when it was pulled. T168: on the default data dir the demo invents no past syncs and a run's backups keep short demo paths (nothing Missing, no Reveal). Reveal in Finder is recorded (`__navetteEffects`), never done. A finished pull or push toasts "N backups kept" with Show Backups (Activity on the job) unless Deploy … Too has the button; a cancelled one toasts only when it kept some and the drawer is closed. T142: the site page's Backups card (`[data-backups-card="ready"]`, `data-backups-count`) opens the Backups sheet (`Backups · <site>`, `[data-backups-list="ready"]`): one row per backup newest first (`[data-backup-row="<item id>"]`, `data-backup-state` present / missing / removed / unknown, `[data-backup-flag]`), from those past syncs plus three demo cases: a leftover archive of a pull nine days ago that no history line names ("Not in this site’s sync history"), a snapshot the user took four days ago ("Yours"), and a push's database copy cleanup removed ten days ago ("Removed"). Sizes are invented. Reveal in Finder (`[data-backup-reveal]`) and Show Backups Folder (`[data-backups-folder]`, `backups.showFolder`) are recorded in `__navetteEffects` as reveals, never done. On the default data dir the list is empty. The synthetic Local install offers **Harbor Bakery** (WP Engine install `harborbakery` resolved from Local's logs) and **Studio Lumen** in the import wizard.

| Command | What it does | Example |
|---|---|---|
| `launch [--port N] [--fresh]` | Starts the built app on scratch data with demo engines and `NAVETTE_DEBUG_PORT`. Prints pid, port and paths. If the session is already up it just says so. `--fresh` wipes the session data first. | `drive launch` |
| `attach <port> [--allow-input]` | Uses an app someone else started with `NAVETTE_DEBUG_PORT=<port>`. Read-only unless `--allow-input`. | `drive attach 9333` |
| `status` | Mode, port, pid alive or dead, CDP up or down, data and log paths. | `drive status` |
| `snapshot [--all] [--selector css] [--depth N]` | Playwright `ariaSnapshot()` as YAML-like text. When a sheet (dialog) is open, only the dialog is shown, unless `--all`. | `drive snapshot --depth 3` |
| `click <role> <name> [--exact] [--nth N] [--snap] [--timeout ms]` | `getByRole(role, {name})`. The name is a case-insensitive substring, or `/regex/flags`. `--snap` prints a snapshot after the click. | `drive click button "Preview Push" --snap` |
| `fill <role> <name> <text>` | Fills a textbox. | `drive fill textbox "Confirmation phrase" ateliernord` |
| `press <key>` | Key in the page (`Escape`, `Enter`, `Tab`, `Meta+a`). | `drive press Escape` |
| `wait <role> <name> [--gone] [--timeout ms]` | Waits until the element is visible (or hidden with `--gone`). The default timeout is 10 s. | `drive wait button "Start" --exact --timeout 20000` |
| `screenshot <file.png>` | Captures the window (it is hidden, but still renders). | `drive screenshot "$SCRATCHPAD/push.png"` |
| `state [key.path] [--json] [--full]` | Renderer store through the dev hook `window.__navetteDebug`. With no argument you get a summary (app, ui, sites with status and environments, jobs). With a key path you get JSON for it. Job logs are counted unless `--full`. A log opened over a sheet (Test Connection's Show Log, T112) is `overSheet` (`over=` in the summary); Escape closes it first. | `drive state`, `drive state sheet`, `drive state jobs` |
| `logs [--lines N]` | Tail of the main-process log (stdout and stderr of a launched app) plus the renderer console. CDP replays the messages kept for the page, exceptions included. | `drive logs --lines 20` |
| `ipc <ns.method> [json]` | Calls the service through `window.navette`, the real preload bridge. It goes through ipcMain's trusted-sender check and the **same zod validation** as the UI. JSON is the argument array, or one bare argument. Prints the `IpcResult` envelope. | `drive ipc sites.list`, `drive ipc sites.theme '["site_…"]'`, `drive ipc import.applyLocal '[["e2eHarbor01"]]'` |
| `quit [--keep]` | Launched app: SIGTERM, then cleanup. Attached: forgets the session, and the app keeps running. | `drive quit` |

Typical roles: `button`, `textbox`, `radio`, `checkbox`, `switch`, `dialog`, `heading`, `row`, `cell`, `region`, `complementary` (sidebar), `main`.
The header toolbar's Pull/Push come before the environment cards' Pull/Push, so use `--nth 0` for the toolbar.

Example output:

```text
$ drive state
app: Navette 0.1.0 · electron 45.6.1 · backend demo · dev · data /…/navette-drive/data
ui: site=atelier-nord · sheet=- · activity=closed · quickOpen=false
sites (1):
  site_mv1tkb8ecelg  atelier-nord  running  production[wpengine:ateliernord] staging[wpengine:ateliernordstg]
jobs (0):
```

### Recipes

- Push preview with typed confirmation: `click button "Push" --nth 0`, then `click button "Production"`, `click button "Preview Push"`, `fill textbox "Confirmation phrase" ateliernord`, and `click button "Push to Production"`.
- Start-then-pull: `click button "Stop" --exact`, `wait button "Start" --exact`, `click button "Pull" --nth 0`, `click button "Start Site and Pull"`, then `wait button "/^Pull from /" --timeout 25000`.
- Demo jobs on one site run one after another: a stop waits for a running push to finish (about 10 s).
- Site templates (T76): Settings › Templates lists the demo's two fictional templates (in memory, never git). New Site: `fill textbox "Name" …`, then pick the **Start from** popup (`drive ipc templates.list` gives the ids; select it in the page: `atelier-starter`, or `classic-yarn`, whose commands step fails because yarn is not one of the demo's installed commands), `click button "Create Site"`; the sheet follows the `site.create` job, then its `site.template` job, and ends on the result card (`[data-template-card]`).

## Background mode (invisible launches)

`NAVETTE_BACKGROUND=1` (`src/main/launch-mode.ts`, unit test `test/launch-mode.test.ts`) makes the app: set its macOS
activation policy to "prohibited" before anything else (no Dock icon, no menu bar, can never become the active app);
keep its window hidden but painting (`show: false`, `paintWhenInitiallyHidden`, no background throttling), so CDP
snapshots, clicks, typing and screenshots work as usual; never call `show()`/`focus()` (Dock activate,
second instance, menu commands included); create no tray icon; skip native dialogs (**Choose…** returns "cancelled",
logged in `drive logs`) and startup error boxes; never read or write the saved window state or the login item; offer
no What's New or welcome line at launch and record no last seen version (`NAVETTE_BACKGROUND_WHATS_NEW=1` brings them
back, as `e2e/release-notes.spec.ts` does); never start the user's login shell to read its PATH (T94: host commands
and Settings › Runtime › Node and npm use the process PATH plus Homebrew's folders; `NAVETTE_LOGIN_SHELL=1` reads it
anyway for a manual check). Screenshot mode implies it. It works in packaged builds too (it only hides). Simon's own launches (no variable) are
unchanged.

The launchers also start Electron from an **LSUIElement copy** of its bundle (APFS clone in
`apps/desktop/node_modules/.cache/navette-background-apps`, `e2e/lib/background-app.ts`): an unmodified bundle shows
a Dock icon for about 100 ms before the app's own code hides it. `drive launch`, `e2e`, `e2e:packaged` and
`electron-vite dev` (when `NAVETTE_BACKGROUND=1` or `NAVETTE_SCREENSHOT_DIR` is set) use the copy automatically.

```bash
# Your own dev instance (scratch data, demo engines, invisible; add NAVETTE_DEBUG_PORT=<port> to drive it with `drive attach <port> --allow-input`):
NAVETTE_BACKGROUND=1 NAVETTE_BACKEND=demo NAVETTE_DATA_DIR="$SCRATCHPAD/navette-dev/data" pnpm --filter desktop dev
# Starting the Electron binary yourself: use the copy, never node_modules/.bin/electron
NAVETTE_BACKGROUND=1 NAVETTE_BACKEND=demo NAVETTE_DATA_DIR=… "$(node e2e/agent-electron.ts)" .     # from apps/desktop
# Proof that a launch stayed invisible (samples from the first ms; exit 1 if anything showed):
node e2e/check-invisible.ts -- pnpm --filter desktop drive launch
node e2e/check-invisible.ts --pid <app pid> -- <script that runs drive click/screenshot…>
```

`e2e/check-invisible.ts` (library: `e2e/lib/visibility.ts`) watches every new Electron/Navette main process for an
on-screen window (CoreGraphics), a Dock icon (LaunchServices type "Foreground") and frontmost status, and prints the
frontmost app before and after. The smoke suite's last test and the packaged spec assert the same over their run.

## Attach to Simon's running dev instance (bug reports)

Simon starts his dev copy with a debug port. Only an unpackaged app opens it, and only on 127.0.0.1:

```bash
NAVETTE_DEBUG_PORT=9333 pnpm --filter desktop dev     # or, on a build: NAVETTE_DEBUG_PORT=9333 pnpm --filter desktop exec electron .
```

Then `drive attach 9333`, followed by `drive snapshot`, `drive state`, `drive logs` and `drive screenshot <scratch>/bug.png`.
That instance may run on **his real data and the real backend**: stay read-only. Re-attach with `--allow-input` only when Simon asks you to act in it.
In attach mode, main-process logs are not captured (they are in Simon's terminal). `drive quit` only detaches.

## E2E suite (Playwright for Electron)

```bash
pnpm --filter desktop e2e            # builds core and the app, then e2e/smoke.spec.ts (about 40 s), e2e/favorites.spec.ts (about 5 s, relaunches its app), e2e/wpe-suggest.spec.ts (about 5 s, its own app) and e2e/screenshots.spec.ts (about 90 s): about 2.5 min; keep new scenes cheap
pnpm --filter desktop e2e:packaged   # release:build:unsigned (dmg, zip, latest-mac.yml, fused ad hoc app), then launches it hidden: fuses, debug switches refused, no CDP
pnpm --filter desktop exec playwright test -c e2e/playwright.config.ts --project smoke -g "import wizard"   # one test (build first)
```

- Not part of `pnpm -r test` (vitest only collects `test/**`). ESLint and typecheck cover `e2e/`.
- `e2e/fixtures.ts`: each spec file gets one app instance on fresh scratch data (worker fixture, removed afterwards). Use `test` and `expect` from there, and call `resetUi(page)` to close sheets and the activity drawer. Sheets that hold work or typing ignore a click outside (T124: only read-only ones, `OUTSIDE_CLICK_CLOSES` in `src/renderer/src/lib/sheet-dismiss.ts`), and Pull/Push ignores Escape past its first screen: close those with `click button Close --exact` (resetUi does).
- On failure, `window.png` and `error-context.md` (which holds an aria snapshot) are written to `<os tmp>/navette-e2e-results/`.
- Write tests against roles and accessible names. Each test sets up the state it needs, so `-g` works.
- Shared helpers (`e2e/lib/*.ts`) also run under plain `node` (type stripping). Use erasable TypeScript only (no parameter properties, enums or namespaces), and keep the `.ts` extension in relative imports.
- Launch only through `launchApp()` / `appEnv()` / `electronBinary()`: they add `NAVETTE_BACKGROUND=1` and use the LSUIElement copy. A packaged build only through `packagedLaunch()` (`e2e/lib/packaged-app.ts`): it also adds `--use-mock-keychain`, so the cookie-encryption fuse never reads or creates "Navette Safe Storage" in the login Keychain (`test/agent-launch.test.ts` enforces it). The last smoke test fails if the app ever showed a window, a Dock icon or became frontmost.

## Screenshot mode (dev only)

`NAVETTE_SCREENSHOT_DIR` makes the unpackaged app stage every scene (`src/main/screenshots.ts` and `src/renderer/src/lib/screenshot.ts`) in light and dark, save PNGs, then quit. It always runs in the background (hidden window, `capturePage()` still works) on demo engines, and refuses the real data dir (exits 2): always set `NAVETTE_DATA_DIR` to a scratch folder.
It brings its own data: the synthetic sites of `src/shared/screenshots.ts` (`SHOT_SITES`, one per role: showcase, not set up, folder taken, needs install, stopped…) are added to the scratch registry when their slug is missing (`src/main/screenshot-fixture.ts`), with the demo states the scenes need, and the demo engines are reset before each theme pass. Any scratch data dir works, empty or a driver session's; no import needed. Without `NAVETTE_LOCAL_DIR`, the import wizard reads a synthetic Local install written into the data dir.

```bash
cd apps/desktop    # build first: pnpm --filter desktop build
NAVETTE_BACKEND=demo NAVETTE_DATA_DIR="$SCRATCHPAD/shots/data" NAVETTE_SCREENSHOT_DIR="$SCRATCHPAD/shots/png" \
  "$(node e2e/agent-electron.ts)" .     # about 2.5 min, 248 PNGs = 124 scenes x light/dark (<theme>-<nn>-<scene>.png)
# or from the sources: same variables, then `pnpm --filter desktop dev`
```

The run ends with `[screenshots] N/M scenes ready` and exits 1 when a scene did not report ready (listed in that line and logged as "did not report ready"; it is still captured as it was). Narrow a run with `NAVETTE_SCREENSHOT_ONLY=runtime-,site` (scene-name prefixes) and `NAVETTE_SCREENSHOT_THEMES=light`.
Guard: `e2e/screenshots.spec.ts` (in `pnpm --filter desktop e2e`) runs the light pass on an empty and on an e2e-seeded scratch dir at once (about 90 s, invisible) and fails unless every scene is ready. A new scene stages its own site and state (pick a `SHOT_SITES` role or add one) and returns true only once that state is on screen.

## Demo switches (error paths without a server)

The demo engines read these from main's `process.env` on each call, so a test flips them with
`navette.app.evaluate(() => { process.env.NAVETTE_DEMO_SYNC = 'step-timeout'; })` and deletes them in a `finally`
(screenshot scenes set theirs in `SCENE_ENV`, `src/main/screenshots.ts`). Each engine's header comment lists its values.

- `NAVETTE_DEMO_SYNC`: `name-collision` (T123, engine T122: a files preview finds names this Mac stores as one file:
  Logo.png / logo.png, a Gravity Forms folder's CV.pdf / cv.pdf and a name whose accent is encoded two ways;
  SYNC_NAME_COLLISION with core's `groups` (each with `kind`), `folders` (never a top-level one) and `resolvable`, so
  the sheet's red panel offers `[data-keep-newest]` and `[data-skip-folder]`; a pull with `collisions: 'keep-newest'`
  previews the newest of each, the others in `files.skipped` and `[data-kept-collisions]` (T127: CV.pdf / cv.pdf have
  the same time, so core's tie line stays among the warnings and that set shows `[data-collision-same-time]`), and its
  run lists them as left out in Activity and Recent Syncs; a Themes-only scope finds a Fonts / fonts folder pair keep-newest can't
  resolve, a push always refuses). The demo keeps each site's ignore list (`sync.ignoreList/ignoreAdd/ignoreRemove`,
  the sheet's "Skipped for this site" under "Always excluded", `[data-ignore-list]`) in memory, honoured by every demo
  preview whatever the scenario and emptied by the demo reset; never a `.navette-ignore` file.
  Also `backup-failed`, `skipped` (core's structured `skipped` list and its warnings),
  `listed-empty`; T109: `step-timeout` (SYNC_STEP_TIMEOUT: the DB bridge never answers on SFTP/FTP with a database step,
  the listing otherwise, the WordPress probe over SSH), `wpe-backup-timeout` (a push to WP Engine stops at its backup
  point) and `bridge-leftovers` (two DB bridges recorded on each SFTP/FTP server: the environment card's orange
  "2 leftover DB bridges on the server: removed at the next connection" line, `[data-bridge-leftovers]`, until a
  preview connects there; `sync.reset()` with the demo reset brings them back), `plan-stale` (the run's preflight finds
  the server's home changed: SYNC_PLAN_STALE, Activity's "Preview Again" reopens the sheet on a new preview; a run
  main refuses as expired, PLAN_EXPIRED, rebuilds the preview in the sheet with a `[data-plan-stale]` note);
  T118: `import-interrupted` (a push with a database step over SSH or WP Engine loses its ssh link once the remote
  import started: core's "Still importing the database on the remote (1 min)…" heartbeat lines and warning, then
  DB_IMPORT_FAILED with `details: { importStarted: true, backup }`; Activity's `[data-job-problem="DB_IMPORT_FAILED"]`
  says the database may be partly imported, core's message names the backup; SFTP/FTP, pulls and files-only pushes
  are unaffected); T125: `slow-plan` (the preview waits 60 s on the server once connected, whatever the demo speed,
  its last log line ending "(demo: slow server)": close the Pull/Push sheet or press Back meanwhile and main cancels
  its `sync.plan` job, which Activity lists as cancelled).
- `NAVETTE_DEMO_SYNC_HOME`: `www` (the server's WordPress answers on the public URL's www alias: "Use https://www.…")
  or `other-site` (another site's WordPress at the root: blocked with a database step; files only, a warning (a push
  to a protected environment is blocked), except T118's rule from engine T116: a push with Delete extraneous files on
  is blocked on any environment,
  `[data-public-url="mismatch"][data-blocks="true"]`, and an unprotected one offers Push Without Deleting,
  `[data-public-url-without-deleting]`, which turns Delete off and previews again; a protected one is blocked either way).
- `NAVETTE_DEMO_FTP`: `self-signed`, `cert-changed`, …; T109: `data-unreachable` (FTP_DATA_UNREACHABLE after the
  login, Test Connection and previews; also any host containing "firewalled").
- `NAVETTE_DEMO_DELETE` (T117): `trash-fails` (Delete Site stops at "Move the site folder to the Trash" after the
  simulated project removal, DELETE_TRASH_FAILED: the sheet says "The site’s database was exported and its DDEV
  project deleted; moving the folder to the Trash failed: …" (`[data-delete-resume]`) with Try Again /
  Remove from Navette; unset it and Try Again resumes from the first export, never exporting again). The record of
  the stopped delete is kept in memory (the demo reset clears it); the real engines keep it in
  `<dataDir>/delete-progress/<siteId>.json`.
- `NAVETTE_DEMO_DB` (T147): `import-fails` (Import Database… stops on an SQL error once part of the file is in; the
  snapshot taken first is restored: DB_IMPORT_RESTORED, Activity's `[data-job-problem="DB_IMPORT_RESTORED"]`) or
  `restore-fails` (restoring fails too: DB_RESTORE_FAILED, naming the snapshot and `ddev snapshot restore`). The demo
  export writes no file, and it never runs DDEV. T173: with either backend, main checks the chosen file first (step
  "Check <file>", before the start and the snapshot): a file gone since, or a `.sql.gz` that isn't gzip, fails there
  with DB_FILE_INVALID ("… so nothing was imported: <site>’s database was not touched", Activity's
  `[data-job-problem="DB_FILE_INVALID"]`), no snapshot, nothing restored. T179: once the snapshot is taken, step
  "Check <file> again" reads a `.sql.gz` through gunzip (a plain `.sql`: still there and readable): one cut short behind a
  good gzip header, or a file removed meanwhile, fails there with DB_FILE_INVALID too; the snapshot is kept, not restored. Give the panel script a real gzip file for a
  `.sql.gz` import that should go on. A choice id is spent on the first `database.import` call.
- `NAVETTE_DEMO_BACKUPS` (T142, read on each `backups.list`): `snapshots-unreachable` (the site's snapshots cannot be
  listed, core's SITE_ROOT_MISSING: the sheet's `[data-snapshots-note]`, the history's snapshots Unknown without a size,
  the user's own not listed) or `none` (no backups: the empty state).
- `NAVETTE_DEMO_HEALTH` (T148): a comma list of what this Mac lacks, read on each health check (`ddev-missing`,
  `docker-missing`, `docker-stopped`, `mkcert-missing`, `ca-untrusted`, checks that didn't finish `docker-check-timeout`
  and `mkcert-check-failed`, and `homebrew-missing` for the brew commands; unset: all green), each problem with engine's
  `code` and core's wording. As on a real Mac, `ddev-missing`, `docker-missing` and `docker-stopped` make the status list
  fail like `ddev list`: every site's state is then unknown, and the window still loads. With sites, the main window
  shows the banner above the site (`[data-prerequisite-banner]`, region "Prerequisites", one
  `[data-health-problem="<code>"]` each; `[data-health-detail]` is CHECK_FAILED's reason, `[data-tool-download]` the Get
  Docker Desktop / brew.sh links, recorded in `__navetteOpens` by a background launch); with none, the empty state's
  checklist while something needs attention, gone when all is green (region "Before you start",
  `[data-prerequisite="ddev|docker|https|ssh"][data-status]`; the SSH key, from `NAVETTE_DEMO_SSH_IDENTITY`, is `ok` or
  `optional`, never a problem). Main keeps a health answer about 2 s: after flipping it, ask again (`drive ipc
  runtime.health`, Check Again, or the window's focus while a problem shows) and the change reaches the window as a
  `runtime-health` event.
  Never click Copy in a test: it writes the real clipboard.
- `NAVETTE_DEMO_SFTP`, `NAVETTE_DEMO_OP`, `NAVETTE_DEMO_SSH_IDENTITY`, `NAVETTE_DEMO_DEPLOY`, `NAVETTE_DEMO_ADMIN_LOGIN`:
  see `src/main/service/demo/*.ts`.

Previews are saved job logs too (T109, kind `sync.plan`, file `…-<slug>-preview-<job id>.log`, the newest 50 kept
apart from the 200): a failed one is in Activity with Show Log, a succeeded one is saved but not listed under Earlier.
A preview stopped from its sheet (T125: `sync.cancelPlan(previewId)`, the id the sheet sent with `sync.plan`) is listed
in Activity as cancelled while main keeps the job.

## Gotchas

- **Agent launches never copy `~/.navette`.** Core's transports keep their files (pins, DB bridge records, FTP times)
  in the data dir; only a launch Simon makes on the default data dir migrates his `~/.navette` files once
  (`migratesTransportFilesFromHome`, `src/main/launch-mode.ts`): background, e2e and screenshot launches, and any
  launch with `NAVETTE_DATA_DIR` set, never do.

- **Rebuild after changes.** The driver and e2e run `dist/`, not the sources: `pnpm --filter desktop build`.
- **Native menu shortcuts don't fire from `press`:** ⌘K, ⌘J and ⌘, belong to the app menu. Click the buttons instead ("Activity (⌘J)", "Settings (⌘,)").
- **The renderer CSP forbids eval.** In Playwright code, pass functions to `page.evaluate` and `waitForFunction`, never strings.
- **Dev-only surface.** `window.__navetteDebug` is installed only when `AppInfo.isDev` (`!app.isPackaged`). The CDP switch is gated in `src/main/debug.ts` (unit test: `test/debug.test.ts`; packaged check: `e2e/packaged.spec.ts`).
- **Nothing to see on screen**, by design: no window, no Dock or menu-bar icon. Use `snapshot`, `state` and `screenshot`. Always `drive quit` (a background app has no icon to quit from).
- Native file dialogs never open in background mode: **Choose…** buttons behave as if you cancelled. Export Database… and
  Import Database… (T147) answer from main's script instead, cancelled when it is empty: push an absolute path with
  `navette.app.evaluate((_e, file) => { globalThis.__navetteFilePanels.answers.push(file); }, file)` (a scratch file;
  `asked` lists the panels shown). Screenshot scenes set theirs in `SCENE_PANELS`, `src/main/screenshots.ts`.
- The repo path contains a space: quote it. Local is still in use, so never touch Local or its sites (ports 80, 443 and 10000+).

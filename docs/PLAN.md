# Navette: local WordPress runtime + push/pull (Local replacement)

Working name: **Navette** (French for "shuttle"). Rename any time.

## Goals

1. Run WordPress sites locally (multiple PHP / MySQL versions, HTTPS, mail catcher), without Local.
2. Push / pull **files and/or database** between local and remote environments:
   - **WP Engine** (SSH Gateway: rsync + WP-CLI; optional WP Engine API for backups & cache purge)
   - **Generic SSH hosts** with WP-CLI (Kinsta, Cloudways, VPS…)
   - **SFTP-only hosts** (no shell): files over SFTP, DB through a temporary secured PHP bridge
   - **Git deploy** of code via the WP Engine GitHub Action (push branch → Action deploys; app shows run status via `gh`)
3. Desktop app (macOS, Apple Silicon first) with a site list, start/stop, push/pull dialogs, live logs, backups.
4. Import the existing Local sites (22 in `~/Library/Application Support/Local/sites.json`, 13 linked to WP Engine), **in place**, without breaking Local during the transition.

Non-goals (for now): Windows/Linux builds, multisite-specific tooling beyond what WP-CLI does, Flywheel hosting.

## Architecture

```
apps/desktop (Electron + React + Vite + Tailwind)
   │  IPC (typed, preload bridge, no nodeIntegration in renderer)
packages/core (pure Node/TypeScript, no Electron imports)
   ├─ registry     sites + environments, persisted JSON in ~/Library/Application Support/Navette/
   ├─ importers    Local (sites.json + connect-events-*.json)
   ├─ runtime      RuntimeProvider interface → DdevRuntime (Docker Desktop / OrbStack)
   ├─ transports   SshTransport (rsync + remote wp-cli) · SftpTransport (+ PHP DB bridge) · GitDeploy
   ├─ sync         plan → (dry run preview) → backup → execute → verify; search-replace; ignore rules
   ├─ secrets      macOS Keychain via `security` CLI (SFTP passwords, WPE API creds)
   └─ jobs/logs    every operation = a Job with streamed log lines + final status
packages/cli (`navette`): thin CLI over core: for scripting, testing and Claude Code
test/remotes   docker-compose fake hosts (ssh+wp-cli, sftp-only+php) for e2e tests: never test against real sites
```

### Runtime decision: DDEV on Docker (behind an interface)

- DDEV is mature, open source, built for exactly this (WordPress, per-site PHP/DB versions, mkcert HTTPS, Mailpit, `ddev wp`, DB snapshots, Mutagen for Mac file performance). Rebuilding a PHP/MySQL/nginx orchestrator ourselves is where Local's bugs come from; we reuse instead.
- Hidden behind `RuntimeProvider` so a native provider (static PHP-FPM + Caddy + MariaDB binaries, Herd-style) can be added later if Docker overhead is a problem.
- Sites stay in the Local layout: `~/LocalSites/<slug>/app/public` = docroot; DDEV config at `~/LocalSites/<slug>/.ddev/`. Existing `.wpe-push-ignore` / `.wpe-pull-ignore` keep working.
- **Coexistence with Local:** Local's router holds ports 80/443. Until Local is retired, the DDEV router uses **8080/8443** (`ddev config global --router-http-port=8080 --router-https-port=8443`). Never stop or modify Local's processes/data.

### Data model (core)

```ts
type Site = {
  id: string; slug: string; name: string;
  root: string;            // ~/LocalSites/<slug>
  docroot: string;         // root + '/app/public'
  localUrl: string;        // https://<slug>.ddev.site:8443 during coexistence
  runtime: { provider: 'ddev'; php: string; database: { type: 'mysql'|'mariadb'; version: string }; webserver: 'nginx-fpm'|'apache-fpm' };
  environments: Environment[];
  importedFrom?: { tool: 'local'; localSiteId: string };
};

type Environment = {
  id: string; name: string;            // 'production' | 'staging' | 'development' | custom
  url: string;                         // https://example.com (for search-replace)
  host:
    | { type: 'wpengine'; install: string; wpeSiteId?: string }   // SSH: <install>@<install>.ssh.wpengine.net, root /sites/<install>
    | { type: 'ssh'; host: string; port?: number; user: string; root: string; wpCliPath?: string }
    | { type: 'sftp'; host: string; port?: number; user: string; root: string; secretRef: string; publicUrl: string };
  codeDeploy?: { method: 'git'; repo: string; branch: string };  // WPE GitHub Action; files push then excludes code paths
  protected?: boolean;                 // production defaults to true → push requires typed confirmation
};

type SyncRequest = {
  siteId: string; envId: string; direction: 'pull' | 'push';
  files?: { paths: string[] /* relative to docroot; [] = whole site */; delete?: boolean };
  db?: { mode: 'full' } | { mode: 'tables'; include?: string[]; exclude?: string[] };
  dryRun?: boolean;
};
```

### Sync rules (safety first)

- **Plan before act:** every sync builds a plan (rsync `--dry-run --itemize-changes`, or SFTP manifest diff; DB table list + sizes). The desktop app shows it before executing.
- **Always back up the destination first:** pull → local DB snapshot (+ tar of affected paths if `delete`); push → remote DB dump downloaded locally to `backups/<site>/<ts>-<env>-pre-push.sql.gz` (+ WPE API backup point when credentials exist). A destination file that cannot be backed up stops the sync before any write (`SYNC_BACKUP_FAILED`, naming the file).
- **Apply only the preview:** the apply deletes or overwrites only paths the previewed plan has (and the backup therefore holds); its own fresh listing may differ, so anything extra (a new deletion, a planned add that now exists) is skipped and listed as a warning in the job and the history entry. The backup is made from the same list (previewed changes the refreshed comparison still has); what the refresh leaves out is listed too. SFTP/FTP: their own fresh listing, restricted to the plan. SSH/WP Engine: each planned path is checked again on both sides right before acting (local lstat, a remote helper over `wp eval-file - --skip-wordpress`), deletions come from the explicit list (local fs calls, or that helper: never `rsync --delete`), writes go through `rsync --files-from` (adds with `--ignore-existing`), never through a parent folder that is a symlink. A pull that deletes the local files of a folder the server listed empty names that folder in the preview.
- **Local name rules:** the local volume's case/Unicode-normalization sensitivity is detected (never assumed) without writing in the docroot: existing names looked up case-swapped / in NFD, else a probe file next to the docroot. On an insensitive disk (APFS default) SFTP/FTP compare names on NFC + lower-case keys: a server/local pair that is one local file is updated in place (never added then deleted), and server names that would merge into one local file refuse the sync before any write (`SYNC_NAME_COLLISION`). SSH/WP Engine pulls get the same rules from rsync's full listing (`-ii`): a local entry whose folded name the server has is never deleted (rsync writes the server file in place, the local spelling stays), and the preview shows the local spelling. SSH/WP Engine pushes (decision, T69 review): remote hosts are Linux (case-sensitive), so local names never collide there, but the APFS source cannot represent two remote names that fold together: a push whose plan touches such a remote pair refuses with `SYNC_NAME_COLLISION` before any write (only the remote folders along the plan's paths are listed); a pair the plan does not touch is left alone.
- **Protected environments** (production by default): push requires typing the install/site name.
- **Plain FTP** (decision T120): only when the environment's FTP host explicitly opts in (`security: 'plain'` + `allowInsecureFtp: true`), then on any environment, protected ones included (some hosts' firewalls block the passive ports under FTPS). Never silent: every plan, sync and Test Connection job logs one WARN line, and plans, results, history entries and connection tests carry `securityWarnings` (`PLAIN_FTP`). Protection is unchanged (typed confirmation, backups; plain-HTTP public URLs still refused). Never an automatic downgrade: nothing retries an FTPS failure without TLS; an unreachable FTPS data port only hints that plain FTP is possible (`FTP_DATA_UNREACHABLE` details `hint: 'plain-ftp-possible'`), for the user to choose.
- **DB search-replace** is done **locally on a scratch DB** before push (so the remote needs no WP-CLI: required for SFTP-only hosts) and locally after pull. Uses `wp search-replace` (serialization-safe), covering `https://`, `http://`, protocol-relative and JSON-escaped (`https:\/\/`) forms.
- **Default excludes:** `wp-config.php`, `.git`, `node_modules`, `.ddev`, `wp-content/cache`, `wp-content/upgrade`, `object-cache.php`, `advanced-cache.php`, WP Engine system files (`wp-content/mu-plugins/wpengine-common/`, `mu-plugin.php`, `slt-force-strong-passwords.php`, `wpe-*`, `_wpeprivate`), plus `.wpe-push-ignore` / `.wpe-pull-ignore` / `.navette-ignore` contents.
- After push: flush caches (`wp cache flush`; WP Engine: `wp page-cache flush` if available, or API purge).
- rsync: prefer Homebrew rsync 3.x if installed; macOS ships `openrsync` (protocol 29) which lacks some flags: detect and adapt.

### WP Engine specifics

- SSH Gateway: `ssh <install>@<install>.ssh.wpengine.net`, site root `/sites/<install>`, key-based auth (user's existing SSH agent/keys; we never copy keys).
- Local's `hostConnections[].remoteSiteId` is a WPE *site* id; install names per env come from the WP Engine API (`GET /v1/sites/{id}` with API user/password) or from `connect-events-*.json` (`remoteInstallName`), else the user types them.
- GitHub Action deploy (`wpengine/github-action-wpe-site-deploy`) is set up per repo with the existing `wpe-github-deploy` skill; Navette triggers it by pushing the env's branch and polls `gh run list`.

### SFTP-only hosts: DB bridge

Temporary PHP file uploaded to the docroot with a random 32-char name. It requires an HMAC-signed request (shared secret generated per session), expires after 15 min, streams a gzip SQL export or accepts an import in chunks, and deletes itself at the end (plus the client deletes it over SFTP in a `finally`). It reads DB credentials from `wp-config.php`. Files: manifest diff (size + mtime + optional hash) → upload/download changed files.

## Phases & done criteria

**Phase 1: Foundation** (in progress)
- 1a. Monorepo (pnpm workspaces, TypeScript strict, vitest, eslint), core types above, registry (JSON persistence, atomic writes), Local importer (read-only), CLI skeleton.
  Done: `pnpm -r build && pnpm -r test` green; `navette import local --dry-run` lists all Local sites with envs/install names; zero writes under `~/Library/Application Support/Local` or site folders.
- 1b. `test/remotes`: docker-compose fake hosts: `ssh-wp` (sshd + rsync + php + wp-cli + mariadb + WordPress seeded) and `sftp-wp` (chrooted SFTP user + php web server + mariadb + WordPress). Done: `docker compose up` → both WP sites answer over HTTP; ssh/sftp login with generated test key/password works.
- 1c. DDEV spike on a **copy** of one Local site (never the real folder), router on 8080/8443. Done: written report `docs/spikes/ddev.md` (install steps, timing, performance, gotchas, exact commands for import).

**Phase 2: Engines**: DdevRuntime provider (create/import/start/stop/delete/open/db snapshot); SshTransport + sync engine (files + DB, both directions, dry-run, backups, search-replace). E2E against `test/remotes/ssh-wp`.

**Phase 3: Desktop app**: Electron shell, site list (status, PHP, URLs, linked envs), start/stop, open site / admin / Adminer / Mailpit, push/pull dialog with plan preview, job log drawer, backups list, settings (paths, ports, keys, WPE API creds), menu-bar item.

**Phase 4: More transports**: SftpTransport + PHP bridge (e2e against `sftp-wp`); Git deploy (GH Action) with run status; WP Engine API (install list, backup points, cache purge).

**Phase 5: Migration & polish**: import wizard (per site: in place, DB from Local's running MySQL or fresh pull from WPE), first real pull on a non-production WPE env **with Simon present**, packaging (`.app`, auto-launch), retire Local.

## User to-dos (Simon)

- Start Docker Desktop when we reach runtime work (or switch to OrbStack for speed).
- `mkcert -install` once (needs your password) for trusted local HTTPS.
- WP Engine API credentials (User Portal → API Access) if we want automatic install mapping / backup points / purges.
- Confirm your SSH key is registered in WP Engine (User Portal → SSH Keys).

# Navette

Navette is a macOS app that replaces [Local](https://localwp.com) for WordPress work. It runs sites locally with
[DDEV](https://ddev.com) on Docker, and pushes and pulls files and databases between those sites and their servers:
WP Engine, generic SSH hosts with WP-CLI, SFTP-only hosts and FTP hosts. It can also hand theme deploys to GitHub
Actions. It comes as an Electron desktop app and a `navette` command line tool over the same core library.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/site-overview-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/site-overview-light.png">
  <img alt="Navette's site view: a running site with its WP Engine production, staging and development environments, overview and recent syncs" src="docs/screenshots/site-overview-light.png">
</picture>

**Status: early (0.1.0), macOS only.** Navette is in active development and used day to day by its author on
Apple silicon. Signed and notarized builds are published on
[GitHub Releases](https://github.com/tomtom-design/navette/releases), and the app keeps itself up to date (see
[Packaged app](#packaged-app)); you can also build it from source. Expect rough edges and changes without
notice. The screenshots in this README come from the app's demo backend and synthetic sites (the orange
"Demo: nothing is real" badge).

- [Features](#features)
- [Requirements](#requirements)
- [Build and run from source](#build-and-run-from-source)
- [Command line](#command-line)
- [Architecture](#architecture)
- [How it's built](#how-its-built)
- [Development](#development)
- [Safety](#safety)
- [License](#license)

## Features

### Site overview

Each site has one page: its local URL and runtime (PHP, database, web server), buttons for the site, WP Admin,
Mailpit (the mail catcher), the database, Finder and your editor, the active theme, its environments with Pull
and Push, and its recent syncs. Sites run in DDEV, so several PHP and database versions can run side by side.
The image above is this view.

### Import from Local, then set up in Navette

![Import from Local: the wizard lists Local's sites with their PHP, database and WP Engine environments](docs/screenshots/import-from-local.png)

Import from Local reads Local's site list (`~/Library/Application Support/Local/sites.json`) and adds the sites
to Navette with their WP Engine environments. It only reads Local's data and writes only to Navette's registry.
WP Engine install names come from Local's logs or, later, from the WP Engine API.

![Set Up in Navette: copy plan from Local's folder (read only) to the sites folder, with the database source](docs/screenshots/set-up-in-navette.png)

Set Up in Navette then copies one site into your sites folder (an APFS clone when possible) and runs the copy in
DDEV. The database is extracted read-only from Local: from Local's running MySQL, from its data folder with a
throwaway server, or from an SQL dump. Local's folder is left untouched as a frozen backup, so Local keeps
working during the move.

### Push and pull, preview first

![Push preview to a protected production environment: new and changed files, database tables, backups, and a typed confirmation](docs/screenshots/push-preview.png)

Every pull and push starts with a plan: new and changed files, database tables, and what will be replaced.
Nothing runs until you confirm it.

- The destination is backed up first. Before a push, the remote database and the remote files the push will
  overwrite or delete are downloaded into Navette's backups folder; with the WP Engine API set up, a WP Engine
  backup point is created too, and caches are purged after the push.
- Protected environments (production by default) need a typed confirmation: the WP Engine install name or the
  site slug.
- Database URLs are rewritten with search-replace on a copy of the database, never on the source.

You can sync files, the database, or both, limit files to some paths, and include or skip tables.

### Environments: WP Engine, SSH, SFTP and FTP

![Edit Environment: host type (WP Engine, SSH + WP-CLI, SFTP only), install name, SSH identity, site URL, protection and code deploy](docs/screenshots/environment-edit.png)

A site can have several environments (production, staging, development, or others), each on one of four host
types:

- **WP Engine**: rsync and WP-CLI over WP Engine's SSH gateway, using the install name.
- **SSH + WP-CLI**: any host where you have a shell and WP-CLI (host, user, WordPress root).
- **SFTP only**: hosts with no shell. Files go over SFTP and the database through a temporary PHP bridge that
  Navette uploads and removes. The password is kept as a 1Password reference or in the macOS Keychain.
- **FTP**: hosts that offer only FTP. The connection is encrypted with FTPS by default (explicit, or implicit,
  usually on port 990); plain FTP is used only when you allow it explicitly for that environment (protected ones
  included), and every preview, sync and connection test then warns that the password and files travel
  unencrypted. Navette never falls back from FTPS to plain FTP by itself. Files go over FTP and the database
  through the same temporary PHP bridge as SFTP. The password is kept as a 1Password reference or in the macOS
  Keychain.

![Add Environment with the FTP host type: FTPS (TLS) chosen by default over FTPS implicit and plain FTP, then user, WordPress root, public URL and a 1Password password reference](docs/screenshots/ftp-environment.png)

For SFTP and FTP, Test Connection checks the login and whether the folder looks like WordPress, without changing
anything on the server. Over FTP it also checks the encryption and the server's certificate. A certificate that no
authority on your Mac vouches for (a self-signed one, say) can be trusted once you have checked its fingerprint with
your host; if it changes later, Navette stops and shows the certificate it trusted and the new one before you decide.

![Add Environment with Find on WP Engine open: this site's WP Engine installs first, those already added greyed out, the best match for the development environment, then the other installs](docs/screenshots/find-on-wp-engine.png)

With the WP Engine API set up, "Find on WP Engine" in Add Environment and Edit Environment searches your
installs by name or domain, lists the installs of this site's WP Engine site first and suggests the best match.
Picking one fills in the install name, and the environment name and site URL when they are still empty.

### Theme deploys with GitHub Actions

![Deploy Theme to Production: commits to deploy, the GitHub repository and branch, and a typed confirmation](docs/screenshots/deploy-preview.png)

If a theme (or plugin, or the whole site) is deployed by the WP Engine GitHub Action
(`wpengine/github-action-wpe-site-deploy`), Navette finds the workflow and the branch for each environment. Deploy
Theme pushes that branch to GitHub (fast-forward only) and follows the Actions run. That code is then left out of
file pushes, so the two never overwrite each other.

![Recent Syncs: pushes, Navette deploys and redeploys, and deploys started on GitHub, with links to their runs](docs/screenshots/recent-syncs.png)

When there is nothing new to push, Redeploy starts the deploy workflow again on the branch as it is on GitHub
(`workflow_dispatch`). Recent Syncs lists pulls, pushes and deploys, including Actions runs that someone else
started, each with a link to its run. This needs the GitHub CLI (`gh`), signed in.

### New site

![New Site from an environment: a local copy of a WP Engine install, with runtime choices and the steps it will run](docs/screenshots/new-site.png)

New Site creates a blank WordPress site, or a local copy of an existing environment (a WP Engine install or an
SSH host): it creates the folders, configures and starts DDEV, pulls the files and database, and checks the home
page.

### Runtime changes

![Change Database: from MySQL 8.0 to MariaDB 11.8, with a database snapshot first and the steps listed](docs/screenshots/runtime-database.png)

Change a site's PHP version and web server, its database server and version, or its local URL. The versions on
offer are the ones your DDEV supports. A database snapshot is taken first; if the change fails, Restore Previous
Setup puts the site back as it was.

### Settings: WP Engine API and SSH identity

![Settings, Hosting: WP Engine API credentials as 1Password references, connected](docs/screenshots/settings-wpe-api.png)

The WP Engine API is optional. It finds install names, creates a backup point before each push and purges caches
after it. Navette stores only references: 1Password secret references (`op://…`), or a Keychain item it creates
from a password you type once.

![Settings, Connections: Navette's own SSH key for WP Engine, its fingerprint and the 1Password SSH agent socket](docs/screenshots/settings-ssh-identity.png)

For WP Engine, Navette connects with its own SSH key, kept in 1Password and offered by 1Password's SSH agent.
Navette reads only the public key and never copies a private key. Generic SSH hosts use your own `~/.ssh/config`
and agent by default; each environment can switch.

### Activity

![Activity drawer: a running pull with its steps (preflight, file list, backup, transfer), progress and live log](docs/screenshots/activity.png)

Every long operation (start, stop, setup, pull, push, deploy) runs as a job with steps, progress and a live log.
The Activity drawer (⌘J) lists them; you can copy a log or cancel a running job. Operations on the same site
never overlap.

### Quick Open

![Quick Open: typing "sport" lists matching sites and commands with their shortcuts](docs/screenshots/quick-open.png)

⌘K opens Quick Open: jump to a site, or start, stop, pull, push and open sites from the keyboard.

### About

![About Navette: the app icon, version, a one-line description, MIT License and a link to tom & tom](docs/screenshots/about.png)

About Navette, in the app menu or at the bottom of Settings, shows the version and the license (MIT), with a link
to tom & tom, who make Navette.

## Requirements

- macOS 12 or later. The packaged app is built for Apple silicon (arm64) only.
- [Docker Desktop](https://www.docker.com/products/docker-desktop/), running.
- [DDEV](https://ddev.com) 1.25 or later, for example `brew install ddev/ddev/ddev`, and its local HTTPS
  certificate authority (`mkcert -install`, see DDEV's install guide).
- Node.js 24 or later and pnpm 11 (the version is pinned in `package.json`; `corepack enable` picks it up).
- Optional: the [GitHub CLI](https://cli.github.com) (`gh`, signed in) for theme deploys and Actions runs.
- Optional: [1Password](https://1password.com) with its CLI (`op`) and SSH agent, for WP Engine API references
  and Navette's WP Engine SSH key. The macOS Keychain works for the API password too.

If Local is still running, it holds ports 80 and 443. Move DDEV's router to other ports so both can run:

```bash
ddev config global --router-http-port=8080 --router-https-port=8443
```

`navette health` checks DDEV, Docker, the router ports and the mkcert CA.

## Build and run from source

```bash
git clone https://github.com/tomtom-design/navette.git
cd navette
pnpm install
pnpm -r build
```

Start the desktop app in development mode:

```bash
pnpm --filter desktop dev
```

This uses the real backend (DDEV, real syncs) and your real Navette data in
`~/Library/Application Support/Navette`. To look around without touching anything, use the demo backend
(start/stop, setup, sync, deploys and the WP Engine API are simulated; Docker, DDEV and servers are never
touched) and a scratch data folder:

```bash
NAVETTE_BACKEND=demo NAVETTE_DATA_DIR="$HOME/navette-demo" pnpm --filter desktop dev
```

The demo backend still reads Local's data (read-only) when you import from Local.

### Packaged app

Download `Navette-<version>-mac-apple-silicon.dmg` from the latest
[GitHub Release](https://github.com/tomtom-design/navette/releases), open it and drag Navette to Applications.
Release builds are signed with a Developer ID and notarized by Apple, so they open without a Gatekeeper warning.

Navette then updates itself from the same releases: it checks shortly after launch and every 6 hours, downloads a
new version in the background and installs it when you quit, or right away with **Restart to Update** (in the
sidebar and the app menu; it waits while a sync, deploy, setup or runtime job is running). Turn off **Check for
updates automatically** in Settings › General, check by hand with **Navette › Check for Updates…**, and see the
current version and the last check there too. Development builds, demo mode and background launches never check.

To build the app yourself instead:

```bash
pnpm --filter desktop package
open apps/desktop/release/mac-arm64/Navette.app
```

A build of your own is only ad-hoc signed (no Developer ID, not notarized) and does not update itself. It opens
normally on the Mac that built it; a copy moved to another Mac is blocked by Gatekeeper until you allow it in
System Settings > Privacy & Security.

## Command line

After `pnpm -r build`, the CLI is `packages/cli/dist/bin.js`. From the repository root:

```bash
alias navette="node \"$PWD/packages/cli/dist/bin.js\""
navette --help
```

It uses the same data as the app (`--data-dir <dir>` or `NAVETTE_DATA_DIR` to point it elsewhere). Some examples,
with the slug of a site in Navette's registry:

```bash
navette health                                  # DDEV, Docker, router ports, mkcert CA
navette import local --dry-run                  # show what would be imported from Local, write nothing
navette import local                            # import (reads Local's data, writes only the registry)
navette sites list
navette status --all                            # runtime status of every Navette project known to DDEV
navette start atelier-nord
navette wp-admin atelier-nord                   # log into WP Admin (single-use link, 60 s; --user <login>, --print, --list-users)
navette updates atelier-nord                    # core/plugin/theme updates, local + each environment (read-only; --all, --json, --cached)
navette templates add starter.json              # a site template: theme boilerplate repo, replacements, commands
navette new "Atelier Sud" --admin-user admin --admin-email admin@example.com --template starter

navette env test atelier-nord staging                            # connection test (SSH, WP Engine, SFTP, FTP): read-only, exit 1 on a problem
navette env test atelier-nord production --json                  # host key, root, WordPress, WP-CLI (SSH / WP Engine) as JSON
navette pull atelier-nord staging --db --dry-run                 # plan only
navette pull atelier-nord staging --files wp-content/uploads     # only these paths
navette push atelier-nord staging --files --db
navette push atelier-nord production --db --confirm ateliernord  # protected: typed confirmation
navette sync history atelier-nord --limit 5                      # with each sync's backup paths / snapshot names
navette backups list atelier-nord                                # local backups (pre-pull/pre-push files and dumps, Navette's DB snapshots), sizes, total
navette backups list --all                                       # backups and total size per site, removed sites' folders too
navette db snapshots atelier-nord                                # every local DB snapshot, read from disk (the site may be stopped)
navette backups restore atelier-nord <sync-id> --dry-run         # undo a pull locally: its DB snapshot + files archive, files it added removed
navette backups restore atelier-nord <sync-id> --yes             # backs up the current state first (prints how to undo the restore)
navette backups restore atelier-nord <push-id> --remote --dry-run # undo a push on its environment: pre-push dump + files back, files it added removed
navette backups restore atelier-nord <push-id> --remote --confirm ateliernord  # protected: typed confirmation; the remote is backed up first
navette db restore atelier-nord <snapshot>                       # any named snapshot, after a pre-restore snapshot
navette backups prune atelier-nord --keep 5 --older-than 30 --dry-run   # what retention would delete (verified backups only, newest of each kind kept)
navette backups prune --all --keep 3 --yes                       # every site, removed sites' leftover folders too
navette backups delete atelier-nord <backup>                     # one backup (--unverified for a name-only one)

navette deploy detect atelier-nord                   # GitHub Action deploys found in the site's git checkouts
navette deploy atelier-nord staging --dry-run        # what would be pushed to GitHub
navette deploy atelier-nord production --yes-phrase ateliernord
navette deploy atelier-nord production --redeploy --yes-phrase ateliernord   # nothing new: run the workflow again
navette deploy runs atelier-nord production --limit 5
```

`pull` and `push` take `--files [paths...]`, `--db`, `--tables <list>`, `--exclude-tables <list>`, `--delete`,
`--dry-run`, `-y/--yes`, `--confirm <phrase>` and `--json`. Without `--yes`, they show the plan and ask before
running. For a protected environment they ask you to type the install name or site slug, or take it from
`--confirm` (required with `--yes` or when the terminal is not interactive).

<details>
<summary>All commands (<code>navette --help</code>)</summary>

```text
Commands:
  sites                          Manage Navette sites
  import                         Import sites from other tools
  health [options]               Check DDEV, Docker, router ports and the mkcert
                                 CA
  start <slug>                   Start a site's DDEV project
  restart <slug>                 Restart a site's DDEV project
  stop <slug>                    Stop a site's DDEV project
  status [options] [slug]        Runtime status of one site, or of every site
                                 with --all
  wp <slug> [args...]            Run WP-CLI in the site container: navette wp
                                 <slug> -- option get home
  db                             Database operations on the local (DDEV) copy of
                                 a site
  runtime [options] [slug]       Change a set-up site's PHP version (+ web
                                 server), database or local hostname: snapshot
                                 first, then reconfigure, restart and verify
  adopt [options] <slug>         Run a Local-imported site in DDEV: copy Local's
                                 database (read-only) and its app/ folder into
                                 the sites root, start, rewrite URLs, verify
  wp-admin [options] <slug>      Log into a running local site's WP Admin with a
                                 single-use link (valid 60 s), opened in the
                                 default browser
  updates [options] [slug]       Report available WordPress core, plugin and
                                 theme updates, local and on each environment
                                 (read-only: never updates anything)
  new [options] <name>           Create a site in DDEV: blank WordPress
                                 (--admin-user/--admin-email; password from
                                 NAVETTE_ADMIN_PASSWORD or a prompt), or a clone
                                 of an environment (--from-env / --from-wpe /
                                 --from-ssh: full pull of files + database)
  templates                      Site templates: a theme boilerplate git
                                 repository applied by "navette new <name>
                                 --template <id>"
  pull [options] <slug> <env>    Pull files and/or database from an environment
                                 into the local site
  push [options] <slug> <env>    Push files and/or database from the local site
                                 to an environment
  sync                           Sync history
  backups                        Local backups of pushes and pulls (Navette's
                                 backups folder) and Navette's database
                                 snapshots
  env                            A site's environments (remote hosts): env test
                                 <slug> <env> tests the connection (read-only)
  ssh                            Navette's SSH identity (WP Engine hosts use
                                 Navette's own key)
  wpe                            WP Engine API (credentials from
                                 NAVETTE_WPE_API_USER /
                                 NAVETTE_WPE_API_PASSWORD)
  deploy [options] <slug> <env>  Deploy code to a git-deployed environment: push
                                 its branch to GitHub (fast-forward only) and
                                 follow the GitHub Actions run
  help [command]                 display help for command
```

Every command has its own `--help`, for example `navette import local --help` or `navette deploy runs --help`.

</details>

## Architecture

A pnpm monorepo, TypeScript (strict, ESM) throughout:

- **`packages/core`**: the engine, plain Node with no Electron imports. Zod schemas as the source of truth for
  its types, the site registry, jobs (streamed, serializable events), the Local
  importer, the runtime (`runtime/types.ts` contract, DDEV implementation), transports (SSH with rsync and WP-CLI,
  SFTP and FTP with the PHP database bridge), sync (plan, backup, execute, verify, search-replace), GitHub Action
  deploys, the WP Engine API and secrets (1Password, Keychain). External commands are spawned with arguments, never
  through a shell.
- **`packages/cli`**: the `navette` command, a thin layer over core for scripting and tests.
- **`apps/desktop`**: Electron, electron-vite, React and Tailwind. The main process hosts the service over core;
  the renderer reaches it only through a typed preload bridge, and every IPC payload is validated.
- **`test/remotes`**: Docker Compose fake hosts for end-to-end tests (`ssh-wp` emulates WP Engine's SSH gateway,
  `sftp-wp` is an SFTP-only host, `ftp-wp` an FTPS host, `local-wp` stands in for a local site). See
  [test/remotes/README.md](test/remotes/README.md).

Design notes: [docs/PLAN.md](docs/PLAN.md). DDEV findings: [docs/spikes/ddev.md](docs/spikes/ddev.md).

## How it's built

Navette is developed by Claude Code sessions coordinated with
[agent-teams](https://github.com/benoitdelorme/agent-teams) by Benoît Delorme: a manager team plus an engine team and
a desktop team, working from tickets. The configuration lives in [`.teams/`](.teams) in this repository:
`teams.json` (the teams and their models) and `prompts/` (each team's role). Tickets and run state stay out of git.

## Development

The quality gate, which must be green before a change is done:

```bash
pnpm -r build && pnpm -r test && pnpm lint && pnpm typecheck && pnpm privacy
```

`pnpm privacy` checks every tracked file against a private list of tokens (`.privacy-tokens`, gitignored) and
prints only file and line numbers. It is skipped when the list is missing.

End-to-end tests of the engine run against the fake hosts in `test/remotes` (Docker Desktop running; some also need DDEV), never
against real servers:

```bash
test/remotes/reset.sh && test/remotes/smoke.sh   # fresh fake remotes, then a self-test
NAVETTE_E2E=1 pnpm --filter @navette/core test
```

Desktop end-to-end tests (Playwright for Electron) build the app and drive it on scratch data with the demo
backend. The app runs invisibly: no window on screen, no Dock icon, no focus change.

```bash
pnpm --filter desktop e2e            # smoke tests and every screenshot scene
pnpm --filter desktop e2e:packaged   # builds the unsigned release, then checks it: fuses, no debugging port, invisible start
```

Release builds go to `apps/desktop/release/`: `Navette-<version>-mac-apple-silicon.dmg` and `.zip`, their `.blockmap` files,
`latest-mac.yml` and `mac-arm64/Navette.app`. Every packaged build has the same Electron fuses (no running as
Node, no `NODE_OPTIONS`, no inspector, app code only from an integrity-checked `app.asar`, encrypted cookies) and
refuses remote debugging switches.

```bash
pnpm --filter desktop release:build:unsigned   # ad-hoc signed, not notarized, no Keychain access: agents, CI, dry runs
pnpm --filter desktop release:build            # Developer ID signed, hardened runtime, notarized and stapled
pnpm --filter desktop fuses:check apps/desktop/release/mac-arm64/Navette.app   # reads the fuses back
```

The signed build needs a Developer ID Application certificate in the login Keychain (`CSC_NAME` picks one by
name or SHA-1 when there are several) and an App Store Connect API key for notarization: `APPLE_API_KEY` (path
to the `.p8` file), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. It stops before building when one of the three is
missing. It is normally run through `pnpm release`, which provides them for the build only.

The screenshots in `docs/screenshots` come from the app's screenshot mode, which stages every screen on
synthetic sites in light and dark and saves PNGs (development builds only, scratch data only):

```bash
cd apps/desktop && pnpm build
NAVETTE_BACKEND=demo NAVETTE_DATA_DIR=/tmp/navette-shots/data NAVETTE_SCREENSHOT_DIR=/tmp/navette-shots/png \
  "$(node e2e/agent-electron.ts)" .
```

## Safety

Navette moves databases between your Mac and live servers, so it errs on the side of asking:

- **Plan first.** Every sync, setup, runtime change and deploy shows what it will do before it does anything.
- **Back up the destination.** Pushes download the remote database and the remote files they would overwrite
  first; runtime changes take a database snapshot first.
- **Typed confirmation for protected environments.** Production is protected by default; pushing or deploying
  to it needs the install name or site slug typed in.
- **Search-replace on a copy.** URLs are rewritten in a copy of the database, never in the source.
- **Local stays intact.** Importing reads Local's data only; setting a site up copies it and leaves Local's
  folder as a frozen backup.
- **Secrets stay out of files.** Settings hold 1Password or Keychain references, never passwords; Navette never
  copies a private SSH key.

To try things safely, use the demo backend (`NAVETTE_BACKEND=demo`: nothing touches Docker, DDEV or a
server) and a scratch data folder (`NAVETTE_DATA_DIR`, or `--data-dir` for the CLI), so your real registry
in `~/Library/Application Support/Navette` is never written.

## License

MIT — see [LICENSE](LICENSE).

Made by tom & tom (https://tomtom.design).

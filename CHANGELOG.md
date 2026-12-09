# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.6] - 2026-12-09

### Added
- FTP environments in the app: add or edit one with host, port, user, WordPress folder and public URL. The connection is encrypted with FTPS by default, explicit or implicit (implicit usually on port 990). Files go over FTP and the database through the same temporary PHP bridge as SFTP. The password is kept as a 1Password reference or in the macOS Keychain. Test Connection checks the login, the encryption and the server's certificate, and tells you whether the folder looks like WordPress, without changing anything on the server.
- If no certificate authority your Mac trusts vouches for an FTP server's certificate (a self-signed one, for example), Test Connection shows its fingerprint, and Navette accepts that certificate only after you check it with your host and choose Trust This Certificate. If the certificate changes later, Navette shows the one it trusted before and the new one, and connects again only after you choose Trust New Certificate.
- Plain FTP, which sends the password and files unencrypted, is used only when you allow it explicitly for an environment that isn't protected. It is never available for a protected environment.
- Saved logs: every pull, push, deploy, set-up, start and stop keeps its log in a file. Show Log in Recent Syncs and in the Activity window opens it, also after Navette restarts, with search, Copy All and Reveal in Finder. Navette keeps the newest 200 logs, for up to 30 days, and leaves passwords and keys out of them.
- If you quit Navette while a pull, push, deploy or set-up is running, it asks first and names the jobs. Wait keeps them running; Cancel Jobs and Quit stops them and lets Navette clean up before it quits. Installing a downloaded update on quit waits the same way.

### Changed
- Starting a site is faster: a site that is already running answers at once, and a cold start finishes about 2 seconds sooner. Its database port, Mailpit link, versions, theme and icon fill in a moment after it starts, without a refresh.
- If Docker isn't running when you start or stop a site, Navette opens Docker Desktop once and tries again, and tells you plainly if Docker still isn't available.
- Site states and Docker's health refresh when you come back to Navette's window or open its menu-bar item, so a site stopped in Terminal shows as stopped. Navette also stays lighter while a sync writes its log.
- After a pull or push to an environment that has no Site URL, Navette remembers the address WordPress reports on the server and shows it as "Read from the server at the last sync".

### Fixed
- Pulls and pushes apply only the changes the preview showed, over SFTP, FTP, SSH and WP Engine alike. They stop before changing anything when a file about to be replaced can't be backed up. Over SSH and WP Engine, files are deleted only after the uploads succeeded.
- A pull refuses, before anything is written, files whose names would become the same file on this Mac (Logo.png and logo.png, for example). Over SFTP and FTP, the preview also warns when a remote folder is listed empty while local files would be deleted.
- New Site always installs the latest WordPress, then the language pack. If the translation for the chosen language isn't published yet, the site is still created, in English for now, with a warning, and the language stays selected.

## [0.1.5] - 2026-12-09

### Added
- Choose the browser that opens your sites: Settings › General › Open sites in offers System Default or any browser installed on this Mac, for Open Site, WP Admin, Mailpit and environment links. Other links still open in the system default browser. Right-click or ⌥-click one of those links and choose Open in to pick a browser just once. If the chosen browser is no longer installed, Navette uses the system default and says so.
- When you choose Firefox or another browser of its family, Settings notes that it keeps its own certificate store, so local *.ddev.site sites may show a certificate warning there unless mkcert's certificate authority is installed for it.

## [0.1.4] - 2026-12-09

### Added
- A Start or Stop button on each site in the sidebar, shown when you point at the row, so you can run or stop a site without opening it. The site's right-click menu has Start and Stop too.
- Site icons: each site shows its own icon in its header and in Quick Open, taken from its WordPress Site Icon, its apple-touch-icon or its favicon. Choose Refresh Site Icon in the site's right-click menu to look for it again, or turn icons off in Settings › General › Show site icons.
- Find on WP Engine in Add Environment and Edit Environment: search your WP Engine installs by name or domain, with this site's own WP Engine installs listed first. Picking one fills in the install name, and the environment name and Site URL when they're still empty. Without the WP Engine API set up, a short hint points to Settings › Hosting.

### Fixed
- Edit Environment's Site URL now shows the same URL as the environment's card, taken from the install's primary domain in the WP Engine API when it's known.
- Set Up in Navette now shows the real size of the site (sizes were undercounted before) and checks the free disk space against it.

## [0.1.3] - 2026-12-08

### Changed

- Accept the WP Engine backup point response without a status (T52)

## [0.1.2] - 2026-12-08

### Added
- Favorite sites: star a site in its header, from its right-click menu in the sidebar, or with Site › Toggle Favorite (⌘D). Favorites get their own section at the top of the sidebar and come first in Quick Open.
- WP Engine environments found through the WP Engine API for sites that have none. When you import from Local, a strong match is preselected and each suggested install can be unchecked; weaker matches are only listed. A site with no environment shows a "Found on WP Engine" card that adds them in one click, or Not Now to hide it for that site. Without the API connected, a short hint points to Settings › Hosting.
- On the command line, `navette wpe suggest <site>` lists those suggestions, and `navette import local` includes them in its plan when the WP Engine API credentials are set.

### Changed
- If one site in an import from Local can't be created (for example, two environments with the same name), Navette skips that site and says why, instead of failing the whole import.

## [0.1.1] - 2026-12-08

### Added
- SFTP-only environments in the app: add or edit one with host, port, user, WordPress folder and public URL. The password is kept as a 1Password reference or in the macOS Keychain. Test Connection checks the login, shows the server's host key the first time, and tells you whether the folder looks like WordPress, without changing anything on the server.
- If an SFTP server's host key changes, Navette shows the key it trusted before and the new one, and connects again only after you choose Trust New Key.

### Changed
- Release files are now named `Navette-<version>-mac-apple-silicon.dmg` and `.zip`.

### Fixed
- Text fields in Set Up, New Site and the PHP, database and URL sheet no longer lose focus while you type; the checks run once typing pauses.

## [0.1.0] - 2026-12-08

Navette is a macOS app that runs local WordPress sites on DDEV and pushes and pulls them to WP Engine, SSH and SFTP hosts, replacing Local for that work. It is a desktop app; the same engine also drives a `navette` command-line tool, built from source.

This is Navette's first public release. Safety comes first: every push and pull previews its plan before doing anything, backs up the destination before it's touched, and asks for a typed confirmation before a protected (production) environment is pushed to or deployed to.

### Added

#### Local sites on DDEV
- Import sites from Local and set them up in Navette: Local's site list and database are only ever read, each site is copied into an APFS clone (when possible) and run in DDEV, and Local's own folder is left untouched as a backup.
- New Site: create a blank WordPress site, or a local copy of an existing WP Engine or SSH environment.
- Change a site's PHP version and web server, its database server and version, or its local URL — a snapshot is taken first, and Restore Previous Setup can put the site back if the change fails.

#### Push and pull
- Environments on WP Engine, generic SSH hosts with WP-CLI, or SFTP-only hosts, where the database travels through a temporary PHP bridge that Navette uploads and always removes afterward.
- Every sync previews its plan first; the destination's database and files are backed up before a push; pushing or deploying to a protected environment needs the install name or site slug typed in to confirm.
- URLs are rewritten with search-replace on a copy of the database, never the source — safe for PHP's serialized data, and matching whole host names only, so `acme.com` won't also catch `acme.community`.
- With the WP Engine API set up: a WP Engine backup point before each push, and a cache purge after.
- Sensible defaults keep files that should never sync out of every push and pull: `wp-config.php`, caches, and WP Engine's own platform files (its forced mu-plugins, SSH Gateway folder, and the rest).

#### Theme deploys with GitHub Actions
- Detects an existing WP Engine GitHub Actions deploy and lets you push a branch to it (fast-forward only), then follows the run.
- Redeploy re-runs the deploy workflow when the latest commit is already on GitHub.
- Recent Syncs lists pulls, pushes and deploys together, including Actions runs started by someone else, each linking to its run.

#### Hosts and secrets
- An optional WP Engine API connection, to find install names, create backup points and purge caches.
- Secrets are kept as 1Password references or macOS Keychain items, never written into Navette's own files.
- Navette connects to WP Engine with its own SSH key, kept in 1Password and offered through 1Password's SSH agent; Navette only ever reads the public key, never a private one.

#### App
- An About window with the app's version and its MIT license.
- Automatic updates from GitHub Releases: Navette checks shortly after launch and every 6 hours, downloads a new version in the background, and offers Restart to Update. It never restarts while a sync, deploy, setup or import is running; otherwise the update installs when you quit. Check for Updates… is in the Navette menu, and automatic checks can be turned off in Settings.
- The `navette` command-line tool, for scripting the same imports, pulls, pushes and deploys as the app (built from a source checkout; it is not part of the app download).

### Requirements
- macOS 12 or later, on Apple silicon.
- Docker Desktop, running.
- DDEV 1.25 or later.

### Known limitations
- Apple silicon (arm64) builds only; no Intel Mac build.
- SFTP-only environments can be added and edited in the app, but the password still has to be set up outside Navette (in 1Password or the Keychain) — the app's own form can't store it yet.

[unreleased]: https://github.com/tomtom-design/navette/compare/v0.1.6...HEAD
[0.1.6]: https://github.com/tomtom-design/navette/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/tomtom-design/navette/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/tomtom-design/navette/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/tomtom-design/navette/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/tomtom-design/navette/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/tomtom-design/navette/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/tomtom-design/navette/releases/tag/v0.1.0

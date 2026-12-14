# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- The backups a pull or push makes before writing anything are now easy to find. When a pull or push ends, its notice says how many backups were kept, with Show Backups (a cancelled one too), and Activity lists them: a snapshot of the local database, an archive of the local files it overwrote, the server's database, a folder of the server's files it overwrote, and the WP Engine backup point. In Recent Syncs, Show Backups next to a pull or push lists them again. Reveal in Finder shows a file or folder in Navette's backups folder, a snapshot shows its name, and a WP Engine backup point its ID. A backup that was moved or deleted since says Missing. A restore of local backups (`navette backups restore`, `navette db restore`) shows in Recent Syncs as Restored local backup, or Restore of local backup with a Failed or Cancelled badge when it didn't finish, never as a pull, and the environment's card still says when it was last pulled or pushed.
- A Backups card on the site page says how many backups the site has and how much space they take on this Mac. Backups… lists them, newest first: the local database snapshots, the archives of local files a pull or restore replaced, and the copies of the server's database and files a push replaced, each with its date, the environment, whether it came before a pull or a push, its size, and Reveal in Finder for a file or folder. Show Backups Folder opens the site's folder in Navette's backups. The list says in words what is unusual: a snapshot you took yourself (Yours), a backup that only its name links to the site (Not in this site's sync history), one that was moved or deleted (Missing), one cleanup removed (Removed), and snapshots that couldn't be checked because the site folder wasn't found (Unknown). The list refreshes after a pull or push ends. Listing the snapshots never starts the site.
- Export Database…, Import Database… and Take Snapshot in the Site menu and on the site page's Database card. Export saves the site's local database to a `.sql` file, or a compressed `.sql.gz`, wherever you choose in the save panel. Import asks you to confirm, naming the site and the file, then checks the file and takes a snapshot of the database before importing it: the tables in the file replace the same tables, and tables that aren't in the file are kept. If the import fails, Navette restores that snapshot and says so, so the database is as it was; a file that is gone, or a `.sql.gz` that isn't gzip, stops before the snapshot, and one that is cut short or damaged, or removed meanwhile, stops right before the import: either way the database isn't touched. Take Snapshot saves one you can restore with `ddev snapshot restore`. A stopped site starts first. Each runs in Activity, never at the same time as a pull, push, start or stop of the same site, with the same steps as `navette db export|import|snapshot` on the command line.
- Navette now says up front what this Mac is missing, instead of failing at the first site start or pull. When DDEV, Docker Desktop or mkcert isn't installed, Docker isn't running, or local HTTPS isn't trusted yet, a banner above the site says so in plain words, with the Terminal command that fixes it and a Copy button. For Docker Desktop it says to open it, or links to where to get it. On a Mac without Homebrew, which the DDEV and mkcert commands need, it says to get Homebrew from brew.sh first. When a check couldn't finish, it says so, and why when the tool gave a reason. The banner goes away by itself once everything is ready; click Check Again, or come back to Navette after running the fix, to check again. On a first launch with no sites, Before you start lists DDEV, Docker Desktop, local HTTPS and Navette's SSH key (optional, for WP Engine), each with its status, until everything is ready.

### Fixed
- Navette opens on a Mac without DDEV, or with Docker stopped, instead of saying it could not load. Sites show an unknown state until DDEV and Docker are back, then their own state right away.
- Re-import Database from Local now says what it does: Local's tables replace the same tables in the site's DDEV database, and tables that aren't in Local are kept. It used to say the whole database was replaced.

## [0.1.8] - 2026-12-11

### Added
- When a pull finds names on the server that differ only by upper/lower case or accents (CV.pdf and cv.pdf), which this Mac stores as one file, the preview now offers a way through. Keep the Newest of Each previews again with the newest file of each set (same time: the first by name) and lists, set by set, the file kept and the ones left out; the finished pull and Recent Syncs list them too. Skip a Folder… adds the folder you choose to the site's ignore list (`.navette-ignore` in the site folder), so every pull and push of the site leaves it out, and previews again. A folder whose name it can't add is named with the reason, and with the line to add to `.navette-ignore` yourself when one works. Nothing on the server changes either way. The ignore list is under Always excluded in the preview, where you can add and remove paths. On the command line: `navette pull … --collisions keep-newest` and `navette ignore <site> list|add|remove`.

### Changed
- Sheets that hold your work or typing no longer close when you click outside them: Pull and Push, New Site, Delete Site, Import from Local, Set Up, Deploy, Add and Edit Environment, Settings and the PHP, database and URL sheet close with their close button or Cancel. Sheets you only read, such as Release Notes, What's New and logs, still close with a click outside. Once Pull or Push is starting the site, building or showing a preview, or starting the run, Escape and Settings… leave it open too, and its close button says what closing does: the preview stops, while a site that's starting or a pull or push that has started keeps going in Activity.
- Plain FTP can now be used for a protected environment too, for a host that offers no encrypted FTP. Choosing it there, or turning Protection on while it's selected, asks you to confirm first, and so do Test Connection and Save once the host, user or port changes: the password and every file travel unencrypted, and anyone on the network path can read them. Pushes still ask for the typed confirmation and back up first. The environment's card, every preview, the typed confirmation, the finished sync and Recent Syncs then show FTP (not encrypted) in red, and every preview, sync and Test Connection over plain FTP says so in its log. When encrypted FTP logs in but its transfer ports can't be reached, the message also suggests choosing Plain FTP if another FTP client only connects without encryption. Navette never switches to plain FTP by itself.

## [0.1.7] - 2026-12-10

### Added
- Notifications: when a pull, push, deploy, set-up or new site finishes, or a site fails to start, while you're in another app, macOS shows a notification. Click it to open the site, and its log if something went wrong. Cancelled jobs stay quiet. Turn them off in Settings › General › Notifications.
- Delete Site… in the Site menu, the site's right-click menu and the ⋯ menu of its header. Once you type the site's name, Navette exports its database into the site folder as `navette-final-<date>.sql.gz` and checks the export, removes its DDEV project with its containers and database volume, moves the site folder to the Trash, and removes the site from Navette with the passwords it kept for it in the Keychain. Backups and sync history stay. If a step fails before the Trash, the site stays as it is, and Local's folder and other sites' folders are never touched. If it stops after the DDEV project was removed (the Trash refused the folder, for example), Try Again finishes with the export it already made, without starting the site again, or you can Remove from Navette. A site Navette didn't set up (one still in Local, for example) gets Remove from Navette instead, which deletes nothing on disk.
- WP Admin logs you in: on a running site set up in Navette, it opens a one-time link that signs you in as the site's first administrator, with no password to type. The link works once, for 60 seconds, and only on the site's local address. Right-click a site › Log In As… to choose another administrator. If Navette can't log you in, the login page opens with a note saying why. Turn it off in Settings › General › WP Admin.
- Site templates: in Settings › Templates, describe a theme boilerplate kept in a git repository (HTTPS, SSH or a local folder): its theme folder, the plugins to copy, the text to replace with the new site's name and URL, a fresh git repository, commands such as `npm install` and `npm run build`, what to activate, and your own notes and manual steps. Check clones it into a temporary folder and looks for the theme. New Site › Start from then builds a blank site from it, step by step, and ends with what's left to do by hand. New Site lists the commands the template will run on this Mac before you create the site, and runs exactly that version of it. Commands come only from the template, never from the cloned repository. A password or token in the repository address is hidden on screen and in logs.
- Settings › Runtime shows where Node and npm were found. Template commands use your login shell's PATH, read when Navette starts, so a Node installed with nvm or Homebrew is found even when Navette is opened from the Finder. Read Again looks again after you install them.
- Site Updates: the Updates section of a site's page lists WordPress core, plugin and theme versions on the local site and on each WP Engine or SSH environment, side by side, with available updates and versions that differ highlighted. Window › Site Updates, also in the menu-bar item, lists every site whose last check found updates. It's read-only: Navette never updates anything and never starts a stopped site to check it. SFTP and FTP environments have no shell, so they can't be checked.
- Release notes in the app: Help › Release Notes lists every version's changes, newest first. The first launch after an update shows What's New since the version you had, and a downloaded update offers What's New in it before you restart.
- On the command line: `navette wp-admin <site>` opens WP Admin logged in (`--print` prints the one-time link instead), `navette new <name> --template <id>` creates a site from a template and `navette templates` manages them, `navette updates <site>` (or `--all`) prints the updates report, and `navette ftp trust <site> <env>` shows an FTP server's certificate and trusts it once you confirm.

### Changed
- When there's nothing to push or pull, the preview says so ("Nothing to push: staging already matches for wp-content"), lists what it compared, and Push or Pull stays disabled. Nothing runs: no backup, no WP Engine backup point, no cache flush or purge.
- Pulls and pushes explain their safety stops in plain words. Names that would overwrite each other on this Mac (Logo.png and logo.png) are listed pair by pair, and a backup that failed names the file and says nothing was written. Changes a sync skipped because they weren't in the preview, or changed since, are listed by reason in the finished sync and in Recent Syncs. The warning that a server folder was listed empty while local files would be deleted now stands at the top of the preview.
- Over SFTP and FTP, a server whose WordPress answers at www.example.com while the environment says example.com, or the other way round, is the same site: the preview no longer stops on it, Use https://www.example.com updates the environment's public URL and Site URL in one click, and a pull rewrites links to both addresses. When the server's WordPress belongs to another address entirely, only syncs with a database step are blocked; a files-only sync gets a warning (and stays blocked when pushing to a protected environment), with Edit Environment one click away.
- A push that would delete files on a server whose WordPress answers at another address is refused, on any environment. Push Without Deleting previews it again with deletions off, or Edit Environment fixes the address.
- If a preview is out of date by the time you run it (the environment or the server changed meanwhile), nothing runs: Navette builds a new preview at once, for you to check before running it.
- FTP Test Connection now lists the WordPress folder over a real transfer connection, the way a sync does, so a blocked transfer port or a refused listing shows up in the test rather than at the first pull. Only a missing file counts as "not WordPress"; any other refusal shows the server's reply. When the folder isn't WordPress, the test looks in the usual web folders below it (public_html, www, htdocs and others) and offers Use This Folder.
- Test Connection says where the password came from (1Password and which account, the Keychain, or typed in) and warns when it's empty or starts or ends with a space. When several 1Password accounts are signed in and the reference names none, Navette lets you choose the account and adds `?account=` to the reference for you.
- Saved logs now include sync previews and FTP and SFTP connection tests. Show Log next to a test result opens its log over the environment sheet; closing it brings back your unsaved changes.
- Over SSH and WP Engine, comparing files and importing the database on the server write a line to the log every minute while they run, and Cancel stops the comparison.

### Fixed
- A server that stops answering no longer leaves a preview, pull or push hanging. Every step has its own time limit, over FTP, SFTP, SSH and WP Engine alike, and the message names the step that took too long (connecting, listing the files on the server, waiting for the WP Engine backup point…). Steps that move data count only time without progress, so a long transfer isn't cut short. After a timeout, the temporary database bridge and partial files are removed on a fresh connection.
- When an FTP server accepts the login but its transfer ports can't be reached (usually the host's firewall), previews, syncs and Test Connection say so quickly and suggest asking the host to open the passive port range or to give you SFTP, instead of a technical error after minutes.
- Encrypted FTP in the app works with servers that require each file transfer to reuse the login's encryption session, as many do by default; a server that still refuses says so plainly. If a transfer connection presents another certificate than the login connection, Navette stops and never offers to trust it.
- FTP servers that list folders in the Windows (IIS) style are understood, and a file name containing a word like "failed" no longer makes a finished transfer look failed.
- A temporary database bridge left on an FTP or SFTP server after an interrupted sync is removed at the next connection, even if you switched the environment between encrypted and plain FTP since. Until then, the environment's card shows it ("1 leftover DB bridge on the server: removed at the next connection").
- The `navette` command now trusts the FTP certificates you trusted in the app, and the other way round: trusted certificates, SFTP host keys and leftover bridge records live in Navette's data folder for both, copied there once from the folder the command line used before.
- A password from 1Password that a server refused is read again from 1Password at the next try, instead of the copy kept since launch, and Test Connection always reads it fresh. Refused WP Engine API credentials are read again the same way.
- Switching a site's database between MySQL 8 and MariaDB, or pulling a database from a MySQL 8 server such as WP Engine into a MariaDB site, no longer fails on collations the other server doesn't know: Navette converts them while importing. A database push converts them too, for the server it goes to, after the backup. The PHP, database and URL sheet no longer warns that tables may not import.
- If files change on the source while a pull or push runs, Navette holds back that sync's deletions and lists them as skipped, so a renamed file never loses its old copy on the destination. Run the sync again once the source has settled.
- Pushes to WP Engine respect its limit of one page-cache purge every 5 minutes per install: a push within that time skips the page purge and says the page cache may be stale for a few minutes, instead of reporting a failed purge.
- Closing Add or Edit Environment no longer loses unsaved changes silently (after trusting an FTP certificate, for example): Navette asks first, Keep Editing or Discard, and a successful test on unsaved changes says Not saved yet. Switching the host type resets the port when it was still the previous type's default.
- If the database import on the server is interrupted after it started (a lost connection, for example), the push says the remote database may be partly imported and names the backup Navette made before the push.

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

[unreleased]: https://github.com/tomtom-design/navette/compare/v0.1.8...HEAD
[0.1.8]: https://github.com/tomtom-design/navette/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/tomtom-design/navette/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/tomtom-design/navette/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/tomtom-design/navette/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/tomtom-design/navette/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/tomtom-design/navette/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/tomtom-design/navette/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/tomtom-design/navette/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/tomtom-design/navette/releases/tag/v0.1.0

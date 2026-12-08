# Spike 1c: DDEV as the Navette runtime

Date: 2026-12-07. Machine: Apple Silicon, macOS (Darwin 27.2), Docker Desktop 29.9.2 (7.7 GiB VM memory, shared with other running containers).

## Verdict

**DDEV is good enough. Keep it as the first `RuntimeProvider`.** A real Local site (acme, WP 7.x, 15 plugins, PHP 8.2, MySQL 8.4) ran unchanged on DDEV with the router on 8080/8443: home page 200, wp-login 200, search-replace clean, mail catcher and WP-CLI working. The one real friction is Local's `wp-config.php` (hard-coded `DB_HOST=localhost`, `root/root`, db `local`), which DDEV's own mechanism cannot handle without editing the file. A small `auto_prepend_file` solves it with zero changes inside the site folder (see "wp-config.php handling").

Recommendations:
- Default `performance_mode: none` (VirtioFS). It is ~35 ms slower per request than Mutagen on this site, restarts in 12 s instead of 20 s, uses 170 MB instead of 310-370 MB in the web container, and has no sync lag or duplicated file copy. Offer Mutagen as an opt-in per site (and only with `upload_dirs` configured) for very heavy sites.
- Always set `disable_settings_management: true` and use the prepend file, so DDEV never writes into the docroot.
- Nothing here pushes us to a native runtime. Reasons to revisit later: the ~1.9 GB web image and ~1.3 GB DB image, 450-500 MB per DB container (one DB container per project), 10-20 s start, and the dependency on Docker Desktop being up.

## Versions

| Item | Value |
|---|---|
| DDEV | v1.25.6 (Homebrew `ddev/ddev/ddev`, installs in ~15 s; pulls `mkcert` 1.4.4 as a dependency) |
| Docker Desktop | 29.9.2, API 1.56, buildx 0.38.1 |
| Images | ddev-webserver v1.25.6 (1.88 GB), ddev-dbserver-mysql-8.4 (1.33 GB), ddev-traefik-router (333 MB), ssh-agent (245 MB), xhgui (78 MB) |
| Mutagen | 0.18.1 (bundled/managed by DDEV) |
| Router | traefik (default in 1.25) |
| DDEV default DB | MariaDB 11.8. Local sites use MySQL 8.0.35 / 8.4.0, so `--database=mysql:8.4` must be passed explicitly. |
| Spike site | `acme` (601 MB docroot, 2 MB SQL), Local services: PHP 8.2.29, MySQL 8.4.0, nginx |

## Commands that worked (in order)

```bash
export PATH=/opt/homebrew/bin:$PATH
brew install ddev/ddev/ddev
ddev config global --router-http-port=8080 --router-https-port=8443    # flags verified with `ddev config global --help`

# site copy (spike only; the real importer works in place)
cp -R ~/LocalSites/acme/app/public ~/navette-spike/acme/app/public     # 25 s for 601 MB

cd ~/navette-spike/acme
ddev config --project-type=wordpress --docroot=app/public --php-version=8.2 \
  --database=mysql:8.4 --project-name=navette-spike-acme \
  --webserver-type=nginx-fpm --create-docroot=false
ddev config --disable-settings-management=true      # see wp-config section
ddev config --performance-mode=none                 # or mutagen
ddev start
ddev import-db --database=local --file=../dump/local.sql     # 4 s for 2 MB; creates DB "local" if missing
ddev wp search-replace 'http://acme.local'  'https://navette-spike-acme.ddev.site:8443' \
   --all-tables --skip-columns=guid --report-changed-only
# plus the https://, protocol-relative (//host) and JSON-escaped (http:\/\/host) variants
```

Search-replace results here: the site's `siteurl`/`home` were `http://acme.local` (http only). 14 replacements via the `http://` pass (wp_options 6 incl. serialized PHP, `wp_rank_math_internal_links.url` 1, `wp_yoast_indexable.permalink` 7). The `https://`, `//host` and JSON-escaped passes made 0 changes on this site but must still run on others. Afterwards `siteurl`, `home` and the HTML output contain no `acme.local`. `wp-cli` warns "Undefined variable" only if the prepend file is broken; otherwise it is silent. Note `ddev wp` loads the prepend file too (it runs php-cli in the container with the same ini).

Verification (curl `-k` because mkcert CA is not installed):

| URL | Result |
|---|---|
| `https://navette-spike-acme.ddev.site:8443/` | 200, `<title>Accueil - Acme Bakery</title>`, 42 KB, no `acme.local` left |
| `/wp-login.php` | 200, login form (`name="log"`) present |
| `/wp-admin/` | 302 to `wp-login.php?redirect_to=...` (correct; first hit took 5.5 s while opcache and plugins warmed up) |

`*.ddev.site` resolves via public wildcard DNS to 127.0.0.1, so no `/etc/hosts` change and no sudo was needed.

## Database extraction (what the importer should reuse)

Local's `mysqld` was **not running** for any site at spike time (only acme's nginx and php-fpm were up; hitting its router returned HTTP 500 because the DB was down). So method (a) as written (dump against a live socket) could not be used directly. Methods, in order of preference for the importer:

1. **Live socket** (when the site is started in Local): `~/Library/Application Support/Local/lightning-services/mysql-<ver>/bin/darwin-arm64/bin/mysqldump -S "~/Library/Application Support/Local/run/<siteId>/mysql/mysqld.sock" -uroot -proot --single-transaction --routines --triggers --default-character-set=utf8mb4 --no-tablespaces local`. Credentials confirmed from `run/<siteId>/conf/mysql/my.cnf` (`[client] user=root password=root`, socket path, port from `sites.json` services.mysql.ports.MYSQL). Not exercised live.
2. **Scratch mysqld on a COPY of the datadir** (verified, works with Local stopped, never touches Local's live files): copy `run/<siteId>/mysql/data` to a scratch dir (read-only access to the original), then
   ```bash
   B="$HOME/Library/Application Support/Local/lightning-services/mysql-8.4.0/bin/darwin-arm64/bin"
   "$B/mysqld" --no-defaults --datadir=$D/data --socket=$D/m.sock --skip-networking --mysqlx=0 \
       --performance_schema=off --innodb_buffer_pool_size=64M --pid-file=$D/m.pid &
   "$B/mysqldump" --no-defaults -S $D/m.sock -uroot -proot --single-transaction --routines --triggers \
       --default-character-set=utf8mb4 --no-tablespaces local > out.sql        # 0.3 s, 1.9 MB
   "$B/mysqladmin" --no-defaults -S $D/m.sock -uroot -proot shutdown
   ```
   The server came up in a few seconds (InnoDB recovery on the copy is harmless). The binary version must match the site's MySQL version (use the `mysql-<version>` folder matching `services.mysql.version`; note folders such as `mysql-8.0.35+4` carry a build suffix). Do not run it against the live datadir.
3. **Existing dump**: `~/LocalSites/<slug>/app/sql/local.sql` (Local writes it when a site is stopped; acme's was dated Dec 4, 8.4.0 dump, db `local`). This is what the spike imported. Check its mtime vs. the datadir to warn about staleness.
4. Fresh WP install / pull from WP Engine as a last resort (not needed).

The dump header names db `local`; import it into a DDEV database also named `local` (`--database=local`) so wp-config.php's `DB_NAME` works unchanged.

## wp-config.php handling (important)

What `ddev config` / `ddev start` do to the docroot when `wp-config.php` already exists:
- `wp-config.php` is **never modified** (sha1 identical before/after).
- DDEV **creates `app/public/wp-config-ddev.php`** (db/db/db on host `db`, `WP_HOME` from `DDEV_PRIMARY_URL`, `WP_SITEURL`, `WP_DEBUG`) and **`app/public/.gitignore`** (ignores `/wp-config-ddev.php`, `/drushrc.php`). `diff -rq` against the original shows exactly these two extra files and nothing else.
- It prints a notice asking you to add an include snippet to `wp-config.php` ("if (is_readable(...) && !defined('DB_USER')) require_once ..."). That snippet is a no-op for a Local-style config, because `DB_USER` is already defined above it, so DDEV's settings are ignored and the site 500s (`DB_HOST=localhost` is a unix socket lookup that does not exist in the web container; confirmed 500).
- Everything else DDEV writes lives in `<projectRoot>/.ddev/` (outside the docroot).

For Navette (site root `~/LocalSites/<slug>/`, docroot `app/public`):
- **Set `disable_settings_management: true`** (`ddev config --disable-settings-management=true`). With this, DDEV writes nothing into the docroot; verified `diff -rq` empty vs. the original after restart. Otherwise `wp-config-ddev.php` and `.gitignore` would sit in the docroot and could be pushed (rsync/Git deploy) or committed. Also add `wp-config-ddev.php` to the default excludes as a safety net.
- **Make Local's unmodified wp-config.php work** with a Navette-owned prepend, no site file touched:

  `.ddev/php/navette.ini`
  ```
  auto_prepend_file = /var/www/html/.ddev/navette-prepend.php
  ```
  `.ddev/navette-prepend.php`
  ```php
  <?php
  if (getenv('IS_DDEV_PROJECT') === 'true') {
      set_error_handler(function ($no, $str) {
          return $no === E_WARNING && strpos($str, 'already defined') !== false;
      });
      define('DB_NAME', 'local');
      define('DB_USER', 'root');
      define('DB_PASSWORD', 'root');   // DDEV's db container has root/root
      define('DB_HOST', 'db');
  }
  ```
  First definition wins, so wp-config.php's own `define()`s are ignored (their "already defined" warnings are swallowed by the handler). Works for web and `ddev wp`. Do not also define `WP_HOME`/`WP_SITEURL` there: keep URLs in the DB so search-replace stays the single source of truth and pushes stay correct. (A `socat`-over-socket approach to keep `DB_HOST=localhost` was ruled out: `socat` is not in the web image.)
- Remaining caveat: sites whose wp-config reads other Local specifics (custom `DB_NAME`, `WP_ENVIRONMENT_TYPE=local`, etc.) should be parsed by the importer and the prepend generated from the real constants instead of hard-coding `local/root/root`.
- Local itself keeps working because its files are untouched. In an in-place import the only shared-folder artefact is `.ddev/` at the site root (Local ignores it; add it to `.wpe-*-ignore`, already in the plan's default excludes).

## Timing

Site: acme copy, nginx-fpm, PHP 8.2, MySQL 8.4. Medians of 5 requests after a warm-up request, `curl -sk` over HTTPS via DDEV's traefik router (8443), warm opcache. The numbers below are best-effort on a busy machine (other agents' containers were running), so treat differences under ~20 ms as noise.

| Mode | Home TTFB / total | wp-login TTFB / total | web container RAM | `ddev restart` |
|---|---|---|---|---|
| mutagen (3 runs) | 0.059-0.062 s | 0.039-0.057 s | 310-370 MB | 19-20 s |
| none / VirtioFS (4 runs) | 0.092-0.112 s | 0.061-0.077 s | 166-240 MB | 11-12 s |
| Local original (via Local router) | not measurable | not measurable | n/a | n/a |

Local comparison: unavailable. The only "running" Local site's DB server was down (HTTP 500 from Local's router), and I was not allowed to start Local services. Re-run this comparison with Simon present with a started Local site (`curl -sk -w "%{time_starttransfer} %{time_total}" https://<domain>.local/`).

Other timings:
- Cold first `ddev start` (project created, `mutagen` default): **71.8 s** (includes building the per-project web/db images ~16 s and the first Mutagen sync ~18 s). Caveat: the base images were already present locally by then (their layers had been pulled before this spike, so a true cold pull of ~3.9 GB is extra and not measured; expect minutes on a normal connection).
- Second start (`ddev stop` 3.0 s, then `ddev start`): **9.1 s** (mutagen).
- First hit to an uncached page after start: up to 5.5 s (wp-admin redirect), then fast.
- `ddev wp option get blogname`: 1.7 s (container exec + WP-CLI boot). `ddev wp search-replace` over this DB: 3.3 s.
- `ddev snapshot --name s1`: 4.7 s for a 3.4 MB (zstd) snapshot of a 2 MB DB; stored under `.ddev/db_snapshots/`. `ddev snapshot --list` shows name, date, size, db type, compression. Restore: `ddev snapshot restore s1`.
- `ddev import-db` of the 2 MB dump: 4.2 s.
- Docroot copy (for the spike only): 25.7 s for 601 MB.

Memory (`docker stats --no-stream`, idle after benchmarks):

| Container | RAM |
|---|---|
| web (none) | 166-240 MB |
| web (mutagen) | 310-370 MB |
| db (MySQL 8.4) | 450-500 MB |
| ddev-router (traefik) | ~180 MB (shared by all projects) |
| ddev-ssh-agent | 4 MB (shared) |
| Total, one site | ~0.8-1.1 GB, plus the Docker VM itself |

Rule of thumb for many sites: ~0.6-0.9 GB per started site (web + db). With 22 sites you would only ever run a few at once; Navette should stop idle sites (`ddev stop`).

## JSON samples (for the Navette parsers)

`ddev list -j` and `ddev describe -j` both emit a log-style envelope `{"level":"info","msg":"<pretty table>","raw":<payload>,"time":"..."}`. Parse `raw` and ignore `msg`. Use `ddev describe <name> -j` for a specific project from any directory. `list` returns an array in `raw`, `describe` returns an object.

`ddev list -j` (`raw`):
```json
[{
  "approot": "/Users/<user>/navette-spike/acme",
  "docroot": "app/public",
  "httpsurl": "https://navette-spike-acme.ddev.site:8443",
  "httpurl": "http://navette-spike-acme.ddev.site:8080",
  "mailpit_https_url": "https://navette-spike-acme.ddev.site:8026",
  "mailpit_url": "http://navette-spike-acme.ddev.site:8025",
  "mutagen_enabled": false,
  "name": "navette-spike-acme",
  "nodejs_version": "24",
  "primary_url": "http://navette-spike-acme.ddev.site:8080",
  "router": "traefik",
  "router_disabled": false,
  "shortroot": "~/navette-spike/acme",
  "status": "running",
  "status_desc": "running",
  "type": "wordpress",
  "xhgui_https_url": "https://navette-spike-acme.ddev.site:8142",
  "xhgui_url": "http://navette-spike-acme.ddev.site:8143"
}]
```

`ddev describe -j` (`raw`, trimmed to the useful keys; `dbinfo` password is DDEV's public default `db`):
```json
{
  "name": "navette-spike-acme", "status": "running", "type": "wordpress",
  "approot": "/Users/<user>/navette-spike/acme", "docroot": "app/public",
  "php_version": "8.2", "webserver_type": "nginx-fpm",
  "database_type": "mysql", "database_version": "8.4",
  "dbinfo": {"host": "db", "dbPort": "3306", "dbname": "db", "username": "db", "password": "db",
             "published_port": 29839, "database_type": "mysql", "database_version": "8.4"},
  "hostname": "navette-spike-acme.ddev.site", "hostnames": ["navette-spike-acme.ddev.site"],
  "httpurl": "http://navette-spike-acme.ddev.site:8080",
  "httpsurl": "https://navette-spike-acme.ddev.site:8443",
  "primary_url": "http://navette-spike-acme.ddev.site:8080",
  "mailpit_url": "http://navette-spike-acme.ddev.site:8025",
  "mailpit_https_url": "https://navette-spike-acme.ddev.site:8026",
  "router_http_port": "8080", "router_https_port": "8443", "router_status": "healthy",
  "performance_mode": "none", "mutagen_enabled": false,
  "services": {
    "web": {"status": "running", "http_url": "...:8080", "https_url": "...:8443", "host_http_url": "http://127.0.0.1:26220",
            "host_ports_mapping": [{"exposed_port": "80", "host_port": "26220"}, ...]},
    "db":  {"status": "running", "exposed_ports": "3306,33060", "host_ports": "29839"},
    "xhgui": {"status": "stopped"}
  },
  "status_desc": "running"
}
```
Gotchas for parsing: `primary_url` is **http** on 8080 even though we want https/8443, so use `httpsurl`. `httpsURLs` is `null` in this version. The `performance_mode` / `mutagen_enabled` fields reported `none`/`false` even while Mutagen was active, so do **not** trust them: read `.ddev/config.yaml` (`performance_mode:`) or the global config instead.

## Mail, DB port, hostnames

- **Mailpit**: built in, `http://<name>.ddev.site:8025` (https on 8026), HTTP 200. PHP `mail()` from the web container is captured automatically (verified through Mailpit's `/api/v1/messages`: 1 message). The 8025/8026 ports are the **global** default and shared by all projects through the router (routing is by hostname), so they do not collide with Local's Mailpit on 10000+.
- **DB for external clients**: `describe.dbinfo.published_port` is a random host port on 127.0.0.1 (29839 here, changes on every start), user/pass `db/db` or `root/root`, db `db` (or `local` in our import). To pin it use `host_db_port` in `.ddev/config.yaml` (`ddev config --host-db-port=33xxx`), which Navette should allocate per site to give stable Sequel Ace/TablePlus links. `ddev mysql -uroot -proot` works in the container.
- **Hostnames**: default is `<project>.ddev.site` with wildcard public DNS to 127.0.0.1, so no hosts-file edits. `additional_hostnames: [acme-alias]` produced `acme-alias.ddev.site` (the TLD is appended), also with no sudo. Names outside `ddev.site` (e.g. `.test`) need `/etc/hosts` edits via sudo (DDEV calls `ddev-hostname`); I did not test that path to avoid a password prompt. `additional_fqdns` takes full names (same hosts-file caveat). Avoid `.local` (mDNS). Idea for Navette: use `<slug>.ddev.site` and optionally `project_tld`.
- **Hosts helper (T20, v1.25.6 source)**: `ddev start` skips names that resolve to 127.0.0.1 or are already in `/etc/hosts`, else runs `ddev-hostname <name> <ip>` (next to the ddev binary), which re-executes itself through `sudo` when not root and silently does nothing when `DDEV_NONINTERACTIVE=true`. `ddev-hostname --check <name> 127.0.0.1` is read-only (exit 0 present / 1 absent). Navette adds the entry itself before starting, as root through `osascript … with administrator privileges` (see `runtime/ddev/edits.ts`). `ddev describe -j` lists every served name in `hostnames` (+ `router_https_port`).
- **DB type/version changes (T20)**: a DB volume is pinned to its type/version. `ddev utility migrate-database <type:version>` (confirm auto-accepted when non-interactive) exports, `stop --remove-data` with a snapshot, rewrites `.ddev/config.yaml` itself, starts and imports, but **only the `db` database**; sites keeping WordPress's own DB name (`local`) need a full export, `ddev stop --remove-data --omit-snapshot`, reconfigure, start, import. Snapshots only restore into the same type/version.
- Because the real Local site URL is `https://<slug>.local`, the DDEV URL always differs, so search-replace on import (and the reverse on push, which the sync engine already plans) is mandatory.

## HTTPS trust

`mkcert -install` was **not** run. DDEV warns on every start: "mkcert CA files are not readable from `mkcert -CAROOT` ...; run `mkcert -install` to trust HTTPS; use `ddev utility tls-diagnose`". HTTPS still works with `curl -k`; browsers will show a warning until Simon runs `mkcert -install` once (needs his password), as already listed in the plan's to-dos.

## Gotchas

1. DDEV defaults to MariaDB 11.8; always pass `--database=mysql:8.4` (or `mysql:8.0`) to match Local. 8.0.35 maps to `mysql:8.0`.
2. wp-config handling as above; set `disable_settings_management: true`.
3. `ddev describe -j` performance fields are unreliable (see JSON section).
4. `ddev config --performance-mode=...` prints nothing on success; apply with `ddev restart`.
5. `ddev config` creates `.ddev/` (including a self-ignoring `.gitignore`) in the project root; the docroot is untouched with settings management off. `.ddev/` must be in Navette's default excludes (already in the plan).
6. First start per project builds two images (~16 s) because `.ddev` has `web-build` / `db-build` dirs. They are named `...-<project>-built` and removed on `ddev delete`.
7. Docker Desktop must be running. `ddev poweroff` stops all projects plus the router (and removes `ddev-ssh-agent`, which then needs `ddev auth ssh` again for SSH key forwarding into containers; relevant if Navette ever runs rsync/ssh from inside the container, which it should not: run those on the host).
8. 14 GB docroot (harbor-bakery) will make Mutagen's first sync slow and double the disk use; stay on `none` (bind mount) for it.
9. PHP 8.5 (used by Acme Studio, Beacon Supply, Lantern Media, Northwind Co) was not tested; check `ddev config --php-version=8.5` is accepted in v1.25.6 before importing those sites (`ddev config --help` lists supported versions).
10. `wp-admin` first request after start can take several seconds; do not treat that as a failure in health checks. Poll the home page with a generous timeout.

## State left on the machine

- DDEV 1.25.6 installed (Homebrew).
- **Global router ports are 8080/8443** (`~/.ddev/global_config.yaml`: `router_http_port: "8080"`, `router_https_port: "8443"`). Nothing binds 80/443. Global `performance_mode: mutagen` is the macOS default and was left as is.
- Revert: `ddev config global --router-http-port=80 --router-https-port=443` (only after Local is retired or quit).
- Spike project deleted (`ddev delete -O -y navette-spike-acme`, no snapshot), `~/navette-spike` removed, `ddev poweroff` run (router stopped; it restarts with the next `ddev start`). Local, `~/LocalSites/*` and `~/Library/Application Support/Local/` were only read; a scratch mysqld ran on a copy of one site's datadir and was shut down and deleted.
- DDEV image pulls (~3.9 GB) remain in Docker Desktop's image store.

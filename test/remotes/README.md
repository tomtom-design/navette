# Fake remote hosts for e2e tests

Docker-based fake hosts so Navette is never tested against real client sites.

| Service | What it mimics | Ports (127.0.0.1) | Access |
|---|---|---|---|
| `ssh-wp` (+`ssh-db`) | WP Engine / generic SSH host: WP at `/sites/testsite`, wp-cli, rsync | SSH 2222, HTTP 8081 | user `testsite`, key `.keys/id_ed25519` (password auth off) |
| `sftp-wp` (+`sftp-db`) | cheap shared host, no shell: chrooted SFTP, WP in `/public_html` | SFTP 2223, HTTP 8082 | user `sftpuser`, password in `.env` (`SFTP_PASSWORD`) |
| `local-wp` (+`local-db`) | the local DDEV site (LocalTarget tests) | HTTP 8083 | docroot bind-mounted at `./.local-site`; wp-cli as `www-data` |

`ssh-wp` emulates WP Engine's SSH gateway (`SSH_GATEWAY=wpe`, sshd `ForceCommand` = `image/wpe-gateway.sh`): the
command line is split shell-style once more (Python `shlex.split`: quote removal, no expansion) and re-joined with
spaces before `bash -c`, like WP Engine does. So `wp eval '<php>'` fails there exactly as on WP Engine; Navette's
remote commands are plain words and send payloads on stdin (`wp eval-file -`). rsync and sftp work through it.
Without `SSH_GATEWAY` the container is a plain sshd. `docker compose exec` (test helpers) bypasses sshd and the gateway.

`sftp-db` has no published port (only reachable from `sftp-wp`: tests must go through a PHP bridge).
WP admin on both: `admin` / `navette-admin`. DB creds inside the containers: `wordpress`/`wordpress`.

`local-wp` is not a remote: it is a stand-in for the local DDEV site, used by `packages/core/test/helpers/docker-local-target.ts`
(`DockerLocalTarget`, `resetLocalSite()`). Its docroot is the host dir `test/remotes/.local-site` (gitignored), so host-side rsync
reads/writes it directly; WP-CLI runs inside the container as `www-data` (`docker compose exec -T -u www-data local-wp wp ...`).
The site is empty until `resetLocalSite()` installs WordPress (not seeded by `up.sh`). Its `wp-config.php` reads the DB name from
`NAVETTE_DB_NAME` (default `wordpress`), which is how a scratch DB copy is used for `exportWithReplacements`.

The SFTP e2e suite (`packages/core/test/e2e/sftp.e2e.test.ts`) does not use `local-wp`: it brings up its own stand-in from
`docker-compose.sftp-local.yml` (project `navette-sftp-local`, HTTP 8084, docroot `./.sftp-local-site`, gitignored) through
`resetLocalSite(standIn)`, and tears it down at the end (keep it with `NAVETTE_E2E_KEEP=1`).

## Commands
- `./up.sh` start, seed, write `connection.json`
- `./down.sh` stop and delete volumes
- `./reset.sh` fresh state (down + up)
- `./reset-ssh.sh` fresh `ssh-wp` + `local-wp` only (containers, DBs, volumes; ssh-wp re-seeded), `sftp-wp` untouched
- `./reset-sftp.sh` fresh `sftp-wp` + `sftp-db` only (containers, DB, volumes; re-seeded), other remotes untouched
- `./smoke.sh` self-test

Generated and gitignored: `.keys/`, `.env`, `connection.json` (host/port/user/keyPath or password/root/url per remote).
A git worktree has none of these: set `NAVETTE_REMOTES_DIR=<main checkout>/test/remotes` so the e2e helpers (and `reset-ssh.sh`)
drive the remotes the main checkout started (its compose file, so containers are never recreated with other bind mounts).
Use `-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null` (host keys change on every recreate).

## Permission model
Apache/PHP runs as the SSH/SFTP user itself (like suexec shared hosts), so uploaded files are owned by that
user, PHP can read `wp-config.php` and execute uploaded `.php` files. The SFTP chroot is `/home/sftpuser`
(root-owned); docroot is `/public_html` inside it.

Seeded content differs: ssh has "SSH Remote Alpha/Beta Post", sftp has "SFTP Remote Gamma Post"; both have
"Shared Navette Post" (with a featured image, different colour), an `about` page, theme `navette-test`,
and serialized-in-JSON-format options `navette_serialized` (stored serialized by WP) containing the siteurl.

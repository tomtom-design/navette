#!/usr/bin/env bash
# Fresh sftp-wp + sftp-db (containers, database, volumes), sftp-wp re-seeded, WITHOUT touching
# ssh-wp/local-wp (another suite may be using them). Needs ./up.sh to have run once.
# NAVETTE_REMOTES_DIR: act on another checkout's remotes (a git worktree drives the main checkout's).
# Never builds the shared image (--no-build): up.sh in the main checkout owns it.
set -euo pipefail
cd "${NAVETTE_REMOTES_DIR:-$(dirname "$0")}"
[ -f .env ] && [ -f connection.json ] || { echo "run ./up.sh first" >&2; exit 1; }
SFTP_PASSWORD="$(grep '^SFTP_PASSWORD=' .env | cut -d= -f2)"
export SFTP_PASSWORD
export FTP_PASSWORD="${FTP_PASSWORD:-unused}"   # not touched by this script; the compose file requires it

docker compose rm --stop --force sftp-wp sftp-db
docker volume rm -f navette-remotes_sftp-db navette-remotes_sftp-home >/dev/null
docker compose up -d --wait --no-build sftp-db sftp-wp
docker compose exec -T -u sftpuser sftp-wp navette-seed
echo "sftp-wp reset (ssh-wp and local-wp untouched)"

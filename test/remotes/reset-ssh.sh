#!/usr/bin/env bash
# Fresh ssh-wp + local-wp (containers, databases, volumes), ssh-wp re-seeded, WITHOUT touching
# sftp-wp/sftp-db (another suite may be using them). Needs ./up.sh to have run once.
# NAVETTE_REMOTES_DIR: act on another checkout's remotes (a git worktree drives the main checkout's).
set -euo pipefail
cd "${NAVETTE_REMOTES_DIR:-$(dirname "$0")}"
[ -f .env ] && [ -f .keys/id_ed25519 ] && [ -f connection.json ] || { echo "run ./up.sh first" >&2; exit 1; }
SFTP_PASSWORD="$(grep '^SFTP_PASSWORD=' .env | cut -d= -f2)"
export SFTP_PASSWORD
export FTP_PASSWORD="${FTP_PASSWORD:-unused}"   # not touched by this script; the compose file requires it

docker compose rm --stop --force ssh-wp ssh-db local-wp local-db
docker volume rm -f navette-remotes_ssh-db navette-remotes_ssh-sites navette-remotes_local-db >/dev/null
docker compose up -d --wait ssh-db ssh-wp local-db local-wp
docker compose exec -T -u testsite ssh-wp navette-seed
echo "ssh-wp and local-wp reset (sftp-wp untouched)"

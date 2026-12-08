#!/usr/bin/env bash
# Start the fake remotes, seed them, write connection.json. Idempotent.
set -euo pipefail
cd "$(dirname "$0")"
HERE="$PWD"

if ! docker info >/dev/null 2>&1; then
  echo "Docker not running, starting Docker Desktop..."
  open -a Docker
  for _ in $(seq 1 90); do docker info >/dev/null 2>&1 && break; sleep 2; done
  docker info >/dev/null 2>&1 || { echo "Docker did not start" >&2; exit 1; }
fi

mkdir -p .keys
[ -f .keys/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -C navette-test-remote -f .keys/id_ed25519
chmod 700 .keys; chmod 600 .keys/id_ed25519
[ -f .env ] || { echo "SFTP_PASSWORD=$(openssl rand -hex 12)" > .env; chmod 600 .env; }
# shellcheck disable=SC1091
SFTP_PASSWORD="$(grep '^SFTP_PASSWORD=' .env | cut -d= -f2)"

docker compose up -d --build --wait

docker compose exec -T -u testsite ssh-wp navette-seed
docker compose exec -T -u sftpuser sftp-wp navette-seed

cat > connection.json <<JSON
{
  "sshWp": {
    "kind": "ssh",
    "host": "127.0.0.1",
    "port": 2222,
    "user": "testsite",
    "keyPath": "$HERE/.keys/id_ed25519",
    "root": "/sites/testsite",
    "url": "http://localhost:8081",
    "wpCli": true
  },
  "sftpWp": {
    "kind": "sftp",
    "host": "127.0.0.1",
    "port": 2223,
    "user": "sftpuser",
    "password": "$SFTP_PASSWORD",
    "root": "/public_html",
    "url": "http://localhost:8082",
    "wpCli": false
  }
}
JSON
chmod 600 connection.json
echo "Remotes up. See connection.json"

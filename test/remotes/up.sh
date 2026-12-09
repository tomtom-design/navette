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
# Self-signed, deliberately untrusted: CN does not match 127.0.0.1/localhost, ~1 year validity.
[ -f .keys/ftp-wp.crt ] || openssl req -x509 -newkey rsa:2048 -sha256 -days 365 -nodes \
  -keyout .keys/ftp-wp.key -out .keys/ftp-wp.crt -subj "/CN=ftp-wp.test" >/dev/null 2>&1
chmod 600 .keys/ftp-wp.key; chmod 644 .keys/ftp-wp.crt

touch .env; chmod 600 .env
grep -q '^SFTP_PASSWORD=' .env || echo "SFTP_PASSWORD=$(openssl rand -hex 12)" >> .env
grep -q '^FTP_PASSWORD=' .env || echo "FTP_PASSWORD=$(openssl rand -hex 12)" >> .env
# shellcheck disable=SC1091
SFTP_PASSWORD="$(grep '^SFTP_PASSWORD=' .env | cut -d= -f2)"
FTP_PASSWORD="$(grep '^FTP_PASSWORD=' .env | cut -d= -f2)"
FTP_TLS_FINGERPRINT="$(node -e "const {X509Certificate}=require('crypto');const fs=require('fs');console.log(new X509Certificate(fs.readFileSync('.keys/ftp-wp.crt')).fingerprint256)")"

docker compose up -d --build --wait

docker compose exec -T -u testsite ssh-wp navette-seed
docker compose exec -T -u sftpuser sftp-wp navette-seed
docker compose exec -T -u ftpuser ftp-wp navette-seed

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
  },
  "ftpWp": {
    "kind": "ftp",
    "host": "127.0.0.1",
    "port": 2121,
    "implicitPort": 2990,
    "user": "ftpuser",
    "password": "$FTP_PASSWORD",
    "root": "/public_html",
    "url": "http://localhost:8085",
    "tlsFingerprint256": "$FTP_TLS_FINGERPRINT",
    "tlsSubjectCN": "ftp-wp.test"
  },
  "ftpStrict": {
    "kind": "ftp",
    "host": "127.0.0.1",
    "port": 2122,
    "implicitPort": 2991,
    "user": "ftpuser",
    "password": "$FTP_PASSWORD",
    "root": "/public_html",
    "sessionReuse": "required",
    "tlsFingerprint256": "$FTP_TLS_FINGERPRINT",
    "tlsSubjectCN": "ftp-wp.test"
  }
}
JSON
chmod 600 connection.json
echo "Remotes up. See connection.json"

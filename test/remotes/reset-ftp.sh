#!/usr/bin/env bash
# Fresh ftp-wp + ftp-db (containers, database, volumes), ftp-wp re-seeded, and a fresh ftp-strict (FTPS
# requiring TLS session reuse, no database), WITHOUT touching the other remotes (another suite may be
# using them). Same pattern as reset-sftp.sh, but also bootstraps FTP_PASSWORD (.env) and the
# self-signed cert (.keys/ftp-wp.{crt,key}) itself if missing, since a checkout that predates the
# ftp-wp feature has no up.sh run to have created them.
# NAVETTE_REMOTES_DIR: act on another checkout's remotes (a git worktree drives the main checkout's).
# Never builds the shared image (--no-build): up.sh (or a one-off `docker compose build ftp-wp`)
# owns building proftpd into the image.
set -euo pipefail
cd "${NAVETTE_REMOTES_DIR:-$(dirname "$0")}"

mkdir -p .keys
# Self-signed, deliberately untrusted: CN does not match 127.0.0.1/localhost, ~1 year validity.
[ -f .keys/ftp-wp.crt ] || openssl req -x509 -newkey rsa:2048 -sha256 -days 365 -nodes \
  -keyout .keys/ftp-wp.key -out .keys/ftp-wp.crt -subj "/CN=ftp-wp.test" >/dev/null 2>&1
chmod 700 .keys; chmod 600 .keys/ftp-wp.key; chmod 644 .keys/ftp-wp.crt

touch .env; chmod 600 .env
grep -q '^FTP_PASSWORD=' .env || echo "FTP_PASSWORD=$(openssl rand -hex 12)" >> .env
export FTP_PASSWORD="$(grep '^FTP_PASSWORD=' .env | cut -d= -f2)"
export SFTP_PASSWORD="${SFTP_PASSWORD:-unused}"   # not touched by this script; the compose file requires it

docker compose rm --stop --force ftp-wp ftp-db ftp-strict
docker volume rm -f navette-remotes_ftp-db navette-remotes_ftp-home navette-remotes_ftp-strict-home >/dev/null 2>&1 || true
docker compose up -d --wait --no-build ftp-db ftp-wp ftp-strict
docker compose exec -T -u ftpuser ftp-wp navette-seed
# ftp-strict must refuse data connections that do not resume the TLS session: an image built before
# FTP_SESSION_REUSE existed would silently stay lenient.
if docker compose exec -T ftp-strict grep -q NoSessionReuseRequired /etc/proftpd/navette.conf; then
  echo "ftp-strict does not require TLS session reuse: the navette-remotes-wp image predates FTP_SESSION_REUSE." >&2
  echo "Rebuild it (docker compose build ftp-wp, or ./up.sh) and run this again." >&2
  exit 1
fi
# Merge the ftpWp and ftpStrict entries into connection.json (other entries kept), so a checkout without
# a fresh up.sh run has them.
FTP_PASSWORD="$FTP_PASSWORD" node -e '
const fs = require("fs");
const { X509Certificate } = require("crypto");
let conn = {};
try { conn = JSON.parse(fs.readFileSync("connection.json", "utf8")); } catch {}
conn.ftpWp = {
  kind: "ftp", host: "127.0.0.1", port: 2121, implicitPort: 2990, user: "ftpuser",
  password: process.env.FTP_PASSWORD, root: "/public_html", url: "http://localhost:8085",
  tlsFingerprint256: new X509Certificate(fs.readFileSync(".keys/ftp-wp.crt")).fingerprint256,
  tlsSubjectCN: "ftp-wp.test",
};
conn.ftpStrict = {
  kind: "ftp", host: "127.0.0.1", port: 2122, implicitPort: 2991, user: "ftpuser",
  password: process.env.FTP_PASSWORD, root: "/public_html", sessionReuse: "required",
  tlsFingerprint256: conn.ftpWp.tlsFingerprint256, tlsSubjectCN: "ftp-wp.test",
};
fs.writeFileSync("connection.json", JSON.stringify(conn, null, 2) + "\n", { mode: 0o600 });
'
chmod 600 connection.json
echo "ftp-wp and ftp-strict reset (other remotes untouched)"

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
SFTP_PASSWORD="${SFTP_PASSWORD:-unused}" FTP_PASSWORD="${FTP_PASSWORD:-unused}" docker compose down -v --remove-orphans
rm -f connection.json

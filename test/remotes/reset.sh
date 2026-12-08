#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
./down.sh
./up.sh

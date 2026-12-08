#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
K="$PWD/.keys/id_ed25519"
PW="$(grep '^SFTP_PASSWORD=' .env | cut -d= -f2)"
OPTS=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o IdentityAgent=none -o IdentitiesOnly=yes)
PASS=0; FAIL=0
ok()  { echo "PASS  $1"; PASS=$((PASS+1)); }
bad() { echo "FAIL  $1"; FAIL=$((FAIL+1)); }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# HTTP
check "ssh-wp HTTP 200 + WP content" bash -c "curl -fsS http://localhost:8081/ | grep -q 'SSH Remote Alpha Post'"
check "sftp-wp HTTP 200 + WP content" bash -c "curl -fsS http://localhost:8082/ | grep -q 'SFTP Remote Gamma Post'"

# SSH + wp-cli
out="$(ssh "${OPTS[@]}" -i "$K" -p 2222 -o IdentitiesOnly=yes testsite@127.0.0.1 'cd /sites/testsite && wp option get siteurl' 2>&1 || true)"
[ "$out" = "http://localhost:8081" ] && ok "ssh wp option get siteurl -> $out" || bad "ssh wp siteurl (got: $out)"
check "ssh password auth refused" bash -c "! ssh ${OPTS[*]} -p 2222 -o PubkeyAuthentication=no -o PreferredAuthentications=password -o BatchMode=yes testsite@127.0.0.1 true"
check "ssh user can write wp-content" ssh "${OPTS[@]}" -i "$K" -p 2222 testsite@127.0.0.1 'touch /sites/testsite/wp-content/.w && rm /sites/testsite/wp-content/.w'
# WP Engine gateway emulation: quotes are removed by an extra split ('a b' becomes two words: a,b, not a b,)
out="$(ssh "${OPTS[@]}" -i "$K" -p 2222 testsite@127.0.0.1 "printf %s, 'a b'" 2>&1 || true)"
[ "$out" = "a,b," ] && ok "ssh-wp re-splits commands like WP Engine's gateway ($out)" || bad "gateway emulation (got: $out)"
out="$(printf '<?php echo "stdin-" . (6*7);\n' | ssh "${OPTS[@]}" -i "$K" -p 2222 testsite@127.0.0.1 'cd /sites/testsite && wp eval-file -' 2>&1 || true)"
[ "$out" = "stdin-42" ] && ok "ssh wp eval-file - reads PHP from stdin ($out)" || bad "wp eval-file - (got: $out)"

# rsync (system openrsync and brew rsync if present)
for R in /usr/bin/rsync "$(command -v rsync || true)"; do
  [ -x "$R" ] || continue
  d="$TMP/$(basename "$(dirname "$R")")"; mkdir -p "$d"
  n="$("$R" -e "ssh ${OPTS[*]} -p 2222 -i '$K'" --dry-run -a -v testsite@127.0.0.1:/sites/testsite/wp-content/ "$d/" 2>&1 | grep -c 'navette-test' || true)"
  [ "$n" -gt 0 ] && ok "rsync dry-run via $R ($("$R" --version 2>&1 | head -1))" || bad "rsync dry-run via $R"
  [ "$R" = "$(command -v rsync || true)" ] && break
done

# SFTP with password via SSH_ASKPASS (no sshpass/expect needed)
cat > "$TMP/askpass.sh" <<ASK
#!/bin/sh
echo '$PW'
ASK
chmod +x "$TMP/askpass.sh"
sftp_run() { SSH_ASKPASS="$TMP/askpass.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=none sftp "${OPTS[@]}" -o PubkeyAuthentication=no -o PreferredAuthentications=password -o NumberOfPasswordPrompts=1 -P 2223 "$@"; }
echo '<?php echo "navette-bridge-ok-" . (6*7);' > "$TMP/smoke-test.php"
printf 'ls public_html\nput %s public_html/smoke-test.php\nls public_html/smoke-test.php\n' "$TMP/smoke-test.php" > "$TMP/b1"
sftp_out="$(sftp_run sftpuser@127.0.0.1 < "$TMP/b1" 2>&1 || true)"
echo "$sftp_out" | grep -q 'wp-config.php' && ok "sftp ls shows wp-config.php" || bad "sftp ls ($sftp_out)"
echo "$sftp_out" | grep -q 'smoke-test.php' && ok "sftp put php file" || bad "sftp put"
r="$(curl -fsS http://localhost:8082/smoke-test.php || true)"
[ "$r" = "navette-bridge-ok-42" ] && ok "uploaded php executes via HTTP ($r)" || bad "php exec (got: $r)"
printf 'rm public_html/smoke-test.php\n' > "$TMP/b2"
sftp_run sftpuser@127.0.0.1 < "$TMP/b2" >/dev/null 2>&1 && ok "sftp rm" || bad "sftp rm"
code="$(curl -s -o /dev/null -w '%{http_code}' http://localhost:8082/smoke-test.php)"
[ "$code" = 404 ] && ok "file gone (404)" || bad "file gone (http $code)"
# shell refused
if SSH_ASKPASS="$TMP/askpass.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=none ssh "${OPTS[@]}" -o PubkeyAuthentication=no -p 2223 sftpuser@127.0.0.1 'id' 2>&1 | grep -q 'uid='; then bad "sftp user got a shell (id ran)"; else ok "sftp user exec 'id' refused"; fi
if SSH_ASKPASS="$TMP/askpass.sh" SSH_ASKPASS_REQUIRE=force DISPLAY=none ssh -tt "${OPTS[@]}" -o PubkeyAuthentication=no -p 2223 sftpuser@127.0.0.1 </dev/null 2>&1 | grep -q 'uid=\|\$ '; then bad "interactive shell"; else ok "sftp user interactive shell refused"; fi
# DB not reachable from host
check "sftp-db not published" bash -c "! (echo > /dev/tcp/127.0.0.1/3306) 2>/dev/null"

echo "---- $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

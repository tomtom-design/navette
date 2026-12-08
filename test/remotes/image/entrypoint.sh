#!/bin/bash
# Roles (env ROLE): ssh = key-only shell host (WP Engine-like); sftp = chrooted SFTP-only host.
set -euo pipefail
: "${ROLE:?}" "${RUN_USER:?}" "${DOCROOT:?}"

if [ "$ROLE" = ssh ]; then
  # WP Engine layout: user owns /sites/<install>; php runs as that same user.
  id "$RUN_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash -U "$RUN_USER"
  usermod -p '*' "$RUN_USER"   # unlocked but no password: key auth only
  install -d -m 700 -o "$RUN_USER" -g "$RUN_USER" "/home/$RUN_USER/.ssh"
  install -m 600 -o "$RUN_USER" -g "$RUN_USER" /keys/id_ed25519.pub "/home/$RUN_USER/.ssh/authorized_keys"
  install -d -o "$RUN_USER" -g "$RUN_USER" "$DOCROOT"
  cat > /etc/ssh/sshd_navette.conf <<CONF
UsePAM yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitRootLogin no
AllowUsers $RUN_USER
Subsystem sftp internal-sftp
CONF
  # SSH_GATEWAY=wpe: every command goes through the WP Engine gateway emulation (extra shell-style split
  # of the command line, see wpe-gateway.sh). Unset: plain sshd.
  if [ "${SSH_GATEWAY:-}" = wpe ]; then
    echo "ForceCommand /usr/local/bin/navette-wpe-gateway" >> /etc/ssh/sshd_navette.conf
  fi
else
  # Shared-host style: no shell, chroot at /home/<user> (root-owned), docroot inside it.
  CHROOT="/home/$RUN_USER"
  id "$RUN_USER" >/dev/null 2>&1 || useradd -d "$CHROOT" -M -s /usr/sbin/nologin -U "$RUN_USER"
  echo "$RUN_USER:${SFTP_PASSWORD:?}" | chpasswd
  install -d -m 755 -o root -g root "$CHROOT"
  install -d -o "$RUN_USER" -g "$RUN_USER" "$DOCROOT"
  cat > /etc/ssh/sshd_navette.conf <<CONF
UsePAM yes
PasswordAuthentication yes
KbdInteractiveAuthentication no
PubkeyAuthentication no
PermitRootLogin no
AllowUsers $RUN_USER
Subsystem sftp internal-sftp
Match User $RUN_USER
  ChrootDirectory $CHROOT
  ForceCommand internal-sftp -u 0022
  AllowTcpForwarding no
  X11Forwarding no
  PermitTTY no
CONF
fi

if [ ! -f "$DOCROOT/wp-load.php" ]; then
  cp -a /usr/src/wordpress/. "$DOCROOT/"
  chown -R "$RUN_USER:$RUN_USER" "$DOCROOT"
fi

cat > /etc/apache2/sites-available/000-default.conf <<CONF
ServerName localhost
<VirtualHost *:80>
  DocumentRoot $DOCROOT
  <Directory $DOCROOT>
    AllowOverride All
    Require all granted
  </Directory>
</VirtualHost>
CONF

ssh-keygen -A >/dev/null
/usr/sbin/sshd -f /etc/ssh/sshd_navette.conf
export APACHE_RUN_USER="$RUN_USER" APACHE_RUN_GROUP="$RUN_USER"
exec "$@"

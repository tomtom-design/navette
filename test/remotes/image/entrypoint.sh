#!/bin/bash
# Roles (env ROLE): ssh = key-only shell host (WP Engine-like); sftp = chrooted SFTP-only host;
# ftp = chrooted FTP/FTPS-only host (explicit AUTH TLS + plain on one port, implicit TLS on another);
# FTP_SESSION_REUSE=required makes its FTPS data connections resume the control connection's TLS session.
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
elif [ "$ROLE" = ftp ]; then
  # Cheap shared host, FTP/FTPS-only: no shell, chroot at /home/<user> (root-owned, same layout
  # as the sftp role below), docroot inside it. proftpd (not sshd) serves this role: explicit
  # AUTH TLS (and plain FTP) on $FTP_PORT, implicit TLS on $FTP_IMPLICIT_PORT, both sharing the
  # same passive port range and the self-signed cert bind-mounted at /keys.
  CHROOT="/home/$RUN_USER"
  id "$RUN_USER" >/dev/null 2>&1 || useradd -d "$CHROOT" -M -s /usr/sbin/nologin -U "$RUN_USER"
  echo "$RUN_USER:${FTP_PASSWORD:?}" | chpasswd
  install -d -m 755 -o root -g root "$CHROOT"
  install -d -o "$RUN_USER" -g "$RUN_USER" "$DOCROOT"
  mkdir -p /var/log/proftpd
  : "${FTP_PORT:?}" "${FTP_IMPLICIT_PORT:?}" "${FTP_PASV_PORTS:?}"
  # FTP_SESSION_REUSE=required (ftp-strict): a data connection that does not resume the control
  # connection's TLS session is refused, proftpd's default (vsftpd and FileZilla Server do the same).
  # Unset (ftp-wp): NoSessionReuseRequired, lenient.
  case "${FTP_SESSION_REUSE:-}" in
    required) REUSE_OPT="" ;;
    "") REUSE_OPT="NoSessionReuseRequired" ;;
    *) echo "FTP_SESSION_REUSE must be 'required' or unset" >&2; exit 1 ;;
  esac
  cat > /etc/proftpd/navette.conf <<CONF
ServerName "navette-ftp"
ServerType standalone
DefaultServer on
SystemLog /var/log/proftpd/navette.log
<IfModule mod_dso.c>
  LoadModule mod_ls.c
  LoadModule mod_xfer.c
  LoadModule mod_tls.c
</IfModule>

Port $FTP_PORT
PassivePorts $FTP_PASV_PORTS
MasqueradeAddress 127.0.0.1
RequireValidShell off
UseReverseDNS off
DefaultRoot ~
<Limit LOGIN>
  AllowUser $RUN_USER
  DenyAll
</Limit>
<IfModule mod_tls.c>
  TLSEngine on
  TLSRequired off
  ${REUSE_OPT:+TLSOptions $REUSE_OPT}
  TLSRSACertificateFile /keys/ftp-wp.crt
  TLSRSACertificateKeyFile /keys/ftp-wp.key
  TLSVerifyClient off
</IfModule>

<VirtualHost 0.0.0.0>
  ServerName "navette-ftp-implicit"
  Port $FTP_IMPLICIT_PORT
  PassivePorts $FTP_PASV_PORTS
  MasqueradeAddress 127.0.0.1
  RequireValidShell off
  DefaultRoot ~
  <Limit LOGIN>
    AllowUser $RUN_USER
    DenyAll
  </Limit>
  <IfModule mod_tls.c>
    TLSEngine on
    TLSRequired on
    TLSOptions UseImplicitSSL${REUSE_OPT:+ $REUSE_OPT}
    TLSRSACertificateFile /keys/ftp-wp.crt
    TLSRSACertificateKeyFile /keys/ftp-wp.key
    TLSVerifyClient off
  </IfModule>
</VirtualHost>
CONF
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

if [ "$ROLE" = ftp ]; then
  /usr/sbin/proftpd -c /etc/proftpd/navette.conf
else
  ssh-keygen -A >/dev/null
  /usr/sbin/sshd -f /etc/ssh/sshd_navette.conf
fi
export APACHE_RUN_USER="$RUN_USER" APACHE_RUN_GROUP="$RUN_USER"
exec "$@"

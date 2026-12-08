FROM wordpress:php8.3-apache
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server rsync mariadb-client less curl ca-certificates \
      proftpd-basic proftpd-mod-crypto \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd /var/log/proftpd \
 && curl -fsSL -o /usr/local/bin/wp https://raw.githubusercontent.com/wp-cli/builds/gh-pages/phar/wp-cli.phar \
 && chmod +x /usr/local/bin/wp \
 && a2enmod rewrite
# WP Engine SSH gateway emulation (ssh-wp, SSH_GATEWAY=wpe): python3's shlex does the gateway's extra split.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -c 'import shlex'
COPY entrypoint.sh /usr/local/bin/navette-entrypoint
COPY seed.sh /usr/local/bin/navette-seed
COPY wpe-gateway.sh /usr/local/bin/navette-wpe-gateway
RUN chmod +x /usr/local/bin/navette-entrypoint /usr/local/bin/navette-seed /usr/local/bin/navette-wpe-gateway
ENTRYPOINT ["/usr/local/bin/navette-entrypoint"]
CMD ["apache2-foreground"]

#!/bin/bash
# Run inside the container AS the site user. Idempotent. Needs SITE_URL SITE_TITLE DB_HOST DOCROOT FLAVOR.
set -euo pipefail
export WP_CLI_CACHE_DIR=/tmp/wpcli-cache
cd "$DOCROOT"
wp() { command wp --path="$DOCROOT" "$@"; }

[ -f wp-config.php ] || {
  wp config create --dbname=wordpress --dbuser=wordpress --dbpass=wordpress --dbhost="$DB_HOST" --skip-check
  wp config set FS_METHOD direct
  wp config set DISABLE_WP_CRON true --raw
}
if wp core is-installed 2>/dev/null; then echo "already seeded"; exit 0; fi

wp core install --url="$SITE_URL" --title="$SITE_TITLE" --admin_user=admin \
  --admin_password=navette-admin --admin_email=admin@example.test --skip-email
wp rewrite structure '/%postname%/' --hard >/dev/null 2>&1 || true

# theme
T=wp-content/themes/navette-test
mkdir -p "$T"
cat > "$T/style.css" <<CSS
/*
Theme Name: Navette Test
Version: 1.0
*/
CSS
cat > "$T/functions.php" <<'PHP'
<?php
add_action('after_setup_theme', function () { add_theme_support('post-thumbnails'); add_theme_support('title-tag'); });
PHP
cat > "$T/index.php" <<'PHP'
<?php /* Navette test theme */ ?><!doctype html>
<html <?php language_attributes(); ?>><head><meta charset="utf-8"><?php wp_head(); ?></head>
<body><h1><?php bloginfo('name'); ?></h1>
<?php while (have_posts()) : the_post(); ?>
<article><h2><a href="<?php the_permalink(); ?>"><?php the_title(); ?></a></h2><?php the_content(); ?></article>
<?php endwhile; ?>
<?php wp_footer(); ?></body></html>
PHP
wp theme activate navette-test

# content (differs per flavor)
wp post delete 1 2 --force >/dev/null 2>&1 || true
SHARED=$(wp post create --post_status=publish --post_title="Shared Navette Post" --porcelain \
  --post_content="Shared post, flavor ${FLAVOR}. <a href=\"${SITE_URL}/about/\">About</a> <img alt=\"\" src=\"${SITE_URL}/wp-content/uploads/placeholder.png\">")
if [ "$FLAVOR" = ssh ]; then
  wp post create --post_status=publish --post_title="SSH Remote Alpha Post" --post_content="Only on the SSH remote." >/dev/null
  wp post create --post_status=publish --post_title="SSH Remote Beta Post" --post_content="Second SSH-only post." >/dev/null
  wp post create --post_type=page --post_status=publish --post_title="About SSH Remote" --post_name=about --post_content="About page of the SSH fake host." >/dev/null
  COLOR='60,120,220'
elif [ "$FLAVOR" = ftp ]; then
  wp post create --post_status=publish --post_title="FTP Remote Delta Post" --post_content="Only on the FTP remote." >/dev/null
  wp post create --post_type=page --post_status=publish --post_title="About FTP Remote" --post_name=about --post_content="About page of the FTP fake host." >/dev/null
  COLOR='60,200,120'
else
  wp post create --post_status=publish --post_title="SFTP Remote Gamma Post" --post_content="Only on the SFTP remote." >/dev/null
  wp post create --post_type=page --post_status=publish --post_title="About SFTP Remote" --post_name=about --post_content="About page of the SFTP fake host." >/dev/null
  COLOR='220,120,60'
fi
php -r '[$r,$g,$b]=array_map("intval",explode(",",$argv[1]));$i=imagecreatetruecolor(64,64);imagefill($i,0,0,imagecolorallocate($i,$r,$g,$b));imagepng($i,"/tmp/navette-test-image.png");' "$COLOR"
wp media import /tmp/navette-test-image.png --post_id="$SHARED" --title="Navette Test Image" --featured_image >/dev/null
wp option update navette_serialized "$(php -r 'echo json_encode(["url"=>$argv[1],"nested"=>["a"=>$argv[1],"b"=>[1,2,$argv[1]]]]);' "$SITE_URL")" --format=json
wp option update navette_flavor "$FLAVOR"
echo "seeded $FLAVOR"

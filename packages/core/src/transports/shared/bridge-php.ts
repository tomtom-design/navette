/*
 * Source of the temporary PHP database bridge (see bridge.ts for the client and the protocol).
 *
 * Security model (the file is short-lived but sits in a public docroot):
 *   - random 32-char name (160 bits), per-session 256-bit secret, absolute expiry baked in (15 min);
 *   - every request: POST + X-Navette-* headers, HMAC-SHA256 over action/flags/timestamp/nonce/sha256(body),
 *     compared with hash_equals; timestamp window ±120 s; nonces recorded under flock in a state file named
 *     from the secret, docroot first (replays refused, also across load-balanced web servers);
 *     nothing in the URL or query string;
 *   - an expired bridge deletes itself on the next hit; `X-Navette-Final: 1` deletes it after the response;
 *   - DB credentials are parsed from wp-config.php (no eval/include of it, no WordPress bootstrap) except
 *     for `flush`, which bootstraps WordPress with SHORTINIT to call wp_cache_flush();
 *   - request data is never evaluated: params are JSON (table names checked against SHOW TABLES); `import`
 *     executes the SQL statements of the signed body, which is the purpose of the bridge;
 *   - export through mysqli (utf8mb4, real_escape_string, hex for binary columns), streamed gzip, ending
 *     with mysqldump's `-- Dump completed` trailer only when complete.
 * Targets PHP >= 7.2 (WordPress 6.x minimum). Keep it free of `?>` and of output before headers.
 */
import { createHmac } from 'node:crypto';

export const BRIDGE_PROTOCOL_VERSION = 1;

/** Canonical string signed by the client (see signBridgeRequest). */
export const BRIDGE_SIGNATURE_PREFIX = 'navette-bridge-v1';

/** Accepted distance between a request's timestamp and the server clock (seconds). */
export const BRIDGE_WINDOW_SECONDS = 120;

/** Name of the bridge's request-state file (docroot first, then the server's temp dirs). */
export function bridgeStateFileName(secret: string): string {
  return `.nvb-${createHmac('sha256', secret).update('state').digest('hex').slice(0, 32)}`;
}

const PHP_TEMPLATE = String.raw`<?php
/*
 * Navette temporary database bridge (generated %%GENERATED%%, expires %%EXPIRES_ISO%%).
 * Uploaded over SFTP or FTP for a single database operation and deleted right after. Safe to delete at any time:
 * it refuses unsigned, expired and replayed requests and deletes itself once expired.
 */
error_reporting(0);
@ini_set('display_errors', '0');
if (function_exists('mysqli_report')) { mysqli_report(MYSQLI_REPORT_OFF); }

define('NAVETTE_BRIDGE_VERSION', %%VERSION%%);
define('NAVETTE_BRIDGE_NAME', '%%NAME%%');
define('NAVETTE_BRIDGE_EXPIRES', %%EXPIRES%%);
define('NAVETTE_BRIDGE_SECRET', '%%SECRET%%');
define('NAVETTE_BRIDGE_WINDOW', %%WINDOW%%);

function navette_bridge_headers($status, $type) {
  if (headers_sent()) { return; }
  http_response_code($status);
  header('Content-Type: ' . $type);
  header('Cache-Control: no-store, private');
  header('X-Robots-Tag: noindex, nofollow');
  header('X-Content-Type-Options: nosniff');
  header('X-Navette-Bridge: ' . NAVETTE_BRIDGE_VERSION);
  header('X-Navette-Time: ' . time());
}

function navette_bridge_respond($status, $data) {
  navette_bridge_headers($status, 'application/json; charset=utf-8');
  echo json_encode($data, JSON_PARTIAL_OUTPUT_ON_ERROR | JSON_UNESCAPED_SLASHES);
  exit;
}

function navette_bridge_fail($status, $code, $message, $extra = array()) {
  navette_bridge_respond($status, array_merge(array('ok' => false, 'code' => $code, 'error' => $message, 'time' => time()), $extra));
}

/*
 * Request state (used nonces, "closed" marker). The name derives from the secret (unguessable, the client
 * computes it too). The docroot comes first: it is shared by every web server of a load-balanced host,
 * where a per-server temp dir would let a request be replayed on another node.
 */
function navette_bridge_state_files() {
  $name = 'nvb-' . substr(hash_hmac('sha256', 'state', NAVETTE_BRIDGE_SECRET), 0, 32);
  $out = array(__DIR__ . '/.' . $name);
  foreach (array(@sys_get_temp_dir(), @ini_get('upload_tmp_dir')) as $dir) {
    if (is_string($dir) && $dir !== '') { $out[] = rtrim($dir, '/\\') . '/' . $name; }
  }
  return $out;
}

/** Open a state file for update, never through a symlink; created 0600 (umask), no chmod by path. */
function navette_bridge_open_state($file) {
  if (@is_link($file)) { return false; }
  $old = umask(0077);
  $fh = @fopen($file, 'x+');
  umask($old);
  if (!$fh) { $fh = @fopen($file, 'r+'); }
  if (!$fh) { return false; }
  // The opened file must be the regular file at that path (a symlink swapped in meanwhile is refused).
  $a = @fstat($fh);
  $b = @lstat($file);
  if (!$a || !$b || $a['ino'] !== $b['ino'] || $a['dev'] !== $b['dev'] || ($b['mode'] & 0170000) !== 0100000) { fclose($fh); return false; }
  return $fh;
}

/** Run $fn($content, $fh) on the first usable state file, under an exclusive lock. */
function navette_bridge_with_state($fn) {
  foreach (navette_bridge_state_files() as $file) {
    $fh = navette_bridge_open_state($file);
    if (!$fh) { continue; }
    if (!@flock($fh, LOCK_EX)) { fclose($fh); continue; }
    $seen = stream_get_contents($fh);
    $r = $fn(is_string($seen) ? $seen : '', $fh);
    fflush($fh);
    flock($fh, LOCK_UN);
    fclose($fh);
    if ($r !== null) { return $r; }
  }
  return 'nostate';
}

/** Delete this file; the state goes too only once the file is really gone, otherwise it is marked closed. */
function navette_bridge_self_delete() {
  @unlink(__FILE__);
  clearstatcache();
  if (!is_file(__FILE__)) {
    foreach (navette_bridge_state_files() as $f) { if (@is_link($f) || @is_file($f)) { @unlink($f); } }
    return true;
  }
  navette_bridge_with_state(function ($seen, $fh) {
    fseek($fh, 0, SEEK_END);
    return fwrite($fh, "closed\n") === 7 ? 'ok' : null;
  });
  return false;
}

/** Record a nonce; 'ok', 'replay', 'closed' or 'nostate'. */
function navette_bridge_use_nonce($nonce) {
  // Every existing state file counts (the usable one can change, e.g. a docroot that becomes writable).
  foreach (navette_bridge_state_files() as $file) {
    if (@is_link($file) || !@is_file($file)) { continue; }
    $seen = @file_get_contents($file);
    if (!is_string($seen)) { continue; }
    if (strpos($seen, "closed\n") !== false) { return 'closed'; }
    if (strpos($seen, $nonce) !== false) { return 'replay'; }
  }
  return navette_bridge_with_state(function ($seen, $fh) use ($nonce) {
    if (strpos($seen, "closed\n") !== false) { return 'closed'; }
    if (strpos($seen, $nonce) !== false) { return 'replay'; }
    fseek($fh, 0, SEEK_END);
    return fwrite($fh, $nonce . "\n") === strlen($nonce) + 1 ? 'ok' : null;
  });
}

function navette_bridge_header($name) {
  $key = 'HTTP_X_NAVETTE_' . $name;
  return isset($_SERVER[$key]) ? (string) $_SERVER[$key] : '';
}

// ---------------------------------------------------------------------------------------------------
// wp-config.php (parsed, never included)
// ---------------------------------------------------------------------------------------------------

function navette_bridge_str_re() {
  return "'(?:[^'\\\\]|\\\\.)*'|\"(?:[^\"\\\\]|\\\\.)*\"";
}

function navette_bridge_unquote($s) {
  $q = $s[0];
  $inner = substr($s, 1, -1);
  if ($q === "'") { return strtr($inner, array("\\\\" => "\\", "\\'" => "'")); }
  if (preg_match('/(?<!\\\\)\$/', $inner)) { return null; }
  return stripcslashes($inner);
}

function navette_bridge_getenv($name) {
  $v = getenv($name);
  if ($v === false && isset($_ENV[$name])) { $v = (string) $_ENV[$name]; }
  if ($v === false && isset($_SERVER[$name]) && is_string($_SERVER[$name])) { $v = $_SERVER[$name]; }
  return $v === false ? null : $v;
}

/** Evaluate a wp-config value: literals, getenv(), getenv_docker(), $_ENV/$_SERVER, joined by ?: / ??. */
function navette_bridge_eval($expr) {
  $str = navette_bridge_str_re();
  $term = "$str|getenv_docker\\s*\\(\\s*(?:$str)\\s*,\\s*(?:$str)\\s*\\)|getenv\\s*\\(\\s*(?:$str)\\s*\\)|\\\$_(?:ENV|SERVER)\\s*\\[\\s*(?:$str)\\s*\\]|true|false|null|-?\\d+(?:\\.\\d+)?|\\?:|\\?\\?";
  $expr = trim($expr);
  if (!preg_match_all("~\\s*($term)\\s*~iA", $expr, $m) || strlen(implode('', $m[0])) !== strlen($expr)) {
    return array(false, null);
  }
  $value = null;
  $op = null;
  $first = true;
  foreach ($m[1] as $tok) {
    if ($tok === '?:' || $tok === '??') { $op = $tok; continue; }
    if (!preg_match_all("~$str~", $tok, $q)) { $q = array(array()); }
    $lower = strtolower($tok);
    if ($tok[0] === "'" || $tok[0] === '"') { $v = navette_bridge_unquote($tok); if ($v === null) { return array(false, null); } }
    elseif (strpos($lower, 'getenv_docker') === 0) {
      $env = navette_bridge_unquote($q[0][0]);
      $v = navette_bridge_getenv($env);
      if ($v === null || $v === '') {
        $file = navette_bridge_getenv($env . '_FILE');
        $v = ($file !== null && $file !== '' && is_readable($file)) ? rtrim((string) file_get_contents($file), "\r\n") : navette_bridge_unquote($q[0][1]);
      }
    }
    elseif (strpos($lower, 'getenv') === 0) { $v = navette_bridge_getenv(navette_bridge_unquote($q[0][0])); }
    elseif ($tok[0] === '$') {
      $k = navette_bridge_unquote($q[0][0]);
      $arr = stripos($tok, '$_ENV') === 0 ? $_ENV : $_SERVER;
      $v = isset($arr[$k]) ? $arr[$k] : null;
    }
    elseif ($lower === 'true') { $v = true; }
    elseif ($lower === 'false') { $v = false; }
    elseif ($lower === 'null') { $v = null; }
    else { $v = $tok + 0; }
    if ($first) { $value = $v; $first = false; }
    elseif ($op === '?:') { $value = $value ? $value : $v; }
    elseif ($op === '??') { $value = $value !== null ? $value : $v; }
    else { return array(false, null); }
    $op = null;
  }
  return array(!$first, $value);
}

/** The code with string contents and PHP tags blanked out (same offsets as the input). */
function navette_bridge_code_only($src) {
  $str = navette_bridge_str_re();
  $code = preg_replace_callback("~$str~s", function ($m) { return $m[0][0] . str_repeat('x', strlen($m[0]) - 2) . $m[0][0]; }, $src);
  return preg_replace_callback('~<\?(?:php|=)?|\?\x3e~i', function ($m) { return str_repeat(' ', strlen($m[0])); }, $code);
}

/** True when the statement at $offset runs conditionally: inside a block, or after if/else/case/?/&&/|| in its statement. */
function navette_bridge_conditional($code, $offset) {
  $pre = substr($code, 0, $offset);
  if (substr_count($pre, '{') !== substr_count($pre, '}')) { return true; }
  $open = preg_match_all('~\b(?:if|switch|while|for|foreach)\s*(\((?:[^()]++|(?1))*\))\s*:~i', $pre);
  $close = preg_match_all('~\bend(?:if|switch|while|for|foreach)\b~i', $pre);
  if ($open !== $close) { return true; }
  $cut = -1;
  foreach (array(';', '{', '}') as $c) { $p = strrpos($pre, $c); if ($p !== false && $p > $cut) { $cut = $p; } }
  return preg_match('~\b(?:if|else|elseif|case|default|and|or|xor)\b|\?|&&|\|\|~i', substr($pre, $cut + 1)) === 1;
}

/*
 * A wp-config.php serving several environments (if/switch on the host name, defines repeated) cannot be
 * read without running it: refuse rather than pick another environment's database.
 */
function navette_bridge_config_guard($src, $code) {
  $seen = array();
  if (preg_match_all('~\b(?i:define)\s*\(\s*([\'"])(DB_[A-Z0-9_]*|WP_HOME|WP_SITEURL)\1~', $src, $dm, PREG_SET_ORDER | PREG_OFFSET_CAPTURE)) {
    foreach ($dm as $d) {
      $off = $d[0][1];
      if (strcasecmp(substr($code, $off, 6), 'define') !== 0) { continue; }
      $n = $d[2][0];
      if (isset($seen[$n])) { navette_bridge_fail(500, 'CONFIG_UNSUPPORTED', "$n is defined more than once in wp-config.php: configurations that serve several environments are not supported"); }
      $seen[$n] = true;
      if (navette_bridge_conditional($code, $off)) { navette_bridge_fail(500, 'CONFIG_UNSUPPORTED', "$n is defined conditionally in wp-config.php: configurations that serve several environments are not supported"); }
    }
  }
  $n = preg_match_all('~\$table_prefix\s*(?:\.|\?\?)?=(?!=)~', $code, $tm, PREG_OFFSET_CAPTURE);
  if ($n > 1) { navette_bridge_fail(500, 'CONFIG_UNSUPPORTED', '$table_prefix is assigned more than once in wp-config.php: configurations that serve several environments are not supported'); }
  if ($n === 1 && navette_bridge_conditional($code, $tm[0][0][1])) { navette_bridge_fail(500, 'CONFIG_UNSUPPORTED', '$table_prefix is assigned conditionally in wp-config.php: configurations that serve several environments are not supported'); }
  return $n === 1 ? $tm[0][0][1] : -1;
}

function navette_bridge_wp_config_file() {
  if (is_file(__DIR__ . '/wp-config.php')) { return __DIR__ . '/wp-config.php'; }
  $up = dirname(__DIR__);
  if (is_file($up . '/wp-config.php') && !is_file($up . '/wp-settings.php')) { return $up . '/wp-config.php'; }
  return null;
}

function navette_bridge_config() {
  static $cfg = null;
  if ($cfg !== null) { return $cfg; }
  $file = navette_bridge_wp_config_file();
  if ($file === null) { navette_bridge_fail(500, 'NOT_WORDPRESS', 'wp-config.php not found next to the bridge'); }
  $src = @file_get_contents($file);
  if (!is_string($src)) { navette_bridge_fail(500, 'CONFIG_UNREADABLE', 'wp-config.php is not readable'); }
  $str = navette_bridge_str_re();
  // Drop comments, keep string literals.
  $src = preg_replace_callback("~($str)|/\\*.*?\\*/|(?://|#)[^\\r\\n]*~s", function ($m) { return (isset($m[1]) && $m[1] !== '') ? $m[1] : ' '; }, $src);
  $code = navette_bridge_code_only($src);
  $prefixAt = navette_bridge_config_guard($src, $code);
  $val = "(?:$str|\\((?:$str|[^'\"()])*\\)|[^'\"();])+";
  $defs = array();
  if (preg_match_all("~\\b(?i:define)\\s*\\(\\s*(['\"])([A-Z_][A-Z0-9_]*)\\1\\s*,\\s*($val)\\)~", $src, $mm, PREG_SET_ORDER | PREG_OFFSET_CAPTURE)) {
    foreach ($mm as $d) {
      // Skip "define(" text inside a string literal.
      if (strcasecmp(substr($code, $d[0][1], 6), 'define') !== 0) { continue; }
      if (!array_key_exists($d[2][0], $defs)) { $defs[$d[2][0]] = $d[3][0]; }
    }
  }
  $get = function ($name, $required) use ($defs) {
    if (!array_key_exists($name, $defs)) {
      if ($required) { navette_bridge_fail(500, 'CONFIG_UNSUPPORTED', "$name is not defined in wp-config.php"); }
      return null;
    }
    $r = navette_bridge_eval($defs[$name]);
    if (!$r[0]) {
      if ($required) { navette_bridge_fail(500, 'CONFIG_UNSUPPORTED', "Cannot read $name from wp-config.php (unsupported expression)"); }
      return null;
    }
    return $r[1];
  };
  $prefix = 'wp_';
  if ($prefixAt >= 0) {
    if (!preg_match("~\\G\\\$table_prefix\\s*=\\s*($val);~", $src, $pm, 0, $prefixAt)) { navette_bridge_fail(500, 'CONFIG_UNSUPPORTED', 'Cannot read $table_prefix from wp-config.php'); }
    $r = navette_bridge_eval($pm[1]);
    if (!$r[0] || !is_string($r[1])) { navette_bridge_fail(500, 'CONFIG_UNSUPPORTED', 'Cannot read $table_prefix from wp-config.php'); }
    $prefix = $r[1];
  }
  if (!preg_match('/^[A-Za-z0-9_]+$/', $prefix)) { navette_bridge_fail(500, 'CONFIG_UNSUPPORTED', 'Unsupported $table_prefix'); }
  $cfg = array(
    'name' => (string) $get('DB_NAME', true),
    'user' => (string) $get('DB_USER', true),
    'password' => (string) $get('DB_PASSWORD', true),
    'host' => (string) $get('DB_HOST', true),
    'prefix' => $prefix,
    'multisite' => (bool) $get('MULTISITE', false),
    'home' => $get('WP_HOME', false),
    'siteurl' => $get('WP_SITEURL', false),
  );
  return $cfg;
}

/** DB_HOST → host, port, socket (same rules as wpdb::parse_db_host). */
function navette_bridge_parse_host($host) {
  $socket = null;
  $port = null;
  $pos = strpos($host, ':/');
  if ($pos !== false) { $socket = substr($host, $pos + 1); $host = substr($host, 0, $pos); }
  if (substr_count($host, ':') > 1) {
    if (preg_match('#^(?:\[)?(?P<host>[0-9a-fA-F:]+)(?:\]:(?P<port>[\d]+))?#', $host, $m)) { $host = '[' . $m['host'] . ']'; if (!empty($m['port'])) { $port = (int) $m['port']; } }
  } elseif (preg_match('#^(?P<host>[^:/]*)(?::(?P<port>[\d]+))?#', $host, $m)) {
    $host = $m['host'];
    if (!empty($m['port'])) { $port = (int) $m['port']; }
  }
  if ($host === '') { $host = 'localhost'; }
  return array($host, $port, $socket);
}

function navette_bridge_db() {
  static $db = null;
  if ($db !== null) { return $db; }
  if (!class_exists('mysqli')) { navette_bridge_fail(500, 'NO_MYSQLI', 'The mysqli extension is not available'); }
  $cfg = navette_bridge_config();
  list($host, $port, $socket) = navette_bridge_parse_host($cfg['host']);
  $db = mysqli_init();
  @$db->options(MYSQLI_OPT_CONNECT_TIMEOUT, 15);
  if (!@$db->real_connect($host, $cfg['user'], $cfg['password'], $cfg['name'], $port, $socket)) {
    navette_bridge_fail(500, 'DB_CONNECT_FAILED', 'Cannot connect to the database: ' . mysqli_connect_error());
  }
  if (!$db->set_charset('utf8mb4')) { $db->set_charset('utf8'); }
  $db->query("SET SESSION time_zone = '+00:00'");
  return $db;
}

function navette_bridge_q($db, $sql) {
  $r = $db->query($sql);
  if ($r === false) { navette_bridge_fail(500, 'SQL_ERROR', $db->error); }
  return $r;
}

function navette_bridge_ident($name) {
  return '` + "`" + String.raw`' . str_replace('` + "`" + String.raw`', '` + "``" + String.raw`', $name) . '` + "`" + String.raw`';
}

function navette_bridge_tables($db) {
  $out = array();
  $r = navette_bridge_q($db, "SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
  while ($row = $r->fetch_row()) { $out[] = $row[0]; }
  $r->free();
  sort($out, SORT_STRING);
  return $out;
}

// ---------------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------------

function navette_bridge_action_probe() {
  $cfg = navette_bridge_config();
  $db = navette_bridge_db();
  $opts = array();
  $r = $db->query('SELECT option_name, option_value FROM ' . navette_bridge_ident($cfg['prefix'] . 'options') . " WHERE option_name IN ('home', 'siteurl')");
  if ($r === false) { navette_bridge_fail(500, 'NOT_WORDPRESS', 'Cannot read the options table: ' . $db->error); }
  while ($row = $r->fetch_row()) { $opts[$row[0]] = $row[1]; }
  $r->free();
  if (!isset($opts['home'])) { navette_bridge_fail(500, 'NOT_WORDPRESS', 'The options table has no home URL'); }
  $version = null;
  $vf = @file_get_contents(__DIR__ . '/wp-includes/version.php');
  if (is_string($vf) && preg_match("/\\\$wp_version\\s*=\\s*'([^']+)'/", $vf, $vm)) { $version = $vm[1]; }
  $abspath = realpath(__DIR__);
  navette_bridge_respond(200, array(
    'ok' => true,
    'home' => is_string($cfg['home']) && $cfg['home'] !== '' ? $cfg['home'] : $opts['home'],
    'siteurl' => is_string($cfg['siteurl']) && $cfg['siteurl'] !== '' ? $cfg['siteurl'] : (isset($opts['siteurl']) ? $opts['siteurl'] : $opts['home']),
    'abspath' => rtrim($abspath === false ? __DIR__ : $abspath, '/'),
    'prefix' => $cfg['prefix'],
    'multisite' => $cfg['multisite'],
    'version' => $version,
    'php' => PHP_VERSION,
    'mysql' => $db->server_info,
  ));
}

function navette_bridge_action_tables() {
  $db = navette_bridge_db();
  $r = navette_bridge_q($db, "SELECT TABLE_NAME, COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME");
  $out = array();
  while ($row = $r->fetch_row()) { $out[] = array('name' => $row[0], 'bytes' => (int) $row[1]); }
  $r->free();
  navette_bridge_respond(200, array('ok' => true, 'tables' => $out));
}

function navette_bridge_string_list($params, $key) {
  if (!isset($params[$key])) { return null; }
  if (!is_array($params[$key])) { navette_bridge_fail(400, 'BAD_PARAMS', "$key must be a list"); }
  $out = array();
  foreach ($params[$key] as $v) {
    if (!is_string($v)) { navette_bridge_fail(400, 'BAD_PARAMS', "$key must be a list of names"); }
    $out[] = $v;
  }
  return $out;
}

function navette_bridge_action_export($params) {
  $db = navette_bridge_db();
  $all = navette_bridge_tables($db);
  $include = navette_bridge_string_list($params, 'tables');
  $exclude = navette_bridge_string_list($params, 'exclude');
  $tables = $all;
  if ($include !== null) {
    foreach ($include as $t) { if (!in_array($t, $all, true)) { navette_bridge_fail(400, 'UNKNOWN_TABLE', "Unknown table $t"); } }
    $tables = array_values(array_filter($all, function ($t) use ($include) { return in_array($t, $include, true); }));
  }
  if ($exclude !== null) { $tables = array_values(array_filter($tables, function ($t) use ($exclude) { return !in_array($t, $exclude, true); })); }

  $db->query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  $db->query('START TRANSACTION WITH CONSISTENT SNAPSHOT');

  while (ob_get_level() > 0) { @ob_end_clean(); }
  @ini_set('zlib.output_compression', '0');
  $gz = function_exists('deflate_init') ? deflate_init(ZLIB_ENCODING_GZIP, array('level' => 6)) : false;
  navette_bridge_headers(200, 'application/octet-stream');
  header('X-Navette-Encoding: ' . ($gz ? 'gzip' : 'identity'));
  header('X-Accel-Buffering: no');
  $buf = '';
  $emit = function ($s, $finish = false) use (&$buf, $gz) {
    $buf .= $s;
    if (!$finish && strlen($buf) < 262144) { return; }
    $out = $gz ? deflate_add($gz, $buf, $finish ? ZLIB_FINISH : ZLIB_NO_FLUSH) : $buf;
    $buf = '';
    if ($out !== '' && $out !== false) { echo $out; @flush(); }
  };
  $abort = function ($message) use ($emit) {
    $emit("\n-- NAVETTE EXPORT FAILED: " . str_replace(array("\r", "\n"), ' ', $message) . "\n", true);
    exit;
  };

  $emit("-- Navette bridge dump (protocol " . NAVETTE_BRIDGE_VERSION . ")\n-- Server version\t" . $db->server_info . "\n\n");
  $emit("/*!40101 SET NAMES utf8mb4 */;\n/*!40103 SET TIME_ZONE='+00:00' */;\n/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;\n/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;\n/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;\n/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;\n");

  $numeric = array(0, 1, 2, 3, 4, 5, 8, 9, 13, 246);
  $stringy = array(15, 249, 250, 251, 252, 253, 254);
  foreach ($tables as $t) {
    $id = navette_bridge_ident($t);
    $r = $db->query('SHOW CREATE TABLE ' . $id);
    if ($r === false) { $abort('SHOW CREATE TABLE ' . $t . ': ' . $db->error); }
    $row = $r->fetch_row();
    $r->free();
    $emit("\n--\n-- Table structure for table $id\n--\n\nDROP TABLE IF EXISTS $id;\n" . $row[1] . ";\n\n--\n-- Dumping data for table $id\n--\n\n");
    $r = $db->query('SELECT * FROM ' . $id, MYSQLI_USE_RESULT);
    if ($r === false) { $abort('SELECT ' . $t . ': ' . $db->error); }
    $kinds = array();
    foreach ($r->fetch_fields() as $f) {
      if (in_array($f->type, $numeric, true)) { $kinds[] = 'n'; }
      elseif ($f->type === 16 || $f->type === 255 || (in_array($f->type, $stringy, true) && (int) $f->charsetnr === 63)) { $kinds[] = 'x'; }
      else { $kinds[] = 's'; }
    }
    $emit("/*!40000 ALTER TABLE $id DISABLE KEYS */;\n");
    $stmt = '';
    while ($row = $r->fetch_row()) {
      $vals = array();
      foreach ($row as $i => $v) {
        if ($v === null) { $vals[] = 'NULL'; }
        elseif ($kinds[$i] === 'n' && preg_match('/^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/', $v)) { $vals[] = $v; }
        elseif ($kinds[$i] === 'x') { $vals[] = $v === '' ? "''" : '0x' . bin2hex($v); }
        else { $vals[] = "'" . $db->real_escape_string($v) . "'"; }
      }
      $tuple = '(' . implode(',', $vals) . ')';
      $stmt = $stmt === '' ? "INSERT INTO $id VALUES $tuple" : $stmt . ',' . $tuple;
      if (strlen($stmt) >= 1048576) { $emit($stmt . ";\n"); $stmt = ''; }
    }
    $failed = $db->errno ? $db->error : null;
    $r->free();
    if ($failed !== null) { $abort('Reading ' . $t . ': ' . $failed); }
    if ($stmt !== '') { $emit($stmt . ";\n"); }
    $emit("/*!40000 ALTER TABLE $id ENABLE KEYS */;\n");
  }
  $db->query('COMMIT');
  $emit("\n/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;\n/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;\n/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;\n/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;\n\n");
  $emit('-- Dump completed on ' . gmdate('Y-m-d H:i:s') . "\n", true);
  exit;
}

function navette_bridge_action_import($body) {
  $db = navette_bridge_db();
  foreach (array("SET SESSION sql_mode = 'NO_AUTO_VALUE_ON_ZERO'", 'SET SESSION foreign_key_checks = 0', 'SET SESSION unique_checks = 0') as $s) { $db->query($s); }
  $len = strlen($body);
  $off = 0;
  $n = 0;
  while ($off < $len) {
    if ($off + 4 > $len) { navette_bridge_fail(400, 'BAD_BODY', 'Truncated statement frame'); }
    $u = unpack('N', substr($body, $off, 4));
    $l = $u[1];
    $off += 4;
    if ($l <= 0 || $off + $l > $len) { navette_bridge_fail(400, 'BAD_BODY', 'Truncated statement frame'); }
    $sql = substr($body, $off, $l);
    $off += $l;
    // 1065 = empty query: a statement that is only a comment for this server (e.g. MariaDB's
    // "/*M!...*/" on MySQL), which the mysql client would skip too.
    if (!$db->real_query($sql) && $db->errno !== 1065) {
      navette_bridge_fail(500, 'SQL_ERROR', 'Statement ' . ($n + 1) . ' of this chunk failed: ' . $db->error, array('statement' => $n + 1, 'errno' => $db->errno));
    }
    $res = $db->store_result();
    if ($res instanceof mysqli_result) { $res->free(); }
    $n++;
  }
  // Dumps run "set autocommit=0" ... "commit" per table; a chunk may end in between, and closing the
  // connection would roll that back. Commit what this chunk did (no-op in autocommit mode).
  if (!$db->query('COMMIT')) {
    navette_bridge_fail(500, 'SQL_ERROR', 'COMMIT failed: ' . $db->error, array('statement' => $n, 'errno' => $db->errno));
  }
  navette_bridge_respond(200, array('ok' => true, 'statements' => $n));
}

/** Authenticate the request; returns [action, params, body]. Exits on any failure. */
function navette_bridge_authenticate() {
  if (time() > NAVETTE_BRIDGE_EXPIRES) {
    navette_bridge_self_delete();
    navette_bridge_fail(410, 'EXPIRED', 'This bridge has expired');
  }
  if (!isset($_SERVER['REQUEST_METHOD']) || $_SERVER['REQUEST_METHOD'] !== 'POST') { navette_bridge_fail(405, 'METHOD', 'POST only'); }
  $sig = navette_bridge_header('SIGNATURE');
  if ($sig === '') { navette_bridge_fail(401, 'UNSIGNED', 'Missing signature'); }
  $action = navette_bridge_header('ACTION');
  $ts = navette_bridge_header('TIMESTAMP');
  $nonce = navette_bridge_header('NONCE');
  $final = navette_bridge_header('FINAL');
  $enc = navette_bridge_header('ENCODING');
  // D: "$" must not match before a trailing newline.
  if (!preg_match('/^[a-z]{1,16}$/D', $action) || !preg_match('/^[0-9]{1,12}$/D', $ts) || !preg_match('/^[a-f0-9]{32}$/D', $nonce)
      || !preg_match('/^[01]$/D', $final) || !preg_match('/^(gzip|identity)$/D', $enc) || !preg_match('/^[a-f0-9]{64}$/D', $sig)) {
    navette_bridge_fail(400, 'BAD_REQUEST', 'Malformed signature headers');
  }
  $body = file_get_contents('php://input');
  if (!is_string($body)) { $body = ''; }
  $canonical = implode("\n", array('%%SIGNATURE_PREFIX%%', NAVETTE_BRIDGE_NAME, $action, $ts, $nonce, $final, $enc, hash('sha256', $body)));
  if (!hash_equals(hash_hmac('sha256', $canonical, NAVETTE_BRIDGE_SECRET), $sig)) { navette_bridge_fail(403, 'BAD_SIGNATURE', 'Invalid signature'); }
  if (abs(time() - (int) $ts) > NAVETTE_BRIDGE_WINDOW) { navette_bridge_fail(403, 'STALE', 'Request timestamp outside the allowed window'); }
  $used = navette_bridge_use_nonce($nonce);
  if ($used === 'replay') { navette_bridge_fail(403, 'REPLAY', 'Request already used'); }
  if ($used === 'closed') { navette_bridge_fail(410, 'CLOSED', 'This bridge was closed but could not delete itself; delete it over SFTP or FTP'); }
  if ($used !== 'ok') { navette_bridge_fail(500, 'NO_STATE', 'Cannot record request nonces (neither the docroot nor a temp directory is writable)'); }
  if ($final === '1') { register_shutdown_function('navette_bridge_self_delete'); }
  if ($enc === 'gzip' && $body !== '') {
    $body = function_exists('gzdecode') ? @gzdecode($body) : false;
    if (!is_string($body)) { navette_bridge_fail(400, 'BAD_BODY', 'Body is not valid gzip'); }
  }
  @set_time_limit(0);
  @ignore_user_abort(false);
  return array($action, $body);
}

// ---- main (everything above only defines functions) ----
list($navette_bridge_action, $navette_bridge_body) = navette_bridge_authenticate();
switch ($navette_bridge_action) {
  case 'ping':
    navette_bridge_respond(200, array('ok' => true, 'bridge' => NAVETTE_BRIDGE_VERSION, 'php' => PHP_VERSION, 'zlib' => function_exists('gzdecode') && function_exists('deflate_init'), 'mysqli' => class_exists('mysqli'), 'expires' => NAVETTE_BRIDGE_EXPIRES));
    break;
  case 'cleanup':
    navette_bridge_respond(200, array('ok' => true, 'deleted' => navette_bridge_self_delete()));
    break;
  case 'probe':
    navette_bridge_action_probe();
    break;
  case 'tables':
    navette_bridge_action_tables();
    break;
  case 'export':
    $navette_bridge_params = $navette_bridge_body === '' ? array() : json_decode($navette_bridge_body, true);
    if (!is_array($navette_bridge_params)) { navette_bridge_fail(400, 'BAD_PARAMS', 'Params must be a JSON object'); }
    navette_bridge_action_export($navette_bridge_params);
    break;
  case 'import':
    navette_bridge_action_import($navette_bridge_body);
    break;
  case 'flush':
    // WordPress must load in the global scope (wp-config.php sets globals): SHORTINIT stops after the
    // object cache is started, so plugins and themes never run.
    if (!is_file(__DIR__ . '/wp-load.php')) { navette_bridge_respond(200, array('ok' => true, 'flushed' => false, 'reason' => 'wp-load.php not found next to the bridge')); }
    if (!defined('SHORTINIT')) { define('SHORTINIT', true); }
    ob_start();
    require __DIR__ . '/wp-load.php';
    while (ob_get_level() > 0) { @ob_end_clean(); }
    $navette_bridge_ext = function_exists('wp_using_ext_object_cache') ? (bool) wp_using_ext_object_cache() : false;
    $navette_bridge_flushed = function_exists('wp_cache_flush') ? (bool) wp_cache_flush() : false;
    navette_bridge_respond(200, array('ok' => true, 'flushed' => $navette_bridge_flushed, 'persistent' => $navette_bridge_ext));
    break;
  default:
    navette_bridge_fail(400, 'BAD_ACTION', 'Unknown action');
}
`;

export interface BridgePhpParams {
  /** 32 chars, [a-z2-7]. */
  name: string;
  /** 64 hex chars. */
  secret: string;
  /** Unix seconds (server clock). */
  expires: number;
  generatedAt: Date;
}

/** Fill the template. Inputs are validated so nothing but the expected characters reaches the PHP source. */
export function renderBridgePhp(p: BridgePhpParams): string {
  if (!/^[a-z2-7]{32}$/.test(p.name)) throw new Error('bridge name must be 32 chars [a-z2-7]');
  if (!/^[a-f0-9]{64}$/.test(p.secret)) throw new Error('bridge secret must be 64 hex chars');
  if (!Number.isInteger(p.expires) || p.expires <= 0) throw new Error('bridge expiry must be a unix time');
  const values: Record<string, string> = {
    '%%GENERATED%%': p.generatedAt.toISOString(),
    '%%EXPIRES_ISO%%': new Date(p.expires * 1000).toISOString(),
    '%%VERSION%%': String(BRIDGE_PROTOCOL_VERSION),
    '%%NAME%%': p.name,
    '%%EXPIRES%%': String(p.expires),
    '%%SECRET%%': p.secret,
    '%%SIGNATURE_PREFIX%%': BRIDGE_SIGNATURE_PREFIX,
    '%%WINDOW%%': String(BRIDGE_WINDOW_SECONDS),
  };
  return PHP_TEMPLATE.replace(/%%[A-Z_]+%%/g, (k) => {
    const v = values[k];
    if (v === undefined) throw new Error(`unknown bridge template placeholder ${k}`);
    return v;
  });
}

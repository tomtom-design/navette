/*
 * A fake SFTP-only host for bridge tests: a local docroot served by `php -S` (the local php binary) and
 * a fake SftpSession writing into that docroot. No database: DB actions fail with DB_CONNECT_FAILED,
 * which is enough to exercise signing, expiry, replay protection, wp-config parsing and cleanup.
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rename, rm, stat, unlink, writeFile, chmod, lstat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SftpSession } from '../../src/index.js';

export const PHP_BIN = ['/opt/homebrew/bin/php', '/usr/local/bin/php', '/usr/bin/php'].find((p) => spawnSync(p, ['-v']).status === 0);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
    });
  });
}

export interface PhpHost {
  docroot: string;
  url: string;
  /** Remote root as the transport sees it. */
  remoteRoot: string;
  stop(): Promise<void>;
  /** Files in the docroot other than the fixture ones. */
  extraFiles(): Promise<string[]>;
  session(opts?: { failUnlink?: boolean }): SftpSession;
}

export const FIXTURE_FILES = ['wp-config.php', 'index.php'];

/** wp-config.php pointing at a DB that refuses connections (127.0.0.1:1). */
export const WP_CONFIG = `<?php
// define('DB_NAME', 'commented_out');
/* define('DB_HOST', 'also_commented'); */
define( 'DB_NAME', getenv_docker('NAVETTE_TEST_DB_NAME', 'wordpress') );
define( 'DB_USER', "word\\x70ress" );
define( 'DB_PASSWORD', 'pa;ss)w\\'ord' );
define( 'DB_HOST', getenv('NAVETTE_TEST_DB_HOST') ?: '127.0.0.1:1' );
define( 'DB_CHARSET', 'utf8mb4' );
$table_prefix = 'nv_';
if ( ! defined( 'ABSPATH' ) ) { define( 'ABSPATH', __DIR__ . '/' ); }
`;

export async function startPhpHost(): Promise<PhpHost> {
  if (!PHP_BIN) throw new Error('php not available');
  const base = await mkdtemp(path.join(tmpdir(), 'navette-php-'));
  const docroot = path.join(base, 'public_html');
  await mkdir(docroot);
  await writeFile(path.join(docroot, 'wp-config.php'), WP_CONFIG);
  await writeFile(path.join(docroot, 'index.php'), '<?php echo "home";');
  const port = await freePort();
  const child: ChildProcess = spawn(PHP_BIN, ['-S', `127.0.0.1:${port}`, '-t', docroot], {
    stdio: 'ignore',
    env: { ...process.env, NAVETTE_TEST_DB_NAME: 'navette_test' },
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${url}/index.php`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const remoteRoot = '/public_html';
  const local = (p: string): string => {
    if (p !== remoteRoot && !p.startsWith(`${remoteRoot}/`)) throw new Error(`outside the fake root: ${p}`);
    return path.join(docroot, p.slice(remoteRoot.length));
  };
  const statsOf = async (p: string) => {
    const st = await lstat(local(p));
    return {
      mode: st.mode,
      size: st.size,
      atime: Math.floor(st.atimeMs / 1000),
      mtime: Math.floor(st.mtimeMs / 1000),
      isDirectory: () => st.isDirectory(),
      isFile: () => st.isFile(),
      isSymbolicLink: () => st.isSymbolicLink(),
    };
  };
  return {
    docroot,
    url,
    remoteRoot,
    async stop() {
      child.kill('SIGTERM');
      await rm(base, { recursive: true, force: true });
    },
    async extraFiles() {
      return (await readdir(docroot)).filter((n) => !FIXTURE_FILES.includes(n));
    },
    session(opts = {}) {
      let alive = true;
      const fake = {
        get alive() {
          return alive;
        },
        maxReadLen: 32768,
        maxWriteLen: 32768,
        stat: statsOf,
        lstat: statsOf,
        lstatMaybe: async (p: string) => statsOf(p).catch(() => undefined),
        /** FtpSession.absent (the FTP bridge tests use this fake too). */
        absent: async (p: string) => (await statsOf(p).catch(() => undefined)) === undefined,
        /** Writes `opts.temp` (when given) then renames it into place, like the real sessions. */
        async writeFileAtomic(p: string, data: Buffer, mode: number, opts: { temp?: string } = {}) {
          const target = opts.temp ?? p;
          await writeFile(local(target), data, { mode });
          if (target !== p) await rename(local(target), local(p));
        },
        async setstat(p: string, attrs: { mode?: number }) {
          if (attrs.mode !== undefined) await chmod(local(p), attrs.mode);
        },
        async unlinkMaybe(p: string) {
          if (opts.failUnlink) throw new Error('Permission denied (fake)');
          try {
            await unlink(local(p));
            return true;
          } catch {
            return false;
          }
        },
        end() {
          alive = false;
          return Promise.resolve();
        },
      };
      return fake as unknown as SftpSession;
    },
  };
}

export async function exists(p: string): Promise<boolean> {
  return stat(p).then(
    () => true,
    () => false,
  );
}

/*
 * T98: FTPS data connections resume the control connection's TLS session under the Electron runtime.
 * Electron's BoringSSL does not return a resumable TLS 1.3 session from getSession() (Node's OpenSSL does),
 * so the desktop app must offer the control connection's latest `session` ticket instead: servers that
 * require reuse (proftpd, vsftpd, FileZilla Server) refuse its data connections otherwise.
 *
 * The probe (fixtures/ftp-session-reuse-probe.mjs) runs the BUILT core (packages/core/dist: build first) in
 * the desktop app's Electron binary with ELECTRON_RUN_AS_NODE=1 (plain Node mode: no app, no window, no Dock
 * icon), against the in-process mini server requiring reuse (TLS 1.3), and, with NAVETTE_E2E=1 and an
 * `ftpStrict` entry in connection.json, against the strict proftpd fake (test/remotes ftp-strict, from this
 * checkout or NAVETTE_REMOTES_DIR; run reset-ftp.sh first). Skipped when the Electron binary is not
 * installed (apps/desktop/node_modules/electron/path.txt).
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FtpSession, pinFtpTlsCertificate } from '../src/index.js';
import type { FtpSecurity } from '../src/index.js';
import { makeSelfSignedCert, startMiniFtpServer, withoutDataSessionOffer } from './helpers/mini-ftp-server.js';
import type { TestCert } from './helpers/mini-ftp-server.js';

const run = promisify(execFile);
const CORE = path.resolve(import.meta.dirname, '..');
const DIST = path.join(CORE, 'dist/index.js');
const PROBE = path.join(import.meta.dirname, 'fixtures/ftp-session-reuse-probe.mjs');
const REMOTES = process.env.NAVETTE_REMOTES_DIR ? path.resolve(process.env.NAVETTE_REMOTES_DIR) : path.resolve(CORE, '../../test/remotes');
const E2E = process.env.NAVETTE_E2E === '1';
const PASSWORD = 'pw-session-reuse';
/** Starting Electron takes a while on a busy machine. */
const PROBE_TIMEOUT_MS = 120_000;

/** The desktop app's Electron binary, when installed (electron's own path.txt). */
function electronBinary(): string | undefined {
  try {
    const pkg = path.resolve(CORE, '../../apps/desktop/node_modules/electron');
    const bin = path.join(pkg, 'dist', readFileSync(path.join(pkg, 'path.txt'), 'utf8').trim());
    return existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}
const ELECTRON = electronBinary();

interface StrictConn {
  host: string;
  port: number;
  implicitPort: number;
  user: string;
  password: string;
  root: string;
  tlsFingerprint256: string;
}

function strictConn(): StrictConn | undefined {
  try {
    return (JSON.parse(readFileSync(path.join(REMOTES, 'connection.json'), 'utf8')) as { ftpStrict?: StrictConn }).ftpStrict;
  } catch {
    return undefined;
  }
}

/** The probe runs the built core: a dist older than the FTP transport sources would test old code. */
function assertDistFresh(): void {
  const src = path.join(CORE, 'src/transports/ftp');
  for (const f of readdirSync(src).filter((n) => n.endsWith('.ts'))) {
    const built = path.join(CORE, 'dist/transports/ftp', f.replace(/\.ts$/, '.js'));
    if (!existsSync(built) || statSync(built).mtimeMs < statSync(path.join(src, f)).mtimeMs) {
      throw new Error(`packages/core/dist is missing or older than src/transports/ftp/${f}: run \`pnpm --filter @navette/core build\` first`);
    }
  }
}

interface ProbeResult {
  runtime: string;
  steps: Record<string, { ok: boolean; value?: unknown; code?: string; message?: string }>;
  dataConnections: { offered: boolean; reused: boolean | null; protocol: string | null }[];
}

async function probe(cfg: { host: string; port: number; security: FtpSecurity; user: string; tlsPinsFile: string; dir: string }, password: string): Promise<ProbeResult> {
  const { stdout } = await run(ELECTRON!, [PROBE, JSON.stringify({ core: DIST, ...cfg })], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NAVETTE_PROBE_PASSWORD: password },
    timeout: PROBE_TIMEOUT_MS - 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split('\n').pop()!) as ProbeResult;
}

/** Every step succeeded and every data connection resumed the control session over TLS 1.3. */
function expectResumedEverywhere(result: ProbeResult): void {
  expect(result.runtime).toMatch(/^electron \d/);
  expect(result.steps).toEqual({
    open: { ok: true, value: 'TLSv1.3' },
    list: { ok: true, value: true },
    upload: { ok: true },
    download: { ok: true, value: 'session reuse probe\n' },
    'list again': { ok: true, value: true },
    cleanup: { ok: true, value: true },
  });
  // list, upload, download, list again (MLSD, or LIST with MDTM: no extra data connection)
  expect(result.dataConnections.length).toBeGreaterThanOrEqual(4);
  for (const c of result.dataConnections) expect(c).toEqual({ offered: true, reused: true, protocol: 'TLSv1.3' });
}

describe.skipIf(!ELECTRON)('FTPS data connections resume the TLS 1.3 control session under Electron (BoringSSL)', () => {
  let cert: TestCert | undefined;
  let dir: string;
  let root: string;

  beforeAll(async () => {
    assertDistFresh();
    cert = await makeSelfSignedCert('ftp-reuse.test');
    dir = await mkdtemp(path.join(tmpdir(), 'navette-ftp-reuse-'));
    root = path.join(dir, 'root');
    await mkdir(path.join(root, 'public_html'), { recursive: true });
    await writeFile(path.join(root, 'public_html', 'index.php'), '<?php echo 1;\n');
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it.each(['ftps-explicit', 'ftps-implicit'] as const)('%s, server requiring session reuse: listing, upload and download succeed', async (security) => {
    expect(cert, 'openssl could not generate a test certificate').toBeDefined();
    const server = await startMiniFtpServer({
      root,
      user: 'ftpuser',
      password: PASSWORD,
      security: security === 'ftps-explicit' ? 'explicit' : 'implicit',
      cert,
      mlsd: true,
      requireSessionReuse: 425,
    });
    try {
      const tlsPinsFile = path.join(dir, `pins-${server.port}.json`);
      await pinFtpTlsCertificate(tlsPinsFile, '127.0.0.1', server.port, cert!.fingerprint256);
      const result = await probe({ host: '127.0.0.1', port: server.port, security, user: 'ftpuser', tlsPinsFile, dir: '/public_html' }, PASSWORD);
      expectResumedEverywhere(result);
      expect(server.dataSessionsReused.length).toBe(result.dataConnections.length);
      expect(server.dataSessionsReused.every(Boolean)).toBe(true);
    } finally {
      await server.close();
    }
  }, PROBE_TIMEOUT_MS);

  const strict = strictConn();
  describe.skipIf(!E2E || !strict)('against the strict proftpd fake (ftp-strict)', () => {
    it('the fake is strict: a data connection that does not resume is refused (else the probe proves nothing)', async () => {
      const conn = strict!;
      const tlsPinsFile = path.join(dir, 'strict-check-pins.json');
      await pinFtpTlsCertificate(tlsPinsFile, conn.host, conn.port, conn.tlsFingerprint256);
      const session = await FtpSession.open({ host: conn.host, port: conn.port, username: conn.user, password: conn.password, security: 'ftps-explicit', tlsPinsFile });
      const restore = withoutDataSessionOffer();
      try {
        await expect(session.list(conn.root)).rejects.toMatchObject({ code: 'FTP_TLS_SESSION_REUSE' });
      } finally {
        restore();
        await session.end();
      }
    });

    it.each(['ftps-explicit', 'ftps-implicit'] as const)('%s: listing, upload and download succeed', async (security) => {
      const conn = strict!;
      const port = security === 'ftps-explicit' ? conn.port : conn.implicitPort;
      const tlsPinsFile = path.join(dir, `strict-pins-${port}.json`);
      await pinFtpTlsCertificate(tlsPinsFile, conn.host, port, conn.tlsFingerprint256);
      expectResumedEverywhere(await probe({ host: conn.host, port, security, user: conn.user, tlsPinsFile, dir: conn.root }, conn.password));
    }, PROBE_TIMEOUT_MS);
  });
});

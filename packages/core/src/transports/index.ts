import type { Environment } from '../types/index.js';
import { FtpTransport } from './ftp/ftp-transport.js';
import type { FtpTransportOptions } from './ftp/ftp-transport.js';
import { SftpTransport } from './sftp/sftp-transport.js';
import type { SftpTransportOptions } from './sftp/sftp-transport.js';
import { SshTransport } from './ssh/ssh-transport.js';
import type { SshTransportOptions } from './ssh/ssh-transport.js';
import type { Transport } from './types.js';

export * from './types.js';
export * from './ssh/index.js';
export * from './shared/index.js';
export * from './sftp/index.js';
export * from './ftp/index.js';

export interface TransportOptions {
  ssh?: SshTransportOptions;
  sftp?: SftpTransportOptions;
  ftp?: FtpTransportOptions;
  /**
   * Navette's data dir: default location of the SFTP/FTP transport files (`ftp_tls_pins.json`,
   * `ftp_bridges.json`, `ftp_mtimes.json`, `sftp_bridges.json`, `sftp_known_hosts.json`). Default: the
   * default data dir (NAVETTE_DATA_DIR, else `~/Library/Application Support/Navette`), so the app and the
   * CLI share them. Explicit per-file options (and `sftp.dataDir` / `ftp.dataDir`) still win.
   */
  dataDir?: string;
  /**
   * Copy, once, the files of `~/.navette` that the data dir does not have (0600, never overwrites; default
   * true). Without `dataDir`, only into the user's own default data dir (NAVETTE_DATA_DIR unset).
   */
  migrateFromHome?: boolean;
}

/** The data dir options merged under a protocol's own (which win). */
function withDataDir<T extends { dataDir?: string; migrateFromHome?: boolean }>(own: T | undefined, opts: TransportOptions): T | undefined {
  if (opts.dataDir === undefined && opts.migrateFromHome === undefined) return own;
  return {
    ...(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    ...(opts.migrateFromHome !== undefined ? { migrateFromHome: opts.migrateFromHome } : {}),
    ...own,
  } as T;
}

/** Transport for an environment's host type. */
export function createTransport(env: Environment, opts: TransportOptions = {}): Transport {
  switch (env.host.type) {
    case 'wpengine':
    case 'ssh':
      return new SshTransport(env, opts.ssh);
    case 'sftp':
      return new SftpTransport(env, withDataDir(opts.sftp, opts));
    case 'ftp':
      return new FtpTransport(env, withDataDir(opts.ftp, opts));
  }
}

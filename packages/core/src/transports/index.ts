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
}

/** Transport for an environment's host type. */
export function createTransport(env: Environment, opts: TransportOptions = {}): Transport {
  switch (env.host.type) {
    case 'wpengine':
    case 'ssh':
      return new SshTransport(env, opts.ssh);
    case 'sftp':
      return new SftpTransport(env, opts.sftp);
    case 'ftp':
      return new FtpTransport(env, opts.ftp);
  }
}

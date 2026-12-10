/*
 * Real SFTP backend: core's read-only connection test (testSftpConnection: ssh2, nothing written on the
 * remote, only the local host key pin; its steps logged to the job given, T112), its pins and the macOS Keychain (`security`). Every dependency is
 * injectable so tests never connect nor run `security`.
 */
import { forgetSftpHostKey, keychainDeletePassword, keychainSetPassword, testSftpConnection } from '@navette/core';
import type { SftpBackend } from '../backends.js';

export interface RealSftpBackendOptions {
  testSftpConnection?: typeof testSftpConnection;
  forgetSftpHostKey?: typeof forgetSftpHostKey;
  keychainSetPassword?: (service: string, account: string, password: string) => Promise<void>;
  keychainDeletePassword?: (service: string, account: string) => Promise<boolean>;
}

export function createRealSftpBackend(opts: RealSftpBackendOptions = {}): SftpBackend {
  return {
    test: (host, o, ctx) => (opts.testSftpConnection ?? testSftpConnection)(host, o, ctx),
    forgetHostKey: (file, host, port) => (opts.forgetSftpHostKey ?? forgetSftpHostKey)(file, host, port),
    keychainSetPassword: (service, account, password) => (opts.keychainSetPassword ?? keychainSetPassword)(service, account, password),
    keychainDeletePassword: (service, account) => (opts.keychainDeletePassword ?? keychainDeletePassword)(service, account),
  };
}

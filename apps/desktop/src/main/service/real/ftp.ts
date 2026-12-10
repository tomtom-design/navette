/*
 * Real FTP backend: core's read-only connection test (testFtpConnection: nothing written on the remote,
 * nothing pinned; its steps logged to the job given, T112), its certificate pins and the macOS Keychain (`security`). Every dependency is injectable
 * so tests never connect nor run `security`.
 */
import { keychainDeletePassword, keychainSetPassword } from '@navette/core';
import type { FtpBackend } from '../backends.js';
import { forgetFtpTlsPin, pinFtpTlsCertificate, testFtpConnection } from '../ftp-core.js';

export interface RealFtpBackendOptions {
  testFtpConnection?: typeof testFtpConnection;
  pinFtpTlsCertificate?: typeof pinFtpTlsCertificate;
  forgetFtpTlsPin?: typeof forgetFtpTlsPin;
  keychainSetPassword?: (service: string, account: string, password: string) => Promise<void>;
  keychainDeletePassword?: (service: string, account: string) => Promise<boolean>;
}

export function createRealFtpBackend(opts: RealFtpBackendOptions = {}): FtpBackend {
  return {
    test: (host, o, ctx) => (opts.testFtpConnection ?? testFtpConnection)(host, o, ctx),
    pinCertificate: (file, host, port, fingerprint256) => (opts.pinFtpTlsCertificate ?? pinFtpTlsCertificate)(file, host, port, fingerprint256),
    forgetPin: (file, host, port) => (opts.forgetFtpTlsPin ?? forgetFtpTlsPin)(file, host, port),
    keychainSetPassword: (service, account, password) => (opts.keychainSetPassword ?? keychainSetPassword)(service, account, password),
    keychainDeletePassword: (service, account) => (opts.keychainDeletePassword ?? keychainDeletePassword)(service, account),
  };
}

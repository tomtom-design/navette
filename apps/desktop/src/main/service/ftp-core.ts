/*
 * Core's FTP API as the desktop uses it (CONTRACTS.md "ftp-transport", engine T53). Every FTP import from
 * core's runtime goes through this file (real/ftp.ts injects these; tests inject fakes).
 */
export { forgetFtpTlsPin, ftpKeychainRef, pinFtpTlsCertificate, testFtpConnection } from '@navette/core';
export type { FtpConnectionTest, FtpConnectionTestOptions, FtpHost, FtpTestHost } from '@navette/core';

/*
 * `navette ftp trust <site> <env>`: pin the TLS certificate of an FTPS environment that the system CAs do
 * not vouch for (self-signed, private CA, host name mismatch...). Connects TLS-only, never logs in, shows
 * the certificate and asks the user to type "trust" (`--yes` for scripts), then pins its SHA-256
 * fingerprint in <dataDir>/ftp_tls_pins.json, the file the app and the CLI transports read.
 */
import path from 'node:path';
import type { Command } from 'commander';
import { ftpPort, ftpTlsPin, inspectFtpCertificate, migrateTransportFilesFromHome, pinFtpTlsCertificate } from '@navette/core';
import type { FtpCertificateInspection, FtpSecurity, FtpTlsUntrustedReason } from '@navette/core';
import { dataDirFrom, registryFrom } from '../context.js';
import type { CliIO } from '../io.js';
import { findEnv, ttyPrompt } from './sync.js';

/** Overridable dependencies (tests inject a prompt, a certificate reader and a home). */
export const ftpCliDeps: {
  /** Ask a question on the terminal; undefined when not interactive. */
  prompt?: (question: string) => Promise<string>;
  inspect?: (opts: { host: string; port: number; security: FtpSecurity; timeoutMs?: number }) => Promise<FtpCertificateInspection>;
  /** Home of ~/.navette (migration source). */
  home?: string;
} = {};

const CONNECT_TIMEOUT_MS = 30_000;

const REASONS: Record<FtpTlsUntrustedReason, string> = {
  'self-signed': 'self-signed certificate',
  'untrusted-ca': 'issued by an authority this Mac does not trust',
  'hostname-mismatch': 'issued for another host name',
  expired: 'expired',
  'not-yet-valid': 'not valid yet',
};

const SECURITY: Record<Exclude<FtpSecurity, 'plain'>, string> = { 'ftps-explicit': 'explicit FTPS', 'ftps-implicit': 'implicit FTPS' };

export function formatFtpCertificate(i: FtpCertificateInspection): string {
  return [
    `Certificate of ${i.host}:${i.port} (${SECURITY[i.security]}${i.protocol ? `, ${i.protocol}` : ''})`,
    `  SHA-256: ${i.cert.fingerprint256}`,
    `  Subject: ${i.cert.subject || '(none)'}`,
    `  Issuer:  ${i.cert.issuer || '(none)'}`,
    `  Valid:   ${i.cert.validFrom} to ${i.cert.validTo}`,
  ].join('\n');
}

export function registerFtpCommands(program: Command, io: CliIO): void {
  const ftp = program.command('ftp').description('FTP/FTPS hosts');
  ftp
    .command('trust')
    .description("Pin an FTPS host's TLS certificate after checking its fingerprint (connects without logging in)")
    .argument('<site>', 'site slug')
    .argument('<env>', 'environment name or id (an FTPS host)')
    .option('--yes', 'pin without asking (scripts: check the fingerprint some other way first)')
    .action(async (slug: string, envName: string, opts: { yes?: boolean }, cmd: Command) => {
      const registry = registryFrom(cmd, io);
      const site = await registry.requireSite(slug);
      const env = findEnv(site, envName);
      const host = env.host;
      if (host.type !== 'ftp') throw new Error(`"${env.name}" is not an FTP environment (${host.type})`);
      const security = host.security ?? 'ftps-explicit';
      if (security === 'plain') throw new Error(`"${env.name}" uses plain FTP: there is no certificate to trust (switch it to FTPS first)`);
      const port = ftpPort(host);

      const data = dataDirFrom(cmd, io);
      if (data.isDefault) {
        // The pins may still be in ~/.navette (before T108): move them first, as the transports do.
        const res = await migrateTransportFilesFromHome(data.dataDir, ftpCliDeps.home !== undefined ? { home: ftpCliDeps.home } : {});
        for (const e of res.errors) io.err(`warning: could not move Navette's transport files from ~/.navette (${e})`);
      }
      const pinsFile = path.join(data.dataDir, 'ftp_tls_pins.json');

      const inspect = ftpCliDeps.inspect ?? inspectFtpCertificate;
      const found = await inspect({ host: host.host, port, security, timeoutMs: CONNECT_TIMEOUT_MS });
      io.out(formatFtpCertificate(found));
      const fp = found.cert.fingerprint256;

      if (found.authorized) {
        io.out(`\nThis certificate is trusted through the system certificate authorities: nothing to pin.`);
        return;
      }
      const pinned = await ftpTlsPin(pinsFile, host.host, port);
      if (pinned === fp) {
        io.out(`\nAlready trusted: this certificate is pinned in ${pinsFile}.`);
        return;
      }
      io.out(`\nNot trusted by the system (${REASONS[found.reason ?? 'untrusted-ca']}).`);
      if (pinned !== undefined) {
        io.out(`It replaces the pinned certificate SHA-256 ${pinned}: the server's certificate changed. Trust it only if the hosting provider confirms the change.`);
      }
      io.out('Check this SHA-256 fingerprint with the hosting provider before trusting it.');

      if (!opts.yes) {
        const prompt = ftpCliDeps.prompt ?? (process.stdin.isTTY && process.stderr.isTTY ? ttyPrompt : undefined);
        if (!prompt) throw new Error('not interactive: pass --yes to pin this certificate');
        const answer = await prompt(`\nType "trust" to pin this certificate for ${host.host}:${port}: `);
        if (answer.trim() !== 'trust') {
          io.out('Nothing pinned.');
          return;
        }
      }
      await pinFtpTlsCertificate(pinsFile, host.host, port, fp);
      io.out(`Pinned the certificate of ${host.host}:${port} in ${pinsFile}`);
    });
}

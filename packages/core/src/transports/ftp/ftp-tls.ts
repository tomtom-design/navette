/*
 * FTPS certificate trust (contract #ftp-transport).
 *
 * The TLS socket is opened with `rejectUnauthorized: false` so Navette decides itself, once the handshake
 * is done and BEFORE any credential is sent:
 *   - a certificate Node validates through the system CAs for the host name is accepted (pins are not
 *     consulted): trust `ca`;
 *   - otherwise its SHA-256 fingerprint must equal the pin recorded for host:port (`pinned`); no pin is
 *     FTP_TLS_UNTRUSTED, another pin FTP_TLS_PIN_MISMATCH. Nothing is ever pinned implicitly (no TOFU):
 *     pinFtpTlsCertificate() runs only after the user confirmed the fingerprint.
 * Data connections must resume the control connection's TLS session (bound to the certificate checked
 * above) or present that same certificate; otherwise FTP_TLS_DATA_MISMATCH, which is never pinnable.
 */
import { z } from 'zod';
import { NavetteError } from '../../errors.js';
import { pinId, readPinFile, writePinFile } from '../shared/pins.js';
import { errMessage } from '../shared/tree.js';

export type FtpSecurity = 'ftps-explicit' | 'ftps-implicit' | 'plain';
export type FtpTlsTrust = 'ca' | 'pinned';
export type FtpTlsUntrustedReason = 'self-signed' | 'untrusted-ca' | 'hostname-mismatch' | 'expired' | 'not-yet-valid';

/** What Navette keeps of a peer certificate. */
export interface FtpCertificateInfo {
  /** `AB:CD:…` (uppercase hex, Node's format). */
  fingerprint256: string;
  subject: string;
  issuer: string;
  /** ISO dates. */
  validFrom: string;
  validTo: string;
}

/** Details of FTP_TLS_UNTRUSTED. */
export interface FtpTlsUntrustedDetails extends FtpCertificateInfo {
  host: string;
  port: number;
  reason: FtpTlsUntrustedReason;
}

/** Details of FTP_TLS_PIN_MISMATCH. */
export interface FtpTlsPinMismatchDetails {
  host: string;
  port: number;
  expectedFingerprint256: string;
  fingerprint256: string;
  subject: string;
  validTo: string;
}

/** The TLS state of an FTP session, as reported by testFtpConnection. */
export interface FtpTlsInfo {
  security: FtpSecurity;
  /** `none` for plain FTP. */
  trust: FtpTlsTrust | 'none';
  /** e.g. `TLSv1.3`. */
  protocol?: string;
  fingerprint256?: string;
  subject?: string;
  validTo?: string;
}

const FINGERPRINT_RE = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/;

/** Uppercase `AB:CD:…` form; undefined when `fp` is not a SHA-256 fingerprint. */
export function normalizeFingerprint256(fp: string): string | undefined {
  const v = fp.trim().toUpperCase();
  return FINGERPRINT_RE.test(v) ? v : undefined;
}

/** `CN=…, O=…` from Node's certificate subject/issuer object (values may be arrays). */
export function formatDistinguishedName(dn: object | undefined): string {
  if (!dn) return '';
  return Object.entries(dn as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'string' || Array.isArray(v))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.map(String).join('+') : String(v)}`)
    .join(', ');
}

function isoDate(value: string | undefined): string {
  if (!value) return '';
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : value;
}

/** The fields Navette uses from tls.TLSSocket#getPeerCertificate(). */
export interface PeerCertificateLike {
  fingerprint256?: string;
  subject?: object;
  issuer?: object;
  valid_from?: string;
  valid_to?: string;
}

/** Certificate info, or undefined when the peer sent none (or a resumed session hides it). */
export function certificateInfo(cert: PeerCertificateLike | undefined): FtpCertificateInfo | undefined {
  if (!cert?.fingerprint256) return undefined;
  return {
    fingerprint256: cert.fingerprint256.toUpperCase(),
    subject: formatDistinguishedName(cert.subject),
    issuer: formatDistinguishedName(cert.issuer),
    validFrom: isoDate(cert.valid_from),
    validTo: isoDate(cert.valid_to),
  };
}

/** Node's `authorizationError` (an OpenSSL verify code, or ERR_TLS_CERT_ALTNAME_INVALID) → contract reason. */
export function untrustedReason(authorizationError: string | undefined): FtpTlsUntrustedReason {
  switch (authorizationError) {
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
      return 'self-signed';
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
    case 'HOSTNAME_MISMATCH':
      return 'hostname-mismatch';
    case 'CERT_HAS_EXPIRED':
      return 'expired';
    case 'CERT_NOT_YET_VALID':
      return 'not-yet-valid';
    default:
      return 'untrusted-ca';
  }
}

export interface FtpTlsTrustInput {
  host: string;
  port: number;
  /** tls.TLSSocket#authorized: Node validated the chain through the CAs AND the host name. */
  authorized: boolean;
  /** tls.TLSSocket#authorizationError when not authorized. */
  authorizationError?: string | undefined;
  cert: FtpCertificateInfo | undefined;
  /** The pin recorded for host:port, if any. */
  pin?: string | undefined;
}

/**
 * The trust decision (pure). Returns `ca` or `pinned`, or throws FTP_TLS_UNTRUSTED (no pin; details
 * `{ host, port, fingerprint256, subject, issuer, validFrom, validTo, reason }`) or FTP_TLS_PIN_MISMATCH
 * (details `{ host, port, expectedFingerprint256, fingerprint256, subject, validTo }`).
 */
export function decideFtpTlsTrust(input: FtpTlsTrustInput): FtpTlsTrust {
  const { host, port, cert } = input;
  const endpoint = `${host}:${port}`;
  if (!cert) {
    throw new NavetteError('FTP_TLS_UNTRUSTED', `${endpoint}: the server presented no certificate`, {
      details: { host, port, fingerprint256: '', subject: '', issuer: '', validFrom: '', validTo: '', reason: 'untrusted-ca' },
    });
  }
  if (input.authorized) return 'ca';
  const pin = input.pin === undefined ? undefined : (normalizeFingerprint256(input.pin) ?? input.pin);
  if (pin === undefined) {
    const reason = untrustedReason(input.authorizationError);
    const details: FtpTlsUntrustedDetails = { host, port, ...cert, reason };
    throw new NavetteError(
      'FTP_TLS_UNTRUSTED',
      `The TLS certificate of ${endpoint} is not trusted (${reasonText(reason)}): ${cert.subject || 'no subject'}, SHA-256 ${cert.fingerprint256}. ` +
        'Trust this certificate only after checking its fingerprint with the hosting provider',
      { details: { ...details } },
    );
  }
  if (pin !== cert.fingerprint256) {
    const details: FtpTlsPinMismatchDetails = {
      host,
      port,
      expectedFingerprint256: pin,
      fingerprint256: cert.fingerprint256,
      subject: cert.subject,
      validTo: cert.validTo,
    };
    throw new NavetteError(
      'FTP_TLS_PIN_MISMATCH',
      `The TLS certificate of ${endpoint} changed (now SHA-256 ${cert.fingerprint256}, pinned ${pin}): possible interception. ` +
        'If the hosting provider really replaced it, forget the pinned certificate and trust the new one',
      { details: { ...details } },
    );
  }
  return 'pinned';
}

function reasonText(reason: FtpTlsUntrustedReason): string {
  switch (reason) {
    case 'self-signed':
      return 'self-signed';
    case 'hostname-mismatch':
      return 'issued for another host name';
    case 'expired':
      return 'expired';
    case 'not-yet-valid':
      return 'not valid yet';
    default:
      return 'issued by an unknown authority';
  }
}

/** What a data connection showed once its TLS handshake completed. */
export interface FtpDataChannelTls {
  /** tls.TLSSocket#isSessionReused(): it resumed the session offered (the control connection's). */
  reused: boolean;
  authorized: boolean;
  fingerprint256?: string | undefined;
}

/**
 * Details of FTP_TLS_DATA_MISMATCH. Never offered for pinning: the control connection's certificate is
 * the one trusted, so there is nothing to trust here.
 */
export interface FtpTlsDataMismatchDetails {
  host: string;
  port: number;
  controlFingerprint256: string;
  /** `''` when the data connection showed no certificate. */
  dataFingerprint256: string;
}

/**
 * Is a data connection bound to the certificate accepted on the control connection? Yes when it resumed
 * the control connection's session (its keys derive from that verified handshake), when it presents the
 * same certificate, or (control trusted through the CAs) when its own certificate is CA-valid for the
 * host. Otherwise throws FTP_TLS_DATA_MISMATCH (details `{ host, port, controlFingerprint256,
 * dataFingerprint256 }`), raised before any byte of the transfer is used.
 */
export function checkFtpDataChannel(
  data: FtpDataChannelTls,
  control: { host: string; port: number; trust: FtpTlsTrust; cert: FtpCertificateInfo },
): void {
  if (data.reused) return;
  const fp = data.fingerprint256?.toUpperCase();
  if (fp && fp === control.cert.fingerprint256) return;
  if (control.trust === 'ca' && data.authorized) return;
  const details: FtpTlsDataMismatchDetails = {
    host: control.host,
    port: control.port,
    controlFingerprint256: control.cert.fingerprint256,
    dataFingerprint256: fp ?? '',
  };
  throw new NavetteError(
    'FTP_TLS_DATA_MISMATCH',
    `A data connection to ${control.host}:${control.port} presented another TLS certificate than the control connection (${fp || 'none'}): possible interception, transfer refused`,
    { details: { ...details } },
  );
}

// ---------------------------------------------------------------------------
// Pins file
// ---------------------------------------------------------------------------

const PinsSchema = z.object({
  version: z.literal(1),
  pins: z.record(z.string(), z.object({ fingerprint256: z.string(), addedAt: z.string() })),
});
type Pins = z.infer<typeof PinsSchema>;

function loadPins(file: string): Promise<Pins> {
  return readPinFile(
    file,
    PinsSchema,
    () => ({ version: 1, pins: {} }),
    (err) => new NavetteError('FTP_TLS_PINS_INVALID', `Cannot read pinned TLS certificates from ${file}: ${errMessage(err)}`, { cause: err }),
  );
}

/** The fingerprint pinned for host:port (uppercase), if any. Throws FTP_TLS_PINS_INVALID on a damaged file. */
export async function ftpTlsPin(pinsFile: string, host: string, port: number): Promise<string | undefined> {
  const pins = await loadPins(pinsFile);
  const id = pinId(host, port);
  return Object.hasOwn(pins.pins, id) ? pins.pins[id]?.fingerprint256 : undefined;
}

/**
 * Pin a certificate for host:port (after the user confirmed its fingerprint, as found in the details of
 * FTP_TLS_UNTRUSTED / FTP_TLS_PIN_MISMATCH). Replaces an earlier pin. The file is written atomically, 0600.
 */
export async function pinFtpTlsCertificate(pinsFile: string, host: string, port: number, fingerprint256: string): Promise<void> {
  const fp = normalizeFingerprint256(fingerprint256);
  if (!fp) throw new NavetteError('FTP_TLS_PINS_INVALID', `Not a SHA-256 certificate fingerprint (AB:CD:… with 32 bytes): ${fingerprint256.slice(0, 120)}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new NavetteError('FTP_TLS_PINS_INVALID', `Invalid port ${port}`);
  const pins = await loadPins(pinsFile);
  pins.pins[pinId(host, port)] = { fingerprint256: fp, addedAt: new Date().toISOString() };
  await writePinFile(pinsFile, pins);
}

/**
 * Drop the pinned certificate of host:port (default port 21). Resolves true when a pin was removed, false
 * when none was pinned.
 */
export async function forgetFtpTlsPin(pinsFile: string, host: string, port = 21): Promise<boolean> {
  const pins = await loadPins(pinsFile);
  const id = pinId(host, port);
  if (!Object.hasOwn(pins.pins, id)) return false;
  const rest = Object.fromEntries(Object.entries(pins.pins).filter(([k]) => k !== id));
  await writePinFile(pinsFile, { ...pins, pins: rest });
  return true;
}

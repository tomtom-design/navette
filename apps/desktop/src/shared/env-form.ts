/*
 * The Add / Edit Environment form (T100), pure (safe in every bundle): whether its draft differs from
 * the values the sheet opened with (closing it then asks "Discard changes?"), what a close request does
 * while a save is in flight (T117), which Test Connection result is still the form's (T117), the port
 * a host type or FTPS switch leaves in the port field, and when plain FTP on a protected environment asks
 * first (T121), again for another server (T127).
 */
import { ftpDefaultPort, ftpHostOf, ftpPort } from './ftp.js';
import type { FtpSecurity } from './ftp.js';
import { sameValue } from './same-value.js';
import type { Environment, Host } from './types.js';

export type EnvHostType = Host['type'];

/** Every value the form edits, as its fields hold them. */
export interface EnvFormDraft {
  /** The environment name as it would be saved (a preset, or the custom name). */
  name: string;
  type: EnvHostType;
  install: string;
  wpeSiteId?: string | undefined;
  wpeAccountId?: string | undefined;
  host: string;
  port: string;
  user: string;
  root: string;
  wpCli: string;
  publicUrl: string;
  allowInsecure: boolean;
  security: FtpSecurity;
  allowPlain: boolean;
  secretMode: string;
  opRef: string;
  /** Typed in Keychain mode: never saved as is, but a typed password is an edit. */
  password: string;
  identity?: string | undefined;
  url: string;
  protected: boolean;
  codeOn: boolean;
  code: { repo: string; branch: string; paths: string; workflow: string };
}

/** The form holds edits that Save hasn't stored: closing it asks first. */
export function envFormDirty(initial: EnvFormDraft, current: EnvFormDraft): boolean {
  return !sameValue(initial, current);
}

/**
 * What a close request does (Escape, a click outside, the close button, Cancel). Nothing while a save is in
 * flight (T117): the save closes the sheet itself, or shows its error and leaves the form as it was; a
 * "Discard changes?" opened then would let a Discard close the sheet while the save still completes.
 */
export function envCloseAction(state: { saving: boolean; discardPrompt: boolean; dirty: boolean }): 'none' | 'keep-editing' | 'ask' | 'close' {
  if (state.saving) return 'none';
  if (state.discardPrompt) return 'keep-editing'; // Escape or a click outside while it asks
  return state.dirty ? 'ask' : 'close';
}

/**
 * Test Connection runs of one form (T117): each run takes the next number, and an edit of a field the test
 * sends supersedes the run in flight. A result is shown only while its run is the latest, so a slow test
 * never lands on fields edited meanwhile (no Save or "Use This Folder" under a result for other fields).
 */
export interface TestRuns {
  /** A new run: the runs before it are superseded. */
  start(): number;
  /** A field the test sends changed: every run in flight is superseded. */
  supersede(): void;
  isLatest(run: number): boolean;
}

export function testRuns(): TestRuns {
  let latest = 0;
  return {
    start: () => ++latest,
    supersede: () => {
      latest++;
    },
    isLatest: (run) => run === latest,
  };
}

/** The port a host type uses when its field is empty: 22 (SSH, SFTP), 21 or 990 (FTP); none for WP Engine (no port field). */
export function defaultPortOf(type: EnvHostType, security?: FtpSecurity): number | undefined {
  if (type === 'wpengine') return undefined;
  return type === 'ftp' ? ftpDefaultPort(security) : 22;
}

export interface PortChoice {
  type: EnvHostType;
  security?: FtpSecurity | undefined;
}

/**
 * The port field after a host type or FTPS switch. Empty stays empty (the new default applies); a port at
 * the previous choice's default follows the new one (SFTP 22 → FTP 21, FTPS 21 → implicit 990; empty
 * when the new type has no port field); any other port is the user's own and is never touched.
 */
export function portAfterSwitch(port: string, from: PortChoice, to: PortChoice): string {
  const previous = defaultPortOf(from.type, from.security);
  if (port !== '' && (previous === undefined || Number(port) !== previous)) return port;
  const next = defaultPortOf(to.type, to.security);
  return port === '' || next === undefined ? '' : String(next);
}

// ---------------------------------------------------------------------------
// Plain FTP on a protected environment (T121, engine T120)
// ---------------------------------------------------------------------------

/** The fields plain FTP's opt-in depends on. `allowPlain`: the opt-in (`allowInsecureFtp` once saved). */
export interface PlainFtpFields {
  type: EnvHostType;
  security: FtpSecurity;
  port: string;
  allowPlain: boolean;
  protected: boolean;
}

export type PlainFtpChange = { security: FtpSecurity } | { protected: boolean } | { type: EnvHostType } | { allowPlain: boolean };

const plainOnProtected = (f: PlainFtpFields) => f.type === 'ftp' && f.security === 'plain' && f.protected;

/**
 * The fields after a Security, Protection, host type or opt-in change, and `ask`: the fields as they were, when the
 * change needs the confirmation (PLAIN_FTP_CONFIRM). "Use Plain FTP" then turns the opt-in on; Cancel puts `ask` back.
 *  - It asks when plain FTP would go on a protected environment: Plain FTP chosen there, its opt-in ticked there,
 *    Protection turned on with Plain FTP selected. While it asks, the opt-in is off (nothing can be saved).
 *  - Switching away from plain FTP (another security, another host type) clears the opt-in, so coming back to it
 *    on a protected environment asks again.
 *  - A security or host type switch moves a default port along (portAfterSwitch).
 */
export function plainFtpChange(f: PlainFtpFields, change: PlainFtpChange): { next: PlainFtpFields; ask?: PlainFtpFields } {
  if ('security' in change) {
    if (change.security === f.security) return { next: f };
    const next = { ...f, security: change.security, port: portAfterSwitch(f.port, f, { type: f.type, security: change.security }) };
    if (change.security !== 'plain') return { next: { ...next, allowPlain: false } };
    return plainOnProtected(next) ? { next: { ...next, allowPlain: false }, ask: f } : { next };
  }
  if ('type' in change) {
    if (change.type === f.type) return { next: f };
    const next = { ...f, type: change.type, port: portAfterSwitch(f.port, f, { type: change.type, security: f.security }) };
    return { next: change.type === 'ftp' ? next : { ...next, allowPlain: false } };
  }
  if ('protected' in change) {
    const next = { ...f, protected: change.protected };
    return change.protected && !f.protected && plainOnProtected(next) ? { next: { ...next, allowPlain: false }, ask: f } : { next };
  }
  if (change.allowPlain && !f.allowPlain && plainOnProtected(f)) return { next: f, ask: f };
  return { next: { ...f, allowPlain: change.allowPlain } };
}

// ---------------------------------------------------------------------------
// The server a protected environment's plain-FTP opt-in was confirmed for (T127)
// ---------------------------------------------------------------------------

/** The server plain FTP's opt-in holds for: host, user and the port connected to. */
export interface FtpPlace {
  user: string;
  host: string;
  port: number;
}

export function ftpPlaceKey(p: FtpPlace): string {
  return `${p.user}@${p.host}:${p.port}`;
}

/**
 * "Use Plain FTP" answered before host and user were filled in: it holds for the server they then name, only when no
 * opted-in server is saved (a new environment, or one not opted in yet). On an environment saved for a server, such a
 * confirmation never carries to another one (T129: plainFtpConfirmation asks again).
 */
export const PLAIN_FTP_ANY_PLACE = '*';

/** The server a saved protected plain-FTP environment, opted in, was confirmed for (undefined otherwise). */
export function savedPlainFtpPlace(env: Pick<Environment, 'name' | 'protected' | 'host'> | undefined): string | undefined {
  const h = ftpHostOf(env?.host);
  if (!env || !h || h.security !== 'plain' || h.allowInsecureFtp !== true || !(env.protected ?? env.name === 'production')) return undefined;
  return ftpPlaceKey({ user: h.user, host: h.host, port: ftpPort(h) });
}

/**
 * What Save and Test Connection do about a protected environment's plain-FTP opt-in (T127): it holds for the server
 * (host, user, port connected to) it was confirmed for, the saved one (`saved`, savedPlainFtpPlace) or the one "Use
 * Plain FTP" confirmed in this sheet (`confirmed`; PLAIN_FTP_ANY_PLACE before host and user were filled in, which
 * counts only without a saved server, T129).
 *  - `none`: not plain FTP opted in on a protected environment, or the saved server: nothing to confirm.
 *  - `confirmed`: confirmed in this sheet for this server: main gets `plainFtpConfirmed: true`.
 *  - `ask`: another server (host, user or port changed), or never confirmed: "Use plain FTP for this protected
 *    environment?" first; main refuses without the flag (FTP_INSECURE).
 */
export function plainFtpConfirmation(f: PlainFtpFields, place: string, o: { saved?: string | undefined; confirmed?: string | undefined }): 'none' | 'confirmed' | 'ask' {
  if (!plainOnProtected(f) || !f.allowPlain) return 'none';
  if (o.confirmed === place || (o.confirmed === PLAIN_FTP_ANY_PLACE && o.saved === undefined)) return 'confirmed';
  return o.saved === place ? 'none' : 'ask';
}

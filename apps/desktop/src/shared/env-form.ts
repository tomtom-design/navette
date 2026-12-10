/*
 * The Add / Edit Environment form (T100), pure (safe in every bundle): whether its draft differs from
 * the values the sheet opened with (closing it then asks "Discard changes?"), what a close request does
 * while a save is in flight (T117), which Test Connection result is still the form's (T117), and the port
 * a host type or FTPS switch leaves in the port field.
 */
import { ftpDefaultPort } from './ftp.js';
import type { FtpSecurity } from './ftp.js';
import { sameValue } from './same-value.js';
import type { Host } from './types.js';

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

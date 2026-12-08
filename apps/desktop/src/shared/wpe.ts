/*
 * WP Engine API helpers shared by main and the renderer (pure, no imports: safe in every bundle).
 * Main validates authoritatively with core's schemas; these give the form its inline hints and turn
 * error codes into a title and a fix.
 */

/** Keychain service of the API password (core's WPE_API_KEYCHAIN_SERVICE). */
export const WPE_KEYCHAIN_SERVICE = 'navette.wpengine.api';

/** Code thrown when a WP Engine API action needs credentials that are not configured. */
export const WPE_NOT_CONFIGURED = 'WPE_API_NOT_CONFIGURED';

const MAX_REF = 1024;

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}

/** `op://<vault>/<item>/[<section>/]<field>` (same rule as core's parseSecretRef). */
export function isOpRef(value: string): boolean {
  if (!value.startsWith('op://') || value.length > MAX_REF || hasControlChars(value)) return false;
  const segments = (value.slice('op://'.length).split('?')[0] ?? '').split('/');
  return segments.length >= 3 && segments.length <= 4 && segments.every((s) => s.trim() !== '');
}

/** A plain API user id: no whitespace, no colon (core's WpeApiSettingsSchema). */
export function isPlainUserId(value: string): boolean {
  return /^[^\s:]+$/.test(value) && value.length <= MAX_REF;
}

/** Keychain account names: core's KEYCHAIN_NAME_RE. */
export function isKeychainAccount(value: string): boolean {
  return /^[A-Za-z0-9._@+-]{1,255}$/.test(value);
}

export function isEmail(value: string): boolean {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/** Inline form problems (undefined = fine). Empty values are "missing", reported by the caller. */
export function userRefProblem(value: string): string | undefined {
  const v = value.trim();
  if (!v) return undefined;
  if (v.startsWith('op://')) return isOpRef(v) ? undefined : 'Expected op://vault/item/field.';
  return isPlainUserId(v) ? undefined : 'Enter the API user ID or its 1Password reference (op://…).';
}

export function passwordRefProblem(value: string): string | undefined {
  const v = value.trim();
  if (!v) return undefined;
  return isOpRef(v) ? undefined : 'Paste the 1Password reference (op://vault/item/field), not the password.';
}

export function emailProblem(value: string): string | undefined {
  const v = value.trim();
  return !v || isEmail(v) ? undefined : 'Enter an email address, or leave it empty.';
}

export interface WpeProblem {
  title: string;
  fix: string;
  /** The fix happens in Settings › Hosting (offer a button there). */
  settings: boolean;
}

/**
 * Title and fix for a SECRET_* / WPE_* error code (the error's own message stays the detail).
 * `source`: where the password lives, when known (tailors the "not found" fix).
 */
export function wpeProblem(code: string | undefined, source?: 'op' | 'keychain'): WpeProblem {
  switch (code) {
    case WPE_NOT_CONFIGURED:
      return {
        title: 'WP Engine API not connected',
        fix: 'Add your API credentials in Settings › Hosting.',
        settings: true,
      };
    case 'SECRET_OP_UNAVAILABLE':
      return {
        title: '1Password CLI not installed',
        fix: 'Install it (brew install 1password-cli), then turn on Settings › Developer › Integrate with 1Password CLI in 1Password.',
        settings: false,
      };
    case 'SECRET_OP_NOT_SIGNED_IN':
      return {
        title: '1Password is locked',
        fix: 'Unlock 1Password and turn on Settings › Developer › Integrate with 1Password CLI, then try again.',
        settings: false,
      };
    case 'SECRET_OP_CANCELLED':
      return { title: 'Touch ID was cancelled', fix: 'Try again and approve the 1Password prompt.', settings: false };
    case 'SECRET_NOT_FOUND':
      return {
        title: source === 'keychain' ? 'Password not in the Keychain' : 'Secret not found',
        fix:
          source === 'keychain'
            ? 'Save the API password in the Keychain again.'
            : source === 'op'
              ? 'Check the reference: in 1Password, right-click the field › Copy Secret Reference.'
              : 'Check the 1Password reference (right-click the field › Copy Secret Reference), or save the Keychain password again.',
        settings: true,
      };
    case 'SECRET_REF_INVALID':
      return { title: 'Invalid secret reference', fix: 'Copy it again in 1Password: right-click the field › Copy Secret Reference.', settings: true };
    case 'SECRET_KEYCHAIN_DENIED':
      return { title: 'Keychain access denied', fix: 'Click Allow when macOS asks, or unlock the login keychain, then try again.', settings: false };
    case 'WPE_API_AUTH':
      return {
        title: 'WP Engine rejected the credentials',
        fix: 'Check the API user ID and password in the WP Engine User Portal › API Access.',
        settings: true,
      };
    case 'WPE_API_NOT_FOUND':
      return { title: 'Not found on WP Engine', fix: 'Check that the API user can access this account and install.', settings: false };
    case 'WPE_API_RATE_LIMITED':
      return { title: 'WP Engine API busy', fix: 'Too many requests: wait a minute and try again.', settings: false };
    case 'WPE_API_NETWORK':
      return { title: 'Can’t reach WP Engine', fix: 'Check your internet connection and try again.', settings: false };
    case 'WPE_API_SETTINGS_INVALID':
      return { title: 'Invalid WP Engine API settings', fix: 'Enter the credentials again in Settings › Hosting.', settings: true };
    case 'WPE_API_HTTP':
      return { title: 'WP Engine API error', fix: 'WP Engine answered with an error: try again later.', settings: false };
    default:
      return { title: 'Something went wrong', fix: 'Try again.', settings: false };
  }
}

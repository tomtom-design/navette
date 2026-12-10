/*
 * Core's connection test log lines (T99 FTP, T114 SFTP), as the demo backends write them to a test's job (T112): where
 * the password came from (never the value) and what the root holds.
 */
import type { ConnectionTestSecret } from '@navette/core';

/** Core's "Password: …" line: where it came from and what it looked like, never the value. */
export function demoSecretLabel(secret: ConnectionTestSecret): string {
  const source =
    secret.provider === 'typed' ? 'typed in the form' : secret.provider === 'keychain' ? 'from the Keychain' : `from 1Password${secret.account ? ` (account ${secret.account})` : ''}`;
  const value = secret.value === 'ok' ? '' : secret.value === 'empty' ? ' (empty)' : ' (with spaces or line breaks around it)';
  return `${source}${value}`;
}

/** Core's WordPress markers line (inspectWordPressRoot). */
export function demoMarkersLine(root: string, found: readonly string[], looksLikeWordPress: boolean): string {
  const has = (n: string) => found.includes(n);
  const missing = [...(has('wp-config.php') || has('../wp-config.php') ? [] : ['wp-config.php']), ...['wp-includes', 'wp-content'].filter((n) => !has(n))];
  return `WordPress markers in ${root}: ${found.length > 0 ? `found ${found.join(', ')}` : 'none found'}${missing.length > 0 ? `; missing ${missing.join(', ')}` : ''}: ${looksLikeWordPress ? 'looks like WordPress' : 'not WordPress'}`;
}

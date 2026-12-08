export const REDACTED = '***';

export type Redactor = (text: string) => string;

/**
 * Build a function replacing every occurrence of each secret (and its URL-encoded form) with `***`.
 * Empty/undefined secrets are ignored; longer secrets are replaced first so overlapping secrets
 * do not leak a suffix.
 */
export function createRedactor(secrets: ReadonlyArray<string | null | undefined> = []): Redactor {
  const variants = new Set<string>();
  for (const s of secrets) {
    if (!s) continue;
    variants.add(s);
    const encoded = encodeURIComponent(s);
    if (encoded !== s) variants.add(encoded);
  }
  if (variants.size === 0) return (t) => t;
  const sorted = [...variants].sort((a, b) => b.length - a.length);
  const re = new RegExp(sorted.map(escapeRegExp).join('|'), 'g');
  return (text) => text.replace(re, REDACTED);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

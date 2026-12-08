const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

export function relativeTime(input: string | number, now = Date.now()): string {
  const t = typeof input === 'number' ? input : Date.parse(input);
  if (Number.isNaN(t)) return '';
  const diff = (t - now) / 1000;
  const abs = Math.abs(diff);
  if (abs < 45) return 'just now';
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['minute', 60],
    ['hour', 3600],
    ['day', 86400],
    ['week', 604800],
    ['month', 2629800],
    ['year', 31557600],
  ];
  let chosen: [Intl.RelativeTimeFormatUnit, number] = units[0]!;
  for (const u of units) if (abs >= u[1]) chosen = u;
  return rtf.format(Math.round(diff / chosen[1]), chosen[0]);
}

export function bytes(n: number): string {
  if (n < 1000) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1000;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

export function count(n: number): string {
  return n.toLocaleString('en-US');
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(s % 60).padStart(2, '0')}s`;
}

export function clockTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

/** Display aliases for `tildify`, longest prefix first (screenshot mode only: shotPathAliases). */
let pathAliases: Array<{ prefix: string; label: string }> = [];

/** Screenshot mode: show its scratch folders as `~/…` (display only; nothing else sets these). */
export function setPathAliases(aliases: Array<{ prefix: string; label: string }>): void {
  pathAliases = aliases.filter((a) => a.prefix.length > 1).sort((a, b) => b.prefix.length - a.prefix.length);
}

/** `/Users/me/LocalSites/x` → `~/LocalSites/x` (display only). */
export function tildify(p: string): string {
  const alias = pathAliases.find((a) => p === a.prefix || p.startsWith(`${a.prefix}/`));
  if (alias) return alias.label + p.slice(alias.prefix.length);
  return p.replace(/^\/Users\/[^/]+/, '~');
}

export function hostOf(url: string | undefined): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    return u.host;
  } catch {
    return url;
  }
}

export function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

/** `Dec 7, 2026` (empty for an invalid date). */
export function shortDate(input: string | number): string {
  const t = typeof input === 'number' ? input : Date.parse(input);
  if (Number.isNaN(t)) return '';
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

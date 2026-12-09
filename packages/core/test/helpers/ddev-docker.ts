/** `docker ps --format` rows (DdevRuntime's PS_FORMAT order) for mocked DDEV projects. */
export interface PsRowInput {
  project: string;
  approot: string;
  /** `running` (healthy), `starting` (health: starting), `paused`, `exited`. */
  state?: 'running' | 'starting' | 'paused' | 'exited';
  /** Include the shared router row (default true). */
  router?: boolean;
}

export function psRows(o: PsRowInput): string {
  const state = o.state ?? 'running';
  const status =
    state === 'running' ? 'Up 2 minutes (healthy)' : state === 'starting' ? 'Up 2 seconds (health: starting)' : state === 'paused' ? 'Up 2 minutes (Paused)' : 'Exited (0) 1 minute ago';
  const dockerState = state === 'starting' ? 'running' : state;
  const row = (service: 'web' | 'db', id: string): string =>
    [id, `ddev-${o.project}-${service}`, o.project, service, o.approot, dockerState, status].join('\t');
  const lines = [row('web', 'c0ffee000001'), row('db', 'c0ffee000002')];
  if (o.router ?? true) lines.push(['beef00000003', 'ddev-router', '', 'ddev-router', '', 'running', 'Up 2 days (healthy)'].join('\t'));
  return lines.join('\n') + '\n';
}

/** What a mocked `docker ps` should print for `args`, given the project's state (none when stopped). */
export function dockerPs(args: readonly string[], project: string, approot: string, state: string): string {
  if (args[0] !== 'ps') return '';
  if (state !== 'running') return '';
  return psRows({ project, approot });
}

/** The line `ddev start` / `ddev restart` prints last. */
export const reachedAt = (url: string): string => `Successfully started\nYour project can be reached at ${url}\nSee 'ddev describe' for alternate URLs.\n`;

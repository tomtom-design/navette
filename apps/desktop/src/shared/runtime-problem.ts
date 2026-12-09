/*
 * Runtime (Docker / DDEV) errors as plain sentences: a start, stop or restart that failed, wherever it
 * ran (Start button, menu-bar item, a preview that starts the site, setup, new site). Pure.
 */

export interface RuntimeProblem {
  title: string;
  fix: string;
}

/** Title and fix for a runtime error code (undefined for any other code). */
export function runtimeProblem(code: string | undefined): RuntimeProblem | undefined {
  switch (code) {
    // Core (T79): `ddev start`/`stop` failed with Docker down, after one automatic Docker Desktop start and retry.
    case 'DOCKER_NOT_RUNNING':
      return { title: 'Docker isn’t running', fix: 'Navette tried to start Docker Desktop. Open it, wait until it says it’s running, then try again.' };
    default:
      return undefined;
  }
}

/** The same in one line, for the hints above an error message (setup, new site). */
export function runtimeProblemHint(code: string | undefined): string | undefined {
  const p = runtimeProblem(code);
  return p ? `${p.title}. ${p.fix}` : undefined;
}

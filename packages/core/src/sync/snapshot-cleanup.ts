/*
 * What a failed or cancelled safety snapshot (pre-pull, pre-restore) left behind is removed (T170), but
 * never a snapshot that already had that name before the attempt (T172): the name is checked against the
 * runtime's listing taken just before `snapshot()`.
 */
import type { JobContext } from '../jobs/index.js';
import type { LocalTarget } from '../runtime/types.js';

/** The snapshot names the runtime lists now; undefined when it cannot list them (then nothing is removed later). */
export async function snapshotNamesBefore(local: Pick<LocalTarget, 'listSnapshots'>, ctx?: JobContext): Promise<ReadonlySet<string> | undefined> {
  try {
    return new Set((await local.listSnapshots(ctx)).map((s) => s.name));
  } catch {
    return undefined;
  }
}

/**
 * After `snapshot(name)` failed or was cancelled: remove what it may have left, only when the name was
 * free before the attempt (`before` lists it, or could not be read: fail closed). Best effort: the
 * removal's own error is swallowed, the snapshot's error is the one reported.
 */
export async function removeFailedSnapshot(local: Pick<LocalTarget, 'removeSnapshot'>, name: string, before: ReadonlySet<string> | undefined): Promise<void> {
  if (!before || before.has(name)) return;
  await Promise.resolve()
    .then(() => local.removeSnapshot(name))
    .catch(() => undefined);
}

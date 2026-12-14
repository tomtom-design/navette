/*
 * A site's backups with the real engines (T142): core's listSiteBackups over Navette's data dir, the local database
 * snapshots listed through the DDEV runtime's LocalTarget.listSnapshots (it reads `<root>/.ddev/db_snapshots` on the
 * host: no `ddev` command, no container, the site is never started). Read-only.
 */
import { listSiteBackups } from '@navette/core';
import type { BackupInventory, RuntimeProvider, Site } from '@navette/core';
import type { BackupsBackend } from '../backends.js';

export class CoreBackupsBackend implements BackupsBackend {
  constructor(
    private readonly dataDir: string,
    private readonly runtime: Pick<RuntimeProvider, 'localTarget'>,
  ) {}

  list(site: Site): Promise<BackupInventory> {
    return listSiteBackups(this.dataDir, site, { runtime: this.runtime });
  }
}

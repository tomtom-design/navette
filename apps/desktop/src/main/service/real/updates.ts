/*
 * Updates report on the real engine (T78): core's updatesReport / readUpdatesReport (CONTRACTS.md#updates-report) over
 * the service's DdevRuntime. Read-only: WP-CLI lists versions locally (a stopped site is never started) and over SSH
 * (WP Engine, SSH hosts); SFTP / FTP hosts have no shell. Remote checks use the transport options the sync path uses
 * (Navette's SSH identity, its SFTP host key and FTPS certificate pins in the data dir), never other keys.
 */
import { readUpdatesReport, updatesReport } from '@navette/core';
import type { JobContext, RuntimeProvider, Site, UpdatesReport, UpdatesReportOptions } from '@navette/core';
import type { UpdatesBackend, UpdatesCheckInput } from '../backends.js';
import { transportOptions } from './sync.js';

export interface CoreUpdatesBackendOptions {
  /** Navette data dir: the cache (`<dataDir>/updates/<siteId>.json`). */
  dataDir: string;
  /** The service's runtime (status: never started; localTarget: WP-CLI in the running site). */
  runtime: Pick<RuntimeProvider, 'status' | 'localTarget'>;
  /** Pinned SFTP host keys (`<dataDir>/sftp_known_hosts.json`), as for syncs. */
  sftpKnownHostsFile?: string;
  /** Pinned FTPS certificates (`<dataDir>/ftp_tls_pins.json`), as for syncs. */
  ftpTlsPinsFile?: string;
  /** T109: let core copy, once, `~/.navette`'s transport files into `dataDir`, as for syncs (select.ts). Default false. */
  migrateFromHome?: boolean;
  /** Core's report (tests inject a fake). */
  report?: (site: Site, opts: UpdatesReportOptions, ctx: JobContext) => Promise<UpdatesReport>;
}

export class CoreUpdatesBackend implements UpdatesBackend {
  constructor(private readonly opts: CoreUpdatesBackendOptions) {}

  report(site: Site, ctx: JobContext, input: UpdatesCheckInput): Promise<UpdatesReport> {
    const runtime = this.opts.runtime;
    // A Local import not set up yet: its folder is Local's, so DDEV is not even asked (core reports it not running).
    const local: Pick<RuntimeProvider, 'status' | 'localTarget'> =
      input.localRunnable === false ? { status: () => Promise.resolve({ state: 'missing' }), localTarget: (s) => runtime.localTarget(s) } : runtime;
    const run = this.opts.report ?? updatesReport;
    return run(
      site,
      {
        dataDir: this.opts.dataDir,
        runtime: local,
        // T109: the transports' own files (bridge records, FTP times) in the data dir too, like every sync session.
        ...transportOptions(input.sshIdentity, this.opts.sftpKnownHostsFile, this.opts.ftpTlsPinsFile, {
          dataDir: this.opts.dataDir,
          migrateFromHome: this.opts.migrateFromHome === true,
        }),
      },
      ctx,
    );
  }

  async cached(site: Site): Promise<UpdatesReport | undefined> {
    return readUpdatesReport(this.opts.dataDir, site.id).catch(() => undefined);
  }
}

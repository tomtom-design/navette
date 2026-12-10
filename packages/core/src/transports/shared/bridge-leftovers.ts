/*
 * pendingBridgeLeftovers (contract ftp-real-host-followups, "Leftover DB bridges"): the DB bridges an
 * earlier run recorded for a host but could not confirm as deleted. Read-only (opens no connection, never
 * writes): it only reads the local bridge journal (ftp_bridges.json / sftp_bridges.json, in the same data dir
 * as the transports: the default one when none is given), keyed by bridgeEndpointKey (host + port + user +
 * root, whatever the scheme), matching a legacy scheme-specific key it finds in memory only (BridgeJournal.peek,
 * exact old keys included; the journal's writers persist that migration). Actual cleanup happens on the next
 * successful connection (BridgedTransport.sweepLeftoverBridges); this is only the read side, for the
 * environment card.
 */
import type { FtpHost, SftpHost } from '../../types/index.js';
import { BridgeJournal, legacyBridgeKeys } from './bridge-journal.js';
import type { TransportDataFileName } from './data-dir.js';
import { transportDataFile } from './data-dir.js';
import { bridgeEndpointKey } from './remote-checks.js';

/**
 * 21, or 990 for implicit FTPS (mirrors ftpDefaultPort/ftpPort in ftp-transport.ts). Duplicated here,
 * rather than imported, to avoid a cycle: ftp-transport.ts imports bridged-transport.ts, which imports
 * bridge-journal.ts from this same folder.
 */
function ftpPortOf(host: FtpHost): number {
  return host.port ?? (host.security === 'ftps-implicit' ? 990 : 21);
}

function endpointKeyOf(host: SftpHost | FtpHost): string {
  const port = host.type === 'ftp' ? ftpPortOf(host) : host.port ?? 22;
  return bridgeEndpointKey({ host: host.host, port, user: host.user, root: host.root });
}

/**
 * The DB bridges recorded locally for `host` (SFTP or FTP) that an earlier run could not confirm as
 * deleted: `{ path, recordedAt }` for each, oldest first. Empty when there is no record, or none for this
 * host. Read-only, with no connection: `opts.dataDir` / `opts.bridgeJournalFile` mirror the transport's
 * own options (default: `transportDataFile('<ftp|sftp>_bridges.json', { dataDir })`, the default data dir
 * without `dataDir`, as for the transports).
 */
export async function pendingBridgeLeftovers(
  host: SftpHost | FtpHost,
  opts: { dataDir?: string; bridgeJournalFile?: string } = {},
): Promise<Array<{ path: string; recordedAt: string }>> {
  const fileName: TransportDataFileName = host.type === 'ftp' ? 'ftp_bridges.json' : 'sftp_bridges.json';
  const file = opts.bridgeJournalFile ?? transportDataFile(fileName, { dataDir: opts.dataDir });
  const entries = await new BridgeJournal(file).peek(endpointKeyOf(host), legacyBridgeKeys(host));
  return entries.map((e) => ({ path: e.path, recordedAt: e.recordedAt }));
}

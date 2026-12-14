import { DdevRuntime } from '@navette/core';
import type { Site } from '@navette/core';
import type { BackendKind } from '../../shared/types.js';
import { homebrewInstalled } from '../homebrew.js';
import type { Backends } from './backends.js';
import { DemoAdminLogin } from './demo/admin-login.js';
import { DemoBackups } from './demo/backups.js';
import { DemoDeleteSite } from './demo/delete-site.js';
import { DemoDeploy } from './demo/deploy.js';
import { DemoNewSite } from './demo/new-site.js';
import { DemoRuntimeEdit } from './demo/runtime-edit.js';
import { DemoRuntime, demoHomebrew } from './demo/runtime.js';
import { DemoSetup } from './demo/setup.js';
import { DemoFtp } from './demo/ftp.js';
import { DemoSftp } from './demo/sftp.js';
import type { DemoSetupPin } from './demo/setup.js';
import { DemoSshIdentity } from './demo/ssh-identity.js';
import { DemoSync } from './demo/sync.js';
import { DemoTemplates } from './demo/templates.js';
import { DemoUpdates } from './demo/updates.js';
import { DemoDatabase } from './demo/database.js';
import { DemoWpe } from './demo/wpe.js';
import { CoreSetupBackend } from './real/adopt.js';
import { CoreAdminLoginBackend } from './real/admin-login.js';
import { CoreBackupsBackend } from './real/backups.js';
import { CoreDeleteSiteBackend } from './real/delete-site.js';
import { CoreDeployBackend } from './real/deploy.js';
import { CoreNewSiteBackend } from './real/new-site.js';
import { CoreRuntimeEditBackend } from './real/runtime-edit.js';
import { createRealFtpBackend } from './real/ftp.js';
import { createRealSftpBackend } from './real/sftp.js';
import { CoreSshIdentity } from './real/ssh-identity.js';
import { CoreSyncBackend } from './real/sync.js';
import { CoreTemplateBackend } from './real/templates.js';
import { CoreUpdatesBackend } from './real/updates.js';
import { CoreDatabaseBackend } from './real/database.js';
import { createRealWpeBackend } from './real/wpe.js';
import { ftpTlsPinsFile } from './ftp.js';
import { sftpKnownHostsFile } from './sftp.js';

export const NAVETTE_BACKEND_ENV = 'NAVETTE_BACKEND';

export interface BackendSelection {
  kind: BackendKind;
  /** Set when the env value was neither empty, "demo" nor "real": the caller should log this and fall back to real. */
  warning?: string;
}

/** `NAVETTE_BACKEND=real|demo` (default real; unset/empty and anything unrecognized fall back to real). */
export function backendFromEnv(env: NodeJS.ProcessEnv = process.env): BackendSelection {
  const raw = env[NAVETTE_BACKEND_ENV];
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return { kind: 'real' };
  if (normalized === 'demo') return { kind: 'demo' };
  if (normalized === 'real') return { kind: 'real' };
  return { kind: 'real', warning: `unknown ${NAVETTE_BACKEND_ENV}=${JSON.stringify(raw)}: defaulting to real` };
}

export interface BackendDeps {
  listSites: () => Promise<Site[]>;
  /** Navette data dir (sync backups, history, locks; the SFTP/FTP transports' pins and bridge records, T109). */
  dataDir: string;
  /**
   * T109: let core copy, once, the transport files of `~/.navette` into `dataDir` (TransportOptions.migrateFromHome).
   * Only a launch a person made on the default data dir (launch-mode.ts migratesTransportFilesFromHome). Default false.
   */
  migrateFromHome?: boolean;
  /** Demo delay multiplier (0 = instant). */
  demoSpeed?: number;
  /** Demo launch states by site id (screenshot mode's synthetic sites). Default: a mix seeded from the site list. */
  demoInitial?: { running?: string[]; setup?: Record<string, DemoSetupPin> };
}

/**
 * The single swap point between demo and real engines.
 *  - demo: in-memory runtime + sync with realistic output; never touches Docker, DDEV or a server.
 *  - real: core's DdevRuntime (constructing it runs nothing) + SyncSession through CoreSyncBackend,
 *    core's secrets + WP Engine API client.
 */
export function createBackends(
  kind: BackendKind,
  deps: BackendDeps,
): {
  backends: Backends;
  warning?: string;
  /** Demo only: forget simulated runtime and setup changes and the sites it created, back to the launch states. */
  resetDemo?: () => Promise<void>;
} {
  if (kind === 'real') {
    const runtime = new DdevRuntime({ listSites: deps.listSites });
    // SFTP host keys are pinned in Navette's data dir (never ~/.ssh), for syncs, copies and connection tests alike.
    const knownHostsFile = sftpKnownHostsFile(deps.dataDir);
    // T109: every transport core builds for the app keeps its files (pins, bridge records, FTP mtimes) in Navette's data dir, like the CLI.
    const transportData = { dataDir: deps.dataDir, migrateFromHome: deps.migrateFromHome === true };
    return {
      backends: {
        kind: 'real',
        runtime,
        sync: new CoreSyncBackend({
          dataDir: deps.dataDir,
          localTarget: (site) => runtime.localTarget(site),
          sftpKnownHostsFile: knownHostsFile,
          ftpTlsPinsFile: ftpTlsPinsFile(deps.dataDir),
          migrateFromHome: transportData.migrateFromHome,
        }),
        setup: new CoreSetupBackend(runtime),
        // PHP / database / local URL edits: snapshot first; the admin dialog only for non-ddev.site hostnames.
        runtimeEdit: new CoreRuntimeEditBackend(runtime),
        // New site: a folder in the sites folder, DDEV, then wordpress.org or a full pull of an environment.
        newSite: new CoreNewSiteBackend(runtime, {}, knownHostsFile, { ...transportData, ftpTlsPinsFile: ftpTlsPinsFile(deps.dataDir) }),
        // 1Password (`op read`), Keychain (`security`) and the WP Engine API: only when an action needs them.
        wpe: createRealWpeBackend(),
        // Settings > Connections: stats the .pub / agent socket, fingerprints a Navette-owned .pub.
        sshIdentity: new CoreSshIdentity(),
        // Git deploys: local git, `git push` (fast-forward only) and gh, only when the user deploys.
        deploy: new CoreDeployBackend({}, { dataDir: deps.dataDir }),
        // SFTP-only environments: core's read-only connection test, host key pins, Keychain writes (only when the user acts).
        sftp: createRealSftpBackend(),
        // FTP environments: core's read-only connection test, certificate pins (explicit only), Keychain writes (only when the user acts).
        ftp: createRealFtpBackend(),
        // Delete Site (T72): folder checks, `ddev list` / `describe`, core's full export and `ddev delete`, only when the user deletes.
        deleteSite: new CoreDeleteSiteBackend(runtime),
        // WP Admin login (T74): a one-time token file in the project's .ddev and `wp user list`, only when the user asks.
        adminLogin: new CoreAdminLoginBackend(runtime, deps.dataDir),
        // Site templates (T76): core's TemplateStore in the data dir; git and the template's commands only when the user asks.
        templates: new CoreTemplateBackend(runtime, deps.dataDir),
        // Updates report (T78): read-only WP-CLI locally (never starts a site) and over SSH with the sync path's identity and pins.
        updates: new CoreUpdatesBackend({
          dataDir: deps.dataDir,
          runtime,
          sftpKnownHostsFile: knownHostsFile,
          ftpTlsPinsFile: ftpTlsPinsFile(deps.dataDir),
          migrateFromHome: transportData.migrateFromHome,
        }),
        // Database export, import and snapshot (T147): the CLI's LocalTarget calls, only when the user asks.
        database: new CoreDatabaseBackend(runtime),
        // T148: Homebrew installed? A file check for the brew binary, only when a health fix is a brew command.
        homebrew: () => Promise.resolve(homebrewInstalled()),
        // T142: core's backups inventory; snapshots read from the project's snapshot folder on the host (never starts a site).
        backups: new CoreBackupsBackend(deps.dataDir, runtime),
      },
    };
  }
  const speed = deps.demoSpeed !== undefined ? { speed: deps.demoSpeed } : {};
  const initial = deps.demoInitial;
  const runtime = new DemoRuntime({ listSites: deps.listSites, ...speed, ...(initial?.running ? { initiallyRunning: initial.running } : {}) });
  const setup = new DemoSetup({ listSites: deps.listSites, runtime, ...speed, ...(initial?.setup ? { pinned: initial.setup } : {}) });
  // Simulated identity (NAVETTE_DEMO_SSH_IDENTITY): no file is looked at.
  const sshIdentity = new DemoSshIdentity();
  // Simulated creation; the site it creates is added to the (demo data dir's) registry.
  const newSite = new DemoNewSite({ runtime, ...speed, sshPreflight: (env, settings) => sshIdentity.preflight(env, settings) });
  const deploy = new DemoDeploy(speed);
  // Simulated SFTP servers and host key pins (NAVETTE_DEMO_SFTP=hostkey-changed); never connects nor runs `security`.
  const sftp = new DemoSftp(speed);
  // Simulated FTP servers, certificates and pins (NAVETTE_DEMO_FTP=self-signed | cert-changed); never connects nor runs `security`.
  const ftp = new DemoFtp(speed);
  // Simulated export and removal; a deleted site is only hidden (never the disk, DDEV or the registry).
  const deleteSite = new DemoDeleteSite({ listSites: deps.listSites, ...speed });
  // Fictional templates in memory and simulated steps (one fails its commands: yarn); never git, a command or WP-CLI.
  const templates = new DemoTemplates(speed);
  // Fictional plugins and themes, a cached report from the day before; never WP-CLI nor a connection.
  const updates = new DemoUpdates({ runtime, setupState: (site) => setup.state(site), ...speed });
  // Previews need the local site running, as with the real engine.
  const sync = new DemoSync({
    ...speed,
    // T141: past syncs with backups of every kind; stand-in backup files only in a scratch data dir.
    dataDir: deps.dataDir,
    localStatus: (site) => runtime.status(site),
    sshPreflight: (env, settings) => sshIdentity.preflight(env, settings),
    sftpPreflight: (env) => sftp.preflight(env),
    ftpPreflight: (env) => ftp.preflight(env),
  });
  return {
    backends: {
      kind: 'demo',
      runtime,
      sync,
      // Setup states and the adopt job are simulated in memory (nothing copied, registry untouched).
      setup,
      // Plans with core's rules, simulated jobs; results live in memory (no disk, DDEV, /etc/hosts or registry).
      runtimeEdit: new DemoRuntimeEdit({ listSites: deps.listSites, runtime, setupState: (site) => setup.state(site), ...speed }),
      // Fake API accounts and installs; never runs op/security nor calls WP Engine.
      wpe: new DemoWpe({ listSites: deps.listSites, ...speed }),
      sshIdentity,
      newSite,
      // Simulated detection, plans, redeploys and GitHub Actions runs (NAVETTE_DEMO_DEPLOY picks a scenario); never runs git or gh.
      deploy,
      sftp,
      ftp,
      deleteSite,
      // Fictional administrators and a random token (NAVETTE_DEMO_ADMIN_LOGIN=fail | no-users | users-fail); never WP-CLI.
      adminLogin: new DemoAdminLogin({ runtime, setupState: (site) => setup.state(site), ...speed }),
      templates,
      updates,
      // Simulated export, import and snapshot (NAVETTE_DEMO_DB=import-fails | restore-fails); never a file nor DDEV.
      database: new DemoDatabase({ runtime, ...speed }),
      // T148: Homebrew there unless NAVETTE_DEMO_HEALTH says `homebrew-missing` (read on each check); no file looked at.
      homebrew: () => Promise.resolve(demoHomebrew()),
      // T142: an invented inventory of every kind and state from the demo sync's history (NAVETTE_DEMO_BACKUPS picks a
      // case); only on a scratch data dir: empty on the real one, nothing written there.
      backups: new DemoBackups({ sync, dataDir: deps.dataDir }),
    },
    resetDemo: () => {
      runtime.reset();
      setup.reset();
      deploy.reset();
      sftp.reset();
      ftp.reset();
      deleteSite.reset();
      templates.reset();
      updates.reset();
      // T109: the simulated leftover DB bridges are back (NAVETTE_DEMO_SYNC=bridge-leftovers).
      sync.reset();
      return newSite.reset();
    },
  };
}

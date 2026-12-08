/**
 * Synthetic Local installation (no real client data): Local's data dir, its log dir and the site
 * folders, all inside a temp dir.
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const T_PROD_PUSH = Date.UTC(2026, 9, 1, 12, 0, 0);
export const T_STG_PULL = Date.UTC(2026, 9, 5, 15, 0, 0);
export const SECRET_DB_PASSWORD = 's3cret-root-pw-fixture';
export const SECRET_LIVELINK = 'livelink-pass-fixture';

export interface LocalFixture {
  base: string;
  localDir: string;
  logsDir: string;
  sitesDir: string;
  ids: { acme: string; beta: string; gamma: string; delta: string };
}

const iso = (t: number) => new Date(t).toISOString();
const logLine = (cls: string, message: string, t: number) =>
  JSON.stringify({ class: cls, level: 'debug', message, thread: 'main', timestamp: iso(t) });

export async function createLocalFixture(): Promise<LocalFixture> {
  const base = await mkdtemp(path.join(tmpdir(), 'navette-local-fixture-'));
  const localDir = path.join(base, 'Local');
  const logsDir = path.join(base, 'Logs');
  const sitesDir = path.join(base, 'LocalSites');
  await mkdir(localDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });

  const ids = { acme: 'aaaAAA111', beta: 'bbbBBB222', gamma: '-ggGGG333', delta: 'dddDDD444' };
  const acmeRoot = path.join(sitesDir, 'acme-corp');
  const betaRoot = path.join(sitesDir, 'Beta_Site');
  const gammaRoot = path.join(sitesDir, 'gamma');
  const deltaRoot = path.join(sitesDir, 'delta-missing');
  for (const r of [acmeRoot, betaRoot, gammaRoot]) await mkdir(path.join(r, 'app', 'public'), { recursive: true });

  const sites = {
    [ids.acme]: {
      id: ids.acme,
      name: 'Acme Corp ',
      domain: 'acme-corp.local',
      path: acmeRoot,
      phpVersion: '8.1.0',
      database: 'mysql-8.0.35',
      webServer: 'nginx-1.26.1',
      multiSite: '',
      environment: 'custom',
      mysql: { database: 'local', user: 'root', password: SECRET_DB_PASSWORD },
      liveLinkSettings: { subdomain: 'x', basicAuthUsername: 'u', basicAuthPassword: SECRET_LIVELINK },
      services: {
        php: { name: 'php', version: '8.3.10', role: 'php', type: 'lightning' },
        mysql: { name: 'mysql', version: '8.0.35', role: 'db', type: 'lightning' },
        nginx: { name: 'nginx', version: '1.26.1', role: 'http', type: 'lightning' },
        mailpit: { name: 'mailpit', version: '1.24.1', type: 'lightning' },
      },
      hostConnections: [
        {
          hostId: 'wpe',
          userId: 'user-1',
          accountId: 'acct-1',
          remoteSiteId: 'wpe-site-acme',
          remoteSiteEnv: 'production',
          database: true,
          databaseOnly: false,
          magicSync: true,
        },
      ],
    },
    [ids.beta]: {
      id: ids.beta,
      name: 'Beta Site',
      domain: 'beta-site.local',
      path: betaRoot,
      phpVersion: '7.4.33',
      database: 'mariadb-10.4.32',
      webServer: 'apache-2.4.43',
      multiSite: 'ms-subdir',
      hostConnections: null,
    },
    [ids.gamma]: {
      id: ids.gamma,
      name: 'Gamma',
      domain: 'gamma.local',
      // Local stores some paths with ~
      path: gammaRoot,
      services: {
        php: { name: 'php', version: '8.2.29', role: 'php' },
        mysql: { name: 'mysql', version: '8.4.0', role: 'db' },
        nginx: { name: 'nginx', version: '1.26.1', role: 'http' },
      },
      hostConnections: [
        { hostId: 'wpe', remoteSiteId: 'wpe-site-gamma', remoteSiteEnv: 'development' },
        { hostId: 'flywheel', remoteSiteId: 'fw-1' },
      ],
    },
    [ids.delta]: {
      id: ids.delta,
      name: 'Delta',
      path: deltaRoot,
      services: { php: { name: 'php', version: '8.2.1', role: 'php' } },
    },
    broken: { name: 3 },
  };
  await writeFile(path.join(localDir, 'sites.json'), JSON.stringify(sites, null, 2));

  await writeFile(
    path.join(localDir, `connect-events-${ids.acme}.json`),
    JSON.stringify([
      { timestamp: T_STG_PULL, direction: 'pull', environment: 'staging', remoteInstallName: 'Acme Corp' },
      { timestamp: T_PROD_PUSH, direction: 'push', environment: 'production', remoteInstallName: 'Acme Corp' },
    ]),
  );
  await writeFile(
    path.join(localDir, `connect-events-${ids.gamma}.json`),
    JSON.stringify([
      { timestamp: T_PROD_PUSH, direction: 'push', environment: 'development', remoteInstallName: 'Gamma Studio!' },
    ]),
  );
  await writeFile(path.join(localDir, 'connect-events-unknown.json'), '{not json');

  const min = 60_000;
  const lines = [
    'not a json line at all',
    logLine(
      'RsyncService',
      `Running rsync with following args: '-avz', '-e', 'ssh -i key', '${acmeRoot}/app/public/', 'local+rsync+acmeprod@acmeprod.ssh.wpengine.net:/sites/acmeprod/'`,
      T_PROD_PUSH - 5 * min,
    ),
    logLine(
      'SshService',
      `Running SSH with following args: '-F', '/dev/null', 'local+db+push+acmeprod@acmeprod.ssh.wpengine.net', 'wp db import'`,
      T_PROD_PUSH - 4 * min,
    ),
    logLine(
      'Process',
      `wp --path=${acmeRoot}/app/public search-replace //acme-corp.local //www.acme.example --skip-columns=guid`,
      T_PROD_PUSH - 3 * min,
    ),
    logLine('WPEPullService', `Pulling database for site ${ids.acme} from acmestg.wpenginepowered.com`, T_STG_PULL - 3 * min),
    logLine(
      'RsyncService',
      `Running rsync with following args: '-avzum', 'local+rsync+acmestg@acmestg.ssh.wpengine.net:/sites/acmestg/./wp-content/', '${acmeRoot}/app/public/'`,
      T_STG_PULL - 2 * min,
    ),
    logLine(
      'SshService',
      `Running SSH with following args: 'local+db+pull+zetaprod@zetaprod.ssh.wpengine.net', 'wp db export'`,
      T_STG_PULL,
    ),
  ];
  await writeFile(path.join(logsDir, 'local-lightning.log'), lines.join('\n') + '\n');
  await writeFile(path.join(logsDir, 'unrelated.log'), 'acmewrong@acmewrong.ssh.wpengine.net\n');

  // Last WPE dump left by Local in gamma's docroot (weak hint).
  await mkdir(path.join(gammaRoot, 'app', 'public', '_wpeprivate'), { recursive: true });
  await writeFile(
    path.join(gammaRoot, 'app', 'public', '_wpeprivate', 'autoload.sql'),
    [
      "INSERT INTO wp_options VALUES (1,'upload_path','/nas/content/live/gammadev1/wp-content/uploads','yes');",
      "INSERT INTO wp_options VALUES (2,'x','https://gammadev1.wpenginepowered.com/foo','yes');",
      "INSERT INTO wp_options VALUES (3,'y','https://updates.wpengine.com/','yes');",
      "INSERT INTO wp_options VALUES (4,'z','/nas/content/live/gammadev1/','yes');",
    ].join('\n'),
  );

  return { base, localDir, logsDir, sitesDir, ids };
}

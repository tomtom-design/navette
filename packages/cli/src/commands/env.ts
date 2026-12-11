/*
 * `navette env test <slug> <env>`: the read-only connection test of an environment, by host type (T135):
 * SSH and WP Engine (core's testSshConnection: Navette's identity and ssh options, as push/pull), SFTP
 * (testSftpConnection: a new host key is pinned in <dataDir>/sftp_known_hosts.json, as the app does) and
 * FTP (testFtpConnection: pins in <dataDir>/ftp_tls_pins.json are read, never written). Nothing is written
 * on the server. Exit code 1 when the test throws, when the root is missing or not WordPress, or (SSH / WP
 * Engine) when WP-CLI does not run.
 */
import { homedir } from 'node:os';
import type { Command } from 'commander';
import {
  FTP_TEST_JOB_KIND,
  ftpPort,
  isEnvironmentProtected,
  migrateTransportFilesFromHome,
  SFTP_TEST_JOB_KIND,
  sshConnectionTestTarget,
  SSH_TEST_JOB_KIND,
  testFtpConnection,
  testSftpConnection,
  testSshConnection,
  tildify,
  transportDataFile,
} from '@navette/core';
import type { ConnectionTestSecret, Environment, FtpConnectionTest, RootInspection, SftpConnectionTest, SshConnectionTest, SshConnectionTestOptions } from '@navette/core';
import { dataDirFrom, registryFrom, verboseFrom } from '../context.js';
import type { CliIO } from '../io.js';
import { JobFailedError, runJob } from '../job-runner.js';
import { sshCliDeps, sshIdentityFromEnv } from './ssh.js';
import { findEnv } from './sync.js';

/** Overridable dependencies (tests: fake tests, a fake ssh binary). */
export const envCliDeps: {
  testSsh?: typeof testSshConnection;
  testSftp?: typeof testSftpConnection;
  testFtp?: typeof testFtpConnection;
  /** Extra options of the SSH test (tests: `sshPath`, `timeoutMs`). */
  ssh?: Partial<SshConnectionTestOptions>;
} = {};

type HostType = Environment['host']['type'];
type AnyTest = SshConnectionTest | SftpConnectionTest | FtpConnectionTest;

const SECURITY_LABEL = { 'ftps-explicit': 'FTPS explicit', 'ftps-implicit': 'FTPS implicit', plain: 'plain FTP (not encrypted)' } as const;

export function registerEnvCommands(program: Command, io: CliIO): void {
  const env = program.command('env').description("A site's environments (remote hosts): env test <slug> <env> tests the connection (read-only)");
  env
    .command('test <slug> <env>')
    .description('Test the connection to an environment (SSH, WP Engine, SFTP or FTP): log in, look at the root and WP-CLI; read-only')
    .option('--json', 'print the result as JSON')
    .action(async (slug: string, envName: string, opts: { json?: boolean }, cmd: Command) => {
      await runEnvTest(slug, envName, opts, cmd, io);
    });
}

async function runEnvTest(slug: string, envName: string, opts: { json?: boolean }, cmd: Command, io: CliIO): Promise<void> {
  const registry = registryFrom(cmd, io);
  const site = await registry.requireSite(slug);
  const env = findEnv(site, envName);
  const verbose = verboseFrom(cmd);
  const hostType = env.host.type;
  const head = { site: site.slug, env: env.name, hostType };

  let result: AnyTest;
  try {
    result = await runTest(env, cmd, io, verbose);
  } catch (err) {
    const e = err as { code?: unknown; message?: unknown; details?: unknown };
    const code = typeof e.code === 'string' ? e.code : undefined;
    const message = err instanceof Error ? err.message : String(err);
    if (opts.json) {
      const details = err instanceof JobFailedError ? err.details : (e.details as Record<string, unknown> | undefined);
      const hasDetails = details !== undefined && Object.keys(details).length > 0;
      io.out(JSON.stringify({ ok: false, ...head, error: { ...(code ? { code } : {}), message, ...(hasDetails ? { details } : {}) } }, null, 2));
    }
    throw new Error(code ? `${code}: ${message}` : message, { cause: err });
  }

  const problems = problemsOf(hostType, result);
  if (opts.json) io.out(JSON.stringify({ ok: problems.length === 0, ...head, problems, result }, null, 2));
  else io.out(formatEnvTest(hostType, result, problems, `${site.slug}/${env.name}`, sshCliDeps.home ?? homedir()));
  if (problems.length > 0) throw new Error(`connection test of ${site.slug}/${env.name} failed: ${problems.join('; ')}`);
}

async function runTest(env: Environment, cmd: Command, io: CliIO, verbose: boolean): Promise<AnyTest> {
  const host = env.host;
  if (host.type === 'ssh' || host.type === 'wpengine') {
    const test = envCliDeps.testSsh ?? testSshConnection;
    const sshOpts: SshConnectionTestOptions = {
      identity: sshIdentityFromEnv(io.env),
      ...(sshCliDeps.home !== undefined ? { home: sshCliDeps.home } : {}),
      ...envCliDeps.ssh,
    };
    const t = sshConnectionTestTarget(host);
    return runJob(io, SSH_TEST_JOB_KIND, `Test SSH connection to ${t.user}@${t.host}:${t.port}`, (ctx) => test(host, sshOpts, ctx), verbose);
  }

  const data = dataDirFrom(cmd, io);
  if (data.isDefault) {
    // The pins may still be in ~/.navette (before T108): move them first, as the transports do.
    const res = await migrateTransportFilesFromHome(data.dataDir);
    for (const e of res.errors) io.err(`warning: could not move Navette's transport files from ~/.navette (${e})`);
  }
  const prot = isEnvironmentProtected(env);
  if (host.type === 'sftp') {
    const test = envCliDeps.testSftp ?? testSftpConnection;
    const o = { knownHostsFile: transportDataFile('sftp_known_hosts.json', { dataDir: data.dataDir }), protected: prot };
    return runJob(io, SFTP_TEST_JOB_KIND, `Test SFTP connection to ${host.user}@${host.host}:${host.port ?? 22}`, (ctx) => test(host, o, ctx), verbose);
  }
  const test = envCliDeps.testFtp ?? testFtpConnection;
  const o = { tlsPinsFile: transportDataFile('ftp_tls_pins.json', { dataDir: data.dataDir }), protected: prot };
  return runJob(io, FTP_TEST_JOB_KIND, `Test FTP connection to ${host.user}@${host.host}:${ftpPort(host)}`, (ctx) => test(host, o, ctx), verbose);
}

function isSshTest(hostType: HostType, r: AnyTest): r is SshConnectionTest {
  return (hostType === 'ssh' || hostType === 'wpengine') && 'wpCli' in r;
}

/** Why the environment cannot be synced as it is (empty: it can). */
export function problemsOf(hostType: HostType, result: AnyTest): string[] {
  const problems: string[] = [];
  const root = result.root;
  if (!root.exists) problems.push(`${root.path} does not exist`);
  else if (!root.looksLikeWordPress) {
    const found = root.found.length > 0 ? ` (found only ${root.found.join(', ')})` : '';
    const suggested = root.suggestedRoots?.length ? `: WordPress found in ${root.suggestedRoots.join(', ')}, use it as the root` : '';
    problems.push(`${root.path} is not a WordPress folder${found}${suggested}`);
  }
  if (isSshTest(hostType, result) && !result.wpCli.ok) problems.push(result.wpCli.problem ?? 'WP-CLI does not run');
  return problems;
}

function rootLine(root: RootInspection): string {
  if (!root.exists) return `${root.path}: does not exist`;
  if (root.looksLikeWordPress) return `${root.path}: WordPress (${root.found.join(', ')})`;
  return `${root.path}: not WordPress${root.found.length > 0 ? ` (found only ${root.found.join(', ')})` : ''}`;
}

function secretLine(secret: ConnectionTestSecret): string {
  const source =
    secret.provider === 'typed' ? 'typed' : secret.provider === 'keychain' ? 'from the Keychain' : `from 1Password${secret.account ? ` (account ${secret.account})` : ''}`;
  const value = secret.value === 'ok' ? '' : secret.value === 'empty' ? ' (empty)' : ' (with spaces or line breaks around it)';
  return `${source}${value}`;
}

/** `home`: for `~/` in the known_hosts path (default: the user's home). */
export function formatEnvTest(hostType: HostType, result: AnyTest, problems: string[], label: string, home: string = homedir()): string {
  const lines: string[] = [];
  const row = (name: string, value: string): void => {
    lines.push(`${`${name}:`.padEnd(11)}${value}`);
  };
  if (isSshTest(hostType, result)) {
    const fp = result.hostKey.fingerprint ?? '(fingerprint not reported)';
    const file = result.hostKey.knownHostsFile ? tildify(result.hostKey.knownHostsFile, home) : undefined;
    const status = result.hostKey.status === 'added' ? `new: saved in ${file ?? 'the known hosts file'}` : `known${file ? `, in ${file}` : ''}`;
    row('Host key', `${fp} (${status})`);
  } else if ('hostKey' in result) {
    row('Host key', `${result.hostKey.fingerprint} (${result.hostKey.pinned === 'new' ? 'new: pinned' : 'known'})`);
  } else {
    const tls = result.tls;
    const trust = tls.trust === 'ca' ? ' (trusted by the system)' : tls.trust === 'pinned' ? ' (pinned)' : '';
    const cert = tls.fingerprint256 ? `, certificate ${tls.fingerprint256}${trust}` : '';
    row('Security', `${SECURITY_LABEL[tls.security]}${tls.protocol ? `, ${tls.protocol}` : ''}${cert}`);
  }
  if (!isSshTest(hostType, result) && result.secret) row('Password', secretLine(result.secret));
  row('Root', rootLine(result.root));
  if (result.root.suggestedRoots?.length) row('Suggested', result.root.suggestedRoots.join(', '));
  if (isSshTest(hostType, result)) row('WP-CLI', result.wpCli.ok ? (result.wpCli.version ?? 'runs') : `not available: ${result.wpCli.problem ?? 'does not run'}`);
  if ('securityWarnings' in result && result.securityWarnings?.length) for (const w of result.securityWarnings) row('Warning', w.message);
  lines.push('');
  lines.push(problems.length === 0 ? `OK: ${label} answers (read-only test: nothing was changed on the server).` : `FAILED: ${problems.join('; ')}`);
  return lines.join('\n');
}

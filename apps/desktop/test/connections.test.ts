/*
 * T16: Settings > Connections (Navette's own SSH identity), the per-environment identity toggle and
 * the sync sheet's identity errors. Temp folders only: no real ~/.navette, ~/.ssh, op or ssh-keygen.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NavetteError, SiteRegistry, sshIdentityMode } from '@navette/core';
import type { ExecResult, Host, LocalTarget, SshIdentitySettings, SyncDeps } from '@navette/core';
import { afterEach, describe, expect, it } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import type { SshIdentityBackend } from '../src/main/service/backends.js';
import { sshIdentityView, validatePublicKeyFile } from '../src/main/service/connections.js';
import type { ChooseFile } from '../src/main/service/connections.js';
import { DEMO_SSH_FINGERPRINT, DemoSshIdentity, demoSshIdentityVariant } from '../src/main/service/demo/ssh-identity.js';
import type { DemoSshIdentityVariant } from '../src/main/service/demo/ssh-identity.js';
import { DemoRuntime } from '../src/main/service/demo/runtime.js';
import { DemoSetup } from '../src/main/service/demo/setup.js';
import { DemoSync } from '../src/main/service/demo/sync.js';
import { CoreSshIdentity } from '../src/main/service/real/ssh-identity.js';
import { CoreSyncBackend } from '../src/main/service/real/sync.js';
import type { SyncSessionLike } from '../src/main/service/real/sync.js';
import { createBackends } from '../src/main/service/select.js';
import { createNavetteService } from '../src/main/service/service.js';
import { DEFAULT_SETTINGS, SettingsStore } from '../src/main/service/settings.js';
import { envSshIdentity, sshIdentityProblem, withSshIdentity } from '../src/shared/ssh-identity.js';
import { createFixture, FakeShell, siteInput, wpeEnv } from './helpers.js';

const DEFAULT_PUB = '.navette/ssh/wpengine.pub';
const AGENT = 'Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function tempDir(prefix = 'nvt-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A listening unix socket (an "agent"); short path: macOS caps socket paths at 104 bytes. */
async function listenSocket(file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const server: Server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(file, resolve);
  });
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
}

const PUB_LINE = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE2Q2bWbX0Jt6m3c8dPq1Uq3k8bJm2sYvXkQh6aZxwFv Navette (WP Engine)\n';

/** ssh-keygen stand-in: records the file it was asked about. */
function fakeKeygen(seen: string[]) {
  return (_cmd: string, args: readonly string[]): Promise<ExecResult> => {
    seen.push(args.at(-1)!);
    const stdout = '256 SHA256:Zm9vYmFyYmF6cXV4 Navette (WP Engine) (ED25519)\n';
    return Promise.resolve({ command: 'ssh-keygen', exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1 } satisfies ExecResult);
  };
}

/** Service on temp data + a temp home, demo engines unless overridden. */
async function makeService(
  opts: { home?: string; sshIdentity?: SshIdentityBackend; chooseFile?: ChooseFile; variant?: () => DemoSshIdentityVariant; identity?: SshIdentitySettings } = {},
) {
  const fx = await createFixture();
  cleanup.push(() => rm(fx.base, { recursive: true, force: true }));
  // Stored before the service starts (the agent socket has no UI setter: hand-edited file).
  if (opts.identity) await new SettingsStore(fx.dataDir).setSshIdentity(opts.identity);
  const home = opts.home ?? path.join(fx.base, 'home');
  const registry = new SiteRegistry({ dataDir: fx.dataDir });
  await registry.addSites([
    siteInput(fx, 'acme', [
      wpeEnv('env_prod', 'production', 'acmeprod'),
      wpeEnv('env_stg', 'staging', 'acmestg'),
      { id: 'env_dev', name: 'development', host: { type: 'ssh', host: 'dev.example', user: 'deploy', root: '/srv/www' } },
    ]),
  ]);
  const demoIdentity = new DemoSshIdentity({ home, variant: opts.variant ?? (() => 'found') });
  const runtime = new DemoRuntime({ listSites: () => registry.listSites(), speed: 0, initiallyRunning: ['site_acme'] });
  const service = createNavetteService({
    dataDir: fx.dataDir,
    backends: {
      kind: 'demo',
      runtime,
      sync: new DemoSync({ speed: 0, localStatus: (site) => runtime.status(site), sshPreflight: (env, s) => demoIdentity.preflight(env, s) }),
      setup: new DemoSetup({ listSites: () => registry.listSites(), runtime, speed: 0, initial: {}, home }),
      sshIdentity: opts.sshIdentity ?? demoIdentity,
    },
    shell: new FakeShell(),
    local: { dataDir: fx.localDir, logsDir: false },
    app: { name: 'Navette', version: '0.0.0-test', electron: '', isDev: true, screenshotMode: false },
    home,
    ...(opts.chooseFile ? { chooseFile: opts.chooseFile } : {}),
    // Previews are saved logs since T109: none here (the fixture is removed right after each test).
    jobLogs: false,
  });
  const events: unknown[] = [];
  service.onEvent((e) => events.push(e));
  return { fx, home, registry, service, events };
}

describe('settings: SshIdentitySettings (desktop-owned, zod-validated)', () => {
  it('defaults to core’s defaults and is never part of a renderer patch', async () => {
    const t = await makeService();
    expect(DEFAULT_SETTINGS.sshIdentity).toEqual({});
    expect((await t.service.settings.get()).sshIdentity).toEqual({});
    const res = await dispatch(t.service, 'settings.update', [{ sshIdentity: { publicKeyPath: '/tmp/x.pub' } }]);
    expect(res).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect((await t.service.settings.get()).sshIdentity).toEqual({});
  });

  it('accepts ~/ or absolute .pub paths and refuses anything else', async () => {
    const dir = await tempDir();
    const store = new SettingsStore(dir);
    await store.setSshIdentity({ publicKeyPath: '~/keys/navette.pub', agentSocket: '/tmp/agent.sock' });
    expect((await store.get()).sshIdentity).toEqual({ publicKeyPath: '~/keys/navette.pub', agentSocket: '/tmp/agent.sock' });
    const bad: SshIdentitySettings[] = [
      { publicKeyPath: '~/keys/navette' }, // not a .pub
      { publicKeyPath: 'keys/navette.pub' }, // relative
      { publicKeyPath: '~/a/../b.pub' },
      { publicKeyPath: '/tmp/q"uote.pub' },
      { publicKeyPath: '/tmp/%h.pub' },
      { agentSocket: 'agent.sock' },
      { agentSocket: '/tmp/${HOME}/agent.sock' },
    ];
    for (const s of bad) await expect(store.setSshIdentity(s), JSON.stringify(s)).rejects.toThrow();
    await expect(store.setSshIdentity({ publicKeyPath: '/tmp/k.pub', other: 'x' } as SshIdentitySettings)).rejects.toThrow();
    // Nothing above was saved.
    expect((await new SettingsStore(dir).get()).sshIdentity).toEqual({ publicKeyPath: '~/keys/navette.pub', agentSocket: '/tmp/agent.sock' });
  });

  it('drops only the bad field of a hand-edited file', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'desktop-settings.json');
    await writeFile(file, JSON.stringify({ theme: 'dark', sshIdentity: { publicKeyPath: '~/key-without-extension', agentSocket: '~/agent.sock' } }));
    expect(await new SettingsStore(dir).get()).toMatchObject({ theme: 'dark', sshIdentity: { agentSocket: '~/agent.sock' } });
    expect((await new SettingsStore(dir).get()).sshIdentity.publicKeyPath).toBeUndefined();
    await writeFile(file, JSON.stringify({ sshIdentity: 'nope' }));
    expect((await new SettingsStore(dir).get()).sshIdentity).toEqual({});
  });
});

describe('picker validation (main re-checks what the dialog returned)', () => {
  it('accepts a readable .pub regular file and returns its absolute path', async () => {
    const home = await tempDir();
    const pub = path.join(home, 'keys', 'navette.pub');
    await mkdir(path.dirname(pub), { recursive: true });
    await writeFile(pub, PUB_LINE);
    expect(await validatePublicKeyFile(pub, home)).toBe(pub);
    expect(await validatePublicKeyFile('~/keys/navette.pub', home)).toBe(pub);
  });

  it('rejects non-.pub files, directories, missing, unreadable and unsafe paths', async () => {
    const home = await tempDir();
    await writeFile(path.join(home, 'id_navette'), 'private-looking');
    await mkdir(path.join(home, 'folder.pub'));
    await writeFile(path.join(home, 'locked.pub'), PUB_LINE);
    await chmod(path.join(home, 'locked.pub'), 0o000);
    await writeFile(path.join(home, 'q"uote.pub'), PUB_LINE);
    await writeFile(path.join(home, 'huge.pub'), 'x'.repeat(70 * 1024));
    await expect(validatePublicKeyFile(path.join(home, 'id_navette'), home)).rejects.toMatchObject({ code: 'SSH_KEY_NOT_PUB' });
    await expect(validatePublicKeyFile(path.join(home, 'folder.pub'), home)).rejects.toMatchObject({ code: 'SSH_KEY_NOT_FILE' });
    await expect(validatePublicKeyFile(path.join(home, 'gone.pub'), home)).rejects.toMatchObject({ code: 'SSH_KEY_UNREADABLE' });
    await expect(validatePublicKeyFile(path.join(home, 'locked.pub'), home)).rejects.toMatchObject({ code: 'SSH_KEY_UNREADABLE' });
    await expect(validatePublicKeyFile(path.join(home, 'q"uote.pub'), home)).rejects.toMatchObject({ code: 'SSH_IDENTITY_BAD_PATH' });
    await expect(validatePublicKeyFile(path.join(home, 'huge.pub'), home)).rejects.toMatchObject({ code: 'SSH_KEY_NOT_PUB' });
  });

  it('chooseSshPublicKey: picker in main (*.pub filter), stored as ~/…, cancel keeps it, reset returns to the default', async () => {
    const home = await tempDir();
    const pub = path.join(home, 'keys', 'navette.pub');
    await mkdir(path.dirname(pub), { recursive: true });
    await writeFile(pub, PUB_LINE);
    const asked: Array<Parameters<ChooseFile>[0]> = [];
    let answer: string | undefined = pub;
    const t = await makeService({ home, chooseFile: (o) => (asked.push(o), Promise.resolve(answer)) });

    const v = await t.service.connections.chooseSshPublicKey();
    expect(asked[0]).toMatchObject({ extensions: ['pub'], defaultPath: path.join(home, '.navette', 'ssh') });
    expect(v).toMatchObject({ publicKeyPath: '~/keys/navette.pub', publicKeyDefault: false, publicKeyFound: true });
    expect((await t.service.settings.get()).sshIdentity).toEqual({ publicKeyPath: '~/keys/navette.pub' });
    const file = JSON.parse(await readFile(path.join(t.fx.dataDir, 'desktop-settings.json'), 'utf8')) as { sshIdentity: unknown };
    expect(file.sshIdentity).toEqual({ publicKeyPath: '~/keys/navette.pub' });
    expect(t.events).toContainEqual({ type: 'settings-changed', settings: expect.objectContaining({ sshIdentity: { publicKeyPath: '~/keys/navette.pub' } }) as unknown });

    answer = undefined; // cancelled
    expect((await t.service.connections.chooseSshPublicKey()).publicKeyPath).toBe('~/keys/navette.pub');

    // A folder named like a key: refused, settings unchanged.
    await mkdir(path.join(home, 'keys', 'x.pub'), { recursive: true });
    answer = path.join(home, 'keys', 'x.pub');
    await expect(t.service.connections.chooseSshPublicKey()).rejects.toMatchObject({ code: 'SSH_KEY_NOT_FILE' });
    expect((await t.service.settings.get()).sshIdentity).toEqual({ publicKeyPath: '~/keys/navette.pub' });

    const reset = await t.service.connections.resetSshPublicKey();
    expect(reset).toMatchObject({ publicKeyPath: `~/${DEFAULT_PUB}`, publicKeyDefault: true });
    expect((await t.service.settings.get()).sshIdentity).toEqual({});
  });

  it('picking the default path stores no setting; no picker → DIALOG_UNAVAILABLE', async () => {
    const home = await tempDir();
    const pub = path.join(home, DEFAULT_PUB);
    await mkdir(path.dirname(pub), { recursive: true });
    await writeFile(pub, PUB_LINE);
    const t = await makeService({ home, chooseFile: () => Promise.resolve(pub) });
    expect(await t.service.connections.chooseSshPublicKey()).toMatchObject({ publicKeyDefault: true });
    expect((await t.service.settings.get()).sshIdentity).toEqual({});
    const noPicker = await makeService({ home });
    await expect(noPicker.service.connections.chooseSshPublicKey()).rejects.toMatchObject({ code: 'DIALOG_UNAVAILABLE' });
  });

  it('IPC: connections methods take no argument (a path from the renderer is refused)', async () => {
    const t = await makeService({ chooseFile: () => Promise.reject(new Error('must not open')) });
    for (const m of ['connections.sshIdentity', 'connections.chooseSshPublicKey', 'connections.resetSshPublicKey', 'connections.resetSshAgentSocket'] as const) {
      const res = await dispatch(t.service, m, ['/Users/x/.ssh/id_ed25519.pub']);
      expect(res, m).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(await dispatch(t.service, 'connections.sshIdentity', [])).toMatchObject({ ok: true, value: { publicKeyFound: true } });
  });
});

describe('status mapping (core’s sshIdentityStatus on temp files)', () => {
  it('found: fingerprint + comment from the Navette-owned .pub, agent socket found, display paths with ~', async () => {
    const home = await tempDir('nvh-');
    const pub = path.join(home, DEFAULT_PUB);
    await mkdir(path.dirname(pub), { recursive: true });
    await writeFile(pub, PUB_LINE);
    const sock = path.join(home, 'a.sock');
    await listenSocket(sock);
    const seen: string[] = [];
    const t = await makeService({ home, sshIdentity: new CoreSshIdentity({ home, exec: fakeKeygen(seen) }), identity: { agentSocket: sock } });
    const v = await t.service.connections.sshIdentity();
    expect(v).toEqual({
      publicKeyPath: `~/${DEFAULT_PUB}`,
      publicKeyFound: true,
      publicKeyDefault: true,
      fingerprint: 'SHA256:Zm9vYmFyYmF6cXV4',
      comment: 'Navette (WP Engine)',
      agentSocket: '~/a.sock',
      agentSocketFound: true,
      agentSocketDefault: false,
    });
    expect(seen).toEqual([pub]);
    // The agent socket can only be reset (to 1Password's agent), never typed.
    const reset = await t.service.connections.resetSshAgentSocket();
    expect(reset).toMatchObject({ agentSocket: `~/${AGENT}`, agentSocketDefault: true, agentSocketFound: false });
  });

  it('missing: no fingerprint, the op command that exports the key', async () => {
    const home = await tempDir();
    const seen: string[] = [];
    const t = await makeService({ home, sshIdentity: new CoreSshIdentity({ home, exec: fakeKeygen(seen) }) });
    const v = await t.service.connections.sshIdentity();
    expect(v).toMatchObject({ publicKeyPath: `~/${DEFAULT_PUB}`, publicKeyFound: false, agentSocketFound: false });
    expect(v.fingerprint).toBeUndefined();
    expect(v.fix).toBe(`mkdir -p ~/.navette/ssh && op item get "WP Engine - Navette" --fields "public key" > ~/${DEFAULT_PUB}`);
    expect(seen).toEqual([]);
  });

  it('a backend failure becomes a problem in the view (no throw)', async () => {
    const t = await makeService({ sshIdentity: { status: () => Promise.reject(new NavetteError('SSH_IDENTITY_BAD_PATH', 'bad path')) } });
    expect(await t.service.connections.sshIdentity()).toMatchObject({ problem: 'bad path', publicKeyFound: false, publicKeyDefault: true });
  });

  it('sshIdentityView keeps core’s fields and tildifies paths', () => {
    const home = '/Users/someone';
    expect(
      sshIdentityView({ publicKeyPath: '~/k.pub', agentSocket: '/tmp/s' }, { publicKeyPath: `${home}/k.pub`, publicKeyFound: false, agentSocket: '/tmp/s', agentSocketFound: true, fix: 'op …' }, home),
    ).toEqual({ publicKeyPath: '~/k.pub', publicKeyFound: false, publicKeyDefault: false, agentSocket: '/tmp/s', agentSocketFound: true, agentSocketDefault: false, fix: 'op …' });
  });
});

describe('per-environment identity (ssh.identity through sites.update)', () => {
  it('effective mode follows core’s sshIdentityMode', () => {
    const hosts: Host[] = [
      { type: 'wpengine', install: 'acme' },
      { type: 'wpengine', install: 'acme', ssh: { identity: 'system' } },
      { type: 'wpengine', install: 'acme', ssh: { identity: 'navette', identityFile: '~/test/key' } },
      { type: 'ssh', host: 'h', user: 'u', root: '/r' },
      { type: 'ssh', host: 'h', user: 'u', root: '/r', ssh: { identity: 'navette' } },
      { type: 'ssh', host: 'h', user: 'u', root: '/r', ssh: { identityFile: '/k' } },
    ];
    for (const host of hosts) {
      if (host.type === 'sftp' || host.type === 'ftp') continue;
      expect(envSshIdentity(host)!.mode, JSON.stringify(host)).toBe(sshIdentityMode({ hostType: host.type, ssh: host.ssh ?? {} }));
    }
    expect(envSshIdentity({ type: 'wpengine', install: 'acme' })).toEqual({ mode: 'navette', defaultMode: 'navette', explicit: false });
    expect(envSshIdentity({ type: 'ssh', host: 'h', user: 'u', root: '/r' })).toEqual({ mode: 'system', defaultMode: 'system', explicit: false });
    expect(envSshIdentity({ type: 'ssh', host: 'h', user: 'u', root: '/r', ssh: { identityFile: '/k' } })).toMatchObject({ identityFile: '/k' });
    expect(envSshIdentity({ type: 'sftp', host: 'h', user: 'u', root: '/r', secretRef: 'x', publicUrl: 'https://x.example' })).toBeUndefined();
  });

  it('the toggle keeps the other ssh options and can return to the default', () => {
    const prev = { identityFile: '~/k', options: { IdentityAgent: 'none' }, identity: 'navette' as const };
    expect(withSshIdentity(prev, 'system')).toEqual({ identityFile: '~/k', options: { IdentityAgent: 'none' }, identity: 'system' });
    expect(withSshIdentity(prev, undefined)).toEqual({ identityFile: '~/k', options: { IdentityAgent: 'none' } });
    expect(withSshIdentity({ identity: 'system' }, undefined)).toBeUndefined();
    expect(withSshIdentity(undefined, 'navette')).toEqual({ identity: 'navette' });
  });

  it('persists through the validated environment update path', async () => {
    const t = await makeService();
    const patch = (identity: unknown) => ({ updateEnvironments: [{ id: 'env_stg', patch: { host: { type: 'wpengine', install: 'acmestg', ssh: { identity } } } }] });
    expect(await dispatch(t.service, 'sites.update', ['site_acme', patch('system')])).toMatchObject({ ok: true });
    const reread = await new SiteRegistry({ dataDir: t.fx.dataDir }).getSite('site_acme');
    expect(reread!.environments.find((e) => e.id === 'env_stg')!.host).toEqual({ type: 'wpengine', install: 'acmestg', ssh: { identity: 'system' } });
    expect(await dispatch(t.service, 'sites.update', ['site_acme', patch('mine')])).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await dispatch(t.service, 'sites.update', ['site_acme', patch('navette')])).toMatchObject({ ok: true });
    expect((await t.registry.getSite('site_acme'))!.environments.find((e) => e.id === 'env_stg')!.host).toMatchObject({ ssh: { identity: 'navette' } });
  });
});

describe('real sync: the stored identity reaches core (TransportOptions.ssh.identity)', () => {
  class Session implements SyncSessionLike {
    constructor(readonly deps: SyncDeps) {}
    plan(): Promise<never> {
      return Promise.reject(new NavetteError('STOP', 'stop after deps'));
    }
    execute(): Promise<never> {
      return Promise.reject(new Error('unused'));
    }
    sourceTables(): Promise<[]> {
      return Promise.resolve([]);
    }
    close(): Promise<void> {
      return Promise.resolve();
    }
  }

  it('passes Settings › Connections to the SyncEngine and opens a new session when they change', async () => {
    const home = await tempDir();
    const pub = path.join(home, 'k', 'navette.pub');
    await mkdir(path.dirname(pub), { recursive: true });
    await writeFile(pub, PUB_LINE);
    const fx = await createFixture();
    cleanup.push(() => rm(fx.base, { recursive: true, force: true }));
    const registry = new SiteRegistry({ dataDir: fx.dataDir });
    await registry.addSites([siteInput(fx, 'acme', [wpeEnv('env_stg', 'staging', 'acmestg')])]);
    const sessions: Session[] = [];
    const sync = new CoreSyncBackend({ dataDir: fx.dataDir, localTarget: () => ({}) as LocalTarget, createSession: (deps) => (sessions.push(new Session(deps)), sessions.at(-1)!) });
    const runtime = new DemoRuntime({ listSites: () => registry.listSites(), speed: 0 });
    const service = createNavetteService({
      dataDir: fx.dataDir,
      backends: { kind: 'real', runtime, sync, setup: new DemoSetup({ listSites: () => registry.listSites(), runtime, speed: 0, initial: {} }), sshIdentity: new DemoSshIdentity({ home }) },
      shell: new FakeShell(),
      local: { dataDir: fx.localDir, logsDir: false },
      app: { name: 'Navette', version: '0.0.0-test', electron: '', isDev: true, screenshotMode: false },
      home,
      chooseFile: () => Promise.resolve(pub),
      jobLogs: false, // previews are saved logs since T109: none written into the fixture removed after the test
    });
    const req = { siteId: 'site_acme', envId: 'env_stg', direction: 'pull' as const, db: { mode: 'full' as const } };
    await expect(service.sync.plan(req)).rejects.toMatchObject({ code: 'STOP' });
    // T109: the data dir for the transports' files; no ~/.navette migration unless the launch allows it (select.ts).
    expect(sessions[0]!.deps.transportOptions).toEqual({ ssh: { identity: {} }, dataDir: fx.dataDir, migrateFromHome: false });

    await service.connections.chooseSshPublicKey();
    await expect(service.sync.plan(req)).rejects.toMatchObject({ code: 'STOP' });
    expect(sessions).toHaveLength(2);
    expect(sessions[1]!.deps.transportOptions).toEqual({ ssh: { identity: { publicKeyPath: '~/k/navette.pub' } }, dataDir: fx.dataDir, migrateFromHome: false });
    await service.sync.tables({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull' });
    expect(sessions).toHaveLength(2); // same settings: the table list reuses the preview's session
  });
});

describe('sync errors: SSH_IDENTITY_MISSING / SSH_AGENT_UNAVAILABLE', () => {
  it('maps both codes to a clear message (with the fix when the error carries it)', () => {
    expect(sshIdentityProblem({ code: 'SSH_IDENTITY_MISSING', details: { fix: 'mkdir -p ~/.navette/ssh && op item get …' } })).toMatchObject({
      code: 'SSH_IDENTITY_MISSING',
      title: 'Navette’s SSH key isn’t set up on this Mac',
      fix: 'mkdir -p ~/.navette/ssh && op item get …',
    });
    expect(sshIdentityProblem({ code: 'SSH_IDENTITY_MISSING' })!.fix).toBeUndefined();
    expect(sshIdentityProblem({ code: 'SSH_AGENT_UNAVAILABLE' })).toMatchObject({ code: 'SSH_AGENT_UNAVAILABLE', message: expect.stringContaining('Use the SSH agent') as unknown });
    expect(sshIdentityProblem({ code: 'SYNC_LOCAL_UNAVAILABLE' })).toBeUndefined();
    expect(sshIdentityProblem(undefined)).toBeUndefined();
  });

  it('a preview stops with the code (IPC envelope included); system-identity environments are not affected', async () => {
    let variant: DemoSshIdentityVariant = 'missing';
    const t = await makeService({ variant: () => variant });
    const res = await dispatch(t.service, 'sync.plan', [{ siteId: 'site_acme', envId: 'env_stg', direction: 'pull', db: { mode: 'full' } }]);
    expect(res).toMatchObject({ ok: false, error: { code: 'SSH_IDENTITY_MISSING' } });
    // The renderer gets the command from the current status (same settings).
    expect((await t.service.connections.sshIdentity()).fix).toContain('op item get "WP Engine - Navette"');
    // The SSH host uses ~/.ssh/config by default: no Navette key needed.
    await expect(t.service.sync.plan({ siteId: 'site_acme', envId: 'env_dev', direction: 'pull', db: { mode: 'full' } })).resolves.toMatchObject({ env: { id: 'env_dev' } });
    // Switching the WP Engine environment to the system identity also avoids the preflight.
    await t.service.sites.update('site_acme', { updateEnvironments: [{ id: 'env_stg', patch: { host: { type: 'wpengine', install: 'acmestg', ssh: { identity: 'system' } } } }] });
    await expect(t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull', db: { mode: 'full' } })).resolves.toBeTruthy();
    variant = 'no-agent';
    await expect(t.service.sync.plan({ siteId: 'site_acme', envId: 'env_prod', direction: 'pull', db: { mode: 'full' } })).rejects.toMatchObject({ code: 'SSH_AGENT_UNAVAILABLE' });
    await expect(t.service.sync.tables({ siteId: 'site_acme', envId: 'env_prod', direction: 'pull' })).rejects.toMatchObject({ code: 'SSH_AGENT_UNAVAILABLE' });
  });
});

describe('demo SSH identity (simulated, no filesystem)', () => {
  const home = '/nonexistent-home/demo'; // any stat or read here would fail: the demo never looks

  it('found: fake fingerprint; missing: the fix command; no-agent: socket missing', async () => {
    const found = await new DemoSshIdentity({ home, variant: () => 'found' }).status({});
    expect(found).toEqual({
      publicKeyPath: `${home}/${DEFAULT_PUB}`,
      publicKeyFound: true,
      fingerprint: DEMO_SSH_FINGERPRINT,
      comment: 'Navette (WP Engine)',
      agentSocket: `${home}/${AGENT}`,
      agentSocketFound: true,
    });
    const missing = await new DemoSshIdentity({ home, variant: () => 'missing' }).status({ publicKeyPath: '~/k/n.pub' });
    expect(missing).toMatchObject({ publicKeyPath: `${home}/k/n.pub`, publicKeyFound: false, fix: `mkdir -p ~/k && op item get "WP Engine - Navette" --fields "public key" > ~/k/n.pub` });
    expect(await new DemoSshIdentity({ home, variant: () => 'no-agent' }).status({})).toMatchObject({ publicKeyFound: true, agentSocketFound: false });
  });

  it('preflight errors match core’s (code + details.fix), only in navette mode', async () => {
    const demo = new DemoSshIdentity({ home, variant: () => 'missing' });
    const wpe = wpeEnv('e', 'staging', 'acmestg');
    const err = await demo.preflight(wpe).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'SSH_IDENTITY_MISSING', details: { fix: expect.stringContaining('op item get') as unknown } });
    expect(sshIdentityProblem(err as NavetteError)!.fix).toContain('op item get');
    await expect(demo.preflight({ ...wpe, host: { type: 'wpengine', install: 'acmestg', ssh: { identity: 'system' } } })).resolves.toBeUndefined();
    await expect(demo.preflight({ id: 's', name: 'dev', host: { type: 'ssh', host: 'h', user: 'u', root: '/r' } })).resolves.toBeUndefined();
  });

  it('variant from NAVETTE_DEMO_SSH_IDENTITY (default found); both backends are wired', () => {
    expect(demoSshIdentityVariant({})).toBe('found');
    expect(demoSshIdentityVariant({ NAVETTE_DEMO_SSH_IDENTITY: 'missing' })).toBe('missing');
    expect(demoSshIdentityVariant({ NAVETTE_DEMO_SSH_IDENTITY: 'NO-AGENT' })).toBe('no-agent');
    expect(demoSshIdentityVariant({ NAVETTE_DEMO_SSH_IDENTITY: 'weird' })).toBe('found');
    const deps = { listSites: () => Promise.resolve([]), dataDir: '/nonexistent' };
    expect(createBackends('demo', deps).backends.sshIdentity).toBeInstanceOf(DemoSshIdentity);
    expect(createBackends('real', deps).backends.sshIdentity).toBeInstanceOf(CoreSshIdentity);
  });
});

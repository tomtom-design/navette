/*
 * T148: the main window's prerequisite banner and the first-run checklist, rendered. The banner shows only while
 * health reports a problem: each one's plain sentence and, when there is one, its command (selectable monospace and
 * a Copy button); Docker gets a sentence only. The empty state's checklist lists every item with its status, Navette's
 * SSH key included. SSR with react-dom/server, like sync-backups-render.test.tsx.
 */
import type { RuntimeHealth } from '@navette/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PrerequisiteBanner, PrerequisiteChecklist } from '../src/renderer/src/components/Prerequisites';
import type { HealthProblem } from '../src/shared/runtime-problem';
import type { SshIdentityView } from '../src/shared/ssh-identity';
import type { AppHealth } from '../src/shared/types';

const MKCERT_FIX = '/opt/homebrew/bin/mkcert -install  (asks for your password once)';
const OK: RuntimeHealth = { ok: true, dockerRunning: true, providerInstalled: true, providerVersion: 'v1.25.6', routerPorts: { http: 8080, https: 8443 }, problems: [] };
const withProblems = (problems: HealthProblem[], patch: Partial<AppHealth> = {}): AppHealth => ({ ...OK, ok: false, ...patch, problems });

const SSH_READY: SshIdentityView = {
  publicKeyPath: '~/.navette/ssh/wpengine.pub',
  publicKeyFound: true,
  publicKeyDefault: true,
  fingerprint: 'SHA256:q8Vn3mK0cXr2Ld7sPz4TfYb9WuJh1EoGa6NiRk5Ct0M',
  agentSocket: '~/.1password/agent.sock',
  agentSocketFound: true,
  agentSocketDefault: true,
};
const SSH_MISSING: SshIdentityView = { ...SSH_READY, publicKeyFound: false, fingerprint: undefined, fix: 'op read "op://Private/Example Key/public key" > ~/.navette/ssh/wpengine.pub' };

/** Text content (FixCommand wraps each word of a command in its own span). */
const text = (html: string | undefined): string => (html ?? '').replace(/<[^>]+>/g, '');

/** The markup of each `[data-prerequisite]` / `[data-health-problem]` block, by its value. */
function blocks(html: string, attr: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of html.split(new RegExp(`(?=<[a-z]+[^>]*${attr}=")`))) {
    const m = new RegExp(`${attr}="([^"]+)"`).exec(part);
    if (m) out.set(m[1]!, part);
  }
  return out;
}

describe('T148: the main window’s banner', () => {
  it('nothing while health is unknown or all green', () => {
    expect(renderToStaticMarkup(<PrerequisiteBanner health={undefined} />)).toBe('');
    expect(renderToStaticMarkup(<PrerequisiteBanner health={OK} />)).toBe('');
  });

  it('Docker stopped, as core words it today (no code): the plain sentence, no command, Check Again', () => {
    const html = renderToStaticMarkup(
      <PrerequisiteBanner health={withProblems([{ message: 'Docker is not running', fix: 'open -a Docker  (then wait for Docker Desktop to be ready)' }], { dockerRunning: false })} />,
    );
    expect(html).toContain('data-prerequisite-banner');
    expect(html).toContain('aria-label="Prerequisites"');
    const docker = blocks(html, 'data-health-problem').get('DOCKER_NOT_RUNNING');
    expect(docker).toBeDefined();
    expect(docker).toContain('Docker isn’t running');
    expect(docker).toContain('Open Docker Desktop');
    expect(html).not.toContain('open -a Docker');
    expect(html).not.toContain('<code');
    expect(html).not.toContain('>Copy<');
    expect(html).toContain('Check Again');
  });

  it('a command problem by code: core’s fix, without its note, in selectable monospace with Copy', () => {
    const html = renderToStaticMarkup(<PrerequisiteBanner health={withProblems([{ code: 'MKCERT_CA_NOT_TRUSTED', message: 'x', fix: MKCERT_FIX }])} />);
    const ca = blocks(html, 'data-health-problem').get('MKCERT_CA_NOT_TRUSTED');
    expect(ca).toContain('Local HTTPS isn’t trusted yet');
    expect(ca).toMatch(/<code[^>]*class="[^"]*selectable[^"]*font-mono/);
    expect(text(ca)).toContain('/opt/homebrew/bin/mkcert -install');
    expect(text(ca)).not.toContain('asks for your password once');
    expect(ca).toContain('>Copy<');
  });

  it('several problems: each with its own sentence and command, in checklist order', () => {
    const html = renderToStaticMarkup(
      <PrerequisiteBanner
        health={withProblems(
          [
            { message: 'DDEV is not installed', fix: 'brew install ddev/ddev/ddev' },
            { message: 'Docker is not running', fix: 'open -a Docker  (then wait for Docker Desktop to be ready)' },
            { message: 'mkcert is not installed (needed for trusted local HTTPS)', fix: 'brew install mkcert' },
          ],
          { providerInstalled: false, dockerRunning: false },
        )}
      />,
    );
    const b = blocks(html, 'data-health-problem');
    expect([...b.keys()]).toEqual(['DDEV_NOT_INSTALLED', 'DOCKER_NOT_RUNNING', 'MKCERT_NOT_INSTALLED']);
    expect(text(b.get('DDEV_NOT_INSTALLED'))).toContain('brew install ddev/ddev/ddev');
    expect(text(b.get('MKCERT_NOT_INSTALLED'))).toContain('brew install mkcert');
    expect(html.match(/>Copy</g)).toHaveLength(2);
  });
});

describe('T171: a check that could not finish, rendered', () => {
  it('banner: the tool named, try again, Check Again, no command', () => {
    const problems: HealthProblem[] = [
      { code: 'CHECK_TIMED_OUT', tool: 'docker', message: 'The docker check could not finish. Try again.' },
      { code: 'CHECK_FAILED', tool: 'mkcert', message: 'The mkcert check could not finish. Try again.' },
    ];
    const html = renderToStaticMarkup(<PrerequisiteBanner health={withProblems(problems, { dockerRunning: false })} />);
    const b = blocks(html, 'data-health-problem');
    expect([...b.keys()]).toEqual(['CHECK_TIMED_OUT', 'CHECK_FAILED']);
    expect(b.get('CHECK_TIMED_OUT')).toContain('data-health-tool="docker"');
    expect(b.get('CHECK_TIMED_OUT')).toContain('Navette couldn’t check Docker');
    expect(b.get('CHECK_FAILED')).toContain('Navette couldn’t check mkcert');
    expect(text(html)).toMatch(/Try again/);
    expect(html).toContain('Check Again');
    expect(html).not.toContain('<code');
    expect(html).not.toContain('>Copy<');
    expect(text(html)).not.toMatch(/isn’t installed|isn’t running/);
  });

  it('checklist: the item of each tool says its check didn’t finish', () => {
    const problems: HealthProblem[] = [{ code: 'CHECK_FAILED', tool: 'ddev', message: 'The ddev check could not finish. Try again.' }];
    const html = renderToStaticMarkup(<PrerequisiteChecklist health={withProblems(problems, { providerInstalled: false, providerVersion: undefined })} ssh={SSH_READY} />);
    const ddev = blocks(html, 'data-prerequisite').get('ddev');
    expect(ddev).toContain('data-status="problem"');
    expect(ddev).toContain('Couldn’t check');
    expect(ddev).toContain('failed in an unexpected way');
    expect(ddev).not.toContain('<code');
  });
});

describe('T148: the first-run checklist', () => {
  it('every item with its status, the SSH key included; a problem item has its fix', () => {
    const html = renderToStaticMarkup(
      <PrerequisiteChecklist
        health={withProblems(
          [
            { code: 'DOCKER_NOT_RUNNING', message: 'Docker is not running' },
            { code: 'MKCERT_CA_NOT_TRUSTED', message: 'x', fix: MKCERT_FIX },
          ],
          { dockerRunning: false },
        )}
        ssh={SSH_MISSING}
      />,
    );
    expect(html).toContain('aria-label="Before you start"');
    const items = blocks(html, 'data-prerequisite');
    expect([...items.keys()]).toEqual(['ddev', 'docker', 'https', 'ssh']);
    const status = (id: string) => /data-status="([^"]+)"/.exec(items.get(id)!)?.[1];
    // The key is optional (a user's own agent or ~/.ssh/config works too): never a problem, in neutral words.
    expect(['ddev', 'docker', 'https', 'ssh'].map(status)).toEqual(['ok', 'problem', 'problem', 'optional']);
    expect(items.get('ddev')).toContain('v1.25.6');
    expect(items.get('docker')).toContain('Not running');
    expect(items.get('docker')).toContain('Open Docker Desktop');
    expect(items.get('https')).toContain('Not trusted yet');
    expect(text(items.get('https'))).toContain('/opt/homebrew/bin/mkcert -install');
    expect(items.get('https')).toContain('>Copy<');
    // The key's state in neutral words, and the way there.
    expect(items.get('ssh')).toContain('Navette SSH Key');
    expect(items.get('ssh')).toContain('Not set up');
    expect(items.get('ssh')).toContain('optional');
    expect(items.get('ssh')).toContain('Open Connections Settings');
    expect(items.get('ssh')).not.toMatch(/Public key missing|text-orange|text-red/);
  });

  it('the SSH key never reads as a problem: no agent, or its check failing, is neutral too', () => {
    const noAgent: SshIdentityView = { ...SSH_READY, agentSocketFound: false };
    const unchecked: SshIdentityView = { ...SSH_READY, problem: 'stat failed' };
    for (const ssh of [SSH_MISSING, noAgent, unchecked]) {
      const html = renderToStaticMarkup(<PrerequisiteChecklist health={withProblems([{ code: 'DOCKER_NOT_RUNNING', message: 'Docker is not running' }], { dockerRunning: false })} ssh={ssh} />);
      const item = blocks(html, 'data-prerequisite').get('ssh')!;
      expect(item).toContain('data-status="optional"');
      expect(item).not.toMatch(/text-orange|text-red|SSH agent unavailable|Can’t be checked/);
    }
  });

  it('all green: the checklist goes away (the SSH key, optional, doesn’t keep it)', () => {
    expect(renderToStaticMarkup(<PrerequisiteChecklist health={OK} ssh={SSH_READY} />)).toBe('');
    expect(renderToStaticMarkup(<PrerequisiteChecklist health={OK} ssh={SSH_MISSING} />)).toBe('');
  });

  it('a problem left: the ready items say so, the key Ready too', () => {
    const html = renderToStaticMarkup(<PrerequisiteChecklist health={withProblems([{ code: 'MKCERT_CA_NOT_TRUSTED', message: 'x', fix: MKCERT_FIX }])} ssh={SSH_READY} />);
    const items = blocks(html, 'data-prerequisite');
    expect([...items.values()].map((b) => /data-status="([^"]+)"/.exec(b)?.[1])).toEqual(['ok', 'ok', 'problem', 'ok']);
    expect(items.get('docker')).toContain('Running');
    expect(items.get('ssh')).toContain('Ready');
    expect(items.get('ssh')).not.toContain('Open Connections Settings');
  });

  it('still checking: each item says so', () => {
    const html = renderToStaticMarkup(<PrerequisiteChecklist health={undefined} ssh={undefined} />);
    const items = blocks(html, 'data-prerequisite');
    expect([...items.values()].map((b) => /data-status="([^"]+)"/.exec(b)?.[1])).toEqual(['checking', 'checking', 'checking', 'checking']);
  });
});

describe('T148 review: where to get what’s missing, and why a check failed', () => {
  it('Docker missing: a sentence and Get Docker Desktop (a link main opens), never a command', () => {
    const html = renderToStaticMarkup(<PrerequisiteBanner health={withProblems([{ code: 'DOCKER_NOT_INSTALLED', message: 'Docker is not installed', fix: 'Install Docker Desktop: brew install --cask docker  (then open it once)' }], { dockerRunning: false })} />);
    const docker = blocks(html, 'data-health-problem').get('DOCKER_NOT_INSTALLED')!;
    expect(docker).toContain('Install Docker Desktop');
    expect(docker).toMatch(/<button[^>]*role="link"[^>]*>Get Docker Desktop</);
    expect(docker).toContain('data-tool-download="docker-desktop"');
    expect(docker).not.toContain('<code');
    expect(text(docker)).not.toContain('brew install');
  });

  it('no Homebrew: the DDEV command says to get Homebrew first, with brew.sh', () => {
    const html = renderToStaticMarkup(
      <PrerequisiteBanner health={withProblems([{ code: 'DDEV_NOT_INSTALLED', message: 'DDEV is not installed', fix: 'brew install ddev/ddev/ddev' }], { providerInstalled: false, homebrew: false })} />,
    );
    const ddev = blocks(html, 'data-health-problem').get('DDEV_NOT_INSTALLED')!;
    expect(text(ddev)).toMatch(/Homebrew/);
    expect(ddev).toMatch(/<button[^>]*role="link"[^>]*>brew\.sh</);
    expect(ddev).toContain('data-tool-download="homebrew"');
    expect(text(ddev)).toContain('brew install ddev/ddev/ddev');
    // Homebrew there: no note, no link.
    const withBrew = renderToStaticMarkup(
      <PrerequisiteBanner health={withProblems([{ code: 'DDEV_NOT_INSTALLED', message: 'DDEV is not installed', fix: 'brew install ddev/ddev/ddev' }], { providerInstalled: false, homebrew: true })} />,
    );
    expect(withBrew).not.toContain('data-tool-download');
  });

  it('a check that failed: core’s reason under the sentence, selectable', () => {
    const html = renderToStaticMarkup(
      <PrerequisiteBanner health={withProblems([{ code: 'CHECK_FAILED', tool: 'mkcert', message: 'Navette could not check mkcert: Command failed (exit code 1): /opt/homebrew/bin/mkcert -CAROOT' }])} />,
    );
    const failed = blocks(html, 'data-health-problem').get('CHECK_FAILED')!;
    expect(failed).toMatch(/data-health-detail[^>]*class="[^"]*selectable/);
    expect(text(failed)).toContain('Command failed (exit code 1): /opt/homebrew/bin/mkcert -CAROOT');
    expect(text(failed)).not.toContain('Navette could not check mkcert:');
  });
});

/*
 * T120 (CLI part): a plain-FTP environment (opted in, here a protected one) shows the security warning with
 * the plan, visibly, and the plan and sync jobs each log it once (warn lines on stderr). FTPS shows nothing.
 * Fake transport and local target; temp data dir only.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PLAIN_FTP_WARNING, SiteRegistry } from '@navette/core';
import { runCli } from '../src/program.js';
import { syncCliDeps } from '../src/commands/sync.js';
import type { CliIO } from '../src/io.js';
import { FakeLocal, FakeTransport } from '../../core/test/helpers/fake-sync.js';

let dir: string;
let dataDir: string;

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: { NAVETTE_DATA_DIR: dataDir },
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

const ftpHost = { type: 'ftp' as const, host: 'ftp.example.test', user: 'deploy', root: '/public_html', secretRef: 'keychain:navette.ftp/deploy@ftp.example.test:21', publicUrl: 'https://acme.com' };

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-plain-ftp-cli-'));
  dataDir = path.join(dir, 'data');
  const docroot = path.join(dir, 'acme', 'app', 'public');
  await mkdir(path.join(docroot, 'wp-content/themes/acme'), { recursive: true });
  await writeFile(path.join(docroot, 'wp-content/themes/acme/style.css'), 'x');
  await writeFile(path.join(docroot, 'wp-content/themes/acme/old.php'), 'x');
  await new SiteRegistry({ dataDir }).addSite({
    slug: 'acme',
    name: 'Acme',
    root: path.join(dir, 'acme'),
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [
      { name: 'production', host: { ...ftpHost, security: 'plain', allowInsecureFtp: true } },
      { name: 'staging', host: { ...ftpHost, security: 'ftps-explicit' } },
    ],
  });
  const transport = new FakeTransport();
  syncCliDeps.localTarget = (s) => new FakeLocal(s, s.docroot);
  syncCliDeps.transport = () => transport;
  syncCliDeps.prompt = () => Promise.resolve('');
});

afterEach(async () => {
  delete syncCliDeps.localTarget;
  delete syncCliDeps.transport;
  delete syncCliDeps.prompt;
  await rm(dir, { recursive: true, force: true });
});

const warnLines = (text: string): string[] => text.split('\n').filter((l) => l === `warn: ${PLAIN_FTP_WARNING}`);

describe('navette pull/push over plain FTP (T120)', () => {
  it('the plan shows the security warning (not among the ordinary warnings); the plan job logs it once', async () => {
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'production', '--files', '--dry-run'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toContain(`SECURITY WARNING: ${PLAIN_FTP_WARNING}`);
    expect(out.indexOf('SECURITY WARNING')).toBeLessThan(out.indexOf('Files ('));
    expect(out).not.toContain(`  ! ${PLAIN_FTP_WARNING}`);
    expect(warnLines(io.stderr())).toHaveLength(1);
  });

  it('a protected push still asks for the phrase; the plan and the sync jobs each log the warning once', async () => {
    const io = memoryIO();
    expect(await runCli(['push', 'acme', 'production', '--files', '--confirm', 'acme'], io)).toBe(0);
    expect(io.stdout()).toContain(`SECURITY WARNING: ${PLAIN_FTP_WARNING}`);
    expect(io.stdout()).toContain('Confirmation required: type "acme"');
    expect(warnLines(io.stderr())).toHaveLength(2);

    const refused = memoryIO();
    expect(await runCli(['push', 'acme', 'production', '--files', '--confirm', 'wrong'], refused)).toBe(1);
  });

  it('FTPS: no security warning', async () => {
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', '--dry-run'], io)).toBe(0);
    expect(io.stdout()).not.toContain('SECURITY WARNING');
    expect(warnLines(io.stderr())).toHaveLength(0);
  });
});

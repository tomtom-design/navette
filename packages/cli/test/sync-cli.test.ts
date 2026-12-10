import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileFilters, NavetteError, parseIgnoreFile, SiteRegistry } from '@navette/core';
import type { Site } from '@navette/core';
import { runCli } from '../src/program.js';
import { syncCliDeps } from '../src/commands/sync.js';
import type { CliIO } from '../src/io.js';
import { FakeLocal, FakeTransport } from '../../core/test/helpers/fake-sync.js';

let dir: string;
let dataDir: string;
let site: Site;
let transport: FakeTransport;
let prompts: string[];
let answers: string[];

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

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'navette-sync-cli-'));
  dataDir = path.join(dir, 'data');
  const docroot = path.join(dir, 'acme', 'app', 'public');
  await mkdir(path.join(docroot, 'wp-content/themes/acme'), { recursive: true });
  await writeFile(path.join(docroot, 'wp-content/themes/acme/style.css'), 'x');
  await writeFile(path.join(docroot, 'wp-content/themes/acme/old.php'), 'x');
  const registry = new SiteRegistry({ dataDir });
  site = await registry.addSite({
    slug: 'acme',
    name: 'Acme',
    root: path.join(dir, 'acme'),
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [
      { name: 'production', host: { type: 'wpengine', install: 'acmeprod' } },
      { name: 'staging', host: { type: 'wpengine', install: 'acmestg' } },
    ],
  });
  transport = new FakeTransport();
  prompts = [];
  answers = [];
  syncCliDeps.localTarget = (s) => new FakeLocal(s, s.docroot);
  syncCliDeps.transport = () => transport;
  syncCliDeps.prompt = (q) => {
    prompts.push(q);
    return Promise.resolve(answers.shift() ?? '');
  };
});

afterEach(async () => {
  delete syncCliDeps.localTarget;
  delete syncCliDeps.transport;
  delete syncCliDeps.prompt;
  await rm(dir, { recursive: true, force: true });
});

const ops = (): string[] => transport.calls.map((c) => c.split(':')[0]!);

describe('navette pull/push', () => {
  it('--dry-run prints a readable plan and changes nothing', async () => {
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', '--db', '--delete', '--dry-run'], io)).toBe(0);
    const out = io.stdout();
    expect(out).toContain('Pull staging → local  (acme)');
    expect(out).toContain('1 to add, 1 to update, 1 to DELETE');
    expect(out).toMatch(/- wp-content\/themes\/acme\/old\.php/);
    expect(out).toMatch(/\/\/acme\.com {2}→ {2}\/\/acme\.ddev\.site:8443/);
    expect(out).toContain('Dry run: nothing changed.');
    expect(ops()).toEqual(['probe', 'planFiles', 'dbTables']);
    expect(prompts).toEqual([]);
  });

  it('--dry-run shows step headers and the plan without --verbose, and keeps working with it', async () => {
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', '--db', '--dry-run'], io)).toBe(0);
    expect(io.stderr()).toContain('==> Connect to staging');
    expect(io.stderr()).toContain('==> Inspect database');

    const verbose = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', '--db', '--dry-run', '--verbose'], verbose)).toBe(0);
    expect(verbose.stderr()).toContain('==> Connect to staging');
    expect(verbose.stdout()).toContain('Pull staging → local  (acme)');
  });

  it('refuses a protected push without --confirm when not interactive, and with a wrong phrase', async () => {
    delete syncCliDeps.prompt;
    const io = memoryIO();
    expect(await runCli(['push', 'acme', 'production', '--db', '--yes'], io)).toBe(1);
    expect(io.stderr()).toContain('pass --confirm acmeprod');
    const io2 = memoryIO();
    expect(await runCli(['push', 'acme', 'production', '--db', '--yes', '--confirm', 'production'], io2)).toBe(1);
    expect(io2.stderr()).toMatch(/does not match "acmeprod"/);
    expect(ops()).not.toContain('dbImport');
    expect(ops()).not.toContain('dbExport');
  });

  it('pushes to production with the right phrase (typed at the prompt), after a backup', async () => {
    answers = ['acmeprod'];
    const io = memoryIO();
    expect(await runCli(['push', 'acme', 'production', '--db'], io)).toBe(0);
    expect(prompts[0]).toContain('Type "acmeprod"');
    expect(ops().indexOf('dbExport')).toBeLessThan(ops().indexOf('dbImport'));
    expect(io.stdout()).toMatch(/backup: .*production-pre-push\.sql\.gz/);
    expect(io.stdout()).toContain('ok  remote home');
  });

  it('asks what to sync when neither --files nor --db is given', async () => {
    answers = ['f'];
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging'], io)).toBe(0);
    expect(prompts[0]).toMatch(/\[b\]oth \/ \[f\]iles \/ \[d\]atabase/);
    expect(io.stdout()).toContain('Database (full');
    expect(ops()).toContain('transferFiles');
    expect(ops()).not.toContain('dbExport');
  });

  it('asks before running unless --yes, and --yes alone is rejected', async () => {
    answers = ['n'];
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files'], io)).toBe(0);
    expect(io.stdout()).toContain('Nothing done.');
    expect(ops()).not.toContain('transferFiles');
    const io2 = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--yes'], io2)).toBe(1);
    expect(io2.stderr()).toContain('choose what to sync');
  });

  it('--json prints plan and result as JSON; history lists the sync', async () => {
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', 'wp-content/themes/acme', '--yes', '--json'], io)).toBe(0);
    const docs = io.stdout().split('\n}\n');
    const plan = JSON.parse(docs[0] + '\n}') as { files: { paths: string[] } };
    expect(plan.files.paths).toEqual(['wp-content/themes/acme']);
    const hist = memoryIO();
    expect(await runCli(['sync', 'history', 'acme'], hist)).toBe(0);
    expect(hist.stdout()).toMatch(/pull\s+staging\s+files\(1\)\s+succeeded\s+\+1 ~1 -1/);
    const histJson = memoryIO();
    expect(await runCli(['sync', 'history', 'acme', '--json'], histJson)).toBe(0);
    expect((JSON.parse(histJson.stdout()) as unknown[]).length).toBe(1);
    expect(site.id).toBeTruthy();
  });

  it('stores the remote home as the URL of an environment without one, prints it once; --json carries storedEnvUrl', async () => {
    const registry = new SiteRegistry({ dataDir });
    const json = memoryIO();
    expect(await runCli(['pull', 'acme', 'production', '--files', '--yes', '--json'], json)).toBe(0);
    const result = JSON.parse('{\n' + json.stdout().split('\n}\n{\n')[1]!) as { storedEnvUrl?: string };
    expect(result.storedEnvUrl).toBe('https://acme.com');

    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', '--yes'], io)).toBe(0);
    expect(io.stdout()).toContain('  Stored https://acme.com as the URL of staging');
    const stg = (await registry.requireSite('acme')).environments.find((e) => e.name === 'staging')!;
    expect(stg).toMatchObject({ url: 'https://acme.com', urlSource: 'sync' });

    // already set: not stored again, no line
    const again = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', '--yes'], again)).toBe(0);
    expect(again.stdout()).not.toContain('Stored ');
  });

  it('asks what to sync; when the files-only re-plan has nothing to do, exits cleanly before the protected confirmation', async () => {
    transport.changes = [];
    answers = ['f'];
    const io = memoryIO();
    expect(await runCli(['push', 'acme', 'production'], io)).toBe(0);
    expect(prompts).toHaveLength(1); // only the [b]oth/[f]iles/[d]atabase prompt: no confirmation prompt
    expect(io.stdout()).toContain('Nothing to do.');
    expect(ops()).not.toContain('transferFiles');
    expect(ops()).not.toContain('dbImport');
  });

  it('T122: --collisions keep-newest reaches the plan (pull only); the plan says what is left out', async () => {
    const FORMS = 'wp-content/uploads/forms';
    transport.planExtra = {
      nameCollisions: { groups: [{ paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`], kept: `${FORMS}/Report.pdf` }], folders: [{ path: FORMS, groups: 1 }] },
      skipped: [{ path: `${FORMS}/report.pdf`, action: 'add', kind: 'file', reason: 'name-collision', kept: `${FORMS}/Report.pdf` }],
    };
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', '--collisions', 'keep-newest', '--dry-run'], io)).toBe(0);
    expect(transport.planSpecs.at(-1)?.collisions).toBe('keep-newest');
    expect(io.stdout()).toContain('1 set(s) of names that are one file on this Mac: the newest of each kept, 1 file(s) left out');
    expect(io.stdout()).toContain(`! Left out ${FORMS}/report.pdf: same name as ${FORMS}/Report.pdf on this Mac, which is newer`);

    const bad = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', '--collisions', 'keep-oldest', '--dry-run'], bad)).toBe(1);
    expect(bad.stderr()).toMatch(/--collisions.*refuse.*keep-newest/);
    const push = memoryIO();
    expect(await runCli(['push', 'acme', 'staging', '--files', '--collisions', 'keep-newest', '--dry-run'], push)).toBe(1);
    expect(push.stderr()).toMatch(/unknown option '--collisions'/);
  });

  it('T122: a refused pull (SYNC_NAME_COLLISION) says how to resolve it from the CLI', async () => {
    const FORMS = 'wp-content/uploads/forms';
    const groups = [{ paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`] }];
    vi.spyOn(transport, 'planFiles').mockRejectedValueOnce(
      new NavetteError('SYNC_NAME_COLLISION', 'Names differ only by case (one file on this Mac). Nothing changed on either side.', {
        details: { paths: groups.map((g) => g.paths), groups, folders: [{ path: 'wp-content', groups: 1 }, { path: FORMS, groups: 1 }], resolvable: true },
      }),
    );
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', '--dry-run'], io)).toBe(1);
    expect(io.stderr()).toContain('Nothing changed on either side');
    expect(io.stderr()).toContain('pull again with --collisions keep-newest');
    expect(io.stderr()).toContain(`navette ignore acme add ${FORMS}/`);
  });

  /** A pull refused with these groups (SYNC_NAME_COLLISION): what the CLI prints. */
  const refusedWith = async (groups: Array<{ paths: string[]; kind: 'files' | 'folders' | 'mixed' }>, resolvable = false): Promise<string> => {
    vi.spyOn(transport, 'planFiles').mockRejectedValueOnce(
      new NavetteError('SYNC_NAME_COLLISION', 'Names differ only by case (one file on this Mac). Nothing changed on either side.', {
        details: { paths: groups.map((g) => g.paths), groups, folders: [], resolvable },
      }),
    );
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'staging', '--files', '--dry-run'], io)).toBe(1);
    return io.stderr();
  };

  it('T126: folder hints for groups of files are shell-quoted, never a top-level folder; a folder with * ? [ \\ gets a line to add by hand', async () => {
    const out = await refusedWith(
      [
        { paths: ['wp-content/uploads/Client Files/CV.pdf', 'wp-content/uploads/Client Files/cv.pdf'], kind: 'files' },
        { paths: ["wp-content/uploads/Bob's/A.txt", "wp-content/uploads/Bob's/a.txt"], kind: 'files' },
        { paths: ['wp-content/uploads/photos [2020]/A.jpg', 'wp-content/uploads/photos [2020]/a.jpg'], kind: 'files' },
        { paths: ['wp-content/Readme.txt', 'wp-content/readme.txt'], kind: 'files' },
        { paths: ['Readme.txt', 'readme.txt'], kind: 'files' },
      ],
      true,
    );
    expect(out).toContain("To exclude the folder: navette ignore acme add 'wp-content/uploads/Client Files/'");
    expect(out).toContain(`To exclude the folder: navette ignore acme add 'wp-content/uploads/Bob'\\''s/'`);
    const docroot = site.docroot;
    expect(out).toContain(`To exclude the folder: add the line /wp-content/uploads/photos \\[2020]/ to ${path.join(docroot, '.navette-ignore')}`);
    expect(out).not.toMatch(/ignore acme add .*photos/);
    // never a top-level folder (wp-content), nor the docroot
    expect(out).not.toMatch(/add '?wp-content\/'?(\s|$)/);
    expect(out.match(/To exclude the folder/g)).toHaveLength(3);
    // the by-hand line excludes that folder, literally
    const rules = parseIgnoreFile('/wp-content/uploads/photos \\[2020]/\n');
    expect(compileFilters(rules).excluded('wp-content/uploads/photos [2020]', true)).toBe(true);
    expect(compileFilters(rules).excluded('wp-content/uploads/photos 2', true)).toBe(false);
  });

  it('T126: a group of folders (or mixed) offers leaving out each colliding folder itself, never its parent', async () => {
    const out = await refusedWith([
      { paths: ['wp-content/Plugins', 'wp-content/plugins'], kind: 'folders' },
      { paths: ['wp-content/uploads/Docs', 'wp-content/uploads/docs'], kind: 'mixed' },
    ]);
    expect(out).toContain('To leave it out: navette ignore acme add wp-content/Plugins/');
    expect(out).toContain('To leave it out: navette ignore acme add wp-content/plugins/');
    expect(out).toContain('To leave it out: navette ignore acme add wp-content/uploads/Docs');
    expect(out).toContain('To leave it out: navette ignore acme add wp-content/uploads/docs');
    expect(out).not.toMatch(/add wp-content\/(\s|$)/);
    expect(out).not.toMatch(/add wp-content\/uploads\/(\s|$)/);
    expect(out).not.toContain('--collisions keep-newest');
  });

  it('unknown environment lists the known ones', async () => {
    const io = memoryIO();
    expect(await runCli(['pull', 'acme', 'nope', '--db', '--yes'], io)).toBe(1);
    expect(io.stderr()).toContain('known: production, staging');
  });
});

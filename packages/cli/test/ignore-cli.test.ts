/*
 * `navette ignore <site> add|list|remove [<path>]` (T122, contract sync-name-collisions): the site's
 * `.navette-ignore` in its local docroot, in a scratch data dir and docroot.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SiteRegistry } from '@navette/core';
import { ignoreCliDeps } from '../src/commands/ignore.js';
import { runCli } from '../src/program.js';
import type { CliIO } from '../src/io.js';

let dir: string;
let dataDir: string;
let docroot: string;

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
  dir = await mkdtemp(path.join(tmpdir(), 'navette-ignore-cli-'));
  dataDir = path.join(dir, 'data');
  docroot = path.join(dir, 'acme', 'app', 'public');
  await mkdir(docroot, { recursive: true });
  await new SiteRegistry({ dataDir }).addSite({
    slug: 'acme',
    name: 'Acme',
    root: path.join(dir, 'acme'),
    docroot,
    localUrl: 'https://acme.ddev.site:8443',
    runtime: { provider: 'ddev', php: '8.3', database: { type: 'mysql', version: '8.0' }, webserver: 'nginx-fpm' },
    environments: [{ name: 'staging', host: { type: 'wpengine', install: 'acmestg' } }],
  });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const file = (): string => path.join(docroot, '.navette-ignore');

describe('navette ignore', () => {
  it('add, list and remove a folder; add twice is a no-op', async () => {
    const empty = memoryIO();
    expect(await runCli(['ignore', 'acme', 'list'], empty)).toBe(0);
    expect(empty.stdout()).toContain('No .navette-ignore');

    const add = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add', 'wp-content/uploads/forms/'], add)).toBe(0);
    expect(add.stdout()).toContain(`Added /wp-content/uploads/forms/ to ${file()}`);
    expect(await readFile(file(), 'utf8')).toBe('/wp-content/uploads/forms/\n');

    const again = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add', 'wp-content/uploads/forms/'], again)).toBe(0);
    expect(again.stdout()).toContain('Already ignored: /wp-content/uploads/forms/');

    await writeFile(file(), '# notes\n*.log\n/wp-content/uploads/forms/\n');
    const list = memoryIO();
    expect(await runCli(['ignore', 'acme', 'list'], list)).toBe(0);
    expect(list.stdout()).toContain(file());
    expect(list.stdout()).toMatch(/2 {2}\*\.log/);
    expect(list.stdout()).toMatch(/3 {2}\/wp-content\/uploads\/forms\//);
    expect(list.stdout()).not.toContain('# notes');
    const json = memoryIO();
    expect(await runCli(['ignore', 'acme', 'list', '--json'], json)).toBe(0);
    expect(JSON.parse(json.stdout())).toMatchObject({ exists: true, entries: [{ line: 2, text: '*.log' }, { line: 3, path: 'wp-content/uploads/forms/' }] });

    const remove = memoryIO();
    expect(await runCli(['ignore', 'acme', 'remove', 'wp-content/uploads/forms'], remove)).toBe(0);
    expect(remove.stdout()).toContain(`Removed /wp-content/uploads/forms from ${file()}`);
    expect(await readFile(file(), 'utf8')).toBe('# notes\n*.log\n');
    const missing = memoryIO();
    expect(await runCli(['ignore', 'acme', 'remove', 'wp-content/uploads/forms'], missing)).toBe(1);
    expect(missing.stderr()).toContain('no rule for /wp-content/uploads/forms');
  });

  it('refuses a pattern, an unknown action, a missing path and an unknown site', async () => {
    const pattern = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add', 'wp-content/*.pdf'], pattern)).toBe(1);
    expect(pattern.stderr()).toMatch(/edit .*\.navette-ignore/i);
    const action = memoryIO();
    expect(await runCli(['ignore', 'acme', 'rename', 'x'], action)).toBe(1);
    expect(action.stderr()).toMatch(/add, list or remove/);
    const noPath = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add'], noPath)).toBe(1);
    expect(noPath.stderr()).toMatch(/navette ignore acme add <path>/);
    const site = memoryIO();
    expect(await runCli(['ignore', 'nope', 'list'], site)).toBe(1);
  });
});

describe('navette ignore <site> add: top-level confirmation (T132)', () => {
  afterEach(() => {
    delete ignoreCliDeps.prompt;
  });

  const problem =
    'wp-content/ is at the top of the site folder: every later pull and push of this site would leave it out, with everything in it. Add it with --top-level if that is what you want.';
  const question =
    'wp-content/ is at the top of the site folder: every later pull and push of this site leaves it out, with everything in it. Add it? [y/N] ';

  it('--json never prompts and fails without --top-level (IGNORE_TOP_LEVEL)', async () => {
    let asked = false;
    ignoreCliDeps.prompt = () => {
      asked = true;
      return Promise.resolve('y');
    };
    const io = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add', 'wp-content/', '--json'], io)).toBe(1);
    expect(io.stderr()).toContain(problem);
    expect(asked).toBe(false);
    await expect(readFile(file(), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('--top-level bypasses the confirmation', async () => {
    let asked = false;
    ignoreCliDeps.prompt = () => {
      asked = true;
      return Promise.resolve('y');
    };
    const io = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add', 'wp-content/', '--top-level'], io)).toBe(0);
    expect(io.stdout()).toContain(`Added /wp-content/ to ${file()}`);
    expect(asked).toBe(false);
    expect(await readFile(file(), 'utf8')).toBe('/wp-content/\n');
  });

  it('a TTY yes adds it, asking the top-level question', async () => {
    const prompts: string[] = [];
    ignoreCliDeps.prompt = (q) => {
      prompts.push(q);
      return Promise.resolve('y');
    };
    const io = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add', 'wp-content/'], io)).toBe(0);
    expect(prompts).toEqual([question]);
    expect(io.stdout()).toContain(`Added /wp-content/ to ${file()}`);
    expect(await readFile(file(), 'utf8')).toBe('/wp-content/\n');
  });

  it('a TTY no adds nothing', async () => {
    const prompts: string[] = [];
    ignoreCliDeps.prompt = (q) => {
      prompts.push(q);
      return Promise.resolve('n');
    };
    const io = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add', 'wp-content/'], io)).toBe(0);
    expect(prompts).toEqual([question]);
    expect(io.stdout()).toContain('Nothing done.');
    await expect(readFile(file(), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('not a TTY (no injected prompt, no --json): fails the same as --json (IGNORE_TOP_LEVEL)', async () => {
    delete ignoreCliDeps.prompt; // not a TTY under vitest: falls back to no prompt
    const io = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add', 'wp-content/'], io)).toBe(1);
    expect(io.stderr()).toContain(problem);
    await expect(readFile(file(), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a depth-1 path without a trailing slash is top-level too; a deeper path is unaffected', async () => {
    delete ignoreCliDeps.prompt;
    const bare = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add', 'debug.log'], bare)).toBe(1);
    expect(bare.stderr()).toContain('debug.log is at the top of the site folder');

    const deep = memoryIO();
    expect(await runCli(['ignore', 'acme', 'add', 'wp-content/uploads/'], deep)).toBe(0);
    expect(deep.stdout()).toContain(`Added /wp-content/uploads/ to ${file()}`);
  });
});

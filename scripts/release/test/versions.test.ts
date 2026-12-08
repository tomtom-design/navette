import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { packageJsonFiles, readVersion, setVersion, workspacePatterns } from '../src/versions.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('setVersion', () => {
  it('inserts the version right after "private" in a root package.json without one', () => {
    const root = JSON.stringify({ name: 'example-monorepo', private: true, type: 'module', scripts: { test: 'x' } }, null, 2) + '\n';
    const out = setVersion(root, '0.2.0');
    expect(out).toBe(
      '{\n  "name": "example-monorepo",\n  "private": true,\n  "version": "0.2.0",\n  "type": "module",\n  "scripts": {\n    "test": "x"\n  }\n}\n',
    );
    expect(readVersion(out)).toBe('0.2.0');
  });

  it('replaces an existing version in place', () => {
    const text = '{\n  "name": "a",\n  "version": "0.1.0",\n  "private": true\n}\n';
    expect(setVersion(text, '1.0.0-rc.1')).toBe('{\n  "name": "a",\n  "version": "1.0.0-rc.1",\n  "private": true\n}\n');
  });

  it('falls back to after "name", then to first', () => {
    expect(setVersion('{"name":"a","x":1}', '1.0.0')).toBe('{\n  "name": "a",\n  "version": "1.0.0",\n  "x": 1\n}\n');
    expect(setVersion('{"x":1}', '1.0.0')).toBe('{\n  "version": "1.0.0",\n  "x": 1\n}\n');
  });

  it("keeps this repo's package.json files byte-identical apart from the version", () => {
    for (const rel of packageJsonFiles(REPO_ROOT)) {
      const text = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const v = readVersion(text);
      if (v !== undefined) expect(setVersion(text, v), rel).toBe(text);
    }
  });
});

describe('workspace packages', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('parses the packages list of pnpm-workspace.yaml', () => {
    const yaml = "packages:\n  # comment\n  - packages/*\n  - 'apps/*'\n  - \"scripts/release\"  # trailing\n\nallowBuilds:\n  electron: true\n";
    expect(workspacePatterns(yaml)).toEqual(['packages/*', 'apps/*', 'scripts/release']);
    expect(workspacePatterns('allowBuilds:\n  x: true\n')).toEqual([]);
  });

  it('resolves dir/* and dir patterns to package.json files, root first', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'navette-release-ws-'));
    const write = (rel: string) => {
      mkdirSync(path.dirname(path.join(dir!, rel)), { recursive: true });
      writeFileSync(path.join(dir!, rel), '{}\n');
    };
    write('package.json');
    write('packages/b/package.json');
    write('packages/a/package.json');
    mkdirSync(path.join(dir, 'packages', 'no-manifest'));
    write('tools/release/package.json');
    writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n  - tools/release\n  - missing/*\n');
    expect(packageJsonFiles(dir)).toEqual(['package.json', 'packages/a/package.json', 'packages/b/package.json', 'tools/release/package.json']);

    writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/**\n');
    expect(() => packageJsonFiles(dir!)).toThrow(/unsupported package pattern/);
    writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - '!packages/a'\n");
    expect(() => packageJsonFiles(dir!)).toThrow(/unsupported package pattern/);
  });

  it('finds every workspace package of this repo, the release script included', () => {
    const files = packageJsonFiles(REPO_ROOT);
    expect(files[0]).toBe('package.json');
    expect(files).toEqual(expect.arrayContaining(['apps/desktop/package.json', 'packages/core/package.json', 'packages/cli/package.json', 'scripts/release/package.json']));
  });
});

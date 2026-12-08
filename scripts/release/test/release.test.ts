import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHANGELOG_SKELETON } from '../src/changelog.ts';
import { main } from '../src/main.ts';
import { FAKE_ISSUER, FAKE_KEY, FAKE_KEY_ID, IDENTITY, REFS, createFixture, harness } from './helpers.ts';
import type { Fixture } from './helpers.ts';

const SECRETS = [FAKE_KEY_ID, FAKE_ISSUER, ...FAKE_KEY.split('\n'), IDENTITY, 'ABCDE12345', ...Object.values(REFS)];
const UPLOADS = [
  'apps/desktop/release/Navette-0.2.0-mac-apple-silicon.dmg',
  'apps/desktop/release/Navette-0.2.0-mac-apple-silicon.dmg.blockmap',
  'apps/desktop/release/Navette-0.2.0-mac-apple-silicon.zip',
  'apps/desktop/release/Navette-0.2.0-mac-apple-silicon.zip.blockmap',
  'apps/desktop/release/latest-mac.yml',
];
const PKG_FILES = ['package.json', 'packages/cli/package.json', 'packages/core/package.json', 'apps/desktop/package.json', 'tools/release/package.json'];

let fx: Fixture | null = null;
afterEach(() => {
  fx?.cleanup();
  fx = null;
});

function head(f: Fixture): string {
  return f.git(['rev-parse', 'HEAD']).trim();
}

function ghWrites(f: Fixture): string[][] {
  return f.calls('gh').filter((a) => !(a[0] === 'auth' && a[1] === 'status') && !(a[0] === 'release' && a[1] === 'view'));
}

describe('pnpm release (integration, all fakes)', { timeout: 60_000 }, () => {
  it('dry-run: unsigned build, checksums and notes printed, no commit/tag/gh write/op, files restored byte-identical', async () => {
    fx = createFixture();
    const before = fx.snapshot();
    const headBefore = head(fx);
    const h = harness(fx);

    const code = await main(['0.2.0', '--dry-run'], h.deps);
    const out = h.stdout.text();

    expect(code, h.output()).toBe(0);
    expect(out).toContain('✓ on branch main');
    expect(out).toContain('✓ fake gate');
    expect(out).toContain('not checked (dry run)');
    expect(out).toMatch(/[0-9a-f]{64} {2}Navette-0\.2\.0-mac-apple-silicon\.dmg\n/);
    expect(out).toMatch(/[0-9a-f]{64} {2}latest-mac\.yml\n/);
    expect(out).toContain('### Fixed\n\n- Fix bar (T2)');
    expect(out).toContain('- Add baz (T3)\n- Tweak docs wording');
    expect(out).not.toContain('Add foo (T1)'); // before v0.1.0
    expect(out).toContain('git commit -m "Release v0.2.0" -- package.json');
    expect(out).toContain('git tag -s v0.2.0 -m "Navette v0.2.0"');
    expect(out).toContain(
      `gh release create v0.2.0 --repo tomtom-design/navette --draft --target main --title "Navette v0.2.0" --notes-file release-notes.md ${UPLOADS.join(' ')}`,
    );
    expect(out).toContain('Dry run OK.');

    // Nothing changed, nothing written anywhere.
    expect(fx.snapshot()).toEqual(before);
    expect(existsSync(path.join(fx.repo, 'CHANGELOG.md'))).toBe(false);
    expect(fx.git(['status', '--porcelain'])).toBe('');
    expect(head(fx)).toBe(headBefore);
    expect(fx.git(['tag', '--list'])).toBe('v0.1.0\n');
    expect(ghWrites(fx)).toEqual([]);
    expect(fx.calls('op')).toEqual([]);
    expect(fx.calls('hdiutil')).toEqual([]);
    expect(fx.calls('codesign')).toEqual([]);
    expect(fx.calls('spctl')).toEqual([]);
    expect(fx.calls('xcrun')).toEqual([]);
    expect(fx.calls('ditto')).toEqual([]);
    expect(fx.calls('fuses')).toEqual([[path.join(fx.repo, 'apps/desktop/release/mac-arm64/Navette.app')]]);
    const build = JSON.parse(fx.readLog('builder.log'));
    expect(build).toMatchObject({ mode: 'unsigned', CSC_IDENTITY_AUTO_DISCOVERY: 'false', CSC_NAME: null, APPLE_API_KEY: null });
  });

  it('dry-run: hand-written Unreleased notes are used verbatim, not merged with the generated commit list', async () => {
    fx = createFixture();
    const notes = [
      'Highlights for this release.',
      '',
      'See the docs for migration notes.',
      '',
      '### Added',
      '',
      '- New diff-only sync mode',
    ].join('\n');
    writeFileSync(path.join(fx.repo, 'CHANGELOG.md'), `${CHANGELOG_SKELETON}\n${notes}\n`);
    fx.git(['add', '--', 'CHANGELOG.md']);
    fx.git(['commit', '-q', '-m', 'Document the next release']);
    fx.git(['push', '-q', 'origin', 'main']);
    const before = fx.snapshot();
    const headBefore = head(fx);
    const h = harness(fx);

    const code = await main(['0.2.0', '--dry-run'], h.deps);
    const out = h.stdout.text();

    expect(code, h.output()).toBe(0);
    expect(out).toContain('hand-written Unreleased notes used as-is for 0.2.0');
    expect(out).toContain('Release notes');
    expect(out).toContain('Highlights for this release.\n\nSee the docs for migration notes.');
    expect(out).toContain('- New diff-only sync mode');
    expect(out).not.toContain('(T2)');
    expect(out).not.toContain('(T3)');
    expect(out).not.toContain('Tweak docs wording');

    // Nothing changed, nothing written anywhere.
    expect(fx.snapshot()).toEqual(before);
    expect(fx.git(['status', '--porcelain'])).toBe('');
    expect(head(fx)).toBe(headBefore);
  });

  it('first release (no tag): version >= apps/desktop version, changelog from all history, releases/tag link', async () => {
    fx = createFixture({ noTag: true });
    const h = harness(fx);
    expect(await main(['0.0.9', '--dry-run', '--skip-gates'], h.deps)).toBe(1);
    expect(h.stdout.text()).toContain('✗ version 0.0.9 is lower than apps/desktop/package.json (0.1.0)');

    const h2 = harness(fx);
    expect(await main(['0.1.0', '--dry-run', '--skip-gates'], h2.deps), h2.output()).toBe(0);
    const out = h2.stdout.text();
    expect(out).toContain('✓ version 0.1.0 >= 0.1.0 (first release, no tag yet)');
    expect(out).toContain('- Initial commit\n- Add foo (T1)\n- Add baz (T3)\n- Tweak docs wording');
    expect(fx.git(['status', '--porcelain'])).toBe('');
  });

  it('dry-run: --skip-gates prints "gates skipped" and runs no gate', async () => {
    fx = createFixture();
    const marker = path.join(fx.base, 'gate-ran');
    const h = harness(fx, { gates: [{ cmd: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`] }] });
    const code = await main(['0.2.0', '--dry-run', '--skip-gates', '--yes'], h.deps);
    expect(code, h.output()).toBe(0);
    expect(h.stdout.text()).toContain('gates skipped');
    expect(existsSync(marker)).toBe(false);
  });

  it('dry-run: keeps going after a ✗ and a failed build, restores the files, exits 1', async () => {
    fx = createFixture();
    fx.setConfig({ ghAuthExit: 1, buildFail: true });
    const before = fx.snapshot();
    const h = harness(fx, {
      gates: [
        { cmd: process.execPath, args: ['-e', 'process.exit(3)'], label: 'gate one' },
        { cmd: process.execPath, args: ['-e', '0'], label: 'gate two' },
      ],
    });
    const code = await main(['0.2.0', '--dry-run'], h.deps);
    const out = h.stdout.text();
    expect(code).toBe(1);
    expect(out).toContain('✗ gh not authenticated');
    expect(out).toContain('✗ gate one failed (exit 3)');
    expect(out).not.toContain('→ gate two');
    expect(out).toContain('✗ desktop build failed (exit 1)');
    expect(out).toContain('(no checksums: the build did not complete)');
    expect(out).toContain('gh release create v0.2.0');
    expect(h.stderr.text()).toContain('Dry run finished with 3 problem(s).');
    expect(fx.snapshot()).toEqual(before);
  });

  it('real mode: commits only the package.json files and CHANGELOG.md, signed annotated tag, draft release, RAM disk detached, secrets never printed', async () => {
    fx = createFixture({ signing: true });
    const h = harness(fx, { env: fx.realEnv });
    const headBefore = head(fx);

    const code = await main(['0.2.0', '--yes'], h.deps);
    const all = h.output();
    expect(code, all).toBe(0);

    // Commit.
    expect(fx.git(['log', '-1', '--format=%s']).trim()).toBe('Release v0.2.0');
    expect(fx.git(['rev-parse', 'HEAD~1']).trim()).toBe(headBefore);
    const committed = fx.git(['show', '--name-only', '--format=', 'HEAD']).trim().split('\n').sort();
    expect(committed).toEqual([...PKG_FILES, 'CHANGELOG.md'].sort());
    expect(fx.git(['status', '--porcelain'])).toBe('');
    expect(JSON.parse(readFileSync(path.join(fx.repo, 'package.json'), 'utf8')).version).toBe('0.2.0');
    expect(JSON.parse(readFileSync(path.join(fx.repo, 'apps/desktop/package.json'), 'utf8')).version).toBe('0.2.0');
    const changelog = readFileSync(path.join(fx.repo, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('## [Unreleased]\n\n## [0.2.0] - 2026-12-08\n');
    expect(changelog).toContain('[0.2.0]: https://github.com/tomtom-design/navette/compare/v0.1.0...v0.2.0');

    // Tag: annotated, signed, verifiable with the throwaway key.
    expect(fx.git(['cat-file', '-t', 'v0.2.0']).trim()).toBe('tag');
    const tagObject = fx.git(['cat-file', '-p', 'v0.2.0']);
    expect(tagObject).toContain('Navette v0.2.0');
    expect(tagObject).toContain('-----BEGIN SSH SIGNATURE-----');
    expect(() => fx!.git(['tag', '-v', 'v0.2.0'])).not.toThrow();
    expect(fx.git(['rev-list', '-n', '1', 'v0.2.0']).trim()).toBe(head(fx));

    // Draft release.
    const writes = ghWrites(fx);
    expect(writes).toHaveLength(1);
    const gh = writes[0]!;
    expect(gh.slice(0, 11)).toEqual(['release', 'create', 'v0.2.0', '--repo', 'tomtom-design/navette', '--draft', '--target', 'main', '--title', 'Navette v0.2.0', '--notes-file']);
    expect(gh).not.toContain('--prerelease');
    expect(gh.slice(12)).toEqual(UPLOADS);
    const notes = fx.readLog('gh-notes.md');
    expect(notes).toContain('### Fixed\n\n- Fix bar (T2)');
    expect(notes).toMatch(/```\n([0-9a-f]{64} {2}\S+\n){5}```\n$/);
    expect(existsSync(gh[11]!)).toBe(false); // notes temp file removed after success

    // Signed build env, key on the "RAM disk", detach.
    const build = JSON.parse(fx.readLog('builder.log')) as Record<string, unknown> & { APPLE_API_KEY: string };
    expect(build).toMatchObject({
      mode: 'signed',
      CSC_LINK: null,
      CSC_KEY_PASSWORD: null,
      APPLE_ID: null,
      CSC_NAME: IDENTITY,
      APPLE_API_KEY_ID: FAKE_KEY_ID,
      APPLE_API_ISSUER: FAKE_ISSUER,
      key: `${FAKE_KEY}\n`,
      keyMode: 0o600,
      dirMode: 0o700,
    });
    expect(path.basename(build.APPLE_API_KEY)).toBe('AuthKey.p8');
    expect(fx.calls('op').map((a) => a[0])).toEqual(['whoami', 'read', 'read', 'read']);
    expect(fx.calls('hdiutil')).toEqual([
      ['attach', '-nomount', 'ram://8192'],
      ['detach', '/dev/disk99', '-force'],
    ]);
    expect(fx.calls('newfs_hfs')).toEqual([['-v', 'NavetteKey', '/dev/disk99']]);
    expect(fx.calls('diskutil')[0]!.slice(0, 4)).toEqual(['mount', '-mountOptions', 'nobrowse', '-mountPoint']);
    const appPath = path.join(fx.repo, 'apps/desktop/release/mac-arm64/Navette.app');
    const zipPath = path.join(fx.repo, 'apps/desktop/release/Navette-0.2.0-mac-apple-silicon.zip');

    // codesign/spctl/stapler on the built app; never codesign on the dmg.
    const codesignCalls = fx.calls('codesign');
    expect(codesignCalls).toHaveLength(2);
    expect(codesignCalls[0]).toEqual(['--verify', '--deep', '--strict', '--verbose=2', appPath]);
    expect(fx.calls('spctl')).toHaveLength(1);

    // The zip is extracted with ditto into a fresh temp dir, which codesign/stapler also check, then it's removed.
    const dittoCalls = fx.calls('ditto');
    expect(dittoCalls).toHaveLength(1);
    expect(dittoCalls[0]!.slice(0, 2)).toEqual(['-x', '-k']);
    expect(dittoCalls[0]![2]).toBe(zipPath);
    const extractDir = dittoCalls[0]![3]!;
    const zipAppPath = path.join(extractDir, 'Navette.app');
    expect(codesignCalls[1]).toEqual(['--verify', '--deep', '--strict', '--verbose=2', zipAppPath]);
    expect(fx.calls('xcrun')).toEqual([
      ['stapler', 'validate', appPath],
      ['stapler', 'validate', zipAppPath],
    ]);
    expect(existsSync(extractDir)).toBe(false);
    expect(fx.calls('fuses')).toHaveLength(1);

    // Output: publish commands, no secret, no identity, no ref.
    expect(all).toContain('git push origin main\n  git push origin v0.2.0\n  gh release edit v0.2.0 --repo tomtom-design/navette --draft=false');
    expect(all).toContain('***');
    for (const s of SECRETS) expect(all, `leaked: ${s}`).not.toContain(s);
  });

  it('real mode: zip without Navette.app fails verification, nothing committed, files restored', async () => {
    fx = createFixture({ signing: true });
    fx.setConfig({ dittoNoApp: true });
    const before = fx.snapshot();
    const headBefore = head(fx);
    const h = harness(fx, { env: fx.realEnv });

    const code = await main(['0.2.0', '--yes'], h.deps);
    const out = h.output();
    expect(code).toBe(1);
    expect(out).toContain('✗ zip does not contain Navette.app');

    const dittoCalls = fx.calls('ditto');
    expect(dittoCalls).toHaveLength(1);
    const extractDir = dittoCalls[0]![3]!;
    expect(existsSync(extractDir)).toBe(false);

    expect(fx.snapshot()).toEqual(before);
    expect(fx.git(['status', '--porcelain'])).toBe('');
    expect(head(fx)).toBe(headBefore);
    expect(ghWrites(fx)).toEqual([]);
  });

  it('real mode: a prerelease gets --prerelease', async () => {
    fx = createFixture({ signing: true });
    const h = harness(fx, { env: fx.realEnv });
    expect(await main(['0.2.0-rc.1', '--yes'], h.deps), h.output()).toBe(0);
    const gh = ghWrites(fx)[0]!;
    expect(gh).toContain('--prerelease');
    expect(gh).toContain('apps/desktop/release/Navette-0.2.0-rc.1-mac-apple-silicon.dmg');
  });

  type Setup = (f: Fixture) => void;
  const preflightCases: Array<[string, Setup, string[], RegExp]> = [
    ['not on main', (f) => f.git(['checkout', '-q', '-b', 'feature']), ['0.2.0'], /✗ not on branch main \(current: feature\)/],
    ['dirty tree', (f) => writeFileSync(path.join(f.repo, 'scratch.txt'), 'x'), ['0.2.0'], /✗ working tree not clean/],
    ['behind origin', (f) => f.git(['reset', '-q', '--hard', 'HEAD~1']), ['0.2.0'], /✗ HEAD differs from origin\/main \(ahead 0, behind 1\)/],
    ['version not greater', () => {}, ['0.1.0'], /✗ version 0\.1\.0 is not greater than last tag v0\.1\.0/],
    ['prerelease of the last tag', () => {}, ['0.1.0-rc.1'], /✗ version 0\.1\.0-rc\.1 is not greater/],
    ['tag exists locally', (f) => f.git(['tag', 'v0.2.0']), ['0.2.0'], /✗ tag v0\.2\.0 already exists locally/],
    ['tag exists on origin', (f) => {
      f.git(['tag', 'v0.2.0']);
      f.git(['push', '-q', 'origin', 'v0.2.0']);
      f.git(['tag', '-d', 'v0.2.0']);
    }, ['0.2.0'], /✗ tag v0\.2\.0 already exists on origin/],
    ['GitHub release exists', (f) => f.setConfig({ ghReleaseExists: true }), ['0.2.0'], /✗ GitHub release v0\.2\.0 already exists/],
    ['gh logged out', (f) => f.setConfig({ ghAuthExit: 1 }), ['0.2.0'], /✗ gh not authenticated/],
    ['op signed out', (f) => f.setConfig({ opWhoamiExit: 1 }), ['0.2.0'], /✗ 1Password CLI not signed in/],
    ['no signing identity', (f) => f.setConfig({ identities: '     0 valid identities found\n' }), ['0.2.0'], /✗ Developer ID signing identity: missing/],
  ];

  it.each(preflightCases)('real mode preflight: %s -> exits 1, nothing modified', async (_name, setup, argv, message) => {
    fx = createFixture();
    setup(fx);
    const before = fx.snapshot();
    const headBefore = head(fx);
    const h = harness(fx, { env: fx.realEnv });
    const code = await main([...argv, '--yes'], h.deps);
    expect(code).toBe(1);
    expect(h.stdout.text()).toMatch(message);
    expect(h.stdout.text()).toContain('gates not run');
    expect(h.stderr.text()).toContain('nothing was changed');
    expect(fx.snapshot()).toEqual(before);
    expect(head(fx)).toBe(headBefore);
    expect(fx.calls('op').filter((a) => a[0] === 'read')).toEqual([]);
    expect(fx.calls('hdiutil')).toEqual([]);
    expect(fx.readLog('builder.log')).toBe('');
    expect(ghWrites(fx)).toEqual([]);
    for (const s of SECRETS) expect(h.output()).not.toContain(s);
  });

  it('real mode preflight: missing ref env vars are named, values never printed', async () => {
    fx = createFixture();
    const before = fx.snapshot();
    const env = { ...fx.realEnv, NAVETTE_NOTARY_KEY_REF: undefined, NAVETTE_NOTARY_ISSUER_REF: 'Example Vault/no-scheme' };
    const h = harness(fx, { env });
    expect(await main(['0.2.0', '--yes'], h.deps)).toBe(1);
    const out = h.stdout.text();
    expect(out).toContain('✗ missing NAVETTE_NOTARY_KEY_REF');
    expect(out).toContain('✗ missing NAVETTE_NOTARY_ISSUER_REF');
    expect(out).not.toContain('missing NAVETTE_NOTARY_KEY_ID_REF');
    expect(out).not.toContain('Example Vault');
    expect(fx.snapshot()).toEqual(before);
    expect(fx.calls('op').filter((a) => a[0] === 'read')).toEqual([]);
  });

  it.each([
    [['0.2'], /invalid version "0\.2"/],
    [['1.2.3+build.5'], /invalid version/],
    [['0.2.0', '--skip-gates'], /--skip-gates is only allowed with --dry-run/],
  ])('rejects %j before doing anything', async (argv, message) => {
    fx = createFixture();
    const before = fx.snapshot();
    const h = harness(fx, { env: fx.realEnv });
    expect(await main(argv, h.deps)).toBe(2);
    expect(h.stderr.text()).toMatch(message);
    expect(h.stdout.text()).toBe('');
    expect(fx.snapshot()).toEqual(before);
    expect(fx.calls('gh')).toEqual([]);
  });

  it('real mode: a build failure restores the files, detaches the RAM disk and commits nothing', async () => {
    fx = createFixture();
    fx.setConfig({ buildFail: true });
    const before = fx.snapshot();
    const headBefore = head(fx);
    const h = harness(fx, { env: fx.realEnv });
    const code = await main(['0.2.0', '--yes'], h.deps);
    expect(code).toBe(1);
    expect(h.stderr.text()).toContain('✗ desktop build failed (exit 1)');
    expect(h.stdout.text()).toContain('restored 6 file(s) to their original bytes');
    expect(fx.snapshot()).toEqual(before);
    expect(fx.git(['status', '--porcelain'])).toBe('');
    expect(head(fx)).toBe(headBefore);
    expect(fx.git(['tag', '--list'])).toBe('v0.1.0\n');
    expect(fx.calls('hdiutil').map((a) => a[0])).toEqual(['attach', 'detach']);
    expect(ghWrites(fx)).toEqual([]);
    for (const s of SECRETS) expect(h.output(), `leaked: ${s}`).not.toContain(s);
  });

  it('real mode: an artifact problem after the build (fuses) also restores and detaches', async () => {
    fx = createFixture();
    fx.setConfig({ fusesExit: 1 });
    const before = fx.snapshot();
    const h = harness(fx, { env: fx.realEnv });
    expect(await main(['0.2.0', '--yes'], h.deps)).toBe(1);
    expect(h.stderr.text()).toContain('✗ fuses check failed');
    expect(fx.snapshot()).toEqual(before);
    expect(fx.calls('hdiutil').map((a) => a[0])).toEqual(['attach', 'detach']);
  });

  it('real mode: a failed (signing) commit unstages and restores the files, hints at 1Password, no tag, no gh write', async () => {
    fx = createFixture({ signing: true });
    fx.git(['config', '--global', 'user.signingkey', path.join(fx.base, 'missing_key')]);
    const before = fx.snapshot();
    const headBefore = head(fx);
    const h = harness(fx, { env: fx.realEnv });
    expect(await main(['0.2.0', '--yes'], h.deps)).toBe(1);
    expect(h.stderr.text()).toMatch(/git commit failed \(exit \d+\)\. If commit signing goes through 1Password, its approval may be needed/);
    expect(fx.snapshot()).toEqual(before);
    expect(fx.git(['status', '--porcelain'])).toBe('');
    expect(head(fx)).toBe(headBefore);
    expect(fx.git(['tag', '--list'])).toBe('v0.1.0\n');
    expect(ghWrites(fx)).toEqual([]);
  });

  it('real mode: a failure after the commit resets nothing and prints the commands to finish', async () => {
    fx = createFixture({ signing: true });
    fx.setConfig({ ghCreateExit: 1 });
    const h = harness(fx, { env: fx.realEnv });
    const code = await main(['0.2.0', '--yes'], h.deps);
    const out = h.stdout.text();
    expect(code).toBe(1);
    expect(fx.git(['log', '-1', '--format=%s']).trim()).toBe('Release v0.2.0');
    expect(fx.git(['cat-file', '-t', 'v0.2.0']).trim()).toBe('tag');
    expect(fx.git(['status', '--porcelain'])).toBe('');
    expect(out).toContain('✗ gh release create failed (exit 1)');
    expect(out).toContain('tag v0.2.0: created (signed)');
    expect(out).toMatch(/To finish by hand, from the repo root:\n {2}gh release create v0\.2\.0 .*--notes-file \S+v0\.2\.0\.md /);
    const notesFile = /--notes-file (\S+)/.exec(out)![1]!;
    expect(readFileSync(notesFile, 'utf8')).toContain('### SHA-256');
    expect(out).toContain('gh release edit v0.2.0 --repo tomtom-design/navette --draft=false');
  });

  it('pause: waits for Enter on a TTY, re-reads an edited CHANGELOG.md, restores it anyway, keeps a package.json edited meanwhile', async () => {
    fx = createFixture();
    const before = fx.snapshot();
    const h = harness(fx, { stdinIsTTY: true });
    const run = main(['0.2.0', '--dry-run', '--skip-gates'], h.deps);
    await h.stdout.waitFor('then press Enter');
    expect(h.stdout.text()).toContain('apps/desktop/package.json: 0.1.0 -> 0.2.0');
    expect(h.stdout.text()).toContain('package.json: (no version) -> 0.2.0');
    expect(fx.readLog('builder.log')).toBe(''); // not built yet

    const changelogPath = path.join(fx.repo, 'CHANGELOG.md');
    writeFileSync(changelogPath, readFileSync(changelogPath, 'utf8').replace('- Tweak docs wording', '- Clearer docs (edited by hand)'));
    const cliPkg = path.join(fx.repo, 'packages/cli/package.json');
    const edited = readFileSync(cliPkg, 'utf8').replace('"private": true', '"private": false');
    writeFileSync(cliPkg, edited);
    h.stdin.write('\n');

    expect(await run, h.output()).toBe(0);
    expect(h.stdout.text()).toContain('- Clearer docs (edited by hand)');
    expect(h.stderr.text()).toContain('packages/cli/package.json was edited after the release script wrote it: left as is');
    expect(readFileSync(cliPkg, 'utf8')).toBe(edited);
    const after = fx.snapshot();
    after.delete('packages/cli/package.json');
    before.delete('packages/cli/package.json');
    expect(after).toEqual(before); // CHANGELOG.md (ours) removed again despite the edit
  });

  it('SIGINT during the pause restores the files and exits 130', async () => {
    fx = createFixture();
    const before = fx.snapshot();
    const h = harness(fx, { stdinIsTTY: true, env: fx.realEnv });
    const run = main(['0.2.0'], h.deps);
    await h.stdout.waitFor('then press Enter');
    expect(existsSync(path.join(fx.repo, 'CHANGELOG.md'))).toBe(true);
    h.signals.emit('SIGINT');
    expect(await run).toBe(130);
    expect(h.stderr.text()).toContain('SIGINT: aborting');
    expect(fx.snapshot()).toEqual(before);
    expect(fx.calls('op').filter((a) => a[0] === 'read')).toEqual([]);
    expect(h.signals.listenerCount('SIGINT')).toBe(0);
  });
});

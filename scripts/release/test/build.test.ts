import { describe, expect, it } from 'vitest';
import { artifactBase, buildEnv, checkLatestYml, uploadNames } from '../src/build.ts';
import { Redactor, displayCommand } from '../src/exec.ts';
import { parseArgs } from '../src/main.ts';
import { parseIdentities } from '../src/preflight.ts';

describe('uploadNames', () => {
  it('lists the 5 contract files', () => {
    expect(uploadNames('1.2.3-rc.1')).toEqual([
      'Navette-1.2.3-rc.1-mac-apple-silicon.dmg',
      'Navette-1.2.3-rc.1-mac-apple-silicon.dmg.blockmap',
      'Navette-1.2.3-rc.1-mac-apple-silicon.zip',
      'Navette-1.2.3-rc.1-mac-apple-silicon.zip.blockmap',
      'latest-mac.yml',
    ]);
  });
});

describe('checkLatestYml', () => {
  const yml = (v: string, zip = `${artifactBase(v)}.zip`) =>
    `version: ${v}\nfiles:\n  - url: ${zip}\n    sha512: x\n  - url: ${artifactBase(v)}.dmg\n    sha512: y\npath: ${zip}\nsha512: x\nreleaseDate: '2026-12-08T00:00:00.000Z'\n`;

  it('accepts a consistent file', () => {
    expect(checkLatestYml(yml('0.2.0'), '0.2.0')).toEqual([]);
    expect(
      checkLatestYml(`version: '0.2.0'\npath: "${artifactBase('0.2.0')}.zip"\nfiles:\n  - url: ${artifactBase('0.2.0')}.dmg\n`, '0.2.0'),
    ).toEqual([]);
  });

  it('reports a wrong version and missing references', () => {
    expect(checkLatestYml(yml('0.1.0'), '0.2.0')).toEqual([
      'latest-mac.yml: no "version: 0.2.0" line',
      `latest-mac.yml: does not reference ${artifactBase('0.2.0')}.zip`,
      `latest-mac.yml: does not reference ${artifactBase('0.2.0')}.dmg`,
    ]);
    expect(checkLatestYml('version: 0.2.0\n', '0.2.0')).toHaveLength(2);
    expect(checkLatestYml(`version: 0.2.0-beta\npath: ${artifactBase('0.2.0')}.zip.blockmap\n`, '0.2.0')).toHaveLength(3);
  });

  it('rejects a latest-mac.yml still naming the old -arm64 artifacts', () => {
    expect(
      checkLatestYml("version: '0.2.0'\npath: \"Navette-0.2.0-arm64.zip\"\nfiles:\n  - url: Navette-0.2.0-arm64.dmg\n", '0.2.0'),
    ).toEqual([`latest-mac.yml: does not reference ${artifactBase('0.2.0')}.zip`, `latest-mac.yml: does not reference ${artifactBase('0.2.0')}.dmg`]);
  });
});

describe('buildEnv', () => {
  const base = {
    PATH: '/usr/bin',
    CSC_LINK: 'x.p12',
    CSC_KEY_PASSWORD: 'pw',
    CSC_NAME: 'Inherited Name',
    APPLE_ID: 'a@example.com',
    APPLE_TEAM_ID: 'ABCDE12345',
    NAVETTE_MAC_IDENTITY: 'Developer ID Application: Example Org (ABCDE12345)',
  };

  it('signed: strips CSC_LINK/CSC_KEY_PASSWORD/APPLE_*, adds CSC_NAME and the notary values', () => {
    const env = buildEnv(base, 'signed', { keyPath: '/Volumes/k/AuthKey.p8', keyId: 'KID', issuer: 'ISS' });
    expect(env).toEqual({
      PATH: '/usr/bin',
      CSC_NAME: 'Developer ID Application: Example Org (ABCDE12345)',
      NAVETTE_MAC_IDENTITY: 'Developer ID Application: Example Org (ABCDE12345)',
      APPLE_API_KEY: '/Volumes/k/AuthKey.p8',
      APPLE_API_KEY_ID: 'KID',
      APPLE_API_ISSUER: 'ISS',
    });
  });

  it('unsigned: same stripping, no CSC_NAME, auto-discovery off', () => {
    expect(buildEnv(base, 'unsigned')).toEqual({
      PATH: '/usr/bin',
      NAVETTE_MAC_IDENTITY: base.NAVETTE_MAC_IDENTITY,
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    });
  });
});

describe('Redactor', () => {
  it('replaces every secret and every non-empty key line', () => {
    const r = new Redactor();
    r.add('KEYID', undefined, '', 'issuer-1');
    r.addLines('-----BEGIN PRIVATE KEY-----\nABCDEF\n\n-----END PRIVATE KEY-----\n');
    expect(r.redact('id=KEYID iss=issuer-1\n-----BEGIN PRIVATE KEY-----\nABCDEF\n')).toBe('id=*** iss=***\n***\n***\n');
  });
});

describe('displayCommand', () => {
  it('quotes for copy-paste', () => {
    expect(displayCommand('git', ['tag', '-s', 'v1.0.0', '-m', 'Navette v1.0.0'])).toBe('git tag -s v1.0.0 -m "Navette v1.0.0"');
    expect(displayCommand('gh', ['--notes-file', '/tmp/a b/$x.md', '--draft=false'])).toBe("gh --notes-file '/tmp/a b/$x.md' --draft=false");
  });
});

describe('parseIdentities', () => {
  it('reads hash, name and team id', () => {
    const out = '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Example Org (ABCDE12345)"\n     1 valid identities found\n';
    expect(parseIdentities(out)).toEqual([
      { hash: '0123456789ABCDEF0123456789ABCDEF01234567', name: 'Developer ID Application: Example Org (ABCDE12345)', teamId: 'ABCDE12345' },
    ]);
  });
});

describe('parseArgs', () => {
  it('parses flags and tolerates a forwarded "--"', () => {
    expect(parseArgs(['--', '0.2.0', '--dry-run', '--skip-gates', '--yes'])).toEqual({
      kind: 'run',
      args: { version: '0.2.0', dryRun: true, yes: true, skipGates: true },
    });
    expect(parseArgs(['--help'])).toEqual({ kind: 'help' });
  });

  it.each([
    [[], /missing <version>/],
    [['v0.2.0'], /without the "v"/],
    [['0.2'], /invalid version/],
    [['0.2.0+build'], /invalid version/],
    [['0.2.0', '0.3.0'], /expected one <version>/],
    [['0.2.0', '--force'], /unknown option --force/],
    [['0.2.0', '--skip-gates'], /only allowed with --dry-run/],
  ])('rejects %j', (argv, message) => {
    const r = parseArgs(argv);
    expect(r.kind).toBe('error');
    if (r.kind === 'error') expect(r.message).toMatch(message);
  });
});

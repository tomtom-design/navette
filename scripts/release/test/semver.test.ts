import { describe, expect, it } from 'vitest';
import { compareSemver, formatSemver, highestVersionTag, isPrerelease, parseSemver } from '../src/semver.ts';

const p = (s: string) => {
  const v = parseSemver(s);
  if (!v) throw new Error(`invalid ${s}`);
  return v;
};

describe('parseSemver', () => {
  it.each(['0.1.0', '1.2.3', '10.20.30', '1.2.3-beta.1', '1.0.0-rc.1', '1.0.0-0', '1.0.0-alpha-a.b-c', '1.0.0-x.7.z.92'])(
    'accepts %s',
    (s) => {
      expect(formatSemver(p(s))).toBe(s);
    },
  );

  it.each(['', '1', '1.2', 'v1.2.3', '01.2.3', '1.02.3', '1.2.3-', '1.2.3-01', '1.2.3+build.1', '1.2.3-beta+exp', '1.2.3.4', ' 1.2.3', '1.2.3-beta..1', '99999999999999999999.0.0'])(
    'rejects %j',
    (s) => {
      expect(parseSemver(s)).toBeNull();
    },
  );

  it('splits prerelease identifiers', () => {
    expect(p('1.2.3-beta.11')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: ['beta', '11'] });
    expect(isPrerelease(p('1.2.3-beta.11'))).toBe(true);
    expect(isPrerelease(p('1.2.3'))).toBe(false);
  });
});

describe('compareSemver', () => {
  it('orders by precedence, prereleases included (semver.org §11)', () => {
    const ordered = [
      '0.9.9',
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.2.0',
      '1.10.0',
      '2.0.0',
    ];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(compareSemver(p(ordered[i]!), p(ordered[i + 1]!)), `${ordered[i]} < ${ordered[i + 1]}`).toBeLessThan(0);
      expect(compareSemver(p(ordered[i + 1]!), p(ordered[i]!))).toBeGreaterThan(0);
    }
    expect(compareSemver(p('1.2.3-rc.1'), p('1.2.3-rc.1'))).toBe(0);
  });
});

describe('highestVersionTag', () => {
  it('picks the highest valid v<semver> tag and ignores the rest', () => {
    expect(highestVersionTag(['v0.1.0', 'v0.10.0', 'v0.2.0', 'v1.0.0-rc.1', 'vnext', 'release-9.9.9', 'v2.0', ''])).toEqual({
      tag: 'v1.0.0-rc.1',
      version: p('1.0.0-rc.1'),
    });
    expect(highestVersionTag(['v1.0.0-rc.1', 'v1.0.0'])?.tag).toBe('v1.0.0');
    expect(highestVersionTag(['nope'])).toBeNull();
    expect(highestVersionTag([])).toBeNull();
  });
});

import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  applyPairs,
  buildSearchReplacePairs,
  localUrlReplacements,
  needsTwoPhase,
  parseSiteUrl,
  PLACEHOLDER_PREFIX,
  routerPortChangeReplacements,
  wpSearchReplacePasses,
} from '../src/index.js';
import type { SearchReplacePair, WpSearchReplacePass } from '../src/index.js';

describe('parseSiteUrl', () => {
  it('splits scheme and host[:port][/path] without trailing slash', () => {
    expect(parseSiteUrl('https://example.com/')).toEqual({ scheme: 'https', rest: 'example.com' });
    expect(parseSiteUrl('http://localhost:8081/blog/')).toEqual({ scheme: 'http', rest: 'localhost:8081/blog' });
  });
  it('rejects non-http URLs', () => {
    expect(() => parseSiteUrl('ftp://x')).toThrow(/http/);
    expect(() => parseSiteUrl('not a url')).toThrow(/Invalid/);
  });
});

describe('buildSearchReplacePairs', () => {
  it('same scheme, different host: other scheme first, then protocol-relative forms', () => {
    const pairs = buildSearchReplacePairs({ home: 'http://localhost:8081' }, { home: 'http://localhost:8083' });
    expect(pairs).toEqual([
      { from: 'https://localhost:8081', to: 'http://localhost:8083', boundary: 'host' },
      { from: 'https:\\/\\/localhost:8081', to: 'http:\\/\\/localhost:8083', boundary: 'host' },
      { from: 'https%3A%2F%2Flocalhost%3A8081', to: 'http%3A%2F%2Flocalhost%3A8083', boundary: 'host' },
      { from: '//localhost:8081', to: '//localhost:8083', boundary: 'host' },
      { from: '\\/\\/localhost:8081', to: '\\/\\/localhost:8083', boundary: 'host' },
      { from: '%2F%2Flocalhost%3A8081', to: '%2F%2Flocalhost%3A8083', boundary: 'host' },
    ]);
  });

  it('WP Engine production → DDEV: every form lands on the destination URL', () => {
    const pairs = buildSearchReplacePairs(
      { home: 'https://www.acme.com', absPath: '/nas/content/live/acmeprod' },
      { home: 'https://acme.ddev.site:8443', absPath: '/var/www/html' },
    );
    const content = [
      'a https://www.acme.com/about/ b',
      'c http://www.acme.com/old/ d',
      'e //www.acme.com/cdn.js f',
      '{"url":"https:\\/\\/www.acme.com\\/x"}',
      '{"old":"http:\\/\\/www.acme.com"}',
      'enc=https%3A%2F%2Fwww.acme.com%2Fpage',
      'path=/nas/content/live/acmeprod/wp-content/uploads',
      'json path={"p":"\\/nas\\/content\\/live\\/acmeprod\\/wp-content"}',
      'email admin@www.acme.com stays',
    ].join('\n');
    expect(applyPairs(content, pairs)).toBe(
      [
        'a https://acme.ddev.site:8443/about/ b',
        'c https://acme.ddev.site:8443/old/ d',
        'e //acme.ddev.site:8443/cdn.js f',
        '{"url":"https:\\/\\/acme.ddev.site:8443\\/x"}',
        '{"old":"https:\\/\\/acme.ddev.site:8443"}',
        'enc=https%3A%2F%2Facme.ddev.site%3A8443%2Fpage',
        'path=/var/www/html/wp-content/uploads',
        'json path={"p":"\\/var\\/www\\/html\\/wp-content"}',
        'email admin@www.acme.com stays',
      ].join('\n'),
    );
  });

  it('scheme-only change (http → https on the same host)', () => {
    const pairs = buildSearchReplacePairs({ home: 'http://acme.test' }, { home: 'https://acme.test' });
    expect(pairs).toEqual([
      { from: 'http://acme.test', to: 'https://acme.test', boundary: 'host' },
      { from: 'http:\\/\\/acme.test', to: 'https:\\/\\/acme.test', boundary: 'host' },
      { from: 'http%3A%2F%2Facme.test', to: 'https%3A%2F%2Facme.test', boundary: 'host' },
    ]);
    expect(applyPairs('x http://acme.test/a https://acme.test/b http://acme.testing.org', pairs)).toBe(
      'x https://acme.test/a https://acme.test/b http://acme.testing.org',
    );
  });

  it('identical sites → no pairs', () => {
    expect(buildSearchReplacePairs({ home: 'https://a.test/', absPath: '/x/y' }, { home: 'https://a.test', absPath: '/x/y/' })).toEqual([]);
  });

  it('push direction (local → remote) maps https local to http remote', () => {
    const pairs = buildSearchReplacePairs({ home: 'https://acme.ddev.site:8443' }, { home: 'http://staging.acme.com' });
    expect(applyPairs('https://acme.ddev.site:8443/x //acme.ddev.site:8443/y', pairs)).toBe(
      'http://staging.acme.com/x //staging.acme.com/y',
    );
  });

  it('handles a siteurl that differs from home (WordPress in a subdirectory), most specific first', () => {
    const pairs = buildSearchReplacePairs(
      { home: 'https://acme.com', siteUrl: 'https://acme.com/wp' },
      { home: 'http://acme.local', siteUrl: 'http://acme.local/core' },
    );
    expect(pairs[0]).toEqual({ from: 'https://acme.com/wp', to: 'http://acme.local/core', boundary: 'host' });
    const out = applyPairs('https://acme.com/wp/wp-admin/ and https://acme.com/page and //acme.com/wp/x', pairs);
    expect(out).toBe('http://acme.local/core/wp-admin/ and http://acme.local/page and //acme.local/core/x');
    // the siteurl path ends at a segment boundary too: /wp never rewrites /wp-json or /wp.php
    expect(applyPairs('https://acme.com/wp-json/ https://acme.com/wp.php https://acme.com/wp', pairs)).toBe(
      'http://acme.local/wp-json/ http://acme.local/wp.php http://acme.local/core',
    );
  });

  it('uses two phases through placeholders when the destination contains the source', () => {
    const pairs = buildSearchReplacePairs({ home: 'https://acme.com' }, { home: 'https://acme.com.ddev.site' }, { nonce: 't' });
    expect(pairs.length % 2).toBe(0);
    expect(pairs[0]!.to.startsWith(`${PLACEHOLDER_PREFIX}t_0__`)).toBe(true);
    expect(pairs[pairs.length / 2]!.from).toBe(`${PLACEHOLDER_PREFIX}t_0__`);
    const text = 'https://acme.com/a http://acme.com/b //acme.com/c';
    expect(applyPairs(text, pairs)).toBe('https://acme.com.ddev.site/a https://acme.com.ddev.site/b //acme.com.ddev.site/c');
    // without two phases, the protocol-relative pass would re-replace the new host
    const naive = buildSearchReplacePairs({ home: 'https://acme.com' }, { home: 'https://other.test' });
    expect(needsTwoPhase(naive)).toBe(false);
    expect(needsTwoPhase([{ from: 'http://a', to: 'https://a.b' }, { from: '//a', to: '//a.b' }])).toBe(true);
  });

  it('never replaces root or very short paths', () => {
    expect(buildSearchReplacePairs({ home: 'https://a.test', absPath: '/' }, { home: 'https://a.test', absPath: '/var/www/html' })).toEqual([]);
    expect(buildSearchReplacePairs({ home: 'https://a.test', absPath: '/ab' }, { home: 'https://a.test', absPath: '/var/www/html' })).toEqual([]);
  });

  it('keeps PHP-serialized lengths correct only through wp search-replace (pairs are plain strings)', () => {
    const pairs = buildSearchReplacePairs({ home: 'http://localhost:8081' }, { home: 'http://localhost:8083' });
    for (const p of pairs) {
      expect(typeof p.from).toBe('string');
      expect(p.from).not.toBe(p.to);
    }
    expect(new Set(pairs.map((p) => p.from)).size).toBe(pairs.length);
  });
});

describe('buildSearchReplacePairs: homeAlias (www/apex alias, T106 item 5)', () => {
  it('pull, remote home on www, public URL on the apex: both forms become the local URL, no stray www. left over', () => {
    // Simon's scenario: remote home https://www.example.com, public URL https://example.com.
    const pairs = buildSearchReplacePairs(
      { home: 'https://www.example.com', homeAlias: 'https://example.com' },
      { home: 'https://example.ddev.site:8443' },
    );
    const content = 'a https://www.example.com/x b https://example.com/y c';
    expect(applyPairs(content, pairs)).toBe('a https://example.ddev.site:8443/x b https://example.ddev.site:8443/y c');
    expect(applyPairs(content, pairs)).not.toMatch(/www\./);
  });

  it('pull, remote home on the apex, public URL on www: both forms still become the local URL (alias either way)', () => {
    // The DB bridge found the site on the bare host; the configured public URL is the www form.
    const pairs = buildSearchReplacePairs(
      { home: 'https://acme.com', homeAlias: 'https://www.acme.com' },
      { home: 'https://acme.ddev.site:8443' },
    );
    const content = 'a https://acme.com/x b https://www.acme.com/y c //www.acme.com/z d';
    expect(applyPairs(content, pairs)).toBe('a https://acme.ddev.site:8443/x b https://acme.ddev.site:8443/y c //acme.ddev.site:8443/z d');
    expect(applyPairs(content, pairs)).not.toMatch(/www\./);
  });

  it('orders the longer (www.<host>) pair before the shorter <host> one, whichever side is the alias', () => {
    // home longer than the alias
    const a = buildSearchReplacePairs({ home: 'https://www.example.com', homeAlias: 'https://example.com' }, { home: 'https://x.test' });
    const aHostPairs = a.filter((p) => p.boundary === 'host');
    expect(aHostPairs[0]!.from).toContain('www.example.com');
    expect(aHostPairs.at(-1)!.from).not.toContain('www.');
    expect(aHostPairs).toHaveLength(12); // every urlPairs() variant (6), for each of the 2 hosts

    // alias longer than home: same split, reversed which host is `home`
    const b = buildSearchReplacePairs({ home: 'https://example.com', homeAlias: 'https://www.example.com' }, { home: 'https://x.test' });
    const bHostPairs = b.filter((p) => p.boundary === 'host');
    expect(bHostPairs[0]!.from).toContain('www.example.com');
    expect(bHostPairs.at(-1)!.from).not.toContain('www.');

    // The two hosts never actually overlap at the literal level (every pattern requires an immediate
    // `//` or scheme prefix right before the host, and that prefix is directly followed by `www.` for the
    // long form), so a run's one-pass marker protection (wpSearchReplacePasses) would catch a reversed
    // order too. Still: proved here, the module sorts longest-source-first as the same convention it
    // already uses for `home` vs `siteurl` (never relying on that protection to paper over a wrong order).
    const reversed = [...aHostPairs].reverse();
    const content = 'https://www.example.com/x https://example.com/y';
    expect(applyPairs(content, reversed)).toBe(applyPairs(content, aHostPairs));
    expect(applyPairs(content, aHostPairs)).toBe('https://x.test/x https://x.test/y');
  });

  it('WordPress in its own directory: only the alias host is taken from the public URL, the paths come from home and siteurl', () => {
    // remote root .../wp, public URL https://example.com/wp, home https://www.example.com, siteurl https://www.example.com/wp
    const pairs = buildSearchReplacePairs(
      { home: 'https://www.example.com', siteUrl: 'https://www.example.com/wp', homeAlias: 'https://example.com/wp' },
      { home: 'https://example.ddev.site:8443', siteUrl: 'https://example.ddev.site:8443/wp' },
    );
    expect(pairs).toContainEqual({ from: '//example.com', to: '//example.ddev.site:8443', boundary: 'host' });
    expect(pairs).toContainEqual({ from: '//example.com/wp', to: '//example.ddev.site:8443/wp', boundary: 'host' });
    const content =
      'a https://example.com/about b https://example.com/wp/wp-content/uploads/a.jpg c https://www.example.com/wp/x d https://www.example.com/y e';
    expect(applyPairs(content, pairs)).toBe(
      'a https://example.ddev.site:8443/about b https://example.ddev.site:8443/wp/wp-content/uploads/a.jpg c https://example.ddev.site:8443/wp/x d https://example.ddev.site:8443/y e',
    );

    // no siteurl mapping (local siteurl = home): the alias host maps like home, the /wp segment is kept
    const homeOnly = buildSearchReplacePairs(
      { home: 'https://www.example.com', homeAlias: 'https://example.com/wp' },
      { home: 'https://x.test' },
    );
    expect(applyPairs('a https://example.com/about b https://example.com/wp/c.jpg', homeOnly)).toBe('a https://x.test/about b https://x.test/wp/c.jpg');
  });

  it('home in a subdirectory: the alias keeps the home path (the common case, public URL path = home path)', () => {
    const pairs = buildSearchReplacePairs({ home: 'https://www.example.com/blog', homeAlias: 'https://example.com/blog' }, { home: 'https://x.test' });
    expect(applyPairs('a https://example.com/blog/p b https://www.example.com/blog/q', pairs)).toBe('a https://x.test/p b https://x.test/q');
  });

  it('adds no pair when there is no alias, or the alias host equals home (nothing to add)', () => {
    const none = buildSearchReplacePairs({ home: 'https://example.com' }, { home: 'https://x.test' });
    const sameHost = buildSearchReplacePairs({ home: 'https://example.com', homeAlias: 'http://example.com' }, { home: 'https://x.test' });
    // homeAlias repeating home's host adds nothing beyond the scheme-only pair home already generates.
    expect(sameHost).toEqual(none);
  });

  it('never used on the destination side: homeAlias on `to` is ignored (push always targets the canonical home/siteurl)', () => {
    const pairs = buildSearchReplacePairs({ home: 'https://x.test' }, { home: 'https://www.example.com', homeAlias: 'https://example.com' });
    expect(pairs.every((p) => !p.to.includes('example.com') || p.to.includes('www.'))).toBe(true);
    expect(applyPairs('https://x.test/a', pairs)).toBe('https://www.example.com/a');
  });
});

describe('wpSearchReplacePasses', () => {
  it('turns a run of host-boundary pairs into one regex marking pass plus literal passes', () => {
    const passes = wpSearchReplacePasses(
      [
        { from: 'http://acme.com', to: 'https://x.test', boundary: 'host' },
        { from: '//acme.com', to: '//x.test', boundary: 'host' },
        { from: 'same', to: 'same', boundary: 'host' },
        { from: '/old/path', to: '/new/path' },
      ],
      { marker: '#M#' },
    );
    expect(passes.map(({ search, replace, regex }) => ({ search, replace, regex }))).toEqual([
      { search: '(?:http://acme\\.com|//acme\\.com)(?!\\.?[A-Za-z0-9_-])', replace: '${0}#M#', regex: true },
      { search: 'http://acme.com#M#', replace: 'https://x.test', regex: false },
      { search: '//acme.com#M#', replace: '//x.test', regex: false },
      { search: '#M#', replace: '', regex: false },
      { search: '/old/path', replace: '/new/path', regex: false },
    ]);
    expect(passes[1]!.label).toBe('"http://acme.com" -> "https://x.test" (host boundary)');
  });

  it('plain pairs stay one literal pass each, in order (chained replacements still work)', () => {
    const pairs = [
      { from: 'http://a.test', to: 'https://b.test' },
      { from: 'https://b.test', to: 'https://c.test' },
    ];
    expect(wpSearchReplacePasses(pairs).map((p) => [p.search, p.replace, p.regex])).toEqual([
      ['http://a.test', 'https://b.test', false],
      ['https://b.test', 'https://c.test', false],
    ]);
    expect(applyPairs('http://a.test/x', pairs)).toBe('https://c.test/x');
  });

  it('a boundary pair never re-matches what an earlier pair of its run wrote', () => {
    const swap: SearchReplacePair[] = [
      { from: '//a.test', to: '//b.test', boundary: 'host' },
      { from: '//b.test', to: '//a.test', boundary: 'host' },
    ];
    expect(applyPairs('//a.test/1 //b.test/2', swap)).toBe('//b.test/1 //a.test/2');
  });

  it('escapes regex syntax in the source and keeps the run order', () => {
    const pairs: SearchReplacePair[] = [{ from: '//a+b.test/(x)$', to: '//z.test', boundary: 'host' }];
    expect(applyPairs('//a+b.test/(x)$/y //a+bxtest/(x)$ //aab.test/(x)$', pairs)).toBe('//z.test/y //a+bxtest/(x)$ //aab.test/(x)$');
    expect(() => wpSearchReplacePasses([{ from: '//a\u0001b', to: '//c', boundary: 'host' }])).toThrow(/Control character/);
  });
});

/**
 * Host-boundary scenarios: [input, expected]. Look-alikes expect their input back.
 * D = acme.ddev.site:8443 (DDEV router on 8443).
 */
const D = 'acme.ddev.site:8443';
const SCENARIOS: Array<{ name: string; pairs: SearchReplacePair[]; cases: Array<[string, string]> }> = [
  {
    name: 'pull https://acme.com → DDEV',
    pairs: buildSearchReplacePairs({ home: 'https://acme.com' }, { home: `https://${D}` }),
    cases: [
      ['https://acme.com', `https://${D}`],
      ['http://acme.com/about/', `https://${D}/about/`],
      ['//acme.com/cdn.js', `//${D}/cdn.js`],
      ['https://acme.com?p=1 https://acme.com/?p=2 https://acme.com#top', `https://${D}?p=1 https://${D}/?p=2 https://${D}#top`],
      ['<a href="https://acme.com">x</a><img src=\'//acme.com/a.png\'>', `<a href="https://${D}">x</a><img src='//${D}/a.png'>`],
      ['Visit https://acme.com. Or http://acme.com, or (//acme.com)', `Visit https://${D}. Or https://${D}, or (//${D})`],
      ['{"u":"https:\\/\\/acme.com\\/x","v":"http:\\/\\/acme.com","w":"\\/\\/acme.com"}', `{"u":"https:\\/\\/${D}\\/x","v":"https:\\/\\/${D}","w":"\\/\\/${D}"}`],
      ['https%3A%2F%2Facme.com%2Fpage u=http%3A%2F%2Facme.com&x', 'https%3A%2F%2Facme.ddev.site%3A8443%2Fpage u=https%3A%2F%2Facme.ddev.site%3A8443&x'],
      ['https://acme.community/x', 'https://acme.community/x'],
      ['https://acme.com.au/x http://acme.com.au', 'https://acme.com.au/x http://acme.com.au'],
      ['http://acme.com-staging.example/y https://acme.com_old/x', 'http://acme.com-staging.example/y https://acme.com_old/x'],
      ['https://sub.acme.com/x //www.acme.com', 'https://sub.acme.com/x //www.acme.com'],
      ['{"u":"https:\\/\\/acme.community","v":"http:\\/\\/acme.com.au\\/x"}', '{"u":"https:\\/\\/acme.community","v":"http:\\/\\/acme.com.au\\/x"}'],
      ['https%3A%2F%2Facme.community%2F %2F%2Facme.com.au', 'https%3A%2F%2Facme.community%2F %2F%2Facme.com.au'],
      ['mailto:admin@acme.com acme.com', 'mailto:admin@acme.com acme.com'],
      ['https://acme.com/a https://acme.community/b //acme.com.au //acme.com', `https://${D}/a https://acme.community/b //acme.com.au //${D}`],
    ],
  },
  {
    name: 'source URL with a port (test remotes)',
    pairs: buildSearchReplacePairs({ home: 'http://localhost:8081' }, { home: 'http://localhost:8083' }),
    cases: [
      ['http://localhost:8081 https://localhost:8081/wp-admin/', 'http://localhost:8083 http://localhost:8083/wp-admin/'],
      ['http:\\/\\/localhost:8081\\/x http%3A%2F%2Flocalhost%3A8081%2F', 'http:\\/\\/localhost:8083\\/x http%3A%2F%2Flocalhost%3A8083%2F'],
      ['http://localhost:80812/x //localhost:8081.nip.io/x', 'http://localhost:80812/x //localhost:8081.nip.io/x'],
      ['http://localhost:8081-old/x http%3A%2F%2Flocalhost%3A80810', 'http://localhost:8081-old/x http%3A%2F%2Flocalhost%3A80810'],
    ],
  },
  {
    name: 'destination contains the source (two phases), port after the host',
    pairs: buildSearchReplacePairs({ home: 'https://acme.com' }, { home: 'https://acme.com.ddev.site' }),
    cases: [
      ['https://acme.com/a http://acme.com/b //acme.com/c', 'https://acme.com.ddev.site/a https://acme.com.ddev.site/b //acme.com.ddev.site/c'],
      ['//acme.com:8443/x https://acme.com:8080', '//acme.com.ddev.site:8443/x https://acme.com.ddev.site:8080'],
      ['https://acme.com.ddev.site/already https://acme.community', 'https://acme.com.ddev.site/already https://acme.community'],
    ],
  },
  {
    name: 'siteurl in a subdirectory',
    pairs: buildSearchReplacePairs({ home: 'https://acme.com', siteUrl: 'https://acme.com/wp' }, { home: 'http://acme.local', siteUrl: 'http://acme.local/core' }),
    cases: [
      ['https://acme.com/wp/wp-admin/ https://acme.com/wp', 'http://acme.local/core/wp-admin/ http://acme.local/core'],
      ['https://acme.com/wp-json/ https://acme.com/wp.php', 'http://acme.local/wp-json/ http://acme.local/wp.php'],
      ['{"a":"https:\\/\\/acme.com\\/wp\\/x"}', '{"a":"http:\\/\\/acme.local\\/core\\/x"}'],
      ['https://acme.community/wp', 'https://acme.community/wp'],
    ],
  },
  {
    name: 'Local adoption (localUrlReplacements)',
    pairs: localUrlReplacements('acme.local', `https://${D}`),
    cases: [
      ['http://acme.local/x https://acme.local //acme.local/y', `https://${D}/x https://${D} //${D}/y`],
      ['{"u":"http:\\/\\/acme.local\\/z","v":"\\/\\/acme.local"}', `{"u":"https:\\/\\/${D}\\/z","v":"\\/\\/${D}"}`],
      ['http://acme.localhost/x http://acme.local.test/x https://sub.acme.local/x', 'http://acme.localhost/x http://acme.local.test/x https://sub.acme.local/x'],
    ],
  },
  {
    name: 'router port change (routerPortChangeReplacements)',
    pairs: routerPortChangeReplacements(8443, 443, 'acme'),
    cases: [
      [`https://${D}/x {"u":"https:\\/\\/${D}"}`, 'https://acme.ddev.site/x {"u":"https:\\/\\/acme.ddev.site"}'],
      ['https://acme.ddev.site:84430/x', 'https://acme.ddev.site:84430/x'],
    ],
  },
];

describe('host-boundary replacements (look-alike hosts are never touched)', () => {
  it('every URL pair is a host-boundary pair; ABSPATH pairs stay plain', () => {
    const pairs = buildSearchReplacePairs(
      { home: 'https://acme.com', absPath: '/nas/content/live/acme' },
      { home: `https://${D}`, absPath: '/var/www/html' },
    );
    expect(pairs.filter((p) => p.boundary === 'host').map((p) => p.from)).toEqual([
      'http://acme.com',
      'http:\\/\\/acme.com',
      'http%3A%2F%2Facme.com',
      '//acme.com',
      '\\/\\/acme.com',
      '%2F%2Facme.com',
    ]);
    expect(pairs.filter((p) => !p.boundary)).toEqual([
      { from: '/nas/content/live/acme', to: '/var/www/html' },
      { from: '\\/nas\\/content\\/live\\/acme', to: '\\/var\\/www\\/html' },
    ]);
    expect(localUrlReplacements('acme.local', `https://${D}`).every((p) => p.boundary === 'host')).toBe(true);
  });

  for (const s of SCENARIOS) {
    it(s.name, () => {
      for (const [input, expected] of s.cases) expect(applyPairs(input, s.pairs), input).toBe(expected);
    });
  }
});

/**
 * The same passes through PHP the way WP-CLI's SearchReplacer runs them: one pass at a time over every
 * value, unserializing PHP-serialized strings, preg_replace with the chr(1) delimiter for --regex passes,
 * str_replace otherwise, then serialize again.
 */
const PHP_WP_CLI = `
$in = json_decode(stream_get_contents(STDIN), true);
$d = chr(1);
$run = function ($data, $p) use (&$run, $d) {
  if (is_array($data)) {
    foreach ($data as $k => $v) $data[$k] = $run($v, $p);
    return $data;
  }
  $u = @unserialize($data);
  if ($u !== false) return serialize($run($u, $p));
  if (!$p['regex']) return str_replace($p['search'], $p['replace'], $data);
  $r = preg_replace($d . $p['search'] . $d, $p['replace'], $data, -1);
  if ($r === null || preg_last_error() !== PREG_NO_ERROR) throw new Exception('PCRE error on ' . $p['search']);
  return $r;
};
foreach ($in['passes'] as $p) {
  if ($p['regex'] && @preg_match($d . $p['search'] . $d, '') === false) throw new Exception('invalid regex ' . $p['search']);
}
$values = $in['values'];
$blob = serialize(['nested' => ['values' => $values]]);
foreach ($in['passes'] as $p) {
  $values = $run($values, $p);
  $blob = $run($blob, $p);
}
echo json_encode(['values' => $values, 'unserialized' => unserialize($blob)]);
`;
const HAS_PHP = spawnSync('php', ['-v'], { stdio: 'ignore' }).status === 0;

function runPhp(passes: WpSearchReplacePass[], values: string[]): { values: string[]; unserialized: { nested: { values: string[] } } | false } {
  const r = spawnSync('php', ['-r', PHP_WP_CLI], { input: JSON.stringify({ passes, values }), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`php failed: ${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout) as ReturnType<typeof runPhp>;
}

describe.skipIf(!HAS_PHP)('PHP check: the generated passes behave the same under preg_replace / str_replace', () => {
  for (const s of SCENARIOS) {
    it(s.name, () => {
      const inputs = s.cases.map(([input]) => input);
      const expected = s.cases.map(([, out]) => out);
      const out = runPhp(wpSearchReplacePasses(s.pairs), inputs);
      expect(out.values).toEqual(expected);
      // serialized data: still unserializes (lengths recomputed) and carries the same replacements
      expect(out.unserialized).toEqual({ nested: { values: expected } });
      expect(inputs.map((i) => applyPairs(i, s.pairs))).toEqual(out.values);
    });
  }
});

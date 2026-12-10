/*
 * The DB bridge's site check (contract sync-public-url-alias): the home URL the bridge found vs the
 * environment's public URL. `host` vs `www.` + `host` is the same site; anything else is a mismatch.
 */
import { describe, expect, it } from 'vitest';
import { ftpHomeHostBlocker, sftpHomeHostBlocker } from '../src/index.js';
import type { FtpHost, SftpHost } from '../src/index.js';
import { bridgeHomeHostBlocker, bridgeSiteCheck, publicUrlRelation } from '../src/transports/shared/remote-checks.js';

const LABEL = 'sftp://u@files.example.com/public_html';

describe('publicUrlRelation (the www alias rule)', () => {
  it('apex <-> www, both ways, case-insensitive', () => {
    expect(publicUrlRelation('https://example.com', 'https://www.example.com')).toBe('www-alias');
    expect(publicUrlRelation('https://www.example.com', 'https://example.com')).toBe('www-alias');
    expect(publicUrlRelation('https://WWW.Example.com/', 'https://example.COM')).toBe('www-alias');
    expect(publicUrlRelation('https://example.com/blog', 'https://www.example.com/blog/')).toBe('www-alias');
    expect(publicUrlRelation('http://localhost:8082', 'http://www.localhost:8082')).toBe('www-alias');
  });

  it('same host (and port) is the same site, whatever the case or the scheme', () => {
    expect(publicUrlRelation('https://example.com/', 'https://EXAMPLE.com')).toBe('same');
    expect(publicUrlRelation('https://www.example.com', 'http://www.example.com')).toBe('same');
  });

  it('a scheme difference alone does not break the alias', () => {
    expect(publicUrlRelation('https://example.com', 'http://www.example.com')).toBe('www-alias');
    expect(publicUrlRelation('http://www.example.com', 'https://example.com')).toBe('www-alias');
  });

  it('another subdomain is a mismatch', () => {
    expect(publicUrlRelation('https://staging.example.com', 'https://example.com')).toBe('mismatch');
    expect(publicUrlRelation('https://shop.example.com', 'https://www.example.com')).toBe('mismatch');
    expect(publicUrlRelation('https://www2.example.com', 'https://example.com')).toBe('mismatch');
    expect(publicUrlRelation('https://www.www.example.com', 'https://example.com')).toBe('mismatch');
    expect(publicUrlRelation('https://www.staging.example.com', 'https://www.example.com')).toBe('mismatch');
  });

  it('another domain is a mismatch', () => {
    expect(publicUrlRelation('https://example.com', 'https://www.example.org')).toBe('mismatch');
    expect(publicUrlRelation('https://example.com', 'https://wwwexample.com')).toBe('mismatch');
    expect(publicUrlRelation('https://www.example.com', 'https://other.example')).toBe('mismatch');
  });

  it('a port difference is a mismatch', () => {
    expect(publicUrlRelation('http://localhost:8082', 'http://www.localhost:8083')).toBe('mismatch');
    expect(publicUrlRelation('https://example.com:8443', 'https://www.example.com')).toBe('mismatch');
    expect(publicUrlRelation('https://www.example.com', 'https://example.com:8443')).toBe('mismatch');
  });

  it('an invalid URL is a mismatch', () => {
    expect(publicUrlRelation('https://example.com', 'not a url')).toBe('mismatch');
  });
});

describe('bridgeSiteCheck', () => {
  it('www alias: the detected URL is the home origin; the bridge keeps the public URL path on the home host', () => {
    const c = bridgeSiteCheck(LABEL, 'https://example.com/blog', 'https://www.example.com/blog/');
    expect(c).toMatchObject({ relation: 'www-alias', detectedUrl: 'https://www.example.com', bridgeUrl: 'https://www.example.com/blog' });
    expect(c.relation === 'www-alias' && c.message).toMatch(/home URL on www\.example\.com .* public URL is on example\.com/);
    expect(bridgeSiteCheck(LABEL, 'https://www.example.com', 'https://example.com')).toMatchObject({
      relation: 'www-alias',
      detectedUrl: 'https://example.com',
      bridgeUrl: 'https://example.com',
    });
    expect(bridgeSiteCheck(LABEL, 'http://www.localhost:8082', 'http://localhost:8082')).toMatchObject({ bridgeUrl: 'http://localhost:8082' });
  });

  it('www alias across schemes: bridge and detected URL in https when either URL is https, never downgraded', () => {
    expect(bridgeSiteCheck(LABEL, 'https://example.com', 'http://www.example.com')).toMatchObject({
      relation: 'www-alias',
      detectedUrl: 'https://www.example.com',
      bridgeUrl: 'https://www.example.com',
    });
    expect(bridgeSiteCheck(LABEL, 'http://example.com', 'https://www.example.com')).toMatchObject({
      relation: 'www-alias',
      detectedUrl: 'https://www.example.com',
      bridgeUrl: 'https://www.example.com',
    });
    // both http: stays http (port kept, no path)
    expect(bridgeSiteCheck(LABEL, 'http://example.com', 'http://www.example.com/blog')).toMatchObject({
      relation: 'www-alias',
      detectedUrl: 'http://www.example.com',
      bridgeUrl: 'http://www.example.com',
    });
    expect(bridgeSiteCheck(LABEL, 'https://example.com:8443/', 'http://www.example.com:8443/x')).toMatchObject({
      detectedUrl: 'https://www.example.com:8443',
      bridgeUrl: 'https://www.example.com:8443',
    });
  });

  it('mismatch: the detected URL follows the same scheme rule', () => {
    expect(bridgeSiteCheck(LABEL, 'https://staging.example.com', 'http://example.com/sub')).toMatchObject({ relation: 'mismatch', detectedUrl: 'https://example.com' });
    expect(bridgeSiteCheck(LABEL, 'http://staging.example.com', 'https://example.com')).toMatchObject({ relation: 'mismatch', detectedUrl: 'https://example.com' });
    expect(bridgeSiteCheck(LABEL, 'http://staging.example.com', 'http://example.com/sub')).toMatchObject({ relation: 'mismatch', detectedUrl: 'http://example.com' });
    expect(bridgeSiteCheck(LABEL, 'not a url', 'http://example.com')).toMatchObject({ relation: 'mismatch', detectedUrl: 'http://example.com' });
  });

  it('mismatch: the blocker text (unchanged wording) and the home origin', () => {
    const c = bridgeSiteCheck(LABEL, 'https://staging.example.com', 'https://example.com/sub');
    expect(c).toMatchObject({ relation: 'mismatch', detectedUrl: 'https://example.com' });
    expect(c.relation === 'mismatch' && c.message).toBe(
      `The WordPress found at ${LABEL} has its home URL on example.com, but this environment's public URL is on staging.example.com. ` +
        'The DB bridge may be reading the database of another site or environment (wp-config.php shared by several environments, wrong remote root or public URL): fix the environment settings so both point at the same site',
    );
    const port = bridgeSiteCheck(LABEL, 'http://localhost:8083', 'http://www.localhost:8082');
    expect(port).toMatchObject({ relation: 'mismatch', detectedUrl: 'http://www.localhost:8082' });
  });

  it('mismatch: files-worded texts for a files-only plan, push and pull (never the DB bridge wording)', () => {
    const c = bridgeSiteCheck(LABEL, 'https://staging.example.com', 'https://example.com/sub');
    if (c.relation !== 'mismatch') throw new Error('expected a mismatch');
    expect(c.filesPushMessage).toBe(
      `The WordPress found at ${LABEL} has its home URL on example.com, but this environment's public URL is on staging.example.com: ` +
        'files will be written (and deleted, if the plan deletes) in that WordPress root, which may belong to another site or environment ' +
        '(wrong remote root or public URL). Check that the remote root and the public URL point at the same site',
    );
    expect(c.filesPullMessage).toMatch(/public URL is on staging\.example\.com: the files come from that WordPress root, which may belong to another site/);
    for (const m of [c.filesPushMessage, c.filesPullMessage]) expect(m).not.toMatch(/DB bridge|database/);
  });

  it('an invalid home URL: mismatch without a detected URL', () => {
    const c = bridgeSiteCheck(LABEL, 'https://example.com', 'nope');
    expect(c.relation).toBe('mismatch');
    expect(c).not.toHaveProperty('detectedUrl');
    expect(c.relation === 'mismatch' && c.message).toMatch(/not a valid URL/);
    expect(c.relation === 'mismatch' && c.filesPushMessage).toMatch(/not a valid URL: cannot check that the files go to the site of this environment's public URL/);
    expect(c.relation === 'mismatch' && c.filesPullMessage).toMatch(/not a valid URL: cannot check that the files come from the site of this environment's public URL/);
  });

  it('same site: nothing to report', () => {
    expect(bridgeSiteCheck(LABEL, 'https://example.com/', 'https://EXAMPLE.com')).toEqual({ relation: 'same' });
  });

  it('the blocker helpers return nothing for a www alias and the same text for a mismatch', () => {
    expect(bridgeHomeHostBlocker(LABEL, 'https://example.com', 'https://www.example.com')).toBeUndefined();
    expect(bridgeHomeHostBlocker(LABEL, 'https://staging.example.com', 'https://example.com')).toMatch(
      /has its home URL on example\.com, but this environment's public URL is on staging\.example\.com\.\s/,
    );
    const sftp: SftpHost = { type: 'sftp', host: 'files.example.com', user: 'u', root: '/public_html', secretRef: 'keychain:x', publicUrl: 'https://example.com' };
    const ftp: FtpHost = { type: 'ftp', host: 'files.example.com', user: 'u', root: '/public_html', secretRef: 'keychain:x', publicUrl: 'https://www.example.com' };
    expect(sftpHomeHostBlocker(sftp, 'https://www.example.com')).toBeUndefined();
    expect(ftpHomeHostBlocker(ftp, 'https://example.com')).toBeUndefined();
    expect(sftpHomeHostBlocker(sftp, 'https://shop.example.com')).toMatch(/home URL on shop\.example\.com/);
    expect(ftpHomeHostBlocker(ftp, 'https://example.org')).toMatch(/home URL on example\.org/);
  });
});

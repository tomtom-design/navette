/*
 * FTP listings: MLSD facts, Unix-style and DOS/IIS-style LIST lines (strict: an unreadable line fails the
 * listing).
 */
import { describe, expect, it } from 'vitest';
import { formatFtpTimeval, parseDosListLine, parseFtpListing, parseFtpTimeval, parseMlsdLine, parseUnixListLine } from '../src/index.js';

const utc = (...a: [number, number, number, number?, number?, number?]): number => Date.UTC(a[0], a[1] - 1, a[2], a[3] ?? 0, a[4] ?? 0, a[5] ?? 0) / 1000;

describe('time values', () => {
  it('parse and format YYYYMMDDHHMMSS (UTC), fractions ignored', () => {
    expect(parseFtpTimeval('20261208143005')).toBe(utc(2026, 12, 8, 14, 30, 5));
    expect(parseFtpTimeval('20261208143005.123')).toBe(utc(2026, 12, 8, 14, 30, 5));
    expect(parseFtpTimeval(' 20261208143005 ')).toBe(utc(2026, 12, 8, 14, 30, 5));
    expect(parseFtpTimeval('2026120814300')).toBeUndefined();
    expect(parseFtpTimeval('20261308143005')).toBeUndefined();
    expect(formatFtpTimeval(utc(2026, 1, 2, 3, 4, 5))).toBe('20260102030405');
    expect(parseFtpTimeval(formatFtpTimeval(1_600_000_123))).toBe(1_600_000_123);
  });
});

describe('MLSD', () => {
  it('files, directories, symlinks, unix.mode; cdir/pdir skipped', () => {
    expect(parseMlsdLine('type=file;size=1234;modify=20261208143005;unix.mode=0644; index.php')).toEqual({
      name: 'index.php',
      kind: 'file',
      size: 1234,
      mtime: utc(2026, 12, 8, 14, 30, 5),
      precise: true,
      mode: 0o644,
    });
    expect(parseMlsdLine('Type=dir;Modify=20261208143005;Perm=flcdmpe; wp-content')).toMatchObject({ name: 'wp-content', kind: 'dir', size: 0 });
    expect(parseMlsdLine('type=OS.unix=slink:/var/www/shared;modify=20261208143005; shared')).toMatchObject({ name: 'shared', kind: 'symlink', target: '/var/www/shared' });
    expect(parseMlsdLine('type=cdir;modify=20261208143005; .')).toBeUndefined();
    expect(parseMlsdLine('type=pdir;modify=20261208143005; ..')).toBeUndefined();
    expect(parseMlsdLine('type=file;size=1;modify=20261208143005; name with spaces.txt')).toMatchObject({ name: 'name with spaces.txt' });
    expect(parseMlsdLine('-rw-r--r-- 1 u g 5 Dec 08 14:30 index.php')).toBeNull();
  });

  it('a whole listing; a bad line fails it (FTP_LIST_UNSUPPORTED)', () => {
    const text = 'type=cdir;modify=20261208143005; .\r\ntype=file;size=3;modify=20261208143005; a.txt\r\n\r\ntype=dir;modify=20261208143005; b\r\n';
    expect(parseFtpListing(text, 'mlsd').map((e) => [e.name, e.kind])).toEqual([
      ['a.txt', 'file'],
      ['b', 'dir'],
    ]);
    expect(() => parseFtpListing(`${text}garbage\r\n`, 'mlsd', { where: '/x' })).toThrow(expect.objectContaining({ code: 'FTP_LIST_UNSUPPORTED', message: expect.stringContaining('/x') }));
  });
});

describe('LIST (Unix style)', () => {
  const now = new Date(Date.UTC(2026, 11, 8, 12, 0, 0));

  it('recent files to the minute, old files to the day', () => {
    expect(parseUnixListLine('-rw-r--r--    1 1000     1000         1234 Dec 08 11:58 index.php', now)).toEqual({
      name: 'index.php',
      kind: 'file',
      size: 1234,
      mtime: utc(2026, 12, 8, 11, 58),
      precise: false,
      mode: 0o644,
    });
    expect(parseUnixListLine('-rw-r--r--    1 owner    group          10 Mar  3  2024 old.txt', now)).toMatchObject({ mtime: utc(2024, 3, 3) });
    // "Dec 20 10:00" seen on Dec 8 is last year's
    expect(parseUnixListLine('-rw-r--r--    1 o g 1 Dec 20 10:00 future.txt', now)).toMatchObject({ mtime: utc(2025, 12, 20, 10, 0) });
  });

  it('directories, symlinks, special bits, devices; . and .. skipped; names with spaces', () => {
    expect(parseUnixListLine('drwxr-xr-x    2 o g 4096 Dec 08 11:00 wp-content', now)).toMatchObject({ name: 'wp-content', kind: 'dir', size: 0, mode: 0o755 });
    expect(parseUnixListLine('lrwxrwxrwx    1 o g   15 Dec 08 11:00 current -> releases/42', now)).toMatchObject({ name: 'current', kind: 'symlink', target: 'releases/42' });
    expect(parseUnixListLine('drwxrwsr-t    2 o g 4096 Dec 08 11:00 shared', now)).toMatchObject({ mode: 0o3775 });
    expect(parseUnixListLine('-rwsr-Sr-T    1 o g 1 Dec 08 11:00 odd', now)).toMatchObject({ mode: 0o7744 });
    expect(parseUnixListLine('crw-rw-rw-    1 o g 1, 3 Dec 08 11:00 null', now)).toMatchObject({ kind: 'other', size: 0 });
    expect(parseUnixListLine('drwxr-xr-x    2 o g 4096 Dec 08 11:00 .', now)).toBeUndefined();
    expect(parseUnixListLine('drwxr-xr-x    2 o g 4096 Dec 08 11:00 ..', now)).toBeUndefined();
    expect(parseUnixListLine('-rw-r--r--    1 o g 7 Dec 08 11:00 my file.txt', now)).toMatchObject({ name: 'my file.txt', size: 7 });
    expect(parseUnixListLine('12-08-26  11:00AM       <DIR>          wp-content', now)).toBeNull();
  });

  it('a whole listing (total line skipped); a line in no known format fails it', () => {
    const text = 'total 8\r\ndrwxr-xr-x 2 o g 4096 Dec 08 11:00 .\r\n-rw-r--r-- 1 o g 5 Dec 08 11:00 a.txt\r\n';
    expect(parseFtpListing(text, 'list', { now }).map((e) => e.name)).toEqual(['a.txt']);
    expect(() => parseFtpListing('12-08-26  11:00XM       <DIR>          wp-content\r\n', 'list')).toThrow(expect.objectContaining({ code: 'FTP_LIST_UNSUPPORTED' }));
  });
});

describe('DOS/IIS-style LIST lines (MM-DD-YY[YY], 12 or 24 hour clock, read as UTC)', () => {
  const now = new Date(Date.UTC(2026, 11, 10, 12, 0, 0));
  it('directories and files, 2-digit and 4-digit years, AM/PM and 24h times', () => {
    expect(parseDosListLine('12-09-26  03:15PM       <DIR>          wp-content')).toStrictEqual({ name: 'wp-content', kind: 'dir', size: 0, mtime: utc(2026, 12, 9, 15, 15), precise: false });
    expect(parseDosListLine('12-09-26  03:15PM              1234 wp-config.php')).toStrictEqual({
      name: 'wp-config.php',
      kind: 'file',
      size: 1234,
      mtime: utc(2026, 12, 9, 15, 15),
      precise: false,
    });
    expect(parseDosListLine('12-09-2026  03:15PM       <DIR>          wp-includes')).toMatchObject({ name: 'wp-includes', kind: 'dir', mtime: utc(2026, 12, 9, 15, 15) });
    expect(parseDosListLine('12-09-26  15:15       <DIR>          web')).toMatchObject({ name: 'web', kind: 'dir', mtime: utc(2026, 12, 9, 15, 15) });
    expect(parseDosListLine('07-04-2026  09:05              42 index.php')).toMatchObject({ kind: 'file', size: 42, mtime: utc(2026, 7, 4, 9, 5) });
    expect(parseDosListLine('01-02-99  12:05AM                10 old.txt')).toMatchObject({ mtime: utc(1999, 1, 2, 0, 5) });
    expect(parseDosListLine('01-02-26  12:30PM                10 noon.txt')).toMatchObject({ mtime: utc(2026, 1, 2, 12, 30) });
    expect(parseDosListLine('01-02-26  11:59 pm                10 late.txt')).toMatchObject({ mtime: utc(2026, 1, 2, 23, 59) });
  });

  it('names with spaces kept; . and .. skipped; impossible dates and other formats are not DOS lines', () => {
    expect(parseDosListLine('12-09-26  03:15PM                 7 my file.txt')).toMatchObject({ name: 'my file.txt', size: 7 });
    expect(parseDosListLine('12-09-26  03:15PM       <DIR>          .')).toBeUndefined();
    expect(parseDosListLine('12-09-26  03:15PM       <DIR>          ..')).toBeUndefined();
    for (const bad of [
      '13-09-26  03:15PM       <DIR>          month13',
      '12-32-26  03:15PM       <DIR>          day32',
      '12-09-26  25:15       <DIR>          hour25',
      '12-09-26  13:15PM       <DIR>          pm13',
      '12-09-26  03:60PM       <DIR>          minute60',
      '12-09-26  03:15PM       <JUNK>         odd',
      '12-09-26  03:15PM                 7',
      'drwxr-xr-x    2 o g 4096 Dec 08 11:00 wp-content',
    ]) {
      expect(parseDosListLine(bad), bad).toBeNull();
    }
    expect(parseUnixListLine('12-08-26  11:00AM       <DIR>          wp-content', now)).toBeNull();
  });

  it('a whole IIS listing is read through parseFtpListing (format list)', () => {
    const text = ['12-09-26  03:15PM       <DIR>          wp-admin', '12-09-26  03:15PM       <DIR>          wp-content', '12-09-26  03:16PM              3311 wp-config.php', ''].join('\r\n');
    expect(parseFtpListing(text, 'list', { now })).toEqual([
      { name: 'wp-admin', kind: 'dir', size: 0, mtime: utc(2026, 12, 9, 15, 15), precise: false },
      { name: 'wp-content', kind: 'dir', size: 0, mtime: utc(2026, 12, 9, 15, 15), precise: false },
      { name: 'wp-config.php', kind: 'file', size: 3311, mtime: utc(2026, 12, 9, 15, 16), precise: false },
    ]);
  });
});

/*
 * Hand-made tar(.gz) archives for tests: any member name, type and link target, including what a
 * well-behaved `tar` would never write (absolute paths, `..`, links out of the tree, devices).
 */
import { gzipSync } from 'node:zlib';

export interface TarSpec {
  name: string;
  /** ustar typeflag: '0' file (default), '1' hard link, '2' symlink, '3' char device, '5' folder, 'x' pax header, 'L' GNU long name. */
  type?: string;
  data?: string | Buffer;
  linkname?: string;
  /** ustar prefix field (joined with `name` by readers). */
  prefix?: string;
  /** Write the size in base-256 (binary) instead of octal. */
  base256Size?: boolean;
  /** Corrupt the header checksum. */
  badChecksum?: boolean;
}

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, '0') + '\0';
}

function header(spec: TarSpec, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(spec.name, 0, 100, 'utf8');
  h.write(octal(spec.type === '5' ? 0o755 : 0o644, 8), 100, 'ascii');
  h.write(octal(0, 8), 108, 'ascii');
  h.write(octal(0, 8), 116, 'ascii');
  if (spec.base256Size) {
    h[124] = 0x80;
    h.writeUInt32BE(size, 132);
  } else {
    h.write(octal(size, 12), 124, 'ascii');
  }
  h.write(octal(Math.floor(Date.UTC(2026, 11, 1) / 1000), 12), 136, 'ascii');
  h.write((spec.type ?? '0').slice(0, 1), 156, 'ascii');
  if (spec.linkname) h.write(spec.linkname, 157, 100, 'utf8');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  if (spec.prefix) h.write(spec.prefix, 345, 155, 'utf8');
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  if (spec.badChecksum) sum += 1;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return h;
}

/** A tar stream (ends with two zero blocks). */
export function tarBuffer(specs: TarSpec[]): Buffer {
  const parts: Buffer[] = [];
  for (const s of specs) {
    const data = s.data === undefined ? Buffer.alloc(0) : Buffer.isBuffer(s.data) ? s.data : Buffer.from(s.data, 'utf8');
    parts.push(header(s, data.length));
    if (data.length > 0) {
      parts.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad));
    }
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function tarGz(specs: TarSpec[]): Buffer {
  return gzipSync(tarBuffer(specs));
}

/** One pax extended-header record: `<len> <key>=<value>\n`, `len` counting itself. */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}

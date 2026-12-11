/*
 * The tar.gz archives of the backups folder (T133): list their members in Node (no `tar -t` output to
 * parse), check every member before anything is written, extract with the system `tar` (the tool that
 * wrote them), and write new ones.
 */
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { NavetteError } from '../errors.js';
import type { JobContext } from '../jobs/index.js';
import { exec, ExecError } from '../util/exec.js';

export interface TarMember {
  /** As stored (pax `path`, GNU long name and ustar prefix applied); folders usually end with `/`. */
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'hardlink' | 'other';
  /** Symlink target, or the archive member a hard link points to. */
  linkname?: string;
  size: number;
}

export interface ArchiveProblem {
  name: string;
  reason: string;
}

const BLOCK = 512;

function cString(buf: Buffer, start: number, len: number): string {
  const field = buf.subarray(start, start + len);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
}

/** An octal number field (NUL/space padded), or base-256 when the high bit of its first byte is set. */
function numberField(buf: Buffer, start: number, len: number): number {
  const field = buf.subarray(start, start + len);
  if (field[0]! & 0x80) {
    let n = field[0]! & 0x7f;
    for (let i = 1; i < field.length; i++) n = n * 256 + field[i]!;
    return n;
  }
  const text = field.toString('ascii').replace(/\0.*$/s, '').trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error(`bad number field "${text}"`);
  return parseInt(text, 8);
}

function checksumOk(h: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  return sum === numberField(h, 148, 8);
}

/** pax records `<len> <key>=<value>\n` (byte lengths); only the keys we use. */
function parsePax(data: Buffer): { path?: string; linkpath?: string; size?: number } {
  const out: { path?: string; linkpath?: string; size?: number } = {};
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space === -1) break;
    const len = parseInt(data.subarray(pos, space).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > data.length) throw new Error('bad pax header');
    const record = data.subarray(space + 1, pos + len - 1);
    const eq = record.indexOf(0x3d);
    if (eq !== -1) {
      const key = record.subarray(0, eq).toString('utf8');
      const value = record.subarray(eq + 1);
      if (key === 'path') out.path = value.toString('utf8');
      else if (key === 'linkpath') out.linkpath = value.toString('utf8');
      else if (key === 'size') out.size = Number(value.toString('ascii'));
    }
    pos += len;
  }
  return out;
}

function memberType(flag: string, name: string): TarMember['type'] {
  switch (flag) {
    case '0':
    case '\0':
    case '7':
      return name.endsWith('/') ? 'dir' : 'file';
    case '1':
      return 'hardlink';
    case '2':
      return 'symlink';
    case '5':
      return 'dir';
    default:
      return 'other';
  }
}

/**
 * Every member of a tar.gz, in archive order, read in Node (streamed: file data is skipped, never
 * held). Understands ustar (prefix), pax (`path`, `linkpath`, `size`) and GNU long names. Throws on
 * what is not a tar.gz, a bad header checksum or a truncated archive.
 */
export async function readTarGzMembers(file: string): Promise<TarMember[]> {
  const members: TarMember[] = [];
  let buf: Buffer = Buffer.alloc(0);
  /** Data bytes (with padding) still to skip, or to collect for a pax / GNU long-name header. */
  let skip = 0;
  let collect: { kind: 'pax' | 'global' | 'longname' | 'longlink'; size: number; padded: number } | undefined;
  let next: { path?: string; linkpath?: string; size?: number } = {};
  let ended = false;

  const source = createReadStream(file);
  const stream = source.pipe(createGunzip());
  // pipe() does not forward a read error (a missing file): end the iteration with it.
  source.on('error', (err) => stream.destroy(err));
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let off = 0;
      while (!ended) {
        if (skip > 0) {
          const n = Math.min(skip, buf.length - off);
          skip -= n;
          off += n;
          if (skip > 0) break;
          continue;
        }
        if (collect) {
          if (buf.length - off < collect.padded) break;
          const data = buf.subarray(off, off + collect.size);
          off += collect.padded;
          if (collect.kind === 'pax') next = { ...next, ...parsePax(data) };
          else if (collect.kind === 'longname') next.path = cString(data, 0, data.length);
          else if (collect.kind === 'longlink') next.linkpath = cString(data, 0, data.length);
          collect = undefined;
          continue;
        }
        if (buf.length - off < BLOCK) break;
        const h = buf.subarray(off, off + BLOCK);
        off += BLOCK;
        if (h.every((b) => b === 0)) {
          ended = true;
          break;
        }
        if (!checksumOk(h)) throw new Error('bad header checksum: not a tar archive, or a corrupt one');
        const flag = String.fromCharCode(h[156]!);
        const headerSize = numberField(h, 124, 12);
        const padded = Math.ceil(headerSize / BLOCK) * BLOCK;
        if (flag === 'x' || flag === 'g' || flag === 'L' || flag === 'K') {
          if (headerSize > 16 * 1024 * 1024) throw new Error('oversized extended header');
          const kind = flag === 'x' ? 'pax' : flag === 'g' ? 'global' : flag === 'L' ? 'longname' : 'longlink';
          collect = { kind, size: headerSize, padded };
          continue;
        }
        let name = cString(h, 0, 100);
        const ustar = h.subarray(257, 262).toString('ascii') === 'ustar';
        const prefix = ustar ? cString(h, 345, 155) : '';
        if (prefix) name = `${prefix}/${name}`;
        if (next.path !== undefined) name = next.path;
        const link = next.linkpath ?? cString(h, 157, 100);
        const size = next.size ?? headerSize;
        const type = memberType(flag, name);
        members.push({ name, type, ...(type === 'symlink' || type === 'hardlink' ? { linkname: link } : {}), size });
        next = {};
        // Links, folders and devices carry no data whatever their size field says (pax size included).
        skip = type === 'file' || type === 'other' ? Math.ceil(size / BLOCK) * BLOCK : 0;
      }
      buf = buf.subarray(off);
      if (ended) break;
    }
  } finally {
    stream.destroy();
    source.destroy();
  }
  if (!ended && (skip > 0 || collect || buf.length > 0)) throw new Error('truncated archive');
  return members;
}

/** `name` without `./` segments or a trailing `/` (the archive-relative path a member writes). */
export function memberPath(name: string): string {
  return cleanName(name);
}

function cleanName(name: string): string {
  return name
    .split('/')
    .filter((s) => s !== '' && s !== '.')
    .join('/');
}

/** macOS tar's metadata companion `dir/._name` of a member `dir/name` (applied as metadata, never written as a file). */
function isAppleDouble(name: string, names: ReadonlySet<string>): boolean {
  const base = path.posix.basename(name);
  if (!base.startsWith('._') || base.length <= 2) return false;
  return names.has(path.posix.join(path.posix.dirname(name), base.slice(2)));
}

/** The members a restore writes as files: no folders, no AppleDouble companions of a member. */
export function restorableFiles(members: readonly TarMember[]): TarMember[] {
  const names = new Set(members.map((m) => cleanName(m.name)));
  return members.filter((m) => m.type !== 'dir' && !isAppleDouble(cleanName(m.name), names));
}

/**
 * What makes members unsafe to extract under a root, from the archive alone: absolute paths, `..`
 * anywhere in a path, symbolic links to an absolute path or out of the root, hard links out of the
 * archive tree, devices / fifos, and paths that go through a symbolic link the archive itself creates.
 */
export function archiveProblems(members: readonly TarMember[]): ArchiveProblem[] {
  const problems: ArchiveProblem[] = [];
  const links = new Set(members.filter((m) => m.type === 'symlink').map((m) => cleanName(m.name)));
  for (const m of members) {
    const reason = memberProblem(m, links);
    if (reason) problems.push({ name: m.name, reason });
  }
  return problems;
}

function memberProblem(m: TarMember, links: ReadonlySet<string>): string | undefined {
  if (m.name.startsWith('/')) return 'absolute path';
  if (m.name.split('/').includes('..')) return 'path with ..';
  const clean = cleanName(m.name);
  if (clean === '' && m.type !== 'dir') return 'empty name';
  if (m.type === 'other') return 'not a file, folder or link';
  if (m.type === 'symlink') {
    const target = m.linkname ?? '';
    if (target === '') return 'symbolic link without a target';
    if (target.startsWith('/')) return `symbolic link to an absolute path (${target})`;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(clean), target));
    if (resolved === '..' || resolved.startsWith('../')) return `symbolic link out of the docroot (${target})`;
  }
  if (m.type === 'hardlink') {
    const target = m.linkname ?? '';
    if (target === '' || target.startsWith('/') || target.split('/').includes('..')) return `hard link out of the archive (${target})`;
  }
  const parts = clean.split('/');
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join('/');
    if (links.has(parent)) return `inside ${parent}, a symbolic link of the archive`;
  }
  return undefined;
}

/**
 * What makes members unsafe to extract under this root as it is now: a member whose parent folder is a
 * symbolic link on disk (the write would land wherever it points), a file member where a folder now
 * stands, or a folder member where a file (T172) or a symbolic link (T174) now stands. Read-only (lstat).
 */
export async function targetProblems(root: string, members: readonly TarMember[]): Promise<ArchiveProblem[]> {
  const problems: ArchiveProblem[] = [];
  const kinds = new Map<string, 'link' | 'dir' | 'file' | 'none'>();
  const kindOf = async (rel: string): Promise<'link' | 'dir' | 'file' | 'none'> => {
    let k = kinds.get(rel);
    if (k) return k;
    try {
      const st = await lstat(path.join(root, rel));
      k = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file';
    } catch {
      k = 'none';
    }
    kinds.set(rel, k);
    return k;
  };
  for (const m of members) {
    if (m.name.startsWith('/') || m.name.split('/').includes('..')) continue; // archiveProblems reports those
    const parts = cleanName(m.name).split('/');
    let reason: string | undefined;
    for (let i = 1; i < parts.length && !reason; i++) {
      const parent = parts.slice(0, i).join('/');
      const k = await kindOf(parent);
      if (k === 'link') reason = `${parent} is a symbolic link in the docroot: the file would be written wherever it points`;
      else if (k === 'file') reason = `${parent} is a file in the docroot, not a folder`;
      if (k === 'none') break;
    }
    if (!reason && m.type !== 'dir' && parts.join('/') !== '' && (await kindOf(parts.join('/'))) === 'dir') {
      reason = 'a folder stands there now';
    }
    // T172/T174: bsdtar replaces a file, and a symbolic link, with the folder (an empty real folder where the
    // link stood): neither is previewed nor backed up, so neither could be put back.
    if (!reason && m.type === 'dir' && parts.join('/') !== '') {
      const k = await kindOf(parts.join('/'));
      if (k === 'file') reason = 'a file stands there now, the archive has a folder';
      else if (k === 'link') reason = 'a symbolic link stands there now, the archive has a folder';
    }
    if (reason) problems.push({ name: m.name, reason });
  }
  return problems;
}

/** "a (reason); b (reason) and N more". */
export function describeProblems(problems: readonly ArchiveProblem[], max = 5): string {
  const shown = problems.slice(0, max).map((p) => `${p.name} (${p.reason})`);
  return shown.join('; ') + (problems.length > max ? ` and ${problems.length - max} more` : '');
}

const firstLine = (err: unknown): string => ((err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '').trim();

export interface ExtractOptions {
  /** Runs on the members just read, before any check or write (T174: the restore re-checks the archive it previewed); throw to refuse. */
  check?: (members: readonly TarMember[]) => void | Promise<void>;
}

/**
 * Extract a tar.gz over `root` with the system tar. Every member is checked first (`opts.check`, then
 * archiveProblems, then targetProblems against the root as it is): any problem refuses the whole archive
 * (BACKUP_ARCHIVE_UNSAFE, or what `check` throws) before a single file is written. Returns the files it
 * wrote (restorableFiles).
 */
export async function extractTarGz(archive: string, root: string, ctx: JobContext, opts: ExtractOptions = {}): Promise<TarMember[]> {
  const members = await readTarGzMembers(archive);
  await opts.check?.(members);
  const problems = [...archiveProblems(members), ...(await targetProblems(root, members))];
  if (problems.length > 0) {
    throw new NavetteError('BACKUP_ARCHIVE_UNSAFE', `${archive} cannot be extracted safely: ${describeProblems(problems)}. Nothing was written`, {
      details: { archive, problems },
    });
  }
  try {
    // No -P: tar itself also refuses absolute paths, `..` and writes through symbolic links.
    await exec('tar', ['-xzf', archive, '-C', root], {
      log: ctx,
      signal: ctx.signal,
      killProcessGroup: true,
      stderrLevel: 'warn',
      timeoutMs: 3600_000,
    });
  } catch (err) {
    if (ctx.signal.aborted || !(err instanceof ExecError)) throw err;
    // bsdtar: `<member>: <problem>` lines, then `tar: Error exit delayed from previous errors.`
    const detail = (err.result?.stderr ?? '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l !== '' && !/^tar: Error exit/.test(l))
      ?.replace(/^tar: /, '');
    throw new NavetteError('BACKUP_EXTRACT_FAILED', `Could not extract ${archive}: ${detail ?? firstLine(err)}`, { cause: err });
  }
  return restorableFiles(members);
}

/** tar.gz of `relPaths` (relative to `root`) at `dest`, with the system tar (as the pre-pull backup). */
export async function createTarGz(root: string, relPaths: readonly string[], dest: string, tmpDir: string, ctx: JobContext): Promise<void> {
  await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  const list = path.join(tmpDir, `tar-list-${randomBytes(6).toString('hex')}`);
  await writeFile(list, relPaths.join('\0') + '\0', { mode: 0o600 });
  try {
    await exec('tar', ['-czf', dest, '-C', root, '--null', '-T', list], {
      log: ctx,
      signal: ctx.signal,
      killProcessGroup: true,
      stderrLevel: 'warn',
      timeoutMs: 3600_000,
    });
  } finally {
    await rm(list, { force: true });
  }
}

/*
 * File-tree safety shared by SftpTransport and FtpTransport (BridgedTransport), run against both fakes
 * (a fake SFTP session over a local directory, the in-process FTP server):
 *   - the apply only deletes or overwrites what the previewed plan has (`allowed`), the rest is skipped
 *     and reported;
 *   - a case/normalization-insensitive local disk: names that map to the same local file are one file
 *     (updated in place), and two server names that the local disk would merge refuse the sync; on a pull,
 *     a name the rules exclude also keeps its other spellings out, on both sides (T126);
 *   - a backup download that fails aborts (SYNC_BACKUP_FAILED, naming the file);
 *   - a pull with delete reports the remote folders listed empty whose local files it deletes.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FtpTransport, pathSelectionRules, SftpTransport } from '../src/index.js';
import type { Environment, FileChange, FileTransferSpec, FilterRule, FtpTransportOptions, SftpTransportOptions } from '../src/index.js';
import { createTestContext } from './helpers/fake-context.js';
import { fakeSftpSession } from './helpers/fake-sftp.js';
import type { FakeSftpHooks } from './helpers/fake-sftp.js';
import { startMiniFtpServer } from './helpers/mini-ftp-server.js';
import type { MiniFtpServer } from './helpers/mini-ftp-server.js';

const PASSWORD = 'bridged-files-pw';
const T0 = 1_700_000_000;
const INSENSITIVE = { caseInsensitive: true, normalizationInsensitive: true };
const NFC = 'caf\u00e9.txt';
const NFD = 'cafe\u0301.txt';

type Kind = 'sftp' | 'ftp';
type AnyTransport = SftpTransport | FtpTransport;
interface Extra {
  localNameRules?: { caseInsensitive: boolean; normalizationInsensitive: boolean };
}

let base: string;
let remoteFs: string;
let local: string;
let srv: MiniFtpServer | undefined;
const open: AnyTransport[] = [];

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'navette-bridged-files-'));
  remoteFs = path.join(base, 'remote');
  local = path.join(base, 'local');
  await mkdir(path.join(remoteFs, 'public_html'), { recursive: true });
  await mkdir(local, { recursive: true });
});

afterEach(async () => {
  for (const t of open.splice(0)) await t.close();
  await srv?.close();
  srv = undefined;
  await rm(base, { recursive: true, force: true });
});

const remote = (rel: string): string => path.join(remoteFs, 'public_html', rel);
const localPath = (rel: string): string => path.join(local, rel);

/** Write files (path → content, same mtime everywhere so equal files compare equal). */
async function put(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, content);
    await utimes(p, T0, T0);
  }
}

async function transport(kind: Kind, hooks: FakeSftpHooks = {}, extra: Extra = {}): Promise<AnyTransport> {
  let t: AnyTransport;
  if (kind === 'sftp') {
    const env: Environment = {
      id: 'env-sftp',
      name: 'staging',
      host: { type: 'sftp', host: '127.0.0.1', port: 2222, user: 'u', root: '/public_html', secretRef: 'keychain:navette.sftp/u@127.0.0.1:2222', publicUrl: 'https://staging.example.test' },
    };
    const opts: SftpTransportOptions & Extra = {
      home: base,
      bridgeJournalFile: path.join(base, 'sftp_bridges.json'),
      secretResolver: { resolve: () => Promise.resolve(PASSWORD) },
      openSession: () => Promise.resolve(fakeSftpSession(remoteFs, hooks)),
      ...extra,
    };
    t = new SftpTransport(env, opts);
  } else {
    srv = await startMiniFtpServer({
      root: remoteFs,
      user: 'ftpuser',
      password: PASSWORD,
      security: 'plain',
      mlsd: true,
      mdtm: true,
      mfmt: true,
      chmod: true,
      ...(hooks.listName ? { listName: hooks.listName } : {}),
      override: (verb, arg) => (verb === 'RETR' && hooks.failRead?.(arg) ? '550 Permission denied (fake)' : undefined),
    });
    const env: Environment = {
      id: 'env-ftp',
      name: 'staging',
      host: {
        type: 'ftp',
        host: '127.0.0.1',
        port: srv.port,
        user: 'ftpuser',
        root: '/public_html',
        secretRef: 'keychain:navette.ftp/ftpuser@127.0.0.1:21',
        publicUrl: 'https://staging.example.test',
        security: 'plain',
        allowInsecureFtp: true,
      },
    };
    const opts: FtpTransportOptions & Extra = {
      home: base,
      mtimeRecordFile: path.join(base, 'ftp_mtimes.json'),
      bridgeJournalFile: path.join(base, 'ftp_bridges.json'),
      secretResolver: { resolve: () => Promise.resolve(PASSWORD) },
      timeoutMs: 5000,
      ...extra,
    };
    t = new FtpTransport(env, opts);
  }
  open.push(t);
  return t;
}

const spec = (direction: 'push' | 'pull', del: boolean): FileTransferSpec => ({ direction, localRoot: local, filters: [], delete: del });
const changesOf = (set: { changes: FileChange[] }): string[] => set.changes.map((c) => `${c.action} ${c.path}`).sort();
/** The previewed changes as the engine passes them to the apply. */
const allowedOf = (changes: FileChange[]) => ({
  add: new Set(changes.filter((c) => c.action === 'add').map((c) => c.path)),
  update: new Set(changes.filter((c) => c.action === 'update').map((c) => c.path)),
  delete: new Set(changes.filter((c) => c.action === 'delete').map((c) => c.path)),
});
const names = async (dir: string): Promise<string[]> => (await readdir(dir)).filter((n) => !n.startsWith('.')).sort();

describe.each<Kind>(['sftp', 'ftp'])('%s: the apply stays within the previewed plan', (kind) => {
  it('push with delete: a remote file that appears after the preview is not deleted (skipped, reported)', async () => {
    await put(local, { 'a.txt': 'a' });
    await put(remote(''), { 'old.txt': 'old' });
    const t = await transport(kind);
    const plan = await t.planFiles(spec('push', true), createTestContext());
    expect(changesOf(plan)).toEqual(['add a.txt', 'delete old.txt']);
    await put(remote(''), { 'late.txt': 'uploaded by someone after the preview' });

    const res = await t.transferFiles(spec('push', true), createTestContext(), { allowed: allowedOf(plan.changes) });
    expect(res.counts).toMatchObject({ add: 1, delete: 1 });
    expect(res.skipped).toEqual([{ path: 'late.txt', action: 'delete', kind: 'file', reason: 'unplanned' }]);
    expect(await names(remote(''))).toEqual(['a.txt', 'late.txt']);
  });

  it('pull with delete: local files that the apply-time listing no longer shows on the remote are kept', async () => {
    await put(remote(''), { 'wp-content/uploads/1.jpg': 'one', 'wp-content/uploads/2.jpg': 'two', 'index.php': 'version two' });
    await put(local, { 'wp-content/uploads/1.jpg': 'one', 'wp-content/uploads/2.jpg': 'two', 'index.php': 'v1', 'stale.txt': 'x' });
    const t = await transport(kind);
    const plan = await t.planFiles(spec('pull', true), createTestContext());
    expect(changesOf(plan)).toEqual(['delete stale.txt', 'update index.php']);
    // The listing at apply time differs from the preview: the uploads look gone.
    await rm(remote('wp-content/uploads/1.jpg'));
    await rm(remote('wp-content/uploads/2.jpg'));

    const res = await t.transferFiles(spec('pull', true), createTestContext(), { allowed: allowedOf(plan.changes) });
    expect(res.counts).toMatchObject({ update: 1, delete: 1 });
    expect(res.skipped?.map((s) => `${s.action} ${s.path} ${s.reason}`).sort()).toEqual([
      'delete wp-content/uploads/1.jpg unplanned',
      'delete wp-content/uploads/2.jpg unplanned',
    ]);
    expect(await names(localPath('wp-content/uploads'))).toEqual(['1.jpg', '2.jpg']);
    expect(await readFile(localPath('index.php'), 'utf8')).toBe('version two');
    expect(await names(local)).not.toContain('stale.txt');
  });

  it('a file previewed as an add that now exists on the destination is not overwritten (it was never backed up)', async () => {
    await put(local, { 'new.php': 'ours', 'wp-content/x.css': 'x version two' });
    await put(remote(''), { 'wp-content/x.css': 'x1' });
    const t = await transport(kind);
    const plan = await t.planFiles(spec('push', false), createTestContext());
    expect(changesOf(plan)).toEqual(['add new.php', 'update wp-content/x.css']);
    await put(remote(''), { 'new.php': 'theirs, created after the preview' });

    const res = await t.transferFiles(spec('push', false), createTestContext(), { allowed: allowedOf(plan.changes) });
    expect(res.skipped).toEqual([{ path: 'new.php', action: 'update', kind: 'file', reason: 'exists' }]);
    expect(await readFile(remote('new.php'), 'utf8')).toBe('theirs, created after the preview');
    expect(await readFile(remote('wp-content/x.css'), 'utf8')).toBe('x version two');
  });
});

describe.each<Kind>(['sftp', 'ftp'])('%s: case/normalization-insensitive local disk', (kind) => {
  it('pull: server Logo.png, Images/a.png and an NFD name onto their local twins update them in place', async () => {
    await put(remote(''), { 'Logo.png': 'server logo', 'Images/a.png': 'server a', [NFD]: 'server cafe' });
    await put(local, { 'logo.png': 'local', 'images/a.png': 'local', [NFC]: 'local' });
    const t = await transport(kind, {}, { localNameRules: INSENSITIVE });
    const plan = await t.planFiles(spec('pull', true), createTestContext());
    expect(changesOf(plan)).toEqual([`update ${NFC}`, 'update images/a.png', 'update logo.png'].sort());

    await t.transferFiles(spec('pull', true), createTestContext(), { allowed: allowedOf(plan.changes) });
    expect((await names(local)).map((n) => n.normalize('NFC').toLowerCase())).toEqual([NFC, 'images', 'logo.png'].sort());
    expect(await readFile(localPath('logo.png'), 'utf8')).toBe('server logo');
    expect(await readFile(localPath('images/a.png'), 'utf8')).toBe('server a');
    expect(await readFile(localPath(NFC), 'utf8')).toBe('server cafe');
    expect((await t.planFiles(spec('pull', true), createTestContext())).changes).toEqual([]);
  });

  it('push: local logo.png onto server Logo.png updates Logo.png in place (no add + delete)', async () => {
    await put(local, { 'logo.png': 'local logo', 'images/new.png': 'new' });
    await put(remote(''), { 'Logo.png': 'server', 'Images/keep.png': 'keep' });
    const t = await transport(kind, {}, { localNameRules: INSENSITIVE });
    const plan = await t.planFiles(spec('push', true), createTestContext());
    expect(changesOf(plan)).toEqual(['add Images/new.png', 'delete Images/keep.png', 'update Logo.png']);

    await t.transferFiles(spec('push', true), createTestContext(), { allowed: allowedOf(plan.changes) });
    expect(await names(remote(''))).toEqual(['Images', 'Logo.png']);
    expect(await readFile(remote('Logo.png'), 'utf8')).toBe('local logo');
    expect(await names(remote('Images'))).toEqual(['new.png']);
  });

  it('two server names that the local disk would store as one file refuse the sync before any write', async () => {
    await put(remote(''), { 'Logo.png': 'one', 'logo.png.alias': 'two', [`x/${NFD}`]: 'three', [`x/${NFC}.alias`]: 'four', 'new.txt': 'n' });
    const hooks: FakeSftpHooks = { listName: (_dir, name) => (name.endsWith('.alias') ? name.slice(0, -'.alias'.length) : name) };
    for (const direction of ['pull', 'push'] as const) {
      const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
      const err = await t.planFiles(spec(direction, true), createTestContext()).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'SYNC_NAME_COLLISION' });
      const groups = (err as { details: { paths: string[][] } }).details.paths.map((g) => [...g].sort()).sort();
      expect(groups).toEqual([['Logo.png', 'logo.png'], [`x/${NFC}`, `x/${NFD}`].sort()].sort());
      expect((err as Error).message).toMatch(/Logo\.png.*logo\.png/);
      await expect(t.transferFiles(spec(direction, true), createTestContext(), { allowed: allowedOf([]) })).rejects.toMatchObject({
        code: 'SYNC_NAME_COLLISION',
      });
      await t.close();
      if (srv) {
        await srv.close();
        srv = undefined;
      }
    }
    expect(await readdir(local)).toEqual([]);
  });
});

describe.each<Kind>(['sftp', 'ftp'])('%s: names that are one file on this Mac, keep-newest (T122)', (kind) => {
  const FORMS = 'wp-content/uploads/forms';
  // The fake remote is on this Mac's disk too: `report.pdf.alias` is listed as `report.pdf` (the older one).
  const hooks: FakeSftpHooks = { listName: (_dir, name) => (name.endsWith('.alias') ? name.slice(0, -'.alias'.length) : name) };
  const seed = async (): Promise<void> => {
    await put(remote(''), { [`${FORMS}/Report.pdf`]: 'newer report', [`${FORMS}/report.pdf.alias`]: 'older', [`${FORMS}/other.txt`]: 'o' });
    await utimes(remote(`${FORMS}/Report.pdf`), T0 + 500, T0 + 500);
    await utimes(remote(`${FORMS}/report.pdf.alias`), T0 + 100, T0 + 100);
  };
  const keepNewest = (direction: 'push' | 'pull', del: boolean): FileTransferSpec => ({ ...spec(direction, del), collisions: 'keep-newest' });
  const files = (set: { changes: FileChange[] }): string[] => changesOf(set).filter((c) => !c.endsWith('/'));
  const group = { paths: [`${FORMS}/Report.pdf`, `${FORMS}/report.pdf`], kept: `${FORMS}/Report.pdf` };

  it('a default pull refuses with the groups, folders and resolvable; a push refuses even with keep-newest (resolvable false)', async () => {
    await seed();
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    await expect(t.planFiles(spec('pull', false), createTestContext())).rejects.toMatchObject({
      code: 'SYNC_NAME_COLLISION',
      details: {
        paths: [group.paths],
        groups: [{ paths: group.paths, kind: 'files' }],
        folders: [
          { path: 'wp-content/uploads', groups: 1 },
          { path: FORMS, groups: 1 },
        ],
        resolvable: true,
      },
    });
    await put(local, { [`${FORMS}/report.pdf`]: 'local' });
    await expect(t.planFiles(keepNewest('push', false), createTestContext())).rejects.toMatchObject({
      code: 'SYNC_NAME_COLLISION',
      details: { groups: [{ paths: group.paths }], resolvable: false },
    });
  });

  it('keep-newest pull: only the newer file is planned and transferred, the other is reported as left out', async () => {
    await seed();
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    const plan = await t.planFiles(keepNewest('pull', true), createTestContext());
    expect(files(plan)).toEqual([`add ${FORMS}/Report.pdf`, `add ${FORMS}/other.txt`]);
    expect(plan.counts.add).toBe(2);
    expect(plan.bytes).toBe('newer report'.length + 1);
    expect(plan.nameCollisions).toMatchObject({ groups: [{ ...group, kind: 'files' }], folders: [{ path: 'wp-content/uploads', groups: 1 }, { path: FORMS, groups: 1 }] });
    expect(plan.skipped).toEqual([{ path: `${FORMS}/report.pdf`, action: 'add', kind: 'file', reason: 'name-collision', kept: `${FORMS}/Report.pdf` }]);

    const res = await t.transferFiles(keepNewest('pull', true), createTestContext(), { allowed: allowedOf(plan.changes), nameCollisions: plan.nameCollisions!.groups });
    expect(res.counts).toMatchObject({ add: 2, update: 0, delete: 0 });
    expect(await names(localPath(FORMS))).toEqual(['Report.pdf', 'other.txt']);
    expect(await readFile(localPath(`${FORMS}/Report.pdf`), 'utf8')).toBe('newer report');
  });

  it('T128: equal remote mtimes mark the group as a tie (kept was chosen by name order)', async () => {
    await put(remote(''), { [`${FORMS}/Report.pdf`]: 'a', [`${FORMS}/report.pdf.alias`]: 'b' });
    await utimes(remote(`${FORMS}/Report.pdf`), T0 + 500, T0 + 500);
    await utimes(remote(`${FORMS}/report.pdf.alias`), T0 + 500, T0 + 500);
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    const plan = await t.planFiles(keepNewest('pull', false), createTestContext());
    expect(plan.nameCollisions).toMatchObject({ groups: [{ ...group, kind: 'files', tie: true }] });
  });

  it('keep-newest pull with delete onto a local copy: an update in place (local spelling), the local file of the group never deleted', async () => {
    await seed();
    await put(local, { [`${FORMS}/REPORT.pdf`]: 'local copy', [`${FORMS}/stale.txt`]: 's' });
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    const plan = await t.planFiles(keepNewest('pull', true), createTestContext());
    expect(files(plan)).toEqual([`add ${FORMS}/other.txt`, `delete ${FORMS}/stale.txt`, `update ${FORMS}/REPORT.pdf`]);
    expect(plan.skipped).toEqual([{ path: `${FORMS}/report.pdf`, action: 'update', kind: 'file', reason: 'name-collision', kept: `${FORMS}/Report.pdf` }]);
    await t.transferFiles(keepNewest('pull', true), createTestContext(), { allowed: allowedOf(plan.changes), nameCollisions: plan.nameCollisions!.groups });
    expect(await names(localPath(FORMS))).toEqual(['REPORT.pdf', 'other.txt']);
    expect(await readFile(localPath(`${FORMS}/REPORT.pdf`), 'utf8')).toBe('newer report');
  });

  it('keep-newest pull: a group holding a folder is still refused (resolvable false)', async () => {
    await seed();
    await mkdir(remote('Docs'), { recursive: true });
    await put(remote(''), { 'docs.alias/x.txt': 'x' });
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    await expect(t.planFiles(keepNewest('pull', false), createTestContext())).rejects.toMatchObject({
      code: 'SYNC_NAME_COLLISION',
      details: { resolvable: false, groups: [{ paths: ['Docs', 'docs'], kind: 'folders' }, { paths: group.paths, kind: 'files' }], folders: [{ path: 'wp-content/uploads', groups: 1 }, { path: FORMS, groups: 1 }] },
    });
  });

  it('the apply refuses (SYNC_PLAN_STALE, nothing written) when its listing no longer has the planned groups', async () => {
    await seed();
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    const plan = await t.planFiles(keepNewest('pull', false), createTestContext());
    await rm(remote(`${FORMS}/report.pdf.alias`));
    await expect(
      t.transferFiles(keepNewest('pull', false), createTestContext(), { allowed: allowedOf(plan.changes), nameCollisions: plan.nameCollisions!.groups }),
    ).rejects.toMatchObject({ code: 'SYNC_PLAN_STALE' });
    expect(await readdir(local)).toEqual([]);
  });
});

describe.each<Kind>(['sftp', 'ftp'])('%s: an excluded name keeps its other spellings out on this Mac (T126)', (kind) => {
  // The fake remote is on this Mac's disk too: `docs.alias` is listed as `docs`, `cv.pdf.alias` as `cv.pdf`.
  const hooks: FakeSftpHooks = { listName: (_dir, name) => (name.endsWith('.alias') ? name.slice(0, -'.alias'.length) : name) };
  const pull = (filters: FilterRule[]): FileTransferSpec => ({ ...spec('pull', true), filters });
  const leftOut = (ctx: { lines: string[] }): string[] =>
    ctx.lines.filter((l) => l.startsWith('[warn] ') && l.includes('same name on this Mac as the excluded')).map((l) => l.slice('[warn] '.length));
  const DOCS_OUT = 'docs/ is the same name on this Mac as the excluded Docs/: left out';

  it('a folder: remote Docs/ excluded, remote docs/ is neither added nor updated, the local Docs/ untouched (planned and unplanned apply)', async () => {
    await put(remote(''), { 'Docs/a': 'remote Docs a', 'docs.alias/a': 'remote docs a', 'docs.alias/b': 'remote docs b', 'keep.txt': 'k' });
    await put(local, { 'Docs/a': 'local a', 'Docs/old': 'local old' });
    const filters: FilterRule[] = [{ type: 'exclude', pattern: '/Docs/' }];
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    const ctx = createTestContext();
    const plan = await t.planFiles(pull(filters), ctx);
    expect(changesOf(plan)).toEqual(['add keep.txt']);
    expect(leftOut(ctx)).toEqual([DOCS_OUT]);

    const apply = createTestContext();
    await t.transferFiles(pull(filters), apply, { allowed: allowedOf(plan.changes) });
    expect(leftOut(apply)).toEqual([DOCS_OUT]);
    await t.transferFiles(pull(filters), createTestContext());
    expect(await names(local)).toEqual(['Docs', 'keep.txt']);
    expect(await names(localPath('Docs'))).toEqual(['a', 'old']);
    expect(await readFile(localPath('Docs/a'), 'utf8')).toBe('local a');
  });

  it('the excluded spelling only on this Mac: remote docs/ never lands in the local Docs/', async () => {
    await put(remote(''), { 'docs/a': 'remote a' });
    await put(local, { 'Docs/a': 'local a' });
    const filters: FilterRule[] = [{ type: 'exclude', pattern: '/Docs/' }];
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    const ctx = createTestContext();
    expect(changesOf(await t.planFiles(pull(filters), ctx))).toEqual([]);
    expect(leftOut(ctx)).toEqual([DOCS_OUT]);
    await t.transferFiles(pull(filters), createTestContext());
    expect(await readFile(localPath('Docs/a'), 'utf8')).toBe('local a');
  });

  it('one WARN per spelling, whichever side holds it; everything below it is left out on both sides', async () => {
    await put(remote(''), { 'Docs/a': 'remote Docs a', 'docs.alias/sub/a': 'remote docs a' });
    await put(local, { 'docs/sub/a': 'local a', 'docs/sub/stale': 'local stale' });
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    const ctx = createTestContext();
    const plan = await t.planFiles(pull([{ type: 'exclude', pattern: '/Docs/' }]), ctx);
    expect(changesOf(plan)).toEqual([]);
    expect(leftOut(ctx)).toEqual([DOCS_OUT]);
  });

  it('a file: remote CV.pdf excluded, remote cv.pdf does not replace the local CV.pdf', async () => {
    await put(remote('uploads'), { 'CV.pdf': 'remote CV', 'cv.pdf.alias': 'remote cv', 'other.txt': 'o' });
    await put(local, { 'uploads/CV.pdf': 'local CV' });
    const filters: FilterRule[] = [{ type: 'exclude', pattern: '/uploads/CV.pdf' }];
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    const ctx = createTestContext();
    const plan = await t.planFiles(pull(filters), ctx);
    expect(changesOf(plan)).toEqual(['add uploads/other.txt']);
    expect(leftOut(ctx)).toEqual(['uploads/cv.pdf is the same name on this Mac as the excluded uploads/CV.pdf: left out']);
    await t.transferFiles(pull(filters), createTestContext(), { allowed: allowedOf(plan.changes) });
    await t.transferFiles(pull(filters), createTestContext());
    expect(await names(localPath('uploads'))).toEqual(['CV.pdf', 'other.txt']);
    expect(await readFile(localPath('uploads/CV.pdf'), 'utf8')).toBe('local CV');
  });

  it('path selection: the selected up/docs/ is left out when this Mac holds that folder as up/Docs/ (which the selection excludes)', async () => {
    await put(remote(''), { 'up/Docs/a': 'remote Docs a', 'up/docs.alias/a': 'remote docs a' });
    await put(local, { 'up/Docs/a': 'local a' });
    const filters = pathSelectionRules(['up/docs']);
    const t = await transport(kind, hooks, { localNameRules: INSENSITIVE });
    const ctx = createTestContext();
    const plan = await t.planFiles(pull(filters), ctx);
    expect(changesOf(plan)).toEqual([]);
    expect(leftOut(ctx)).toEqual(['up/docs/ is the same name on this Mac as the excluded up/Docs/: left out']);
    await t.transferFiles(pull(filters), createTestContext());
    expect(await names(localPath('up/Docs'))).toEqual(['a']);
    expect(await readFile(localPath('up/Docs/a'), 'utf8')).toBe('local a');
  });

  it('names compared byte for byte (no folding): nothing is left out, docs/ is another name', async () => {
    await put(remote(''), { 'Docs/a': 'remote Docs a', 'docs.alias/a': 'remote docs a' });
    const t = await transport(kind, hooks, { localNameRules: { caseInsensitive: false, normalizationInsensitive: false } });
    const ctx = createTestContext();
    expect(changesOf(await t.planFiles(pull([{ type: 'exclude', pattern: '/Docs/' }]), ctx))).toEqual(['add docs/', 'add docs/a']);
    expect(leftOut(ctx)).toEqual([]);
  });
});

describe.each<Kind>(['sftp', 'ftp'])('%s: backups and empty remote folders', (kind) => {
  it('a backup download that fails aborts with SYNC_BACKUP_FAILED naming the file; missing files are listed', async () => {
    await put(remote(''), { 'a.txt': 'a', 'b.txt': 'b' });
    const t = await transport(kind, { failRead: (p) => p.endsWith('/b.txt') });
    const dest = path.join(base, 'backup');
    await expect(t.downloadFiles(['a.txt', 'b.txt'], dest, createTestContext())).rejects.toMatchObject({
      code: 'SYNC_BACKUP_FAILED',
      details: { path: 'b.txt' },
      message: expect.stringContaining('b.txt'),
    });
    const ok = await t.downloadFiles(['a.txt', 'gone.txt'], path.join(base, 'backup2'), createTestContext());
    expect(ok).toEqual({ warnings: [], missing: ['gone.txt'] });
  });

  it('pull with delete: a remote folder listed empty whose local files are all deleted is reported', async () => {
    await put(remote(''), { 'wp-content/index.php': 'i' });
    await mkdir(remote('wp-content/uploads'));
    await put(local, { 'wp-content/index.php': 'i', 'wp-content/uploads/a.jpg': 'a', 'wp-content/uploads/2024/b.jpg': 'b', 'wp-content/uploads/2024/c.jpg': 'c' });
    const t = await transport(kind);
    const plan = await t.planFiles(spec('pull', true), createTestContext());
    expect(plan.counts.delete).toBe(3);
    expect(plan.emptySourceDirs).toEqual([{ path: 'wp-content/uploads/', deletes: 3 }]);
    expect((await t.planFiles(spec('pull', false), createTestContext())).emptySourceDirs ?? []).toEqual([]);
  });
});

describe('sftp: a backup download abandoned after a step timeout (T170)', () => {
  it('an answer that comes after the settle window does not recreate the backup folder the engine removed', async () => {
    await put(remote(''), { 'wp-content/themes/a.txt': 'a' });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let asked = false;
    let answered = false;
    const env: Environment = {
      id: 'env-sftp',
      name: 'staging',
      host: { type: 'sftp', host: '127.0.0.1', port: 2222, user: 'u', root: '/public_html', secretRef: 'keychain:navette.sftp/u@127.0.0.1:2222', publicUrl: 'https://staging.example.test' },
    };
    const t = new SftpTransport(env, {
      home: base,
      bridgeJournalFile: path.join(base, 'sftp_bridges.json'),
      secretResolver: { resolve: () => Promise.resolve(PASSWORD) },
      openSession: () => {
        const session = fakeSftpSession(remoteFs);
        const lstatMaybe = session.lstatMaybe.bind(session);
        // The server answers this lstat only when the test says so: long after the step gave up.
        session.lstatMaybe = async (p: string) => {
          if (p.endsWith('/wp-content/themes/a.txt')) {
            asked = true;
            await gate;
            answered = true;
          }
          return lstatMaybe(p);
        };
        return Promise.resolve(session);
      },
      stepTimeoutsMs: { transfer: 100 },
    });
    open.push(t);
    const dest = path.join(base, 'backup');
    await expect(t.downloadFiles(['wp-content/themes/a.txt'], dest, createTestContext())).rejects.toMatchObject({ code: 'SYNC_STEP_TIMEOUT' });
    expect(asked).toBe(true);
    expect(answered).toBe(false);
    // What the engine does when the backup step fails (removedOnFailure): the folder is removed.
    await rm(dest, { recursive: true, force: true });
    release();
    await new Promise((r) => setTimeout(r, 300));
    expect(answered).toBe(true);
    await expect(readdir(dest)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

/**
 * `pnpm release <version> [--dry-run] [--yes] [--skip-gates]`: preflight, version bump,
 * CHANGELOG.md, desktop build + verification, then (real mode) commit "Release vX.Y.Z", signed
 * annotated tag and a DRAFT GitHub Release. Never pushes, never publishes.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { RELEASE_DIR, buildEnv, runDesktopBuild, uploadNames, verifyArtifacts } from './build.ts';
import type { BuildOutput } from './build.ts';
import { entriesFromSubjects, extractSection, hasUnreleasedNotes, insertRelease, isoDate, releaseNotes } from './changelog.ts';
import { AbortedError, Ctx } from './context.ts';
import type { Args, Deps, SignalName } from './context.ts';
import { displayCommand, runSync } from './exec.ts';
import { publishCommands, releaseCreateArgs } from './github.ts';
import { preflight } from './preflight.ts';
import { createRamDisk, detachRamDiskSync, writeKeyFile } from './ramdisk.ts';
import { readNotarySecrets } from './secrets.ts';
import { formatSemver, isPrerelease, parseSemver } from './semver.ts';
import { packageJsonFiles, readVersion, setVersion } from './versions.ts';

export const USAGE = `Usage: pnpm release <version> [--dry-run] [--yes] [--skip-gates]

Cuts a Navette release from an up-to-date, clean main: preflight checks and gates, version bump,
CHANGELOG.md, signed and notarized desktop build, verification, commit "Release v<version>",
signed annotated tag and a DRAFT GitHub Release. It never pushes and never publishes: the
commands for that are printed at the end.

  <version>      X.Y.Z or X.Y.Z-pre (strict semver, no "v", no build metadata)
  --dry-run      unsigned build; no 1Password, no RAM disk, no commit, tag or GitHub write;
                 every changed file is restored at the end
  --yes          do not pause to edit CHANGELOG.md
  --skip-gates   skip the build/test/lint/typecheck/privacy gates (only with --dry-run)
  --help         show this text
`;

export const CHANGELOG = 'CHANGELOG.md';

type Parsed = { kind: 'run'; args: Args } | { kind: 'help' } | { kind: 'error'; message: string };

export function parseArgs(argv: string[]): Parsed {
  const args: Args = { version: '', dryRun: false, yes: false, skipGates: false };
  const positionals: string[] = [];
  for (const a of argv) {
    if (a === '--') continue; // `pnpm release -- 1.2.3` forwards the "--" as is
    if (a === '--help' || a === '-h') return { kind: 'help' };
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--yes' || a === '-y') args.yes = true;
    else if (a === '--skip-gates') args.skipGates = true;
    else if (a.startsWith('-')) return { kind: 'error', message: `unknown option ${a}` };
    else positionals.push(a);
  }
  if (positionals.length === 0) return { kind: 'error', message: 'missing <version>' };
  if (positionals.length > 1) return { kind: 'error', message: `expected one <version>, got: ${positionals.join(' ')}` };
  const version = positionals[0]!;
  if (!parseSemver(version)) {
    const hint = /^v\d/.test(version) ? ' (without the "v")' : '';
    return { kind: 'error', message: `invalid version "${version}": expected X.Y.Z or X.Y.Z-pre${hint}` };
  }
  if (args.skipGates && !args.dryRun) return { kind: 'error', message: '--skip-gates is only allowed with --dry-run' };
  args.version = version;
  return { kind: 'run', args };
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.kind === 'help') {
    deps.stdout.write(USAGE);
    return 0;
  }
  if (parsed.kind === 'error') {
    deps.stderr.write(`release: ${parsed.message}\n\n${USAGE}`);
    return 2;
  }

  const ctx = new Ctx(deps, parsed.args);
  let resolveAbort: (code: number) => void = () => {};
  const aborted = new Promise<number>((resolve) => {
    resolveAbort = resolve;
  });
  const onSignal = (sig: SignalName) => () => {
    if (ctx.aborted) return;
    ctx.aborted = true;
    ctx.err(`\n${sig}: aborting`);
    try {
      ctx.child?.kill('SIGTERM');
    } catch {
      // already gone
    }
    cleanup(ctx);
    resolveAbort(sig === 'SIGINT' ? 130 : 143);
  };
  const handlers = { SIGINT: onSignal('SIGINT'), SIGTERM: onSignal('SIGTERM') };
  deps.signals.on('SIGINT', handlers.SIGINT);
  deps.signals.on('SIGTERM', handlers.SIGTERM);
  try {
    const work = release(ctx).catch((err: unknown) => {
      if (err instanceof AbortedError || ctx.aborted) return 130;
      cleanup(ctx);
      ctx.err(`✗ ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    });
    return await Promise.race([work, aborted]);
  } finally {
    deps.signals.off('SIGINT', handlers.SIGINT);
    deps.signals.off('SIGTERM', handlers.SIGTERM);
  }
}

/** Failure/signal cleanup: detach the RAM disk; unstage and restore the files unless the commit exists. */
function cleanup(ctx: Ctx): void {
  detachRamDiskSync(ctx);
  if (ctx.committed) {
    ctx.err('The release commit exists: nothing was reset (see above for the state).');
    return;
  }
  if (ctx.staged.length > 0) {
    // Index back to HEAD for those paths only (preflight guaranteed a clean tree), so the restore leaves no staged change.
    runSync('git', ['reset', '--quiet', '--', ...ctx.staged], { cwd: ctx.deps.repoRoot, env: ctx.deps.env });
    ctx.staged = [];
  }
  restoreFiles(ctx);
}

function restoreFiles(ctx: Ctx): void {
  if (ctx.journal.paths().length === 0) return;
  const report = ctx.journal.restoreSync();
  if (report.restored.length > 0) ctx.out(`  ✓ restored ${report.restored.length} file(s) to their original bytes`);
  for (const rel of report.kept) {
    ctx.err(`  ! ${rel} was edited after the release script wrote it: left as is (check it with git diff -- ${rel})`);
  }
}

async function release(ctx: Ctx): Promise<number> {
  const { deps, args } = ctx;
  const version = parseSemver(args.version)!;
  const v = formatSemver(version);
  const tag = `v${v}`;

  ctx.out(`Navette release ${tag}${args.dryRun ? ' (dry run)' : ''}`);
  const pkgFiles = packageJsonFiles(deps.repoRoot); // read-only; throws on an unsupported workspace pattern

  ctx.out();
  ctx.out('Preflight');
  const pre = await preflight(ctx, version);
  let failures = pre.failures;
  if (!args.dryRun && failures > 0) {
    ctx.out();
    ctx.err(`Preflight failed (${failures} problem(s)): nothing was changed.`);
    return 1;
  }

  // Versions.
  ctx.out();
  ctx.out('Versions');
  const summary: string[] = [];
  for (const rel of pkgFiles) {
    const before = ctx.journal.read(rel)!.toString('utf8');
    const old = readVersion(before);
    ctx.journal.write(rel, setVersion(before, v));
    summary.push(`${rel}: ${old ?? '(no version)'} -> ${v}`);
  }
  ctx.ok(`${pkgFiles.length} package.json file(s) set to ${v}`);

  // CHANGELOG.md.
  const log = await ctx.git(['log', '--no-merges', '--format=%s', ...(pre.last ? [`${pre.last.tag}..HEAD`] : [])]);
  if (log.code !== 0) throw new Error('git log failed');
  const entries = entriesFromSubjects(log.stdout.split('\n'));
  const current = ctx.journal.read(CHANGELOG)?.toString('utf8') ?? null;
  const date = isoDate(deps.now());
  const usedNotes = hasUnreleasedNotes(current);
  ctx.journal.write(
    CHANGELOG,
    insertRelease(current, { version: v, date, previous: pre.last ? formatSemver(pre.last.version) : null, entries }),
    { ours: true },
  );
  summary.push(`${CHANGELOG}: ${current === null ? 'created, ' : ''}## [${v}] - ${date} (${entries.length} commit(s) since ${pre.last?.tag ?? 'the start'})`);
  if (usedNotes) {
    ctx.ok(`${CHANGELOG}: hand-written Unreleased notes used as-is for ${v} (${entries.length} commit(s) since ${pre.last?.tag ?? 'the start'} not listed)`);
  } else {
    ctx.ok(`${CHANGELOG}: section ${v} - ${date}`);
    if (entries.length === 0) ctx.out(`  ! no commits since ${pre.last?.tag ?? 'the start'}`);
  }

  // Pause to edit the changelog.
  if (deps.stdinIsTTY && !args.yes) {
    ctx.out();
    ctx.out('Changes (not committed):');
    for (const s of summary) ctx.out(`  ${s}`);
    ctx.out();
    ctx.out(extractSection(ctx.journal.read(CHANGELOG)!.toString('utf8'), v) ?? '');
    ctx.out();
    ctx.out(`Edit ${CHANGELOG} now if needed, then press Enter (Ctrl-C aborts and restores the files)`);
    const line = await readLine(deps.stdin);
    ctx.checkAborted();
    if (line === null) throw new Error('stdin closed before Enter: aborted');
  }
  const section = extractSection(ctx.journal.read(CHANGELOG)?.toString('utf8') ?? '', v);
  if (section === null) throw new Error(`${CHANGELOG} has no "## [${v}]" section any more`);

  // Build.
  let built: BuildOutput | null = null;
  if (args.dryRun) {
    ctx.out();
    ctx.out('Build (unsigned, dry run)');
    try {
      await runDesktopBuild(ctx, 'unsigned', buildEnv(deps.env, 'unsigned'));
      built = await verifyArtifacts(ctx, v, 'unsigned');
    } catch (err) {
      if (err instanceof AbortedError) throw err;
      failures++;
      ctx.bad(err instanceof Error ? err.message : String(err));
    }
  } else {
    ctx.out();
    ctx.out('Notary key');
    const secrets = await readNotarySecrets(ctx);
    ctx.ok('read from 1Password (kept in memory)');
    try {
      const mountPoint = await createRamDisk(ctx);
      const keyPath = writeKeyFile(mountPoint, secrets.key);
      ctx.ok(`key written to RAM disk ${ctx.ramdisk?.device ?? ''} (nobrowse, 0600)`);
      ctx.out();
      ctx.out('Build (signed, notarized)');
      const env = buildEnv(deps.env, 'signed', { keyPath, keyId: secrets.keyId, issuer: secrets.issuer });
      await runDesktopBuild(ctx, 'signed', env);
    } finally {
      detachRamDiskSync(ctx);
    }
    ctx.out();
    ctx.out('Verify');
    built = await verifyArtifacts(ctx, v, 'signed');
  }

  if (built) {
    ctx.out();
    ctx.out('SHA-256');
    for (const line of built.checksums) ctx.out(`  ${line}`);
  }

  const notes = releaseNotes(section, built?.checksums ?? []);
  const commitPaths = [...pkgFiles, CHANGELOG];
  const uploads = uploadNames(v).map((n) => `${RELEASE_DIR}/${n}`);
  const prerelease = isPrerelease(version);

  if (args.dryRun) {
    ctx.out();
    ctx.out('Release notes');
    ctx.out('-----');
    ctx.out(notes.trimEnd());
    ctx.out('-----');
    if (!built) ctx.out('(no checksums: the build did not complete)');
    ctx.out();
    ctx.out('Would run (real mode):');
    ctx.out(`  ${displayCommand('git', ['add', '--', ...commitPaths])}`);
    ctx.out(`  ${displayCommand('git', ['commit', '-m', `Release ${tag}`, '--', ...commitPaths])}`);
    ctx.out(`  ${displayCommand('git', ['tag', '-s', tag, '-m', `Navette ${tag}`])}`);
    ctx.out(`  ${displayCommand('gh', releaseCreateArgs({ tag, notesFile: 'release-notes.md', files: uploads, prerelease }))}`);
    ctx.out();
    ctx.out('Restore');
    restoreFiles(ctx);
    ctx.out();
    if (failures > 0) {
      ctx.err(`Dry run finished with ${failures} problem(s).`);
      return 1;
    }
    ctx.out('Dry run OK.');
    return 0;
  }

  return commitTagDraft(ctx, { tag, commitPaths, uploads, notes, prerelease });
}

async function commitTagDraft(
  ctx: Ctx,
  o: { tag: string; commitPaths: string[]; uploads: string[]; notes: string; prerelease: boolean },
): Promise<number> {
  ctx.out();
  ctx.out('Commit, tag, draft release');
  ctx.staged = o.commitPaths;
  const add = await ctx.git(['add', '--', ...o.commitPaths]);
  if (add.code !== 0) throw new Error(`git add failed (exit ${add.code})`);
  const commit = await ctx.git(['commit', '-m', `Release ${o.tag}`, '--', ...o.commitPaths], { relay: true });
  if (commit.code !== 0) {
    throw new Error(
      `git commit failed (exit ${commit.code}). If commit signing goes through 1Password, its approval may be needed: approve it and run the release again.`,
    );
  }
  ctx.committed = true;
  ctx.staged = [];
  ctx.journal.forget();
  const sha = (await ctx.git(['rev-parse', '--short', 'HEAD'])).stdout.trim();
  ctx.ok(`commit ${sha} "Release ${o.tag}"`);

  // From here on nothing is reset: a failure prints the state and the commands to finish by hand.
  const notesDir = mkdtempSync(path.join(ctx.deps.tmpDir, 'navette-release-notes-'));
  const notesFile = path.join(notesDir, `${o.tag}.md`);
  writeFileSync(notesFile, o.notes);
  const ghArgs = releaseCreateArgs({ tag: o.tag, notesFile, files: o.uploads, prerelease: o.prerelease });
  const tagArgs = ['tag', '-s', o.tag, '-m', `Navette ${o.tag}`];
  let tagged = false;
  try {
    const t = await ctx.git(tagArgs, { relay: true });
    if (t.code !== 0) throw new Error(`git tag -s failed (exit ${t.code}); 1Password approval may be needed`);
    tagged = true;
    ctx.ok(`signed tag ${o.tag}`);
    const gh = await ctx.run('gh', ghArgs, { relay: true });
    if (gh.code !== 0) throw new Error(`gh release create failed (exit ${gh.code})`);
    ctx.ok(`draft release ${o.tag} created (not published)`);
  } catch (err) {
    if (err instanceof AbortedError) throw err;
    ctx.bad(err instanceof Error ? err.message : String(err));
    ctx.out();
    ctx.out('State (nothing was reset, nothing was pushed):');
    ctx.out(`  commit ${sha} "Release ${o.tag}" on main`);
    ctx.out(`  tag ${o.tag}: ${tagged ? 'created (signed)' : 'not created'}`);
    ctx.out('  draft release: not created');
    ctx.out(`  release notes kept in ${notesFile}`);
    ctx.out();
    ctx.out('To finish by hand, from the repo root:');
    if (!tagged) ctx.out(`  ${displayCommand('git', tagArgs)}`);
    ctx.out(`  ${displayCommand('gh', ghArgs)}`);
    printPublish(ctx, o.tag);
    return 1;
  }
  rmSync(notesDir, { recursive: true, force: true });
  printPublish(ctx, o.tag);
  return 0;
}

function printPublish(ctx: Ctx, tag: string): void {
  const { steps, check } = publishCommands(tag);
  ctx.out();
  ctx.out('Nothing was pushed or published. Once the release is approved, publish with:');
  for (const s of steps) ctx.out(`  ${s}`);
  ctx.out('Check:');
  ctx.out(`  ${check}`);
}

/** One line from stdin, or null at end of input. */
function readLine(stdin: Readable): Promise<string | null> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: stdin, terminal: false });
    let done = false;
    rl.once('line', (line) => {
      done = true;
      rl.close();
      resolve(line);
    });
    rl.once('close', () => {
      if (!done) resolve(null);
    });
  });
}

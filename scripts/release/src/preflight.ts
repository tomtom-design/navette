/**
 * Preflight: every check prints one ✓/✗ line. Never prints identity names, team ids or 1Password
 * reference values (only "found" / "missing <VAR>"); outputs of gh/op/security are never relayed.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Ctx } from './context.ts';
import { GH_REPO } from './github.ts';
import { REF_VARS } from './secrets.ts';
import { compareSemver, formatSemver, highestVersionTag, parseSemver } from './semver.ts';
import type { SemVer } from './semver.ts';
import { readVersion } from './versions.ts';

export interface PreflightResult {
  failures: number;
  /** Highest `v<semver>` tag, or null before the first release. */
  last: { tag: string; version: SemVer } | null;
}

export async function preflight(ctx: Ctx, version: SemVer): Promise<PreflightResult> {
  let failures = 0;
  const bad = (msg: string) => {
    failures++;
    ctx.bad(msg);
  };
  const v = formatSemver(version);
  const tag = `v${v}`;

  // Branch.
  const branch = await ctx.git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const name = branch.stdout.trim();
  if (branch.code === 0 && name === 'main') ctx.ok('on branch main');
  else bad(`not on branch main (current: ${name || 'unknown'})`);

  // Clean tree.
  const status = await ctx.git(['status', '--porcelain']);
  if (status.code !== 0) bad('git status failed');
  else if (status.stdout.trim() === '') ctx.ok('working tree clean');
  else bad(`working tree not clean (${status.stdout.trim().split('\n').length} change(s))`);

  // In sync with origin/main.
  const fetch = await ctx.git(['fetch', '--quiet', 'origin', 'main']);
  if (fetch.code !== 0) {
    bad('git fetch origin main failed');
  } else {
    const head = (await ctx.git(['rev-parse', 'HEAD'])).stdout.trim();
    const remote = await ctx.git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']);
    if (remote.code !== 0) {
      bad('origin/main not found after fetch');
    } else if (remote.stdout.trim() === head) {
      ctx.ok('HEAD matches origin/main');
    } else {
      const counts = await ctx.git(['rev-list', '--left-right', '--count', 'HEAD...refs/remotes/origin/main']);
      const [ahead, behind] = counts.stdout.trim().split(/\s+/);
      bad(`HEAD differs from origin/main (ahead ${ahead ?? '?'}, behind ${behind ?? '?'})`);
    }
  }

  // GitHub CLI.
  const auth = await ctx.run('gh', ['auth', 'status']);
  if (auth.code === 0) ctx.ok('gh authenticated');
  else bad('gh not authenticated (run: gh auth login)');

  // Version > last tag (or >= the current desktop version before the first tag).
  const tags = await ctx.git(['tag', '--list', 'v*']);
  const last = tags.code === 0 ? highestVersionTag(tags.stdout.split('\n')) : null;
  if (tags.code !== 0) {
    bad('git tag --list failed');
  } else if (last) {
    if (compareSemver(version, last.version) > 0) ctx.ok(`version ${v} > last tag ${last.tag}`);
    else bad(`version ${v} is not greater than last tag ${last.tag}`);
  } else {
    let current: SemVer | null;
    try {
      const raw = readVersion(readFileSync(path.join(ctx.deps.repoRoot, 'apps/desktop/package.json'), 'utf8'));
      current = raw === undefined ? null : parseSemver(raw);
    } catch {
      current = null;
    }
    if (!current) bad('no release tag yet and apps/desktop/package.json has no valid version');
    else if (compareSemver(version, current) >= 0) ctx.ok(`version ${v} >= ${formatSemver(current)} (first release, no tag yet)`);
    else bad(`version ${v} is lower than apps/desktop/package.json (${formatSemver(current)})`);
  }

  // Tag free: locally, on origin, and as a GitHub release.
  let tagFree = true;
  const local = await ctx.git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]);
  if (local.code === 0) {
    tagFree = false;
    bad(`tag ${tag} already exists locally`);
  }
  const remoteTags = await ctx.git(['ls-remote', '--tags', 'origin']);
  if (remoteTags.code !== 0) {
    tagFree = false;
    bad('git ls-remote --tags origin failed');
  } else if (remoteTags.stdout.split('\n').some((l) => l.endsWith(`\trefs/tags/${tag}`) || l.endsWith(`\trefs/tags/${tag}^{}`))) {
    tagFree = false;
    bad(`tag ${tag} already exists on origin`);
  }
  const view = await ctx.run('gh', ['release', 'view', tag, '--repo', GH_REPO]);
  if (view.code === 0) {
    tagFree = false;
    bad(`GitHub release ${tag} already exists`);
  } else if (!/not found/i.test(view.stderr)) {
    tagFree = false;
    bad(`could not check GitHub release ${tag} (gh exit ${view.code})`);
  }
  if (tagFree) ctx.ok(`tag ${tag} is free (local, origin, GitHub releases)`);

  // Signing and notarization prerequisites (real mode only).
  if (ctx.dryRun) {
    ctx.out('  - 1Password, notary refs, signing identity: not checked (dry run)');
  } else {
    const whoami = await ctx.run('op', ['whoami']);
    if (whoami.code === 0) ctx.ok('1Password CLI signed in');
    else bad('1Password CLI not signed in (op whoami failed)');

    let refsOk = true;
    for (const name of REF_VARS) {
      const value = ctx.deps.env[name];
      ctx.redactor.add(value);
      if (!value || !value.startsWith('op://')) {
        refsOk = false;
        bad(`missing ${name}`);
      }
    }
    if (refsOk) ctx.ok('notary key refs: found');

    const want = ctx.deps.env.NAVETTE_MAC_IDENTITY?.trim() || undefined;
    ctx.redactor.add(want);
    const ids = await ctx.run('security', ['find-identity', '-v', '-p', 'codesigning']);
    const identities = ids.code === 0 ? parseIdentities(ids.stdout) : [];
    for (const id of identities) ctx.redactor.add(id.name, id.teamId);
    const found = want
      ? identities.some((id) => id.name.includes(want) || id.hash === want.toUpperCase())
      : identities.some((id) => id.name.startsWith('Developer ID Application:'));
    if (found) ctx.ok('Developer ID signing identity: found');
    else bad(want ? 'Developer ID signing identity: missing (NAVETTE_MAC_IDENTITY)' : 'Developer ID signing identity: missing');
  }

  // Gates last: they are the slow part.
  if (ctx.args.skipGates) {
    ctx.out('  gates skipped');
  } else if (!ctx.dryRun && failures > 0) {
    ctx.out('  gates not run (fix the ✗ above first)');
  } else {
    for (const gate of ctx.deps.gates) {
      const label = gate.label ?? [gate.cmd, ...gate.args].join(' ');
      ctx.out(`  → ${label}`);
      const r = await ctx.run(gate.cmd, gate.args, { relay: true });
      if (r.code === 0) {
        ctx.ok(label);
      } else {
        bad(`${label} failed (exit ${r.code})`);
        break;
      }
    }
  }

  return { failures, last };
}

interface Identity {
  hash: string;
  name: string;
  teamId?: string;
}

/** `security find-identity -v -p codesigning` lines: `  1) <SHA-1> "<name>"`. */
export function parseIdentities(stdout: string): Identity[] {
  const out: Identity[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.+)"/.exec(line);
    if (!m) continue;
    const name = m[2]!;
    out.push({ hash: m[1]!.toUpperCase(), name, teamId: /\(([A-Z0-9]{10})\)$/.exec(name)?.[1] });
  }
  return out;
}

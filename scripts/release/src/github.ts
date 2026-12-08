/**
 * GitHub Release: draft only. The script never pushes and never publishes; it prints the
 * commands the manager runs after Simon's OK.
 */
import { displayCommand } from './exec.ts';

export const GH_REPO = 'tomtom-design/navette';

export function releaseCreateArgs(opts: { tag: string; notesFile: string; files: string[]; prerelease: boolean }): string[] {
  return [
    'release',
    'create',
    opts.tag,
    '--repo',
    GH_REPO,
    '--draft',
    // gh refuses a tag that exists locally but not on the remote unless --target is given.
    '--target',
    'main',
    '--title',
    `Navette ${opts.tag}`,
    '--notes-file',
    opts.notesFile,
    ...(opts.prerelease ? ['--prerelease'] : []),
    ...opts.files,
  ];
}

/** What the manager runs after Simon's OK, in order, then a check line. */
export function publishCommands(tag: string): { steps: string[]; check: string } {
  return {
    steps: [
      displayCommand('git', ['push', 'origin', 'main']),
      displayCommand('git', ['push', 'origin', tag]),
      displayCommand('gh', ['release', 'edit', tag, '--repo', GH_REPO, '--draft=false']),
    ],
    check: displayCommand('gh', ['release', 'view', tag, '--repo', GH_REPO, '--json', 'isDraft,isPrerelease,tagName,assets']),
  };
}

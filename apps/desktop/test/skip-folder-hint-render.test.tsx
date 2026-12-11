/*
 * T130 (review of T129): the "Not listed" hint's suggested .navette-ignore line(s) must be rendered from data, each
 * in its own selectable monospace element (SyncSafetyParts.tsx, data-skip-folder-hint-line), not folded into one
 * `whitespace-pre-line` sentence (which collapses runs of spaces and loses a trailing escaped space). The one
 * renderer/component test in this app: SSR with react-dom/server (no jsdom needed), checked under the renderer's own
 * tsconfig (jsx + dom lib), which is why this file lives beside the other tests but is a `.tsx`.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { nameCollisionDetails, unusableSkipHint, unusableSkipOptions } from '../src/shared/sync-safety';
import { NameCollisionActions } from '../src/renderer/src/components/SyncSafetyParts';

describe('T130: Skip a Folder… "Not listed" hint renders each suggested line in its own selectable element', () => {
  it('a folder name with two spaces, and one with a trailing (escaped) space: each line keeps its spaces, in its own element', () => {
    // A folder holding a collision, name with two spaces: never escaped (not trailing), so a run of spaces is the bug's
    // exact failure mode (whitespace-pre-line would collapse it to one space).
    const twoSpacesFolder = 'wp-content/uploads/My  Backup*';
    // A collision whose names end with a plain space: handIgnoreLine escapes it ("\ "), so the trailing space only
    // survives if the element keeps whitespace as typed (whitespace-pre-wrap), not collapsed.
    const trailingPair = ['wp-content/Old? ', 'wp-content/old? '];
    const d = nameCollisionDetails({
      code: 'SYNC_NAME_COLLISION',
      details: {
        paths: [[`${twoSpacesFolder}/Photo.jpg`, `${twoSpacesFolder}/photo.jpg`], trailingPair],
        groups: [
          { paths: [`${twoSpacesFolder}/Photo.jpg`, `${twoSpacesFolder}/photo.jpg`], kind: 'files' },
          { paths: trailingPair, kind: 'mixed' },
        ],
        folders: [{ path: twoSpacesFolder, groups: 1 }],
        resolvable: false,
      },
    })!;
    const hint = unusableSkipHint(unusableSkipOptions(d))!;
    // T130: the suggested lines are data on the blocks, never baked into `text`.
    expect(hint.flatMap((b) => b.lines ?? [])).toEqual(['/wp-content/uploads/My  Backup\\*/', '/wp-content/Old\\?\\ ', '/wp-content/old\\?\\ ']);
    expect(hint.map((b) => b.text).join(' ')).not.toMatch(/\/wp-content/);

    const html = renderToStaticMarkup(<NameCollisionActions siteId="site-1" options={[]} resolvable={false} onSkipped={() => {}} hint={hint} />);
    const lines = [...html.matchAll(/data-skip-folder-hint-line[^>]*>([^<]*)</g)].map((m) => m[1]);
    // Each suggested line is its own element, in order, with the exact text (runs of spaces and the trailing
    // escaped space intact: this is what `whitespace-pre-line` on one shared string used to lose).
    expect(lines).toEqual(['/wp-content/uploads/My  Backup\\*/', '/wp-content/Old\\?\\ ', '/wp-content/old\\?\\ ']);
  });
});

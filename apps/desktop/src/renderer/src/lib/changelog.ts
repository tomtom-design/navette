/*
 * The repository's CHANGELOG.md, bundled into the renderer at build time (Vite `?raw`: a string in the
 * JS bundle, inside the app's asar; no file read and no network at run time). Parsed once, on first use,
 * into released versions (src/shared/release-notes.ts; `[Unreleased]` is left out).
 */
import changelog from '../../../../../../CHANGELOG.md?raw';
import { parseChangelog } from '../../../shared/release-notes';
import type { ReleaseVersion } from '../../../shared/release-notes';

let parsed: ReleaseVersion[] | undefined;

/** Every released version of the bundled CHANGELOG.md, newest first. */
export function bundledReleaseNotes(): ReleaseVersion[] {
  parsed ??= parseChangelog(changelog);
  return parsed;
}

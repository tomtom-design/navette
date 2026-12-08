/**
 * Keeps the original bytes of every file the release touches, so a failure before the commit, a
 * signal or the end of a dry-run puts them back. Synchronous on purpose: restore runs inside
 * SIGINT/SIGTERM handlers.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

interface Entry {
  rel: string;
  /** null: the file did not exist before the release. */
  original: Buffer | null;
  /** What the script last wrote. */
  written: Buffer;
  /** Restore even if someone edited it since (CHANGELOG.md: the script owns it). */
  ours: boolean;
}

export interface RestoreReport {
  restored: string[];
  /** Edited by someone else since the script wrote them: left as they are. */
  kept: string[];
}

export class FileJournal {
  private entries = new Map<string, Entry>();
  private root: string;

  constructor(repoRoot: string) {
    this.root = repoRoot;
  }

  private abs(rel: string): string {
    return path.join(this.root, rel);
  }

  /** Current bytes, or null when the file does not exist. */
  read(rel: string): Buffer | null {
    const p = this.abs(rel);
    return existsSync(p) ? readFileSync(p) : null;
  }

  write(rel: string, content: string, opts: { ours?: boolean } = {}): void {
    const bytes = Buffer.from(content, 'utf8');
    let entry = this.entries.get(rel);
    if (!entry) {
      entry = { rel, original: this.read(rel), written: bytes, ours: opts.ours ?? false };
      this.entries.set(rel, entry);
    }
    entry.written = bytes;
    const p = this.abs(rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, bytes);
  }

  /** Paths touched so far, in write order. */
  paths(): string[] {
    return [...this.entries.keys()];
  }

  /** True if the file changed since the script wrote it. */
  editedSinceWrite(rel: string): boolean {
    const e = this.entries.get(rel);
    if (!e) return false;
    const now = this.read(rel);
    return now === null || !now.equals(e.written);
  }

  /** The files are committed: nothing to restore any more. */
  forget(): void {
    this.entries.clear();
  }

  restoreSync(): RestoreReport {
    const report: RestoreReport = { restored: [], kept: [] };
    for (const e of [...this.entries.values()].reverse()) {
      const now = this.read(e.rel);
      const untouched = now !== null && now.equals(e.written);
      if (!untouched && !e.ours) {
        report.kept.push(e.rel);
        continue;
      }
      const p = this.abs(e.rel);
      if (e.original === null) {
        if (now !== null) unlinkSync(p);
      } else {
        writeFileSync(p, e.original);
      }
      report.restored.push(e.rel);
    }
    this.entries.clear();
    return report;
  }
}

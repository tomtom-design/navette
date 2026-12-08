import { StringDecoder } from 'node:string_decoder';

const LF = 10;
const CR = 13;

/**
 * Incremental line splitter for process output. Handles UTF-8 sequences split across chunks,
 * `\n`, `\r\n` and bare `\r` (progress bars from rsync/wp-cli rewrite the line with `\r`;
 * each non-empty `\r`-terminated segment is emitted as its own line).
 */
export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: Buffer | string): void {
    const text = this.pending + (typeof chunk === 'string' ? chunk : this.decoder.write(chunk));
    let start = 0;
    let i = 0;
    for (; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c === LF) {
        this.onLine(text.slice(start, i));
        start = i + 1;
      } else if (c === CR) {
        if (i + 1 >= text.length) break; // need the next char to tell \r\n from a bare \r
        if (text.charCodeAt(i + 1) === LF) {
          this.onLine(text.slice(start, i));
          i++;
        } else if (i > start) {
          this.onLine(text.slice(start, i));
        }
        start = i + 1;
      }
    }
    this.pending = text.slice(start);
  }

  /** Flush any trailing partial line. */
  end(): void {
    let text = this.pending + this.decoder.end();
    this.pending = '';
    if (text.endsWith('\r')) text = text.slice(0, -1);
    if (text.length > 0) this.onLine(text);
  }
}

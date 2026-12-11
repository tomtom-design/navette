import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRedactor, exec, ExecError, formatCommand, LineSplitter } from '../src/index.js';
import type { LogLevel, LogSink, LogStream } from '../src/index.js';

const NODE = process.execPath;

class MemorySink implements LogSink {
  lines: Array<{ level: LogLevel; message: string; stream: LogStream | undefined }> = [];
  log(level: LogLevel, message: string, opts?: { stream?: LogStream }): void {
    this.lines.push({ level, message, stream: opts?.stream });
  }
  text(stream?: LogStream): string[] {
    return this.lines.filter((l) => !stream || l.stream === stream).map((l) => l.message);
  }
}

describe('createRedactor', () => {
  it('masks secrets, their URL-encoded form, longest first', () => {
    const r = createRedactor(['p@ss word', 'p@ss', '', undefined]);
    expect(r('a p@ss word b p@ss c p%40ss%20word')).toBe('a *** b *** c ***');
    expect(createRedactor([])('unchanged')).toBe('unchanged');
  });
});

describe('LineSplitter', () => {
  it('handles chunk boundaries, CRLF, bare CR and split UTF-8', () => {
    const out: string[] = [];
    const s = new LineSplitter((l) => out.push(l));
    const utf8 = Buffer.from('é\n');
    s.push('one\r');
    s.push('\ntwo\npart');
    s.push('ial\r10%\r20%\r\n');
    s.push(utf8.subarray(0, 1));
    s.push(utf8.subarray(1));
    s.push('\ntail');
    s.end();
    expect(out).toEqual(['one', 'two', 'partial', '10%', '20%', 'é', '', 'tail']);
  });
});

describe('exec', () => {
  it('streams stdout/stderr lines to the log sink and captures output', async () => {
    const sink = new MemorySink();
    const res = await exec(NODE, ['-e', 'console.log("hello"); console.error("warn line"); console.log("bye")'], {
      log: sink,
      stderrLevel: 'warn',
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('hello\nbye\n');
    expect(res.stderr).toBe('warn line\n');
    expect(sink.text('stdout')).toEqual(['hello', 'bye']);
    expect(sink.lines.find((l) => l.stream === 'stderr')).toEqual({ level: 'warn', message: 'warn line', stream: 'stderr' });
    expect(sink.text('system')[0]).toMatch(/^\$ .*node -e/);
  });

  it('never uses a shell: metacharacters are passed literally', async () => {
    const res = await exec(NODE, ['-e', 'console.log(process.argv[1])', '$(echo pwned); rm -rf /tmp/nothing']);
    expect(res.stdout).toBe('$(echo pwned); rm -rf /tmp/nothing\n');
  });

  it('redacts secrets from logged lines, the logged command and error messages', async () => {
    const secret = 'hunter2-SECRET';
    const sink = new MemorySink();
    const err = await exec(NODE, ['-e', 'console.log("pw=" + process.argv[1]); console.error("bad " + process.argv[1]); process.exit(3)', secret], {
      log: sink,
      redact: [secret],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExecError);
    const e = err as ExecError;
    expect(e.code).toBe('EXEC_NONZERO');
    expect(e.result?.exitCode).toBe(3);
    expect(e.message).not.toContain(secret);
    expect(e.message).toContain('bad ***');
    const all = sink.lines.map((l) => l.message).join('\n');
    expect(all).not.toContain(secret);
    expect(all).toContain('pw=***');
    expect(sink.text('system')[0]).toContain('***');
  });

  it('passes env and cwd, and accepts custom ok exit codes', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'navette-exec-'));
    try {
      const res = await exec(NODE, ['-e', 'console.log(process.env.NAV_X + " " + process.cwd()); process.exit(2)'], {
        cwd,
        env: { NAV_X: 'yes' },
        okExitCodes: [0, 2],
      });
      expect(res.exitCode).toBe(2);
      expect(res.stdout.trim()).toMatch(new RegExp(`^yes .*${path.basename(cwd)}$`));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('writes stdin input', async () => {
    const res = await exec(NODE, ['-e', 'process.stdin.on("data", d => process.stdout.write(String(d).toUpperCase()))'], {
      input: 'piped\n',
    });
    expect(res.stdout).toBe('PIPED\n');
  });

  it('pipes raw stdout to a stream and resolves after it is flushed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'navette-exec-'));
    try {
      const file = path.join(dir, 'out.txt');
      const sink = new MemorySink();
      await exec(NODE, ['-e', 'for (let i = 0; i < 1000; i++) console.log("row " + i)'], {
        stdoutTo: createWriteStream(file),
        log: sink,
      });
      const content = await readFile(file, 'utf8');
      expect(content.split('\n')).toHaveLength(1001);
      expect(sink.text('stdout')).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('kills the process on abort', async () => {
    const ac = new AbortController();
    const started = Date.now();
    const p = exec(NODE, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], {
      signal: ac.signal,
      onLine: (l) => {
        if (l === 'ready') ac.abort();
      },
    });
    await expect(p).rejects.toMatchObject({ code: 'EXEC_ABORTED', name: 'AbortError' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(exec(NODE, ['-e', ''], { signal: ac.signal })).rejects.toMatchObject({ code: 'EXEC_ABORTED' });
  });

  it('escalates to SIGKILL after the grace period on timeout', async () => {
    // A shell that ignores SIGTERM from its first command (the ignore survives `exec`): ready within ms, so a
    // 2 s timeout cannot reach it first, however loaded the machine (a node child needed more than the 0.3 s
    // it had under load, and died of the SIGTERM before it set its handler).
    const p = exec('/bin/sh', ['-c', "trap '' TERM; echo x; exec sleep 600"], { timeoutMs: 2_000, killGraceMs: 200 });
    const err = (await p.catch((e: unknown) => e)) as ExecError;
    expect(err.code).toBe('EXEC_TIMEOUT');
    expect(err.result?.stdout).toBe('x\n'); // it ignored SIGTERM before the timeout
    expect(err.result?.signal).toBe('SIGKILL');
  });

  it('reports spawn failures', async () => {
    await expect(exec('/nonexistent/navette-binary', [])).rejects.toMatchObject({ code: 'EXEC_SPAWN_FAILED' });
  });

  it('formats commands for display with quoting', () => {
    expect(formatCommand('wp', ['search-replace', 'https://a.test', "it's", ''])).toBe(
      `wp search-replace https://a.test 'it'\\''s' ''`,
    );
  });
});

describe('exec killProcessGroup', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('kills grandchildren on abort when killProcessGroup is set', async () => {
    const controller = new AbortController();
    let grandchild = 0;
    const p = exec('/bin/sh', ['-c', 'sleep 30 & echo $!; wait'], {
      signal: controller.signal,
      killProcessGroup: true,
      onLine: (line) => {
        grandchild = Number(line);
        controller.abort();
      },
    });
    await expect(p).rejects.toMatchObject({ code: 'EXEC_ABORTED' });
    expect(grandchild).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(alive(grandchild)).toBe(false);
  });

  it('without it, only the direct child is signalled (default behaviour unchanged)', async () => {
    const controller = new AbortController();
    let grandchild = 0;
    const p = exec('/bin/sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!; wait'], {
      signal: controller.signal,
      onLine: (line) => {
        grandchild = Number(line);
        controller.abort();
      },
    });
    await expect(p).rejects.toMatchObject({ code: 'EXEC_ABORTED' });
    expect(alive(grandchild)).toBe(true);
    process.kill(grandchild, 'SIGKILL');
  });

  it('resolves normally for a successful command', async () => {
    const res = await exec('/bin/sh', ['-c', 'echo ok'], { killProcessGroup: true });
    expect(res.stdout).toBe('ok\n');
  });
});

describe('exec settleOnExitMs (T176)', () => {
  /** A child that prints, leaves a background process holding stdout/stderr open, and exits `code`. */
  const leaver = (code: number): string[] => ['-c', `sleep 3 & echo "out line"; echo "err line" >&2; printf 'no newline'; exit ${code}`];

  it('settles once the process exited plus the drain, with the output so far, though its pipes stay open', async () => {
    const t0 = Date.now();
    const res = await exec('/bin/sh', leaver(0), { settleOnExitMs: 200, killProcessGroup: true });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(res).toMatchObject({ exitCode: 0, stdout: 'out line\nno newline\n', stderr: 'err line\n' });
    const failed = await exec('/bin/sh', leaver(3), { settleOnExitMs: 200 }).then(
      () => undefined,
      (e: unknown) => e as ExecError,
    );
    expect(failed).toMatchObject({ code: 'EXEC_NONZERO', result: { exitCode: 3, stderr: 'err line\n' } });
  });

  it('without it, exec waits for the pipes to close (default behaviour unchanged)', async () => {
    const t0 = Date.now();
    await exec('/bin/sh', ['-c', 'sleep 1 & echo hi'], {});
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });

  it('a process that closes its pipes settles at once, as before', async () => {
    const t0 = Date.now();
    const res = await exec('/bin/sh', ['-c', 'echo ok'], { settleOnExitMs: 5000 });
    expect(res.stdout).toBe('ok\n');
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});


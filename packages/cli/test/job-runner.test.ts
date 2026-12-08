import { describe, expect, it } from 'vitest';
import { exec } from '@navette/core';
import type { JobContext, JobEvent, LogLevel, LogStream } from '@navette/core';
import { printJobEvent, runJob } from '../src/job-runner.js';
import type { CliIO } from '../src/io.js';

function memoryIO(): CliIO & { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out: (t) => out.push(t), err: (t) => err.push(t), env: {}, stdout: () => out.join('\n'), stderr: () => err.join('\n') };
}

const base = { jobId: 'j1', ts: 0 };
let seq = 0;
/** A recorded log event, as the job log actually emits it. */
function logEvent(level: LogLevel, message: string, stream: LogStream): JobEvent {
  return { ...base, seq: ++seq, type: 'log', level, stream, message };
}

describe('printJobEvent: a recorded sequence of job events', () => {
  it('by default hides command echoes, raw child stdout/stderr and debug logs, but keeps headers, warnings, errors and system narration', () => {
    const io = memoryIO();
    printJobEvent({ ...base, seq: ++seq, type: 'step-start', stepId: 's1', title: 'Connect to staging' }, io);
    printJobEvent(logEvent('info', 'Connecting to staging', 'system'), io);
    printJobEvent(logEvent('debug', '$ ssh -F /tmp/navette-ssh-config acmeprod@example.ssh.wpengine.net', 'system'), io);
    printJobEvent(logEvent('debug', 'NAVETTE_JSON:{"home":"https://acme.com","prefix":"wp_"}', 'stdout'), io);
    printJobEvent(logEvent('debug', JSON.stringify([{ Name: 'wp_options', Size: '1.2 KiB' }]), 'stdout'), io);
    printJobEvent(logEvent('info', 'wp_options\nwp_posts', 'stdout'), io);
    printJobEvent(logEvent('warn', 'some remote files could not be backed up', 'stderr'), io);
    printJobEvent(logEvent('error', 'boom', 'system'), io);
    printJobEvent({ ...base, seq: ++seq, type: 'step-end', stepId: 's1', status: 'succeeded' }, io);

    expect(io.stderr()).toContain('==> Connect to staging');
    expect(io.stderr()).toContain('Connecting to staging');
    expect(io.stderr()).toContain('warn: some remote files could not be backed up');
    expect(io.stderr()).toContain('error: boom');

    expect(io.stdout()).toBe('');
    const combined = io.stdout() + io.stderr();
    expect(combined).not.toContain('$ ssh');
    expect(combined).not.toContain('NAVETTE_JSON');
    expect(combined).not.toContain('wp_options');
  });

  it('--verbose shows the command echoes and raw child output too', () => {
    const io = memoryIO();
    printJobEvent(logEvent('debug', '$ ssh -F /tmp/navette-ssh-config acmeprod@example.ssh.wpengine.net', 'system'), io, true);
    printJobEvent(logEvent('debug', 'NAVETTE_JSON:{"home":"https://acme.com"}', 'stdout'), io, true);
    printJobEvent(logEvent('info', 'wp_options\nwp_posts', 'stdout'), io, true);

    expect(io.stderr()).toContain('$ ssh');
    expect(io.stdout()).toContain('NAVETTE_JSON');
    expect(io.stdout()).toContain('wp_options');
  });
});

describe('runJob: real exec() through the job log', () => {
  it('hides the command echo and raw stdout by default; step headers still show', async () => {
    const io = memoryIO();
    const task = (ctx: JobContext) =>
      ctx.step('Probe', () => exec(process.execPath, ['-e', 'console.log("NAVETTE_JSON:" + JSON.stringify({ ok: true }))'], { log: ctx, stdoutLevel: 'debug' }));
    await runJob(io, 'test.probe', 'probe staging', task, false);

    expect(io.stderr()).toContain('==> Probe');
    expect(io.stdout()).toBe('');
    expect(io.stderr()).not.toMatch(/\$ .*node/);
    expect(io.stderr()).not.toContain('NAVETTE_JSON');
  });

  it('--verbose shows the command echo (debug/system) and the raw stdout (debug/stdout)', async () => {
    const io = memoryIO();
    const task = (ctx: JobContext) =>
      exec(process.execPath, ['-e', 'console.log("NAVETTE_JSON:" + JSON.stringify({ ok: true }))'], { log: ctx, stdoutLevel: 'debug' });
    await runJob(io, 'test.probe', 'probe staging', task, true);

    expect(io.stderr()).toMatch(/\$ .*node -e/);
    expect(io.stdout()).toContain('NAVETTE_JSON');
  });

  it('a failed command is hidden live by default, but its stderr still reaches the user in the thrown error', async () => {
    const io = memoryIO();
    const task = (ctx: JobContext) => exec(process.execPath, ['-e', 'console.error("boom detail"); process.exit(1)'], { log: ctx });
    await expect(runJob(io, 'test.fail', 'fail', task, false)).rejects.toThrow(/boom detail/);
    expect(io.stdout() + io.stderr()).not.toContain('boom detail');
  });
});

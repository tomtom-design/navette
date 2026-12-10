/*
 * T118 (engine T116, CONTRACTS.md#ftp-real-host-followups "T116 additions"):
 *  - a files-only push WITH deletes onto a genuine public-URL mismatch is a plan blocker on any environment
 *    (SYNC_BLOCKED at execute): the preview says so in plain words, keeps core's way out ("push without
 *    deleting") and offers it on an unprotected environment; the demo backend applies the same rule;
 *  - a remote DB import interrupted after it started (DB_IMPORT_FAILED, details.importStarted) reads like the
 *    import timeout: the database may be partly imported, core's message names the backup taken before the push;
 *    the demo's NAVETTE_DEMO_SYNC=import-interrupted, with core's minute heartbeat lines in the job log.
 */
import { readFile, rm } from 'node:fs/promises';
import { bridgeSiteCheck, NavetteError, serializeError, sftpEndpointLabel } from '@navette/core';
import type { Environment, SftpHost, SyncRequest } from '@navette/core';
import { afterEach, describe, expect, it } from 'vitest';
import { shortReason } from '../src/main/job-notification.js';
import { parseHeader } from '../src/main/service/job-logs.js';
import { rendererJobError } from '../src/main/service/sftp.js';
import { DEMO_SYNC_HOME_ENV, MISMATCH_DELETES_REFUSED } from '../src/main/service/demo/sync.js';
import { homeHostBlockerText } from '../src/shared/sftp.js';
import { planBlockers, planWarnings, publicUrlView, syncProblem } from '../src/shared/sync-view.js';
import { dbImportInterruptedDetailsOf, transportErrorDetails } from '../src/shared/transport-errors.js';
import { createTestService, siteInput, wpeEnv } from './helpers.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

const BARE = 'https://harbor.example';
const STAGING = 'https://staging.harbor.example';

function sftpHost(extra: Partial<SftpHost> = {}): SftpHost {
  return { type: 'sftp', host: 'files.harbor.example', user: 'harbor', root: '/var/www/harbor', secretRef: 'op://Private/Harbor SFTP/password', publicUrl: BARE, ...extra };
}
const PROD: Environment = { id: 'env_prod', name: 'production', url: BARE, host: sftpHost() };
const DEV: Environment = { id: 'env_dev', name: 'development', url: BARE, host: sftpHost({ root: '/var/www/harbor-dev' }) };

/** Core's files-push text of another site's WordPress (bridgeSiteCheck), for the development root. */
function filesPushMessage(root = DEV.host.type === 'sftp' ? DEV.host.root : ''): string {
  const check = bridgeSiteCheck(sftpEndpointLabel(sftpHost({ root })), BARE, STAGING);
  if (check.relation !== 'mismatch') throw new Error('expected another site');
  return check.filesPushMessage;
}

const push = (envId: string, del: boolean): SyncRequest => ({ siteId: 'site_acme', envId, direction: 'push', files: { paths: ['wp-content'], delete: del } });

async function mismatchService() {
  const t = await createTestService({ sites: (fx) => [siteInput(fx, 'acme', [PROD, DEV])], running: ['site_acme'], syncEnv: { [DEMO_SYNC_HOME_ENV]: 'other-site' } });
  cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
  return t;
}

describe('files-only push with deletes onto another site’s WordPress (engine T116)', () => {
  it('core’s refusal text, word for word in the demo (drift guard on core’s source)', async () => {
    expect(MISMATCH_DELETES_REFUSED).toBe('A push that deletes files is refused there, on any environment: fix the environment settings, or push without deleting');
    const engine = await readFile(new URL('../../../packages/core/src/sync/engine.ts', import.meta.url), 'utf8');
    expect(engine).toContain(`'${MISMATCH_DELETES_REFUSED}'`);
    expect(engine).toContain('`${check.filesPushMessage}. ${MISMATCH_DELETES_REFUSED}`');
  });

  it('demo: blocked on an unprotected environment with core’s text, refused at run; without deletes only a warning', async () => {
    const t = await mismatchService();
    const plan = await t.service.sync.plan(push('env_dev', true));
    expect(plan.detectedPublicUrl).toEqual({ url: STAGING, relation: 'mismatch' });
    expect(plan.blockers).toEqual([`${filesPushMessage()}. ${MISMATCH_DELETES_REFUSED}`]);
    expect(plan.warnings.join('\n')).not.toMatch(/home URL on/);
    await expect(t.service.sync.execute(plan.id)).rejects.toMatchObject({ code: 'SYNC_BLOCKED' });

    const keep = await t.service.sync.plan(push('env_dev', false));
    expect(keep.blockers).toEqual([]);
    expect(keep.warnings).toContain(filesPushMessage());

    // A pull that deletes writes only on this Mac: a warning, as in core.
    const pull = await t.service.sync.plan({ ...push('env_dev', true), direction: 'pull' });
    expect(pull.blockers).toEqual([]);
  });

  it('the box: why in plain words and “Push Without Deleting” (unprotected only); without the box, core’s way out kept', async () => {
    const t = await mismatchService();
    const plan = await t.service.sync.plan(push('env_dev', true));
    const view = publicUrlView(plan, DEV);
    expect(view).toEqual({
      relation: 'mismatch',
      blocks: true,
      publicUrl: BARE,
      detectedUrl: STAGING,
      title: 'Cannot run: the WordPress in this folder answers at another address',
      detail: 'Navette won’t delete files in a folder that may be another site’s. Push without deleting, or check the server folder, then edit the environment so both point at the same site.',
      action: 'Edit Environment',
      withoutDeleting: 'Push Without Deleting',
    });
    // The box says it: not listed again (Push stays disabled on plan.blockers).
    expect(planBlockers(plan, view)).toEqual([]);
    expect(planWarnings(plan, view).map((w) => w.message)).toEqual([expect.stringMatching(/^\d+ file\(s\) will be DELETED on development$/)]);
    const plain =
      'The WordPress in this root belongs to staging.harbor.example, not to harbor.example (the public URL). Navette won’t delete files in a folder that may be another site’s, on any environment: fix the WordPress root or the public URL in the environment’s settings so both point at the same site, or push without deleting.';
    expect(planBlockers(plan)).toEqual([plain]);
    expect(homeHostBlockerText(plan.blockers[0]!)).toBe(plain);

    // Without deletes: the yellow box, no Push Without Deleting.
    const keep = await t.service.sync.plan(push('env_dev', false));
    const keepView = publicUrlView(keep, DEV);
    expect(keepView).toMatchObject({ relation: 'mismatch', blocks: false });
    expect(keepView).not.toHaveProperty('withoutDeleting');
  });

  it('protected: blocked either way, so no Push Without Deleting; its words name writes and deletes', async () => {
    const t = await mismatchService();
    const plan = await t.service.sync.plan(push('env_prod', true));
    expect(plan.blockers).toEqual([`${filesPushMessage('/var/www/harbor')}. ${MISMATCH_DELETES_REFUSED}`]);
    const view = publicUrlView(plan, PROD);
    expect(view).toMatchObject({
      relation: 'mismatch',
      blocks: true,
      detail: 'Navette won’t write or delete files on a protected environment whose folder may be another site’s. Check the server folder, then edit the environment so both point at the same site.',
    });
    expect(view).not.toHaveProperty('withoutDeleting');
    // Still blocked without deletes (protected), with the files text.
    const keep = await t.service.sync.plan(push('env_prod', false));
    expect(keep.blockers).toEqual([filesPushMessage('/var/www/harbor')]);
  });

  it('refused at run (core re-checks the live environment): plain words in Activity, the log viewer and notifications', () => {
    const message = `Sync blocked: ${filesPushMessage()}. ${MISMATCH_DELETES_REFUSED}`;
    const p = syncProblem('SYNC_BLOCKED', 'sftp', { direction: 'push', envName: 'development', message })!;
    expect(p).toEqual({
      title: 'Stopped before changing anything: the WordPress in this folder answers at another address',
      fix: homeHostBlockerText(message),
      replacesMessage: true,
    });
    expect(p.fix).toMatch(/or push without deleting\.$/);
    expect(shortReason({ name: 'NavetteError', code: 'SYNC_BLOCKED', message }, { hostType: 'sftp' })).toBe(p.title);
    // Any other SYNC_BLOCKED (main's "This push cannot run: …", deploys): no words of ours, the message as it is.
    expect(syncProblem('SYNC_BLOCKED', 'wpengine', { message: 'This push cannot run: Install name missing' })).toBeUndefined();
  });
});

describe('remote DB import interrupted after it started (DB_IMPORT_FAILED, importStarted)', () => {
  const LABEL = 'deploy@dev.harbor.example:/srv/www';
  const BACKUP = '/Users/x/Library/Application Support/Navette/backups/acme/20261210T101500Z-development-pre-push.sql.gz';
  const dropped = {
    code: 'DB_IMPORT_FAILED',
    message: `The ssh connection to ${LABEL} ended during the database import (ssh exit code 255: client_loop: send disconnect: Broken pipe). The database on ${LABEL} may be partially imported (the import may also still be running): check the site before syncing again. Its database from before the push is backed up in ${BACKUP}`,
    details: { importStarted: true, backup: BACKUP },
  };
  const wpCli = {
    code: 'DB_IMPORT_FAILED',
    message: `The database import on ${LABEL} failed (exit code 1: ERROR 1064 (42000) at line 88). The database on ${LABEL} may be partially imported: check the site before syncing again. Its database from before the push is backed up in ${BACKUP}`,
    details: { importStarted: true, backup: BACKUP },
  };
  const TIMEOUT_REPORT = 'The database may be only partly imported. Its copy from before the push is backed up in the file the error names: check the site, and restore that backup if it is broken.';

  it('reads like the import timeout: partly imported, core’s message (with the backup path) kept on screen', () => {
    const a = syncProblem(dropped.code, 'ssh', { direction: 'push', details: dropped.details, message: dropped.message })!;
    expect(a).toEqual({ title: 'The connection to the server dropped during the database import', fix: TIMEOUT_REPORT });
    expect(a).not.toHaveProperty('replacesMessage');
    const b = syncProblem(wpCli.code, 'wpengine', { direction: 'push', details: wpCli.details, message: wpCli.message })!;
    expect(b).toEqual({ title: 'The database import failed on the server', fix: TIMEOUT_REPORT });
    // The same report as the import timeout's.
    const timeout = syncProblem('SYNC_STEP_TIMEOUT', 'ssh', {
      details: { step: 'db-import', seconds: 21_600, endpoint: LABEL, importStarted: true, backup: BACKUP },
      message: `Timed out after 21600 s while importing the database on ${LABEL}`,
    })!;
    expect(timeout.fix).toBe(TIMEOUT_REPORT);
    // No backup (none taken): still says it may be partly imported.
    expect(syncProblem(dropped.code, 'ssh', { details: { importStarted: true }, message: dropped.message })?.fix).toBe(
      'The database may be only partly imported. Check the site before syncing again.',
    );
    // A DB_IMPORT_FAILED that never started the import (or an older core): no words of ours.
    expect(syncProblem('DB_IMPORT_FAILED', 'ssh', { message: 'mysql said no' })).toBeUndefined();
    expect(syncProblem('DB_IMPORT_FAILED', 'ssh', { details: { importStarted: 'yes' }, message: 'x' })).toBeUndefined();
    // Notifications: the title.
    expect(shortReason({ name: 'NavetteError', ...dropped }, { hostType: 'ssh' })).toBe('The connection to the server dropped during the database import');
  });

  it('details validated on their way to the renderer and into saved logs; bad fields dropped', () => {
    expect(dbImportInterruptedDetailsOf(dropped)).toEqual({ importStarted: true, backup: BACKUP });
    expect(transportErrorDetails(dropped)).toEqual({ importStarted: true, backup: BACKUP });
    expect(transportErrorDetails({ code: 'DB_IMPORT_FAILED', details: { importStarted: true, backup: 42, extra: 'x' } })).toEqual({ importStarted: true });
    expect(transportErrorDetails({ code: 'DB_IMPORT_FAILED', details: { backup: BACKUP } })).toBeUndefined();
    expect(transportErrorDetails({ code: 'SYNC_BLOCKED', details: { importStarted: true } })).toBeUndefined();
    expect(rendererJobError(serializeError(new NavetteError('DB_IMPORT_FAILED', dropped.message, { details: dropped.details })), 'F', 'x').details).toEqual({
      importStarted: true,
      backup: BACKUP,
    });
    const head = [
      'Navette job log',
      'Kind:        sync.push',
      'Job:         job_1',
      'Status:      failed',
      `Error:       DB_IMPORT_FAILED: ${dropped.message}`,
      `Details:     ${JSON.stringify(dropped.details)}`,
    ].join('\n');
    expect(parseHeader(head)?.error).toEqual({ code: 'DB_IMPORT_FAILED', message: dropped.message, details: { importStarted: true, backup: BACKUP } });
  });

  it('demo NAVETTE_DEMO_SYNC=import-interrupted: a database push over SSH ends like core’s (heartbeats, warning, error with the backup)', async () => {
    const t = await createTestService({
      running: ['site_acme'],
      syncEnv: { NAVETTE_DEMO_SYNC: 'import-interrupted' },
      sites: (fx) => [siteInput(fx, 'acme', [wpeEnv('env_stg', 'staging', 'acmestg'), DEV])],
    });
    cleanup.push(() => rm(t.fx.base, { recursive: true, force: true }));
    const plan = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'push', db: { mode: 'full' } });
    const job = await t.service.sync.execute(plan.id);
    const snap = await t.service.hub.manager.get(job.id)!.done;
    expect(snap.status).toBe('failed');
    const label = 'acmestg@acmestg.ssh.wpengine.net:/sites/acmestg';
    const backup = (snap.error?.details as { backup?: string } | undefined)?.backup ?? '';
    expect(backup).toMatch(/^backups\/acme\/\d{8}T\d{6}-staging-pre-push\.sql\.gz$/);
    expect(snap.error).toMatchObject({
      code: 'DB_IMPORT_FAILED',
      message: `The ssh connection to ${label} ended during the database import (ssh exit code 255: client_loop: send disconnect: Broken pipe). The database on ${label} may be partially imported (the import may also still be running): check the site before syncing again. Its database from before the push is backed up in ${backup}`,
      details: { importStarted: true, backup },
    });
    const lines = t.service.hub.manager
      .get(job.id)!
      .getEvents()
      .flatMap((e) => (e.type === 'log' ? [`${e.level} ${e.message}`] : []));
    expect(lines).toEqual(
      expect.arrayContaining([
        'info Still importing the database on the remote (1 min)…',
        'info Still importing the database on the remote (2 min)…',
        `warn The import may still be running on ${label}: check the site before syncing again`,
      ]),
    );
    const [entry] = await t.service.sync.history('site_acme');
    expect(entry).toMatchObject({ status: 'failed', envName: 'staging', direction: 'push', jobId: job.id });

    // Files only, a pull, or an SFTP push (its import goes through the DB bridge, not SSH): unaffected.
    const files = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'push', files: { paths: ['wp-content/themes'] } });
    expect((await t.service.hub.manager.get((await t.service.sync.execute(files.id)).id)!.done).status).toBe('succeeded');
    const pull = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_stg', direction: 'pull', db: { mode: 'full' } });
    expect((await t.service.hub.manager.get((await t.service.sync.execute(pull.id)).id)!.done).status).toBe('succeeded');
    const sftp = await t.service.sync.plan({ siteId: 'site_acme', envId: 'env_dev', direction: 'push', db: { mode: 'full' } });
    expect((await t.service.hub.manager.get((await t.service.sync.execute(sftp.id)).id)!.done).status).toBe('succeeded');
  });
});

/* In-memory WpeApiClient for sync engine / CLI tests. Records calls (optionally into a shared list). */
import type { WpeApiClient, WpeBackup, WpeCacheType, WpeInstall } from '../../src/index.js';

export class FakeWpeApi implements WpeApiClient {
  notificationEmail: string | undefined = 'ops@example.com';
  installs: WpeInstall[] = [];
  failBackup: Error | undefined;
  failPurge: Partial<Record<WpeCacheType, Error>> = {};

  /** `calls` may be shared with a FakeTransport to assert the global order. */
  constructor(readonly calls: string[] = []) {}

  testConnection(): Promise<{ ok: true; accountCount: number }> {
    this.calls.push('wpe:testConnection');
    return Promise.resolve({ ok: true, accountCount: 1 });
  }

  listInstalls(filter: { siteId?: string } = {}): Promise<WpeInstall[]> {
    this.calls.push(`wpe:listInstalls:${filter.siteId ?? ''}`);
    return Promise.resolve(filter.siteId ? this.installs.filter((i) => i.siteId === filter.siteId) : this.installs);
  }

  createBackup(installName: string, description: string): Promise<{ id: string }> {
    this.calls.push(`wpe:createBackup:${installName}:${description}`);
    return this.failBackup ? Promise.reject(this.failBackup) : Promise.resolve({ id: 'bk-1' });
  }

  waitForBackup(installName: string, backupId: string, opts: { timeoutMs: number }): Promise<WpeBackup> {
    this.calls.push(`wpe:waitForBackup:${installName}:${backupId}:${opts.timeoutMs}`);
    return Promise.resolve({ id: backupId, status: 'completed' });
  }

  purgeCache(installName: string, type: WpeCacheType): Promise<void> {
    this.calls.push(`wpe:purgeCache:${installName}:${type}`);
    const err = this.failPurge[type];
    return err ? Promise.reject(err) : Promise.resolve();
  }
}

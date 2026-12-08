import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertScreenshotDataDir, stageScreenshotFixture } from '../src/main/screenshot-fixture.js';
import { createBackends } from '../src/main/service/select.js';
import { createNavetteService } from '../src/main/service/service.js';
import type { NavetteServiceHost } from '../src/main/service/service.js';
import { SHOT_SITES } from '../src/shared/screenshots.js';
import type { ShotSiteRole } from '../src/shared/screenshots.js';
import { FakeShell } from './helpers.js';

/** A service on demo engines over a fresh data dir with screenshot mode's synthetic sites. */
async function staged() {
  const base = await mkdtemp(path.join(tmpdir(), 'navette-shots-'));
  const home = path.join(base, 'home');
  const dataDir = path.join(base, 'data');
  const fixture = await stageScreenshotFixture({ dataDir, localDirSet: false, home });
  const created = createBackends('demo', { listSites: () => service.registry.listSites(), dataDir, demoSpeed: 0, demoInitial: fixture.demo });
  const service: NavetteServiceHost = createNavetteService({
    dataDir,
    backends: created.backends,
    shell: new FakeShell(),
    local: { dataDir: fixture.localDir!, logsDir: fixture.localLogsDir! },
    app: { name: 'Navette', version: '0', electron: '', isDev: true, screenshotMode: true },
    home,
  });
  const id = async (role: ShotSiteRole) => (await service.registry.getSite(SHOT_SITES[role]))!.id;
  return { base, home, dataDir, fixture, service, id, resetDemo: created.resetDemo! };
}

describe('screenshot mode data (synthetic sites)', () => {
  it('adds every site once, with its folder and theme', async () => {
    const t = await staged();
    const slugs = Object.values(SHOT_SITES);
    expect([...t.fixture.added].sort()).toEqual([...slugs].sort());
    expect((await t.service.registry.listSites()).map((s) => s.slug).sort()).toEqual([...slugs].sort());
    const theme = (await t.service.registry.getSite(SHOT_SITES.theme))!;
    expect(existsSync(path.join(theme.docroot, 'wp-content', 'themes', SHOT_SITES.theme, '.teams', 'teams.json'))).toBe(true);
    expect((await t.service.sites.theme(theme.id)).theme).toMatchObject({ slug: SHOT_SITES.theme });

    // Idempotent: an existing slug is left as it is (the e2e seed registers Atelier Nord itself).
    const again = await stageScreenshotFixture({ dataDir: t.dataDir, localDirSet: true, home: t.home });
    expect(again.added).toEqual([]);
    expect(again.localDir).toBeUndefined();
    expect(again.demo).toEqual(t.fixture.demo);
  });

  it('pins the demo states each scene needs', async () => {
    const t = await staged();
    const states = await t.service.setup.states();
    expect(states[await t.id('showcase')]).toBe('set-up');
    expect(states[await t.id('runtime')]).toBe('set-up');
    expect(states[await t.id('notSetUp')]).toBe('not-set-up');
    expect(states[await t.id('folderTaken')]).toBe('not-set-up');
    expect(states[await t.id('toSetUp')]).toBe('not-set-up');
    expect((await t.service.setup.plan(await t.id('folderTaken'))).copy).toMatchObject({ destinationExists: true });
    expect((await t.service.setup.plan(await t.id('toSetUp'))).blockers).toEqual([]);

    const running = await t.service.runtime.statusAll();
    for (const role of ['showcase', 'runtime', 'theme'] as const) expect(running[await t.id(role)]?.state).toBe('running');
    for (const role of ['stopped', 'sftp', 'notSetUp'] as const) expect(running[await t.id(role)]?.state).toBe('stopped');

    const needsInstall = (await t.service.registry.getSite(SHOT_SITES.needsInstall))!;
    expect(needsInstall.environments.every((e) => e.host.type === 'wpengine' && !e.host.install && !!e.host.wpeSiteId)).toBe(true);
  });

  it('resets the demo engines to the pinned states (each theme pass sets the same site up)', async () => {
    const t = await staged();
    const toSetUp = await t.id('toSetUp');
    const job = await t.service.setup.run(toSetUp);
    expect((await t.service.hub.manager.get(job.id)!.done).status).toBe('succeeded');
    expect((await t.service.setup.states())[toSetUp]).toBe('set-up');
    expect((await t.service.runtime.statusAll())[toSetUp]?.state).toBe('running');

    await t.resetDemo();
    expect((await t.service.setup.states())[toSetUp]).toBe('not-set-up');
    expect((await t.service.runtime.statusAll())[toSetUp]?.state).toBe('stopped');
  });

  it('lists its Local sites in the import wizard (imported ones as already in Navette)', async () => {
    const t = await staged();
    const plan = await t.service.import.planLocal();
    expect(plan.items).toHaveLength(8);
    expect(plan.items.filter((i) => i.action === 'create').map((i) => i.site.slug).sort()).toEqual(['patisserie-mireille', 'theatre-odyssee']);
  });

  it('refuses the real Navette data dir', () => {
    const home = '/Users/someone';
    expect(() => assertScreenshotDataDir(path.join(home, 'Library', 'Application Support', 'Navette'), home)).toThrow(/refuses the real Navette data/);
    expect(() => assertScreenshotDataDir(path.join(home, 'Library', 'Application Support', 'Navette', 'x'), home)).toThrow(/refuses/);
    expect(() => assertScreenshotDataDir('/private/tmp/scratch/data', home)).not.toThrow();
  });
});

/*
 * Site templates (T76): shared copies of core's step ids and titles, the command-line helpers, IPC validation
 * (save, Check, New Site's template choice), the store through the service (ids, masked URLs, remove), the
 * host command PATH passed as core's `extraPath` (Check and apply, over a fake core), New Site from a template on
 * the demo backend (its own `site.template` job, step ids, the failed commands scenario), the step states and the
 * result card, job logs and the failure notification. Never runs git, a command or DDEV.
 */
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as core from '@navette/core';
import { TemplateStore } from '@navette/core';
import type { CheckTemplateResult, JobEvent, JobSnapshot, Site, SiteTemplate, TemplateInputs, TemplateResult } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { jobNotification, mayNotify } from '../src/main/job-notification.js';
import { interruptRisk, jobLabel, siteLabels } from '../src/main/quit-guard.js';
import { DEMO_INSTALLED_COMMANDS, DEMO_TEMPLATES, DemoTemplates, MemoryTemplateStore } from '../src/main/service/demo/templates.js';
import { HostTools } from '../src/main/service/host-tools.js';
import { CoreTemplateBackend } from '../src/main/service/real/templates.js';
import type { CoreTemplateApi } from '../src/main/service/real/templates.js';
import { usableExtraPath } from '../src/main/service/templates.js';
import { LoginPathCache } from '../src/main/login-path.js';
import { isLoggedJobKind } from '../src/shared/job-logs.js';
import { slugify } from '../src/shared/new-site.js';
import type { NewSiteDraft } from '../src/shared/new-site.js';
import { SHOT_NEW_SITES } from '../src/shared/screenshots.js';
import {
  formatCommandLine,
  parseCommandLine,
  parseCommands,
  splitList,
  TEMPLATE_JOB_KIND,
  TEMPLATE_STEP_ORDER,
  TEMPLATE_STEP_TITLES,
  templateCard,
  templateJobMeta,
  templateStepStates,
  themeNameProblem,
  themeSlugProblem,
} from '../src/shared/templates.js';
import type { TemplateDraft, TemplateJobMeta } from '../src/shared/templates.js';
import { createTestService } from './helpers.js';
import type { ServiceFixture } from './helpers.js';

vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

const PASSWORD = 'Hx7-unique-Admin-Pa55word!';
const REPO_SECRET = 'tok3n-s3cret-value';

const draft = (over: Partial<TemplateDraft> = {}): TemplateDraft => ({
  name: 'Studio Starter',
  repo: { url: 'git@github.com:example-studio/studio-starter.git', branch: 'main' },
  themePath: 'wp-content/themes/studio-starter',
  copyPlugins: true,
  copyMuPlugins: false,
  replacements: [{ files: ['style.css'], find: 'Studio Starter', with: '{name}' }],
  gitMode: 'fresh',
  commands: [['npm', 'install']],
  activate: { theme: true, plugins: [] },
  ...over,
});

const blankDraft = (extra: Partial<NewSiteDraft> = {}): NewSiteDraft => ({
  name: 'Harbor Bakery',
  source: { kind: 'blank', locale: 'en_US', admin: { user: 'admin', email: 'you@example.com' } },
  ...extra,
});

const done = (t: ServiceFixture, jobId: string) => t.service.hub.manager.get(jobId)!.done;
const stepIds = (events: readonly JobEvent[]) => events.flatMap((e) => (e.type === 'step-start' && !e.parentStepId ? [e.stepId] : []));

/** Create a blank site from `templateId`; the create job and the template job, both ended. */
async function createWithTemplate(t: ServiceFixture, templateId: string, name = 'Harbor Bakery') {
  const plan = await t.service.sites.planNew(blankDraft({ name, template: { id: templateId, slug: 'harbor-theme', name: 'Harbor Theme' } }));
  expect(plan.blockers).toEqual([]);
  const create = await t.service.sites.create(plan.id, { adminPassword: PASSWORD, templateHash: plan.template!.hash });
  const created = await done(t, create.id);
  expect(created.status).toBe('succeeded');
  const templateJobId = (created.result as { templateJobId?: string }).templateJobId!;
  expect(templateJobId).toBeTruthy();
  const applied = await done(t, templateJobId);
  return { plan, create: created, template: applied, events: t.service.hub.events(templateJobId) };
}

/** Main's host command PATH (T94) as the login shell would give it. */
function hostTools(dirs: string[]): HostTools {
  const cache = new LoginPathCache(() => Promise.resolve({ dirs, source: 'login-shell' as const, shell: 'zsh', ms: 1 }));
  return new HostTools({ path: { get: () => cache.get(), refresh: () => cache.refresh() }, probe: { isExecutableFile: () => Promise.resolve(false), version: () => Promise.resolve(undefined) }, home: '/Users/someone' });
}

describe('shared template helpers', () => {
  it("copy core's job kind, step ids and titles (plain labels)", () => {
    expect(TEMPLATE_JOB_KIND).toBe(core.TEMPLATE_JOB_KIND);
    expect(TEMPLATE_STEP_ORDER).toEqual(core.TEMPLATE_STEP_IDS);
    expect(TEMPLATE_STEP_TITLES).toEqual(core.TEMPLATE_STEPS);
    expect(TEMPLATE_STEP_TITLES.commands).toBe('Run the template commands');
  });

  it('commands: one per line, quotes kept as one argument, shown back the same way', () => {
    expect(parseCommands('npm install\n\n  npm run build  \nnpx wp-scripts build "src/my file.js"')).toEqual({
      commands: [['npm', 'install'], ['npm', 'run', 'build'], ['npx', 'wp-scripts', 'build', 'src/my file.js']],
    });
    expect(parseCommandLine(`node -e 'console.log(1)'`)).toEqual(['node', '-e', 'console.log(1)']);
    expect(parseCommands('npm "install').problem).toMatch(/^Line 1:/);
    expect(formatCommandLine(['npx', 'build', 'src/my file.js'])).toBe('npx build "src/my file.js"');
    for (const argv of [['npm', 'run', 'build'], ['node', '-e', "console.log('x')"], ['a b', '']]) expect(parseCommandLine(formatCommandLine(argv))).toEqual(argv);
    expect(splitList(' starter-blocks, forms-pro ,,')).toEqual(['starter-blocks', 'forms-pro']);
  });

  it('theme folder and name rules (core refuses the same)', () => {
    expect(themeSlugProblem('harbor-theme')).toBeUndefined();
    expect(themeSlugProblem('Harbor Theme')).toBeTruthy();
    expect(themeSlugProblem('-x')).toBeTruthy();
    expect(themeSlugProblem('x'.repeat(65))).toBeTruthy();
    expect(themeNameProblem('Harbor Theme')).toBeUndefined();
    expect(themeNameProblem('  ')).toBeTruthy();
  });
});

describe('templates: IPC validation', () => {
  it('save and Check take a draft with every field of the contract; bad values are refused before the service', async () => {
    const t = await createTestService();
    const ok = await dispatch(t.service, 'templates.save', [draft()]);
    expect(ok).toMatchObject({ ok: true, value: { id: 'studio-starter', name: 'Studio Starter' } });

    const refused: Array<[string, unknown]> = [
      ['ext transport', draft({ repo: { url: 'ext::sh -c touch% /tmp/pwned' } })],
      ['http URL', draft({ repo: { url: 'http://example.com/x.git' } })],
      ['option-like URL', draft({ repo: { url: '-uhelp' } })],
      ['relative local path', draft({ repo: { url: '../starter' } })],
      ['option-like branch', draft({ repo: { url: 'https://example.com/x.git', branch: '--upload-pack=x' } })],
      ['theme path outside', draft({ themePath: '../../etc' })],
      ['theme path in .git', draft({ themePath: '.git/hooks' })],
      ['relative program', draft({ commands: [['./build.sh']] })],
      ['empty command', draft({ commands: [[]] })],
      ['replacement glob outside', draft({ replacements: [{ files: ['../wp-config.php'], find: 'x', with: 'y' }] })],
      ['plugin name', draft({ activate: { theme: true, plugins: ['../evil'] } })],
      ['multi-line name', draft({ name: 'Studio\nStarter' })],
      ['unknown key', { ...draft(), hooks: true }],
      ['missing field', { ...draft(), gitMode: undefined }],
      ['bad id', draft({ id: 'Not An Id!' })],
    ];
    for (const [what, value] of refused) {
      const save = await dispatch(t.service, 'templates.save', [value]);
      expect(save.ok, what).toBe(false);
      expect((await dispatch(t.service, 'templates.check', [value])).ok, what).toBe(false);
    }
    expect((await dispatch(t.service, 'templates.remove', ['../x'])).ok).toBe(false);
    expect((await t.service.templates.list()).map((x) => x.id)).toEqual([...DEMO_TEMPLATES.map((x) => x.id), 'studio-starter']);
  });

  it("New Site's template choice: a known shape, a valid theme folder, only on a blank site", async () => {
    const t = await createTestService();
    const choice = { id: 'atelier-starter', slug: 'harbor-theme', name: 'Harbor Theme' };
    expect((await dispatch(t.service, 'sites.planNew', [blankDraft({ template: choice })])).ok).toBe(true);
    for (const bad of [
      { ...choice, slug: 'Harbor Theme' },
      { ...choice, slug: '../themes' },
      { ...choice, name: '' },
      { ...choice, name: 'a\nb' },
      { ...choice, extra: 1 },
      { id: 'atelier-starter', slug: 'harbor-theme' },
    ]) {
      expect((await dispatch(t.service, 'sites.planNew', [blankDraft({ template: bad as never })])).ok, JSON.stringify(bad)).toBe(false);
    }
    const env = { name: 'Studio Lumen', source: { kind: 'environment', environment: { name: 'production', host: { type: 'wpengine', install: 'studiolumen' } } }, template: choice };
    const refused = await dispatch(t.service, 'sites.planNew', [env]);
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('only applies to a blank site');
  });
});

describe('templates: the store through the service', () => {
  it('derives a free id from the name, keeps it on edit, and removes', async () => {
    const t = await createTestService();
    const a = await t.service.templates.save(draft());
    const b = await t.service.templates.save(draft());
    expect([a.id, b.id]).toEqual(['studio-starter', 'studio-starter-2']);
    const edited = await t.service.templates.save({ ...draft({ name: 'Studio Starter v2', themePath: '.' }), id: a.id });
    expect(edited).toMatchObject({ id: 'studio-starter', name: 'Studio Starter v2', themePath: '.' });
    await t.service.templates.remove(b.id);
    await expect(t.service.templates.remove(b.id)).rejects.toMatchObject({ code: 'TEMPLATE_NOT_FOUND' });
    await expect(t.service.templates.save({ ...draft(), id: b.id })).rejects.toMatchObject({ code: 'TEMPLATE_NOT_FOUND' });
    expect((await t.service.templates.list()).filter((x) => x.id.startsWith('studio'))).toHaveLength(1);
  });

  it('never sends a repository password; the masked URL sent back keeps the stored one', async () => {
    const store = new MemoryTemplateStore();
    const t = await createTestService({ templates: Object.assign(new DemoTemplates({ speed: 0, templates: [] }), { store }) });
    const url = `https://deploy:${REPO_SECRET}@git.example.com/studio/starter.git`;
    const saved = await t.service.templates.save(draft({ repo: { url } }));
    expect(saved.repo.url).toBe('https://***@git.example.com/studio/starter.git');
    expect(saved.repoCredentials).toBe(true);
    expect(JSON.stringify(await t.service.templates.list())).not.toContain(REPO_SECRET);

    await t.service.templates.save({ ...draft({ name: 'Renamed', repo: { url: saved.repo.url } }), id: saved.id });
    expect((await store.get(saved.id))?.repo.url).toBe(url);
    // A new URL typed in replaces it.
    await t.service.templates.save({ ...draft({ repo: { url: 'https://git.example.com/studio/other.git' } }), id: saved.id });
    expect((await store.get(saved.id))?.repo.url).toBe('https://git.example.com/studio/other.git');
  });

  it("the real backend stores in the data folder's templates.json (core's TemplateStore)", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'navette-templates-'));
    const backend = new CoreTemplateBackend({ localTarget: () => undefined } as never, dataDir);
    const t = await createTestService({ templates: backend });
    await t.service.templates.save(draft());
    const file = JSON.parse(await readFile(path.join(dataDir, 'templates.json'), 'utf8')) as { templates: Array<{ id: string }> };
    expect(file.templates.map((x) => x.id)).toEqual(['studio-starter']);
    expect((await new TemplateStore(dataDir).list()).map((x) => x.name)).toEqual(['Studio Starter']);
  });

  it('templates unavailable without a backend', async () => {
    const t = await createTestService({ templates: null });
    await expect(t.service.templates.list()).rejects.toMatchObject({ code: 'TEMPLATES_UNAVAILABLE' });
  });
});

describe('templates: Check', () => {
  it('demo: found, clone failure, theme path missing; passwords masked in the answer', async () => {
    const t = await createTestService();
    expect(await t.service.templates.check(draft())).toEqual({
      ok: true,
      themePathFound: true,
      repo: 'git@github.com:example-studio/studio-starter.git',
      branch: 'main',
      themePath: 'wp-content/themes/studio-starter',
    });
    const clone = await t.service.templates.check(draft({ repo: { url: `https://deploy:${REPO_SECRET}@git.nowhere.invalid/x.git` } }));
    expect(clone).toMatchObject({ ok: false, error: { code: 'TEMPLATE_CLONE_FAILED' } });
    expect(JSON.stringify(clone)).not.toContain(REPO_SECRET);
    expect(await t.service.templates.check(draft({ themePath: 'src/theme' }))).toMatchObject({ ok: false, themePathFound: false, error: { code: 'TEMPLATE_THEME_NOT_FOUND' } });
    // Check does not save.
    expect((await t.service.templates.list()).some((x) => x.id === 'studio-starter')).toBe(false);
  });

  it("passes the host command PATH as core's extraPath (Check and apply), absolute folders only", async () => {
    const nvm = '/Users/someone/.nvm/versions/node/v22.12.0/bin';
    const calls: { check?: unknown; apply?: { inputs: TemplateInputs; opts: Record<string, unknown> } } = {};
    const fake: CoreTemplateApi = {
      checkTemplate: (_t: SiteTemplate, opts): Promise<CheckTemplateResult> => {
        calls.check = opts;
        return Promise.resolve({ ok: true, themePathFound: true });
      },
      applyTemplate: async (site: Site, _t: SiteTemplate, inputs: TemplateInputs, ctx, opts): Promise<TemplateResult> => {
        calls.apply = { inputs, opts: opts as unknown as Record<string, unknown> };
        for (const id of core.TEMPLATE_STEP_IDS) await ctx.step(core.TEMPLATE_STEPS[id], () => undefined, { id });
        return { steps: core.TEMPLATE_STEP_IDS.map((id) => ({ id, status: 'ok' as const })), themeDir: path.join(site.docroot, 'wp-content/themes', inputs.slug) };
      },
    };
    const dataDir = await mkdtemp(path.join(tmpdir(), 'navette-templates-'));
    const runtime = { localTarget: () => undefined };
    const backend = new CoreTemplateBackend(runtime as never, dataDir, fake, new MemoryTemplateStore(DEMO_TEMPLATES));
    const t = await createTestService({ templates: backend, hostTools: hostTools([nvm, 'relative/bin', `/opt/a${path.delimiter}b`, '/opt/homebrew/bin']) });
    expect(usableExtraPath([nvm, 'relative/bin', '/opt/homebrew/bin'])).toEqual([nvm, '/opt/homebrew/bin']);

    await t.service.templates.check(draft());
    expect(calls.check).toMatchObject({ extraPath: [nvm, '/opt/homebrew/bin'], cloneTimeoutMs: 90_000 });
    expect((calls.check as { signal?: AbortSignal }).signal).toBeInstanceOf(AbortSignal);

    const { template } = await createWithTemplate(t, 'atelier-starter');
    expect(template.status).toBe('succeeded');
    expect(calls.apply?.inputs).toEqual({ slug: 'harbor-theme', name: 'Harbor Theme' });
    expect(calls.apply?.opts).toMatchObject({ extraPath: [nvm, '/opt/homebrew/bin'], dataDir, runtime });
  });
});

describe('templates: New Site from a template (demo)', () => {
  it('plans it (theme folder, steps), creates the site, then applies the template as its own job', async () => {
    const t = await createTestService();
    const plan = await t.service.sites.planNew(blankDraft({ template: { id: 'atelier-starter', slug: 'harbor-theme', name: 'Harbor Theme' } }));
    expect(plan.template).toMatchObject({
      id: 'atelier-starter',
      name: 'Atelier Starter',
      slug: 'harbor-theme',
      themeName: 'Harbor Theme',
      themeDir: path.join(plan.root, 'app', 'public', 'wp-content', 'themes', 'harbor-theme'),
      steps: TEMPLATE_STEP_ORDER.map((id) => ({ id, title: TEMPLATE_STEP_TITLES[id] })),
    });

    const { plan: used, create, template, events } = await createWithTemplate(t, 'atelier-starter', 'Harbor Bakery 2');
    expect(create.meta).toMatchObject({ action: 'create', templateId: 'atelier-starter', templateName: 'Atelier Starter' });
    expect(template).toMatchObject({ kind: 'site.template', status: 'succeeded', title: 'Harbor Bakery 2: Atelier Starter template' });
    expect(templateJobMeta(template)).toMatchObject({
      siteId: used.siteId,
      templateId: 'atelier-starter',
      themeSlug: 'harbor-theme',
      themeName: 'Harbor Theme',
      createJobId: create.id,
      commands: ['npm install', 'npm run build'],
      activatePlugins: ['starter-blocks'],
    });
    expect(template.meta).toMatchObject({ action: 'template' });
    expect(stepIds(events)).toEqual([...TEMPLATE_STEP_ORDER]);
    expect(Object.values(templateStepStates(template, events))).toEqual(TEMPLATE_STEP_ORDER.map(() => 'done'));
    expect(JSON.stringify([create, template, events])).not.toContain(PASSWORD);
  });

  it('a failed commands step: core-like reason (PATH), the site stays, the card links to Node and npm', async () => {
    const t = await createTestService();
    const { plan, template, events } = await createWithTemplate(t, 'classic-yarn', 'Verger Rouge');
    expect(template.status).toBe('failed');
    expect(template.error).toMatchObject({ code: 'TEMPLATE_STEP_FAILED', details: { step: 'commands' } });
    expect(String(template.error?.details?.reason)).toMatch(/^yarn is not installed \(not found on PATH/);
    expect(await t.registry.getSite(plan.siteId)).toBeTruthy();
    expect(stepIds(events)).toEqual(['clone', 'theme', 'replace', 'commands']);

    const meta = templateJobMeta(template)!;
    const card = templateCard(template, events, meta)!;
    expect(card.outcome).toBe('failed');
    expect(card.failed).toMatchObject({ id: 'commands', title: 'Run the template commands', nodeTools: true });
    expect(card.failed?.reason).toContain('not found on PATH');
    expect(card.done.map((l) => l.id)).toEqual(['clone', 'theme', 'replace']);
    expect(card.skipped.map((l) => l.id)).toEqual(['plugins', 'mu-plugins', 'git']);
    expect(card.notRun.map((l) => l.id)).toEqual(['activate']);
    expect(card.manual).toEqual(['Run yarn install, then yarn build in the theme folder.', 'Activate the Harbor Theme theme in WP Admin › Appearance › Themes.']);
  });

  it('a template removed after planning: blocked plan, refused create (nothing created)', async () => {
    const t = await createTestService();
    const choice = { id: 'atelier-starter', slug: 'harbor-theme', name: 'Harbor Theme' };
    const plan = await t.service.sites.planNew(blankDraft({ template: choice }));
    await t.service.templates.remove('atelier-starter');
    await expect(t.service.sites.create(plan.id, { adminPassword: PASSWORD })).rejects.toMatchObject({ code: 'TEMPLATE_NOT_FOUND' });
    expect(await t.registry.getSite(plan.siteId)).toBeUndefined();
    const again = await t.service.sites.planNew(blankDraft({ template: choice }));
    expect(again.blockers).toEqual(['the template "atelier-starter" no longer exists: choose another one']);
  });

  it('demo fixtures: the screenshot scenes name real demo templates; classic-yarn needs a program the demo lacks', () => {
    const ids = DEMO_TEMPLATES.map((x) => x.id);
    expect(ids).toContain(SHOT_NEW_SITES.template.templateId);
    expect(ids).toContain(SHOT_NEW_SITES.templateFailed.templateId);
    const yarn = DEMO_TEMPLATES.find((x) => x.id === SHOT_NEW_SITES.templateFailed.templateId)!;
    expect(yarn.commands!.some(([cmd]) => !DEMO_INSTALLED_COMMANDS.has(cmd!))).toBe(true);
    // The screenshot fixture removes these slugs left by an interrupted run.
    for (const shot of [SHOT_NEW_SITES.template, SHOT_NEW_SITES.templateFailed]) expect(slugify(shot.name)).toBe(shot.slug);
    const ok = DEMO_TEMPLATES.find((x) => x.id === SHOT_NEW_SITES.template.templateId)!;
    expect(ok.commands!.every(([cmd]) => DEMO_INSTALLED_COMMANDS.has(cmd!))).toBe(true);
  });
});

const META: TemplateJobMeta = {
  siteId: 'site_x',
  templateId: 'atelier-starter',
  templateName: 'Atelier Starter',
  themeSlug: 'harbor-theme',
  themeName: 'Harbor Theme',
  copyPlugins: true,
  copyMuPlugins: true,
  gitMode: 'fresh',
  commands: ['npm install', 'npm run build'],
  activateTheme: true,
  activatePlugins: ['starter-blocks'],
};

const ev = (seq: number, e: Record<string, unknown>): JobEvent => ({ jobId: 'job_t', seq, ts: seq, ...e }) as JobEvent;
const snap = (status: JobSnapshot['status'], over: Partial<JobSnapshot> = {}): JobSnapshot => ({
  id: 'job_t',
  kind: TEMPLATE_JOB_KIND,
  title: 'Harbor Bakery: Atelier Starter template',
  status,
  createdAt: 0,
  lastSeq: 0,
  meta: { ...META },
  ...over,
});

describe('template steps and the result card', () => {
  it('live states from step events: done, active, a step never started before it is skipped', () => {
    const events = [
      ev(1, { type: 'step-start', stepId: 'clone', title: TEMPLATE_STEP_TITLES.clone }),
      ev(2, { type: 'step-end', stepId: 'clone', status: 'succeeded' }),
      ev(3, { type: 'step-start', stepId: 'theme', title: TEMPLATE_STEP_TITLES.theme }),
      ev(4, { type: 'step-end', stepId: 'theme', status: 'succeeded' }),
      ev(5, { type: 'step-start', stepId: 'replace', title: TEMPLATE_STEP_TITLES.replace }),
      ev(6, { type: 'step-start', stepId: 'sub', title: 'inner', parentStepId: 'replace' }),
    ];
    expect(templateStepStates(snap('running'), events)).toEqual({
      clone: 'done',
      theme: 'done',
      plugins: 'skipped',
      'mu-plugins': 'skipped',
      replace: 'active',
      git: 'pending',
      commands: 'pending',
      activate: 'pending',
    });
    expect(Object.values(templateStepStates(snap('queued'), []))).toEqual(TEMPLATE_STEP_ORDER.map(() => 'pending'));
  });

  it('applied: what was done with its detail, and what is left (licenses, git remote)', () => {
    const steps = TEMPLATE_STEP_ORDER.map((id) => (id === 'mu-plugins' ? { id, status: 'skipped', detail: 'the template does not copy wp-content/mu-plugins' } : { id, status: 'ok', detail: `${id} detail` }));
    const card = templateCard(snap('succeeded', { result: { steps, themeDir: '/x' } }), [], META)!;
    expect(card.outcome).toBe('applied');
    expect(card.done.map((l) => l.id)).toEqual(TEMPLATE_STEP_ORDER.filter((id) => id !== 'mu-plugins'));
    expect(card.done[0]).toEqual({ id: 'clone', title: 'Clone the template repository', detail: 'clone detail' });
    expect(card.skipped).toEqual([{ id: 'mu-plugins', title: 'Copy the must-use plugins', detail: 'the template does not copy wp-content/mu-plugins' }]);
    expect(card.failed).toBeUndefined();
    expect(card.manual).toEqual([
      'Enter the license keys of the premium plugins the template copied, in WP Admin.',
      'Add a remote to the theme’s new git repository before you push it: Navette adds none.',
    ]);
  });

  it('applied without activation: the theme is left to activate; nothing copied: no licenses', () => {
    const meta = { ...META, activateTheme: false, activatePlugins: [], copyPlugins: false, gitMode: 'none' as const };
    const steps = TEMPLATE_STEP_ORDER.map((id) => ({ id, status: ['clone', 'theme', 'replace', 'commands'].includes(id) ? 'ok' : 'skipped' }));
    expect(templateCard(snap('succeeded', { result: { steps, themeDir: '/x' } }), [], meta)!.manual).toEqual(['Activate the Harbor Theme theme in WP Admin › Appearance › Themes.']);
  });

  it('failed at the clone: nothing left to do but fix the template (no manual steps), no Node link', () => {
    const steps = TEMPLATE_STEP_ORDER.map((id) => (id === 'clone' ? { id, status: 'failed', detail: 'x' } : { id, status: 'skipped', detail: 'not run: clone failed' }));
    const error = { name: 'NavetteError', code: 'TEMPLATE_STEP_FAILED', message: 'Clone the template repository failed: git clone failed', details: { step: 'clone', reason: 'git clone failed (exit 128)', steps } };
    const card = templateCard(snap('failed', { error }), [], META)!;
    expect(card).toMatchObject({ outcome: 'failed', done: [], skipped: [], manual: [], failed: { id: 'clone', reason: 'git clone failed (exit 128)', nodeTools: false } });
    expect(card.notRun.map((l) => l.id)).toEqual(TEMPLATE_STEP_ORDER.filter((id) => id !== 'clone'));
  });

  it('cancelled while running the commands (events only): not run, then what is left', () => {
    const events = [
      ...['clone', 'theme', 'plugins', 'mu-plugins', 'replace', 'git'].flatMap((id, i) => [
        ev(i * 2 + 1, { type: 'step-start', stepId: id, title: id }),
        ev(i * 2 + 2, { type: 'step-end', stepId: id, status: 'succeeded' }),
      ]),
      ev(20, { type: 'step-start', stepId: 'commands', title: 'commands' }),
      ev(21, { type: 'step-end', stepId: 'commands', status: 'cancelled' }),
    ];
    const card = templateCard(snap('cancelled', { error: { name: 'JobCancelledError', message: 'cancelled' } }), events, META)!;
    expect(card.outcome).toBe('cancelled');
    expect(card.failed).toBeUndefined();
    expect(card.notRun.map((l) => l.id)).toEqual(['commands', 'activate']);
    expect(card.manual).toContain('Run npm install, then npm run build in the theme folder.');
    expect(card.manual).toContain('Activate starter-blocks in WP Admin › Plugins.');
    expect(templateCard(snap('running'), events, META)).toBeUndefined();
  });
});

describe('template jobs: logs, notifications, quit', () => {
  it("are saved in the job logs, notify only when they failed, and say what a quit would interrupt", async () => {
    expect(isLoggedJobKind(TEMPLATE_JOB_KIND)).toBe(true);
    expect(mayNotify({ kind: TEMPLATE_JOB_KIND, status: 'succeeded' })).toBe(false);
    expect(mayNotify({ kind: TEMPLATE_JOB_KIND, status: 'failed' })).toBe(true);

    const t = await createTestService();
    const { plan, template } = await createWithTemplate(t, 'classic-yarn', 'Verger Rouge');
    const site = await t.registry.getSite(plan.siteId);
    const n = jobNotification({ job: { ...template, createdAt: 0, endedAt: 60_000 }, site, enabled: true, unfocusedSince: -1, home: '/Users/someone' });
    expect(n).toMatchObject({ outcome: 'failed', title: 'Verger Rouge', siteId: plan.siteId, openLog: true });
    expect(n?.body).toMatch(/^The Classic Theme \(Yarn\) template stopped at “Run the template commands”: yarn is not installed/);

    expect(jobLabel(template, siteLabels([site!]))).toBe('Applying the Classic Theme (Yarn) template to Verger Rouge');
    expect(interruptRisk(TEMPLATE_JOB_KIND)).toMatch(/half-set-up/);
  });
});

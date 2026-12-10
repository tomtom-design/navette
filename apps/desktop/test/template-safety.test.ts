/*
 * Site templates, review follow-ups (T117). A token in a repository URL's username (`https://<token>@host/…`) is a
 * secret like its password (`https://user:<token>@host/…`): masked for the renderer (Settings › Templates, Check, the
 * New Site preview), registered on the `site.template` job before core runs, and redacted from its result, errors and
 * saved log. Editing the URL of a template with stored credentials never saves the mask. New Site's preview lists the
 * template's commands, and Create runs exactly the previewed template (its content hash, sent back). Never runs git, a
 * command or DDEV; every host and token is fictional.
 */
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as core from '@navette/core';
import { NavetteError } from '@navette/core';
import type { CheckTemplateResult, Site, SiteTemplate, SiteTemplateInput, TemplateInputs, TemplateResult } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DemoTemplates, MemoryTemplateStore } from '../src/main/service/demo/templates.js';
import { CoreTemplateBackend } from '../src/main/service/real/templates.js';
import type { CoreTemplateApi } from '../src/main/service/real/templates.js';
import { maskRepoUrl, repoUrlSecrets } from '../src/main/service/templates.js';
import type { NewSiteDraft } from '../src/shared/new-site.js';
import type { TemplateDraft } from '../src/shared/templates.js';
import { templateJobMeta } from '../src/shared/templates.js';
import { createTestService } from './helpers.js';
import type { ServiceFixture } from './helpers.js';

vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

const PASSWORD = 'Hx7-unique-Admin-Pa55word!';
const USER_TOKEN = 'tok3n-in-the-username-0123456789';
const PASSWORD_TOKEN = 'tok3n-as-the-password-9876543210';

/** Both forms of a token in an https repository URL. */
const FORMS = [
  {
    form: 'https://<token>@host',
    url: `https://${USER_TOKEN}@git.example.com/studio/starter.git`,
    masked: 'https://***@git.example.com/studio/starter.git',
    secret: USER_TOKEN,
  },
  {
    form: 'https://user:<token>@host',
    url: `https://deploy:${PASSWORD_TOKEN}@git.example.com/studio/starter.git`,
    masked: 'https://***@git.example.com/studio/starter.git',
    secret: PASSWORD_TOKEN,
  },
] as const;

const draft = (over: Partial<TemplateDraft> = {}): TemplateDraft => ({
  name: 'Studio Starter',
  repo: { url: 'git@github.com:example-studio/studio-starter.git', branch: 'main' },
  themePath: 'wp-content/themes/studio-starter',
  copyPlugins: false,
  copyMuPlugins: false,
  replacements: [],
  gitMode: 'fresh',
  commands: [['npm', 'install']],
  activate: { theme: true, plugins: [] },
  ...over,
});

const template = (id: string, url: string): SiteTemplateInput => ({ ...draft({ name: `Template ${id}`, repo: { url } }), id });

const blankDraft = (name: string, templateId: string): NewSiteDraft => ({
  name,
  source: { kind: 'blank', locale: 'en_US', admin: { user: 'admin', email: 'you@example.com' } },
  template: { id: templateId, slug: 'harbor-theme', name: 'Harbor Theme' },
});

const done = (t: ServiceFixture, jobId: string) => t.service.hub.manager.get(jobId)!.done;

/** Plan, create with the previewed template's hash, then wait for the template job. */
async function createWithTemplate(t: ServiceFixture, templateId: string, name: string) {
  const plan = await t.service.sites.planNew(blankDraft(name, templateId));
  expect(plan.blockers).toEqual([]);
  const create = await t.service.sites.create(plan.id, { adminPassword: PASSWORD, templateHash: plan.template!.hash });
  const created = await done(t, create.id);
  expect(created.status).toBe('succeeded');
  const templateJobId = (created.result as { templateJobId?: string }).templateJobId!;
  const applied = await done(t, templateJobId);
  return { plan, create: created, template: applied, events: t.service.hub.events(templateJobId) };
}

/** Every saved job log (Navette's data folder), once the service has written them. */
async function savedLogs(t: ServiceFixture): Promise<string> {
  await t.service.dispose();
  const dir = path.join(t.fx.dataDir, 'logs', 'jobs');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.log'));
  return (await Promise.all(files.map((f) => readFile(path.join(dir, f), 'utf8')))).join('\n');
}

describe('a token in the repository URL: username or password', () => {
  it('the URL helpers: both forms masked; ssh, scp-like and local URLs untouched; the secrets as written and decoded', () => {
    for (const f of FORMS) {
      expect(maskRepoUrl(f.url)).toBe(f.masked);
      expect(repoUrlSecrets(f.url)).toContain(f.secret);
    }
    // A token as the username with a placeholder password (GitHub's x-oauth-basic): the username is the secret, but
    // http(s) masks the whole userinfo regardless (core's own format).
    expect(maskRepoUrl(`https://${USER_TOKEN}:x-oauth-basic@git.example.com/x.git`)).toBe('https://***@git.example.com/x.git');
    expect(repoUrlSecrets(`https://${USER_TOKEN}:x-oauth-basic@git.example.com/x.git`)).toContain(USER_TOKEN);
    expect(repoUrlSecrets('https://to%6Bn-abc@git.example.com/x.git')).toEqual(expect.arrayContaining(['to%6Bn-abc', 'tokn-abc']));
    for (const plain of ['git@github.com:example-studio/x.git', 'ssh://git@git.example.com/studio/x.git', 'https://git.example.com/studio/x.git', '/Users/someone/repos/x']) {
      expect(maskRepoUrl(plain)).toBe(plain);
      expect(repoUrlSecrets(plain)).toEqual([]);
    }
  });

  it.each(FORMS)('$form: never sent to the renderer (Settings › Templates, Check, the New Site preview)', async ({ url, masked, secret }) => {
    const store = new MemoryTemplateStore();
    const t = await createTestService({ templates: Object.assign(new DemoTemplates({ speed: 0, templates: [] }), { store }) });
    const saved = await t.service.templates.save(draft({ repo: { url } }));
    expect(saved.repo.url).toBe(masked);
    expect(saved.repoCredentials).toBe(true);
    expect(JSON.stringify(await t.service.templates.list())).not.toContain(secret);
    expect((await store.get(saved.id))?.repo.url).toBe(url);

    // Check: the answer and its clone error (the demo quotes the URL like git does).
    const check = await t.service.templates.check(draft({ repo: { url: url.replace('git.example.com', 'git.nowhere.invalid') } }));
    expect(check).toMatchObject({ ok: false, error: { code: 'TEMPLATE_CLONE_FAILED' } });
    expect(check.repo).toBe(masked.replace('git.example.com', 'git.nowhere.invalid'));
    expect(JSON.stringify(check)).not.toContain(secret);

    // New Site › Start from: the preview's repository.
    const plan = await t.service.sites.planNew(blankDraft('Harbor Bakery', saved.id));
    expect(plan.template?.repo).toBe(masked);
    expect(JSON.stringify(plan)).not.toContain(secret);
  });

  it.each(FORMS)('$form: never in the template job (events, result, error) nor its saved log', async ({ url, secret }) => {
    // Step details, errors and log lines come from core, which (since T116) masks the whole user part of the URL.
    const shown = 'https://***@git.example.com/studio/starter.git';
    const failing = url.replace('git.example.com', 'git.nowhere.invalid');
    const t = await createTestService({ templates: new DemoTemplates({ speed: 0, templates: [template('starter-ok', url), template('starter-fails', failing)] }), jobLogs: {} });

    const ok = await createWithTemplate(t, 'starter-ok', 'Harbor Bakery');
    expect(ok.template.status).toBe('succeeded');
    const clone = (ok.template.result as TemplateResult).steps.find((s) => s.id === 'clone');
    expect(clone?.detail).toBe(`${shown} at 3f9c2ab`);
    expect(JSON.stringify([ok.create, ok.template, ok.events])).not.toContain(secret);

    const bad = await createWithTemplate(t, 'starter-fails', 'Verger Rouge');
    expect(bad.template.status).toBe('failed');
    expect(bad.template.error).toMatchObject({ code: 'TEMPLATE_STEP_FAILED', details: { step: 'clone' } });
    expect(String(bad.template.error?.details?.reason)).toContain(shown.replace('git.example.com', 'git.nowhere.invalid'));
    expect(JSON.stringify([bad.create, bad.template, bad.events])).not.toContain(secret);

    const logs = await savedLogs(t);
    expect(logs).toContain(`cloning ${shown} into a temporary folder`);
    expect(logs).toContain('Could not resolve host: git.nowhere.invalid');
    expect(logs).not.toContain(secret);
  });

  it.each(FORMS)("$form: core's own log lines and errors are redacted too (the secret is the job's before core runs)", async ({ url, secret }) => {
    const seen: string[] = [];
    // Core's exec logs the command it runs and only knows the password: the username token reaches the job as is.
    const fake: CoreTemplateApi = {
      checkTemplate: (): Promise<CheckTemplateResult> => Promise.resolve({ ok: true, themePathFound: true }),
      applyTemplate: async (site: Site, tpl: SiteTemplate, inputs: TemplateInputs, ctx): Promise<TemplateResult> => {
        seen.push(tpl.repo.url);
        const themeDir = path.join(site.docroot, 'wp-content/themes', inputs.slug);
        await ctx.step(core.TEMPLATE_STEPS.clone, () => ctx.info(`$ git -c core.hooksPath=/dev/null clone --depth 1 -- ${tpl.repo.url} /tmp/navette-template-x/repo`), { id: 'clone' });
        if (tpl.id === 'starter-ok') return { steps: [{ id: 'clone', status: 'ok', detail: `${tpl.repo.url} at 3f9c2ab` }], themeDir };
        const reason = `git clone failed (exit 128): fatal: unable to access '${tpl.repo.url}/': The requested URL returned error: 403`;
        throw new NavetteError('TEMPLATE_STEP_FAILED', `clone: ${reason}`, { details: { step: 'clone', reason, steps: [{ id: 'clone', status: 'failed', detail: tpl.repo.url }], themeDir } });
      },
    };
    const dataDir = await mkdtemp(path.join(tmpdir(), 'navette-templates-'));
    const store = new MemoryTemplateStore([template('starter-ok', url), template('starter-fails', url)]);
    const t = await createTestService({ templates: new CoreTemplateBackend({ localTarget: () => undefined } as never, dataDir, fake, store), jobLogs: {} });

    const ok = await createWithTemplate(t, 'starter-ok', 'Harbor Bakery');
    expect(ok.template.status).toBe('succeeded');
    const bad = await createWithTemplate(t, 'starter-fails', 'Verger Rouge');
    expect(bad.template.status).toBe('failed');
    expect(seen).toEqual([url, url]); // core clones the real URL
    expect(JSON.stringify(bad.template.error)).toContain('***');
    expect(JSON.stringify([ok.template, ok.events, bad.template, bad.events])).not.toContain(secret);
    const logs = await savedLogs(t);
    expect(logs).toContain('clone --depth 1 -- https://');
    expect(logs).not.toContain(secret);
  });
});

describe('editing the URL of a template with stored credentials', () => {
  it.each(FORMS)('$form: an edited path keeps the stored secret (save and Check), never the mask', async ({ url, masked }) => {
    const checked: string[] = [];
    const fake: CoreTemplateApi = {
      checkTemplate: (tpl: SiteTemplate): Promise<CheckTemplateResult> => {
        checked.push(tpl.repo.url);
        return Promise.resolve({ ok: true, themePathFound: true });
      },
      applyTemplate: () => Promise.reject(new Error('not used')),
    };
    const store = new MemoryTemplateStore();
    const dataDir = await mkdtemp(path.join(tmpdir(), 'navette-templates-'));
    const t = await createTestService({ templates: new CoreTemplateBackend({ localTarget: () => undefined } as never, dataDir, fake, store) });
    const saved = await t.service.templates.save(draft({ repo: { url } }));
    expect(saved.repo.url).toBe(masked);

    const edited = { ...draft({ repo: { url: masked.replace('starter.git', 'renamed.git') } }), id: saved.id };
    expect(await t.service.templates.check(edited)).toMatchObject({ ok: true, repo: masked.replace('starter.git', 'renamed.git') });
    expect(checked).toEqual([url.replace('starter.git', 'renamed.git')]);
    const after = await t.service.templates.save(edited);
    expect(after.repo.url).toBe(masked.replace('starter.git', 'renamed.git'));
    expect((await store.get(saved.id))?.repo.url).toBe(url.replace('starter.git', 'renamed.git'));
    expect(JSON.stringify(await store.list())).not.toContain('***');
  });

  it.each(FORMS)('$form: another host, or a mask with nothing stored behind it, is refused in plain words', async ({ url, masked }) => {
    const store = new MemoryTemplateStore();
    const t = await createTestService({ templates: Object.assign(new DemoTemplates({ speed: 0, templates: [] }), { store }) });
    const saved = await t.service.templates.save(draft({ repo: { url } }));

    const otherHost = { ...draft({ repo: { url: masked.replace('git.example.com', 'git.example.org') } }), id: saved.id };
    const hostChanged = { code: 'TEMPLATE_INVALID', message: 'The repository host changed: type the password or token again in place of ***.' };
    await expect(t.service.templates.save(otherHost)).rejects.toMatchObject(hostChanged);
    await expect(t.service.templates.check(otherHost)).rejects.toMatchObject(hostChanged);
    expect((await store.get(saved.id))?.repo.url).toBe(url);

    // A new template, or one stored without credentials: *** stands for nothing.
    const nothingStored = { code: 'TEMPLATE_INVALID', message: 'Type the repository password or token in place of ***.' };
    await expect(t.service.templates.save(draft({ name: 'Other', repo: { url: masked } }))).rejects.toMatchObject(nothingStored);
    const plain = await t.service.templates.save(draft({ name: 'Plain', repo: { url: 'https://git.example.com/studio/plain.git' } }));
    await expect(t.service.templates.save({ ...draft({ name: 'Plain', repo: { url: masked } }), id: plain.id })).rejects.toMatchObject(nothingStored);
    expect((await store.get(plain.id))?.repo.url).toBe('https://git.example.com/studio/plain.git');
    expect(JSON.stringify(await store.list())).not.toContain('***');
  });

  it('https://deploy:<secret>@host: the masked URL saved with a changed path keeps the stored username and password together, on the same host only', async () => {
    const store = new MemoryTemplateStore();
    const t = await createTestService({ templates: Object.assign(new DemoTemplates({ speed: 0, templates: [] }), { store }) });
    const url = `https://deploy:${PASSWORD_TOKEN}@git.example.com/studio/starter.git`;
    const saved = await t.service.templates.save(draft({ repo: { url } }));
    expect(saved.repo.url).toBe('https://***@git.example.com/studio/starter.git');

    const renamed = { ...draft({ repo: { url: 'https://***@git.example.com/studio/renamed.git' } }), id: saved.id };
    const after = await t.service.templates.save(renamed);
    expect(after.repo.url).toBe('https://***@git.example.com/studio/renamed.git');
    expect((await store.get(saved.id))?.repo.url).toBe(`https://deploy:${PASSWORD_TOKEN}@git.example.com/studio/renamed.git`);

    const otherHost = { ...draft({ repo: { url: 'https://***@git.example.org/studio/renamed.git' } }), id: saved.id };
    await expect(t.service.templates.save(otherHost)).rejects.toMatchObject({
      code: 'TEMPLATE_INVALID',
      message: 'The repository host changed: type the password or token again in place of ***.',
    });
    expect((await store.get(saved.id))?.repo.url).toBe(`https://deploy:${PASSWORD_TOKEN}@git.example.com/studio/renamed.git`);
  });
});

describe('New Site: the previewed template is the one that runs', () => {
  it("the preview lists the template's commands and its content hash; the same template gives the same hash", async () => {
    const t = await createTestService();
    const plan = await t.service.sites.planNew(blankDraft('Harbor Bakery', 'atelier-starter'));
    expect(plan.template).toMatchObject({ id: 'atelier-starter', commands: ['npm install', 'npm run build'] });
    expect(plan.template?.hash).toMatch(/^[0-9a-f]{64}$/);
    const again = await t.service.sites.planNew(blankDraft('Harbor Bakery', 'atelier-starter'));
    expect(again.template?.hash).toBe(plan.template?.hash);
    const other = await t.service.sites.planNew(blankDraft('Harbor Bakery', 'classic-yarn'));
    expect(other.template?.commands).toEqual(['yarn install', 'yarn build']);
    expect(other.template?.hash).not.toBe(plan.template?.hash);
  });

  it('a template changed after the preview is refused (nothing created); a new preview runs the new one', async () => {
    const t = await createTestService();
    const plan = await t.service.sites.planNew(blankDraft('Harbor Bakery', 'atelier-starter'));
    const { repoCredentials: _none, ...atelier } = (await t.service.templates.list()).find((x) => x.id === 'atelier-starter')!;
    await t.service.templates.save({ ...atelier, commands: [['npm', 'ci'], ['npm', 'run', 'production']] });

    await expect(t.service.sites.create(plan.id, { adminPassword: PASSWORD, templateHash: plan.template!.hash })).rejects.toMatchObject({
      code: 'TEMPLATE_CHANGED',
      message: 'The template changed since the preview: preview again.',
    });
    expect(await t.registry.getSite(plan.siteId)).toBeUndefined();

    const { plan: fresh, template } = await createWithTemplate(t, 'atelier-starter', 'Harbor Bakery');
    expect(fresh.template?.commands).toEqual(['npm ci', 'npm run production']);
    expect(templateJobMeta(template)?.commands).toEqual(['npm ci', 'npm run production']);
  });

  it('Create without the hash, or with another one, is refused; the IPC takes 64 hex characters only', async () => {
    const t = await createTestService();
    const missing = await t.service.sites.planNew(blankDraft('Harbor Bakery', 'atelier-starter'));
    await expect(t.service.sites.create(missing.id, { adminPassword: PASSWORD })).rejects.toMatchObject({ code: 'TEMPLATE_CHANGED' });
    const other = await t.service.sites.planNew(blankDraft('Harbor Bakery', 'atelier-starter'));
    await expect(t.service.sites.create(other.id, { adminPassword: PASSWORD, templateHash: 'f'.repeat(64) })).rejects.toMatchObject({ code: 'TEMPLATE_CHANGED' });
    expect(await t.registry.getSite(other.siteId)).toBeUndefined();

    const plan = await t.service.sites.planNew(blankDraft('Harbor Bakery', 'atelier-starter'));
    for (const bad of ['', 'nope', 'F'.repeat(64), 'f'.repeat(63), 42]) {
      const r = await dispatch(t.service, 'sites.create', [plan.id, { adminPassword: PASSWORD, templateHash: bad }]);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_INPUT');
    }
    const r = await dispatch(t.service, 'sites.create', [plan.id, { adminPassword: PASSWORD, templateHash: plan.template!.hash }]);
    expect(r.ok).toBe(true);
  });
});

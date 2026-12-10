/*
 * Template notes and manual steps (T115, engine T113, CONTRACTS.md#site-templates "T113 additions"): core's limits copied
 * for the form's plain messages, IPC validation of the draft (core's schema), the store round trip, the job meta that
 * carries them from the template main ran, and the result card: "Left to do" is the template's manual steps when it has
 * any (from its result, or from the template it ran when the job failed: TEMPLATE_STEP_FAILED carries neither), else
 * the steps Navette derives; the notes follow. Demo backend only: never runs git, a command or DDEV.
 */
import { SiteTemplateSchema } from '@navette/core';
import type { JobSnapshot } from '@navette/core';
import { describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/main/ipc.js';
import { DEMO_TEMPLATES } from '../src/main/service/demo/templates.js';
import type { NewSiteDraft } from '../src/shared/new-site.js';
import { SHOT_NEW_SITES } from '../src/shared/screenshots.js';
import {
  manualStepsProblem,
  TEMPLATE_JOB_KIND,
  TEMPLATE_MANUAL_STEP_MAX,
  TEMPLATE_MANUAL_STEPS_MAX,
  TEMPLATE_NOTES_MAX,
  TEMPLATE_STEP_ORDER,
  templateCard,
  templateJobMeta,
  templateNotesProblem,
} from '../src/shared/templates.js';
import type { TemplateDraft, TemplateJobMeta } from '../src/shared/templates.js';
import { createTestService } from './helpers.js';
import type { ServiceFixture } from './helpers.js';

vi.mock('electron', () => ({ app: { name: 'Navette' }, Menu: { buildFromTemplate: (t: unknown) => t } }));

const PASSWORD = 'Qv9-unique-Admin-Pa55word!';

const draft = (over: Partial<TemplateDraft> = {}): TemplateDraft => ({
  name: 'Lantern Starter',
  repo: { url: 'git@github.com:example-studio/lantern-starter.git', branch: 'main' },
  themePath: 'wp-content/themes/lantern-starter',
  copyPlugins: true,
  copyMuPlugins: false,
  replacements: [],
  gitMode: 'fresh',
  commands: [['npm', 'install']],
  activate: { theme: true, plugins: [] },
  ...over,
});

const blankDraft = (name: string, templateId: string): NewSiteDraft => ({
  name,
  source: { kind: 'blank', locale: 'en_US', admin: { user: 'admin', email: 'you@example.com' } },
  template: { id: templateId, slug: 'lantern-theme', name: 'Lantern Theme' },
});

const stored = async (t: ServiceFixture, id: string) => (await t.service.templates.list()).find((x) => x.id === id);

async function createWithTemplate(t: ServiceFixture, templateId: string, name: string) {
  const plan = await t.service.sites.planNew(blankDraft(name, templateId));
  expect(plan.blockers).toEqual([]);
  const create = await t.service.sites.create(plan.id, { adminPassword: PASSWORD, templateHash: plan.template!.hash });
  const created = await t.service.hub.manager.get(create.id)!.done;
  const templateJobId = (created.result as { templateJobId?: string }).templateJobId!;
  const applied = await t.service.hub.manager.get(templateJobId)!.done;
  return { template: applied, events: t.service.hub.events(templateJobId) };
}

describe('limits: core’s, in plain words', () => {
  it('the copied limits are core’s (SiteTemplateSchema accepts up to them, refuses beyond)', () => {
    const base = { ...draft(), id: 'lantern-starter' };
    const ok = (extra: object) => SiteTemplateSchema.safeParse({ ...base, ...extra }).success;
    expect(ok({ notes: 'n'.repeat(TEMPLATE_NOTES_MAX) })).toBe(true);
    expect(ok({ notes: 'n'.repeat(TEMPLATE_NOTES_MAX + 1) })).toBe(false);
    expect(ok({ manualSteps: ['s'.repeat(TEMPLATE_MANUAL_STEP_MAX)] })).toBe(true);
    expect(ok({ manualSteps: ['s'.repeat(TEMPLATE_MANUAL_STEP_MAX + 1)] })).toBe(false);
    expect(ok({ manualSteps: Array.from({ length: TEMPLATE_MANUAL_STEPS_MAX }, (_x, i) => `Step ${i + 1}`) })).toBe(true);
    expect(ok({ manualSteps: Array.from({ length: TEMPLATE_MANUAL_STEPS_MAX + 1 }, (_x, i) => `Step ${i + 1}`) })).toBe(false);
    expect(ok({ manualSteps: ['   '] })).toBe(false);
    expect([TEMPLATE_NOTES_MAX, TEMPLATE_MANUAL_STEP_MAX, TEMPLATE_MANUAL_STEPS_MAX]).toEqual([4000, 500, 50]);
  });

  it('the form’s messages: what is wrong and by how much; blank steps are not counted', () => {
    expect(templateNotesProblem('A starter for brochure sites.')).toBeUndefined();
    expect(templateNotesProblem(`  ${'n'.repeat(TEMPLATE_NOTES_MAX)}  `)).toBeUndefined(); // sent trimmed
    expect(templateNotesProblem('n'.repeat(4210))).toBe('Notes: 4,000 characters at most (now 4,210).');
    expect(manualStepsProblem(['Enter the license key', '', '  '])).toBeUndefined();
    expect(manualStepsProblem(['ok', 's'.repeat(612)])).toBe('Manual step 2: 500 characters at most (now 612).');
    expect(manualStepsProblem(Array.from({ length: 51 }, () => 'Step'))).toBe('Manual steps: 50 at most (now 51).');
    expect(manualStepsProblem([...Array.from({ length: 50 }, () => 'Step'), ' '])).toBeUndefined();
  });
});

describe('Settings › Templates: notes and manual steps through IPC and the store', () => {
  it('saved (each step trimmed), listed back, removed by an edit without them', async () => {
    const t = await createTestService();
    const saved = await dispatch(t.service, 'templates.save', [draft({ notes: 'Block theme with Vite.', manualSteps: ['  Enter the license key.  ', 'Replace the logo.'] })]);
    expect(saved).toMatchObject({ ok: true, value: { id: 'lantern-starter', notes: 'Block theme with Vite.', manualSteps: ['Enter the license key.', 'Replace the logo.'] } });
    const listed = (await t.service.templates.list()).find((x) => x.id === 'lantern-starter');
    expect(listed).toMatchObject({ notes: 'Block theme with Vite.', manualSteps: ['Enter the license key.', 'Replace the logo.'] });
    // Reordered, then gone (the form sends none when the list is empty and the notes blank).
    await t.service.templates.save({ ...draft({ manualSteps: ['Replace the logo.', 'Enter the license key.'] }), id: 'lantern-starter' });
    expect((await stored(t, 'lantern-starter'))?.manualSteps).toEqual(['Replace the logo.', 'Enter the license key.']);
    await t.service.templates.save({ ...draft(), id: 'lantern-starter' });
    const edited = await stored(t, 'lantern-starter');
    expect(edited?.notes).toBeUndefined();
    expect(edited?.manualSteps).toBeUndefined();
  });

  it('IPC refuses what core would (zod, before the service): too long, too many, blank, wrong types', async () => {
    const t = await createTestService();
    const refused: Array<[string, unknown]> = [
      ['notes too long', draft({ notes: 'n'.repeat(TEMPLATE_NOTES_MAX + 1) })],
      ['notes not a string', { ...draft(), notes: 42 }],
      ['a step too long', draft({ manualSteps: ['s'.repeat(TEMPLATE_MANUAL_STEP_MAX + 1)] })],
      ['too many steps', draft({ manualSteps: Array.from({ length: TEMPLATE_MANUAL_STEPS_MAX + 1 }, () => 'Step') })],
      ['a blank step', draft({ manualSteps: ['Enter the license key.', '   '] })],
      ['a step not a string', { ...draft(), manualSteps: ['ok', 7] }],
      ['steps not a list', { ...draft(), manualSteps: 'Enter the license key.' }],
    ];
    for (const [what, value] of refused) {
      const save = await dispatch(t.service, 'templates.save', [value]);
      expect(save.ok, what).toBe(false);
      expect(save).toMatchObject({ error: { code: 'INVALID_INPUT' } });
      expect((await dispatch(t.service, 'templates.check', [value])).ok, what).toBe(false);
    }
    expect((await t.service.templates.list()).map((x) => x.id)).toEqual(DEMO_TEMPLATES.map((x) => x.id));
  });
});

describe('New Site from a template (demo): Left to do and notes', () => {
  it('applied: the result and the job meta carry the template’s; Left to do is its steps, then its notes', async () => {
    const t = await createTestService();
    const atelier = DEMO_TEMPLATES.find((x) => x.id === SHOT_NEW_SITES.template.templateId)!;
    expect(atelier.manualSteps?.length).toBeGreaterThan(0);
    const { template, events } = await createWithTemplate(t, atelier.id, 'Lantern Bakery');
    expect(template.status).toBe('succeeded');
    expect(template.result).toMatchObject({ notes: atelier.notes, manualSteps: atelier.manualSteps });
    const meta = templateJobMeta(template)!;
    expect(meta).toMatchObject({ notes: atelier.notes, manualSteps: atelier.manualSteps });
    const card = templateCard(template, events, meta)!;
    expect(card).toMatchObject({ outcome: 'applied', manual: atelier.manualSteps, manualFrom: 'template', notes: atelier.notes });
  });

  it('a failed apply (TEMPLATE_STEP_FAILED, no result): notes from the template it ran; no steps: Navette’s own', async () => {
    const t = await createTestService();
    const yarn = DEMO_TEMPLATES.find((x) => x.id === SHOT_NEW_SITES.templateFailed.templateId)!;
    expect(yarn.notes).toBeTruthy();
    expect(yarn.manualSteps).toBeUndefined();
    const { template, events } = await createWithTemplate(t, yarn.id, 'Lantern Orchard');
    expect(template.status).toBe('failed');
    expect(template.error?.details).not.toHaveProperty('notes');
    const card = templateCard(template, events, templateJobMeta(template)!)!;
    expect(card).toMatchObject({ outcome: 'failed', manualFrom: 'navette', notes: yarn.notes });
    expect(card.manual).toEqual(['Run yarn install, then yarn build in the theme folder.', 'Activate the Lantern Theme theme in WP Admin › Appearance › Themes.']);
  });

  it('a failed apply of a template with manual steps: they replace Navette’s, read from the job meta', async () => {
    const t = await createTestService();
    const yarn = DEMO_TEMPLATES.find((x) => x.id === SHOT_NEW_SITES.templateFailed.templateId)!;
    const { repoCredentials: _masked, ...current } = (await stored(t, yarn.id))!;
    await t.service.templates.save({ ...current, manualSteps: ['Install Yarn 1, then run its build in the theme folder.'] });
    const { template, events } = await createWithTemplate(t, yarn.id, 'Lantern Grove');
    expect(template.status).toBe('failed');
    const card = templateCard(template, events, templateJobMeta(template)!)!;
    expect(card).toMatchObject({ manual: ['Install Yarn 1, then run its build in the theme folder.'], manualFrom: 'template' });
  });
});

const META: TemplateJobMeta = {
  siteId: 'site_x',
  templateId: 'lantern-starter',
  templateName: 'Lantern Starter',
  themeSlug: 'lantern-theme',
  themeName: 'Lantern Theme',
  copyPlugins: true,
  copyMuPlugins: false,
  gitMode: 'fresh',
  commands: ['npm install'],
  activateTheme: true,
  activatePlugins: [],
};
const snap = (status: JobSnapshot['status'], over: Partial<JobSnapshot> = {}): JobSnapshot => ({
  id: 'job_t',
  kind: TEMPLATE_JOB_KIND,
  title: 'Lantern Bakery: Lantern Starter template',
  status,
  createdAt: 0,
  lastSeq: 0,
  meta: { ...META },
  ...over,
});
const allOk = TEMPLATE_STEP_ORDER.map((id) => ({ id, status: 'ok' }));

describe('the result card: the template’s steps first, else Navette’s', () => {
  it('no manual steps anywhere: Navette’s derived list (as T76), no notes', () => {
    const card = templateCard(snap('succeeded', { result: { steps: allOk, themeDir: '/x' } }), [], META)!;
    expect(card.manualFrom).toBe('navette');
    expect(card.manual).toEqual([
      'Enter the license keys of the premium plugins the template copied, in WP Admin.',
      'Add a remote to the theme’s new git repository before you push it: Navette adds none.',
    ]);
    expect(card.notes).toBeUndefined();
  });

  it('the result’s steps replace the derived ones (no merging), in their order; the result wins over the meta', () => {
    const meta = { ...META, manualSteps: ['Older step from the meta.'], notes: 'Older notes.' };
    const result = { steps: allOk, themeDir: '/x', notes: 'Block theme with Vite.', manualSteps: ['Replace the logo.', 'Add a remote to the theme’s new git repository before you push it: Navette adds none.'] };
    const card = templateCard(snap('succeeded', { result }), [], meta)!;
    expect(card).toMatchObject({ manual: result.manualSteps, manualFrom: 'template', notes: 'Block theme with Vite.' });
    // A result without them (a template saved before T113 ran): the meta's.
    expect(templateCard(snap('succeeded', { result: { steps: allOk, themeDir: '/x' } }), [], meta)).toMatchObject({ manual: ['Older step from the meta.'], notes: 'Older notes.' });
  });

  it('a failure before the theme was copied: nothing left to do (whatever the source), the notes still shown', () => {
    const steps = TEMPLATE_STEP_ORDER.map((id) => (id === 'clone' ? { id, status: 'failed', detail: 'x' } : { id, status: 'skipped', detail: 'not run: clone failed' }));
    const error = { name: 'NavetteError', code: 'TEMPLATE_STEP_FAILED', message: 'Clone the template repository failed', details: { step: 'clone', reason: 'git clone failed (exit 128)', steps } };
    const card = templateCard(snap('failed', { error }), [], { ...META, manualSteps: ['Replace the logo.'], notes: 'Block theme with Vite.' })!;
    expect(card).toMatchObject({ outcome: 'failed', manual: [], notes: 'Block theme with Vite.' });
  });

  it('the job meta: strings only, blank steps and blank notes dropped', () => {
    const meta = templateJobMeta(snap('running', { meta: { ...META, notes: '   ', manualSteps: ['Replace the logo.', 3, '  ', 'Set the time zone.'] } }))!;
    expect(meta.notes).toBeUndefined();
    expect(meta.manualSteps).toEqual(['Replace the logo.', 'Set the time zone.']);
    expect(templateJobMeta(snap('running'))).not.toHaveProperty('manualSteps');
  });
});

/*
 * Settings › Templates (T76): site templates a new blank site can start from (New Site › Start from). Stored by
 * main in core's TemplateStore (the data folder's templates.json, shared with the navette CLI). Add, edit and
 * remove them here; Check clones the repository into a temporary folder and only looks for the theme path. A
 * repository password or token never comes back from main: its URL shows `***`, and saving it with `***` kept keeps it
 * (T117: also with another path or branch on the same host; another host needs it typed again).
 * T115: a template's notes and manual steps (what is left to do by hand; New Site's "Left to do" lists them instead of
 * the steps Navette derives), with core's limits checked here in plain words.
 */
import { ArrowDown, ArrowUp, CheckCircle2, GitBranch, LayoutTemplate, ListTodo, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_TEMPLATE_COMMANDS,
  formatCommandLine,
  manualStepsProblem,
  parseCommands,
  splitList,
  TEMPLATE_MANUAL_STEP_MAX,
  TEMPLATE_MANUAL_STEPS_MAX,
  TEMPLATE_NOTES_MAX,
  TEMPLATE_PLACEHOLDERS,
  templateNotesProblem,
} from '../../../shared/templates';
import type { SiteTemplateView, TemplateCheckView, TemplateDraft } from '../../../shared/templates';
import { api, ApiError, errorMessage } from '../lib/api';
import { setState, toast } from '../lib/store';
import { Badge, Button, Checkbox, cx, Group, IconButton, Segmented, Spinner, TextField } from './ui';

interface ReplacementRow {
  files: string;
  find: string;
  with: string;
}

/** A manual step as typed; `key` keeps its field (focus, caret) when the steps are reordered. */
interface StepRow {
  key: number;
  text: string;
}

let nextStepKey = 1;
const stepRow = (text: string): StepRow => ({ key: nextStepKey++, text });

/** The form's values (text as typed; lists and commands are parsed when saved or checked). */
interface Form {
  id?: string;
  name: string;
  url: string;
  /** The stored URL holds a password or token, shown as `***` (T117: the Repository hint says how to keep it). */
  repoCredentials?: boolean;
  branch: string;
  themePath: string;
  copyPlugins: boolean;
  copyMuPlugins: boolean;
  replacements: ReplacementRow[];
  gitMode: 'fresh' | 'none';
  commands: string;
  activateTheme: boolean;
  plugins: string;
  notes: string;
  manualSteps: StepRow[];
}

const EMPTY_FORM: Form = {
  name: '',
  url: '',
  branch: '',
  themePath: '',
  copyPlugins: true,
  copyMuPlugins: true,
  replacements: [],
  gitMode: 'fresh',
  commands: DEFAULT_TEMPLATE_COMMANDS.map((c) => formatCommandLine(c)).join('\n'),
  activateTheme: true,
  plugins: '',
  notes: '',
  manualSteps: [],
};

function formOf(t: SiteTemplateView): Form {
  return {
    id: t.id,
    name: t.name,
    url: t.repo.url,
    ...(t.repoCredentials ? { repoCredentials: true } : {}),
    branch: t.repo.branch ?? '',
    themePath: t.themePath,
    copyPlugins: t.copyPlugins,
    copyMuPlugins: t.copyMuPlugins,
    replacements: t.replacements.map((r) => ({ files: r.files.join(', '), find: r.find, with: r.with })),
    gitMode: t.gitMode,
    commands: t.commands.map((c) => formatCommandLine(c)).join('\n'),
    activateTheme: t.activate.theme,
    plugins: t.activate.plugins.join(', '),
    notes: t.notes ?? '',
    manualSteps: (t.manualSteps ?? []).map(stepRow),
  };
}

/** The draft main gets, or the first problem the form has. */
function draftOf(f: Form): { draft?: TemplateDraft; problem?: string } {
  if (!f.name.trim()) return { problem: 'Name the template.' };
  if (!f.url.trim()) return { problem: 'Enter the repository URL.' };
  if (!f.themePath.trim()) return { problem: 'Enter the theme path in the repository (. when the repository is the theme).' };
  const commands = parseCommands(f.commands);
  if (commands.problem) return { problem: `Commands: ${commands.problem}` };
  const replacements = f.replacements
    .filter((r) => r.files.trim() || r.find || r.with)
    .map((r) => ({
      files: r.files
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean),
      find: r.find,
      with: r.with,
    }));
  const bad = replacements.findIndex((r) => !r.files.length || !r.find);
  if (bad !== -1) return { problem: `Replacement ${bad + 1}: enter the files and the text to find.` };
  const notesProblem = templateNotesProblem(f.notes);
  if (notesProblem) return { problem: notesProblem };
  const stepsProblem = manualStepsProblem(f.manualSteps.map((r) => r.text));
  if (stepsProblem) return { problem: stepsProblem };
  // Blank steps are dropped; none at all, or blank notes: the template has none.
  const notes = f.notes.trim();
  const manualSteps = f.manualSteps.map((r) => r.text.trim()).filter(Boolean);
  return {
    draft: {
      ...(f.id ? { id: f.id } : {}),
      name: f.name.trim(),
      repo: { url: f.url.trim(), ...(f.branch.trim() ? { branch: f.branch.trim() } : {}) },
      themePath: f.themePath.trim(),
      copyPlugins: f.copyPlugins,
      copyMuPlugins: f.copyMuPlugins,
      replacements,
      gitMode: f.gitMode,
      commands: commands.commands,
      activate: { theme: f.activateTheme, plugins: splitList(f.plugins) },
      ...(notes ? { notes } : {}),
      ...(manualSteps.length ? { manualSteps } : {}),
    },
  };
}

const FIELD_NAMES: Array<[RegExp, string]> = [
  [/^name/, 'Name'],
  [/^repo\.url/, 'Repository'],
  [/^repo\.branch/, 'Branch'],
  [/^themePath/, 'Theme path'],
  [/^replacements\.(\d+)/, 'Replacement'],
  [/^commands/, 'Commands'],
  [/^activate\.plugins/, 'Plugins to activate'],
  [/^notes/, 'Notes'],
  [/^manualSteps\.(\d+)/, 'Manual step'],
  [/^manualSteps/, 'Manual steps'],
];

/**
 * Main's refusal in plain words: IPC validation (`templates.save: ✖ <message>\n  → at [0].repo.url`) or core's
 * TEMPLATE_INVALID (`invalid template: repo.url: <message>; …`), each problem named by its field.
 */
export function templateProblem(err: unknown): string {
  const raw = errorMessage(err).replace(/^templates\.(save|check):\s*/, '');
  const field = (p: string) => {
    for (const [re, label] of FIELD_NAMES) {
      const m = re.exec(p);
      if (m) return label === 'Replacement' || label === 'Manual step' ? `${label} ${Number(m[1]) + 1}` : label;
    }
    return p;
  };
  if (raw.includes('✖')) {
    const out: string[] = [];
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^✖\s*(.*)$/.exec(lines[i]!.trim());
      if (!m) continue;
      const at = /→ at \[0\]\.?(.*)$/.exec(lines[i + 1]?.trim() ?? '');
      out.push(at?.[1] ? `${field(at[1])}: ${m[1]}` : m[1]!);
    }
    if (out.length) return out.join(' · ');
  }
  const invalid = /^invalid template: (.*)$/.exec(raw);
  if (invalid) {
    return invalid[1]!
      .split('; ')
      .map((part) => part.replace(/^([\w.]+): /, (_m, p: string) => `${field(p)}: `))
      .join(' · ');
  }
  return raw;
}

export function TemplatesTab() {
  const [templates, setTemplates] = useState<SiteTemplateView[]>();
  const [loadError, setLoadError] = useState<string>();
  const [form, setForm] = useState<Form>();
  const [removing, setRemoving] = useState<string>();

  const load = async () => {
    try {
      setTemplates(await api.templates.list());
      setLoadError(undefined);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const remove = async (t: SiteTemplateView) => {
    try {
      await api.templates.remove(t.id);
    } catch (err) {
      toast({ kind: 'error', title: `Could not remove ${t.name}`, message: errorMessage(err) });
    }
    setRemoving(undefined);
    await load();
  };

  if (form) {
    return (
      <TemplateForm
        initial={form}
        onDone={async (saved) => {
          setForm(undefined);
          await load();
          if (saved) toast({ kind: 'success', title: `${saved.name} saved`, message: 'New Site › Start from offers it.' });
        }}
      />
    );
  }

  const state = templates ? 'ready' : loadError ? 'error' : 'loading';
  return (
    <div className="space-y-4" data-templates={state}>
      <div className="text-[12.5px] leading-snug text-fg-2">
        A new blank site can start from a theme boilerplate kept in a git repository: New Site › Start from. Navette clones it, copies the theme (and its plugins
        if you want), renames it, starts a fresh git repository and runs its build, then activates it.
      </div>
      {loadError && (
        <div className="rounded-[8px] bg-red-soft px-3 py-2 text-[12.5px]" data-templates-error>
          <div className="font-medium">Navette could not read the templates.</div>
          <div className="selectable mt-0.5 text-fg-2">{loadError}</div>
        </div>
      )}
      {!templates && !loadError && (
        <div className="flex items-center gap-2 text-[12.5px] text-fg-2">
          <Spinner /> Loading…
        </div>
      )}
      {templates && templates.length === 0 && (
        <div className="flex flex-col items-center rounded-[10px] bg-fill px-6 py-6 text-center" data-templates-empty>
          <LayoutTemplate className="size-7 text-fg-3" strokeWidth={1.6} />
          <div className="mt-2 text-[13px] font-semibold">No templates yet</div>
          <div className="mt-0.5 max-w-[380px] text-[12px] text-fg-2">Add your theme boilerplate’s repository to start new sites from it.</div>
        </div>
      )}
      {templates && templates.length > 0 && (
        <Group>
          {templates.map((t) => (
            <div key={t.id} className="flex items-start gap-3 border-b border-sep px-3.5 py-2.5 last:border-b-0" data-template-row={t.id}>
              <LayoutTemplate className="mt-0.5 size-4 shrink-0 text-accent" strokeWidth={1.9} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium">{t.name}</div>
                <div className="selectable truncate font-mono text-[11.5px] text-fg-2" title={t.repo.url}>
                  {t.repo.url}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-fg-3">
                  {t.repo.branch && (
                    <span className="inline-flex items-center gap-1">
                      <GitBranch className="size-3" strokeWidth={2} />
                      {t.repo.branch}
                    </span>
                  )}
                  <span className={cx(t.themePath !== '.' && 'font-mono')}>{t.themePath === '.' ? 'theme at the repository root' : t.themePath}</span>
                  <span>{t.commands.length ? t.commands.map((c) => formatCommandLine(c)).join(' · ') : 'no commands'}</span>
                  {t.manualSteps?.length ? (
                    <span className="inline-flex items-center gap-1" data-template-row-steps={t.manualSteps.length}>
                      <ListTodo className="size-3" strokeWidth={2} />
                      {t.manualSteps.length === 1 ? '1 manual step' : `${t.manualSteps.length} manual steps`}
                    </span>
                  ) : null}
                </div>
              </div>
              {removing === t.id ? (
                <div className="flex shrink-0 items-center gap-1.5" data-template-remove-confirm>
                  <span className="text-[12px] text-fg-2">Remove it?</span>
                  <Button size="sm" onClick={() => setRemoving(undefined)}>
                    Cancel
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => void remove(t)}>
                    Remove
                  </Button>
                </div>
              ) : (
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button size="sm" icon={Pencil} onClick={() => setForm(formOf(t))} aria-label={`Edit ${t.name}`}>
                    Edit
                  </Button>
                  <Button size="sm" icon={Trash2} onClick={() => setRemoving(t.id)} aria-label={`Remove ${t.name}`}>
                    Remove
                  </Button>
                </div>
              )}
            </div>
          ))}
        </Group>
      )}
      <div className="flex items-center justify-between gap-3">
        <span className="text-[11.5px] leading-snug text-fg-3">Kept in the data folder (templates.json), shared with the navette command.</span>
        <Button icon={Plus} onClick={() => setForm({ ...EMPTY_FORM })} disabled={!templates}>
          Add Template…
        </Button>
      </div>
    </div>
  );
}

function TemplateForm({ initial, onDone }: { initial: Form; onDone: (saved?: SiteTemplateView) => void | Promise<void> }) {
  const [f, setF] = useState<Form>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<TemplateCheckView>();
  const set = (patch: Partial<Form>) => {
    setF((v) => ({ ...v, ...patch }));
    setError(undefined);
  };
  const { draft, problem } = draftOf(f);
  // Notes and manual steps say their problem next to the field (not again below the form).
  const notesProblem = templateNotesProblem(f.notes);
  const stepsProblem = manualStepsProblem(f.manualSteps.map((r) => r.text));
  const shownProblem = problem && problem !== notesProblem && problem !== stepsProblem ? problem : undefined;
  // A result is about the repository and theme path it checked.
  const checkKey = `${f.url}\n${f.branch}\n${f.themePath}`;
  const [checkedKey, setCheckedKey] = useState<string>();
  const shownCheck = checkedKey === checkKey ? check : undefined;

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      await onDone(await api.templates.save(draft));
    } catch (err) {
      setError(templateProblem(err));
    } finally {
      setSaving(false);
    }
  };
  const runCheck = async () => {
    if (!draft) return;
    setChecking(true);
    setCheckedKey(checkKey);
    setCheck(undefined);
    try {
      setCheck(await api.templates.check(draft));
    } catch (err) {
      setCheck({ ok: false, themePathFound: false, repo: f.url, themePath: f.themePath, error: { code: err instanceof ApiError ? (err.code ?? 'ERROR') : 'ERROR', message: templateProblem(err) } });
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-4" data-template-form={f.id ?? 'new'}>
      <div className="flex items-center gap-2">
        <LayoutTemplate className="size-4 text-accent" strokeWidth={1.9} />
        <div className="flex-1 text-[13px] font-semibold">{f.id ? `Edit ${initial.name}` : 'New Template'}</div>
      </div>
      <Group>
        <FormRow label="Name">
          <TextField aria-label="Template name" value={f.name} maxLength={200} placeholder="Studio Starter" onChange={(e) => set({ name: e.target.value })} data-autofocus />
        </FormRow>
        <FormRow
          label="Repository"
          hint={
            f.repoCredentials
              ? 'The password or token is hidden (***): leave *** as it is to keep it, on the same host.'
              : 'HTTPS, SSH (git@host:owner/repo.git) or a local folder. SSH uses your own keys and ~/.ssh/config.'
          }
        >
          <TextField mono aria-label="Repository URL" value={f.url} placeholder="git@github.com:studio/starter.git" onChange={(e) => set({ url: e.target.value })} />
        </FormRow>
        <FormRow label="Branch">
          <TextField mono aria-label="Branch" value={f.branch} placeholder="The default branch" onChange={(e) => set({ branch: e.target.value })} />
        </FormRow>
        <FormRow label="Theme path" hint="The theme folder in the repository; . when the repository is the theme itself.">
          <div className="flex items-center gap-2">
            <TextField mono aria-label="Theme path" value={f.themePath} placeholder="wp-content/themes/starter" onChange={(e) => set({ themePath: e.target.value })} />
            <Button onClick={() => void runCheck()} loading={checking} disabled={!draft || checking} title="Clone the repository into a temporary folder and look for the theme path">
              Check
            </Button>
          </div>
          <CheckResult checking={checking} check={shownCheck} />
        </FormRow>
      </Group>

      <Group>
        <FormRow label="Also copy" hint="Into the new site, next to WordPress’s own; a plugin the site already has is never overwritten.">
          <div className="space-y-1.5 pt-[3px]">
            <Checkbox checked={f.copyPlugins} onChange={(copyPlugins) => set({ copyPlugins })} label={<span className="font-mono text-[12px]">wp-content/plugins</span>} />
            <Checkbox checked={f.copyMuPlugins} onChange={(copyMuPlugins) => set({ copyMuPlugins })} label={<span className="font-mono text-[12px]">wp-content/mu-plugins</span>} />
          </div>
        </FormRow>
        <FormRow label="Replacements" hint={`In the new theme folder’s text files. “Replace with” may use ${TEMPLATE_PLACEHOLDERS.join(', ')}: the theme folder, its name and the site’s local URL.`}>
          <div className="space-y-1.5">
            {f.replacements.map((r, i) => (
              <div
                key={i}
                className="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1fr)_auto_minmax(0,1fr)_auto] items-center gap-1.5"
                data-template-replacement={i + 1}
              >
                <TextField
                  mono
                  aria-label={`Replacement ${i + 1} files`}
                  title="Files, comma-separated globs relative to the theme folder"
                  value={r.files}
                  placeholder="style.css, **/*.php"
                  onChange={(e) => set({ replacements: f.replacements.map((x, j) => (j === i ? { ...x, files: e.target.value } : x)) })}
                />
                <TextField
                  mono
                  aria-label={`Replacement ${i + 1} find`}
                  value={r.find}
                  placeholder="Find"
                  onChange={(e) => set({ replacements: f.replacements.map((x, j) => (j === i ? { ...x, find: e.target.value } : x)) })}
                />
                <span className="shrink-0 text-fg-3">→</span>
                <TextField
                  mono
                  aria-label={`Replacement ${i + 1} replace with`}
                  value={r.with}
                  placeholder="{name}"
                  onChange={(e) => set({ replacements: f.replacements.map((x, j) => (j === i ? { ...x, with: e.target.value } : x)) })}
                />
                <button
                  type="button"
                  className="shrink-0 rounded-[4px] p-0.5 text-fg-3 hover:bg-fill hover:text-fg"
                  aria-label={`Remove replacement ${i + 1}`}
                  onClick={() => set({ replacements: f.replacements.filter((_x, j) => j !== i) })}
                >
                  <X className="size-3.5" strokeWidth={2.2} />
                </button>
              </div>
            ))}
            <Button size="sm" icon={Plus} onClick={() => set({ replacements: [...f.replacements, { files: '', find: '', with: '' }] })}>
              Add Replacement
            </Button>
          </div>
        </FormRow>
        <FormRow label="Git" hint={f.gitMode === 'fresh' ? 'git init and one first commit in the theme folder; no remote, never pushed.' : 'The theme folder is not a git repository.'}>
          <Segmented<'fresh' | 'none'>
            value={f.gitMode}
            onChange={(gitMode) => set({ gitMode })}
            options={[
              { value: 'fresh', label: 'Fresh Repository' },
              { value: 'none', label: 'None' },
            ]}
          />
        </FormRow>
        <FormRow label="Commands" hint="One per line, run in order in the theme folder on this Mac, without a shell. Node and npm come from your login shell’s PATH (Settings › Runtime).">
          <textarea
            value={f.commands}
            onChange={(e) => set({ commands: e.target.value })}
            placeholder="npm install"
            spellCheck={false}
            rows={3}
            aria-label="Commands"
            className="w-full resize-none rounded-[6px] border border-input-border bg-input px-2 py-1.5 font-mono text-[11.5px] text-fg placeholder:text-fg-3 focus:border-accent"
          />
        </FormRow>
        <FormRow label="Activate">
          <div className="space-y-1.5 pt-[3px]">
            <Checkbox checked={f.activateTheme} onChange={(activateTheme) => set({ activateTheme })} label="The new theme" />
            <TextField mono aria-label="Plugins to activate" value={f.plugins} placeholder="Plugin folders, comma-separated" onChange={(e) => set({ plugins: e.target.value })} />
          </div>
        </FormRow>
      </Group>

      <Group>
        <FormRow
          label="Notes"
          hint={`Plain text about the template, shown with the result after New Site applies it. ${TEMPLATE_NOTES_MAX.toLocaleString('en-US')} characters at most.`}
        >
          <textarea
            value={f.notes}
            onChange={(e) => set({ notes: e.target.value })}
            placeholder="What this template is for, what it expects"
            rows={3}
            aria-label="Notes"
            className="w-full resize-y rounded-[6px] border border-input-border bg-input px-2 py-1.5 text-[12.5px] leading-snug text-fg placeholder:text-fg-3 focus:border-accent"
            data-template-notes
          />
          <FieldProblem problem={notesProblem} />
        </FormRow>
        <FormRow
          label="Manual steps"
          hint={`What is left to do by hand once the template ran, in order. New Site lists them under “Left to do” instead of Navette’s own (licenses, activation, a git remote). ${TEMPLATE_MANUAL_STEP_MAX} characters each, ${TEMPLATE_MANUAL_STEPS_MAX} at most.`}
        >
          <ManualSteps rows={f.manualSteps} onChange={(manualSteps) => set({ manualSteps })} />
          <FieldProblem problem={stepsProblem} />
        </FormRow>
      </Group>

      {(error || (shownProblem && f.name)) && (
        <div className={cx('rounded-[8px] px-3 py-2 text-[12px] leading-snug', error ? 'bg-red-soft' : 'bg-fill text-fg-2')} data-template-problem>
          {error ?? shownProblem}
        </div>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button onClick={() => void onDone()}>Cancel</Button>
        <span title={problem} className="inline-flex">
          <Button variant="primary" onClick={() => void save()} loading={saving} disabled={!draft || saving}>
            Save Template
          </Button>
        </span>
      </div>
    </div>
  );
}

/** The manual steps list: one field per step, moved up or down, removed; Add Step adds one at the end (and focuses it). */
function ManualSteps({ rows, onChange }: { rows: StepRow[]; onChange: (rows: StepRow[]) => void }) {
  const [focusKey, setFocusKey] = useState<number>();
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (focusKey === undefined) return;
    list.current?.querySelector<HTMLInputElement>(`[data-step-key="${focusKey}"]`)?.focus();
    setFocusKey(undefined);
  }, [focusKey]);
  const move = (i: number, by: -1 | 1) => {
    const next = [...rows];
    [next[i], next[i + by]] = [next[i + by]!, next[i]!];
    onChange(next);
  };
  const full = rows.length >= TEMPLATE_MANUAL_STEPS_MAX;
  return (
    <div className="space-y-1.5" data-template-manual-steps={rows.length}>
      {rows.length > 0 && (
        <ol ref={list} className="space-y-1.5">
          {rows.map((r, i) => (
            <li key={r.key} className="flex items-center gap-1" data-template-manual-step={i + 1}>
              <span className="w-5 shrink-0 text-right text-[11.5px] text-fg-3 tabular-nums">{i + 1}.</span>
              <TextField
                aria-label={`Manual step ${i + 1}`}
                value={r.text}
                placeholder="Enter the license key of…"
                className={cx(r.text.trim().length > TEMPLATE_MANUAL_STEP_MAX && 'border-red-dot')}
                onChange={(e) => onChange(rows.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                data-step-key={r.key}
              />
              <IconButton icon={ArrowUp} label={`Move step ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)} />
              <IconButton icon={ArrowDown} label={`Move step ${i + 1} down`} disabled={i === rows.length - 1} onClick={() => move(i, 1)} />
              <IconButton icon={X} label={`Remove step ${i + 1}`} onClick={() => onChange(rows.filter((_x, j) => j !== i))} />
            </li>
          ))}
        </ol>
      )}
      <Button
        size="sm"
        icon={Plus}
        disabled={full}
        title={full ? `${TEMPLATE_MANUAL_STEPS_MAX} steps at most` : undefined}
        onClick={() => {
          const row = stepRow('');
          onChange([...rows, row]);
          setFocusKey(row.key);
        }}
      >
        Add Step
      </Button>
    </div>
  );
}

function FieldProblem({ problem }: { problem: string | undefined }) {
  if (!problem) return null;
  return (
    <div className="mt-1 text-[11.5px] leading-snug text-red" data-template-field-problem>
      {problem}
    </div>
  );
}

function CheckResult({ checking, check }: { checking: boolean; check?: TemplateCheckView }) {
  if (checking) {
    return (
      <div className="mt-1.5 inline-flex items-center gap-1.5 text-[11.5px] text-fg-2" data-template-check="checking">
        <Spinner className="size-3" /> Cloning into a temporary folder…
      </div>
    );
  }
  if (!check) return null;
  const where = `${check.repo}${check.branch ? ` (branch ${check.branch})` : ''}`;
  if (check.ok) {
    return (
      <div className="mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-snug" data-template-check="ok">
        <CheckCircle2 className="mt-px size-3.5 shrink-0 text-green" strokeWidth={2.2} />
        <span>
          Found <span className="selectable font-mono">{check.themePath}</span> in <span className="selectable font-mono break-all">{where}</span>. The temporary clone was removed.
        </span>
      </div>
    );
  }
  return (
    <div className="mt-1.5 rounded-[7px] bg-red-soft px-2.5 py-1.5 text-[11.5px] leading-snug" data-template-check="error" data-template-check-code={check.error?.code ?? ''}>
      <div className="font-medium">{checkTitle(check.error?.code)}</div>
      <div className="selectable mt-0.5 break-words text-fg-2">{check.error?.message}</div>
      {check.error?.code && (
        <div className="mt-1">
          <Badge>{check.error.code}</Badge>
        </div>
      )}
    </div>
  );
}

function checkTitle(code: string | undefined): string {
  switch (code) {
    case 'TEMPLATE_CLONE_FAILED':
      return 'Navette could not clone the repository.';
    case 'TEMPLATE_THEME_NOT_FOUND':
      return 'The repository has no folder at this theme path.';
    case 'TEMPLATE_UNSAFE_PATH':
      return 'The theme path points outside the repository.';
    case 'TEMPLATE_INVALID':
      return 'Navette refused these settings.';
    default:
      return 'The check failed.';
  }
}

function FormRow({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 border-b border-sep px-3.5 py-2 last:border-b-0">
      <div className="w-[96px] shrink-0 pt-[4px] text-[12.5px] text-fg-2">{label}</div>
      <div className="min-w-0 flex-1">
        {children}
        {hint && <div className="mt-1 text-[11px] leading-snug text-fg-3">{hint}</div>}
      </div>
    </div>
  );
}

/** Settings › Templates, from elsewhere (New Site's "Manage Templates…"). */
export function openTemplateSettings(): void {
  setState({ sheet: { kind: 'settings', tab: 'templates' } });
}

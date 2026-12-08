/*
 * Redeploy through `workflow_dispatch`: which workflow file of the checkout a git deploy follows, and whether it
 * can be started by hand (`gh workflow run`). The YAML is parsed with a real parser; nothing is ever run.
 *   on: workflow_dispatch               string
 *   on: [push, workflow_dispatch]       list
 *   on: { workflow_dispatch: ... }      map (inputs without a default that are required make it unusable)
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { isNotFound } from '../util/fs.js';

export interface WorkflowFile {
  /** File name under `.github/workflows/`. */
  file: string;
  /** Top-level `name:` of the workflow, when set. */
  name?: string;
  text: string;
}

export type WorkflowDispatch = { ok: true } | { ok: false; why: 'invalid' | 'no-dispatch' | 'required-inputs'; detail: string };

type Dict = Record<string, unknown>;

function isDict(v: unknown): v is Dict {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseWorkflow(text: string): { ok: true; wf: Dict } | { ok: false; detail: string } {
  const doc = parseDocument(text, { merge: true, prettyErrors: false });
  if (doc.errors.length > 0) return { ok: false, detail: `not valid YAML (${doc.errors[0]!.message.split('\n')[0] ?? 'parse error'})` };
  let js: unknown;
  try {
    js = doc.toJS({ maxAliasCount: 100 });
  } catch (err) {
    return { ok: false, detail: `not readable (${err instanceof Error ? err.message : String(err)})` };
  }
  return isDict(js) ? { ok: true, wf: js } : { ok: false, detail: 'not a workflow (the top level is not a mapping)' };
}

/** Top-level `name:` of a workflow (undefined when absent or unreadable). */
export function workflowNameOf(text: string): string | undefined {
  const parsed = parseWorkflow(text);
  const name = parsed.ok ? parsed.wf.name : undefined;
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined;
}

/** Whether the workflow declares `on.workflow_dispatch` (string, list or map form) without inputs Navette cannot fill. */
export function workflowDispatch(text: string): WorkflowDispatch {
  const parsed = parseWorkflow(text);
  if (!parsed.ok) return { ok: false, why: 'invalid', detail: parsed.detail };
  const on = parsed.wf.on;
  const declared =
    typeof on === 'string' ? on === 'workflow_dispatch' : Array.isArray(on) ? on.includes('workflow_dispatch') : isDict(on) && Object.hasOwn(on, 'workflow_dispatch');
  if (!declared) return { ok: false, why: 'no-dispatch', detail: 'no workflow_dispatch trigger' };
  const dispatch = isDict(on) ? on.workflow_dispatch : undefined;
  const inputs = isDict(dispatch) && isDict(dispatch.inputs) ? dispatch.inputs : {};
  const required = Object.entries(inputs)
    .filter(([, spec]) => isDict(spec) && spec.required === true && (spec.default === undefined || spec.default === null || spec.default === ''))
    .map(([name]) => name);
  if (required.length > 0) return { ok: false, why: 'required-inputs', detail: `workflow_dispatch requires inputs Navette does not provide (${required.join(', ')})` };
  return { ok: true };
}

/**
 * The workflow file of a checkout that `selector` designates: a file name (also `.github/workflows/<file>`)
 * or the workflow's `name:`. Any workflow, not only those using the WP Engine action.
 */
export async function findWorkflowFile(checkoutDir: string, selector: string): Promise<WorkflowFile | undefined> {
  const dir = path.join(checkoutDir, '.github', 'workflows');
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => /\.ya?ml$/i.test(f)).sort();
  } catch (err) {
    if (isNotFound(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw err;
  }
  const base = path.posix.basename(selector);
  const read = async (file: string): Promise<WorkflowFile | undefined> => {
    try {
      const text = await readFile(path.join(dir, file), 'utf8');
      const name = workflowNameOf(text);
      return { file, ...(name ? { name } : {}), text };
    } catch {
      return undefined;
    }
  };
  if (files.includes(base)) return read(base);
  for (const file of files) {
    const wf = await read(file);
    if (wf?.name === selector) return wf;
  }
  return undefined;
}

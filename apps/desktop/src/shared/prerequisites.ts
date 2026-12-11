/*
 * What Navette needs on this Mac (T148), from the runtime health check: DDEV, Docker Desktop, and mkcert with its
 * local CA (trusted https://). The first-run checklist lists each with its status; the main window's banner lists
 * the problems. Pure, renderer-safe.
 */
import type { RuntimeHealth } from '@navette/core';
import { healthProblemView, healthProblemViewOf } from './runtime-problem.js';
import type { HealthProblemCode, HealthProblemView, HealthTool } from './runtime-problem.js';

export type PrerequisiteId = 'ddev' | 'docker' | 'https';
export type PrerequisiteStatus = 'ok' | 'problem' | 'checking';

export interface PrerequisiteItem {
  id: PrerequisiteId;
  label: string;
  status: PrerequisiteStatus;
  /** Short state next to the label: "v1.25.6", "Running", "Not installed", "Checking…". */
  state: string;
  problem?: HealthProblemView;
}


/** Item of each code; not exhaustive (a code engine adds later is listed apart, in core's words, until mapped). */
const ITEM_OF: Partial<Record<HealthProblemCode, PrerequisiteId>> = {
  DDEV_NOT_INSTALLED: 'ddev',
  DOCKER_NOT_INSTALLED: 'docker',
  DOCKER_NOT_RUNNING: 'docker',
  MKCERT_NOT_INSTALLED: 'https',
  MKCERT_CA_NOT_TRUSTED: 'https',
};

/** T171: a check that could not finish belongs to the item of the tool it names. */
const ITEM_OF_TOOL: Record<HealthTool, PrerequisiteId> = { ddev: 'ddev', docker: 'docker', mkcert: 'https' };

const STATE_OF: Partial<Record<HealthProblemCode, string>> = {
  DDEV_NOT_INSTALLED: 'Not installed',
  DOCKER_NOT_INSTALLED: 'Not installed',
  DOCKER_NOT_RUNNING: 'Not running',
  MKCERT_NOT_INSTALLED: 'mkcert not installed',
  MKCERT_CA_NOT_TRUSTED: 'Not trusted yet',
  CHECK_TIMED_OUT: 'Check timed out',
  CHECK_FAILED: 'Couldn’t check',
};

const LABELS: Record<PrerequisiteId, string> = { ddev: 'DDEV', docker: 'Docker Desktop', https: 'Local HTTPS' };

/**
 * Each prerequisite with its status (`checking` until health answered), the problems Navette doesn't know (`others`,
 * core's words), and every problem in item order then the others (`problems`: what the banner lists).
 */
export function runtimePrerequisites(health: RuntimeHealth | undefined): { items: PrerequisiteItem[]; others: HealthProblemView[]; problems: HealthProblemView[] } {
  const ids: PrerequisiteId[] = ['ddev', 'docker', 'https'];
  if (!health) return { items: ids.map((id) => ({ id, label: LABELS[id], status: 'checking', state: 'Checking…' })), others: [], problems: [] };

  const found = new Map<PrerequisiteId, HealthProblemView>();
  const others: HealthProblemView[] = [];
  for (const p of health.problems) {
    const view = healthProblemView(p);
    const id = view.code && (ITEM_OF[view.code] ?? (view.tool ? ITEM_OF_TOOL[view.tool] : undefined));
    if (!id) others.push(view);
    else if (!found.has(id)) found.set(id, view);
  }
  // Core always words these; a provider that only sets the flags (no problem at all) still shows on their items.
  if (health.problems.length === 0) {
    if (!health.providerInstalled) found.set('ddev', healthProblemViewOf('DDEV_NOT_INSTALLED'));
    if (!health.dockerRunning) found.set('docker', healthProblemViewOf('DOCKER_NOT_RUNNING'));
  }

  const okState: Record<PrerequisiteId, string> = { ddev: health.providerVersion ?? 'Installed', docker: 'Running', https: 'Trusted' };
  const items = ids.map((id): PrerequisiteItem => {
    const problem = found.get(id);
    return problem
      ? { id, label: LABELS[id], status: 'problem', state: (problem.code && STATE_OF[problem.code]) || 'Problem', problem }
      : { id, label: LABELS[id], status: 'ok', state: okState[id] };
  });
  return { items, others, problems: [...items.flatMap((i) => (i.problem ? [i.problem] : [])), ...others] };
}

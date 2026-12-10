import { readFile } from 'node:fs/promises';
import type { Command } from 'commander';
import {
  applyTemplate,
  createSite,
  DdevRuntime,
  DEFAULT_SITES_ROOT,
  displayRepoUrl,
  planNewSite,
  TEMPLATE_JOB_KIND,
  TEMPLATE_STEP_IDS,
  TEMPLATE_STEPS,
  TemplateStore,
} from '@navette/core';
import type {
  ApplyTemplateOptions,
  CreateSiteOptions,
  EnvironmentInput,
  NewSiteInput,
  NewSitePlan,
  SiteTemplate,
  TemplateResult,
  TemplateStepResult,
  TransportOptions,
} from '@navette/core';
import { dataDirFrom, registryFrom, verboseFrom } from '../context.js';
import type { CliIO } from '../io.js';
import { JobFailedError, runJob } from '../job-runner.js';
import { cliTransportOptions } from './ssh.js';

/** Overridable dependencies (tests inject a mocked DDEV runtime, a password prompt and clone fakes). */
export const newSiteCliDeps: {
  runtime?: () => DdevRuntime;
  /** Ask for a secret without echoing it; undefined when not interactive. */
  promptSecret?: (question: string) => Promise<string>;
  transportOptions?: TransportOptions;
  create?: Pick<CreateSiteOptions, 'transport' | 'localTarget' | 'httpStatus' | 'verifyTimeoutMs'>;
  /** Extra applyTemplate options (tests isolate git config and the temp dir). */
  template?: Omit<Partial<ApplyTemplateOptions>, 'runtime' | 'dataDir'>;
} = {};

interface NewSiteCliOptions {
  slug?: string;
  folder?: string;
  sitesRoot?: string;
  php?: string;
  db?: string;
  webserver?: string;
  locale?: string;
  wpVersion?: string;
  adminUser?: string;
  adminEmail?: string;
  fromEnv?: string;
  fromWpe?: string;
  fromSsh?: string;
  envName?: string;
  envUrl?: string;
  template?: string;
  dryRun?: boolean;
  json?: boolean;
}

/** Placeholder used only for `--dry-run` without a password: the plan never contains it. */
const DRY_RUN_PASSWORD = 'dry-run';

export function registerNewSiteCommands(program: Command, io: CliIO): void {
  program
    .command('new <name>')
    .description(
      'Create a site in DDEV: blank WordPress (--admin-user/--admin-email; password from NAVETTE_ADMIN_PASSWORD or a prompt), ' +
        'or a clone of an environment (--from-env / --from-wpe / --from-ssh: full pull of files + database)',
    )
    .option('--slug <slug>', 'site slug and DDEV project name (default: from the name)')
    .option('--folder <name>', 'folder under the sites root (default: the slug)')
    .option('--sites-root <dir>', `parent folder (default: $NAVETTE_SITES_ROOT or ${DEFAULT_SITES_ROOT})`)
    .option('--php <version>', 'PHP version, e.g. 8.3 (default 8.2)')
    .option('--db <type:version>', 'database, e.g. mysql:8.0 or mariadb:10.11 (default mysql:8.0)')
    .option('--webserver <type>', 'nginx-fpm or apache-fpm (default nginx-fpm)')
    .option('--locale <locale>', 'blank site: WordPress locale, e.g. fr_FR (default en_US)')
    .option('--wp-version <version>', 'blank site: WordPress version (default latest)')
    .option('--admin-user <user>', 'blank site: admin user name')
    .option('--admin-email <email>', 'blank site: admin email')
    .option('--from-env <file|json>', 'clone: environment as JSON (a file, or inline {...}), same shape as a registry environment')
    .option('--from-wpe <install>', 'clone: a WP Engine install')
    .option('--from-ssh <user@host[:port]:/root>', 'clone: a generic SSH host (WordPress root path)')
    .option('--env-name <name>', 'clone: name of the attached environment (default production)')
    .option('--env-url <url>', 'clone: public URL of the environment')
    .option('--template <id>', 'blank site: then apply this site template (theme from a boilerplate repo; see navette templates list)')
    .option('--dry-run', 'print the plan (read-only: writes nothing, starts nothing, no connection to the environment)')
    .option('--json', 'print JSON')
    .action(async (name: string, opts: NewSiteCliOptions, cmd: Command) => {
      const registry = registryFrom(cmd, io);
      const runtime = newSiteCliDeps.runtime?.() ?? new DdevRuntime({ listSites: () => registry.listSites() });
      const sitesRoot = opts.sitesRoot ?? io.env.NAVETTE_SITES_ROOT ?? DEFAULT_SITES_ROOT;
      const environment = await environmentFromOptions(opts);

      let template: SiteTemplate | undefined;
      if (opts.template !== undefined) {
        if (environment) throw new Error('--template only applies to a blank site (a clone keeps the theme of its environment)');
        template = await new TemplateStore(registry.dataDir).get(opts.template);
        if (!template) throw new Error(`no template "${opts.template}" (see navette templates list)`);
      }

      let password: string | undefined;
      if (!environment) {
        if (!opts.dryRun && (!opts.adminUser || !opts.adminEmail)) {
          throw new Error('a blank site needs --admin-user and --admin-email (or clone an environment with --from-env / --from-wpe / --from-ssh)');
        }
        password = io.env.NAVETTE_ADMIN_PASSWORD || undefined;
        if (password === undefined && !opts.dryRun) password = await askPassword();
      } else if (opts.adminUser || opts.adminEmail || opts.locale || opts.wpVersion) {
        throw new Error('--admin-user, --admin-email, --locale and --wp-version only apply to a blank site (a clone gets them from the environment)');
      }

      const input: NewSiteInput = {
        name,
        ...(opts.slug ? { slug: opts.slug } : {}),
        ...(opts.folder ? { folderName: opts.folder } : {}),
        ...runtimeFromOptions(opts),
        source: environment
          ? { kind: 'environment', environment }
          : {
              kind: 'blank',
              ...(opts.locale ? { locale: opts.locale } : {}),
              ...(opts.wpVersion ? { wpVersion: opts.wpVersion } : {}),
              admin: { user: opts.adminUser ?? '', email: opts.adminEmail ?? '', password: password ?? DRY_RUN_PASSWORD },
            },
      };

      const plan = await planNewSite(input, { runtime, registry, sitesRoot });
      const templatePlan = template ? templatePlanOf(template, plan) : undefined;
      const planText = (dryRun: boolean): string =>
        formatNewSitePlan(plan, { dryRun }) + (templatePlan ? '\n\n' + formatTemplatePlan(templatePlan) : '');
      if (opts.dryRun) {
        io.out(opts.json ? JSON.stringify(templatePlan ? { ...plan, template: templatePlan } : plan, null, 2) : planText(true));
        return;
      }
      if (plan.blockers.length > 0) {
        if (!opts.json) io.err(planText(false));
        throw new Error(`cannot create ${plan.slug}: ${plan.blockers.join('; ')}`);
      }
      if (!opts.json) io.err(planText(false));

      const res = await runJob(io, 'site.create', `new site ${plan.slug}`, (ctx) =>
        createSite(plan, input, ctx, {
          runtime,
          registry,
          sitesRoot,
          transportOptions: cliTransportOptions(io, newSiteCliDeps.transportOptions, dataDirFrom(cmd, io)),
          ...newSiteCliDeps.create,
        }),
        verboseFrom(cmd),
      );
      const created = (): void => {
        const env = res.site.environments[0];
        io.out(`${res.site.slug}: created at ${res.url} in ${res.site.root}${env ? ` (cloned from ${env.name})` : ''}`);
        for (const w of res.warnings) io.out(`  ! ${w}`);
      };
      if (!template) {
        if (opts.json) io.out(JSON.stringify(res, null, 2));
        else created();
        return;
      }

      // The site exists and works from here on: a template failure leaves it usable (nothing activated).
      const tpl = template;
      let applied: TemplateResult;
      try {
        applied = await runJob(
          io,
          TEMPLATE_JOB_KIND,
          `template ${tpl.id} on ${res.site.slug}`,
          (ctx) =>
            applyTemplate(res.site, tpl, { slug: res.site.slug, name: res.site.name }, ctx, {
              runtime,
              dataDir: registry.dataDir,
              ...newSiteCliDeps.template,
            }),
          verboseFrom(cmd),
        );
      } catch (err) {
        const details = err instanceof JobFailedError && err.code === 'TEMPLATE_STEP_FAILED' ? stepFailure(err.details) : undefined;
        if (opts.json) {
          const e = err instanceof JobFailedError ? { code: err.code, message: err.message, details: err.details } : { message: String(err) };
          io.out(JSON.stringify({ ...res, template: { id: tpl.id, ok: false, error: e } }, null, 2));
        } else {
          created();
          if (details) io.out(formatTemplateSteps(tpl, details.steps));
        }
        const what = details ? `step "${details.step}" (${TEMPLATE_STEPS[details.step]}) failed: ${details.reason}` : err instanceof Error ? err.message : String(err);
        throw new Error(`template ${tpl.id}: ${what}\nThe site was created and is usable: ${res.url}`, { cause: err });
      }
      if (opts.json) io.out(JSON.stringify({ ...res, template: { id: tpl.id, ok: true, ...applied } }, null, 2));
      else {
        created();
        io.out(formatTemplateSteps(tpl, applied.steps));
        if (applied.manualSteps?.length) io.out(formatManualSteps(applied.manualSteps));
      }
    });

  async function askPassword(): Promise<string> {
    const prompt = newSiteCliDeps.promptSecret ?? (process.stdin.isTTY && process.stderr.isTTY ? hiddenPrompt : undefined);
    if (!prompt) throw new Error('no admin password: set NAVETTE_ADMIN_PASSWORD or run in a terminal to type it');
    const pw = await prompt('Admin password: ');
    if (!pw) throw new Error('the admin password cannot be empty');
    const again = await prompt('Admin password (again): ');
    if (again !== pw) throw new Error('the two passwords differ');
    return pw;
  }
}

function runtimeFromOptions(opts: NewSiteCliOptions): Pick<NewSiteInput, 'runtime'> {
  const runtime: NonNullable<NewSiteInput['runtime']> = {};
  if (opts.php) runtime.php = opts.php;
  if (opts.webserver) {
    if (opts.webserver !== 'nginx-fpm' && opts.webserver !== 'apache-fpm') throw new Error(`--webserver must be nginx-fpm or apache-fpm (got "${opts.webserver}")`);
    runtime.webserver = opts.webserver;
  }
  if (opts.db) {
    const m = /^(mysql|mariadb):(.+)$/.exec(opts.db);
    if (!m) throw new Error(`--db must look like mysql:8.0 or mariadb:10.11 (got "${opts.db}")`);
    runtime.database = { type: m[1] as 'mysql' | 'mariadb', version: m[2]! };
  }
  return Object.keys(runtime).length ? { runtime } : {};
}

/** `user@host[:port]:/root` */
export function parseSshTarget(spec: string): { user: string; host: string; port?: number; root: string } {
  const m = /^([^@\s]+)@([^:\s]+)(?::(\d+))?:(\/.*)$/.exec(spec);
  if (!m) throw new Error(`--from-ssh must look like user@host[:port]:/path/to/wordpress (got "${spec}")`);
  return { user: m[1]!, host: m[2]!, ...(m[3] ? { port: Number(m[3]) } : {}), root: m[4]! };
}

async function environmentFromOptions(opts: NewSiteCliOptions): Promise<EnvironmentInput | undefined> {
  const given = [opts.fromEnv, opts.fromWpe, opts.fromSsh].filter((v) => v !== undefined);
  if (given.length > 1) throw new Error('use only one of --from-env, --from-wpe, --from-ssh');
  if (given.length === 0) {
    if (opts.envName || opts.envUrl) throw new Error('--env-name and --env-url go with --from-env, --from-wpe or --from-ssh');
    return undefined;
  }
  let env: Record<string, unknown>;
  if (opts.fromEnv !== undefined) {
    const text = opts.fromEnv.trim().startsWith('{') ? opts.fromEnv : await readFile(opts.fromEnv, 'utf8');
    try {
      env = JSON.parse(text) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`--from-env: not valid JSON (${err instanceof Error ? err.message : String(err)})`, { cause: err });
    }
    if (!env || typeof env !== 'object' || Array.isArray(env)) throw new Error('--from-env: expected a JSON object');
  } else if (opts.fromWpe !== undefined) {
    env = { name: 'production', host: { type: 'wpengine', install: opts.fromWpe } };
  } else {
    env = { name: 'production', host: { type: 'ssh', ...parseSshTarget(opts.fromSsh!) } };
  }
  if (opts.envName) env.name = opts.envName;
  if (opts.envUrl) env.url = opts.envUrl;
  // Validated by planNewSite / createSite (blockers, SITE_CREATE_BAD_INPUT).
  return env as unknown as EnvironmentInput;
}

/** Human-readable plan (`new --dry-run`, and before a create). */
export function formatNewSitePlan(p: NewSitePlan, o: { dryRun: boolean }): string {
  const out: string[] = [];
  out.push(`${p.slug}: new site plan${o.dryRun ? ' (dry run: nothing was written or started)' : ''}`);
  out.push(`Name:      ${p.name}`);
  out.push(`Folder:    ${p.root}${p.suggestedFolderName ? `  (taken: try --folder ${p.suggestedFolderName})` : ''}`);
  out.push(`Docroot:   ${p.docroot}`);
  out.push(`URL:       ${p.url}`);
  out.push(`Runtime:   PHP ${p.runtime.php}, ${p.runtime.database.type} ${p.runtime.database.version}, ${p.runtime.webserver}`);
  out.push(
    p.source.kind === 'blank'
      ? `Source:    blank WordPress ${p.source.wpVersion} (${p.source.locale})`
      : `Source:    clone of ${p.source.envName} (${p.source.label}): full pull of files + database`,
  );
  out.push('', 'Steps:');
  p.steps.forEach((s, i) => out.push(`  ${i + 1}. ${s.title}`));
  if (p.warnings.length) {
    out.push('', 'Warnings:');
    for (const w of p.warnings) out.push(`  ! ${w}`);
  }
  out.push('', p.blockers.length ? 'Blocked:' : 'Ready: nothing blocks this site.');
  for (const b of p.blockers) out.push(`  x ${b}`);
  return out.join('\n');
}

/** What `--template` will do (`--dry-run`, and before a create). Read-only: no clone. */
export interface TemplatePlan {
  id: string;
  name: string;
  repo: string;
  themePath: string;
  /** `<docroot>/wp-content/themes/<slug>`. */
  themeDir: string;
  steps: { id: string; title: string }[];
}

function templatePlanOf(t: SiteTemplate, plan: NewSitePlan): TemplatePlan {
  return {
    id: t.id,
    name: t.name,
    repo: `${displayRepoUrl(t.repo.url)}${t.repo.branch ? ` (${t.repo.branch})` : ''}`,
    themePath: t.themePath,
    themeDir: `${plan.docroot}/wp-content/themes/${plan.slug}`,
    steps: TEMPLATE_STEP_IDS.map((id) => ({ id, title: TEMPLATE_STEPS[id] })),
  };
}

function formatTemplatePlan(p: TemplatePlan): string {
  const out = [`Template:  ${p.name} (${p.id}) from ${p.repo}`, `Theme:     ${p.themePath} -> ${p.themeDir}`, '', 'Then the template steps:'];
  p.steps.forEach((s, i) => out.push(`  ${i + 1}. ${s.title}`));
  return out.join('\n');
}

const STEP_MARK: Record<TemplateStepResult['status'], string> = { ok: 'ok', skipped: '--', failed: 'FAILED' };

/** One line per template step: status, title, detail. */
export function formatTemplateSteps(t: SiteTemplate, steps: TemplateStepResult[]): string {
  const failed = steps.find((s) => s.status === 'failed');
  const out = [`Template ${t.name} (${t.id}): ${failed ? `failed at "${failed.id}"` : 'applied'}`];
  for (const s of steps) out.push(`  ${STEP_MARK[s.status].padEnd(6)} ${TEMPLATE_STEPS[s.id]}${s.detail ? `: ${s.detail.split('\n')[0] ?? ''}` : ''}`);
  return out.join('\n');
}

/** The template's manual steps, printed after `formatTemplateSteps` once the template has applied. */
export function formatManualSteps(steps: string[]): string {
  const out = ['', 'Manual steps:'];
  steps.forEach((s, i) => out.push(`  ${i + 1}. ${s}`));
  return out.join('\n');
}

function stepFailure(details: Record<string, unknown> | undefined): { step: TemplateStepResult['id']; reason: string; steps: TemplateStepResult[] } | undefined {
  const step = details?.step;
  if (typeof step !== 'string' || !(TEMPLATE_STEP_IDS as readonly string[]).includes(step)) return undefined;
  return {
    step: step as TemplateStepResult['id'],
    reason: typeof details?.reason === 'string' ? details.reason : 'unknown error',
    steps: Array.isArray(details?.steps) ? (details.steps as TemplateStepResult[]) : [],
  };
}

/** Read a line from the terminal without echoing it. */
async function hiddenPrompt(question: string): Promise<string> {
  const stdin = process.stdin;
  process.stderr.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise<string>((resolve, reject) => {
    let buf = '';
    const done = (): void => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          done();
          resolve(buf);
          return;
        }
        if (ch === '\u0003' || ch === '\u0004') {
          done();
          reject(new Error('cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

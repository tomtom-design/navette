/*
 * A fictional theme boilerplate as a local bare git repository, for site-template tests. Nothing
 * leaves the machine: the template's URL is the bare repo's absolute path.
 *
 *   wp-content/themes/starter/   style.css (Theme Name: Starter), index.php, functions.php,
 *                                package.json (name starter, a browser-sync URL placeholder),
 *                                assets/logo.png (binary, holds the placeholder too), readme-link.md -> README.md
 *   wp-content/plugins/          index.php, starter-helper/starter-helper.php
 *   wp-content/mu-plugins/       starter-mu.php
 */
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SiteTemplateInput } from '../../src/index.js';
import { git, GIT_TEST_ENV } from './git-repos.js';

export const STARTER_PLACEHOLDER_URL = 'https://starter.local';

export const STARTER_FILES: Record<string, string> = {
  'README.md': '# Starter boilerplate\n',
  'wp-content/themes/starter/style.css': '/*\nTheme Name: Starter\nText Domain: starter\nVersion: 1.0.0\n*/\n',
  'wp-content/themes/starter/index.php': '<?php\n// Starter theme: silence is golden.\n',
  'wp-content/themes/starter/functions.php': "<?php\n// Starter theme functions.\ndefine('STARTER_URL', 'https://starter.local');\n",
  'wp-content/themes/starter/package.json':
    JSON.stringify({ name: 'starter', version: '1.0.0', scripts: { sync: `browser-sync start -p '${STARTER_PLACEHOLDER_URL}'` } }, null, 2) + '\n',
  'wp-content/themes/starter/README.md': '# Starter theme\n',
  'wp-content/themes/starter/src/app.js': "console.log('starter');\n",
  'wp-content/plugins/index.php': '<?php\n// Silence is golden (boilerplate copy).\n',
  'wp-content/plugins/starter-helper/starter-helper.php': '<?php\n/*\nPlugin Name: Starter Helper\nVersion: 1.0.0\n*/\n',
  'wp-content/mu-plugins/starter-mu.php': '<?php\n// Starter must-use plugin.\n',
};

/** A PNG-ish binary that contains the placeholder URL: replacements must leave it alone. */
export const STARTER_BINARY = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]), Buffer.from(STARTER_PLACEHOLDER_URL)]);

export interface StarterRepo {
  /** Bare repository (the template URL). */
  bare: string;
  work: string;
}

/**
 * Build the fixture in `<dir>/starter-work` and push it to `<dir>/starter.git` (branch `main`).
 * `extra` adds or overrides files; `links` adds symlinks (`path -> target`).
 */
export async function makeStarterRepo(
  dir: string,
  opts: { branch?: string; extra?: Record<string, string>; links?: Record<string, string> } = {},
): Promise<StarterRepo> {
  const branch = opts.branch ?? 'main';
  const work = path.join(dir, 'starter-work');
  const bare = path.join(dir, 'starter.git');
  await mkdir(work, { recursive: true });
  await mkdir(bare, { recursive: true });
  git(bare, 'init', '-q', '--bare', '-b', branch);
  git(work, 'init', '-q', '-b', branch);
  for (const [file, content] of Object.entries({ ...STARTER_FILES, ...opts.extra })) {
    await mkdir(path.dirname(path.join(work, file)), { recursive: true });
    await writeFile(path.join(work, file), content);
  }
  await mkdir(path.join(work, 'wp-content/themes/starter/assets'), { recursive: true });
  await writeFile(path.join(work, 'wp-content/themes/starter/assets/logo.png'), STARTER_BINARY);
  await symlink('README.md', path.join(work, 'wp-content/themes/starter/readme-link.md'));
  for (const [link, target] of Object.entries(opts.links ?? {})) {
    await mkdir(path.dirname(path.join(work, link)), { recursive: true });
    await symlink(target, path.join(work, link));
  }
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'Starter boilerplate');
  git(work, 'push', '-q', bare, `${branch}:${branch}`);
  return { bare, work };
}

/** A template over the fixture: every step on, harmless `node -e` commands (offline). */
export function starterTemplate(bare: string, over: Partial<SiteTemplateInput> = {}): SiteTemplateInput {
  return {
    id: 'starter',
    name: 'Starter',
    repo: { url: bare, branch: 'main' },
    themePath: 'wp-content/themes/starter',
    copyPlugins: true,
    copyMuPlugins: true,
    replacements: [
      { files: ['style.css'], find: 'Theme Name: Starter', with: 'Theme Name: {name}' },
      { files: ['package.json'], find: '"name": "starter"', with: '"name": "{slug}"' },
      { files: ['package.json', '**/*.php', 'assets/*'], find: STARTER_PLACEHOLDER_URL, with: '{localUrl}' },
    ],
    gitMode: 'fresh',
    commands: [['node', '-e', "require('fs').writeFileSync('build-marker.txt', 'built in ' + process.cwd())"]],
    activate: { theme: true, plugins: ['starter-helper'] },
    ...over,
  };
}

/** git config isolation for the code under test (no user/system config, no signing, file transport only). */
export function isolatedGitEnv(globalConfig = '/dev/null'): NodeJS.ProcessEnv {
  const { GIT_AUTHOR_NAME: _an, GIT_AUTHOR_EMAIL: _ae, GIT_COMMITTER_NAME: _cn, GIT_COMMITTER_EMAIL: _ce, ...rest } = GIT_TEST_ENV;
  return {
    ...rest,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_AUTHOR_NAME: undefined,
    GIT_AUTHOR_EMAIL: undefined,
    GIT_COMMITTER_NAME: undefined,
    GIT_COMMITTER_EMAIL: undefined,
    EMAIL: undefined,
  };
}

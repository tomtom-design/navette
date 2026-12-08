#!/usr/bin/env node
/*
 * Privacy check for the public repo (T31): greps every tracked file against a list of private
 * tokens (one case-insensitive regex per line) and reports only `path:line` for each hit — never
 * the matched text, never the pattern. The tokens file itself is gitignored and never printed.
 *
 * Usage: node scripts/privacy-check.mjs
 * Tokens file: $PRIVACY_TOKENS_FILE, else <repo root>/.privacy-tokens (missing -> skip, exit 0).
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

/** Run a command with argv (no shell) and collect stdout/stderr as buffers. */
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts });
    const out = [];
    const err = [];
    child.stdout?.on('data', (d) => out.push(d));
    child.stderr?.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

async function loadPatterns(tokensFile) {
  const raw = await readFile(tokensFile, 'utf8');
  const lines = raw.split(/\r?\n/);
  const patterns = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '' || line.startsWith('#')) continue;
    try {
      patterns.push(new RegExp(line, 'i'));
    } catch {
      throw new Error(`privacy: invalid regex on .privacy-tokens line ${i + 1}`);
    }
  }
  return patterns;
}

function isBinary(buf) {
  return buf.subarray(0, 8192).includes(0);
}

async function main() {
  const tokensFile = process.env.PRIVACY_TOKENS_FILE ?? path.join(repoRoot, '.privacy-tokens');

  let patterns;
  try {
    patterns = await loadPatterns(tokensFile);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      console.log('privacy: skipped (no .privacy-tokens)');
      process.exit(0);
      return;
    }
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
    return;
  }

  const tokensFileResolved = path.resolve(tokensFile);

  const ls = await run('git', ['ls-files', '-z'], { cwd: repoRoot });
  if (ls.code !== 0) {
    console.error(`privacy: git ls-files failed: ${ls.stderr.trim()}`);
    process.exit(1);
    return;
  }
  const files = ls.stdout.toString('utf8').split('\0').filter(Boolean);

  let matches = 0;
  let filesWithMatches = 0;

  for (const rel of files) {
    const abs = path.resolve(repoRoot, rel);
    if (abs === tokensFileResolved) continue;

    let buf;
    try {
      buf = await readFile(abs);
    } catch {
      continue; // e.g. broken symlink, deleted between ls-files and read
    }
    if (isBinary(buf)) continue;

    const fileLines = buf.toString('utf8').split(/\r?\n/);
    let fileHasMatch = false;
    for (let ln = 0; ln < fileLines.length; ln++) {
      const content = fileLines[ln];
      for (const re of patterns) {
        if (re.test(content)) {
          console.log(`${rel}:${ln + 1}`);
          matches++;
          fileHasMatch = true;
          break;
        }
      }
    }
    if (fileHasMatch) filesWithMatches++;
  }

  console.log(`privacy: ${matches} matches in ${filesWithMatches} files`);
  process.exit(matches > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(`privacy: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

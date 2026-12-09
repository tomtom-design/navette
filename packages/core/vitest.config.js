import { defineConfig } from 'vitest/config';

// E2E suites (NAVETTE_E2E=1) share docker containers (test/remotes, DDEV): run test files one at a time.
const e2e = process.env.NAVETTE_E2E === '1';

export default defineConfig({
  test: {
    fileParallelism: !e2e,
    // Unit tests: some spawn real git/rsync/ssh/ddev child processes, slow under load (T61). E2E keeps
    // its own much longer budget (shared docker containers, real network).
    ...(e2e ? { testTimeout: 300_000, hookTimeout: 300_000 } : { testTimeout: 20_000, hookTimeout: 30_000 }),
  },
});

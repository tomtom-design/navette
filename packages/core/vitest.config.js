import { defineConfig } from 'vitest/config';

// E2E suites (NAVETTE_E2E=1) share docker containers (test/remotes, DDEV): run test files one at a time.
const e2e = process.env.NAVETTE_E2E === '1';

export default defineConfig({
  test: {
    fileParallelism: !e2e,
    ...(e2e ? { testTimeout: 300_000, hookTimeout: 300_000 } : {}),
  },
});

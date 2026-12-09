import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Unit tests go through runCli end to end (DDEV/git/node child processes, some real: T61), slow
    // under load. The one e2e suite (NAVETTE_E2E=1) sets its own, much longer timeout already.
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});

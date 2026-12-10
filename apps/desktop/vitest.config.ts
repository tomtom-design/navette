import { defaultClientConditions, defaultServerConditions } from 'vite';
import { defineConfig } from 'vitest/config';

// Load @navette/core from its TypeScript sources (no stale dist during tests). Tests run in the
// node environment, which resolves through the SSR options: the top-level `resolve.conditions`
// only reach the client environment. test/core-source.test.ts fails if dist is loaded again.
const SOURCE = '@navette/source';

export default defineConfig({
  resolve: { conditions: [SOURCE, ...defaultClientConditions] },
  ssr: { resolve: { conditions: [SOURCE, ...defaultServerConditions] } },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Under load (other builds, e2e runs) a service test can take seconds: the 5 s default flaked (T107).
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});

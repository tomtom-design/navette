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
  },
});

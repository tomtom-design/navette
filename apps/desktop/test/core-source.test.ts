import { expandHome } from '@navette/core';
import { describe, expect, it } from 'vitest';

/**
 * File V8 actually executes for a core function (raw call sites: source maps would map a stale
 * dist/*.js back to src/*.ts and hide the problem).
 */
function executedCoreFile(): string | null | undefined {
  let file: string | null | undefined;
  const probe = {
    startsWith(): boolean {
      const saved = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
      Error.prepareStackTrace = (_err, sites) => sites;
      try {
        const sites = new Error().stack as unknown as NodeJS.CallSite[];
        file = sites[1]?.getFileName(); // [0] = this method, [1] = expandHome
      } finally {
        if (saved) Object.defineProperty(Error, 'prepareStackTrace', saved);
        else Reflect.deleteProperty(Error, 'prepareStackTrace');
      }
      return false;
    },
  };
  expandHome(probe as unknown as string);
  return file;
}

describe('vitest resolution', () => {
  it('loads @navette/core from its TypeScript sources, not packages/core/dist', () => {
    const file = executedCoreFile() ?? '';
    expect(file.replaceAll('\\', '/')).toMatch(/\/packages\/core\/src\/util\/paths\.ts$/);
  });
});

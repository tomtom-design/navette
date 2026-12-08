import { describe, expect, it } from 'vitest';
import { debugSwitches } from '../src/main/debug.js';

describe('debugSwitches (dev-only CDP port)', () => {
  it('opens a loopback CDP port when unpackaged and NAVETTE_DEBUG_PORT is set', () => {
    expect(debugSwitches({ isPackaged: false, env: { NAVETTE_DEBUG_PORT: ' 9333 ' } })).toEqual({
      switches: [
        ['remote-debugging-port', '9333'],
        ['remote-debugging-address', '127.0.0.1'],
      ],
    });
  });

  it('never opens it in a packaged build, whatever the environment says', () => {
    for (const port of ['9333', '1024', '65535']) {
      expect(debugSwitches({ isPackaged: true, env: { NAVETTE_DEBUG_PORT: port } })).toEqual({ switches: [] });
    }
  });

  it('stays off when the variable is unset or blank', () => {
    expect(debugSwitches({ isPackaged: false, env: {} })).toEqual({ switches: [] });
    expect(debugSwitches({ isPackaged: false, env: { NAVETTE_DEBUG_PORT: '  ' } })).toEqual({ switches: [] });
  });

  it('ignores invalid ports with a warning', () => {
    for (const bad of ['0', '80', '1023', '65536', '99999', '9333x', '-1', '1e4', '0x2000', '9333 --inspect']) {
      const r = debugSwitches({ isPackaged: false, env: { NAVETTE_DEBUG_PORT: bad } });
      expect(r.switches).toEqual([]);
      expect(r.warning).toMatch(/NAVETTE_DEBUG_PORT/);
    }
  });
});

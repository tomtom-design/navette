import { describe, expect, it } from 'vitest';
import { debugSwitches, packagedDebugGuard, REFUSED_SWITCHES } from '../src/main/debug.js';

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

describe('packagedDebugGuard (packaged builds refuse remote debugging)', () => {
  const switches = (...present: string[]) => (name: string) => present.includes(name);

  it('removes the CDP switches of a packaged launch and reports --inspect* by name', () => {
    expect(
      packagedDebugGuard({
        isPackaged: true,
        argv: ['/Applications/Navette.app/Contents/MacOS/Navette', '--remote-debugging-port=9333', '--remote-debugging-pipe', '--inspect=127.0.0.1:9229', '--inspect-brk'],
        hasSwitch: switches('remote-debugging-port', 'remote-debugging-pipe'),
      }),
    ).toEqual({ remove: ['remote-debugging-port', 'remote-debugging-pipe'], inspect: ['--inspect', '--inspect-brk'] });
  });

  it('catches a switch on argv even when Chromium does not report it, and the address switch', () => {
    const r = packagedDebugGuard({ isPackaged: true, argv: ['Navette', '--remote-debugging-port', '9222', '--remote-debugging-address=0.0.0.0'], hasSwitch: switches() });
    expect(r.remove).toEqual(['remote-debugging-port', 'remote-debugging-address']);
    expect(REFUSED_SWITCHES).toContain('remote-debugging-pipe');
  });

  it('leaves look-alike arguments and a clean launch alone', () => {
    expect(packagedDebugGuard({ isPackaged: true, argv: ['Navette', '--inspector-theme=dark', '--debugger', '--remote-debugging-portal'], hasSwitch: switches() })).toEqual({
      remove: [],
      inspect: [],
    });
    expect(packagedDebugGuard({ isPackaged: true, argv: ['Navette'], hasSwitch: switches() })).toEqual({ remove: [], inspect: [] });
  });

  it('does nothing in an unpackaged build (the dev CDP port stays available)', () => {
    expect(packagedDebugGuard({ isPackaged: false, argv: ['electron', '.', '--remote-debugging-port=9333', '--inspect'], hasSwitch: switches('remote-debugging-port') })).toEqual({
      remove: [],
      inspect: [],
    });
  });
});

/*
 * Electron fuse policy of every packaged build (dev `package`, release:build:unsigned and the signed
 * release:build), shared by the afterPack hook that flips them (scripts/after-pack.js) and by
 * `pnpm --filter desktop fuses:check <app>` (scripts/fuses-check.js), which reads them back.
 *
 * Fuses are bits in the Electron Framework binary, flipped before the bundle is signed:
 * - RunAsNode off: ELECTRON_RUN_AS_NODE cannot turn the signed binary into a plain Node.
 * - EnableNodeOptionsEnvironmentVariable off: NODE_OPTIONS (e.g. --require) is ignored.
 * - EnableNodeCliInspectArguments off: --inspect* and SIGUSR1 never open the Node inspector.
 * - EnableEmbeddedAsarIntegrityValidation on: app.asar must match the hash in Info.plist.
 * - OnlyLoadAppFromAsar on: the app is loaded from app.asar only (no app/ folder beside it).
 * - EnableCookieEncryption on: the Chromium cookie store is encrypted with a key in the Keychain
 *   ("Navette Safe Storage"). Agent and test launches of a packaged build pass --use-mock-keychain.
 * The two other V1 fuses keep Electron's defaults: LoadBrowserProcessSpecificV8Snapshot (off) and
 * GrantFileProtocolExtraPrivileges (on: the renderer is loaded from file://).
 *
 * Chromium switches (--remote-debugging-port, --remote-debugging-pipe) are not fuses: the main
 * process removes them in a packaged build (src/main/debug.ts).
 */

/** `option`: @electron/fuses FuseV1Options name; `key`: electron-builder `electronFuses` key. */
export const FUSES = Object.freeze([
  { option: 'RunAsNode', key: 'runAsNode', enabled: false },
  { option: 'EnableCookieEncryption', key: 'enableCookieEncryption', enabled: true },
  { option: 'EnableNodeOptionsEnvironmentVariable', key: 'enableNodeOptionsEnvironmentVariable', enabled: false },
  { option: 'EnableNodeCliInspectArguments', key: 'enableNodeCliInspectArguments', enabled: false },
  { option: 'EnableEmbeddedAsarIntegrityValidation', key: 'enableEmbeddedAsarIntegrityValidation', enabled: true },
  { option: 'OnlyLoadAppFromAsar', key: 'onlyLoadAppFromAsar', enabled: true },
]);

/** The policy in electron-builder's `electronFuses` shape (`packager.generateFuseConfig` input). */
export const FUSE_POLICY = Object.freeze(Object.fromEntries(FUSES.map((f) => [f.key, f.enabled])));

/** Fuse byte values in the binary (@electron/fuses FuseState): ASCII '0', '1', 'r'. */
const STATE = { 48: 'off', 49: 'on', 114: 'removed' };

/**
 * Compare a fuse wire read back with @electron/fuses `getCurrentFuseWire` against the policy.
 * `optionNames[i]` names fuse i (FuseV1Options). One line per fuse on the wire; `ok` when every
 * policy fuse has its expected state.
 */
export function checkFuseWire(wire, optionNames) {
  const lines = [];
  let ok = true;
  const indices = Object.keys(wire)
    .filter((k) => /^\d+$/.test(k))
    .map(Number)
    .sort((a, b) => a - b);
  const width = Math.max(...indices.map((i) => (optionNames[i] ?? `fuse #${i}`).length), 10);
  for (const i of indices) {
    const name = optionNames[i] ?? `fuse #${i}`;
    const actual = STATE[wire[i]] ?? `unknown (${wire[i]})`;
    const rule = FUSES.find((f) => f.option === name);
    if (!rule) {
      lines.push(`${name.padEnd(width)}  ${actual.padEnd(7)}  (Electron default, not in the policy)`);
      continue;
    }
    const expected = rule.enabled ? 'on' : 'off';
    const match = actual === expected;
    if (!match) ok = false;
    lines.push(`${name.padEnd(width)}  ${actual.padEnd(7)}  expected ${expected.padEnd(3)}  ${match ? 'ok' : 'MISMATCH'}`);
  }
  for (const rule of FUSES) {
    if (!indices.some((i) => optionNames[i] === rule.option)) {
      ok = false;
      lines.push(`${rule.option.padEnd(width)}  missing  expected ${rule.enabled ? 'on' : 'off'}  MISMATCH (not on this Electron's fuse wire)`);
    }
  }
  return { ok, lines };
}

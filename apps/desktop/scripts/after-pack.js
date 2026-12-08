// electron-builder afterPack hook (electron-builder.config.js), every packaged build:
// 1. Flip the Electron fuses of scripts/fuses.js, with electron-builder's own @electron/fuses
//    (`packager.addElectronFuses`, its documented afterPack alternative to `electronFuses`). Here
//    rather than through `electronFuses` because electron-builder flips those AFTER this hook, which
//    would break the ad hoc seal below; the signed build signs after this hook either way.
// 2. Unsigned builds (`mac.identity: null`: dev `package`, release:build:unsigned): seal the bundle
//    with an ad hoc signature. `codesign --sign -` uses no identity (nothing from the Keychain); it
//    only makes the renamed, fused bundle consistent (identifier app.navette.desktop, sealed
//    resources) so macOS accepts it as one app, e.g. for the login item. Not a Developer ID
//    signature: no notarization, no Gatekeeper approval for downloads. The signed release build
//    (release:build) is signed by electron-builder right after this hook.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { FUSE_POLICY } from './fuses.js';

export default async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  await context.packager.addElectronFuses(context, await context.packager.generateFuseConfig(FUSE_POLICY));
  if (context.packager.platformSpecificBuildOptions.identity === null) {
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  }
}

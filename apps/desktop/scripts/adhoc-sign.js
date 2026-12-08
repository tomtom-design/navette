// electron-builder afterPack hook (see electron-builder.yml): seal the unsigned build with an
// ad-hoc signature. `codesign --sign -` uses no identity (nothing from the Keychain); it only makes
// the renamed bundle consistent (identifier app.navette.desktop, sealed resources) so macOS accepts
// it as one app, e.g. for the login item. Not a Developer ID signature: no notarization, no
// Gatekeeper approval for downloads.
import { execFileSync } from 'node:child_process';
import path from 'node:path';

export default function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
}

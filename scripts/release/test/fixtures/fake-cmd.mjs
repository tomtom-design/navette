// Fake gh / op / security / codesign / spctl / xcrun / hdiutil / diskutil / newfs_hfs / ditto for the
// release tests. Each call appends its argv (JSON) to $FAKE_LOG_DIR/<name>.log; behaviour comes from
// the JSON file at $FAKE_CONFIG. No network, no keychain, no 1Password, no disk images.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const IDENTITIES = `Policy: Code Signing
  Matching identities
  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Example Org (ABCDE12345)"
     1 valid identities found
`;

export function run(name) {
  const argv = process.argv.slice(2);
  const logDir = process.env.FAKE_LOG_DIR;
  appendFileSync(path.join(logDir, `${name}.log`), JSON.stringify(argv) + '\n');
  const cfgFile = process.env.FAKE_CONFIG;
  const cfg = cfgFile && existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')) : {};
  const exit = (code, out = '', err = '') => {
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    process.exitCode = code;
  };
  const sub = argv.slice(0, 2).join(' ');

  switch (name) {
    case 'gh':
      if (sub === 'auth status') return exit(cfg.ghAuthExit ?? 0, '', 'github.com\n  Logged in to github.com account example-user\n');
      if (sub === 'release view') return cfg.ghReleaseExists ? exit(0, 'title:\tNavette\n') : exit(1, '', 'release not found\n');
      if (sub === 'release create') {
        const notes = argv[argv.indexOf('--notes-file') + 1];
        appendFileSync(path.join(logDir, 'gh-notes.md'), readFileSync(notes, 'utf8'));
        return exit(cfg.ghCreateExit ?? 0, 'https://github.com/tomtom-design/navette/releases/tag/untagged-0123\n');
      }
      return exit(1, '', `fake gh: unexpected ${argv.join(' ')}\n`);
    case 'op':
      if (argv[0] === 'whoami') return exit(cfg.opWhoamiExit ?? 0, 'URL: https://example.1password.com\nEmail: someone@example.com\n');
      if (argv[0] === 'read') {
        const value = cfg.opValues?.[argv[1]];
        return value === undefined ? exit(1, '', '[ERROR] could not read secret\n') : exit(0, `${value}\n`);
      }
      return exit(1, '', 'fake op: unexpected\n');
    case 'security':
      return exit(cfg.securityExit ?? 0, cfg.identities ?? IDENTITIES);
    case 'codesign':
    case 'spctl':
    case 'xcrun':
      return exit(
        cfg[`${name}Exit`] ?? 0,
        '',
        `${path.basename(argv[argv.length - 1])}: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: Example Org (ABCDE12345)\n`,
      );
    case 'hdiutil':
      if (argv[0] === 'attach') return exit(cfg.hdiutilAttachExit ?? 0, '/dev/disk99          \t                               \n');
      if (argv[0] === 'detach') return exit(0, '"disk99" ejected.\n');
      return exit(1, '', 'fake hdiutil: unexpected\n');
    case 'diskutil':
    case 'newfs_hfs':
      return exit(0);
    case 'ditto': {
      // ditto -x -k <zip> <dest>
      const dest = argv[argv.length - 1];
      if (!cfg.dittoNoApp) mkdirSync(path.join(dest, 'Navette.app'), { recursive: true });
      return exit(0);
    }
    default:
      return exit(127, '', `fake: unknown command ${name}\n`);
  }
}

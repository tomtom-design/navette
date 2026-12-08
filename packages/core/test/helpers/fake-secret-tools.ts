/*
 * Fake `op` and `security` executables for secrets tests. Tests put ONLY this directory on PATH and pass
 * empty fallback dirs, so the real 1Password CLI / login keychain can never be reached.
 * Every invocation appends its argv to $FAKE_LOG; the fake keychain stores items as files in $FAKE_STORE.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const FAKE_OP = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
case "$FAKE_OP_MODE" in
  ok) printf '%s' "$FAKE_SECRET"; exit 0 ;;
  ok-newline) printf '%s\\n' "$FAKE_SECRET"; exit 0 ;;
  empty) exit 0 ;;
  not-signed-in) echo '[ERROR] 2026/12/07 14:00:00 You are not currently signed in. Please run \`op signin --help\` for instructions' >&2; exit 1 ;;
  locked) echo '[ERROR] 2026/12/07 14:00:00 error initializing client: connecting to desktop app: 1Password is locked' >&2; exit 1 ;;
  cancelled) echo '[ERROR] 2026/12/07 14:00:00 error initializing client: authorization prompt dismissed, please try again' >&2; exit 1 ;;
  not-found) echo '[ERROR] 2026/12/07 14:00:00 could not read secret '"'"'op://Private/Nope/credential'"'"': error retrieving item: "Nope" isn'"'"'t an item in the "Private" vault. Specify the item with its UUID, name, or domain.' >&2; exit 1 ;;
  weird) printf '%s' "$FAKE_SECRET"; echo '[ERROR] 2026/12/07 14:00:00 something unexpected happened' >&2; exit 1 ;;
  slow) exec /bin/sleep 5 ;;
  *) echo "fake op: unknown mode $FAKE_OP_MODE" >&2; exit 2 ;;
esac
`;

const FAKE_SECURITY = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
svc=; acct=; hex=
parse() {
  while [ $# -gt 0 ]; do
    case "$1" in
      -s) svc="$2"; shift 2 ;;
      -a) acct="$2"; shift 2 ;;
      -X) hex="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
}
if [ "$FAKE_SEC_MODE" = "denied" ]; then
  echo 'security: SecKeychainItemCopyContent: The user name or passphrase you entered is not correct.' >&2; exit 51
fi
cmd="$1"; shift
if [ "$cmd" = "-i" ]; then
  read -r line
  set -- $line
  cmd="$1"; shift
fi
parse "$@"
item="$FAKE_STORE/$svc.$acct"
case "$cmd" in
  find-generic-password)
    if [ -f "$item" ]; then /bin/cat "$item"; echo; exit 0; fi
    echo 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' >&2; exit 44 ;;
  add-generic-password)
    printf '%s' "$hex" | /usr/bin/xxd -r -p > "$item"; exit 0 ;;
  delete-generic-password)
    if [ -f "$item" ]; then /bin/rm "$item"; echo 'keychain: "/fake/login.keychain-db"'; exit 0; fi
    echo 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' >&2; exit 44 ;;
esac
echo "fake security: unknown command $cmd" >&2; exit 2
`;

export interface FakeSecretTools {
  dir: string;
  binDir: string;
  emptyDir: string;
  store: string;
  log: string;
  /** Child environment for a SecretResolver: PATH = the fake bin dir only. */
  env(extra?: Record<string, string>): NodeJS.ProcessEnv;
  calls(): Promise<string[]>;
  cleanup(): Promise<void>;
}

export async function createFakeSecretTools(): Promise<FakeSecretTools> {
  const dir = await mkdtemp(path.join(tmpdir(), 'navette-secrets-'));
  const binDir = path.join(dir, 'bin');
  const emptyDir = path.join(dir, 'empty');
  const store = path.join(dir, 'store');
  const log = path.join(dir, 'calls.log');
  await Promise.all([mkdir(binDir), mkdir(emptyDir), mkdir(store)]);
  await writeFile(path.join(binDir, 'op'), FAKE_OP);
  await writeFile(path.join(binDir, 'security'), FAKE_SECURITY);
  await chmod(path.join(binDir, 'op'), 0o755);
  await chmod(path.join(binDir, 'security'), 0o755);
  return {
    dir,
    binDir,
    emptyDir,
    store,
    log,
    env: (extra = {}) => ({ PATH: binDir, FAKE_LOG: log, FAKE_STORE: store, ...extra }),
    calls: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

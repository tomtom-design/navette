/*
 * Fake `op` and `security` executables for secrets tests. Tests put ONLY this directory on PATH and pass
 * empty fallback dirs, so the real 1Password CLI / login keychain can never be reached.
 * Every invocation appends its argv to $FAKE_LOG; the fake keychain stores items as files in $FAKE_STORE.
 * `op` modes ($FAKE_OP_MODE) cover the value ($FAKE_SECRET, or the content of $FAKE_SECRET_FILE for `file`) and op 2.x's
 * error messages, the several-accounts ones included; `op account list` prints FAKE_OP_ACCOUNTS_JSON
 * (or fails with FAKE_OP_ACCOUNTS=fail).
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const MULTIPLE_ACCOUNTS =
  '[ERROR] 2026/12/09 10:00:00 multiple accounts found. Use the --account flag or set the OP_ACCOUNT environment variable to select an account.';

/** What `op account list --format=json` prints (op 2.x fields; emails and ids must never reach an error). */
export const FAKE_OP_ACCOUNTS_JSON = JSON.stringify([
  { url: 'https://example.1password.com/', email: 'someone@example.com', user_uuid: 'AAAAAAAAAAAAAAAAAAAAAAAAAA', account_uuid: 'BBBBBBBBBBBBBBBBBBBBBBBBBB', shorthand: 'my' },
  { url: 'example-team.1password.ca', email: 'other@example.org', user_uuid: 'CCCCCCCCCCCCCCCCCCCCCCCCCC', account_uuid: 'DDDDDDDDDDDDDDDDDDDDDDDDDD' },
]);

const FAKE_OP = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = "account" ]; then
  case "$FAKE_OP_ACCOUNTS" in
    fail) echo '[ERROR] 2026/12/09 10:00:00 could not list accounts' >&2; exit 1 ;;
    *) printf '%s' '${FAKE_OP_ACCOUNTS_JSON}'; exit 0 ;;
  esac
fi
case "$FAKE_OP_MODE" in
  ok) printf '%s' "$FAKE_SECRET"; exit 0 ;;
  file) /bin/cat "$FAKE_SECRET_FILE"; exit 0 ;;
  multiple-accounts) echo '${MULTIPLE_ACCOUNTS}' >&2; exit 1 ;;
  needs-account)
    case " $* " in *" --account "*) printf '%s' "$FAKE_SECRET"; exit 0 ;; esac
    echo '${MULTIPLE_ACCOUNTS}' >&2; exit 1 ;;
  ambiguous-account) echo '[ERROR] 2026/12/09 10:00:00 found multiple accounts for filter "example.1password.com"' >&2; exit 1 ;;
  unknown-account) echo '[ERROR] 2026/12/09 10:00:00 found no accounts for filter "nowhere.1password.com"' >&2; exit 1 ;;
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

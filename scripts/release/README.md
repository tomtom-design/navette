# `pnpm release`

Cuts a Navette release from your Mac in one command. It runs the preflight checks, bumps the
versions, writes `CHANGELOG.md`, builds and verifies the desktop app, then commits
`Release vX.Y.Z`, creates a signed annotated tag and a **draft** GitHub Release.

It never pushes and never publishes. Those steps are printed at the end, for after approval.

```bash
pnpm release 0.2.0 --dry-run          # rehearsal: unsigned build, nothing committed, files restored
pnpm release 0.2.0                    # the real thing (signed + notarized)
pnpm release 0.3.0-beta.1 --yes       # a prerelease, without the CHANGELOG pause
```

| Argument / flag | Meaning |
| --- | --- |
| `<version>` | Required. Strict semver `X.Y.Z` or `X.Y.Z-pre`: no `v`, no `+build`. A prerelease gets `--prerelease` on the GitHub Release. |
| `--dry-run` | Uses the unsigned build. Skips 1Password, the RAM disk, codesign/spctl/stapler, the commit, the tag and every GitHub write. Prints what it would run, the notes and the checksums, then restores every file it changed. |
| `--yes` | Skips the pause that lets you edit `CHANGELOG.md`. |
| `--skip-gates` | Skips the build/test/lint/typecheck/privacy gates. Only allowed with `--dry-run`. |
| `--help` | Shows the usage. |

pnpm 11 passes everything after the script name through to the script, so no `--` is needed.
If you add one anyway (`pnpm release -- 0.2.0`), pnpm forwards it as is and the script ignores it.

## What it does

1. **Preflight.** Prints one ✓/✗ line per check.
   - You are on `main` and the working tree is clean.
   - After `git fetch origin main`, HEAD equals `origin/main`.
   - `gh auth status` succeeds.
   - The version is greater than the highest `v<semver>` tag. With no tag yet, it must be at least the current `apps/desktop/package.json` version, so the first release can be `0.1.0`.
   - Tag `v<version>` exists neither locally nor on origin, and there is no GitHub Release for it yet.
   - Real mode only: `op whoami` succeeds, the three `NAVETTE_NOTARY_*_REF` variables are `op://` references, and `security find-identity -v -p codesigning` lists a Developer ID Application identity (or the one in `NAVETTE_MAC_IDENTITY`).
   - The gates run last, in order, stopping at the first failure: `pnpm -r build`, `pnpm -r test`, `pnpm lint`, `pnpm typecheck`, `pnpm privacy`. In real mode they are not started when an earlier check already failed.

   Real mode stops on any ✗, before touching a file. A dry run keeps going, prints every ✗ and exits 1 at the end.
2. **Versions.** Sets `version` in the root `package.json` (right after `"private"` if absent) and in every workspace `package.json` listed by `pnpm-workspace.yaml` (only `dir/*` and `dir` patterns are supported).
3. **CHANGELOG.md** ([Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/)).
   - Entries come from `git log --no-merges --format=%s <last tag>..HEAD` (all history before the first tag), oldest first.
   - `T<n>: <title>` becomes `- <title> (T<n>)`; other subjects are kept as they are; `Release v…` commits are skipped.
   - A title starting with Fix/Fixes/Fixed goes under `### Fixed`, everything else under `### Changed`.
   - The new `## [X.Y.Z] - YYYY-MM-DD` section goes right below `## [Unreleased]`. Hand-written Unreleased notes are used as-is (verbatim, byte-for-byte) and the commit list is not added; the commit list above is generated only when Unreleased is empty. Either way Unreleased ends up empty.
   - The compare links at the bottom are updated.
4. **Pause.** On a terminal, without `--yes`, it shows a short summary of the changes and waits for Enter, so you can edit `CHANGELOG.md`. Ctrl-C aborts and restores the files. The release notes are taken from the file as it is after the pause.
5. **Notary key** (real mode only). It reads the key, key id and issuer with `op read`. The values stay in memory and go only into the signed build's environment, never into argv. The `.p8` is written to a RAM disk, never to the system disk.
6. **Build.**
   - Deletes `apps/desktop/release/`, then runs `pnpm --filter desktop release:build` (`release:build:unsigned` for a dry run).
   - Checks that the 5 upload files and `mac-arm64/Navette.app` exist, and that `latest-mac.yml` has `version: X.Y.Z` and names the zip and the dmg.
   - Runs `pnpm --filter desktop fuses:check` on the app.
   - Real mode only: `codesign --verify --deep --strict`, `spctl --assess --type execute` and `xcrun stapler validate` on the app, then `ditto -x -k` to extract the zip to a temp dir and `codesign --verify --deep --strict` + `xcrun stapler validate` on the app inside it too. No signature check runs on the dmg: it is unsigned by design (a signed but un-notarized dmg is worse for Gatekeeper).
   - Prints the SHA-256 of the 5 upload files.
7. **Commit, tag, draft** (real mode only).
   - `git add` and `git commit -m "Release vX.Y.Z" -- <the package.json files> CHANGELOG.md`.
   - `git tag -s vX.Y.Z -m "Navette vX.Y.Z"`.
   - `gh release create vX.Y.Z --repo tomtom-design/navette --draft --target main --title "Navette vX.Y.Z" --notes-file <notes> [--prerelease] <5 files>`. The notes are the changelog section plus the checksums in a fenced block.

   Signing comes from your git config. If the commit fails, 1Password may be waiting for approval: approve it and run the release again.

## Environment

Set these in your shell profile, never in the repo. The values below are examples.

| Variable | Example | Use |
| --- | --- | --- |
| `NAVETTE_NOTARY_KEY_REF` | `op://Example Vault/Example Notary Key/AuthKey.p8` | 1Password ref of the App Store Connect API key (.p8 content). |
| `NAVETTE_NOTARY_KEY_ID_REF` | `op://Example Vault/Example Notary Key/key id` | Ref of the key id. |
| `NAVETTE_NOTARY_ISSUER_REF` | `op://Example Vault/Example Notary Key/issuer` | Ref of the issuer id. |
| `NAVETTE_MAC_IDENTITY` | `Developer ID Application: Example Org (ABCDE12345)` | Optional. Signing identity (name or SHA-1), passed to the build as `CSC_NAME`. Unset: electron-builder picks the Developer ID Application identity from the login keychain. |

The signed build gets a copy of your environment without `CSC_LINK`, `CSC_KEY_PASSWORD` or any
`APPLE_*` variable, plus `CSC_NAME` (if set above) and `APPLE_API_KEY` (the .p8 path on the RAM disk),
`APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. The unsigned build gets the same stripped copy with
`CSC_IDENTITY_AUTO_DISCOVERY=false` and no `CSC_NAME`.

## What it never does

- It never pushes a branch or a tag, and never publishes a release: the GitHub Release stays a draft.
- It never prints secrets. The notary values and every line of the .p8 are replaced by `***` in the
  build, verification, git and gh output it relays. Identity names, team ids and 1Password refs are
  never printed either; preflight only says "found" or "missing <VAR>".
- It never writes the key to the system disk, and never passes it in argv.
- It never resets anything after the release commit exists. If something fails after that point, it
  prints the state and the exact commands to finish by hand.
- It never runs a shell: every child process is spawned with an argv array.

## Restore

The script keeps the original bytes of every file it touches (the package.json files and
`CHANGELOG.md`) and puts them back on any failure before the commit, on SIGINT/SIGTERM and at the
end of a dry run.

If a `package.json` changed after the script wrote it (someone edited it meanwhile), it is left as
is, with a warning. `CHANGELOG.md` is restored anyway, since the script owns it.

## RAM disk

`notarytool` refuses a pipe or `/dev/fd` for `--key`, so the key needs a real file. The script
creates one on a RAM disk, as a normal user:

```bash
hdiutil attach -nomount ram://8192                    # 4 MiB, prints /dev/diskN
newfs_hfs -v NavetteKey /dev/diskN
diskutil mount -mountOptions nobrowse -mountPoint "$(mktemp -d)" /dev/diskN   # hidden from Finder
# <mount>/navette/ (0700) holds AuthKey.p8 (0600)
hdiutil detach /dev/diskN -force                      # after the build, on any failure, on Ctrl-C
```

The key is written only once the mount point is really on another device than its parent.
`hdiutil info` should show no leftover RAM disk afterwards.

## After the draft is created

The script prints these commands. Run them once the release is approved:

```bash
git push origin main
git push origin vX.Y.Z
gh release edit vX.Y.Z --repo tomtom-design/navette --draft=false
gh release view vX.Y.Z --repo tomtom-design/navette --json isDraft,isPrerelease,tagName,assets   # check
```

## Development

```bash
pnpm --filter @navette/release test        # vitest, all fakes: no network, gh, op, codesign or hdiutil
pnpm --filter @navette/release typecheck
```

Node 24 runs the TypeScript directly through type stripping, with no build step. So the sources use
erasable syntax only and `.ts` relative imports.

`main(argv, deps)` takes every external dependency as an argument: the repo root, the gates, the
desktop build and fuses commands, stdin/TTY, signals, and a `PATH`. The tests use a temp repo with a
bare origin, fake `gh`/`op`/`security`/`codesign`/`spctl`/`xcrun`/`hdiutil`/`diskutil`/`newfs_hfs`
on `PATH`, an isolated git config, and a throwaway ssh key for the signed commit and tag.

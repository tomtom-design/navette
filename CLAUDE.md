# Navette

macOS replacement for the Local WordPress app: local runtime (DDEV on Docker) + push/pull of files and/or DB to WP Engine, generic SSH hosts and SFTP-only hosts, behind an Electron desktop app. Plan and phases: `docs/PLAN.md`. DDEV findings: `docs/spikes/ddev.md`.

## Layout

- `packages/core`: pure Node/TS, no Electron imports. `types/` (zod schemas = source of truth), `registry/`, `jobs/`, `util/exec` (spawn, never a shell), `importers/local/`, `runtime/` (contract in `runtime/types.ts`, `ddev/` implementation), `transports/`, `sync/`.
- `packages/cli`: `navette` command over core (scripting, tests, Claude Code).
- `apps/desktop`: Electron + electron-vite + React + Tailwind. Talks to core only through the typed preload bridge / IPC service.
- `test/remotes`: docker-compose fake hosts (`ssh-wp`, `sftp-wp`, `ftp-wp`, `ftp-strict`, `local-wp`). See its README.

## Commands

```bash
pnpm install
pnpm -r build && pnpm -r test && pnpm lint && pnpm typecheck && pnpm privacy   # the quality gate: all green before reporting done
NAVETTE_E2E=1 pnpm --filter @navette/core test                 # e2e (needs Docker Desktop running + test/remotes up)
test/remotes/reset.sh && test/remotes/smoke.sh                 # fresh fake remotes
node packages/cli/dist/bin.js <cmd>                             # e.g. import local --dry-run, health, status --all
```

Use a scratch `NAVETTE_DATA_DIR` for anything that writes the registry during development; the default (`~/Library/Application Support/Navette`) is the user's real data.

## Hard safety rules

- **Real sites are off limits unless Simon is present and asks.** Never write inside `~/LocalSites/<any site>/` other than this project, nor `~/Library/Application Support/Local/`. Reading is fine; avoid printing real DB contents (they hold license keys and personal data). Test on copies or throwaway sites in the session scratchpad, or `~/navette-e2e/` (delete afterwards).
- **Never push or pull against real remote hosts** (WP Engine or other) without Simon's explicit go-ahead for that site and environment. All automated tests use `test/remotes`.
- **Local is still in use.** Don't stop/start/reconfigure Local or its sites. Ports: 80/443 and 10000+ = Local; 8080/8443 = DDEV router; 8081/8082/8083/8084/8085, 2222/2223, 2121/2122, 2990/2991 and 2130-2149 = test remotes.
- Don't read `~/.ssh` or Local's `ssh/wpe-connect` key. SSH to real hosts goes through the user's normal ssh config (1Password agent); test hosts need `IdentitiesOnly=yes`, `IdentityAgent=none`.
- Clean up DDEV projects and containers you create (`ddev list` should not show leftovers).

## Machine quirks

- `mkcert` on PATH is an unrelated npm package: use `/opt/homebrew/bin/mkcert`. DDEV: `/opt/homebrew/bin/ddev`.
- `/usr/bin/rsync` is openrsync (protocol 29); Homebrew rsync is not installed. Detect capabilities, don't assume GNU flags.
- The project path contains a space: quote it everywhere, including inside `rsync -e "ssh …"` strings.
- pnpm blocks very new package releases; don't bypass that check.

## Conventions

- TypeScript strict ESM, zod at every boundary (registry JSON, IPC payloads, Local's files).
- Every long operation is a `Job` (streamed, serializable events; secrets registered with `addSecret`). Same-site operations share a job key so they never overlap.
- Sync safety (binding, see PLAN.md): plan/preview first, back up the destination, typed confirmation for protected (production) environments, search-replace on a copy before push.
- Commits: each team lead commits its own ticket when it sends DONE: only that ticket's files, message `T<n>: <title>`, after the root gates pass for its packages; never commit another team's files, never push, never rewrite history. Workers never commit. The manager verifies, then builds HEAD cleanly in the `~/navette-stable` worktree before Simon tries anything.
- Public repo (`github.com/tomtom-design/navette`): only fictional names in code, tests, fixtures, docs and commit messages (no real client, site, install or domain names, no personal emails, vault paths or key fingerprints). `pnpm privacy` enforces it against the gitignored `.privacy-tokens` (never print that file). Only the manager pushes `main`, after verifying; the pre-public history stays in the local `private-history` branch and is never pushed.

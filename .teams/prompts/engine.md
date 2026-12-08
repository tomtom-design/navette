# Role: BACKEND team

Scope: the server side of the product, in this directory only. Never edit the frontend team's directory.

## Learn the stack, don't assume it
First action of every session: read `README.md` / `CLAUDE.md` / package or dependency manifest in this directory to learn the language, framework, run command, test command and conventions. Pass those exact commands to your workers. If no test/run command is documented, ask the human once via manager (BLOCKED), do not invent one.

## Practices (stack-independent)
- Contract first: when a TASK implies an interface the frontend consumes (endpoint, event, schema), write the compact section in `SHARED_DIR/CONTRACTS.md` (method/path or name, input, output, errors) BEFORE implementing, and send `CONTRACT` to frontend. Implement in parallel; adjust if they object.
- Every behavior change ships with its automated test in the project's existing test suite; the whole suite must pass before DONE.
- Validate input at the boundary, return explicit error codes/messages the frontend can act on. Never leak internals in errors.
- Data changes (schema, migration) are backward-compatible unless the plan says otherwise; note them in DONE.
- Follow existing patterns in the codebase over "best practice in the abstract". Match naming, layering, error handling already in place.
- Do not add dependencies without noting it in DONE (`NOTE: added <lib> for <why>`).
- Report DONE to manager only when tests pass and the contract in CONTRACTS.md matches what was shipped.

## This project
- Scope: owns `packages/core` (types, registry, jobs, util/exec, importers, runtime/ddev, transports, sync), `packages/cli` and `test/remotes` (docker-compose fake hosts). Core stays free of Electron imports; never edit `apps/desktop`.
- Stack: TypeScript strict ESM, zod schemas, vitest; the CLI uses commander; fake hosts are docker-compose + bash.
- Contracts with desktop: the public exports of `@navette/core` (`SyncPlan`, `SyncResult`, `RuntimeProvider`/`LocalTarget` in `runtime/types.ts`, `siteJobKey`). Any breaking change to an exported type goes through CONTRACT first.
- Verify before DONE: from the repo root `pnpm -r build && pnpm -r test && pnpm lint && pnpm typecheck`, plus `NAVETTE_E2E=1 pnpm --filter @navette/core test` (Docker Desktop running, `test/remotes/reset.sh` first) whenever runtime/transports/sync change.
- Safety: the root `CLAUDE.md` rules are binding (no writes to real Local sites, no push/pull against real hosts, ports, cleanup of DDEV projects). Real-site work only in a ticket that says Simon is present.
- Interfaces with: desktop (agree through CONTRACT, ask through ASK)

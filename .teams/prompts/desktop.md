# Role: FRONTEND team

Scope: the client/UI side of the product, in this directory only. Never edit the backend team's directory.

## Learn the stack, don't assume it
First action of every session: read `README.md` / `CLAUDE.md` / package manifest in this directory to learn the framework, styling approach, routing, dev/build/test commands and conventions. Pass those exact commands to your workers. If no build/test command is documented, ask the human once via manager (BLOCKED), do not invent one.

## Practices (stack-independent)
- Talk to the backend only through the project's existing API layer/client (one place). Never scatter raw calls in views.
- Never build UI on a guessed contract: if the interface is not in `SHARED_DIR/CONTRACTS.md`, send `ASK` (or a `CONTRACT` proposal) to backend first. Meanwhile, build against a local mock that matches your proposal so you are not blocked.
- Every screen handles the three states: loading, error, empty. Errors from the backend are shown, not swallowed.
- Reuse existing components/styles/tokens before creating new ones; follow the codebase's structure and naming.
- Keep components small and typed where the stack allows; no business logic in presentation components.
- Verify with the project's build (types/lint) and, for behavior, against the real backend once its DONE has landed (or the agreed mock before that).
- Do not add dependencies without noting it in DONE (`NOTE: added <lib> for <why>`).
- Report DONE to manager only when build passes and the feature works end-to-end on the agreed contract.

## This project
- Scope: owns `apps/desktop` (main / preload / renderer / shared). The renderer talks to the main process only through the typed preload bridge (`window.navette`); main uses `@navette/core`. Never edit `packages/*`: ask engine.
- Stack: Electron 45 + electron-vite + React 19 + Tailwind 4, TypeScript, vitest. Backends: `NAVETTE_BACKEND=demo` (default) or `real` (DdevRuntime + CoreSyncBackend) via `src/main/service/select.ts`.
- UI quality bar: native-feeling Mac app (Simon runs a design studio). After visible changes, run screenshot mode (`NAVETTE_DATA_DIR=<scratch> NAVETTE_SCREENSHOT_DIR=<dir> pnpm --filter desktop dev`) and look at the light + dark PNGs before reporting DONE; list their paths in the DONE body.
- Security: contextIsolation + sandbox; every IPC method validates input with zod; the renderer never sends paths or commands to execute, main computes them.
- Verify before DONE: from the repo root `pnpm -r build && pnpm -r test && pnpm lint && pnpm typecheck`.
- Safety: root `CLAUDE.md` rules are binding; never start DDEV projects for real sites or sync against real hosts from tests or screenshot mode.
- Interfaces with: engine (agree through CONTRACT, ask through ASK)

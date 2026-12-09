/*
 * @navette/core: pure Node (no Electron imports). Used by the desktop main process and the CLI.
 *
 * Layout (later phases slot in next to these):
 *   types/       zod schemas (source of truth) + inferred types
 *   registry/    sites + environments JSON store
 *   jobs/        Job / JobManager: streamed, serializable long operations
 *   util/        exec (spawn wrapper), atomic writes, redaction, paths
 *   importers/   local/ (read-only import from Local)
 *   runtime/     (phase 2) RuntimeProvider → DdevRuntime
 *   transports/  (phase 2/4) ssh, sftp, git deploy
 *   sync/        (phase 2) plan → backup → execute → verify
 *   secrets/     secret references: 1Password (`op read`), macOS Keychain (`security`)
 *   wpengine/    WP Engine API client (installs, backup points, cache purge)
 *   deploy/      git deploy (WP Engine GitHub Action): code paths, plan, push + follow the Actions run via gh
 */
export * from './errors.js';
export * from './types/index.js';
export * from './registry/index.js';
export * from './jobs/index.js';
export * from './util/exec.js';
export * from './util/fs.js';
export * from './util/ids.js';
export * from './util/lines.js';
export * from './util/paths.js';
export * from './util/redact.js';
export * from './importers/local/index.js';
export * from './runtime/types.js';
export * from './runtime/ddev/index.js';
export * from './util/sql-dump.js';
export * from './util/sql-collations.js';
export * from './transports/index.js';
export * from './sync/index.js';
export * from './sites/theme.js';
export * from './sites/new-site.js';
export * from './sites/admin-login.js';
export * from './sites/templates.js';
export * from './sites/apply-template.js';
export * from './sites/updates.js';
export * from './secrets/index.js';
export * from './wpengine/index.js';
export * from './deploy/index.js';

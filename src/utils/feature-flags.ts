/**
 * @file src/utils/feature-flags.ts
 * @description
 * Flags for GUI controls whose values the server does not enforce yet.
 *
 * A control belongs behind a flag while nothing server-side reads the value it
 * writes: a toggle that changes no authorization outcome tells the operator that
 * access was restricted while the API still serves the request.
 *
 * ### Features:
 * - COLLECTION_PERMISSION_MATRIX_ENABLED: gates the Collection Builder role matrix
 */

/**
 * Collection Builder -> Tab 3 -> role permission matrix (view/edit/write per role).
 *
 * OFF until the matrix is enforced. It writes
 * `collection.permissions[roleName] = { view, edit, write }`, but no core reader
 * consumes that shape: API authorization runs through the role permission set and
 * `can()` (`@src/databases/auth/can`), the editor sidebar reads a different key set
 * (`read`/`write`/`create`/`delete`, keyed by `user.role`), and the only consumer of
 * `collection.permissions` is the unified-data-hub plugin. A builder could therefore
 * "deny Editor access" and Editor kept writing.
 *
 * Flip to `true` only together with (a) a server-side reader for that exact shape in
 * the CRUD path and (b) a migration for values already stored on live collections.
 */
export const COLLECTION_PERMISSION_MATRIX_ENABLED = false;

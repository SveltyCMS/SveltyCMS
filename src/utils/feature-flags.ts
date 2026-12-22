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
 * Enabled: the matrix is now enforced server-side. The builder writes
 * `collection.permissions[roleKey] = { view, edit, write }`; the CRUD/SDK/API
 * path reads that exact shape (see
 * `src/services/sdk/namespaces/collections/collection-permission-matrix.ts`) and
 * maps it onto the CRUD actions it governs:
 *
 *   view  -> read (list / detail)
 *   edit  -> create + update
 *   write -> delete
 *
 * The matrix is a *restrictive* layer on top of RBAC (`can()`): admins and
 * system callers are exempt, an explicit `false`/missing flag denies (fail
 * closed), and a collection with no matrix — or with the legacy
 * `read/create/write/delete` shape — is left to RBAC exactly as before, so
 * existing stored collections behave identically.
 */
export const COLLECTION_PERMISSION_MATRIX_ENABLED = true;

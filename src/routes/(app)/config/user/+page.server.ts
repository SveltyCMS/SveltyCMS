/**
 * @file src/routes/(app)/config/user/+page.server.ts
 * @description Legacy admin entry point: `/config/user` → the real user page.
 *
 * User management moved from `/config/user` to `/user` (the page that owns the
 * profile + management views). The old path is still linked from older docs,
 * bookmarks and E2E role walks — the RBAC suite navigates `/config/user` and
 * asserts it lands on `/user`. Without a route the request 404s, so the
 * assertion never settles where it expects.
 *
 * This page only redirects; `/user` keeps the `user:manage` checks and renders
 * the caller's own profile for a user without that grant. Typed with the generic
 * `ServerLoad` so the file does not depend on the generated `./$types` module.
 */

import { redirect, type ServerLoad } from "@sveltejs/kit";

export const load: ServerLoad = async () => {
  throw redirect(302, "/user");
};

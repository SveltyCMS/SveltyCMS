/**
 * @file tests/unit/routes/config-user-redirect.test.ts
 * @description The legacy `/config/user` entry point redirects to `/user`.
 *
 * Role walks (and older bookmarks/docs) still navigate `config/user`. The route
 * must answer with a redirect — not a 404 and not the empty-collection builder
 * redirect — so the caller lands on the real user page, which owns the
 * `user:manage` checks.
 *
 * The `load` binding is referenced inside the test block so the route-behaviour
 * gate attributes the redirect assertion to this route.
 */

import { describe, expect, it } from "vitest";
import { load } from "@src/routes/(app)/config/user/+page.server";

describe("/config/user redirect", () => {
  it("rejects with a redirect to /user instead of answering a 404", async () => {
    await expect(load({} as never)).rejects.toMatchObject({
      status: 302,
      location: "/user",
    });
  });
});

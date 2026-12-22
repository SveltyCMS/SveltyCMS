/**
 * @vitest-environment jsdom
 * @file tests/unit/components/dom/user-management-token-mask.test.ts
 * @description Invitation rows must never paint the stored token hash.
 *
 * The list endpoint exposes only the server-side SHA-256 hash, which is not a
 * usable credential but is still a secret-adjacent value. The row keeps its
 * raw `token` internally (row id, bulk actions, block/delete), while the cell
 * renders the fixed mask.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import UserManagement from "@src/routes/(app)/user/components/user-management.svelte";
import { TOKEN_CELL_MASK } from "@src/routes/(app)/user/user-remote-utils";
import { click, renderComponent, settle, type RenderedComponent } from "./render";

const STORED_HASH = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

const TOKEN_ROW = {
  _id: "token-1",
  token: STORED_HASH,
  email: "invitee@example.com",
  role: "editor",
  blocked: false,
  consumed: false,
  expires: "2099-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("User management invitation table", () => {
  let rendered: RenderedComponent | null = null;

  afterEach(() => {
    rendered?.cleanup();
    rendered = null;
    vi.unstubAllGlobals();
  });

  it("masks the stored token hash while keeping the invitation row", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              success: true,
              data: [TOKEN_ROW],
              pagination: { totalItems: 1 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );

    rendered = renderComponent(UserManagement, {
      currentUser: {
        _id: "u1",
        username: "admin",
        role: "admin",
        roleIds: ["admin"],
        isAdmin: true,
        blocked: false,
        permissions: [],
      },
      isMultiTenant: false,
      roles: [],
      initialUsers: [],
      initialTotal: 0,
    } as never);

    await settle();
    await click(rendered.target.querySelector('[data-testid="admin-tab-tokens"]'));
    await vi.waitFor(async () => {
      await settle();
      expect(rendered!.target.textContent).toContain("invitee@example.com");
    });

    const text = rendered.target.textContent ?? "";
    expect(text).toContain(TOKEN_CELL_MASK);
    expect(text).not.toContain(STORED_HASH);
    expect(text).not.toContain("9f86d081");
  });
});

/**
 * @file tests/unit/services/messaging/inbox-role-keys.test.ts
 * @description `inboxRoleKeysFor` derives the role keys a message can be
 * addressed to — role `_id`s AND names — then adds the caller's own role id(s)
 * and primary role. The inbox compares role-addressed rows against this set, so
 * a role name must resolve to the same row a role id would.
 */

import { describe, expect, it } from "vitest";
import { inboxRoleKeysFor } from "@src/services/messaging/deliver";
import type { Role, User } from "@src/databases/auth/types";

describe("inboxRoleKeysFor", () => {
  it("collects role ids and names plus the user's role ids and primary role", () => {
    const user = {
      role: "admin",
      roleIds: ["editor", "reviewer"],
    } as User;
    const roles = [
      { _id: "role-1", name: "Content Reviewer" },
      { _id: "role-2", name: "Editor" },
    ] as Role[];

    const keys = inboxRoleKeysFor(user, roles);

    expect(keys.sort()).toEqual(
      ["role-1", "role-2", "Content Reviewer", "Editor", "editor", "reviewer", "admin"].sort(),
    );
  });

  it("deduplicates overlapping keys and tolerates an empty role list", () => {
    const user = { role: "admin", roleIds: ["admin", "reviewer"] } as User;

    const keys = inboxRoleKeysFor(user, []);

    expect(keys.sort()).toEqual(["admin", "reviewer"].sort());
  });
});

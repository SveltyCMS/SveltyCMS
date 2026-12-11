/**
 * @file tests/unit/api/graphql-read-permissions.test.ts
 * @description API-08: GraphQL read queries must be authorizable with a read
 * capability (editor/reviewer/website token), while mutations still require
 * write. Pins the `checkEndpointPermission` GraphQL branch so the namespace can
 * never regress to "whole namespace = collection:write".
 *
 * Features:
 * - Editor/reviewer read queries on POST are allowed
 * - Mutations on POST still require write
 * - Website tokens scoped to `graphql:read` are allowed on POST reads
 * - Anonymous callers remain denied
 */

import { describe, it, expect } from "vitest";
import { _checkEndpointPermission } from "@src/routes/api/[...path]/+server";
import type { Role, User } from "@src/databases/auth/types";
import type { DatabaseId, ISODateString } from "@src/content/types";

const NOW = "2026-01-01T00:00:00.000Z" as ISODateString;
const GRAPHQL_SEGMENTS = ["graphql"];

const editorRole: Role = {
  _id: "role_editor" as DatabaseId,
  name: "Editor",
  permissions: ["collections:read"],
  isAdmin: false,
};

const reviewerRole: Role = {
  _id: "role_reviewer" as DatabaseId,
  name: "Reviewer",
  permissions: ["collections:read"],
  isAdmin: false,
};

const roles = [editorRole, reviewerRole];

function makeUser(overrides: Partial<User>): User {
  return {
    _id: "user_1" as DatabaseId,
    email: "user@example.com",
    role: "role_editor",
    permissions: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("API-08 GraphQL endpoint permissions", () => {
  it("allows an editor's POST read query with only collections:read", () => {
    const editor = makeUser({ role: "role_editor" });
    expect(
      _checkEndpointPermission(
        editor,
        roles,
        "POST",
        "graphql",
        GRAPHQL_SEGMENTS,
        undefined,
        undefined,
        true,
      ),
    ).toBe(true);
  });

  it("still requires write for an editor's POST mutation", () => {
    const editor = makeUser({ role: "role_editor" });
    expect(
      _checkEndpointPermission(
        editor,
        roles,
        "POST",
        "graphql",
        GRAPHQL_SEGMENTS,
        undefined,
        undefined,
        false,
      ),
    ).toBe(false);
  });

  it("allows a reviewer's POST read query", () => {
    const reviewer = makeUser({ _id: "user_r" as DatabaseId, role: "role_reviewer" });
    expect(
      _checkEndpointPermission(
        reviewer,
        roles,
        "POST",
        "graphql",
        GRAPHQL_SEGMENTS,
        undefined,
        undefined,
        true,
      ),
    ).toBe(true);
  });

  it("treats a GET query as a read without an explicit classification", () => {
    const editor = makeUser({ role: "role_editor" });
    expect(_checkEndpointPermission(editor, roles, "GET", "graphql", GRAPHQL_SEGMENTS)).toBe(true);
  });

  it("allows a website token scoped to graphql:read on POST reads", () => {
    const tokenUser = makeUser({
      _id: "token:wt1" as DatabaseId,
      role: "guest",
      permissions: ["graphql:read", "api:graphql"],
    });
    expect(
      _checkEndpointPermission(
        tokenUser,
        [],
        "POST",
        "graphql",
        GRAPHQL_SEGMENTS,
        undefined,
        undefined,
        true,
      ),
    ).toBe(true);
    // ...but a token that can only read cannot mutate.
    expect(
      _checkEndpointPermission(
        tokenUser,
        [],
        "POST",
        "graphql",
        GRAPHQL_SEGMENTS,
        undefined,
        undefined,
        false,
      ),
    ).toBe(false);
  });

  it("denies an anonymous caller on POST reads", () => {
    const anonymous = makeUser({
      _id: "anonymous" as DatabaseId,
      role: "guest",
      permissions: [],
    });
    expect(
      _checkEndpointPermission(
        anonymous,
        [],
        "POST",
        "graphql",
        GRAPHQL_SEGMENTS,
        undefined,
        undefined,
        true,
      ),
    ).toBe(false);
  });
});

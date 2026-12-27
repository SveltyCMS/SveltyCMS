/**
 * @file tests/unit/api/graphql-query-guard.test.ts
 * @description Unit tests for GraphQL DoS protection (depth, alias, complexity
 * caps) and GraphQL read/write endpoint permissions.
 *
 * Features:
 * - Depth/alias/complexity limits with introspection exemptions
 * - Read queries authorizable with a read capability while mutations require write
 * - Website-token scoped reads; anonymous callers fail closed
 */

import { describe, it, expect } from "vitest";
import { getIntrospectionQuery } from "graphql";
import {
  checkGraphqlQueryLimits,
  DEFAULT_MAX_ALIASES,
  DEFAULT_MAX_COMPLEXITY,
  DEFAULT_MAX_DEPTH,
  MAX_INTROSPECTION_DEPTH,
} from "@src/routes/api/graphql/query-guard";
import { _checkEndpointPermission } from "@src/routes/api/[...path]/+server";
import type { Role, User } from "@src/databases/auth/types";
import type { DatabaseId, ISODateString } from "@src/content/types";

describe("GraphQL query-guard", () => {
  it("allows a normal query within default limits", () => {
    const query = `
      query {
        posts {
          id
          title
          author {
            name
          }
        }
      }
    `;
    const result = checkGraphqlQueryLimits(query);
    expect(result.allowed).toBe(true);
    expect(result.depth).toBe(3);
    expect(result.aliases).toBe(0);
    expect(result.complexity).toBe(7);
  });

  it("rejects queries exceeding maxDepth (default 6)", () => {
    // Depth 7: a -> b -> c -> d -> e -> f -> g
    const deepQuery = `
      query {
        a { b { c { d { e { f { g } } } } } }
      }
    `;
    const result = checkGraphqlQueryLimits(deepQuery);
    expect(result.allowed).toBe(false);
    expect(result.code).toBe("GRAPHQL_DEPTH_EXCEEDED");
    expect(result.depth).toBe(7);
    expect(DEFAULT_MAX_DEPTH).toBe(6);
  });

  it("allows queries at exact maxDepth (6)", () => {
    const exactQuery = `
      query {
        a { b { c { d { e { f } } } } }
      }
    `;
    const result = checkGraphqlQueryLimits(exactQuery);
    expect(result.allowed).toBe(true);
    expect(result.depth).toBe(6);
  });

  it("rejects queries exceeding maxAliases (default 15)", () => {
    const aliasedFields = Array.from({ length: 16 }, (_, i) => `a${i}: id`).join("\n");
    const aliasQuery = `query { ${aliasedFields} }`;
    const result = checkGraphqlQueryLimits(aliasQuery);
    expect(result.allowed).toBe(false);
    expect(result.code).toBe("GRAPHQL_ALIASES_EXCEEDED");
    expect(result.aliases).toBe(16);
    expect(DEFAULT_MAX_ALIASES).toBe(15);
  });

  it("rejects queries exceeding maxComplexity (default 250)", () => {
    // 251 scalar fields -> complexity 251 > 250
    const manyFields = Array.from({ length: 251 }, (_, i) => `f${i}`).join("\n");
    const complexQuery = `query { ${manyFields} }`;
    const result = checkGraphqlQueryLimits(complexQuery);
    expect(result.allowed).toBe(false);
    expect(result.code).toBe("GRAPHQL_COMPLEXITY_EXCEEDED");
    expect(result.complexity).toBe(251);
    expect(DEFAULT_MAX_COMPLEXITY).toBe(250);
  });

  it("supports custom limits and exemptIntrospection", () => {
    const introspectionQuery = `
      query {
        __schema {
          types {
            fields {
              type {
                ofType {
                  ofType {
                    name
                  }
                }
              }
            }
          }
        }
      }
    `;
    expect(checkGraphqlQueryLimits(introspectionQuery).allowed).toBe(false);
    expect(checkGraphqlQueryLimits(introspectionQuery, { exemptIntrospection: true }).allowed).toBe(
      true,
    );
    expect(checkGraphqlQueryLimits("query { a { b } }", { maxDepth: 1 }).allowed).toBe(false);
  });

  it("exempts GraphiQL's introspection query at the endpoint depth limit (8)", () => {
    const introspectionQuery = getIntrospectionQuery();
    const result = checkGraphqlQueryLimits(introspectionQuery, {
      maxDepth: 8,
      exemptIntrospection: true,
    });
    expect(result.allowed).toBe(true);
    expect(result.depth).toBe(0);
    expect(result.aliases).toBe(0);

    // Without the exemption (production) it is still depth-limited.
    expect(checkGraphqlQueryLimits(introspectionQuery, { maxDepth: 8 }).allowed).toBe(false);
  });

  it("does not let mixed introspection + deep data queries bypass the depth limit", () => {
    const mixed = `
      query Mixed {
        __schema { types { name } }
        a { b { c { d { e { f { g { h { i } } } } } } } }
      }
    `;
    const result = checkGraphqlQueryLimits(mixed, { maxDepth: 8, exemptIntrospection: true });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe("GRAPHQL_DEPTH_EXCEEDED");
  });

  it("still caps aliases on pure introspection queries", () => {
    const aliases = Array.from(
      { length: 16 },
      (_, i) => `s${i}: __schema { queryType { name } }`,
    ).join("\n");
    const result = checkGraphqlQueryLimits(`query { ${aliases} }`, {
      maxDepth: 8,
      exemptIntrospection: true,
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe("GRAPHQL_ALIASES_EXCEEDED");
  });

  it("still caps extreme nesting depth on pure introspection queries in dev", () => {
    const deep = `query { __schema { types { fields { ${"type { ofType { ".repeat(10)}name${" } }".repeat(10)} } } } }`;
    const result = checkGraphqlQueryLimits(deep, {
      maxDepth: 8,
      exemptIntrospection: true,
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe("GRAPHQL_DEPTH_EXCEEDED");
    expect(result.depth).toBeGreaterThan(MAX_INTROSPECTION_DEPTH);
  });

  it("honours the endpoint's larger maxDepth (8) for ordinary queries", () => {
    const depth7 = "query { a { b { c { d { e { f { g } } } } } } }";
    const depth9 = "query { a { b { c { d { e { f { g { h { i } } } } } } } } }";
    expect(checkGraphqlQueryLimits(depth7, { maxDepth: 8 }).allowed).toBe(true);
    expect(checkGraphqlQueryLimits(depth9, { maxDepth: 8 }).allowed).toBe(false);
  });

  it("defers syntax errors to the GraphQL parser", () => {
    const result = checkGraphqlQueryLimits("query { broken(");
    expect(result.allowed).toBe(true);
  });
});

describe("graphql-read-permissions", () => {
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
      expect(_checkEndpointPermission(editor, roles, "GET", "graphql", GRAPHQL_SEGMENTS)).toBe(
        true,
      );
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
});

/**
 * @file tests/unit/scripts/check-api-breaking-changes.test.ts
 * @description Unit tests for the automated API & GraphQL breaking-change gate.
 *
 * Features:
 * - Verifies non-breaking additions (routes, methods, permissions, GraphQL fields/types) pass
 * - Verifies removed REST routes, HTTP methods, permission keys, and GraphQL root fields fail
 * - Verifies static source extractors for REST, ENDPOINT_PERMISSIONS, and GraphQL SDL
 */

import { describe, expect, it } from "vitest";
import {
  compareApiContracts,
  extractEndpointPermissionsFromSource,
  extractGraphQLFromSource,
  extractHttpMethodsFromSource,
  type ApiContract,
} from "@src/../scripts/check/check-api-breaking-changes";

function makeBaseContract(): ApiContract {
  return {
    version: 1,
    generatedAt: "2026-01-01T00:00:00.000Z",
    restRoutes: {
      "/api/graphql": ["GET", "POST"],
      "/api/preview": ["GET"],
      "/api/[...path]": ["DELETE", "GET", "PATCH", "POST", "PUT"],
    },
    endpointPermissions: ["collections", "graphql", "media", "system"],
    graphql: {
      queries: ["me", "users", "contentSystemHealth"],
      mutations: ["runCollectionAction"],
      subscriptions: ["entryUpdated"],
      types: ["User", "PaginationInput", "CollectionStats"],
    },
  };
}

describe("check-api-breaking-changes", () => {
  it("passes with info when only non-breaking additions are made", () => {
    const baseline = makeBaseContract();
    const current: ApiContract = {
      ...makeBaseContract(),
      restRoutes: {
        ...baseline.restRoutes,
        "/api/preview": ["GET", "POST"],
        "/api/health": ["GET"],
      },
      endpointPermissions: [...baseline.endpointPermissions, "analytics"],
      graphql: {
        queries: [...baseline.graphql.queries, "siteMetrics"],
        mutations: [...baseline.graphql.mutations, "purgeCache"],
        subscriptions: [...baseline.graphql.subscriptions, "cacheInvalidated"],
        types: [...baseline.graphql.types, "SiteMetrics"],
      },
    };

    const result = compareApiContracts(baseline, current);
    expect(result.breaking).toHaveLength(0);
    expect(result.nonBreaking.length).toBeGreaterThanOrEqual(7);
    expect(result.nonBreaking.map((c) => c.category)).toEqual(
      expect.arrayContaining([
        "rest-route",
        "rest-method",
        "endpoint-permission",
        "graphql-query",
        "graphql-mutation",
        "graphql-subscription",
        "graphql-type",
      ]),
    );
  });

  it("fails when an existing REST route is removed", () => {
    const baseline = makeBaseContract();
    const current = makeBaseContract();
    delete current.restRoutes["/api/preview"];

    const result = compareApiContracts(baseline, current);
    expect(result.breaking).toHaveLength(1);
    expect(result.breaking[0]).toMatchObject({
      category: "rest-route",
      target: "/api/preview",
    });
  });

  it("fails when an HTTP method is removed from an existing REST route", () => {
    const baseline = makeBaseContract();
    const current = makeBaseContract();
    current.restRoutes["/api/graphql"] = ["POST"];

    const result = compareApiContracts(baseline, current);
    expect(result.breaking).toHaveLength(1);
    expect(result.breaking[0]).toMatchObject({
      category: "rest-method",
      target: "GET /api/graphql",
    });
  });

  it("fails when an ENDPOINT_PERMISSIONS entry is removed", () => {
    const baseline = makeBaseContract();
    const current = makeBaseContract();
    current.endpointPermissions = ["collections", "graphql", "system"];

    const result = compareApiContracts(baseline, current);
    expect(result.breaking).toHaveLength(1);
    expect(result.breaking[0]).toMatchObject({
      category: "endpoint-permission",
      target: "media",
    });
  });

  it("fails when a GraphQL root query, mutation, subscription, or type is removed", () => {
    const baseline = makeBaseContract();
    const current: ApiContract = {
      ...makeBaseContract(),
      graphql: {
        queries: ["me", "contentSystemHealth"],
        mutations: [],
        subscriptions: [],
        types: ["User", "PaginationInput"],
      },
    };

    const result = compareApiContracts(baseline, current);
    expect(result.breaking).toHaveLength(4);
    expect(result.breaking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: "graphql-query", target: "users" }),
        expect.objectContaining({ category: "graphql-mutation", target: "runCollectionAction" }),
        expect.objectContaining({ category: "graphql-subscription", target: "entryUpdated" }),
        expect.objectContaining({ category: "graphql-type", target: "CollectionStats" }),
      ]),
    );
  });

  it("extracts HTTP methods, ENDPOINT_PERMISSIONS keys, and GraphQL definitions from source", () => {
    const methods = extractHttpMethodsFromSource(`
      export const GET = handler;
      export async function POST() {}
      export { del as DELETE };
    `);
    expect(methods).toEqual(["DELETE", "GET", "POST"]);

    const perms = extractEndpointPermissionsFromSource(`
      export const ENDPOINT_PERMISSIONS = {
        collections: (m: string) => "collections:read",
        "virtual-collections": "collection:read",
      };
    `);
    expect(perms).toEqual(["collections", "virtual-collections"]);

    const gql = extractGraphQLFromSource(`
      type User { _id: String! }
      extend type Query {
        me: User
        users(limit: Int): [User]
      }
      type Mutation {
        updateUser(id: String!): User
      }
    `);
    expect(gql.types).toEqual(["User"]);
    expect(gql.queries).toEqual(["me", "users"]);
    expect(gql.mutations).toEqual(["updateUser"]);
  });
});

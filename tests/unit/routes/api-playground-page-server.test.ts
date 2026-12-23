/**
 * @file tests/unit/routes/api-playground-page-server.test.ts
 * @description RBAC gate and load tests for /config/api Developer & API Playground.
 *
 * Features:
 * - Admin and developer roles load the playground context
 * - Non-developer editors are rejected with 403
 */

import { describe, expect, it } from "vitest";
import { makeRouteEvent } from "./helpers/request-event";

import { load } from "../../../src/routes/(app)/config/api/+page.server";

type PlaygroundData = {
  isAdmin: boolean;
  tenantId: string | null;
  openapiSpecUrl: string;
  graphqlEndpoint: string;
  collections: unknown[];
};

describe("api playground +page.server gate", () => {
  it("allows admin user", async () => {
    const result = (await load(
      makeRouteEvent({
        path: "config/api",
        locals: { user: { _id: "admin1", role: "admin" }, isAdmin: true, tenantId: "tenant_dev" },
      }) as unknown as Parameters<typeof load>[0],
    )) as PlaygroundData;

    expect(result.isAdmin).toBe(true);
    expect(result.tenantId).toBe("tenant_dev");
    expect(result.openapiSpecUrl).toBe("/api/openapi.json");
    expect(result.graphqlEndpoint).toBe("/api/graphql");
    expect(Array.isArray(result.collections)).toBe(true);
  });

  it("allows developer role user", async () => {
    const result = (await load(
      makeRouteEvent({
        path: "config/api",
        locals: { user: { _id: "dev1", role: "developer" }, isAdmin: false, tenantId: null },
      }) as unknown as Parameters<typeof load>[0],
    )) as PlaygroundData;

    expect(result.isAdmin).toBe(false);
    expect(result.openapiSpecUrl).toBe("/api/openapi.json");
    expect(result.graphqlEndpoint).toBe("/api/graphql");
  });

  it("rejects non-developer editor role with 403", async () => {
    await expect(
      load(
        makeRouteEvent({
          path: "config/api",
          locals: { user: { _id: "ed1", role: "editor" }, isAdmin: false },
        }) as unknown as Parameters<typeof load>[0],
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

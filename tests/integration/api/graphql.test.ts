/**
 * @file tests/integration/api/graphql.test.ts
 * @description
 * Integration test suite for GraphQL API endpoint.
 * Tests dynamic schema generation, queries, error handling, APQ tenant
 * isolation, and cross-tenant scoping for collections, users, and media.
 *
 * Features:
 * - Auth gate and RBAC/password-field redaction checks
 * - User, media, pagination, alias, fragment, and introspection queries
 * - APQ (Automatic Persisted Queries) cross-tenant isolation
 * - Cross-tenant ?tenantId= override rejection and row exclusion
 */

import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getTenantIdFromHostname } from "@utils/tenant";
import { getApiBaseUrl, loginAs, safeFetch, testingAction, waitForServer } from "../helpers/server";
import { cleanupTestDatabase, prepareAuthenticatedContext } from "../helpers/test-setup";

const API_BASE_URL = getApiBaseUrl();

/** Tenant scoping is only observable when MULTI_TENANT is enabled. */
const MULTI_TENANT = process.env.MULTI_TENANT === "true";

/**
 * Helper to execute GraphQL queries
 */
async function executeGraphQL(
  query: string | undefined,
  variables: Record<string, unknown> = {},
  authCookie?: string,
  options?: {
    skipTestSecret?: boolean;
    queryString?: string;
    headers?: Record<string, string>;
    extensions?: Record<string, unknown>;
  },
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...options?.headers,
  };

  if (authCookie) {
    headers.Cookie = authCookie;
  }

  const payload: Record<string, unknown> = { variables };
  if (query !== undefined) payload.query = query;
  if (options?.extensions) payload.extensions = options.extensions;

  const qs = options?.queryString ?? "";
  const response = await safeFetch(`${API_BASE_URL}/api/graphql${qs}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    skipTestSecret: options?.skipTestSecret ?? !authCookie,
  });

  return response;
}

afterAll(async () => {
  await cleanupTestDatabase();
});

describe("GraphQL API Endpoint", () => {
  let authCookie: string;

  beforeAll(async () => {
    await waitForServer();
    authCookie = await prepareAuthenticatedContext();
  });

  describe("Authentication & Authorization", () => {
    it("should reject requests without authentication", async () => {
      const query = `
				query {
					users {
						_id
						email
					}
				}
			`;

      const response = await executeGraphQL(query);
      expect(response.status).toBe(401);
    });

    it("should accept requests with valid authentication", async () => {
      const query = `
				query {
					users {
						_id
						email
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      expect(response.status).toBe(200);

      const result = await response.json();
      expect(result.errors).toBeUndefined();
      expect(result.data).toBeDefined();
    });
  });

  describe("User Queries", () => {
    it("should fetch users list", async () => {
      const query = `
				query {
					users {
						_id
						email
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      expect(response.status).toBe(200);

      const result = await response.json();
      expect(result.errors).toBeUndefined();
      // Debug: log response if test fails
      if (!result.data?.users) {
        console.log("GraphQL Response:", JSON.stringify(result, null, 2));
      }
      expect(result.data).toBeDefined();
      // Users might be null if no users exist, but should still be an array or null
      if (result.data.users !== null) {
        expect(Array.isArray(result.data.users)).toBe(true);
      }
    });

    it("should fetch users with pagination", async () => {
      const query = `
				query GetUsers($pagination: PaginationInput) {
					users(pagination: $pagination) {
						_id
						email
					}
				}
			`;

      const response = await executeGraphQL(
        query,
        {
          pagination: {
            page: 1,
            limit: 5,
          },
        },
        authCookie,
      );

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.errors).toBeUndefined();
      expect(result.data).toBeDefined();
      expect(result.data.users).toBeDefined();
      expect(Array.isArray(result.data.users)).toBe(true);
    });

    it("should not expose password field", async () => {
      const query = `
				query {
					users {
						_id
						password
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      const result = await response.json();
      expect(Array.isArray(result.errors)).toBe(true);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.data?.users).toBeUndefined();
      expect(JSON.stringify(result.data ?? {})).not.toContain("password");
    });
  });

  describe("Media Queries", () => {
    it("should fetch media images", async () => {
      const query = `
				query {
					mediaImages {
						_id
						url
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      expect(response.status).toBe(200);

      const result = await response.json();
      expect(result.errors).toBeUndefined();
      expect(result.data).toBeDefined();
      expect(Array.isArray(result.data.mediaImages)).toBe(true);
    });

    it("should fetch media documents", async () => {
      const query = `
				query {
					mediaDocuments {
						_id
						url
						createdAt
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      expect(response.status).toBe(200);

      const result = await response.json();
      expect(result.errors).toBeUndefined();
      expect(result.data).toBeDefined();
      expect(Array.isArray(result.data.mediaDocuments)).toBe(true);
    });

    it("should fetch media with pagination", async () => {
      const query = `
				query GetMedia($pagination: PaginationInput) {
					mediaImages(pagination: $pagination) {
						_id
						url
					}
				}
			`;

      const response = await executeGraphQL(
        query,
        {
          pagination: {
            page: 1,
            limit: 10,
          },
        },
        authCookie,
      );

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.errors).toBeUndefined();
      expect(result.data.mediaImages).toBeDefined();
    });

    it("should fetch different media types", async () => {
      const query = `
				query {
					mediaImages { _id }
					mediaDocuments { _id }
					mediaAudio { _id }
					mediaVideos { _id }
					mediaRemote { _id }
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      expect(response.status).toBe(200);

      const result = await response.json();
      expect(result.errors).toBeUndefined();
      expect(result.data).toBeDefined();
      expect(result.data.mediaImages).toBeDefined();
      expect(result.data.mediaDocuments).toBeDefined();
      expect(result.data.mediaAudio).toBeDefined();
      expect(result.data.mediaVideos).toBeDefined();
      expect(result.data.mediaRemote).toBeDefined();
    });
  });

  describe("Schema Introspection", () => {
    it("serves schema introspection when policy allows it - never a JIT compiler error", async () => {
      // Policy: blocked in production / DEMO_MODE / BLOCK_GRAPHQL_INTROSPECTION=true by a
      // validation rule that runs BEFORE execution; allowed otherwise. graphql-jit cannot
      // compile introspection (the spec types declare defaulted arguments such as
      // __Type.fields(includeDeprecated: Boolean! = false)), so the allowed path must take
      // the default executor. This assertion catches an introspection query reaching the JIT
      // again; it replaces two duplicated tests that only asserted status 200.
      const response = await executeGraphQL(
        "query { __schema { types { name } } }",
        {},
        authCookie,
      );
      expect(response.status).toBe(200);

      const body = (await response.json()) as {
        data?: { __schema?: { types?: Array<{ name?: string }> } };
        errors?: Array<{ message?: string }>;
      };

      if (body.data?.__schema?.types?.length) {
        // Allowed: the real schema, with no compiler noise beside it.
        expect(body.errors).toBeUndefined();
        expect(body.data.__schema.types.some((t) => t.name === "Query")).toBe(true);
        return;
      }

      // Blocked: a refusal that names introspection, never a compiler limitation.
      const message = body.errors?.map((e) => e.message ?? "").join(" ") ?? "";
      expect(message).toMatch(/introspection/i);
      expect(message).not.toMatch(/includeDeprecated|was not provided/i);
    });

    it("should list available query fields", async () => {
      const query = `
				query {
					__type(name: "Query") {
						name
						fields {
							name
							type {
								name
								kind
							}
						}
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      expect(response.status).toBe(200);

      const result = await response.json();
      // Introspection may be disabled — if data is present, validate fields
      if (result.data?.__type?.fields) {
        const fieldNames = result.data.__type.fields.map((f: { name: string }) => f.name);
        expect(fieldNames).toContain("users");
        expect(fieldNames).toContain("mediaImages");
        expect(fieldNames).toContain("mediaDocuments");
      } else {
        // Introspection is disabled by policy → the server must refuse with a
        // validation error, never a 200 carrying an empty schema.
        expect(Array.isArray(result.errors)).toBe(true);
        expect(result.errors.length).toBeGreaterThan(0);
      }
    });
  });

  describe("Error Handling", () => {
    it("should return errors for invalid queries", async () => {
      const query = `
				query {
					invalidField {
						_id
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      const result = await response.json();

      expect(result.errors).toBeDefined();
      expect(Array.isArray(result.errors)).toBe(true);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it("should return errors for malformed queries", async () => {
      const query = `
				query {
					users {
						_id
						// Missing closing brace
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      const result = await response.json();

      expect(result.errors).toBeDefined();
    });

    it("should handle missing required fields gracefully", async () => {
      const query = `
				query GetUsers($pagination: PaginationInput!) {
					users(pagination: $pagination) {
						_id
					}
				}
			`;

      // Not providing required pagination variable
      const response = await executeGraphQL(query, {}, authCookie);
      const result = await response.json();

      expect(result.errors).toBeDefined();
    });
  });

  describe("Complex Queries", () => {
    it("should support multiple queries in one request", async () => {
      const query = `
				query {
					users {
						_id
						email
					}
					mediaImages {
						_id
						url
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      expect(response.status).toBe(200);

      const result = await response.json();
      expect(result.errors).toBeUndefined();
      expect(result.data).toBeDefined();
      expect(result.data.users).toBeDefined();
      expect(result.data.mediaImages).toBeDefined();
    });

    it("should support query aliases", async () => {
      const query = `
				query {
					firstUsers: users {
						_id
					}
					secondUsers: users {
						email
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      expect(response.status).toBe(200);

      const result = await response.json();
      expect(result.errors).toBeUndefined();
      expect(result.data.firstUsers).toBeDefined();
      expect(result.data.secondUsers).toBeDefined();
    });

    it("should support fragments", async () => {
      const query = `
				fragment UserInfo on User {
					_id
					email
					username
				}

				query {
					users {
						...UserInfo
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      expect(response.status).toBe(200);

      const result = await response.json();
      expect(result.errors).toBeUndefined();
      expect(result.data.users).toBeDefined();
    });
  });

  describe("Multi-Tenant Support", () => {
    it.skipIf(!MULTI_TENANT)("should scope queries to tenant context", async () => {
      const query = `
				query {
					users {
						_id
						email
					}
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      expect(response.status).toBe(200);

      const result = await response.json();
      // The resolver must return the caller's tenant-scoped rows — an array,
      // not the previous `data.users` "defined" check that `null` also passed.
      expect(result.errors).toBeUndefined();
      const users = result.data?.users;
      expect(Array.isArray(users)).toBe(true);
      expect(users.length).toBeGreaterThan(0);
    });

    it("isolates APQ persisted query hashes across tenants", async () => {
      const stamp = Date.now();
      const tenantA = `graphql-apq-a-${stamp}`;
      const tenantB = `graphql-apq-b-${stamp}`;
      const query = "query { users { _id } }";
      const sha256Hash = createHash("sha256").update(query, "utf8").digest("hex");

      const registerRes = await executeGraphQL(query, {}, authCookie, {
        skipTestSecret: true,
        headers: { "x-test-tenant-id": tenantA },
        extensions: { persistedQuery: { version: 1, sha256Hash } },
      });
      expect(registerRes.status).toBe(200);
      const registerBody = await registerRes.json();
      expect(registerBody.errors).toBeUndefined();
      expect(Array.isArray(registerBody.data?.users)).toBe(true);

      // Same tenant resolves the hash-only lookup.
      const hitRes = await executeGraphQL(undefined, {}, authCookie, {
        skipTestSecret: true,
        headers: { "x-test-tenant-id": tenantA },
        extensions: { persistedQuery: { version: 1, sha256Hash } },
      });
      expect(hitRes.status).toBe(200);
      const hitBody = await hitRes.json();
      expect(hitBody.errors).toBeUndefined();
      expect(Array.isArray(hitBody.data?.users)).toBe(true);

      // Foreign tenant must not resolve Tenant A's registered query hash.
      const missRes = await executeGraphQL(undefined, {}, authCookie, {
        skipTestSecret: true,
        headers: { "x-test-tenant-id": tenantB },
        extensions: { persistedQuery: { version: 1, sha256Hash } },
      });
      expect(missRes.status).toBe(200);
      const missBody = await missRes.json();
      expect(missBody.data).toBeUndefined();
      expect(missBody.errors?.[0]?.extensions?.code).toBe("PERSISTED_QUERY_NOT_FOUND");
    });

    it("rejects editor ?tenantId= spoof with 403 and excludes own-tenant rows for foreign admin tenantId", async () => {
      const editorEmail = `graphql-tenant-editor-${Date.now()}@example.com`;
      const editorPassword = "EditorPass456!";
      // In MULTI_TENANT the login boundary resolves the tenant from the host
      // (localhost/127.0.0.1 -> "default"). Seed the tenant user into that same
      // tenant — a tenantless (global) row is invisible to the tenant-scoped
      // login lookup, which is the master's scope, not an editor's.
      await testingAction(
        "seed",
        {
          email: editorEmail,
          password: editorPassword,
          username: "graphql-tenant-editor",
          role: "editor",
        },
        { tenantId: getTenantIdFromHostname(new URL(API_BASE_URL).hostname, true) ?? "default" },
      );

      const editorLogin = await loginAs(editorEmail, editorPassword);
      expect(editorLogin.status).toBe(200);
      expect(editorLogin.cookie).toMatch(/auth_sessions/i);

      const query = "query { users { _id email } }";

      // Non-master editor attempting ?tenantId= override must be rejected with 403
      // (parity with REST dispatcher evaluateSystemAdmin gate).
      const editorSpoofRes = await executeGraphQL(query, {}, editorLogin.cookie, {
        skipTestSecret: true,
        queryString: "?tenantId=other-tenant",
      });
      expect(editorSpoofRes.status).toBe(403);

      // Master admin querying a foreign tenant with no seeded rows must see zero own-tenant rows.
      const adminOwnRes = await executeGraphQL(query, {}, authCookie, {
        skipTestSecret: true,
      });
      expect(adminOwnRes.status).toBe(200);
      const adminOwnBody = await adminOwnRes.json();
      expect(adminOwnBody.errors).toBeUndefined();
      const ownIds = new Set(
        ((adminOwnBody.data?.users ?? []) as Array<{ _id?: string }>)
          .map((u) => String(u._id ?? ""))
          .filter(Boolean),
      );
      expect(ownIds.size).toBeGreaterThan(0);

      const adminForeignRes = await executeGraphQL(query, {}, authCookie, {
        skipTestSecret: true,
        queryString: "?tenantId=other-tenant",
      });
      expect(adminForeignRes.status).toBe(200);
      const adminForeignBody = await adminForeignRes.json();
      expect(adminForeignBody.errors).toBeUndefined();
      const foreignUsers = (adminForeignBody.data?.users ?? []) as Array<{ _id?: string }>;
      expect(foreignUsers.filter((u) => ownIds.has(String(u._id ?? "")))).toEqual([]);
    });
  });

  describe("Performance & Caching", () => {
    it("should handle large pagination requests", async () => {
      const query = `
				query GetUsers($pagination: PaginationInput) {
					users(pagination: $pagination) {
						_id
						email
					}
				}
			`;

      const response = await executeGraphQL(
        query,
        {
          pagination: {
            page: 1,
            limit: 100,
          },
        },
        authCookie,
      );

      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.errors).toBeUndefined();
      expect(result.data.users).toBeDefined();
    });

    it("should execute queries efficiently", async () => {
      const start = Date.now();

      const query = `
				query {
					users { _id }
					mediaImages { _id }
				}
			`;

      const response = await executeGraphQL(query, {}, authCookie);
      const duration = Date.now() - start;

      expect(response.status).toBe(200);
      // Query should complete in reasonable time (< 5 seconds)
      expect(duration).toBeLessThan(5000);
    });
  });
});

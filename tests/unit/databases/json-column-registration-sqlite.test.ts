/**
 * @file tests/unit/databases/json-column-registration-sqlite.test.ts
 * @description Contract for JSON array columns that are NOT registered in
 * `JSON_FIELDS`: the adapter's registered-schema branch copies unknown columns
 * verbatim, so an array column comes back as a TEXT/JSON string and a `length`
 * check silently counts characters. Proven for `workflow_instances.history`,
 * passkey `authenticators` and 2FA `backupCodes`.
 *
 * ### Features:
 * - registry: `history` / `authenticators` / `backupCodes` are JSON columns
 * - real SQLite round-trip per column (write an array, read the array back)
 * - negative: a string-typed value must not be spread into characters
 * - guarded parser: null / empty / invalid input yields `[]`, never a throw
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
// Importing the SQL core runs the module-scope system-table registration.
import { SqlAdapterCore } from "@src/databases/core/sql-adapter-core";
import { getTableJsonColumns, parseJsonArrayField } from "@src/databases/core/relational-utils";
import type { DatabaseId, DatabaseResult } from "@src/databases/db-interface";
import type { Authenticator } from "@src/databases/auth/types";

const TENANT = "tenant-json-cols" as DatabaseId;

function unwrap<T>(result: DatabaseResult<T>): T {
  if (!result.success) throw new Error(result.message ?? "adapter call failed");
  return result.data;
}

describe("JSON column registration", () => {
  it("registers the JSON array columns of the system tables", () => {
    // The class reference keeps the side-effect import from being dropped.
    expect(typeof SqlAdapterCore).toBe("function");

    expect(getTableJsonColumns("workflowInstances")).toContain("history");
    expect(getTableJsonColumns("authUsers")).toEqual(
      expect.arrayContaining(["backupCodes", "authenticators"]),
    );
  });

  it("parses only JSON text — a plain string stays untouched by the registry", () => {
    // `JSON_FIELDS` is keyed by column name; a non-JSON text value must survive.
    const row = { history: "not json at all" } as Record<string, unknown>;
    expect(typeof row.history).toBe("string");
    expect(parseJsonArrayField(row.history)).toEqual([]);
  });
});

describe("guarded JSON array parser", () => {
  it("passes an already-parsed array through", () => {
    const value = [{ state: "draft" }];
    expect(parseJsonArrayField(value)).toBe(value);
  });

  it("parses single- and double-encoded JSON arrays", () => {
    expect(parseJsonArrayField('["a","b"]')).toEqual(["a", "b"]);
    expect(parseJsonArrayField(JSON.stringify('["a","b"]'))).toEqual(["a", "b"]);
  });

  it("does not spread a JSON TEXT column into characters", () => {
    // Shape SQLite/MariaDB hand back for the 2FA and passkey columns.
    const rawBackupCodes = '["$2b$10$hash-one","$2b$10$hash-two"]';
    expect(rawBackupCodes.length).toBeGreaterThan(2); // the trap: N characters

    const parsed = parseJsonArrayField<string>(rawBackupCodes);
    expect(parsed).toHaveLength(2); // not N
    expect(parsed[0]).toBe("$2b$10$hash-one");

    const rawAuthenticators = '[{"credentialID":"cred-1"},{"credentialID":"cred-2"}]';
    const parsedAuthenticators = parseJsonArrayField<{ credentialID: string }>(rawAuthenticators);
    expect(parsedAuthenticators).toHaveLength(2);
    expect(parsedAuthenticators.map((a) => a.credentialID)).toEqual(["cred-1", "cred-2"]);
  });

  it("returns [] for null, undefined, empty and invalid input", () => {
    for (const value of [null, undefined, "", "   ", "not-json", "[unclosed", 42, {}]) {
      expect(parseJsonArrayField(value)).toEqual([]);
    }
  });
});

describe("SQLite round-trip for unregistered JSON array columns", () => {
  let adapter: SQLiteAdapter;
  const instanceId = "wf-instance-json-1";
  const userId = "user-json-1" as DatabaseId;

  const history = [
    { fromState: "draft", toState: "review", userId: "user-1", timestamp: 1_780_000_000_000 },
    { fromState: "review", toState: "published", userId: "user-2", timestamp: 1_780_000_001_000 },
  ];
  const authenticators: Authenticator[] = [
    {
      credentialID: "cred-1",
      credentialPublicKey: "pk-1",
      counter: 0,
      transports: ["internal"],
      createdAt: "2026-01-01T00:00:00.000Z",
    } as unknown as Authenticator,
    {
      credentialID: "cred-2",
      credentialPublicKey: "pk-2",
      counter: 1,
      transports: ["usb"],
      createdAt: "2026-01-02T00:00:00.000Z",
    } as unknown as Authenticator,
  ];
  const backupCodes = ["hash-a", "hash-b"];

  beforeAll(async () => {
    adapter = new SQLiteAdapter();
    const conn = await adapter.connect(":memory:");
    expect(conn.success).toBe(true);
    await (adapter as unknown as { provision: () => Promise<void> }).provision();
  });

  afterAll(async () => {
    await adapter.disconnect();
  });

  it("workflow_instances.history comes back as an array", async () => {
    unwrap(
      await adapter.crud.insert(
        "workflowInstances",
        {
          _id: instanceId,
          entryId: "entry-1",
          collectionId: "pages",
          currentState: "review",
          history,
        } as never,
        { tenantId: TENANT },
      ),
    );

    const rows = unwrap(
      await adapter.crud.findMany("workflowInstances", { entryId: "entry-1" } as never, {
        tenantId: TENANT,
      }),
    );
    expect(rows).toHaveLength(1);
    const stored = (rows as unknown as Array<Record<string, unknown>>)[0];

    expect(Array.isArray(stored.history)).toBe(true);
    expect((stored.history as unknown[]).length).toBe(2);
  });

  it("authUsers backupCodes and authenticators come back as arrays", async () => {
    unwrap(
      await adapter.auth.createUser(
        {
          _id: userId,
          email: "json-cols@test.dev",
          username: "json-cols",
          role: "admin",
          isAdmin: true,
          isRegistered: true,
          tenantId: TENANT,
        } as never,
        { tenantId: TENANT },
      ),
    );

    unwrap(
      await adapter.auth.updateUserAttributes(userId, { backupCodes, authenticators } as never, {
        tenantId: TENANT,
        allowPrivilegeEscalation: true,
      }),
    );

    const user = unwrap(await adapter.auth.getUserById(userId, { tenantId: TENANT })) as {
      backupCodes?: unknown;
      authenticators?: Authenticator[];
    } | null;
    expect(user).not.toBeNull();

    // The raw fast path is what the login flow uses (`rawFindById` → TEXT column).
    const storedBackupCodes = user!.backupCodes as string[] | string;
    expect(Array.isArray(storedBackupCodes)).toBe(true);
    expect((storedBackupCodes as string[]).length).toBe(2);
    expect((storedBackupCodes as string[])[0]).toBe("hash-a");

    expect(Array.isArray(user!.authenticators)).toBe(true);
    expect(user!.authenticators?.length).toBe(2);
    expect(user!.authenticators?.[0].credentialID).toBe("cred-1");
  });
});

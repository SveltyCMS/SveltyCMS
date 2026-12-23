/**
 * @file tests/unit/databases/mongo-system-preferences-index.test.ts
 * @description Regression test for the `system_preferences` uniqueness model.
 *
 * The schema must declare partial unique indexes — system scope unique per
 * (key, tenantId) and user scope unique per (key, userId) — whose
 * `partialFilterExpression` excludes legacy layout-shaped documents (no `key`)
 * so connect-time index provisioning tolerates pre-migration rows.
 */

import { describe, expect, it } from "vitest";
import { systemPreferencesSchema } from "@src/databases/mongodb/schema";

describe("systemPreferencesSchema uniqueness model", () => {
  it("declares partial unique indexes for system and user scopes", () => {
    const indexes = systemPreferencesSchema.indexes() as Array<
      [Record<string, unknown>, Record<string, unknown>]
    >;

    const tenantUnique = indexes.find(
      ([keys, opts]) => keys.key === 1 && keys.tenantId === 1 && opts.unique === true,
    );
    expect(tenantUnique).toBeDefined();
    expect(tenantUnique![1].name).toBe("system_preferences_key_tenant_unique");
    expect(tenantUnique![1].partialFilterExpression).toEqual({
      scope: "system",
      key: { $exists: true },
    });

    const userUnique = indexes.find(
      ([keys, opts]) => keys.key === 1 && keys.userId === 1 && opts.unique === true,
    );
    expect(userUnique).toBeDefined();
    expect(userUnique![1].name).toBe("system_preferences_key_user_unique");
    expect(userUnique![1].partialFilterExpression).toEqual({
      scope: "user",
      key: { $exists: true },
    });
  });
});

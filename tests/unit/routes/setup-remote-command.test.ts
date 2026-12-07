/**
 * @file tests/unit/routes/setup-remote-command.test.ts
 * @description Regression guard for the setup wizard remote functions.
 *
 * `query` is a GET: its serialized payload lands in access logs, browser
 * history, and devtools URLs. The setup flow carries a database password, so
 * `testDatabaseConnection` and `seedDatabase` must be registered as `command`
 * (POST body) — this test pins the primitive each export was declared with.
 *
 * The completion payload crosses two schemas: the remote `v.object` (which
 * strips unknown keys) and `setupAdminSchema` (`strictObject`, which requires
 * `confirmPassword`). The remote must preserve that field or completion fails
 * with "Invalid admin data".
 *
 * ### Features:
 * - Records the registration primitive and schema while `$app/server` is mocked
 * - Asserts credential-carrying setup exports are `command`, not `query`
 * - Asserts `completeSetup` keeps `confirmPassword` (and enforces the password match)
 */

import { describe, expect, it, vi } from "vitest";
import { safeParse } from "valibot";

interface Registration {
  kind: "query" | "command";
  schema?: unknown;
  handler: unknown;
}

const registrations = vi.hoisted(() => [] as Registration[]);

function register(kind: "query" | "command", first: unknown, second?: unknown): unknown {
  const hasSchema = typeof second === "function";
  registrations.push({
    kind,
    schema: hasSchema ? first : undefined,
    handler: hasSchema ? second : first,
  });
  return hasSchema ? second : first;
}

vi.mock("$app/server", () => ({
  query: (first: unknown, second?: unknown) => register("query", first, second),
  command: (first: unknown, second?: unknown) => register("command", first, second),
  getRequestEvent: () => ({
    url: new URL("http://localhost/setup"),
    cookies: { set: vi.fn(), get: vi.fn(), delete: vi.fn() },
  }),
}));

import * as setupRemote from "@src/routes/setup/setup.remote";

function registrationFor(name: keyof typeof setupRemote): Registration | undefined {
  return registrations.find((entry) => entry.handler === setupRemote[name]);
}

function registeredKind(name: keyof typeof setupRemote): "query" | "command" | undefined {
  return registrationFor(name)?.kind;
}

const validCompletePayload = {
  database: { type: "sqlite", host: "", port: "", name: "test" },
  admin: {
    username: "admin",
    email: "admin@example.com",
    password: "Password123!",
    confirmPassword: "Password123!",
  },
  system: {},
  emailSettings: {},
};

describe("setup.remote registration kinds", () => {
  it.each(["testDatabaseConnection", "seedDatabase", "completeSetup"] as const)(
    "%s is a command (POST body, never a GET URL)",
    (name) => {
      expect(registeredKind(name)).toBe("command");
    },
  );

  it("completeSetup preserves confirmPassword for the strict server-side schema", () => {
    const schema = registrationFor("completeSetup")?.schema;
    expect(schema).toBeDefined();

    const parsed = safeParse(schema as Parameters<typeof safeParse>[0], validCompletePayload);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      const output = parsed.output as { admin?: { confirmPassword?: string } };
      expect(output.admin).toMatchObject({
        confirmPassword: "Password123!",
      });
    }
  });

  it("completeSetup rejects a password with surrounding whitespace", () => {
    const schema = registrationFor("completeSetup")?.schema;
    const parsed = safeParse(schema as Parameters<typeof safeParse>[0], {
      ...validCompletePayload,
      admin: {
        ...validCompletePayload.admin,
        password: " Password123!",
        confirmPassword: " Password123!",
      },
    });
    expect(parsed.success).toBe(false);
  });

  it("completeSetup rejects mismatched passwords before reaching setup.server", () => {
    const schema = registrationFor("completeSetup")?.schema;
    const parsed = safeParse(schema as Parameters<typeof safeParse>[0], {
      ...validCompletePayload,
      admin: { ...validCompletePayload.admin, confirmPassword: "Different123!" },
    });
    expect(parsed.success).toBe(false);
  });
});

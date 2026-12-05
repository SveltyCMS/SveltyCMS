/**
 * @file tests/unit/setup/remote-setup-gate.test.ts
 * @description Remote-setup fail-closed gate (`SETUP_TOKEN` unset ⇒ loopback only).
 *
 * A first install with no `SETUP_TOKEN` used to be reachable from any address:
 * the first visitor became the administrator. The gate now allows only loopback
 * (`127.0.0.1`, `::1`, `0:0:0:0:0:0:0:1`, `::ffff:127.0.0.1`, `::ffff:7f00:1`,
 * `localhost`) unless a token is configured or the operator sets
 * `ALLOW_REMOTE_SETUP=1`. An address the adapter
 * cannot resolve is treated as remote.
 *
 * ### Features:
 * - Loopback spellings allowed with no token
 * - Remote addresses blocked with no token (`SETUP_REMOTE_BLOCKED`, 403)
 * - A configured token lifts the loopback restriction (token gate unchanged)
 * - `ALLOW_REMOTE_SETUP=1` opts a remote deployment in
 * - Unresolvable/throwing adapters fail closed
 * - Completed setup defers to the post-install gates
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertSetupAccessAllowed,
  isLoopbackSetupAddress,
  isRemoteSetupBlocked,
  resolveSetupClientAddress,
} from "@src/services/setup/setup-token.server";

const TOKEN = "correct-horse-battery-staple";
const ORIGINAL_SETUP_TOKEN = process.env.SETUP_TOKEN;
const ORIGINAL_ALLOW_REMOTE_SETUP = process.env.ALLOW_REMOTE_SETUP;

function restore(key: "SETUP_TOKEN" | "ALLOW_REMOTE_SETUP", value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  delete process.env.SETUP_TOKEN;
  delete process.env.ALLOW_REMOTE_SETUP;
});

afterEach(() => {
  restore("SETUP_TOKEN", ORIGINAL_SETUP_TOKEN);
  restore("ALLOW_REMOTE_SETUP", ORIGINAL_ALLOW_REMOTE_SETUP);
});

describe("isLoopbackSetupAddress", () => {
  it.each([
    "127.0.0.1",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "localhost",
    "LOCALHOST",
    "[::1]",
    "[0:0:0:0:0:0:0:1]",
  ])("treats %s as loopback", (address) => {
    expect(isLoopbackSetupAddress(address)).toBe(true);
  });

  it.each(["203.0.113.10", "::ffff:203.0.113.10", "example.test", "", undefined])(
    "treats %s as remote",
    (address) => {
      expect(isLoopbackSetupAddress(address)).toBe(false);
    },
  );
});

describe("remote setup fail-closed", () => {
  it("allows loopback with no token configured", () => {
    expect(isRemoteSetupBlocked("127.0.0.1")).toBe(false);
    expect(() => assertSetupAccessAllowed("127.0.0.1")).not.toThrow();
    expect(() => assertSetupAccessAllowed("::1")).not.toThrow();
    expect(() => assertSetupAccessAllowed("::ffff:127.0.0.1")).not.toThrow();
    expect(() => assertSetupAccessAllowed("localhost")).not.toThrow();
  });

  it("blocks a remote client when no token is configured", () => {
    expect(isRemoteSetupBlocked("203.0.113.10")).toBe(true);
    try {
      assertSetupAccessAllowed("203.0.113.10");
      expect.unreachable("assertSetupAccessAllowed should have thrown");
    } catch (error) {
      expect(error).toMatchObject({ status: 403, code: "SETUP_REMOTE_BLOCKED" });
    }
  });

  it("allows a remote client when SETUP_TOKEN is configured (token gate stays authoritative)", () => {
    process.env.SETUP_TOKEN = TOKEN;

    expect(isRemoteSetupBlocked("203.0.113.10")).toBe(false);
    expect(() => assertSetupAccessAllowed("203.0.113.10")).not.toThrow();
  });

  it("allows a remote client with ALLOW_REMOTE_SETUP=1", () => {
    process.env.ALLOW_REMOTE_SETUP = "1";

    expect(isRemoteSetupBlocked("203.0.113.10")).toBe(false);
    expect(() => assertSetupAccessAllowed("203.0.113.10")).not.toThrow();
  });

  it("does not treat ALLOW_REMOTE_SETUP values other than '1' as opt-in", () => {
    process.env.ALLOW_REMOTE_SETUP = "true";

    expect(isRemoteSetupBlocked("203.0.113.10")).toBe(true);
  });

  it("fails closed when the client address cannot be resolved", () => {
    expect(isRemoteSetupBlocked(null)).toBe(true);
    expect(isRemoteSetupBlocked(undefined)).toBe(true);
    expect(() => assertSetupAccessAllowed(null)).toThrow(/Remote setup is disabled/);
  });

  it("defers to the post-install gates once setup is complete", () => {
    expect(isRemoteSetupBlocked("203.0.113.10", { setupComplete: true })).toBe(false);
    expect(() => assertSetupAccessAllowed("203.0.113.10", { setupComplete: true })).not.toThrow();
  });
});

describe("resolveSetupClientAddress", () => {
  it("returns the adapter address", () => {
    expect(resolveSetupClientAddress(() => "127.0.0.1")).toBe("127.0.0.1");
  });

  it("returns null when the adapter throws or is absent", () => {
    expect(
      resolveSetupClientAddress(() => {
        throw new Error("address unavailable");
      }),
    ).toBeNull();
    expect(resolveSetupClientAddress(undefined)).toBeNull();
  });

  it("returns null for an empty address", () => {
    expect(resolveSetupClientAddress(() => "   ")).toBeNull();
  });
});

describe("setup entry-point wiring", () => {
  const read = (relativePath: string): string =>
    readFileSync(join(process.cwd(), ...relativePath.split("/")), "utf8");

  it("guards the wizard load, the form actions, the remote commands, and the REST dispatcher", () => {
    const page = read("src/routes/setup/+page.server.ts");
    expect(page).toContain(
      "assertSetupAccessAllowed(resolveSetupClientAddress(() => getClientAddress()))",
    );
    // Form actions run before `load`; each one must re-apply the address gate.
    expect(
      page.match(/assertSetupActionAddress\(getClientAddress\)/g)?.length ?? 0,
    ).toBeGreaterThanOrEqual(6);

    const remote = read("src/routes/setup/setup.remote.ts");
    expect(remote).toContain("function assertRemoteSetupAllowed(");
    expect(remote.match(/assertRemoteSetupAllowed\(/g)?.length ?? 0).toBeGreaterThanOrEqual(6);
    // Callers that already hold the request event pass it instead of an extra ALS lookup.
    expect(remote).toContain("assertRemoteSetupAllowed(event);");

    expect(read("src/routes/api/[...path]/handlers/setup.ts")).toContain(
      "assertSetupAccessAllowed(",
    );
  });

  it("keys the fast-lane bucket by adapter-node's address resolution", () => {
    // The build patch builds FastLaneInput.clientAddress; it must honour the same
    // ADDRESS_HEADER/XFF_DEPTH semantics as adapter-node's getClientAddress(),
    // otherwise every client behind a proxy shares one bucket.
    const vite = read("vite.config.ts");
    expect(vite).toContain("process.env.ADDRESS_HEADER");
    expect(vite).toContain("process.env.XFF_DEPTH");
  });
});

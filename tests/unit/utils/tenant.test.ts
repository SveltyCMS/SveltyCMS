/**
 * @file tests/unit/utils/tenant.test.ts
 * @description Client-safe tenant helpers: hostname-derived tenant ids and the
 * Base64/Yjs encoding helpers used by the collaboration bridge.
 */

import { describe, expect, it } from "vitest";
import { decodeBase64ToYjs, encodeYjsToBase64, getTenantIdFromHostname } from "@utils/tenant";

describe("getTenantIdFromHostname", () => {
  it("returns null when multi-tenancy is disabled", () => {
    expect(getTenantIdFromHostname("tenant.example.com", false)).toBeNull();
    expect(getTenantIdFromHostname("localhost", false)).toBeNull();
  });

  it.each(["localhost", "127.0.0.1", "192.168.1.42", "192.168.0.1.internal"])(
    "maps trusted internal host %s to the default tenant",
    (host) => {
      expect(getTenantIdFromHostname(host)).toBe("default");
    },
  );

  it("derives and lowercases the leftmost subdomain", () => {
    expect(getTenantIdFromHostname("Acme.Example.com")).toBe("acme");
    expect(getTenantIdFromHostname("sub.tenant.example.com")).toBe("sub");
  });

  it.each(["www", "app", "api", "cdn", "static"])(
    "never resolves the reserved subdomain %s to a tenant",
    (subdomain) => {
      expect(getTenantIdFromHostname(`${subdomain}.example.com`)).toBeNull();
    },
  );

  it("returns null for apex domains and bare hostnames", () => {
    expect(getTenantIdFromHostname("example.com")).toBeNull();
    expect(getTenantIdFromHostname("intranet")).toBeNull();
  });
});

describe("Yjs Base64 helpers", () => {
  it("encodes arbitrary bytes as Base64 and decodes them back", () => {
    const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    const encoded = encodeYjsToBase64(bytes);

    expect(encoded).toBe(Buffer.from(bytes).toString("base64"));
    expect(Array.from(decodeBase64ToYjs(encoded))).toEqual(Array.from(bytes));
  });

  it("round-trips empty input", () => {
    expect(encodeYjsToBase64(new Uint8Array())).toBe("");
    expect(Array.from(decodeBase64ToYjs(""))).toEqual([]);
  });
});

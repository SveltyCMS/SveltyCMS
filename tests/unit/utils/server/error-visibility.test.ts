/**
 * @file tests/unit/utils/server/error-visibility.test.ts
 * @description `resolveSafeErrorMessage` — which unhandled-error messages may reach
 * the client. Only SvelteKit `app`/`framework`/`validation` kinds and deliberate
 * 4xx AppErrors from `raise()` are exposed; everything else stays "Internal Error".
 */

import { describe, expect, it } from "vitest";
import { resolveSafeErrorMessage } from "@utils/server/error-visibility";

const base = { message: "Invalid setup token", status: 403, deliberate: false, isDevOrTest: false };

describe("resolveSafeErrorMessage", () => {
  it.each(["app", "framework", "validation"] as const)(
    "exposes the message for kind=%s in production",
    (kind) => {
      expect(resolveSafeErrorMessage({ ...base, kind })).toBe("Invalid setup token");
    },
  );

  it("exposes a deliberate 4xx AppError (raise) instead of masking it", () => {
    expect(resolveSafeErrorMessage({ ...base, kind: "unknown", deliberate: true })).toBe(
      "Invalid setup token",
    );
  });

  it("masks an accidental unknown error in production", () => {
    expect(resolveSafeErrorMessage({ ...base, kind: "unknown" })).toBe("Internal Error");
  });

  it("masks unknown errors in dev/test too when no message is present", () => {
    expect(
      resolveSafeErrorMessage({ ...base, kind: "unknown", message: "", isDevOrTest: true }),
    ).toBe("Internal Error");
  });

  it("exposes messages in dev/test for diagnosis", () => {
    expect(resolveSafeErrorMessage({ ...base, kind: "unknown", isDevOrTest: true })).toBe(
      "Invalid setup token",
    );
  });
});

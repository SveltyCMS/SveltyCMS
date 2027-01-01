/**
 * @vitest-environment node
 * @file tests/unit/hooks/handle-error-visibility.test.ts
 * @description Coverage for the 4xx error-visibility gate inside `handleError`:
 * a deliberate `raise(status, message, code)` (AppError, reported as kind
 * "unknown") must surface its message, while any other unknown/5xx error stays
 * "Internal Error". The flag passed to `resolveSafeErrorMessage` is asserted
 * directly so the deliberation condition cannot regress unnoticed.
 */

import { describe, expect, it, vi } from "vitest";
import { handleError } from "@src/hooks.server";
import { AppError } from "@utils/error-handling";
import type { ErrorVisibilityInput } from "@utils/server/error-visibility";

const captured = vi.hoisted(() => ({ inputs: [] as ErrorVisibilityInput[] }));

vi.mock("@utils/server/error-visibility", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/server/error-visibility")>();
  return {
    ...actual,
    resolveSafeErrorMessage: (input: ErrorVisibilityInput) => {
      captured.inputs.push(input);
      return actual.resolveSafeErrorMessage({ ...input, isDevOrTest: false });
    },
  };
});

function invoke(kind: "app" | "framework" | "validation" | "unknown", error: unknown) {
  const event = {
    url: new URL("http://localhost/setup"),
    request: new Request("http://localhost/setup", { method: "POST" }),
    locals: {},
  };
  return handleError({ kind, error, event } as never) as {
    status: number;
    message: string;
    code: string;
  };
}

function lastVisibilityInput(): ErrorVisibilityInput {
  const input = captured.inputs.at(-1);
  if (!input) throw new Error("resolveSafeErrorMessage was not called");
  return input;
}

describe("handleError deliberate-4xx visibility", () => {
  it("surfaces a deliberate 4xx AppError raised by our own code", () => {
    const result = invoke("unknown", new AppError("Invalid setup token", 403));
    expect(result.status).toBe(403);
    expect(result.message).toBe("Invalid setup token");
    expect(lastVisibilityInput().deliberate).toBe(true);
  });

  it("keeps masking an unknown non-AppError with a 4xx status", () => {
    const result = invoke("unknown", { status: 403, message: "Plain object error" });
    expect(result.message).toBe("Internal Error");
    expect(lastVisibilityInput().deliberate).toBe(false);
  });

  it("keeps masking a 5xx AppError even though it is deliberate", () => {
    const result = invoke("unknown", new AppError("Database exploded", 503));
    expect(result.status).toBe(503);
    expect(result.message).toBe("Internal Error");
    expect(lastVisibilityInput().deliberate).toBe(false);
  });

  it("keeps masking an ordinary thrown Error", () => {
    const result = invoke("unknown", new Error("boom"));
    expect(result.message).toBe("Internal Error");
    expect(lastVisibilityInput().deliberate).toBe(false);
  });

  it("keeps the SvelteKit `app` branch message intact", () => {
    const result = invoke("app", { status: 404, message: "Not found" });
    expect(result.status).toBe(404);
    expect(result.message).toBe("Not found");
    expect(lastVisibilityInput().deliberate).toBe(false);
  });
});

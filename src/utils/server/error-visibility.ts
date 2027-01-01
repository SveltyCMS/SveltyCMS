/**
 * @file src/utils/server/error-visibility.ts
 * @description Decides whether an unhandled error's message may reach the client.
 *
 * SvelteKit only guarantees that `kind === "app"` messages are safe to expose.
 * Our own `raise(status, message, code)` throws an `AppError` (reported as
 * `kind: "unknown"`) carrying a deliberate 4xx status and a user-facing message —
 * e.g. the setup wizard's 403 "Invalid setup token". Those belong to the
 * operator; without this the wizard showed "Internal Error (HTTP 403)" for every
 * failed connection test. Everything else stays masked.
 */

export interface ErrorVisibilityInput {
  kind: "app" | "framework" | "validation" | "unknown";
  message: string;
  /** `kind === "unknown"` and the thrown value is an `AppError` with a 4xx status. */
  deliberate: boolean;
  isDevOrTest: boolean;
}

export function resolveSafeErrorMessage(input: ErrorVisibilityInput): string {
  const message = input.message || "Internal Error";
  if (input.kind === "app" || input.kind === "framework" || input.kind === "validation") {
    return message;
  }
  if (input.isDevOrTest || input.deliberate) return message;
  return "Internal Error";
}

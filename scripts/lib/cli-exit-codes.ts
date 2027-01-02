/**
 * @file scripts/lib/cli-exit-codes.ts
 * @description
 * Registrable exit-code classifiers for the SveltyCMS CLI scripts.
 *
 * A CLI's top-level error path used to exit with a fixed status (1, or the
 * command's own return value), so a deployment runner could not tell an
 * application error from a platform/configuration problem even when the
 * failing code threw a specific error type. This module lets a plugin,
 * extension or a CLI's own command layer classify those errors:
 *
 * - `registerCLIExitCodeHandler({ handler })` adds a classifier and returns a
 *   function that removes it again.
 * - `getCLIErrorExitCode({ error })` walks the registered classifiers in
 *   registration order and returns the first integer status from 1 through
 *   255. Classifiers that return `undefined` do not decide; classifiers that
 *   throw are ignored. With no match the status is 1 — the historical value.
 *
 * ### Features:
 * - Registration returns an unregister callback (no process-exit behavior)
 * - First valid status from 1-255 wins, registration order
 * - A throwing classifier never masks the original CLI error
 */

export type CLIExitCodeHandler = (error: unknown) => number | undefined;

type CLIExitCodeRegistration = { handler: CLIExitCodeHandler };

const handlers = new Set<CLIExitCodeRegistration>();

/**
 * Register a classifier before the CLI's top-level error handler runs.
 * Handlers are consulted in registration order and may return an integer from
 * 1 through 255 to choose the failure exit code; returning undefined means
 * "not mine". Handlers that throw are ignored. The returned function removes
 * this registration.
 */
export const registerCLIExitCodeHandler = ({
  handler,
}: {
  handler: CLIExitCodeHandler;
}): (() => void) => {
  const registration: CLIExitCodeRegistration = { handler };

  handlers.add(registration);

  return () => {
    handlers.delete(registration);
  };
};

/**
 * Resolve the CLI failure exit code for an error. Returns the first valid
 * status (integer 1-255) any registered classifier produces, otherwise 1.
 */
export const getCLIErrorExitCode = ({ error }: { error: unknown }): number => {
  for (const { handler } of handlers) {
    try {
      const exitCode = handler(error);

      if (
        exitCode !== undefined &&
        Number.isInteger(exitCode) &&
        exitCode >= 1 &&
        exitCode <= 255
      ) {
        return exitCode;
      }
    } catch (handlerError) {
      // A classifier must not prevent reporting the original CLI error.
      void handlerError;
    }
  }

  return 1;
};

/** Clear every registration — used by tests and by long-lived CLI hosts. */
export const clearCLIExitCodeHandlers = (): void => {
  handlers.clear();
};

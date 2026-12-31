/**
 * @file src/utils/security/error-redaction.ts
 * @description Strips credentials and secret material out of error messages before they reach an audit record.
 *
 * Pure and dependency-free (reuses the shared `redactSecrets` helper): the same input
 * always produces the same output, so the audit hook can call it synchronously.
 *
 * Coverage:
 * - URL credentials: `scheme://user:pass@host` -> `scheme://***@host`
 * - Query/fragment secret parameters: `?token=…`, `&apikey=…`, `#sig=…` -> `…=***`
 * - Bearer tokens, `sk-`/`sck_` keys, JWTs, PEM blocks (via `redactSecrets`)
 * - GitHub tokens: `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`
 * - Hard length cap so one error message cannot flood a record
 */

import { redactSecrets } from "./stream-redaction";

/** Maximum characters kept from one error message (after redaction). */
export const ERROR_MESSAGE_MAX_LENGTH = 500;

/** `scheme://user:pass@` — the userinfo part of any URL (a bare `user@` included). */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi;

/** `token=…`, `apikey=…`, `signature=…` — the parameter name stays, the value is masked. */
const SECRET_PARAMETER =
  /\b(signature|apikey|api_key|access_token|refresh_token|id_token|token|secret|password|passwd|pwd|sig|key)=([^&\s#"'`]*)/gi;

/** GitHub personal access tokens (classic and fine-grained). */
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;

/**
 * Returns a secret-safe rendering of an error message: credentials stripped,
 * secret parameter values masked, length capped at {@link ERROR_MESSAGE_MAX_LENGTH}.
 */
export function redactErrorMessage(msg: string): string {
  if (!msg) return "";

  const redacted = redactSecrets(
    msg
      .replace(URL_CREDENTIALS, "$1***@")
      .replace(SECRET_PARAMETER, "$1=***")
      .replace(GITHUB_TOKEN, "[REDACTED]"),
  );

  if (redacted.length <= ERROR_MESSAGE_MAX_LENGTH) return redacted;
  return `${redacted.slice(0, ERROR_MESSAGE_MAX_LENGTH - 1)}…`;
}

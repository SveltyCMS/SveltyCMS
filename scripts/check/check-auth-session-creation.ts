#!/usr/bin/env bun
/**
 * @file scripts/check/check-auth-session-creation.ts
 * @description Security gate for session minting: every `.createSession(` call must
 * live in an approved auth/session owner and declare the AMR it actually proved.
 *
 * The 2026 auth audit found login methods that minted sessions without the
 * policy gate or without recording the factor (magic link, token login, OAuth).
 * Keeping the list of session-creation owners explicit and requiring an
 * `amr:` property on every call catches the same class of regression before it
 * reaches a test run.
 *
 * Features:
 * - Explicit allowlist of approved session-creation files (with the reason)
 * - Requires an explicit `amr:` property on every non-facade call
 * - Pure `findSessionCreationOffenses` core for fixture tests
 *
 * Usage: bun run scripts/check/check-auth-session-creation.ts
 */

import * as ts from "typescript";
import { loadWorkspaceSources, type WorkspaceSourceFile } from "../lint/lib/workspace-sources";

/** Files allowed to mint sessions, with the reason each one is approved. */
export const APPROVED_SESSION_CALLERS: Readonly<Record<string, string>> = {
  "src/databases/auth/auth-service.ts": "Auth facade policy helper (normalizes AMR)",
  "src/databases/auth/magic-link.ts": "magic-link login (otp)",
  "src/databases/auth/saml-auth.ts": "SAML login (saml)",
  "src/databases/core/relational-auth.ts": "SQL adapter createUserAndSession (pwd default)",
  "src/databases/mongodb/auth-module.ts": "MongoDB adapter createUserAndSession (pwd default)",
  "src/hooks/handle-authentication.ts": "session rotation preserves AMR",
  "src/routes/api/[...path]/handlers/auth-2fa.ts": "API TOTP completion",
  "src/routes/api/[...path]/handlers/auth-oidc.ts": "OIDC login (oidc)",
  "src/routes/api/[...path]/handlers/auth-session.ts": "test-mode login bypass",
  "src/routes/login/auth.remote.ts": "password/token/2FA/passkey login",
  "src/routes/login/oauth/+page.server.ts": "OAuth login (oauth)",
  "src/services/sdk/namespaces/auth-namespace.ts": "SDK login",
  "src/services/setup/setup.server.ts": "first-admin provisioning",
};

export interface SessionCreationOffense {
  file: string;
  line: number;
  reason: string;
}

const AMR_PROPERTY_RE = /\bamr\s*:/;

/** Pure core: evaluate already-loaded workspace sources. */
export function findSessionCreationOffenses(
  files: readonly WorkspaceSourceFile[],
): SessionCreationOffense[] {
  const offenses: SessionCreationOffense[] = [];
  for (const file of files) {
    if (!file.path.endsWith(".ts") || file.path.endsWith(".d.ts")) continue;
    const sourceFile = ts.createSourceFile(
      file.path,
      file.source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const approvedReason = APPROVED_SESSION_CALLERS[file.path];
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "createSession"
      ) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        if (!approvedReason) {
          offenses.push({
            file: file.path,
            line,
            reason: "createSession() call outside the approved auth policy helper/session owners",
          });
        } else if (file.path !== "src/databases/auth/auth-service.ts") {
          const firstArg = node.arguments[0];
          const argumentText = firstArg ? firstArg.getText(sourceFile) : "";
          if (!AMR_PROPERTY_RE.test(argumentText)) {
            offenses.push({
              file: file.path,
              line,
              reason: `createSession() must declare an explicit amr property (${approvedReason})`,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return offenses;
}

function main(): number {
  const files = loadWorkspaceSources(process.cwd());
  const offenses = findSessionCreationOffenses(files);
  if (offenses.length > 0) {
    console.error(`❌ Auth session-creation policy failed — ${offenses.length} violation(s):`);
    for (const offense of offenses) {
      console.error(`   - ${offense.file}:${offense.line} — ${offense.reason}`);
    }
    return 1;
  }
  console.log(
    `✅ Auth session-creation policy clean (${Object.keys(APPROVED_SESSION_CALLERS).length} approved session owners).`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}

/**
 * @file tests/unit/scripts/check-auth-session-creation.test.ts
 * @description Fixture tests for the auth session-creation static gate:
 * unapproved callers fail, approved callers must declare explicit AMR, and the
 * Auth facade policy helper is exempt.
 */

import { describe, expect, it } from "vitest";
import { findSessionCreationOffenses } from "../../../scripts/check/check-auth-session-creation";

function source(path: string, code: string) {
  return [{ path, source: code }];
}

describe("check-auth-session-creation", () => {
  it("flags a createSession call outside the approved session owners", () => {
    const offenses = findSessionCreationOffenses(
      source("src/routes/evil.ts", "await auth.createSession({ user_id: 'x', amr: ['pwd'] });"),
    );

    expect(offenses).toHaveLength(1);
    expect(offenses[0]).toMatchObject({ file: "src/routes/evil.ts", line: 1 });
    expect(offenses[0].reason).toContain("outside the approved");
  });

  it("requires an explicit amr property on approved login callers", () => {
    const missing = findSessionCreationOffenses(
      source("src/routes/login/auth.remote.ts", "await auth.createSession({ user_id: 'x' });"),
    );
    expect(missing).toHaveLength(1);
    expect(missing[0].reason).toContain("amr");

    expect(
      findSessionCreationOffenses(
        source(
          "src/routes/login/auth.remote.ts",
          "await auth.createSession({ user_id: 'x', amr: ['pwd'] });",
        ),
      ),
    ).toEqual([]);
  });

  it("exempts the Auth facade policy helper", () => {
    expect(
      findSessionCreationOffenses(
        source(
          "src/databases/auth/auth-service.ts",
          "await this.db.auth.createSession(normalizedSessionData, options);",
        ),
      ),
    ).toEqual([]);
  });
});

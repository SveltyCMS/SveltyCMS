/**
 * @file tests/unit/scripts/module-boundary.test.ts
 * @description Pins the single definition of "server-only" and "client entry".
 *
 * The linkmap, and any future probe, must classify modules identically. A
 * second copy of these rules drifts silently and changes which modules count as
 * client→server leaks — the exact bug the gate exists to catch.
 */

import { describe, expect, it } from "vitest";
import {
  isClientEntrypoint,
  isServerOnlyPath,
  SERVER_STUB_PATHS,
} from "../../../scripts/lint/lib/module-boundary";
import {
  isClientEntrypoint as linkmapIsClientEntrypoint,
  isServerOnlyPath as linkmapIsServerOnlyPath,
} from "../../../scripts/check/analyze-linkmap";

const SERVER_ONLY_PATHS = [
  "src/hooks.server.ts",
  "src/hooks.ws.ts",
  "src/utils/foo.server.ts",
  "src/routes/api/[...path]/+server.ts",
  "src/routes/login/+page.server.ts",
  "src/routes/user/user.remote.ts",
  "src/databases/core/sql-adapter-core.ts",
  "src/databases/sqlite/adapter.ts",
  "src/hooks/handle-authentication.ts",
  "src/plugins/commerce/server/vies.ts",
  ...SERVER_STUB_PATHS,
] as const;

const SHARED_PATHS = [
  "src/utils/date.ts",
  "src/services/ai-client/index.ts",
  "src/services/sdk/index.ts",
  "src/components/ui/button.svelte",
  "src/types/index.ts",
] as const;

const CLIENT_ENTRY_CASES: Array<[string, boolean]> = [
  ["src/hooks.client.ts", true],
  ["src/routes/(app)/dashboard/+page.svelte", true],
  ["src/routes/(app)/+layout.ts", true],
  ["src/routes/login/+page.ts", true],
  ["src/routes/(app)/dashboard/+page.server.ts", false],
  ["src/routes/api/[...path]/+server.ts", false],
  ["src/utils/date.ts", false],
];

describe("module boundary classification", () => {
  it("is the same function the linkmap re-exports", () => {
    expect(linkmapIsServerOnlyPath).toBe(isServerOnlyPath);
    expect(linkmapIsClientEntrypoint).toBe(isClientEntrypoint);
  });

  it.each(SERVER_ONLY_PATHS)("classifies %s as server-only", (relPath) => {
    expect(isServerOnlyPath(relPath), relPath).toBe(true);
  });

  it.each(SHARED_PATHS)("does not classify %s as server-only", (relPath) => {
    expect(isServerOnlyPath(relPath), relPath).toBe(false);
  });

  it.each(CLIENT_ENTRY_CASES)("classifies %s as a client entrypoint: %s", (relPath, expected) => {
    expect(isClientEntrypoint(relPath), relPath).toBe(expected);
  });
});

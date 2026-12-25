/**
 * @file tests/unit/api/testing-wipe-media-folder.test.ts
 * @description Regression guards for the testing API's media wipe honoring the
 * harness `MEDIA_FOLDER` and the source-level login session dual-write contract.
 *
 * Features:
 * - Isolates the wipe target through a temp `MEDIA_FOLDER`
 * - Asserts a decoy dev root survives untouched
 * - Pins `/api/testing` login Set-Cookie + x-test-session-id dual-write
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wipeMediaFolder } from "@src/routes/api/[...path]/handlers/testing/testing-shared";
import {
  assertHarnessMediaFolderWritable,
  DEFAULT_HARNESS_MEDIA_FOLDER,
  resolveConfiguredMediaFolder,
} from "@src/utils/media/storage-adapters";

describe("wipeMediaFolder", () => {
  let root: string;
  let devRoot: string;
  let isolatedRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "svelty-wipe-"));
    devRoot = join(root, "mediaFolder");
    isolatedRoot = join(root, "tests-e2e-media");
    mkdirSync(devRoot, { recursive: true });
    mkdirSync(isolatedRoot, { recursive: true });
    writeFileSync(join(devRoot, "keep.png"), "developer asset");
    writeFileSync(join(isolatedRoot, "wipe.png"), "test asset");
    vi.stubEnv("MEDIA_FOLDER", isolatedRoot);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("empties the harness MEDIA_FOLDER and leaves the dev mediaFolder alone", async () => {
    await wipeMediaFolder();

    expect(existsSync(isolatedRoot)).toBe(true);
    expect(readdirSync(isolatedRoot)).toEqual([]);
    expect(existsSync(join(devRoot, "keep.png"))).toBe(true);
  });

  it("refuses to wipe or write the live mediaFolder or media directory under a test harness", () => {
    expect(() => assertHarnessMediaFolderWritable("mediaFolder")).toThrow(/\[LiveDataGuard\]/);
    expect(() => assertHarnessMediaFolderWritable("./mediaFolder")).toThrow(/\[LiveDataGuard\]/);
    expect(() => assertHarnessMediaFolderWritable("media")).toThrow(/\[LiveDataGuard\]/);
    expect(() => assertHarnessMediaFolderWritable(isolatedRoot)).not.toThrow();
  });

  it("falls back to the isolated harness media folder when MEDIA_FOLDER is unset or points at live mediaFolder", () => {
    vi.stubEnv("MEDIA_FOLDER", "");
    expect(resolveConfiguredMediaFolder()).toBe(DEFAULT_HARNESS_MEDIA_FOLDER);

    vi.stubEnv("MEDIA_FOLDER", "mediaFolder");
    expect(resolveConfiguredMediaFolder()).toBe(DEFAULT_HARNESS_MEDIA_FOLDER);
  });
});

describe("testing-login-cookie-contract", () => {
  const testingHandler = [
    "src/routes/api/[...path]/handlers/testing.ts",
    "src/routes/api/[...path]/handlers/testing/testing-auth-session.ts",
    "src/routes/api/[...path]/handlers/testing/testing-shared.ts",
  ]
    .map((file) => readFileSync(join(process.cwd(), file), "utf8"))
    .join("\n");

  describe("testing API login session dual-write contract", () => {
    it("defines setTestingSessionCookie helper", () => {
      expect(testingHandler).toMatch(/function setTestingSessionCookie/);
      expect(testingHandler).toMatch(/sessionCookieHeader/);
    });

    it("login action sets cookies and exposes x-test-session-id", () => {
      // Login branch must dual-write
      expect(testingHandler).toMatch(/action === ["']login["']/);
      expect(testingHandler).toMatch(/setTestingSessionCookie/);
      expect(testingHandler).toMatch(/x-test-session-id/);
      expect(testingHandler).toMatch(/["']Set-Cookie["']\s*:/);
    });

    it("uses isSecureCookieContext for loopback-safe Secure flags", () => {
      expect(testingHandler).toMatch(/isSecureCookieContext/);
      expect(testingHandler).toMatch(/getSessionCookieName/);
    });

    it("never hardcodes __Host-auth_sessions for login (must use helper)", () => {
      // Hardcoding Secure prefixes breaks http://127.0.0.1 E2E
      const loginSection = testingHandler.slice(
        testingHandler.indexOf('action === "login"'),
        testingHandler.indexOf('action === "login"') + 1200,
      );
      expect(loginSection).not.toMatch(/__Host-auth_sessions\s*[=,]/);
    });
  });
});

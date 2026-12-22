/**
 * @file tests/unit/security/security-response-service-dos.test.ts
 * @description Persistent DoS protection for `SecurityResponseService`: WAF
 * rate-limit dump/restore around shutdown, corrupt/missing dump handling, and
 * idempotent restore. The dump target is redirected to a temp dir so tests never
 * touch the live database directory.
 *
 * Features:
 * - destroySync() persists WAF-scoped buckets and restoreStateSync() restores throttle state
 * - Successful restore removes the dump file
 * - Corrupt or missing dump files fail safe without throwing
 * - Repeated restore calls are idempotent
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRateLimitStores } from "@utils/rate-limit";

const testPaths = vi.hoisted(() => ({ activeDatabaseDir: "" }));

vi.mock("@utils/benchmark-db-purge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@utils/benchmark-db-purge")>();
  return {
    ...actual,
    resolveActiveDatabaseDir: () => testPaths.activeDatabaseDir,
  };
});

type SecurityResponseServiceType =
  import("@src/services/security/response-service").SecurityResponseService;

interface RestoreCapableService {
  restoreStateSync(): void;
}

/** Load the real module even when tests/unit/setup.ts applies the global mock. */
async function createService(): Promise<SecurityResponseServiceType> {
  const mod = await vi.importActual<typeof import("@src/services/security/response-service")>(
    "@src/services/security/response-service",
  );
  return new mod.SecurityResponseService();
}

function restoreStateSync(service: SecurityResponseServiceType): void {
  (service as unknown as RestoreCapableService).restoreStateSync();
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function safeUnlink(p: string): Promise<void> {
  try {
    await fs.unlink(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

describe("Persistent DoS Protection", () => {
  let tempDir: string;
  let service: SecurityResponseServiceType;
  let dumpPath: string;
  let originalActiveDatabaseDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "svelty-dos-"));
    originalActiveDatabaseDir = testPaths.activeDatabaseDir;
    testPaths.activeDatabaseDir = tempDir;
    dumpPath = path.join(tempDir, "security_rl_dump.json");
    resetRateLimitStores();
    service = await createService();
    await safeUnlink(dumpPath);
  });

  afterEach(async () => {
    await safeUnlink(dumpPath);
    resetRateLimitStores();
    testPaths.activeDatabaseDir = originalActiveDatabaseDir;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("dumps and restores throttled rate-limiter state across a restart", async () => {
    const ip = "1.2.3.4";
    const endpoint = "/api/auth/login";

    const first = await service.checkRateLimit(ip, endpoint, undefined, true, 10);
    expect(first.action).toBe("throttle");

    service.destroySync();
    expect(await fileExists(dumpPath)).toBe(true);

    // Simulate a fresh process: drop in-memory buckets, then restore from the dump.
    resetRateLimitStores();
    restoreStateSync(service);

    const restored = await service.checkRateLimit(ip, endpoint, undefined, true, 1);
    expect(restored.action).toBe("throttle");
    expect(restored.reason).toContain("Rate limit exceeded");
  });

  it("handles a corrupt dump file without throwing and keeps the limiter usable", async () => {
    await fs.writeFile(dumpPath, "{invalid json");

    expect(() => restoreStateSync(service)).not.toThrow();

    const check = await service.checkRateLimit("5.5.5.5", "/test", undefined, true, 1);
    expect(check.action).toBe("allow");
  });

  it("handles a missing dump file without throwing", async () => {
    await safeUnlink(dumpPath);

    expect(() => restoreStateSync(service)).not.toThrow();
    expect(await fileExists(dumpPath)).toBe(false);

    const check = await service.checkRateLimit("6.6.6.6", "/test", undefined, true, 1);
    expect(check.action).toBe("allow");
  });

  it("removes the dump file after a successful restore", async () => {
    await service.checkRateLimit("10.0.0.1", "/api/test", undefined, true, 10);
    service.destroySync();
    expect(await fileExists(dumpPath)).toBe(true);

    restoreStateSync(service);
    expect(await fileExists(dumpPath)).toBe(false);
  });

  it("treats repeated restore attempts as idempotent", async () => {
    await service.checkRateLimit("172.16.0.1", "/api/login", undefined, true, 8);
    service.destroySync();
    expect(await fileExists(dumpPath)).toBe(true);

    expect(() => {
      restoreStateSync(service);
      restoreStateSync(service);
    }).not.toThrow();
    expect(await fileExists(dumpPath)).toBe(false);
  });
});

/**
 * @file tests/helpers/temp-dir.ts
 * @description Shared temporary-directory fixture for filesystem unit tests.
 *
 * Features:
 * - Generates a unique, not-yet-created target path under the OS temp directory
 * - Cleans the target plus `<target>.staging-*` / `<target>.backup-*` siblings
 * - Exposes `listPublishLeftovers()` for atomic-swap assertions
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface TempDirFixture {
  readonly dir: string;
  readonly cleanup: () => Promise<void>;
}

/** Sibling publish directories left behind by a staging/backup swap. */
export async function listPublishLeftovers(dir: string): Promise<string[]> {
  const parent = path.dirname(dir);
  const base = path.basename(dir);
  const entries = await fs.readdir(parent).catch(() => [] as string[]);
  return entries
    .filter((entry) => entry.startsWith(`${base}.staging-`) || entry.startsWith(`${base}.backup-`))
    .sort();
}

/**
 * Create a unique temp target path. The directory is not created eagerly — the
 * caller decides whether it publishes into it or seeds a pre-existing build.
 */
export function withTempDir(prefix = "svelty-unit"): TempDirFixture {
  const dir = path.join(os.tmpdir(), `${prefix}-${crypto.randomUUID()}`);
  const cleanup = async (): Promise<void> => {
    const parent = path.dirname(dir);
    const base = path.basename(dir);
    const entries = await fs.readdir(parent).catch(() => [] as string[]);
    await Promise.all(
      entries
        .filter(
          (entry) =>
            entry === base ||
            entry.startsWith(`${base}.staging-`) ||
            entry.startsWith(`${base}.backup-`),
        )
        .map((entry) => fs.rm(path.join(parent, entry), { recursive: true, force: true })),
    );
  };
  return { dir, cleanup };
}

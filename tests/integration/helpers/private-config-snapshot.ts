/**
 * @file tests/integration/helpers/private-config-snapshot.ts
 * @description Snapshot and restore the test private config around setup-wizard
 * suites that write `config/private.test.ts` with their own database name.
 * Without restoring it, later integration test processes connect to the setup
 * suite's throwaway database instead of the running harness database.
 */

import fs from "node:fs";
import path from "node:path";
import { resolvePrivateConfigFileName } from "@utils/private-config-policy";

/**
 * Capture the current private config file (test-aware path only) and return a
 * restore function. A file that did not exist is removed again on restore.
 */
export function snapshotPrivateConfig(): () => void {
  const configPath = path.resolve(process.cwd(), "config", resolvePrivateConfigFileName());
  const original = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null;
  return () => {
    try {
      if (original === null) {
        if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
      } else {
        fs.writeFileSync(configPath, original, "utf8");
      }
    } catch {
      /* catch-allow: best-effort restore of a test-only config file */
    }
  };
}

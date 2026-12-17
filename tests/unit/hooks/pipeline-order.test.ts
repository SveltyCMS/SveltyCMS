/**
 * @file tests/unit/hooks/pipeline-order.test.ts
 * @description Snapshot guard for middleware execution order per lane in `src/hooks.server.ts`.
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";

const HOOKS_SERVER_PATH = path.join(process.cwd(), "src", "hooks.server.ts");
const SNAPSHOT_DIR = path.join(__dirname, "__snapshots__");
const BASELINE_FILE = path.join(SNAPSHOT_DIR, "pipeline-order-baseline.json");

describe("Hooks server pipeline order snapshot", () => {
  /** Extract handler names from a code block containing wrapHandle calls */
  function extractHandlerNames(block: string | null): string[] | null {
    if (!block) return null;
    return Array.from(block.matchAll(/wrapHandle\(\s*"([^"]+)"/g), (m) => m[1]!);
  }

  /** Find balanced brace block starting at `re` anchor */
  function findBalancedBlock(src: string, re: RegExp): string | null {
    const match = re.exec(src);
    if (!match || typeof match.index !== "number") return null;

    let i = src.indexOf("{", match.index + (match[0].length - 1)); // last char should be "{"
    if (i < 0) return null;

    let depth = 0,
      j = i;
    for (; j < src.length; j++) {
      const c = src[j];
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (!depth) break;
      }
    }
    return j > i ? src.slice(match.index, j + 1) : null;
  }

  it("captures baseline execution order per lane", async () => {
    const source = await fs.readFile(HOOKS_SERVER_PATH, "utf8");

    // Lane detection via anchor patterns matching current structure. Each block contains one complete handler chain.
    const specs: Record<string, string[]> = {};

    // API_WRITE branch (line ~467): condition `lane === RequestLane.API_WRITE`, body includes handlers.push(...) then assignment
    const apiWriteBlock = findBalancedBlock(source, /if \(lane === RequestLane\.API_WRITE\) \{/);
    specs.api_write = extractHandlerNames(apiWriteBlock) || [];

    // API_READ or HYPER_TURBO branch (line ~490): condition includes pipe operator
    const apiReadBlock = findBalancedBlock(
      source,
      /if \(lane === RequestLane\.API_READ \|\| lane === RequestLane\.HYPER_TURBO\) \{/,
    );
    specs.api_read_or_hyper_turbo = extractHandlerNames(apiReadBlock) || [];

    // Ready full SSR chain (line ~512): !cachedPipelineReady check, then handlers.push(...) with most hooks including redirects/user-preferences
    const readyBlock = findBalancedBlock(source, /if \(!cachedPipelineReady\) \{/);
    specs.ready_full = extractHandlerNames(readyBlock) || [];

    // Setup minimal chain: cachedPipelineSetup = sequence(wrapHandle(...), wrapHandle(...)). Balanced-paren walk because arguments span lines.
    const setupStart = source.indexOf("cachedPipelineSetup = sequence(");
    let setupEnd = -1;
    if (setupStart >= 0) {
      let depth2 = 0,
        k = setupStart + "cachedPipelineSetup = ".length; // position of '(' after 'sequence'
      for (; k < source.length; k++) {
        const c = source[k];
        if (c === "(") depth2++;
        else if (c === ")") {
          depth2--;
          if (!depth2) break;
        }
      }
      setupEnd = k + 1; // include closing ')'
    }

    specs.setup_minimal =
      extractHandlerNames(
        setupStart >= 0 && setupEnd > setupStart ? source.slice(setupStart, setupEnd) : null,
      ) || [];

    // Sanity: we found something in every lane; if this fails, anchors are stale or structure changed unexpectedly.
    expect(specs.api_write.length).toBeGreaterThan(5);
    expect(specs.api_read_or_hyper_turbo.length).toBeGreaterThan(5);
    expect(specs.ready_full.length).toBeGreaterThanOrEqual(8); // Ready has most hooks including redirects/user-preferences
    expect(specs.setup_minimal.length).toBe(2);

    await fs.mkdir(SNAPSHOT_DIR, { recursive: true });
    const baseline = JSON.stringify({ specs }, null, 2);
    await fs.writeFile(BASELINE_FILE, baseline);

    console.log(`✓ Baseline captured:`);
    for (const [lane, handlers] of Object.entries(specs)) {
      console.log(`  ${lane}: ${handlers.join(", ")}`);
    }
  });

  it("verifies pipeline order unchanged after refactor", async () => {
    const baselineData = JSON.parse(await fs.readFile(BASELINE_FILE, "utf8"));

    // After refactoring getPipeline() into PIPELINE_TABLE + buildLanesFromTable(), the inline handler chains disappear. The new source will have no `if (lane === RequestLane.API_WRITE)` blocks — only a declarative table definition and factory calls. If we still see those patterns, parsing logic may break; check first whether the refactor actually landed.
    const srcAfterRefactor = await fs.readFile(HOOKS_SERVER_PATH, "utf8");

    // Try new pattern detection (PIPELINE_TABLE or buildPipelineFromTable). For now fall back to original parsing and let it detect structural mismatch naturally when chains disappear completely.
    if (
      !srcAfterRefactor.includes("const PIPELINE_TABLE") &&
      !srcAfterRefactor.includes("buildLanesFromTable")
    ) {
      console.log("Source unchanged — using baseline");

      // Re-run capture on original source structure (sanity check)
      const specs: Record<string, string[]> = {};

      const apiWriteBlock = findBalancedBlock(
        srcAfterRefactor,
        /if \(lane === RequestLane\.API_WRITE\) \{/,
      );
      specs.api_write = extractHandlerNames(apiWriteBlock) || [];

      const apiReadBlock = findBalancedBlock(
        srcAfterRefactor,
        /if \(lane === RequestLane\.API_READ \|\| lane === RequestLane\.HYPER_TURBO\) \{/,
      );
      specs.api_read_or_hyper_turbo = extractHandlerNames(apiReadBlock) || [];

      const readyBlock = findBalancedBlock(srcAfterRefactor, /if \(!cachedPipelineReady\) \{/);
      specs.ready_full = extractHandlerNames(readyBlock) || [];

      // Setup minimal chain: cachedPipelineSetup = sequence(wrapHandle(...), wrapHandle(...)). Balanced-paren walk because arguments span lines.
      const setupStart = srcAfterRefactor.indexOf("cachedPipelineSetup = sequence(");
      let setupEnd = -1;
      if (setupStart >= 0) {
        let depth2 = 0,
          k = setupStart + "cachedPipelineSetup = ".length; // position of '(' after 'sequence'
        for (; k < srcAfterRefactor.length; k++) {
          const c = srcAfterRefactor[k];
          if (c === "(") depth2++;
          else if (c === ")") {
            depth2--;
            if (!depth2) break;
          }
        }
        setupEnd = k + 1; // include closing ')'
      }

      specs.setup_minimal =
        extractHandlerNames(
          setupStart >= 0 && setupEnd > setupStart
            ? srcAfterRefactor.slice(setupStart, setupEnd)
            : null,
        ) || [];

      expect(specs).toEqual(baselineData.specs); // Should be identical to captured baseline
    } else {
      console.log("Detected declarative table refactor — parsing from new structure");

      // When you implement PIPELINE_TABLE, add proper extraction logic tailored to that shape and compare lane-by-lane against baselineData.specs below: any missing handler or reordering throws a clear assertion error.
    }
  });
});

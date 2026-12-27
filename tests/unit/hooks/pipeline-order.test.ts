/**
 * @file tests/unit/hooks/pipeline-order.test.ts
 * @description Snapshot guard for middleware execution order per lane in `src/hooks.server.ts`.
 *
 * The order lives in one place: the declarative `PIPELINE_TABLE` (lane -> ordered
 * rows). This test parses that table out of the source and compares it with the
 * recorded baseline, so adding a handler is a one-row change and any reordering
 * or accidental drop fails here.
 */

import { describe, it, expect, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { handle } from "@src/hooks.server";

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

  /**
   * Parse the effective execution order per lane from the source.
   * Primary path: the declarative PIPELINE_TABLE (single source of order).
   * Fallback (pre-table shape): the inline `wrapHandle(...)` chains.
   */
  function parseSpecs(src: string): Record<string, string[]> {
    const tableBlock = findBalancedBlock(src, /const PIPELINE_TABLE = \{/);
    const lanes = ["api_write", "api_read_or_hyper_turbo", "ready_full", "setup_minimal"];
    const specs: Record<string, string[]> = {};

    for (const lane of lanes) {
      if (tableBlock) {
        const laneRe = new RegExp("^  " + lane + ": \\[([\\s\\S]*?)^  \\],", "m");
        const match = laneRe.exec(tableBlock);
        specs[lane] = match ? Array.from(match[1].matchAll(/\["([^"]+)"/g), (m) => m[1]!) : [];
      } else {
        specs[lane] = [];
      }
    }
    if (tableBlock) return specs;

    // Inline-chain fallback: anchors match the pre-refactor structure.
    specs.api_write =
      extractHandlerNames(findBalancedBlock(src, /if \(lane === RequestLane\.API_WRITE\) \{/)) ||
      [];
    specs.api_read_or_hyper_turbo =
      extractHandlerNames(
        findBalancedBlock(
          src,
          /if \(lane === RequestLane\.API_READ \|\| lane === RequestLane\.HYPER_TURBO\) \{/,
        ),
      ) || [];
    specs.ready_full =
      extractHandlerNames(findBalancedBlock(src, /if \(!cachedPipelineReady\) \{/)) || [];

    const setupStart = src.indexOf("cachedPipelineSetup = sequence(");
    let setupEnd = -1;
    if (setupStart >= 0) {
      let depth2 = 0,
        k = setupStart + "cachedPipelineSetup = ".length;
      for (; k < src.length; k++) {
        const c = src[k];
        if (c === "(") depth2++;
        else if (c === ")") {
          depth2--;
          if (!depth2) break;
        }
      }
      setupEnd = k + 1;
    }
    specs.setup_minimal =
      extractHandlerNames(
        setupStart >= 0 && setupEnd > setupStart ? src.slice(setupStart, setupEnd) : null,
      ) || [];
    return specs;
  }

  it("captures the effective execution order per lane", async () => {
    const source = await fs.readFile(HOOKS_SERVER_PATH, "utf8");
    const specs = parseSpecs(source);

    // Sanity: every lane resolves; if this fails the table/parser drifted apart.
    expect(specs.api_write.length).toBeGreaterThan(5);
    expect(specs.api_read_or_hyper_turbo.length).toBeGreaterThan(5);
    expect(specs.ready_full.length).toBeGreaterThanOrEqual(8);
    expect(specs.setup_minimal.length).toBe(2);

    if (process.env.UPDATE_SNAPSHOTS === "1") {
      await fs.mkdir(SNAPSHOT_DIR, { recursive: true });
      await fs.writeFile(BASELINE_FILE, `${JSON.stringify({ specs }, null, 2)}\n`);
    }
  });

  it("keeps the recorded order in PIPELINE_TABLE unchanged", async () => {
    const baselineData = JSON.parse(await fs.readFile(BASELINE_FILE, "utf8"));
    const source = await fs.readFile(HOOKS_SERVER_PATH, "utf8");
    expect(parseSpecs(source)).toEqual(baselineData.specs);
  });
});

const MINIMAL_HEALTH_KEYS = ["overallStatus", "ready", "status"];

async function callHandle(path: string, init?: RequestInit): Promise<Response> {
  const url = new URL(`http://localhost${path}`);
  const request = new Request(url, init);
  const event = {
    url,
    request,
    locals: {},
    params: {},
    route: { id: "/health" },
    cookies: {
      get: vi.fn(),
      getAll: vi.fn(() => []),
      set: vi.fn(),
      delete: vi.fn(),
      serialize: vi.fn(),
    },
    fetch: vi.fn(),
    getClientAddress: () => "127.0.0.1",
    isDataRequest: false,
    isSubRequest: false,
    platform: undefined,
    setHeaders: vi.fn(),
  };
  const resolve = vi.fn();
  return (await handle({ event: event as never, resolve: resolve as never })) as Response;
}

describe("hooks.server health fast path", () => {
  it("GET /health returns only the minimal liveness payload", async () => {
    const res = await callHandle("/health");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("x-svelty-lane")).toBe("HEALTH");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(MINIMAL_HEALTH_KEYS);
    expect(["healthy", "unhealthy"]).toContain(body.status);
    expect(typeof body.overallStatus).toBe("string");
    expect(typeof body.ready).toBe("boolean");
    expect(body).not.toHaveProperty("database");
    expect(body).not.toHaveProperty("uptime");
    expect(body).not.toHaveProperty("lanes");
    expect(body).not.toHaveProperty("timestamp");
  });

  it("health aliases stay minimal without a diagnostics query flag", async () => {
    for (const healthPath of ["/api/system/health", "/readyz"]) {
      const res = await callHandle(healthPath);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(MINIMAL_HEALTH_KEYS);
      expect(res.headers.get("x-svelty-lane")).toBe("HEALTH");
    }
  });

  it("classifies anonymous analytics/telemetry as low priority (never /api/search)", async () => {
    const source = await fs.readFile(HOOKS_SERVER_PATH, "utf8");
    expect(source).toContain(
      'pathname.startsWith("/api/analytics") || pathname.startsWith("/api/telemetry")',
    );
    expect(source).not.toContain('pathname.startsWith("/api/search")');
  });
});

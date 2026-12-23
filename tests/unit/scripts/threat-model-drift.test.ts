/**
 * @file tests/unit/scripts/threat-model-drift.test.ts
 * @description Unit tests for the threat-model drift gate and its CLI:
 * glob matching, fingerprint determinism, drift/missing-model/uncovered/stale
 * detection, argument parsing (a typo must exit 2 rather than silently default
 * to `--check`), the `--update` write-path guard, and the
 * `--update` → `--check` round-trip through the real CLI.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCliArgs } from "../../../scripts/security/check-threat-model-drift";
import {
  computeFingerprint,
  evaluateManifest,
  isStale,
  matchGlob,
  parseManifest,
  resolveSurfaceFiles,
  type Manifest,
  type ThreatSurface,
} from "../../../scripts/security/threat-model-lib";
import {
  cleanupPolicyTempWorkspaces,
  createPolicyTempWorkspace,
  POLICY_REPO_ROOT,
  writePolicyFixture,
} from "./scripts-policy-test-fixtures";

const SCRIPT = resolve(POLICY_REPO_ROOT, "scripts/security/check-threat-model-drift.ts");
const MODEL = "docs/reference/security/threat-models/test-surface.mdx";
const PLACEHOLDER = "0".repeat(64);

// `tests/unit/setup.ts` stubs `node:child_process`; the CLI contracts need the
// real module under Bun, so load the actual implementation once for the suite.
const { spawnSync: realSpawnSync } =
  await vi.importActual<typeof import("node:child_process")>("node:child_process");

function runCli(cwd: string, ...args: string[]) {
  return realSpawnSync(process.env.BUN_BINARY ?? "bun", [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
  });
}

function makeRoot(): string {
  return createPolicyTempWorkspace("threat-model-");
}

const write = writePolicyFixture;

function writeModel(root: string): void {
  write(root, MODEL, "# Test surface\n");
}

function buildSurface(root: string, overrides: Partial<ThreatSurface> = {}): ThreatSurface {
  const paths = overrides.paths ?? ["src/routes/**"];
  const files = resolveSurfaceFiles({ paths }, root);
  const fingerprint = computeFingerprint(
    files.map((path) => ({ path, content: readFileSync(resolve(root, path), "utf8") })),
  );

  return {
    id: "test-surface",
    description: "unit-test surface",
    paths,
    model: MODEL,
    reviewed_at: "2026-11-05",
    fingerprint,
    ...overrides,
  };
}

function manifestOf(surface: ThreatSurface): Manifest {
  return { version: 1, surfaces: [surface] };
}

afterEach(() => {
  cleanupPolicyTempWorkspaces();
});

describe("glob matching", () => {
  it("matches ** across segments, * inside one segment and exact paths", () => {
    expect(matchGlob("src/routes/**/+server.ts", "src/routes/api/deep/x/+server.ts")).toBe(true);
    expect(matchGlob("src/routes/**/+server.ts", "src/routes/+server.ts")).toBe(true);
    expect(matchGlob("src/routes/*/+server.ts", "src/routes/api/+server.ts")).toBe(true);
    expect(matchGlob("src/routes/*/+server.ts", "src/routes/api/deep/+server.ts")).toBe(false);
    expect(matchGlob("src/hooks.server.ts", "src/hooks.server.ts")).toBe(true);
    expect(matchGlob("src/hooks.server.ts", "src/hooks.server.tsx")).toBe(false);
  });

  it("treats route-group parentheses literally", () => {
    expect(matchGlob("src/routes/(app)/**", "src/routes/(app)/config/+page.server.ts")).toBe(true);
    expect(matchGlob("src/routes/(app)/**", "src/routes/app/config/+page.server.ts")).toBe(false);
  });
});

describe("surface resolution", () => {
  it("returns sorted, deduplicated files for overlapping patterns", () => {
    const root = makeRoot();
    write(root, "src/routes/api/b/+server.ts", "b");
    write(root, "src/routes/api/a/+server.ts", "a");
    write(root, "src/routes/api/notes.md", "notes");

    const files = resolveSurfaceFiles(
      { paths: ["src/routes/api/**", "src/routes/**/+server.ts"] },
      root,
    );

    expect(files).toEqual([
      "src/routes/api/a/+server.ts",
      "src/routes/api/b/+server.ts",
      "src/routes/api/notes.md",
    ]);
  });
});

describe("computeFingerprint", () => {
  it("is stable across input ordering", () => {
    const first = computeFingerprint([
      { path: "b.ts", content: "two" },
      { path: "a.ts", content: "one" },
    ]);
    const second = computeFingerprint([
      { path: "a.ts", content: "one" },
      { path: "b.ts", content: "two" },
    ]);

    expect(first).toBe(second);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes when one byte changes", () => {
    const before = computeFingerprint([{ path: "a.ts", content: "one" }]);
    const after = computeFingerprint([{ path: "a.ts", content: "onE" }]);

    expect(before).not.toBe(after);
  });
});

describe("evaluateManifest", () => {
  it("reports drift only after a matched file changes", () => {
    const root = makeRoot();
    writeModel(root);
    write(root, "src/routes/api/a/+server.ts", "export const GET = () => 1;\n");
    const manifest = manifestOf(buildSurface(root));

    expect(evaluateManifest(manifest, root, "2026-11-05").drifted).toEqual([]);

    write(root, "src/routes/api/a/+server.ts", "export const GET = () => 2;\n");
    expect(evaluateManifest(manifest, root, "2026-11-05").drifted).toEqual(["test-surface"]);
  });

  it("reports a missing model file", () => {
    const root = makeRoot();
    write(root, "src/routes/api/a/+server.ts", "export const GET = () => 1;\n");
    const manifest = manifestOf(buildSurface(root));

    expect(evaluateManifest(manifest, root, "2026-11-05").missingModels).toEqual(["test-surface"]);
  });

  it("reports server routes no surface matches", () => {
    const root = makeRoot();
    writeModel(root);
    write(root, "src/routes/api/a/+server.ts", "export const GET = () => 1;\n");
    const manifest = manifestOf(buildSurface(root, { paths: ["src/routes/api/**"] }));

    write(root, "src/routes/orphan/+server.ts", "export const GET = () => 1;\n");
    const evaluation = evaluateManifest(manifest, root, "2026-11-05");

    expect(evaluation.uncovered).toEqual(["src/routes/orphan/+server.ts"]);
    expect(evaluation.coverage).toEqual({ covered: 1, total: 2, percent: 50 });
  });

  it("flags reviews older than the surface interval", () => {
    const root = makeRoot();
    writeModel(root);
    write(root, "src/routes/api/a/+server.ts", "export const GET = () => 1;\n");
    const surface = buildSurface(root, {
      reviewed_at: "2026-01-01",
      review_interval_days: 30,
    });
    const manifest = manifestOf(surface);

    expect(evaluateManifest(manifest, root, "2026-03-01").stale).toEqual(["test-surface"]);
    expect(
      evaluateManifest(manifestOf({ ...surface, review_interval_days: 365 }), root, "2026-03-01")
        .stale,
    ).toEqual([]);
  });

  it("flags reviews older than 12 months when no interval is set", () => {
    const root = makeRoot();
    writeModel(root);
    write(root, "src/routes/api/a/+server.ts", "export const GET = () => 1;\n");
    const manifest = manifestOf(buildSurface(root, { reviewed_at: "2024-01-01" }));

    expect(evaluateManifest(manifest, root, "2026-11-05").stale).toEqual(["test-surface"]);
    expect(isStale("2025-11-05", "2026-11-05")).toBe(false);
    expect(isStale("2025-11-04", "2026-11-05")).toBe(true);
  });

  it("separates critical-path drift from supporting-only drift", () => {
    const root = makeRoot();
    writeModel(root);
    write(root, "src/routes/api/a/+server.ts", "export const GET = () => 1;\n");
    write(root, "src/routes/api/b/+server.ts", "export const GET = () => 1;\n");
    const surface = buildSurface(root, {
      paths: ["src/routes/api/**"],
      critical_paths: ["src/routes/api/a/+server.ts"],
    });
    surface.critical_fingerprint = computeFingerprint([
      {
        path: "src/routes/api/a/+server.ts",
        content: readFileSync(resolve(root, "src/routes/api/a/+server.ts"), "utf8"),
      },
    ]);
    const manifest = manifestOf(surface);

    write(root, "src/routes/api/b/+server.ts", "export const GET = () => 2;\n");
    let evaluation = evaluateManifest(manifest, root, "2026-11-05");
    expect(evaluation.drifted).toEqual([]);
    expect(evaluation.criticalDrift).toEqual([]);
    expect(evaluation.supportingDrift).toEqual(["test-surface"]);

    write(root, "src/routes/api/a/+server.ts", "export const GET = () => 2;\n");
    evaluation = evaluateManifest(manifest, root, "2026-11-05");
    expect(evaluation.criticalDrift).toEqual(["test-surface"]);
    expect(evaluation.drifted).toEqual(["test-surface"]);
  });

  it("rejects related_surfaces that are not declared", () => {
    const root = makeRoot();
    writeModel(root);
    write(root, "src/routes/api/a/+server.ts", "export const GET = () => 1;\n");
    const surface = buildSurface(root, { related_surfaces: ["missing-surface"] });

    expect(() => parseManifest(manifestOf(surface))).toThrow(/related_surfaces/);
  });
});

describe("argument parsing", () => {
  it("defaults to --check with no JSON", () => {
    expect(parseCliArgs([])).toEqual({
      mode: "check",
      json: false,
      date: undefined,
      help: false,
    });
  });

  it("accepts --update with a date and --json", () => {
    expect(parseCliArgs(["--update", "--date", "2026-11-05", "--json"])).toEqual({
      mode: "update",
      json: true,
      date: "2026-11-05",
      help: false,
    });
  });

  it("accepts the --date=value form", () => {
    expect(parseCliArgs(["--date=2026-11-05"]).date).toBe("2026-11-05");
  });

  it("rejects --check together with --update", () => {
    expect(() => parseCliArgs(["--check", "--update"])).toThrow(/mutually exclusive/);
  });

  it("rejects a misspelled mode instead of defaulting to --check", () => {
    expect(() => parseCliArgs(["--udpate"])).toThrow(/Unknown argument: --udpate/);
  });

  it("rejects a malformed or missing --date", () => {
    expect(() => parseCliArgs(["--date", "05-11-2026"])).toThrow(/Invalid --date/);
    expect(() => parseCliArgs(["--date"])).toThrow(/requires a YYYY-MM-DD value/);
  });

  it("reports --help without throwing", () => {
    expect(parseCliArgs(["--help"]).help).toBe(true);
    expect(parseCliArgs(["-h"]).help).toBe(true);
  });
});

describe("CLI round-trip", () => {
  it("--update recomputes fingerprints so --check passes", () => {
    const root = makeRoot();
    write(root, "src/routes/api/ping/+server.ts", "export const GET = () => 'pong';\n");
    write(root, "src/routes/api/notes.md", "supporting notes\n");
    write(root, "docs/reference/security/threat-models/test-surface.mdx", "# Test surface\n");

    const placeholder: Manifest = {
      version: 1,
      surfaces: [
        {
          id: "test-surface",
          description: "unit-test surface",
          paths: ["src/routes/api/**"],
          critical_paths: ["src/routes/api/ping/+server.ts"],
          model: MODEL,
          reviewed_at: "2020-01-01",
          fingerprint: "0".repeat(64),
        },
      ],
    };
    write(root, "scripts/security/threat-model.json", JSON.stringify(placeholder, null, 2));

    const update = runCli(root, "--update", "--date", "2026-11-05");
    expect(update.error).toBeUndefined();
    expect(update.status, update.stderr).toBe(0);

    const updated = parseManifest(
      JSON.parse(readFileSync(resolve(root, "scripts/security/threat-model.json"), "utf8")),
    );
    expect(updated.surfaces[0].reviewed_at).toBe("2026-11-05");
    expect(updated.surfaces[0].fingerprint).not.toBe("0".repeat(64));
    expect(updated.surfaces[0].critical_fingerprint).toMatch(/^[a-f0-9]{64}$/);

    const check = runCli(root, "--check");
    expect(check.error).toBeUndefined();
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout).toContain("Coverage: 1/1 route server files (100.0%)");

    write(root, "src/routes/api/notes.md", "changed supporting notes\n");
    const supporting = runCli(root, "--check");
    expect(supporting.status, supporting.stderr).toBe(0);
    expect(supporting.stderr).toContain("Supporting-only changes");

    write(root, "src/routes/api/ping/+server.ts", "export const GET = () => 'changed';\n");
    const drifted = runCli(root, "--check");
    expect(drifted.status).toBe(1);
    expect(drifted.stdout).toContain("critical drift");
  }, 30_000);

  it("--check exits 2 on an unreadable manifest", () => {
    const root = makeRoot();
    write(root, "scripts/security/threat-model.json", "{ not json");

    const result = runCli(root, "--check");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Invalid JSON");
  }, 30_000);
});

describe("--update safety", () => {
  it("refuses to write when a surface matches no files", () => {
    const root = makeRoot();
    const manifest = {
      version: 1,
      surfaces: [
        {
          id: "empty-surface",
          description: "matches nothing",
          paths: ["src/routes/missing/**"],
          model: "docs/reference/security/threat-models/empty-surface.mdx",
          reviewed_at: "2026-11-05",
          fingerprint: PLACEHOLDER,
        },
      ],
    };
    write(root, "scripts/security/threat-model.json", JSON.stringify(manifest, null, 2));

    const result = runCli(root, "--update");

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain("match no files");

    const onDisk = JSON.parse(
      readFileSync(resolve(root, "scripts/security/threat-model.json"), "utf8"),
    ) as { surfaces: Array<{ fingerprint: string }> };
    expect(onDisk.surfaces[0].fingerprint).toBe(PLACEHOLDER);
  }, 30_000);
});

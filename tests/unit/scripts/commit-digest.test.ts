/**
 * @file tests/unit/scripts/commit-digest.test.ts
 * @description Commit-digest verdict engine (card t_6039eaff): every patch must
 * resolve to exactly one of PORT / RULE / NOT-APPLICABLE / UNPROVEN, backed by
 * file:line evidence or an explicit zero-hit probe list. The phrase
 * "no identifier — judgement needed" must never be an output.
 */

import { describe, expect, it } from "vitest";
import {
  buildIndex,
  classifyPatch,
  parsePatch,
  type TreeFile,
  type VerdictKind,
} from "../../../scripts/review/commit-digest";

const TREE: TreeFile[] = [
  {
    path: "databases/core/sql-wire-stream.ts",
    content: "export function projectListRow() {}\n// advisories are tracked here\n",
  },
  {
    path: "hooks/handle-authorization.ts",
    content: "export function authorize() {}\n",
  },
];

const index = buildIndex(TREE);
const ALLOWED: VerdictKind[] = ["PORT", "RULE", "NOT-APPLICABLE", "UNPROVEN"];

function patch(diffPath: string, added: readonly string[]): string {
  return [
    `diff --git a/${diffPath} b/${diffPath}`,
    `--- a/${diffPath}`,
    `+++ b/${diffPath}`,
    "@@ -0,0 +1,3 @@",
    ...added.map((line) => `+${line}`),
  ].join("\n");
}

describe("parsePatch", () => {
  it("extracts changed file basenames, declarations and distinctive strings", () => {
    const parsed = parsePatch(
      patch("packages/core/sql-wire-stream.ts", [
        "export function projectListRow() { return 1; }",
        'const reason = "advisories";',
      ]),
    );
    expect(parsed.changedFiles).toContain("sql-wire-stream.ts");
    expect(parsed.symbols).toContain("projectListRow");
    expect(parsed.concepts).toContain("advisories");
  });
});

describe("classifyPatch verdicts", () => {
  it("PORT when a changed file or symbol exists in our tree (with file:line evidence)", () => {
    const verdict = classifyPatch(
      "competitor-1",
      patch("packages/core/sql-wire-stream.ts", ["export function projectListRow() { return 1; }"]),
      index,
      "dedupe key fix",
    );
    expect(verdict.verdict).toBe("PORT");
    expect(verdict.reason).toContain("sql-wire-stream.ts");
    expect(verdict.probes.some((probe) => probe.hits.length > 0)).toBe(true);
  });

  it("PORT when only a symbol matches (no shared file name)", () => {
    const verdict = classifyPatch(
      "competitor-1b",
      patch("packages/other/thing.ts", ["export function authorize() {}"]),
      index,
    );
    expect(verdict.verdict).toBe("PORT");
    expect(verdict.reason).toContain("authorize");
  });

  it("RULE when no file/symbol matches but a concept token appears", () => {
    const verdict = classifyPatch(
      "competitor-2",
      patch("packages/other/thing.ts", ['const note = "advisories";']),
      index,
    );
    expect(verdict.verdict).toBe("RULE");
    expect(verdict.reason).toContain("advisories");
  });

  it("NOT-APPLICABLE with an explicit zero-hit probe list when nothing matches", () => {
    const verdict = classifyPatch(
      "competitor-3",
      patch("packages/cloudflare/src/index.ts", [
        'const workerdConfig = "cloudflare-vite-plugin";',
      ]),
      index,
    );
    expect(verdict.verdict).toBe("NOT-APPLICABLE");
    expect(verdict.probes.length).toBeGreaterThan(0);
    expect(verdict.probes.every((probe) => probe.hits.length === 0)).toBe(true);
    expect(verdict.reason).toContain("zero hits");
  });

  it("UNPROVEN when the patch yields no probe tokens", () => {
    const verdict = classifyPatch("competitor-4", "", index);
    expect(verdict.verdict).toBe("UNPROVEN");
    expect(verdict.probes).toHaveLength(0);
  });

  it("never emits the banned outcome phrase and always returns an allowed verdict", () => {
    const samples = [
      patch("packages/core/sql-wire-stream.ts", ["export function projectListRow() {}"]),
      patch("packages/other/thing.ts", ['const note = "advisories";']),
      patch("packages/cloudflare/src/index.ts", [
        'const workerdConfig = "cloudflare-vite-plugin";',
      ]),
      "",
    ];
    for (const [i, sample] of samples.entries()) {
      const verdict = classifyPatch(`sample-${i}`, sample, index);
      expect(ALLOWED).toContain(verdict.verdict);
      const rendered = JSON.stringify(verdict).toLowerCase();
      expect(rendered).not.toContain("judgement needed");
      expect(rendered).not.toContain("no identifier");
    }
  });
});

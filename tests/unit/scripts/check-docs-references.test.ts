/**
 * @file tests/unit/scripts/check-docs-references.test.ts
 * @description Pins the inline code path checker for contributor-facing docs.
 *
 * Every case builds an isolated temp root with only the files it needs, so the
 * suite never reads the live docs tree. The assertions cover candidate
 * detection, normalization, fenced-block skipping, strictness, and existence
 * fallbacks.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findBrokenDocReferences,
  type DocReferenceIssue,
} from "../../../scripts/check/check-docs-references";

const tempRoots: string[] = [];

function createRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "docs-refs-"));
  tempRoots.push(root);
  return root;
}

function writeFixture(root: string, relativePath: string, content: string): void {
  const absolutePath = join(root, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, "utf8");
}

function find(
  root: string,
  files: string[],
  options: { strict?: boolean } = {},
): DocReferenceIssue[] {
  return findBrokenDocReferences({ root, files, ...options });
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe("findBrokenDocReferences", () => {
  it("accepts a valid src path", () => {
    const root = createRoot();
    writeFixture(root, "src/hooks/handle-authentication.ts", "export {};\n");
    writeFixture(root, "docs/guides/valid.mdx", "See `src/hooks/handle-authentication.ts`.\n");

    expect(find(root, ["docs/guides/valid.mdx"])).toEqual([]);
  });

  it("reports a broken strict reference under docs/contributing with its line", () => {
    const root = createRoot();
    writeFixture(
      root,
      "docs/contributing/broken.mdx",
      "# Guide\n\nRun `src/hooks/missing-authentication.ts`.\n",
    );

    expect(find(root, ["docs/contributing/broken.mdx"])).toEqual([
      {
        file: "docs/contributing/broken.mdx",
        line: 3,
        path: "src/hooks/missing-authentication.ts",
        strict: true,
        reason: expect.any(String),
      },
    ]);
  });

  it("keeps broken references outside strict docs as warnings", () => {
    const root = createRoot();
    writeFixture(root, "docs/guides/non-strict.mdx", "See `scripts/missing-runner.ts`.\n");

    const issues = find(root, ["docs/guides/non-strict.mdx"]);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      file: "docs/guides/non-strict.mdx",
      line: 1,
      path: "scripts/missing-runner.ts",
      strict: false,
    });
  });

  it("ignores inline code inside fenced blocks", () => {
    const root = createRoot();
    writeFixture(
      root,
      "docs/guides/fenced.mdx",
      [
        "```ts",
        "const path = `src/hooks/missing-in-fence.ts`;",
        "~~~",
        "```",
        "",
        "~~~",
        "`scripts/missing-in-tilde-fence.ts`",
        "~~~",
        "",
        "Outside: `src/hooks/also-missing.ts`",
        "",
      ].join("\n"),
    );

    const issues = find(root, ["docs/guides/fenced.mdx"]);

    expect(issues.map((issue) => issue.path)).toEqual(["src/hooks/also-missing.ts"]);
    expect(issues[0]?.line).toBe(10);
  });

  it("strips command arguments before resolving the script", () => {
    const root = createRoot();
    writeFixture(root, "scripts/runs/run-integration.ts", "export {};\n");
    writeFixture(
      root,
      "docs/guides/command.mdx",
      "Run `scripts/runs/run-integration.ts --no-build` now.\n",
    );

    expect(find(root, ["docs/guides/command.mdx"])).toEqual([]);
  });

  it("skips placeholders, globs, examples, and config paths", () => {
    const root = createRoot();
    writeFixture(
      root,
      "docs/guides/placeholders.mdx",
      [
        "`src/**/*.ts`",
        "`src/<name>.ts`",
        "`src/{feature}/index.ts`",
        "`config/private.ts`",
        "`src/plugins/my-plugin/index.ts`",
        "`src/widgets/marketplace/index.ts`",
        "",
      ].join("\n"),
    );

    expect(find(root, ["docs/guides/placeholders.mdx"])).toEqual([]);
  });

  it("skips the generated typegen output path", () => {
    const root = createRoot();
    writeFixture(
      root,
      "docs/guides/generated-types.mdx",
      "`src/types/sveltycms-types.ts` is written by bun run typegen and never committed.\n",
    );

    expect(find(root, ["docs/guides/generated-types.mdx"])).toEqual([]);
  });

  it("does NOT ignore unrelated missing src types references (pattern is exact)", () => {
    const root = createRoot();
    writeFixture(
      root,
      "docs/guides/types-notes.mdx",
      ["See `src/types/sveltycms-types-extra.ts` and `src/types/missing-entry-types.ts`.", ""].join(
        "\n",
      ),
    );

    const issues = find(root, ["docs/guides/types-notes.mdx"]);

    expect(issues.map((issue) => issue.path)).toEqual([
      "src/types/sveltycms-types-extra.ts",
      "src/types/missing-entry-types.ts",
    ]);
  });

  it("accepts .mdx and .md fallbacks for docs references", () => {
    const root = createRoot();
    writeFixture(root, "docs/foo.mdx", "# Foo\n");
    writeFixture(root, "docs/bar.md", "# Bar\n");
    writeFixture(root, "docs/guides/doc-fallbacks.mdx", "`docs/foo` and `docs/bar`.\n");

    expect(find(root, ["docs/guides/doc-fallbacks.mdx"])).toEqual([]);
  });

  it("does not apply extension fallbacks to route fragments", () => {
    const root = createRoot();
    writeFixture(root, "docs/routes/+page.svelte.mdx", "not a real route\n");
    writeFixture(root, "docs/guides/route-fragment.mdx", "`docs/routes/+page.svelte`\n");

    expect(find(root, ["docs/guides/route-fragment.mdx"])).toHaveLength(1);
  });

  it("strips a :line suffix before resolving", () => {
    const root = createRoot();
    writeFixture(root, "src/utils/date.ts", "export {};\n");
    writeFixture(
      root,
      "docs/guides/line-suffix.mdx",
      "`src/utils/date.ts:42` and `src/utils/date.ts:42-50`.\n",
    );

    expect(find(root, ["docs/guides/line-suffix.mdx"])).toEqual([]);
  });

  it("normalizes backslashes and trailing punctuation", () => {
    const root = createRoot();
    writeFixture(root, "src/utils/path.ts", "export {};\n");
    writeFixture(root, "docs/guides/normalize.mdx", "`src\\utils\\path.ts.`\n");

    expect(find(root, ["docs/guides/normalize.mdx"])).toEqual([]);
  });

  it("checks root files but ignores non-candidates", () => {
    const root = createRoot();
    writeFixture(root, "package.json", "{}\n");
    writeFixture(root, "docs/guides/root-files.mdx", "`package.json` and `missing.json`.\n");

    expect(find(root, ["docs/guides/root-files.mdx"])).toEqual([]);
  });

  it("forces every issue strict when strict mode is enabled", () => {
    const root = createRoot();
    writeFixture(root, "docs/guides/forced.mdx", "`src/missing/forced.ts`\n");

    const advisory = find(root, ["docs/guides/forced.mdx"]);
    const forced = find(root, ["docs/guides/forced.mdx"], { strict: true });

    expect(advisory[0]?.strict).toBe(false);
    expect(forced[0]?.strict).toBe(true);
  });

  it("applies the documented strict-file set", () => {
    const root = createRoot();
    const content = "`src/missing/file.ts`\n";
    writeFixture(root, "docs/development/index.mdx", content);
    writeFixture(root, "README.md", content);
    writeFixture(root, "AGENTS.md", content);
    writeFixture(root, "docs/development/other.mdx", content);

    const strictByFile = new Map(
      find(root, [
        "docs/development/index.mdx",
        "README.md",
        "AGENTS.md",
        "docs/development/other.mdx",
      ]).map((issue) => [issue.file, issue.strict]),
    );

    expect(strictByFile.get("docs/development/index.mdx")).toBe(true);
    expect(strictByFile.get("README.md")).toBe(true);
    expect(strictByFile.get("AGENTS.md")).toBe(false);
    expect(strictByFile.get("docs/development/other.mdx")).toBe(false);
  });

  it("defaults to docs/**/*.mdx plus the root contributor files", () => {
    const root = createRoot();
    const content = "`src/missing/default.ts`\n";
    writeFixture(root, "docs/root.mdx", content);
    writeFixture(root, "docs/nested/deep.mdx", content);
    writeFixture(root, "docs/ignored.txt", content);
    writeFixture(root, "docs/ignored.md", content);
    writeFixture(root, "README.md", content);
    writeFixture(root, "AGENTS.md", content);

    const files = findBrokenDocReferences({ root }).map((issue) => issue.file);

    expect(files.sort()).toEqual([
      "AGENTS.md",
      "README.md",
      "docs/nested/deep.mdx",
      "docs/root.mdx",
    ]);
  });

  it("skips generated benchmark ledgers (historical records)", () => {
    const root = createRoot();
    writeFixture(root, "docs/project/benchmarks/benchmark_sqlite.mdx", "`src/missing/bench.ts`\n");

    const issues = findBrokenDocReferences({ root });

    expect(issues).toHaveLength(0);
  });
});

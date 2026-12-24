/**
 * @file tests/unit/scripts/source-map.test.ts
 * @description Unit coverage for the generated source map reference and CLI helpers.
 *
 * ### Features:
 * - Header parsing for TS block comments and Svelte HTML comments
 * - Feature extraction stops at tags and headings
 * - Search scoring, AND semantics, area filters, and limits
 * - MDX rendering with table-cell escaping
 * - Route URL derivation and APP_ROUTE_COVERAGE attachment
 * - API permission summaries and generated-doc drift detection
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkGenerated,
  collectRouteEntries,
  deriveRoutePattern,
  generateAll,
  lookupRouteTests,
  parseSourceHeader,
  renderSourceMapAreaMdx,
  routeCoverageKey,
  routeGroup,
  searchSourceEntries,
  summarizePermission,
  type SourceEntry,
} from "../../../scripts/dev/source-map";
import {
  cleanupPolicyTempWorkspaces,
  createPolicyTempWorkspace,
  writePolicyFixture,
} from "./scripts-policy-test-fixtures";

const createTempDir = (): string => createPolicyTempWorkspace("svelty-source-map-");

function writeFixture(root: string, relativePath: string): void {
  writePolicyFixture(root, relativePath, "");
}

afterEach(() => {
  cleanupPolicyTempWorkspaces();
});

describe("parseSourceHeader", () => {
  it("parses a TS header with a multi-line description and feature bullets", () => {
    const source = `/**
 * @file src/utils/example.ts
 * @description First line of the description.
 * Continuation that is intentionally ignored.
 *
 * ### Features:
 * - Alpha capability
 * - Beta capability
 */
export const value = 1;
`;
    const entry = parseSourceHeader(source, "src/utils/example.ts");

    expect(entry).toMatchObject({
      file: "src/utils/example.ts",
      area: "utils",
      description: "First line of the description.",
      features: ["Alpha capability", "Beta capability"],
      kind: "ts",
    });
  });

  it("parses a Svelte header with @component, @example, and features", () => {
    const source = `<!--
@file src/components/example.svelte
@component
**Example widget**
@description Renders the example widget.
@example
<Example />
### Features:
- Keyboard accessible
- Theme aware
-->
<script lang="ts"></script>
`;
    const entry = parseSourceHeader(source, "src/components/example.svelte");

    expect(entry).toMatchObject({
      file: "src/components/example.svelte",
      area: "components",
      description: "Renders the example widget.",
      features: ["Keyboard accessible", "Theme aware"],
      kind: "svelte",
    });
  });

  it("uses the @component title when @description is absent", () => {
    const source = `<!--
@file src/components/audit/audit-history.svelte
@component AuditHistory – Displays chained audit logs with verification UI
@features
- Filtered audit log list
- Visual chain indicator
-->
<script lang="ts"></script>
`;
    const entry = parseSourceHeader(source, "src/components/audit/audit-history.svelte");

    expect(entry?.description).toBe(
      "AuditHistory – Displays chained audit logs with verification UI",
    );
    expect(entry?.features).toEqual(["Filtered audit log list", "Visual chain indicator"]);
  });

  it("returns null when the header has no @file tag", () => {
    const source = `/**
 * @description A header without the mandatory file tag.
 * Features:
 * - One
 */
export const value = 1;
`;

    expect(parseSourceHeader(source, "src/utils/missing.ts")).toBeNull();
  });

  it("reads a description placed on the same line as @description", () => {
    const source = `/**
 * @file src/services/media.ts
 * @description Handles media uploads.
 */
export const service = true;
`;
    const entry = parseSourceHeader(source, "src/services/media.ts");

    expect(entry?.description).toBe("Handles media uploads.");
  });

  it("stops feature extraction at a new tag or heading", () => {
    const source = `/**
 * @file src/utils/steps.ts
 * @description Stops feature collection.
 * Features:
 * - Kept one
 * - Kept two
 * @see docs/reference/example.mdx
 * - Dropped after tag
 *
 * ### Security
 * - Dropped after heading
 */
export const value = 1;
`;
    const entry = parseSourceHeader(source, "src/utils/steps.ts");

    expect(entry?.features).toEqual(["Kept one", "Kept two"]);
  });
});

describe("searchSourceEntries", () => {
  const entries: SourceEntry[] = [
    {
      file: "src/routes/api/[...path]/handlers/media.ts",
      area: "routes",
      description: "Media upload and sharing endpoints.",
      features: ["Multipart upload", "TAR.GZ download"],
      kind: "ts",
    },
    {
      file: "src/services/media/storage.ts",
      area: "services",
      description: "Object storage adapter.",
      features: ["S3 upload"],
      kind: "ts",
    },
    {
      file: "src/utils/date.ts",
      area: "utils",
      description: "Date helpers.",
      features: ["Locale formatting"],
      kind: "ts",
    },
  ];

  it("matches path segments, descriptions, and features", () => {
    expect(searchSourceEntries(entries, "handlers").map((entry) => entry.file)).toEqual([
      "src/routes/api/[...path]/handlers/media.ts",
    ]);
    expect(searchSourceEntries(entries, "object storage").map((entry) => entry.file)).toEqual([
      "src/services/media/storage.ts",
    ]);
    expect(searchSourceEntries(entries, "tar.gz").map((entry) => entry.file)).toEqual([
      "src/routes/api/[...path]/handlers/media.ts",
    ]);
  });

  it("requires every term to match (AND semantics)", () => {
    expect(searchSourceEntries(entries, "s3 media").map((entry) => entry.file)).toEqual([
      "src/services/media/storage.ts",
    ]);
    expect(searchSourceEntries(entries, "date upload")).toEqual([]);
  });

  it("supports area filters and result limits", () => {
    expect(searchSourceEntries(entries, "media", { area: "services" })).toHaveLength(1);
    expect(searchSourceEntries(entries, "media", { limit: 1 })).toHaveLength(1);
  });

  it("ranks exact path segments above path substrings", () => {
    const ordered = searchSourceEntries(entries, "media");

    // `services/media/` is an exact segment; `handlers/media.ts` only has a
    // path-substring match because the segment carries the file extension.
    expect(ordered.map((entry) => entry.file)).toEqual([
      "src/services/media/storage.ts",
      "src/routes/api/[...path]/handlers/media.ts",
    ]);
  });
});

describe("renderSourceMapAreaMdx", () => {
  it("escapes table pipes and backticks and includes frontmatter", () => {
    const entry: SourceEntry = {
      file: "src/utils/a.ts",
      area: "utils",
      description: "Alpha | `beta`\nvalue",
      features: [],
      kind: "ts",
    };
    const mdx = renderSourceMapAreaMdx("utils", [entry], "2026-12-05");

    expect(mdx.startsWith("---\n")).toBe(true);
    expect(mdx).toContain('path: "docs/reference/generated/source-map/utils.mdx"');
    expect(mdx).toContain("| `src/utils/a.ts` | Alpha \\| 'beta' value |");
    expect(mdx).toContain("# Source Map: Utils");
  });
});

describe("route derivation", () => {
  it("derives URL patterns and attaches coverage by (app)-relative route", () => {
    expect(deriveRoutePattern("(app)/config/automations/[id]")).toBe("/config/automations/[id]");
    expect(deriveRoutePattern("(site)/shop/[slug]")).toBe("/shop/[slug]");
    expect(deriveRoutePattern("(site)")).toBe("/");
    expect(deriveRoutePattern("files/[...path]")).toBe("/files/[...path]");

    expect(routeGroup("(app)/config")).toBe("Admin");
    expect(routeGroup("(site)/shop")).toBe("Site");
    expect(routeGroup("login")).toBe("Root");
    expect(routeCoverageKey("(app)/config")).toBe("config");
    expect(routeCoverageKey("(site)/shop")).toBeNull();

    const coverage = [{ route: "config", testFiles: ["tests/unit/routes/config.test.ts"] }];
    expect(lookupRouteTests("(app)/config", coverage)).toEqual([
      "tests/unit/routes/config.test.ts",
    ]);
    expect(lookupRouteTests("(app)/dashboard", coverage)).toEqual([]);
    expect(lookupRouteTests("(site)/shop", coverage)).toEqual([]);

    const root = createTempDir();
    writeFixture(root, "src/routes/(app)/config/+page.svelte");
    writeFixture(root, "src/routes/(app)/config/+page.server.ts");
    writeFixture(root, "src/routes/(site)/shop/+page.svelte");

    const routes = collectRouteEntries(root, coverage);
    expect(routes.find((route) => route.pattern === "/config")).toMatchObject({
      page: "src/routes/(app)/config/+page.svelte",
      server: "src/routes/(app)/config/+page.server.ts",
      tests: ["tests/unit/routes/config.test.ts"],
      group: "Admin",
    });
    expect(routes.find((route) => route.pattern === "/shop")).toMatchObject({
      group: "Site",
      tests: [],
    });
  });
});

describe("API namespace permissions", () => {
  it("summarizes string and method-aware permission values", () => {
    expect(summarizePermission("media:read")).toBe("media:read");
    expect(summarizePermission(undefined)).toBe("unmapped");
    expect(
      summarizePermission((method) =>
        method === "GET" ? "media:read" : method === "DELETE" ? "media:delete" : "media:write",
      ),
    ).toBe("GET → media:read · POST → media:write · DELETE → media:delete");
    expect(
      summarizePermission((method) => (method === "GET" ? "system:read" : "system:settings")),
    ).toBe("GET → system:read · POST → system:settings");
    expect(
      summarizePermission(() => {
        throw new Error("no mapping");
      }),
    ).toBe("dynamic");
  });
});

describe("checkGenerated", () => {
  it("reports stale, missing, and extra generated docs", () => {
    const root = createTempDir();
    const serverRelativePath = "src/routes/api/[...path]/+server.ts";
    const serverAbsolutePath = join(root, serverRelativePath);
    mkdirSync(dirname(serverAbsolutePath), { recursive: true });
    writeFileSync(
      serverAbsolutePath,
      `const NAMESPACE_CONFIG = {
  media: { handler: "media", fn: "handleMediaRoutes" },
  "virtual-collections": {
    handler: "virtual-collections",
    fn: "handleVirtualCollectionsRoutes",
  },
};
`,
      "utf8",
    );

    const expected = generateAll(root);
    expect(expected.map((file) => file.path)).toContain(
      "docs/reference/generated/api-namespaces.mdx",
    );

    const target = expected.find(
      (file) => file.path === "docs/reference/generated/source-map/index.mdx",
    );
    expect(target).toBeDefined();
    if (!target) return;

    const targetAbsolutePath = join(root, target.path);
    mkdirSync(dirname(targetAbsolutePath), { recursive: true });
    writeFileSync(targetAbsolutePath, "stale content", "utf8");

    const result = checkGenerated(root);
    expect(result.stale).toEqual([target.path]);
    expect(result.missing).toHaveLength(expected.length - 1);
    expect(result.extra).toEqual([]);

    const extraPath = "docs/reference/generated/stale-page.mdx";
    writeFileSync(join(root, extraPath), "extra", "utf8");
    expect(checkGenerated(root).extra).toContain(extraPath);
  });

  it("ignores frontmatter updated-date churn but still flags content drift", () => {
    const root = createTempDir();
    const sourcePath = "src/utils/example.ts";
    writeFixture(root, sourcePath);
    writeFileSync(
      join(root, sourcePath),
      `/**\n * @file src/utils/example.ts\n * @description Example helper.\n */\nexport const value = 1;\n`,
      "utf8",
    );
    const dispatcherPath = "src/routes/api/[...path]/+server.ts";
    const dispatcherAbsolutePath = join(root, dispatcherPath);
    mkdirSync(dirname(dispatcherAbsolutePath), { recursive: true });
    writeFileSync(
      dispatcherAbsolutePath,
      `const NAMESPACE_CONFIG = {
  media: { handler: "media", fn: "handleMediaRoutes" },
};
`,
      "utf8",
    );

    const expected = generateAll(root);
    for (const file of expected) {
      const absolutePath = join(root, file.path);
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, file.content, "utf8");
    }
    expect(checkGenerated(root)).toEqual({ stale: [], missing: [], extra: [] });

    const target = expected.find(
      (file) => file.path === "docs/reference/generated/source-map/index.mdx",
    );
    expect(target).toBeDefined();
    if (!target) return;

    const targetAbsolutePath = join(root, target.path);
    const shiftedDate = target.content.replace(/^updated: "[^"]*"$/m, 'updated: "1999-01-01"');
    expect(shiftedDate).not.toBe(target.content);
    writeFileSync(targetAbsolutePath, shiftedDate, "utf8");
    expect(checkGenerated(root).stale).toEqual([]);

    const driftedBody = shiftedDate.replace("Source Map", "Tampered Source Map");
    writeFileSync(targetAbsolutePath, driftedBody, "utf8");
    expect(checkGenerated(root).stale).toEqual([target.path]);
  });
});

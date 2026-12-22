/**
 * @file tests/kernel/property-fuzz-and-fault.test.ts
 * @description Property-based fuzzing (`fast-check`) and fault-injection suite verifying
 * SveltyCMS security scanners, cryptographic checksums, prototype-pollution guards,
 * schema desugaring, HMAC preview tokens, and fail-closed fault handling.
 *
 * Features:
 * - Fuzzes `scanExtensionFiles()` for zero false positives on benign code and 100% detection
 *   of dangerous primitives (`eval(`, `new Function(`, `node:child_process`, `config/private`,
 *   `process.env`, `@databases/db`, `document.write(`, unsanitized `{@html}`)
 * - Fuzzes `hashPackageFiles()` and `verifyPackageChecksum()` for key-order invariance,
 *   single-byte tamper sensitivity, and fail-closed rejection of missing/malformed digests
 * - Fuzzes `deepClone()`, `mergeAdminThemeWithUserPrefs()` (`deepMerge`), and
 *   `desugarFieldType()` for prototype-pollution immunity and metadata preservation
 * - Fuzzes `previewService` token signing/validation round-trip, `slug === "home"` routing,
 *   and single-character tamper rejection on a real `:memory:` SQLite settings store
 * - Injects adapter disconnect, throwing write faults, malformed NDJSON, and invalid plugin
 *   manifests to verify fail-closed error envelopes without crashing healthy operations
 */

import path from "node:path";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertSafePackageFilename,
  hashPackageFiles,
  resolveInstallDir,
  scanExtensionFiles,
  verifyPackageChecksum,
} from "@src/services/intelligence/marketplace-install.server";
import { deepClone, setGlobal } from "@utils/native-utils";
import { mergeAdminThemeWithUserPrefs, type TenantAdminThemeConfig } from "@utils/theme-merge";
import { desugarFieldType, type BaseField } from "@src/widgets/desugar-field";
import { previewService } from "@src/services/content/preview-service";
import { settingsService, type PrivateEnv } from "@src/services/core/settings-service";
import {
  contentPackageService,
  type ContentPackage,
  type ContentPackageManifest,
} from "@src/services/core/content-package-service";
import { createChecksum } from "@utils/security/checksum";
import { SQLiteAdapter } from "@src/databases/sqlite/sqlite-adapter";
import { createKernelHarness, unwrapResult, type KernelHarness } from "./kernel-harness";
import type { CollectionEntry, Schema } from "@src/content/types";
import type { DatabaseId, IDBAdapter } from "@src/databases/db-interface";

const FUZZ_RUNS = 65;

/** Generates safe camelCase / kebab identifiers guaranteed free of security-rule tokens. */
const safeIdentifierArb = fc
  .stringMatching(/^[a-z][a-z0-9]{2,12}$/)
  .filter(
    (s) =>
      s !== "eval" &&
      s !== "constructor" &&
      s !== "prototype" &&
      s !== "mongoose" &&
      s !== "process",
  );

/** Generates safe whitespace padding (spaces, tabs, newlines). */
const whitespaceArb = fc.stringMatching(/^[ \t\n]{0,6}$/);

/** Generates safe alphanumeric text free of rule keywords and braces. */
const safeLiteralArb = fc.stringMatching(/^[A-Za-z0-9 _.,:;!?/-]{0,24}$/).filter((s) => {
  const lower = s.toLowerCase();
  return (
    !lower.includes("eval") &&
    !lower.includes("function") &&
    !lower.includes("private") &&
    !lower.includes("crypto") &&
    !lower.includes("process") &&
    !lower.includes("databases") &&
    !lower.includes("mongoose") &&
    !lower.includes("sqlite") &&
    !lower.includes("drizzle") &&
    !lower.includes("proto") &&
    !lower.includes("constructor") &&
    !lower.includes("document") &&
    !lower.includes("spawn") &&
    !lower.includes("child")
  );
});

const safeFilenameArb = fc
  .tuple(safeIdentifierArb, fc.constantFrom(".ts", ".js", ".svelte", ".json", ".css", ".md"))
  .map(([base, ext]) => `${base}${ext}`);

// ============================================================================
// 1. Fuzz `scanExtensionFiles()`
// ============================================================================

describe("Property Fuzz: scanExtensionFiles()", () => {
  it("never triggers false positives on random benign TypeScript and Svelte code", () => {
    fc.assert(
      fc.property(
        safeIdentifierArb,
        safeIdentifierArb,
        safeLiteralArb,
        fc.integer({ min: 0, max: 10_000 }),
        (fnName, propName, label, count) => {
          const tsSource = [
            `export function ${fnName}(${propName}: string): string {`,
            `  const greeting = "${label}";`,
            `  const total = ${count} + ${propName}.length;`,
            `  return greeting + ":" + String(total);`,
            `}`,
          ].join("\n");

          const svelteSource = [
            `<script lang="ts">`,
            `  let { ${propName} = "${label}" } = $props();`,
            `  const rendered = sanitizeHtml(${propName});`,
            `</script>`,
            `<section data-count="${count}">{@html sanitizeHtml(rendered)}</section>`,
          ].join("\n");

          expect(() =>
            scanExtensionFiles({
              [`${fnName}.ts`]: tsSource,
              [`${fnName}.svelte`]: svelteSource,
            }),
          ).not.toThrow();
        },
      ),
      { numRuns: FUZZ_RUNS },
    );
  });

  it("always flags dangerous primitives regardless of surrounding benign code or whitespace", () => {
    const dangerousPayloads: ReadonlyArray<{ ext: ".ts" | ".svelte"; snippet: string }> = [
      { ext: ".ts", snippet: "eval('1+1')" },
      { ext: ".ts", snippet: "new Function('return 1')()" },
      { ext: ".ts", snippet: 'import cp from "node:child_process";' },
      { ext: ".ts", snippet: 'import { privateEnv } from "../../../config/private";' },
      { ext: ".ts", snippet: "const leak = process.env.SECRET;" },
      { ext: ".ts", snippet: 'import { dbAdapter } from "@databases/db";' },
      { ext: ".ts", snippet: 'document.write("<img src=x>");' },
      { ext: ".svelte", snippet: "{@html rawUserMarkup}" },
    ];

    fc.assert(
      fc.property(
        fc.constantFrom(...dangerousPayloads),
        safeIdentifierArb,
        safeLiteralArb,
        whitespaceArb,
        whitespaceArb,
        (payload, fileBase, banner, leadWs, trailWs) => {
          const code =
            payload.ext === ".svelte"
              ? `<div>${banner}</div>${leadWs}${payload.snippet}${trailWs}<p>end</p>`
              : `export const tag = "${banner}";\n${leadWs}${payload.snippet}${trailWs}\nexport const ok = true;`;

          expect(() =>
            scanExtensionFiles({
              [`${fileBase}${payload.ext}`]: code,
            }),
          ).toThrow(/\[Security Violation\]/);
        },
      ),
      { numRuns: FUZZ_RUNS },
    );
  });
});

// ============================================================================
// 2. Fuzz `hashPackageFiles()` & `verifyPackageChecksum()`
// ============================================================================

describe("Property Fuzz: hashPackageFiles() & verifyPackageChecksum()", () => {
  const nonEmptyFileMapArb = fc.dictionary(
    safeFilenameArb,
    fc.string({ minLength: 1, maxLength: 64 }),
    {
      minKeys: 1,
      maxKeys: 8,
    },
  );

  it("guarantees key-order invariance and canonical 64-char hex SHA-256 digests", async () => {
    await fc.assert(
      fc.asyncProperty(
        nonEmptyFileMapArb,
        fc.integer({ min: 0, max: 1000 }),
        async (files, rotation) => {
          const keys = Object.keys(files);
          const permuted: Record<string, string> = {};
          for (let i = 0; i < keys.length; i++) {
            const k = keys[(i + rotation) % keys.length];
            permuted[k] = files[k];
          }
          const reversed: Record<string, string> = {};
          for (let i = keys.length - 1; i >= 0; i--) {
            const k = keys[i];
            reversed[k] = files[k];
          }

          const hashOriginal = await hashPackageFiles(files);
          const hashPermuted = await hashPackageFiles(permuted);
          const hashReversed = await hashPackageFiles(reversed);

          expect(hashOriginal).toMatch(/^[0-9a-f]{64}$/);
          expect(hashPermuted).toBe(hashOriginal);
          expect(hashReversed).toBe(hashOriginal);
          expect(() =>
            verifyPackageChecksum({ id: "pkg-order-test", checksum: hashOriginal }, hashPermuted),
          ).not.toThrow();
        },
      ),
      { numRuns: FUZZ_RUNS },
    );
  });

  it("detects any single-character mutation in any file value", async () => {
    await fc.assert(
      fc.asyncProperty(nonEmptyFileMapArb, fc.nat(), fc.nat(), async (files, keyPick, charPick) => {
        const keys = Object.keys(files);
        const targetKey = keys[keyPick % keys.length];
        const originalValue = files[targetKey];
        const idx = charPick % originalValue.length;
        const origCode = originalValue.charCodeAt(idx);
        const replacementChar = origCode === 65 ? "B" : "A";
        const mutatedValue =
          originalValue.slice(0, idx) + replacementChar + originalValue.slice(idx + 1);

        const originalHash = await hashPackageFiles(files);
        const mutatedHash = await hashPackageFiles({ ...files, [targetKey]: mutatedValue });

        expect(mutatedHash).not.toBe(originalHash);
        expect(() =>
          verifyPackageChecksum({ id: "pkg-tamper-test", checksum: originalHash }, mutatedHash),
        ).toThrow(/Checksum mismatch/);
      }),
      { numRuns: FUZZ_RUNS },
    );
  });

  it("fails closed on any missing or malformed checksum", () => {
    const validActual = "a".repeat(64);
    const invalidChecksumArb = fc.oneof(
      fc.constant(undefined),
      fc.constant(""),
      fc.constant("   "),
      // Too short or too long hex
      fc.stringMatching(/^[0-9a-f]{1,63}$/),
      fc.stringMatching(/^[0-9a-f]{65,80}$/),
      // Non-hex characters in 64-char string
      fc
        .tuple(fc.stringMatching(/^[0-9a-f]{31}$/), fc.constantFrom("g", "z", "!", " "))
        .map(([half, bad]) => `${half}${bad}${"0".repeat(32)}`),
    );

    fc.assert(
      fc.property(safeIdentifierArb, invalidChecksumArb, (pkgId, badChecksum) => {
        expect(() =>
          verifyPackageChecksum({ id: pkgId, checksum: badChecksum }, validActual),
        ).toThrow(/\[Security Violation\]/);
      }),
      { numRuns: FUZZ_RUNS },
    );
  });
});

// ============================================================================
// 3. Fuzz `deepClone()` / `deepMerge` / `desugarFieldType()`
// ============================================================================

describe("Property Fuzz: deepClone(), deepMerge, and desugarFieldType()", () => {
  it("never pollutes Object.prototype from nested __proto__, constructor, or prototype payloads", () => {
    fc.assert(
      fc.property(safeIdentifierArb, safeLiteralArb, (probeKey, probeVal) => {
        const maliciousJson = JSON.stringify({
          safe: probeVal,
          __proto__: { [probeKey]: probeVal },
          constructor: { prototype: { [probeKey]: probeVal } },
          prototype: { [probeKey]: probeVal },
          nested: {
            __proto__: { [probeKey]: probeVal },
            constructor: { prototype: { [probeKey]: probeVal } },
            layoutRegions: {
              __proto__: { [probeKey]: probeVal },
              header: true,
            },
          },
        });
        const parsed = JSON.parse(maliciousJson) as Record<string, unknown>;

        // 1. deepClone()
        const cloned = deepClone(parsed);
        expect(Object.prototype.hasOwnProperty.call(Object.prototype, probeKey)).toBe(false);
        expect(Object.hasOwn(cloned, "__proto__")).toBe(false);
        expect(Object.hasOwn(cloned, "constructor")).toBe(false);
        expect(Object.hasOwn(cloned, "prototype")).toBe(false);
        expect((cloned as { safe?: unknown }).safe).toBe(probeVal);

        // 2. deepMerge via mergeAdminThemeWithUserPrefs()
        const themeInput = JSON.parse(
          JSON.stringify({
            density: "cozy",
            features: {
              __proto__: { [probeKey]: probeVal },
              constructor: { prototype: { [probeKey]: probeVal } },
              layoutRegions: { __proto__: { [probeKey]: probeVal }, header: false },
            },
            layoutState: {
              __proto__: { [probeKey]: probeVal },
              sidebar: "full",
            },
          }),
        ) as TenantAdminThemeConfig;

        const userPrefs = JSON.parse(
          JSON.stringify({
            layoutState: {
              __proto__: { [probeKey]: probeVal },
              constructor: { prototype: { [probeKey]: probeVal } },
              footer: "hidden",
            },
          }),
        ) as Parameters<typeof mergeAdminThemeWithUserPrefs>[1];

        const mergedTheme = mergeAdminThemeWithUserPrefs(themeInput, userPrefs, "editor");
        expect(Object.prototype.hasOwnProperty.call(Object.prototype, probeKey)).toBe(false);
        expect(({} as Record<string, unknown>)[probeKey]).toBeUndefined();
        expect(Object.hasOwn(mergedTheme.layoutState, "__proto__")).toBe(false);

        // 3. desugarFieldType() (exercises deepMergeMetadata)
        const sugarWithProto = JSON.parse(
          JSON.stringify({
            type: "color",
            name: "accent",
            __proto__: { [probeKey]: probeVal },
            access: {
              __proto__: { [probeKey]: probeVal },
              read: ["admin"],
            },
          }),
        ) as BaseField;

        const expanded = desugarFieldType(sugarWithProto);
        expect(Object.prototype.hasOwnProperty.call(Object.prototype, probeKey)).toBe(false);
        expect(({} as Record<string, unknown>)[probeKey]).toBeUndefined();
        expect(Object.hasOwn(expanded, "__proto__")).toBe(false);
      }),
      { numRuns: FUZZ_RUNS },
    );
  });

  it("desugarFieldType() preserves name/db_fieldName/access/group metadata and never mutates input", () => {
    const roleListArb = fc.array(fc.constantFrom("admin", "editor", "viewer", "translator"), {
      minLength: 1,
      maxLength: 3,
    });
    const fieldShapeArb = fc.record({
      type: fc.constantFrom("color", "seo", "text", "number"),
      name: safeIdentifierArb,
      db_fieldName: safeIdentifierArb,
      label: safeLiteralArb,
      group: fc.oneof(
        safeIdentifierArb,
        fc.array(safeIdentifierArb, { minLength: 1, maxLength: 3 }),
      ),
      access: fc.record({
        read: roleListArb,
        write: roleListArb,
      }),
      alpha: fc.boolean(),
      required: fc.boolean(),
    });

    fc.assert(
      fc.property(fieldShapeArb, (input) => {
        const snapshotBefore = JSON.stringify(input);
        const expanded = desugarFieldType(input as BaseField);

        // Input object MUST remain completely unmutated
        expect(JSON.stringify(input)).toBe(snapshotBefore);

        // Authored metadata MUST be preserved intact
        expect(expanded.name).toBe(input.name);
        expect(expanded.db_fieldName).toBe(input.db_fieldName);
        expect(expanded.group).toEqual(input.group);
        expect(expanded.access).toEqual(input.access);

        // Sugar types expand to `type: "object"` with nested `fields` and strip sugar-only keys
        if (input.type === "color" || input.type === "seo") {
          expect(expanded.type).toBe("object");
          expect(Array.isArray(expanded.fields)).toBe(true);
          if (input.type === "color") {
            expect(expanded).not.toHaveProperty("alpha");
          }
        }
      }),
      { numRuns: FUZZ_RUNS },
    );
  });
});

// ============================================================================
// 4. Fuzz `previewService` Token Signing & Verification
// ============================================================================

describe("Property Fuzz: previewService Token Signing & Verification", () => {
  let settingsAdapter: SQLiteAdapter;

  beforeAll(async () => {
    settingsAdapter = new SQLiteAdapter();
    const conn = await settingsAdapter.connect(":memory:");
    expect(conn.success).toBe(true);
    await (settingsAdapter as unknown as { provision: () => Promise<void> }).provision();

    await settingsService.loadSettingsCache("global", {
      dbAdapter: settingsAdapter,
      getPrivateEnv: () =>
        ({
          PREVIEW_SECRET: "kernel-fuzz-preview-hmac-secret-2026-0123456789abcdef",
        }) as unknown as PrivateEnv,
    });
  });

  afterAll(async () => {
    settingsService.clearCache();
    await settingsAdapter.disconnect();
  });

  it("round-trips arbitrary claims and guarantees slug === 'home' never resolves to '/home'", () => {
    const schema = {
      _id: "pages",
      name: "pages",
      livePreview: true,
      fields: [],
    } as unknown as Schema;

    const slugArb = fc.oneof(
      fc.constant("home"),
      fc.stringMatching(/^[a-z0-9]+(?:-[a-z0-9]+){0,3}$/),
    );

    fc.assert(
      fc.property(
        safeIdentifierArb,
        safeIdentifierArb,
        safeIdentifierArb,
        slugArb,
        (entryId, tenantId, userId, slug) => {
          const entry = {
            _id: entryId,
            slug,
            status: "draft",
          } as unknown as CollectionEntry;

          const urlStr = previewService.generatePreviewUrl(schema, entry, "en", tenantId, userId);
          expect(urlStr).toBeTruthy();

          const parsed = new URL(urlStr);
          if (slug === "home") {
            expect(parsed.pathname).toBe("/");
            expect(parsed.pathname).not.toBe("/home");
          } else {
            expect(parsed.pathname).toBe(`/${slug}`);
          }

          const token = parsed.searchParams.get("preview_token");
          expect(token).toBeTruthy();

          const validation = previewService.validateToken(token!, entryId, parsed.hostname);
          expect(validation).toEqual({
            valid: true,
            userId,
            tenantId,
            entryId,
            parentOrigin: parsed.origin,
          });
        },
      ),
      { numRuns: FUZZ_RUNS },
    );
  });

  it("rejects any token with a single flipped character (fail-closed tamper resistance)", () => {
    const schema = {
      _id: "pages",
      name: "pages",
      livePreview: true,
      fields: [],
    } as unknown as Schema;

    fc.assert(
      fc.property(
        safeIdentifierArb,
        safeIdentifierArb,
        safeIdentifierArb,
        fc.nat(),
        (entryId, tenantId, userId, flipIndexSeed) => {
          const entry = {
            _id: entryId,
            slug: "article-slug",
            status: "draft",
          } as unknown as CollectionEntry;
          const urlStr = previewService.generatePreviewUrl(schema, entry, "en", tenantId, userId);
          const token = new URL(urlStr).searchParams.get("preview_token")!;

          // Avoid the trailing base64url char whose low padding bits are discarded by decoders;
          // indices 0 .. token.length - 2 always alter at least one decoded payload/signature byte.
          const idx = flipIndexSeed % (token.length - 1);
          const currentChar = token[idx];
          const replacement = currentChar === "A" ? "B" : "A";
          const tampered = token.slice(0, idx) + replacement + token.slice(idx + 1);

          const result = previewService.validateToken(tampered, entryId, "localhost");
          expect(result.valid).toBe(false);
        },
      ),
      { numRuns: FUZZ_RUNS },
    );
  });
});

// ============================================================================
// 5. Fault Injection (Disconnected Adapter, Write Faults, Malformed Payloads)
// ============================================================================

describe("Fault Injection: Adapter Failures, Malformed NDJSON, & Invalid Manifests", () => {
  it("surfaces structured { success: false } errors on a disconnected SQLite adapter without unhandled rejections", async () => {
    const adapter = new SQLiteAdapter();
    const conn = await adapter.connect(":memory:");
    expect(conn.success).toBe(true);
    await (adapter as unknown as { provision: () => Promise<void> }).provision();
    await adapter.disconnect();

    const [findRes, insertRes, updateRes, deleteRes, countRes] = await Promise.all([
      adapter.crud.findMany("content_nodes", {} as never),
      adapter.crud.insert("content_nodes", { _id: "x", name: "fail" } as never),
      adapter.crud.update("content_nodes", "x" as DatabaseId, { name: "fail" } as never),
      adapter.crud.delete("content_nodes", "x" as DatabaseId),
      adapter.crud.count("content_nodes", {} as never),
    ]);

    expect(findRes.success).toBe(false);
    expect(insertRes.success).toBe(false);
    expect(updateRes.success).toBe(false);
    expect(deleteRes.success).toBe(false);
    expect(countRes.success).toBe(false);
  });

  it("handles write-fault injection and malformed NDJSON lines gracefully without breaking healthy imports", async () => {
    const schema: Schema = {
      _id: "notes",
      name: "notes",
      slug: "notes",
      fields: [
        { db_fieldName: "title", label: "Title", widget: { Name: "Input" }, type: "string" },
        { db_fieldName: "syncId", label: "Sync ID", widget: { Name: "Input" }, type: "string" },
      ],
    } as Schema;

    let kernel: KernelHarness | undefined;
    try {
      kernel = await createKernelHarness({
        schemas: [schema],
        tenantId: null,
        bindGlobals: true,
      });

      // 1. Mix corrupted JSON lines with valid JSON lines in an authentic checksummed package
      const mixedNdjson = [
        JSON.stringify({ _id: "ok-1", syncId: "n-1", title: "Healthy Line 1", status: "draft" }),
        "{broken json line ::: not valid",
        "   truncated [",
        JSON.stringify({ _id: "ok-2", syncId: "n-2", title: "Healthy Line 2", status: "draft" }),
      ].join("\n");

      const manifestBase: Omit<ContentPackageManifest, "checksums"> = {
        schemaVersion: 1,
        operationType: "content-export",
        cmsVersion: "0.16.0",
        adapter: "sqlite",
        tenantId: "global",
        createdAt: "2026-01-15T10:30:00.000Z",
        createdBy: "fault-test",
        resources: { notes: 2 },
      };

      const checksums: Record<string, string> = {
        "manifest.json": createChecksum(manifestBase, "sha256"),
        "collections/notes.ndjson": createChecksum(mixedNdjson, "sha256"),
        "relations/relation-map.json": createChecksum({}, "sha256"),
        "media/media-map.json": createChecksum({}, "sha256"),
      };

      const pkg: ContentPackage = {
        manifest: { ...manifestBase, checksums },
        collections: { notes: mixedNdjson },
        relationMap: {},
        mediaMap: {},
        checksums,
      };

      const plan = await contentPackageService.planImport(pkg, { duplicateStrategy: "skip" });
      expect(plan.summary.create).toBe(2);

      // 2. Inject a transient write fault via a distinct fault-injecting adapter wrapper
      //    (preserves the real adapter untouched and bypasses dbAdapter's bound-method WeakMap).
      const faultyCrud: IDBAdapter["crud"] = {
        ...kernel.adapter.crud,
        insert: (async () => {
          throw new Error("EIO: simulated storage fault");
        }) as IDBAdapter["crud"]["insert"],
      };
      const faultyAdapter = Object.create(kernel.adapter) as IDBAdapter;
      Object.defineProperty(faultyAdapter, "crud", { value: faultyCrud, configurable: true });
      setGlobal("__DB_ADAPTER_INSTANCE__", faultyAdapter);

      const failedApply = await contentPackageService.applyImport(plan.planId, {
        background: false,
      });
      expect(failedApply.success).toBe(false);
      expect(failedApply.message).toMatch(/2 errors/);

      // 3. Restore healthy adapter — plans are single-use (consumed even on failure),
      //    so recovery re-plans and applies the healthy package cleanly.
      setGlobal("__DB_ADAPTER_INSTANCE__", kernel.adapter);
      const consumedApply = await contentPackageService.applyImport(plan.planId, {
        background: false,
      });
      expect(consumedApply.success).toBe(false);
      expect(consumedApply.message).toMatch(/not found/i);

      const recoveryPlan = await contentPackageService.planImport(pkg, {
        duplicateStrategy: "skip",
      });
      const healthyApply = await contentPackageService.applyImport(recoveryPlan.planId, {
        background: false,
      });
      expect(healthyApply.success).toBe(true);

      const persistedCount = unwrapResult(
        await kernel.adapter.crud.count("notes", {} as never, { tenantId: null }),
        "count after recovery",
      );
      expect(persistedCount).toBe(2);
    } finally {
      await kernel?.dispose();
    }
  });

  it("rejects traversal paths, dotfiles, prototype keys, and disallowed extensions fail-closed", () => {
    const cwd = path.resolve(process.cwd());
    const targetDir = path.resolve(cwd, "src/plugins/sample-plugin");

    const badInstallPaths = [
      "",
      "src/plugins/../../etc/passwd",
      "src/services/evil",
      "src/plugins/core",
      "src/plugins/node_modules",
      "src/plugins/NotKebabCase",
      "src/plugins/nested/too/deep",
      "src/plugins/null\0byte",
    ];
    for (const bad of badInstallPaths) {
      expect(() => resolveInstallDir(path, bad, cwd)).toThrow();
    }

    const badFilenames = [
      "",
      "../escape.ts",
      ".env",
      "sub/.hidden.ts",
      "__proto__/index.ts",
      "constructor/index.ts",
      "prototype/index.ts",
      "payload.exe",
      "shell.sh",
      "null\0.ts",
    ];
    for (const bad of badFilenames) {
      expect(() => assertSafePackageFilename(path, targetDir, bad)).toThrow();
    }

    // Healthy paths immediately after fault checks continue working normally
    expect(resolveInstallDir(path, "src/plugins/clean-ext", cwd)).toBe(
      path.resolve(cwd, "src/plugins/clean-ext"),
    );
    expect(assertSafePackageFilename(path, targetDir, "index.ts")).toBe(
      path.resolve(targetDir, "index.ts"),
    );
  });
});

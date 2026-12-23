/**
 * @file tests/unit/setup/sync-inlang-locales.test.ts
 * @description Writes locales into a temp inlang project without running CLI.
 */
import { describe, expect, it } from "vitest";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withTempDir } from "@tests/helpers/temp-dir";
import { syncInlangSystemLocales } from "@src/services/setup/sync-inlang-locales.server";
import { BUNDLED_SYSTEM_LOCALES } from "@utils/system-locale";

const bundled: readonly string[] = BUNDLED_SYSTEM_LOCALES;
// A deliberately uncompiled ISO code exercises the append/clone path.
const unbundled = ["ja", "sv", "pt"].find((code) => !bundled.includes(code))!;

async function seedFixture(cwd: string): Promise<void> {
  await mkdir(join(cwd, "project.inlang"), { recursive: true });
  await mkdir(join(cwd, "src/messages"), { recursive: true });
  await writeFile(
    join(cwd, "project.inlang/settings.json"),
    JSON.stringify({
      baseLocale: "en",
      locales: ["en", "de"],
      sourceLanguageTag: "en",
      languageTags: ["en", "de"],
    }),
    "utf8",
  );
  await writeFile(
    join(cwd, "src/messages/en.json"),
    JSON.stringify({
      $schema: "https://inlang.com/schema/inlang-message-format",
      hello: "Hello",
    }),
    "utf8",
  );
  await writeFile(
    join(cwd, "src/messages/de.json"),
    JSON.stringify({
      $schema: "https://inlang.com/schema/inlang-message-format",
      hello: "Hallo",
    }),
    "utf8",
  );
}

describe("syncInlangSystemLocales", () => {
  it("appends ISO locales to settings.json and clones en.json without re-adding bundled codes", async () => {
    const { dir, cleanup } = withTempDir("svelty-inlang");
    try {
      await seedFixture(dir);

      const result = await syncInlangSystemLocales(["en", "de", unbundled], {
        cwd: dir,
        translate: false,
        compile: false,
      });

      const expectedLocales = [...bundled, unbundled];
      expect(result.skipped).toBe(false);
      expect(result.added).toEqual([unbundled]);
      expect(result.locales).toEqual(expectedLocales);
      // Bundled catalogs are merged in first, so they are never reported as added.
      for (const code of bundled) {
        expect(result.added).not.toContain(code);
      }

      const settings = JSON.parse(
        await readFile(join(dir, "project.inlang/settings.json"), "utf8"),
      );
      expect(settings.locales).toEqual(expectedLocales);
      expect(settings.languageTags).toEqual(expectedLocales);

      const cloned = JSON.parse(
        await readFile(join(dir, `src/messages/${unbundled}.json`), "utf8"),
      );
      expect(cloned.hello).toBe("Hello");
    } finally {
      await cleanup();
    }
  });

  it("is idempotent: a second run with the same list reports nothing added", async () => {
    const { dir, cleanup } = withTempDir("svelty-inlang");
    try {
      await seedFixture(dir);
      const requested = ["en", "de", unbundled];

      await syncInlangSystemLocales(requested, { cwd: dir, translate: false, compile: false });
      const second = await syncInlangSystemLocales(requested, {
        cwd: dir,
        translate: false,
        compile: false,
      });

      expect(second.skipped).toBe(false);
      expect(second.added).toEqual([]);
      expect(second.locales).toEqual([...bundled, unbundled]);
    } finally {
      await cleanup();
    }
  });
});

/**
 * @file tests/unit/scripts/check-hardcoded-copy.test.ts
 * @description Fixtures for the copy ratchet and the locale catalog audit: a
 * recorded string is accepted, a new one fails, and a baseline entry the scan
 * no longer produces is reported stale so `--update` can prune it; missing
 * catalog keys are errors while extra keys and blank values are warnings.
 */

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareToBaseline,
  copyFingerprint,
  type CopyBaseline,
  type Offense,
} from "../../../scripts/check/check-hardcoded-copy";
import { auditCatalogs, type Catalog } from "../../../scripts/check/check-translations";
import { POLICY_REPO_ROOT } from "./scripts-policy-test-fixtures";

const ROOT = POLICY_REPO_ROOT;

function offense(path: string, snippet: string): Offense {
  return { file: join(ROOT, ...path.split("/")), line: 1, snippet, reason: "fixture" };
}

function baseline(entries: string[]): CopyBaseline {
  return { generatedAt: "2026-11-13", note: "fixture", entries };
}

describe("copyFingerprint", () => {
  it("normalizes the path to POSIX and pairs it with the snippet", () => {
    expect(copyFingerprint(offense("src/routes/(app)/x/+page.svelte", "Save changes"))).toBe(
      "src/routes/(app)/x/+page.svelte::Save changes",
    );
  });

  it("keeps the same identity when only the line moves", () => {
    const before = offense("src/a.svelte", "Delete");
    const after = { ...before, line: 99, file: before.file };

    expect(copyFingerprint(after)).toBe(copyFingerprint(before));
  });
});

describe("compareToBaseline", () => {
  it("accepts every recorded string", () => {
    const current = [offense("src/a.svelte", "Save"), offense("src/b.svelte", "Cancel")];
    const { added, stale } = compareToBaseline(
      current,
      baseline(current.map((entry) => copyFingerprint(entry))),
    );

    expect(added).toEqual([]);
    expect(stale).toEqual([]);
  });

  it("fails one new string while keeping the accepted ones", () => {
    const accepted = offense("src/a.svelte", "Save");
    const introduced = offense("src/a.svelte", "Discard everything");

    const { added } = compareToBaseline(
      [accepted, introduced],
      baseline([copyFingerprint(accepted)]),
    );

    expect(added.map((entry) => entry.snippet)).toEqual(["Discard everything"]);
  });

  it("reports a removed string as stale but never as an addition", () => {
    const gone = offense("src/old.svelte", "Legacy label");
    const { added, stale } = compareToBaseline([], baseline([copyFingerprint(gone)]));

    expect(added).toEqual([]);
    expect(stale).toEqual(["src/old.svelte::Legacy label"]);
  });

  it("treats an identical string in a different file as new", () => {
    const original = offense("src/a.svelte", "Save");
    const copy = offense("src/c.svelte", "Save");

    const { added } = compareToBaseline([copy], baseline([copyFingerprint(original)]));

    expect(added).toHaveLength(1);
  });
});

describe("auditCatalogs", () => {
  it("passes catalogs with identical keys", () => {
    const audit = auditCatalogs({
      en: { title: "Title", save: "Save" },
      de: { title: "Titel", save: "Speichern" },
    });

    expect(audit.referenceLocale).toBe("en");
    expect(audit.errorCount).toBe(0);
    expect(audit.warningCount).toBe(0);
    expect(audit.issues).toEqual([]);
    expect(audit.keyCounts).toEqual({ en: 2, de: 2 });
  });

  it("reports each missing key as an error", () => {
    const audit = auditCatalogs({
      en: { alpha: "A", beta: "B", gamma: "C" },
      de: { alpha: "A" },
    });

    expect(audit.errorCount).toBe(2);
    expect(audit.issues).toEqual([{ locale: "de", kind: "missing", keys: ["beta", "gamma"] }]);
  });

  it("warns about extra keys without failing the audit", () => {
    const audit = auditCatalogs({
      en: { alpha: "A" },
      de: { alpha: "A", legacy: "Alt" },
    });

    expect(audit.errorCount).toBe(0);
    expect(audit.warningCount).toBe(1);
    expect(audit.issues).toEqual([{ locale: "de", kind: "extra", keys: ["legacy"] }]);
  });

  it("warns about empty and whitespace-only values", () => {
    const audit = auditCatalogs({
      en: { alpha: "A", beta: "B" },
      de: { alpha: "A", beta: "   " },
    });

    expect(audit.errorCount).toBe(0);
    expect(audit.warningCount).toBe(1);
    expect(audit.issues).toEqual([{ locale: "de", kind: "empty", keys: ["beta"] }]);
  });

  it("does not treat a non-string value as an empty translation", () => {
    const german: Catalog = { alpha: "A", nested: { label: "Titel" } };
    const audit = auditCatalogs({ en: { alpha: "A", nested: { label: "Title" } }, de: german });

    expect(audit.issues).toEqual([]);
    expect(audit.warningCount).toBe(0);
  });

  it("falls back to the first locale when en.json is absent", () => {
    const audit = auditCatalogs({
      fr: { alpha: "A", beta: "B" },
      de: { alpha: "A" },
    });

    expect(audit.referenceLocale).toBe("fr");
    expect(audit.errorCount).toBe(1);
    expect(audit.issues).toEqual([{ locale: "de", kind: "missing", keys: ["beta"] }]);
  });

  it("counts every key as extra when the reference catalog is empty", () => {
    const audit = auditCatalogs({ en: {}, de: { alpha: "A" } });

    expect(audit.referenceLocale).toBe("en");
    expect(audit.errorCount).toBe(0);
    expect(audit.issues).toEqual([{ locale: "de", kind: "extra", keys: ["alpha"] }]);
  });

  it("handles an empty catalog map without inventing a reference locale", () => {
    const audit = auditCatalogs({});

    expect(audit.referenceLocale).toBeNull();
    expect(audit.keyCounts).toEqual({});
    expect(audit.issues).toEqual([]);
    expect(audit.errorCount + audit.warningCount).toBe(0);
  });

  it("audits every non-reference locale", () => {
    const audit = auditCatalogs({
      en: { alpha: "A", beta: "B" },
      de: { alpha: "A" },
      fr: { alpha: "A", beta: "B" },
      es: { beta: "B" },
    });

    expect(audit.errorCount).toBe(2);
    expect(audit.issues.map((issue) => issue.locale)).toEqual(["de", "es"]);
  });
});

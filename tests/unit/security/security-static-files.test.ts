/**
 * @file tests/unit/security/security-static-files.test.ts
 * @description Production deployment header guidance and RFC 9116 security.txt compliance.
 *
 * Features:
 * - deployment-header-guidance: merged suite preserved verbatim under its stem describe
 * - security-txt: merged suite preserved verbatim under its stem describe
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("deployment-header-guidance", () => {
  const docPath = join(process.cwd(), "docs/guides/deployment/production-deployment.mdx");
  const doc = readFileSync(docPath, "utf8");
  const nginxBlocks = [...doc.matchAll(/```[^\n]*\n([\s\S]*?)```/g)]
    .map((match) => match[1])
    .filter((block) => block.includes("server_tokens"))
    .join("\n");

  describe("production deployment header guidance", () => {
    it("disables server tokens and upstream fingerprints", () => {
      expect(nginxBlocks).toMatch(/^\s*server_tokens\s+off;\s*$/m);
      expect(nginxBlocks).toMatch(/^\s*proxy_hide_header\s+X-Powered-By;\s*$/m);
      expect(doc).toContain("passenger_show_version_in_header off");
    });

    it("does not duplicate application-owned security headers in nginx", () => {
      const appOwned = [
        "Content-Security-Policy",
        "X-Frame-Options",
        "X-Content-Type-Options",
        "Referrer-Policy",
        "Strict-Transport-Security",
      ];
      for (const header of appOwned) {
        expect(
          nginxBlocks,
          `${header} is emitted by SveltyCMS and must not be duplicated`,
        ).not.toMatch(new RegExp(`^\\s*add_header\\s+${header}\\b`, "m"));
      }
    });
  });
});

describe("security-txt", () => {
  const SECURITY_TXT = readFileSync(
    join(process.cwd(), "static", ".well-known", "security.txt"),
    "utf8",
  );

  function field(name: string): string[] {
    const re = new RegExp(`^${name}:\\s*(.+)$`, "gm");
    return [...SECURITY_TXT.matchAll(re)].map((m) => m[1].trim());
  }

  describe("security.txt (RFC 9116)", () => {
    it("exposes at least one Contact URL", () => {
      const contacts = field("Contact");
      expect(contacts.length).toBeGreaterThan(0);
      expect(contacts.every((c) => c.startsWith("https://"))).toBe(true);
    });

    it("declares each directive at most once", () => {
      for (const name of ["Contact", "Expires", "Policy", "Preferred-Languages", "Canonical"]) {
        expect(field(name).length, name).toBeLessThanOrEqual(1);
      }
    });

    it("has an Expires date in RFC 3339 format within one year (RFC requirement)", () => {
      const expires = field("Expires")[0];
      expect(expires).toBeDefined();
      expect(expires).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
      const exp = new Date(expires);
      expect(Number.isNaN(exp.getTime())).toBe(false);
      const now = new Date();
      expect(exp.getTime()).toBeGreaterThan(now.getTime());
      expect(exp.getTime() - now.getTime()).toBeLessThanOrEqual(366 * 24 * 60 * 60 * 1000);
    });

    it("declares Preferred-Languages and Canonical", () => {
      expect(field("Preferred-Languages")[0]).toBe("en");
      expect(field("Canonical")[0]).toMatch(
        /^https:\/\/sveltycms\.com\/\.well-known\/security\.txt$/,
      );
    });

    it("links the full policy (SECURITY.md)", () => {
      const policy = field("Policy")[0] ?? "";
      expect(policy).toMatch(/^https:\/\//);
      expect(policy).toMatch(/SECURITY\.md/);
    });

    it("does not declare a hall-of-fame acknowledgments URL", () => {
      expect(field("Acknowledgments")).toEqual([]);
      expect(SECURITY_TXT).not.toContain("hall-of-fame");
    });

    it("keeps required field values non-empty", () => {
      for (const name of ["Contact", "Expires", "Policy", "Preferred-Languages", "Canonical"]) {
        const values = field(name);
        expect(values.length).toBeGreaterThan(0);
        expect(values.every((value) => value.length > 0)).toBe(true);
      }
    });

    it("uses GitHub Security Advisories as the only intake channel", () => {
      const contacts = field("Contact");
      expect(contacts).toEqual(["https://github.com/SveltyCMS/SveltyCMS/security/advisories"]);
      expect(SECURITY_TXT).not.toContain("mailto:");
      expect(SECURITY_TXT).not.toContain("sveltycms.org");
    });
  });
});

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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

/**
 * @file tests/unit/utils/theme-merge.test.ts
 * @description Regression tests for the CSS style-injection guard in
 * sanitizeCss and resolveLoginBranding — scriptable CSS payloads are blocked,
 * harmless custom CSS passes through.
 */

import { describe, it, expect } from "vitest";
import {
  resolveLoginBranding,
  sanitizeCss,
  type TenantAdminThemeConfig,
} from "@src/utils/theme-merge";

function branded(customCss: string): TenantAdminThemeConfig {
  return {
    name: "test",
    features: { brandedLogin: true },
    customCss,
  };
}

describe("sanitizeCss — direct unit checks", () => {
  it("returns undefined for empty or omitted input", () => {
    expect(sanitizeCss()).toBeUndefined();
    expect(sanitizeCss("")).toBeUndefined();
  });

  it("rejects </style> breakout payloads across case variants", () => {
    expect(sanitizeCss("body{color:#fff}</style><script>alert(1)</script>")).toBeUndefined();
    expect(sanitizeCss("body{color:#fff}</STYLE>")).toBeUndefined();
    expect(sanitizeCss("body{color:#fff}</style >")).toBeUndefined();
  });

  it("rejects <script> tags across case variants", () => {
    expect(sanitizeCss("<script>alert(1)</script>")).toBeUndefined();
    expect(sanitizeCss("<SCRIPT src='https://evil.example/x.js'></SCRIPT>")).toBeUndefined();
  });

  it("rejects @import directives across case and whitespace variants", () => {
    expect(sanitizeCss("@import url('https://evil.example/a.css');")).toBeUndefined();
    expect(sanitizeCss("@IMPORT 'https://evil.example/a.css';")).toBeUndefined();
    expect(sanitizeCss("  @Import\turl(evil.css);")).toBeUndefined();
  });

  it("rejects behavior: declarations across case and whitespace variants", () => {
    expect(sanitizeCss("body{behavior:url(xss.htc)}")).toBeUndefined();
    expect(sanitizeCss("body{BEHAVIOR:url(xss.htc)}")).toBeUndefined();
    expect(sanitizeCss("body{Behavior \t : url(xss.htc)}")).toBeUndefined();
  });

  it("rejects javascript:, vbscript:, expression(, and unsafe data: URIs", () => {
    expect(sanitizeCss("body{background:url(JaVaScRiPt :alert(1))}")).toBeUndefined();
    expect(sanitizeCss("body{background:url(VbScript:msgbox(1))}")).toBeUndefined();
    expect(sanitizeCss("body{width:EXPRESSION (alert(1))}")).toBeUndefined();
    expect(
      sanitizeCss("body{background:url(DATA : IMAGE/SVG+xml;base64,PHN2Zz4=)}"),
    ).toBeUndefined();
    expect(sanitizeCss("body{background:url(data:text/html;base64,PHNjcmlwdD4=)}")).toBeUndefined();
  });

  it("accepts safe CSS unchanged", () => {
    const safe =
      ":root{--brand:#111} .card{color:oklch(65% 0.2 260deg);padding:1rem;background:url(data:font/woff2;base64,d09GMg==)}";
    expect(sanitizeCss(safe)).toBe(safe);
  });
});

describe("resolveLoginBranding — CSS style-injection guard", () => {
  it("blocks javascript: in url()", () => {
    const out = resolveLoginBranding(branded("body{background:url(javascript:alert(1))}"), "X");
    expect(out.customCss).toBeUndefined();
  });

  it("blocks vbscript: in url()", () => {
    const out = resolveLoginBranding(branded("body{background:url(vbscript:msgbox(1))}"), "X");
    expect(out.customCss).toBeUndefined();
  });

  it("blocks data:image/svg+xml and data:text/html", () => {
    expect(
      resolveLoginBranding(branded("body{background:url(data:image/svg+xml;base64,PHN2Zz4=)}"), "X")
        .customCss,
    ).toBeUndefined();
    expect(
      resolveLoginBranding(branded("body{background:url(data:text/html;base64,PHNjcmlwdD4=)}"), "X")
        .customCss,
    ).toBeUndefined();
  });

  it("blocks IE expression()", () => {
    expect(
      resolveLoginBranding(branded("body{width:expression(alert(1))}"), "X").customCss,
    ).toBeUndefined();
  });

  it("keeps harmless custom CSS", () => {
    const css = "body{background:#fff;color:#333} .btn{color:red}";
    expect(resolveLoginBranding(branded(css), "X").customCss).toBe(css);
  });

  it("keeps harmless data: URI fonts (not image/svg or text/html)", () => {
    const css = "@font-face{src:url(data:font/woff2;base64,d09GMg==) format('woff2')}";
    expect(resolveLoginBranding(branded(css), "X").customCss).toBe(css);
  });
});

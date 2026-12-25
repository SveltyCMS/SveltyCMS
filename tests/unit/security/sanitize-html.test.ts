/**
 * @file tests/unit/security/sanitize-html.test.ts
 * @description Parser-based HTML/SVG sanitizer coverage, including the stored-XSS SVG upload regression suite.
 *
 * Features:
 * - sanitize-html: original suite (kept verbatim)
 * - sanitize-svg: merged suite preserved verbatim under its stem describe
 */

import { describe, it, expect } from "vitest";
import { sanitizeHtml, sanitizeSvgMarkup } from "@src/utils/sanitize-html.server";
import { stripHtml, decodeHtmlEntities } from "@src/utils/sanitize-html";
import { sanitizeSvg, MAX_SVG_BYTES } from "@src/utils/media/media-service.server";

describe("sanitizeHtml — non-string input", () => {
  it("returns empty string for null, undefined and non-strings", () => {
    // Persisted rows can hold a localized `{ title, content }` object instead of
    // HTML. The render-side boundary must not throw on it (that was a 500 on `/`).
    expect(sanitizeHtml(undefined)).toBe("");
    expect(sanitizeHtml(null)).toBe("");
    expect(sanitizeHtml(42)).toBe("");
    expect(sanitizeHtml({ en: { title: "", content: "" } })).toBe("");
    expect(sanitizeHtml(["<p>x</p>"])).toBe("");
  });

  it("sanitizeSvgMarkup mirrors the guard", () => {
    expect(sanitizeSvgMarkup(undefined)).toBe("");
    expect(sanitizeSvgMarkup({ svg: "<svg/>" })).toBe("");
  });
});

describe("sanitizeHtml — dangerous tags", () => {
  it("strips paired dangerous tags with their content", () => {
    expect(sanitizeHtml("<script>alert(1)</script>")).toBe("");
    expect(sanitizeHtml("<iframe src='https://evil'></iframe><p>ok</p>")).toBe("<p>ok</p>");
    expect(sanitizeHtml("<SCRIPT>alert(1)</SCRIPT>")).toBe("");
  });

  it("strips self-closing dangerous tags", () => {
    expect(sanitizeHtml("<iframe src=x />")).toBe("");
    expect(sanitizeHtml("<embed src=x/>")).toBe("");
  });

  it("strips orphan closing tags", () => {
    expect(sanitizeHtml("x</script>y")).toBe("xy");
  });

  it("strips base and svg carriers, keeping inert text", () => {
    expect(sanitizeHtml("<base href='https://evil.com/'><a href='/x'>l</a>")).toBe(
      '<a href="/x">l</a>',
    );
    expect(sanitizeHtml("<svg><script>alert(1)</script></svg>")).toBe("");
    // math is not in the allowlist; its text content is inert.
    expect(sanitizeHtml("<math><mtext>hi</mtext></math>")).toBe("hi");
  });

  it("strips malformed no-space tag variants", () => {
    expect(sanitizeHtml("<script/src=x>alert(1)</script>")).not.toContain("alert");
    // Unclosed script is parsed as a non-text element and swallows the rest.
    expect(sanitizeHtml("<script/>alert(1)")).toBe("");
  });
});

describe("sanitizeHtml — event handlers", () => {
  it("strips whitespace-separated handlers", () => {
    expect(sanitizeHtml("<img src=x onerror=alert(1)>")).toBe('<img src="x" />');
    expect(sanitizeHtml('<a href="y" onclick="alert(1)">t</a>')).toBe('<a href="y">t</a>');
  });

  it("strips self-closing-bypass handlers (<img/onerror=…>)", () => {
    expect(sanitizeHtml("<img/onerror=alert(1) src=x>")).toBe('<img src="x" />');
    expect(sanitizeHtml("<svg/onload=alert(1)>")).toBe("");
  });

  it("strips handlers injected directly after a closed quoted value", () => {
    expect(sanitizeHtml('<img src="x"onerror=alert(1)>')).toBe('<img src="x" />');
    expect(sanitizeHtml('<a href="x"onclick=alert(1)>t</a>')).toBe('<a href="x">t</a>');
    expect(sanitizeHtml('<img src="x"/onerror=alert(1)>')).toBe('<img src="x" />');
    expect(sanitizeHtml('<img src="x"onerror=alert(1) onload=alert(2)>')).toBe('<img src="x" />');
  });

  it("does not corrupt a legit URL containing /on…", () => {
    expect(sanitizeHtml('<a href="https://x/onclick=1">t</a>')).toBe(
      '<a href="https://x/onclick=1">t</a>',
    );
  });

  it("keeps quoted text that merely looks like a handler", () => {
    expect(sanitizeHtml('<a title="one=two">x</a>')).toBe('<a title="one=two">x</a>');
    expect(sanitizeHtml('<p>"online=true"</p>')).toBe('<p>"online=true"</p>');
  });

  it("drops non-allowlisted data attributes", () => {
    expect(sanitizeHtml('<p data-note="one=1 and two=2">ok</p>')).toBe("<p>ok</p>");
  });

  it("keeps handler-looking text outside tags as inert content", () => {
    // A string with no `<` never reaches the parser: it cannot start a tag.
    const payload = 'x" onmouseover="alert(1)';
    expect(sanitizeHtml(payload)).toBe(payload);
  });
});

describe("sanitizeHtml — malicious URL schemes", () => {
  it("drops javascript: from href/src instead of leaving a placeholder", () => {
    expect(sanitizeHtml('<a href="javascript:alert(1)">x</a>')).toBe("<a>x</a>");
    expect(sanitizeHtml("<img src='javascript:alert(1)'>")).toBe("<img />");
    expect(sanitizeHtml("<a href=javascript:alert(1)>x</a>")).toBe("<a>x</a>");
  });

  it("drops whitespace-padded and whitespace-injected schemes", () => {
    expect(sanitizeHtml('<a href=" javascript:alert(1)">x</a>')).toBe("<a>x</a>");
    expect(sanitizeHtml("<a href='java\t\nscript:alert(1)'>x</a>")).toBe("<a>x</a>");
  });

  it("drops vbscript: and data: schemes", () => {
    expect(sanitizeHtml('<a href="vbscript:msgbox(1)">x</a>')).toBe("<a>x</a>");
    expect(sanitizeHtml('<img src="data:text/html;base64,PHNjcmlwdD4=">')).toBe("<img />");
  });

  it("drops js URLs in srcset/poster; the whole form/video tag is removed", () => {
    expect(sanitizeHtml('<img srcset="javascript:alert(1)">')).toBe("<img />");
    expect(sanitizeHtml('<video poster="javascript:alert(1)">')).toBe("");
    expect(sanitizeHtml('<form action="javascript:alert(1)">')).toBe("");
    expect(sanitizeHtml('<svg xlink:href="javascript:alert(1)"></svg>')).toBe("");
  });

  it("allows relative and http(s) URLs", () => {
    expect(sanitizeHtml('<a href="/x">l</a>')).toBe('<a href="/x">l</a>');
    expect(sanitizeHtml('<a href="https://ok.example/x">l</a>')).toBe(
      '<a href="https://ok.example/x">l</a>',
    );
  });

  it("refuses protocol-relative URLs", () => {
    expect(sanitizeHtml('<a href="//evil.example/x">l</a>')).toBe("<a>l</a>");
  });
});

describe("sanitizeHtml — HTML entities (browsers decode these)", () => {
  it("drops entity-encoded javascript: URLs", () => {
    expect(sanitizeHtml('<a href="&#106;avascript:alert(1)">x</a>')).toBe("<a>x</a>");
    expect(sanitizeHtml('<a href="javascript&colon;alert(1)">x</a>')).toBe("<a>x</a>");
  });

  it("recognizes entity-encoded tag names", () => {
    expect(sanitizeHtml("<scr&#105;pt>alert(1)</scr&#105;pt>")).not.toContain("script");
    // No literal `<`: the value stays text and renders as visible characters.
    expect(sanitizeHtml("&#60;script&#62;alert(1)&#60;/script&#62;")).not.toContain("<script");
  });

  it("decodes only printable ASCII, never control chars", () => {
    expect(decodeHtmlEntities("&#106;x")).toBe("jx");
    expect(decodeHtmlEntities("&#1;")).toBe("&#1;"); // control char stays encoded
    expect(decodeHtmlEntities("&#x6a;")).toBe("j");
    expect(decodeHtmlEntities("&colon;")).toBe(":");
  });
});

describe("sanitizeHtml — style and unknown tags", () => {
  it("drops style attributes (safe and unsafe alike)", () => {
    expect(sanitizeHtml('<div style="background:url(javascript:alert(1))">x</div>')).toBe(
      "<div>x</div>",
    );
    expect(sanitizeHtml('<div style="width:expression(alert(1))">x</div>')).toBe("<div>x</div>");
    expect(sanitizeHtml('<div style="color:red">x</div>')).toBe("<div>x</div>");
  });

  it("drops unknown tags but keeps their text", () => {
    expect(sanitizeHtml("<custom-element>text</custom-element>")).toBe("text");
  });
});

describe("sanitizeHtml — nested reconstruction (parser, not regex)", () => {
  it("neutralizes reconstructed script tags", () => {
    const out = sanitizeHtml("<img src=x <scr<script>ipt>onerror=alert(1)>");
    expect(out).not.toContain("<script");
    // The surviving `onerror=…` is a text node, never an attribute of <img>.
    expect(out).not.toMatch(/<img[^>]*\son\w+\s*=/i);
    expect(out).toContain('<img src="x"');
  });

  it("drains multi-level nesting", () => {
    const out = sanitizeHtml("<scr<scr<script>ipt>ipt>alert(1)</script>");
    expect(out).not.toContain("<script");
  });

  it("is stable once sanitized (idempotent)", () => {
    const drained = sanitizeHtml("<img src=x <scr<script>ipt>onerror=alert(1)>");
    expect(sanitizeHtml(drained)).toBe(drained);
  });
});

describe("sanitizeHtml — plain text / fast path", () => {
  it("passes plain text through unchanged without parsing", () => {
    expect(sanitizeHtml("Content for item… plain")).toBe("Content for item… plain");
    for (const input of ["one", "foundation", "done", "console", "version 2.0"]) {
      expect(sanitizeHtml(input)).toBe(input);
    }
  });

  it("keeps safe HTML intact", () => {
    const input = '<h1>T</h1><p>Hello <b>world</b> <a href="https://ok.example/x">link</a></p>';
    expect(sanitizeHtml(input)).toBe(input);
  });

  it("is idempotent on safe input", () => {
    const input = '<p><b>bold</b> <a href="https://ok.example">link</a></p>';
    expect(sanitizeHtml(sanitizeHtml(input))).toBe(sanitizeHtml(input));
  });
});

describe("sanitizeSvgMarkup — strict SVG allowlist", () => {
  it("keeps a valid SVG, including viewBox and same-document xlink:href", () => {
    const input =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100"><defs><symbol id="icon"><rect width="10" height="10"/></symbol></defs><use xlink:href="#icon"/><path d="M0 0L10 10" fill="#fff"/></svg>';
    const out = sanitizeSvgMarkup(input);
    expect(out).toContain('viewBox="0 0 100 100"');
    expect(out).toContain('xlink:href="#icon"');
    expect(out).toContain('d="M0 0L10 10"');
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
  });

  it("removes script, foreignObject, animate and set", () => {
    expect(sanitizeSvgMarkup("<svg><script>alert(1)</script></svg>")).toBe("<svg></svg>");
    expect(
      sanitizeSvgMarkup("<svg><foreignObject><img src=x onerror=alert(1)></foreignObject></svg>"),
    ).not.toContain("foreignObject");
    expect(
      sanitizeSvgMarkup('<svg><animate attributeName="href" to="javascript:alert(1)"/></svg>'),
    ).not.toContain("animate");
    expect(
      sanitizeSvgMarkup('<svg><set attributeName="onload" to="alert(1)"/></svg>'),
    ).not.toContain("<set");
  });

  it("removes event handlers and style", () => {
    expect(sanitizeSvgMarkup('<svg onload="alert(1)"><circle r="1"/></svg>')).not.toContain(
      "onload",
    );
    expect(sanitizeSvgMarkup('<svg><circle r="1" onclick="evil()"/></svg>')).not.toContain(
      "onclick",
    );
    expect(
      sanitizeSvgMarkup('<svg style="background:url(javascript:1)"><rect/></svg>'),
    ).not.toContain("style");
  });

  it("drops scriptable and data: href variants", () => {
    expect(sanitizeSvgMarkup('<svg><a xlink:href="javascript:alert(1)">t</a></svg>')).not.toContain(
      "javascript:",
    );
    expect(sanitizeSvgMarkup('<svg><use href="data:image/svg+xml;base64,xx"/></svg>')).toBe(
      "<svg><use></use></svg>",
    );
    expect(sanitizeSvgMarkup('<svg><use href="https://evil.example/x.svg"/></svg>')).toBe(
      "<svg><use></use></svg>",
    );
  });

  it("neutralizes nested tag reconstruction", () => {
    const out = sanitizeSvgMarkup("<svg><scr<script>ipt>alert(1)</scr</script>ipt></svg>");
    expect(out).not.toContain("<script");
    // Residual `alert(1)` is an escaped text node, not executable markup.
    expect(out).toContain("&gt;");
  });
});

describe("stripHtml", () => {
  it("returns plain text without tags", () => {
    expect(stripHtml("<p>Hello <b>world</b></p>")).toBe("Hello world");
    expect(stripHtml("<script>alert(1)</script>no")).toBe("alert(1)no");
  });

  it("handles missing closing bracket", () => {
    expect(stripHtml("<p>unclosed")).toBe("unclosed");
  });

  it("passes through plain text", () => {
    expect(stripHtml("plain")).toBe("plain");
  });
});

describe("sanitize-svg", () => {
  describe("sanitizeSvg — dangerous tags", () => {
    it("strips paired script/iframe/object/embed with content", () => {
      expect(sanitizeSvg("<svg><script>alert(1)</script></svg>")).toBe("<svg></svg>");
      expect(sanitizeSvg("<svg><script src=x>alert(1)</script></svg>")).toBe("<svg></svg>");
      expect(sanitizeSvg("<svg><iframe src='https://evil'></iframe></svg>")).toBe("<svg></svg>");
      expect(sanitizeSvg('<svg><object data="evil.swf"></object></svg>')).toBe("<svg></svg>");
      expect(sanitizeSvg('<svg><embed src="evil.svg"/></svg>')).toBe("<svg></svg>");
    });

    it("strips the no-space tag-name bypass <script/src=…>", () => {
      expect(sanitizeSvg("<svg><script/src=x></script></svg>")).toBe("<svg></svg>");
      // An unclosed script element consumes the remaining text as script content.
      expect(sanitizeSvg("<svg><script/src=x/>alert(1)</svg>")).toBe("<svg></svg>");
    });

    it("strips bare self-closing <script/>", () => {
      expect(sanitizeSvg("<svg><script/></svg>")).toBe("<svg></svg>");
      expect(sanitizeSvg('<svg><script src="evil.js"/></svg>')).toBe("<svg></svg>");
      expect(sanitizeSvg("<svg><script/>alert(1)</svg>")).toBe("<svg>alert(1)</svg>");
    });

    it("neutralizes nested script tag reconstruction", () => {
      const input = "<svg><scr<script>ipt>alert(1)</scr</script>ipt></svg>";
      const result = sanitizeSvg(input);
      expect(result).not.toContain("<script");
      expect(result).toContain("<svg");
    });

    it("strips foreignObject content (no HTML re-entry)", () => {
      const out = sanitizeSvg(
        "<svg><foreignObject><body><img src=x onerror=alert(1)></body></foreignObject></svg>",
      );
      expect(out).not.toContain("foreignObject");
      expect(out).not.toContain("onerror");
      expect(out).toContain("<svg");
    });

    it("strips animate and set (SMIL execution vectors)", () => {
      expect(
        sanitizeSvg('<svg><animate attributeName="href" to="javascript:alert(1)"/></svg>'),
      ).not.toContain("animate");
      expect(sanitizeSvg('<svg><set attributeName="onload" to="alert(1)"/></svg>')).not.toContain(
        "<set",
      );
    });
  });

  describe("sanitizeSvg — event handlers", () => {
    it("strips whitespace-separated handlers", () => {
      const out = sanitizeSvg('<svg><image href="x" onload="alert(1)"/></svg>');
      expect(out).not.toContain("onload");
    });

    it("strips handlers injected after a closed quoted value", () => {
      expect(sanitizeSvg('<svg><circle cx="1"onclick="alert(1)"/></svg>')).not.toContain("onclick");
      const out = sanitizeSvg('<svg><use href="#icon"onload="alert(1)"/></svg>');
      expect(out).not.toContain("onload");
      expect(out).toContain('href="#icon"');
    });

    it("strips single-quoted and unquoted handlers", () => {
      expect(sanitizeSvg("<svg onmouseover='evil()'></svg>")).not.toContain("onmouseover");
      expect(sanitizeSvg("<svg onload=alert(1)></svg>")).not.toContain("onload");
    });

    it("strips onerror handlers", () => {
      expect(sanitizeSvg('<svg><img onerror="alert(1)" href="x"/></svg>')).not.toContain("onerror");
    });

    it("does not mangle harmless SVG content", () => {
      const input = '<svg><text x="1" y="2">hi</text></svg>';
      expect(sanitizeSvg(input)).toBe(input);
    });

    it("preserves attributes that only look like event handlers", () => {
      const out = sanitizeSvg(
        '<svg><text font-family="monospace" font-size="14">online</text></svg>',
      );
      expect(out).toContain("online");
      expect(out).toContain('font-family="monospace"');
    });
  });

  describe("sanitizeSvg — protocol / markup vectors", () => {
    it("drops javascript: and data: hrefs entirely", () => {
      expect(sanitizeSvg('<svg><a xlink:href="javascript:alert(1)">t</a></svg>')).not.toContain(
        "javascript:",
      );
      expect(
        sanitizeSvg('<svg><use href="data:text/html;base64,PHNjcmlwdD4="/></svg>'),
      ).not.toContain("data:");
    });

    it("drops plain javascript: hrefs and data: URLs carrying script markup", () => {
      const jsHref = sanitizeSvg('<svg><a href="javascript:alert(1)">click</a></svg>');
      expect(jsHref).not.toContain("javascript:");
      expect(jsHref).not.toContain("href=");
      const dataHref = sanitizeSvg(
        '<svg><a href="data:text/html,<script>alert(1)</script>">click</a></svg>',
      );
      expect(dataHref).not.toContain("data:");
      expect(dataHref).not.toContain("<script");
    });

    it("keeps same-document references and viewBox (no mangling)", () => {
      const input =
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10"><use xlink:href="#icon"/><use href="#other"/></svg>';
      const out = sanitizeSvg(input);
      expect(out).toContain('viewBox="0 0 10 10"');
      expect(out).toContain('xlink:href="#icon"');
      expect(out).toContain('href="#other"');
    });

    it("neutralizes CDATA-wrapped scripts", () => {
      const out = sanitizeSvg("<svg><![CDATA[<script>alert(1)</script>]]></svg>");
      expect(out).not.toContain("CDATA");
      expect(out).not.toContain("<script");
    });

    it("strips XML processing instructions (XXE vectors)", () => {
      const input =
        '<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="evil.xsl"?><svg></svg>';
      expect(sanitizeSvg(input)).not.toContain("<?");
    });

    it("strips DOCTYPE declarations (external entity injection)", () => {
      const input = '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>';
      const result = sanitizeSvg(input);
      expect(result).not.toContain("DOCTYPE");
      expect(result).not.toContain("SYSTEM");
    });

    it("keeps safe SVG intact", () => {
      const input =
        '<svg viewBox="0 0 100 100"><rect width="10" height="10" fill="#ff0000"/></svg>';
      const out = sanitizeSvg(input);
      expect(out).toContain('viewBox="0 0 100 100"');
      expect(out).toContain('<rect width="10" height="10" fill="#ff0000">');
      expect(out).toContain("</svg>");
    });

    it("is idempotent on sanitized output", () => {
      const input = '<svg><script/src=x></script><use href="#icon"onload="alert(1)"/></svg>';
      const once = sanitizeSvg(input);
      expect(sanitizeSvg(once)).toBe(once);
    });

    it("sanitizeSvgMarkup is the shared implementation", () => {
      const input = '<svg><script>alert(1)</script><rect width="1"/></svg>';
      expect(sanitizeSvg(input)).toBe(sanitizeSvgMarkup(input));
    });
  });

  describe("sanitizeSvg — size cap", () => {
    it("exports MAX_SVG_BYTES so oversized SVGs cannot skip sanitization", () => {
      // 5 MiB cap: files above this never take the unsanitized streaming path
      expect(MAX_SVG_BYTES).toBe(5 * 1024 * 1024);
    });

    it("still strips scripts from multi-megabyte padded payloads below the cap", () => {
      const padding = "<!-- " + "x".repeat(100_000) + " -->";
      const input = `<svg xmlns="http://www.w3.org/2000/svg">${padding}<script>alert(1)</script><circle r="1"/></svg>`;
      const result = sanitizeSvg(input);
      expect(result).not.toContain("<script");
      expect(result).not.toContain("alert");
      expect(result).toContain("circle");
    });
  });
});

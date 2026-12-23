/**
 * @file tests/unit/routes/preview-guard.test.ts
 * @description Behavioural tests for the draft-mode handshake `GET /api/preview`
 * and its open-redirect guard.
 *
 * Features:
 * - load-contract: a valid token sets both draft cookies and redirects (307)
 * - failure-path: missing/invalid tokens and open-redirect attempts are refused
 * - concurrency: two parallel handshakes keep their own cookies and target
 * - handshake guard accepts normal relative slugs and rejects external targets
 * - localized payload reduction and rich-text flattening for the preview iframe
 *
 * The preview service is the boundary (signed-token verification); the cookie
 * jar and redirect are exercised for real.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@src/services/content/preview-service", () => ({
  previewService: {
    validateToken: vi.fn(),
  },
}));

import { previewService } from "@src/services/content/preview-service";
import { buildPreviewPayload } from "@src/plugins/editable-website/protocol";
import { GET } from "../../../src/routes/api/preview/+server";

const mockValidate = vi.mocked(previewService.validateToken);

type PreviewEvent = Parameters<typeof GET>[0];

/** Minimal cookie jar that records every `set` for assertions. */
function makeCookies() {
  const jar = new Map<string, string>();
  return {
    jar,
    set: vi.fn((name: string, value: string) => {
      jar.set(name, value);
    }),
  };
}

function makeEvent(
  search: string,
  cookies = makeCookies(),
  protocol = "http:",
): { event: PreviewEvent; cookies: ReturnType<typeof makeCookies> } {
  const url = new URL(`http://localhost/api/preview${search}`);
  url.protocol = protocol;
  return {
    event: { url, cookies } as unknown as PreviewEvent,
    cookies,
  };
}

function redirectTarget(err: unknown): { status: number; location: string } {
  const value = err as { status?: number; location?: string };
  if (typeof value.status !== "number" || typeof value.location !== "string") {
    throw new Error(`expected a redirect, received ${String(err)}`);
  }
  return { status: value.status, location: value.location };
}

/** Await a handler that may return synchronously, and return its redirect target. */
async function redirectOf(response: ReturnType<typeof GET>): Promise<{
  status: number;
  location: string;
}> {
  try {
    await response;
  } catch (err) {
    return redirectTarget(err);
  }
  throw new Error("expected a redirect, received a response");
}

describe("GET /api/preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockValidate.mockReturnValue({
      valid: true,
      userId: "u1",
      tenantId: "t1",
      entryId: "entry-1",
    });
  });

  it("sets the draft cookies and redirects to the requested target", async () => {
    const { event, cookies } = makeEvent("/?preview_token=tok-1&slug=blog/draft-post");

    const target = await redirectOf(GET(event));

    expect(target.status).toBe(307);
    expect(target.location).toBe("/blog/draft-post?preview_token=tok-1");
    expect(cookies.jar.get("cms_draft_mode")).toBe("true");
    expect(cookies.jar.get("cms_preview_entry")).toBe("entry-1");
    // H6: the token is audience-bound to the serving host, so the validator receives
    // the request hostname as `expectedAudience` (2nd arg stays undefined).
    expect(mockValidate).toHaveBeenCalledWith("tok-1", undefined, "localhost");
  });

  it("accepts a normal relative slug in the handshake", async () => {
    const { event } = makeEvent(`/?preview_token=tok&slug=${encodeURIComponent("/blog/my-post")}`);

    const target = await redirectOf(GET(event));

    expect(target.location).toContain("/blog/my-post");
    expect(target.status).toBe(307);
  });

  it("refuses a missing token", async () => {
    const { event, cookies } = makeEvent("");

    await expect(GET(event)).rejects.toMatchObject({ status: 400 });
    expect(cookies.set).not.toHaveBeenCalled();
    expect(mockValidate).not.toHaveBeenCalled();
  });

  it("refuses an invalid or expired token without setting cookies", async () => {
    mockValidate.mockReturnValue({ valid: false, userId: "", tenantId: "", entryId: "" });
    const { event, cookies } = makeEvent("/?preview_token=stale");

    await expect(GET(event)).rejects.toMatchObject({ status: 401 });
    expect(cookies.set).not.toHaveBeenCalled();
  });

  it.each([
    "//evil.example",
    "https://evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "//evil.com",
    "http://evil.com",
    "https://evil.com/x",
  ])("refuses the open-redirect target %s", async (slug) => {
    const { event } = makeEvent(`/?preview_token=tok-1&slug=${encodeURIComponent(slug)}`);

    await expect(GET(event)).rejects.toMatchObject({ status: 400 });
  });

  it("keeps each of two concurrent handshakes on its own target and cookie jar", async () => {
    mockValidate.mockImplementation((token: string) => ({
      valid: true,
      userId: "u1",
      tenantId: "t1",
      entryId: `entry-${token}`,
    }));

    const first = makeEvent("/?preview_token=one&slug=alpha");
    const second = makeEvent("/?preview_token=two&slug=beta");

    const [firstTarget, secondTarget] = await Promise.all([
      redirectOf(GET(first.event)),
      redirectOf(GET(second.event)),
    ]);

    expect(firstTarget.location).toBe("/alpha?preview_token=one");
    expect(secondTarget.location).toBe("/beta?preview_token=two");
    expect(first.cookies.jar.get("cms_preview_entry")).toBe("entry-one");
    expect(second.cookies.jar.get("cms_preview_entry")).toBe("entry-two");
  });
});

const previewSchema = {
  _id: "pages",
  name: "Pages",
  fields: [
    { db_fieldName: "title", translated: true, type: "text" },
    { db_fieldName: "body", translated: true, type: "richtext", widget: { Name: "RichText" } },
    { db_fieldName: "hero", translated: false, type: "richtext", widget: { Name: "RichText" } },
    { db_fieldName: "summary", translated: false, type: "text" },
  ],
};

const previewEntry = {
  _id: "entry-1",
  title: { en: "Hello", de: "Hallo" },
  body: {
    en: { title: "Body", content: "<p>English</p>" },
    de: { title: "Inhalt", content: "<p>Deutsch</p>" },
  },
  hero: { title: "Hero", content: "<p>Always</p>" },
  summary: "Plain",
};

describe("buildPreviewPayload", () => {
  it("keeps only the current language for translated fields", () => {
    const payload = buildPreviewPayload(previewEntry, "de", previewSchema);

    expect(payload.title).toBe("Hallo");
    expect(payload.body).toBe("<p>Deutsch</p>");
    expect(payload.hero).toBe("<p>Always</p>");
    expect(payload.summary).toBe("Plain");
    expect(payload._id).toBe("entry-1");
  });

  it("never sends a multi-language object to the site renderer", () => {
    const payload = buildPreviewPayload(previewEntry, "en", previewSchema);

    expect(payload.title).toBe("Hello");
    expect(payload.body).toBe("<p>English</p>");
    expect(JSON.stringify(payload)).not.toContain('"languages"');
    expect(payload.body).not.toEqual(previewEntry.body);
  });

  it("falls back to the source language when the requested one is absent", () => {
    const payload = buildPreviewPayload(previewEntry, "fr", previewSchema);
    expect(payload.title).toBe("Hello");
    expect(payload.body).toBe("<p>English</p>");
  });
});

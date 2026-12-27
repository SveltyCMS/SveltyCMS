/**
 * @file tests/unit/routes/preview-authorize-server.test.ts
 * @description Behavioural tests for Live Preview authorization on
 * `POST /api/preview/authorize` and its public-middleware `POST /api/preview`
 * entry point.
 *
 * Features:
 * - load-contract: a signed preview URL is returned for a schema + entry
 * - failure-path: CSRF, anonymous, malformed body, missing fields, no secret
 * - concurrency: parallel authorizations keep their own entry/target
 * - editors/reviewers are authorized by the handler's own collection-read check
 * - the first use bootstraps the preview signing secret
 *
 * The preview service and the license gate are boundaries; guard ordering,
 * CSRF wiring and error mapping run for real.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@src/services/content/preview-service", () => ({
  previewService: {
    generatePreviewUrl: vi.fn(),
    ensurePreviewSecret: vi.fn().mockResolvedValue(true),
  },
}));

vi.mock("@src/plugins/editable-website/license-gate.server", () => ({
  requireEditableWebsiteLicense: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@utils/security/csrf-utils", () => ({
  validateCsrfForRequest: vi.fn(),
}));

vi.mock("@src/services/core/settings-service", () => ({
  getPublicSettingSync: vi.fn(() => undefined),
  getPrivateSettingSync: vi.fn(() => undefined),
}));

// The route gates preview authorization on `collections:read`; grant it per
// test so these suites can exercise both the authorization contract and the
// RBAC refusal branch.
vi.mock("@src/databases/auth/permissions", () => ({
  hasPermissionWithRoles: vi.fn(() => true),
}));

import { previewService } from "@src/services/content/preview-service";
import { requireEditableWebsiteLicense } from "@src/plugins/editable-website/license-gate.server";
import { validateCsrfForRequest } from "@utils/security/csrf-utils";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import { POST } from "../../../src/routes/api/preview/authorize/+server";
import { POST as previewPOST } from "../../../src/routes/api/preview/+server";

const authorizePOST = POST;
const mockGenerate = vi.mocked(previewService.generatePreviewUrl);
const mockEnsure = vi.mocked(previewService.ensurePreviewSecret);
const mockLicense = vi.mocked(requireEditableWebsiteLicense);
const mockCsrf = vi.mocked(validateCsrfForRequest);
const mockPermission = vi.mocked(hasPermissionWithRoles);
const mockFindById = vi.fn();
const mockGetSchema = vi.fn();

type AuthorizeEvent = Parameters<typeof POST>[0];
type PreviewEvent = Parameters<typeof previewPOST>[0];

function makeCookies() {
  return { set: vi.fn(), get: vi.fn(), delete: vi.fn() };
}

function makeEvent(
  body: unknown,
  options: { user?: unknown; rawBody?: string; url?: URL } = {},
): AuthorizeEvent {
  const url = options.url ?? new URL("http://localhost/api/preview/authorize");
  return {
    request: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: options.rawBody ?? JSON.stringify(body),
    }),
    url,
    locals: {
      user:
        "user" in options
          ? options.user
          : { _id: { toString: () => "u1" }, email: "editor@test.com", role: "editor" },
      tenantId: "t1",
      cms: {
        collections: {
          findById: mockFindById,
          getSchema: mockGetSchema,
        },
      },
    },
    cookies: makeCookies(),
  } as unknown as AuthorizeEvent;
}

const schema = {
  _id: "posts",
  name: "Posts",
  livePreview: true,
  fields: [{ db_fieldName: "slug", widget: { Name: "Input" } }],
};

const entry = { _id: "entry-1", title: "Draft" };

describe("POST /api/preview/authorize", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCsrf.mockReturnValue({ isValid: true } as ReturnType<typeof validateCsrfForRequest>);
    mockLicense.mockResolvedValue({
      active: true,
      daysRemaining: 30,
      hasLicense: true,
    });
    mockEnsure.mockResolvedValue(true);
    mockPermission.mockReturnValue(true);
    mockGenerate.mockReturnValue("https://example.test/posts/draft?preview_token=signed-token");
    mockFindById.mockImplementation(async (_collectionId: string, entryId: string) => ({
      success: true,
      data: { _id: entryId, title: "Draft" },
    }));
    mockGetSchema.mockResolvedValue(schema);
  });

  it("returns a signed preview URL for a schema and entry", async () => {
    const response = await POST(
      makeEvent({ schema, entry, contentLanguage: "en", previewTargetUrl: "/posts/draft" }),
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.previewUrl).toBe("https://example.test/posts/draft?preview_token=signed-token");
    expect(mockGenerate).toHaveBeenCalledWith(
      schema,
      entry,
      "en",
      "t1",
      "u1",
      "/posts/draft",
      "http://localhost",
    );
  });

  it("accepts lean { collectionId, entryId, language } payload without full schema", async () => {
    const response = await POST(
      makeEvent({ collectionId: "col-1", entryId: "entry-1", language: "de" }),
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.previewUrl).toBe("https://example.test/posts/draft?preview_token=signed-token");
    expect(mockFindById).toHaveBeenCalledWith("col-1", "entry-1", expect.any(Object));
    expect(mockGetSchema).toHaveBeenCalledWith("col-1", "t1");
    expect(mockGenerate).toHaveBeenCalledWith(
      schema,
      entry,
      "de",
      "t1",
      "u1",
      undefined,
      "http://localhost",
    );
  });

  it("rejects a failed CSRF check before authenticating", async () => {
    mockCsrf.mockReturnValue({ isValid: false, error: "bad token" } as ReturnType<
      typeof validateCsrfForRequest
    >);

    const response = await POST(makeEvent({ schema, entry }));

    expect(response.status).toBe(403);
    expect(mockLicense).not.toHaveBeenCalled();
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("rejects anonymous and missing users", async () => {
    for (const user of [null, { _id: "anon", isAnonymous: true }]) {
      const response = await POST(makeEvent({ schema, entry }, { user }));
      expect(response.status).toBe(401);
    }
    expect(mockLicense).not.toHaveBeenCalled();
  });

  it("rejects a malformed JSON body and a body missing schema/entry", async () => {
    const malformed = await POST(makeEvent(null, { rawBody: "{not json" }));
    expect(malformed.status).toBe(400);

    const incomplete = await POST(makeEvent({ schema }));
    expect(incomplete.status).toBe(400);

    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("fails closed when the preview secret is not configured", async () => {
    mockGenerate.mockReturnValue("");
    const response = await POST(makeEvent({ schema, entry }));
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(503);
    expect(body.success).toBe(false);
  });

  it("rejects an entry the caller cannot read and never signs it", async () => {
    mockFindById.mockResolvedValueOnce({ success: false, error: new Error("not found") });

    const response = await POST(makeEvent({ schema, entry }));

    expect(response.status).toBe(404);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("rejects a previewTargetUrl whose origin is not allowed", async () => {
    const response = await POST(
      makeEvent({ schema, entry, previewTargetUrl: "https://evil.example/posts/draft" }),
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(403);
    expect(body.success).toBe(false);
    expect(body.code).toBe("FORBIDDEN");
    expect(mockFindById).not.toHaveBeenCalled();
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it("keeps two parallel authorizations on their own entry", async () => {
    mockGenerate.mockImplementation((_schema, currentEntry, _language, _tenant, _user, target) => {
      const id = (currentEntry as { _id: string })._id;
      return `https://example.test/${id}${String(target)}?preview_token=${id}`;
    });

    const [first, second] = await Promise.all([
      POST(makeEvent({ schema, entry: { _id: "entry-a" }, previewTargetUrl: "/a" })),
      POST(makeEvent({ schema, entry: { _id: "entry-b" }, previewTargetUrl: "/b" })),
    ]);

    const [firstBody, secondBody] = (await Promise.all([first.json(), second.json()])) as Array<
      Record<string, unknown>
    >;

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(firstBody.previewUrl).toBe("https://example.test/entry-a/a?preview_token=entry-a");
    expect(secondBody.previewUrl).toBe("https://example.test/entry-b/b?preview_token=entry-b");
  });
});

describe("preview authorization for editors/reviewers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCsrf.mockReturnValue({ isValid: true } as ReturnType<typeof validateCsrfForRequest>);
    mockLicense.mockResolvedValue({
      active: true,
      daysRemaining: 30,
      hasLicense: true,
    });
    mockEnsure.mockResolvedValue(true);
    mockGenerate.mockReturnValue("https://example.test/draft?preview_token=t");
    mockFindById.mockResolvedValue({ success: true, data: { _id: "e1", title: "Draft" } });
    mockGetSchema.mockResolvedValue(schema);
    mockPermission.mockReturnValue(true);
  });

  it("has a public-middleware POST /api/preview entry that bootstraps the secret", async () => {
    const response = await previewPOST(
      makeEvent(
        { collectionId: "pages", entryId: "e1" },
        { url: new URL("http://localhost/api/preview") },
      ) as unknown as PreviewEvent,
    );

    expect(response.status).toBe(200);
    expect(mockEnsure).toHaveBeenCalledTimes(1);
    expect(mockGenerate).toHaveBeenCalledTimes(1);
  });

  it("lets the handler's own collection-read check decide for the alias route", async () => {
    mockPermission.mockReturnValue(true);

    const response = await authorizePOST(
      makeEvent({ collectionId: "pages", entryId: "e1" }) as unknown as Parameters<
        typeof authorizePOST
      >[0],
    );

    expect(response.status).toBe(200);
    expect(mockPermission).toHaveBeenCalled();
  });

  it("rejects a caller without collection read on the handler's own check", async () => {
    mockPermission.mockReturnValue(false);

    const response = await previewPOST(
      makeEvent(
        { collectionId: "pages", entryId: "e1" },
        { url: new URL("http://localhost/api/preview") },
      ) as unknown as PreviewEvent,
    );

    expect(response.status).toBe(403);
    expect(mockGenerate).not.toHaveBeenCalled();
  });
});

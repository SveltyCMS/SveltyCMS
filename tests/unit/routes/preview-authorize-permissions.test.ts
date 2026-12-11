/**
 * @file tests/unit/routes/preview-authorize-permissions.test.ts
 * @description Preview authorization must be reachable by editors/reviewers from
 * the product, and the first use must bootstrap the signing secret.
 *
 * The middleware only lets `/api/preview` through without a static API role map.
 * `POST /api/preview` is therefore the product endpoint; the legacy
 * `/api/preview/authorize` alias keeps working for API/WebMCP callers. Both run
 * the same handler, which enforces the collection-read check itself.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@src/services/content/preview-service", () => ({
  previewService: {
    generatePreviewUrl: vi.fn(),
    ensurePreviewSecret: vi.fn(),
  },
}));

vi.mock("@src/plugins/editable-website/license-gate.server", () => ({
  requireEditableWebsiteLicense: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@utils/security/csrf-utils", () => ({
  validateCsrfForRequest: vi.fn(),
}));

vi.mock("@src/databases/auth/permissions", () => ({
  hasPermissionWithRoles: vi.fn(),
}));

import { previewService } from "@src/services/content/preview-service";
import { requireEditableWebsiteLicense } from "@src/plugins/editable-website/license-gate.server";
import { validateCsrfForRequest } from "@utils/security/csrf-utils";
import { hasPermissionWithRoles } from "@src/databases/auth/permissions";
import { POST as authorizePOST } from "../../../src/routes/api/preview/authorize/+server";
import { POST as previewPOST } from "../../../src/routes/api/preview/+server";

const mockGenerate = vi.mocked(previewService.generatePreviewUrl);
const mockEnsure = vi.mocked(previewService.ensurePreviewSecret);
const mockLicense = vi.mocked(requireEditableWebsiteLicense);
const mockCsrf = vi.mocked(validateCsrfForRequest);
const mockPermission = vi.mocked(hasPermissionWithRoles);
const mockFindById = vi.fn();
const mockGetSchema = vi.fn();

type PreviewEvent = Parameters<typeof authorizePOST>[0];

function makeEvent(body: unknown): PreviewEvent {
  const url = new URL("http://localhost/api/preview");
  return {
    request: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    url,
    locals: {
      user: { _id: { toString: () => "u1" }, email: "editor@test.com", role: "editor" },
      roles: [{ _id: "editor", name: "editor" }],
      tenantId: "t1",
      cms: {
        collections: {
          findById: mockFindById,
          getSchema: mockGetSchema,
        },
      },
    },
    cookies: { set: vi.fn(), get: vi.fn(), delete: vi.fn() },
  } as unknown as PreviewEvent;
}

const schema = { _id: "pages", name: "Pages", livePreview: true, fields: [] };

describe("preview authorization for editors/reviewers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCsrf.mockReturnValue({ isValid: true } as ReturnType<typeof validateCsrfForRequest>);
    mockLicense.mockResolvedValue({ active: true, daysRemaining: 30, hasLicense: true });
    mockEnsure.mockResolvedValue(true);
    mockGenerate.mockReturnValue("https://example.test/draft?preview_token=t");
    mockFindById.mockResolvedValue({ success: true, data: { _id: "e1", title: "Draft" } });
    mockGetSchema.mockResolvedValue(schema);
    mockPermission.mockReturnValue(true);
  });

  it("has a public-middleware POST /api/preview entry that bootstraps the secret", async () => {
    const response = await previewPOST(
      makeEvent({ collectionId: "pages", entryId: "e1" }) as unknown as Parameters<
        typeof previewPOST
      >[0],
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
      makeEvent({ collectionId: "pages", entryId: "e1" }) as unknown as Parameters<
        typeof previewPOST
      >[0],
    );

    expect(response.status).toBe(403);
    expect(mockGenerate).not.toHaveBeenCalled();
  });
});

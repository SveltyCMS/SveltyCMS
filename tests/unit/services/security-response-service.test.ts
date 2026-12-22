/**
 * @file tests/unit/services/security-response-service.test.ts
 * @description Unit tests for the Security Response Service
 *
 * Tests:
 * - XSS pattern detection on read surfaces
 * - Payload verdicts (SQLi, traversal, XSS, benign) through the mutation scan
 * - Threat-level point mapping
 * - Scan reuse (one surface/UA pass per request)
 */

// Mock database to avoid $app/environment issues
vi.mock("@src/databases/db", () => ({
  dbAdapter: {
    settings: {
      get: vi.fn().mockResolvedValue({}),
    },
    collection: { getModel: vi.fn() },
  },
  getDbInitPromise: vi.fn().mockResolvedValue(undefined),
  getDb: vi.fn().mockReturnValue({
    settings: {
      get: vi.fn().mockResolvedValue({}),
    },
    collection: { getModel: vi.fn() },
    isConnected: vi.fn().mockReturnValue(true),
  }),
  isDbConnected: vi.fn().mockReturnValue(true),
  dbInitPromise: Promise.resolve(),
}));

// Spy on the scan helpers (call-through) so scan counts can be asserted.
vi.mock("@src/services/security/threat-scan", { spy: true });

import { securityResponseService } from "@src/services/security/response-service";
import * as threatScan from "@src/services/security/threat-scan";

describe("SecurityResponseService", () => {
  // Helper to create a mock Request object that looks like a web Request
  const createMockRequest = (
    url: string,
    method = "GET",
    headers: Record<string, string> = {},
    body = "",
  ): Request => {
    const requestUrl = new URL(`http://localhost${url}`);
    return {
      url: requestUrl.toString(),
      method,
      headers: new Headers(headers),
      clone: () => ({
        text: async () => body,
      }),
    } as unknown as Request; // Cast to Request type
  };

  describe("XSS Pattern Detection", () => {
    const XSS_PAYLOADS = [
      ["simple script tags", "<script>alert(1)</script>"],
      ["script tags with attributes", '<script src="http://example.com/xss.js"></script>'],
      ["whitespace in closing tag", "<script>alert(1)</script >"],
      ["newline in closing tag", "<script>alert(1)</script\n>"],
      ["invalid characters in closing tag", "<script>alert(1)</script foo>"],
      ["javascript: protocol", '<a href="javascript:alert(1)">'],
      ["onload attributes", "<body onload=alert(1)>"],
    ] as const;

    it.each(XSS_PAYLOADS)("blocks %s with high status", async (_label, payload) => {
      const mockRequest = createMockRequest(`/?q=${payload}`);
      const status = await securityResponseService.analyzeRequest(mockRequest, "127.0.0.1");
      expect(status.level).toBe("high");
      expect(status.action).toBe("block");
      expect(status.reason).toContain("Suspicious payload detected");
    });

    it("should not have a false positive on regular text and return allow status", async () => {
      const mockRequest = createMockRequest("/?q=this is a test with script and other things");
      const status = await securityResponseService.analyzeRequest(mockRequest, "127.0.0.1");
      expect(status.level).toBe("none");
      expect(status.action).toBe("allow");
    });
  });

  describe("Payload verdicts", () => {
    const PAYLOAD_CASES = [
      {
        name: "SQLi quote/drop",
        payload: "'; DROP TABLE users;--",
        level: "critical",
        action: "block",
      },
      { name: "SQLi tautology", payload: "1' OR '1'='1", level: "critical", action: "block" },
      {
        name: "SQLi union select",
        payload: "union select * from users",
        level: "critical",
        action: "block",
      },
      {
        name: "Unix path traversal",
        payload: "../../../etc/passwd",
        level: "high",
        action: "block",
      },
      {
        name: "Windows path traversal",
        payload: "..\\..\\windows\\system32",
        level: "high",
        action: "block",
      },
      {
        name: "XSS attributes",
        payload: '<script src="http://example.com/xss.js"></script>',
        level: "high",
        action: "block",
      },
      {
        name: "XSS whitespace closing tag",
        payload: "<script>alert(1)</script >",
        level: "high",
        action: "block",
      },
      {
        name: "XSS newline closing tag",
        payload: "<script>alert(1)</script\n>",
        level: "high",
        action: "block",
      },
      {
        name: "XSS invalid closing tag",
        payload: "<script>alert(1)</script foo>",
        level: "high",
        action: "block",
      },
      {
        name: "XSS javascript: protocol",
        payload: '<a href="javascript:alert(1)">',
        level: "high",
        action: "block",
      },
      {
        name: "XSS onload attribute",
        payload: "<body onload=alert(1)>",
        level: "high",
        action: "block",
      },
      { name: "Benign prose", payload: "hello world", level: "none", action: "allow" },
      { name: "Benign email", payload: "email@test.com", level: "none", action: "allow" },
      { name: "Benign digits", payload: "12345", level: "none", action: "allow" },
    ] as const;

    it("returns the real level/action verdict for SQLi, traversal, XSS and benign payloads", async () => {
      for (const [index, testCase] of PAYLOAD_CASES.entries()) {
        const body = JSON.stringify({ value: testCase.payload });
        const request = new Request("http://localhost/api/test", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(body)),
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
          },
          body,
        });
        const status = await securityResponseService.analyzeRequest(
          request,
          `198.51.100.${index + 1}`,
        );
        expect({ level: status.level, action: status.action }, testCase.name).toEqual({
          level: testCase.level,
          action: testCase.action,
        });
      }
    });
  });

  describe("getPointsForThreat()", () => {
    it.each([
      ["none", 1],
      ["low", 5],
      ["medium", 20],
      ["high", 50],
      ["critical", 100],
    ] as const)("maps %s to %i points", (level, points) => {
      expect(securityResponseService.getPointsForThreat(level)).toBe(points);
    });
  });

  describe("Scan reuse (one surface/UA pass per request)", () => {
    const isCleanSpy = vi.mocked(threatScan.isCleanRequestSurface);
    const scanUserAgentSpy = vi.mocked(threatScan.scanUserAgent);
    const MOZILLA_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";

    beforeEach(() => {
      vi.clearAllMocks();
      // Production-like: the rate limiter is live, so the /api/ fast allow
      // cannot fire and the scans must be shared with analyzePayload().
      // Private field access mirrors the existing `as any` accessor style.
      (securityResponseService as any)._skipRateLimitMemo = false;
    });

    afterEach(() => {
      (securityResponseService as any)._skipRateLimitMemo = undefined;
    });

    test("clean /api/ GET stays allowed and scans once", async () => {
      const mockRequest = createMockRequest("/api/test?id=1", "GET", {
        "user-agent": MOZILLA_UA,
      });
      const status = await securityResponseService.analyzeRequest(mockRequest, "10.9.0.1");

      expect(status).toEqual({ level: "none", action: "allow" });
      // One pass over pathname + search, one UA scan — not doubled by the
      // unreachable fast-allow branch.
      expect(isCleanSpy).toHaveBeenCalledTimes(2);
      expect(scanUserAgentSpy).toHaveBeenCalledTimes(1);
    });

    test("suspicious UA is still denied and the UA scan runs once", async () => {
      const mockRequest = createMockRequest("/api/test", "GET", { "user-agent": "sqlmap/1.7" });
      const status = await securityResponseService.analyzeRequest(mockRequest, "10.9.0.2");

      expect(status.level).toBe("high");
      expect(status.action).toBe("block");
      expect(status.reason).toContain("Suspicious payload detected");
      expect(isCleanSpy).toHaveBeenCalledTimes(2);
      expect(scanUserAgentSpy).toHaveBeenCalledTimes(1);
    });

    test("non-clean surface is still denied and the surface scans once", async () => {
      const mockRequest = createMockRequest("/?q=<script>alert(1)</script>", "GET", {
        "user-agent": MOZILLA_UA,
      });
      const status = await securityResponseService.analyzeRequest(mockRequest, "10.9.0.3");

      expect(status.level).toBe("high");
      expect(status.action).toBe("block");
      expect(status.reason).toContain("Suspicious payload detected");
      expect(isCleanSpy).toHaveBeenCalledTimes(2);
      expect(scanUserAgentSpy).toHaveBeenCalledTimes(1);
    });

    test("denied write keeps its verdict and adds no surface scans", async () => {
      const body = JSON.stringify({ name: "<img src=x onerror=alert(1)>" });
      const mockRequest = new Request("http://localhost/api/collections", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(body.length),
          "user-agent": MOZILLA_UA,
        },
        body,
      });
      const status = await securityResponseService.analyzeRequest(mockRequest, "10.9.0.4");

      expect(status.level).toBe("high");
      expect(status.action).toBe("block");
      expect(status.reason).toContain("Suspicious payload detected");
      // Mutations never take the surface fast path; only the UA scan runs.
      expect(isCleanSpy).toHaveBeenCalledTimes(0);
      expect(scanUserAgentSpy).toHaveBeenCalledTimes(1);
    });
  });
});

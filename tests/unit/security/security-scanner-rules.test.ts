/**
 * @file tests/unit/security/security-scanner-rules.test.ts
 * @description Regression tests for contract-level AST rules in scan-security-risk.ts.
 *
 * Features:
 * - Verifies `unsigned-cookie-json` catches unverified `JSON.parse(cookies.get(...))`
 * - Verifies `session-without-blocked-check` catches session minting without `user.blocked`
 * - Verifies `raw-user-response` catches unsanitized `json({ user })` responses
 * - Verifies `unscoped-order-idempotency-lookup` catches unscoped order/idempotency queries
 * - Verifies `public-route-method-exemption` catches method-blind `isPublicRoute` checks
 */

import { describe, expect, it } from "vitest";
import { scanAstRisk } from "../../../scripts/security/scan-security-risk";

describe("scanAstRisk contract security rules", () => {
  it("flags unsigned cookie JSON.parse on auth paths and allows HMAC-verified state", () => {
    const vulnerable = `
      export function handleCallback(cookies: { get(k: string): string | undefined }) {
        const raw = cookies.get("oidc_login_state");
        return JSON.parse(raw!);
      }
    `;
    const findings = scanAstRisk("src/routes/api/[...path]/handlers/auth.ts", vulnerable);
    expect(findings.some((f) => f.category === "unsigned-cookie-json")).toBe(true);

    const hardened = `
      export function handleCallback(cookies: { get(k: string): string | undefined }) {
        const raw = cookies.get("oidc_login_state");
        const verified = verifyHmacToken(raw!, "oidc-state");
        return JSON.parse(verified);
      }
    `;
    const clean = scanAstRisk("src/routes/api/[...path]/handlers/auth.ts", hardened);
    expect(clean.some((f) => f.category === "unsigned-cookie-json")).toBe(false);
  });

  it("flags session creation/cache priming without a user.blocked check", () => {
    const vulnerable = `
      export async function handleOidc(auth: any, user: any) {
        const session = await auth.createSession({ user_id: user._id });
        primeSessionMemoryCache(session._id, user, null);
      }
    `;
    const findings = scanAstRisk("src/routes/api/[...path]/handlers/auth.ts", vulnerable);
    expect(findings.filter((f) => f.category === "session-without-blocked-check").length).toBe(2);

    const hardened = `
      export async function handleOidc(auth: any, user: any) {
        if (user.blocked) throw new Error("blocked");
        const session = await auth.createSession({ user_id: user._id });
        primeSessionMemoryCache(session._id, user, null);
      }
    `;
    const clean = scanAstRisk("src/routes/api/[...path]/handlers/auth.ts", hardened);
    expect(clean.some((f) => f.category === "session-without-blocked-check")).toBe(false);
  });

  it("flags raw user objects returned in JSON responses and allows sanitizeUserForClient", () => {
    const vulnerable = `
      export function handleSaml(user: any) {
        return json({ success: true, user });
      }
    `;
    const findings = scanAstRisk("src/databases/auth/saml-auth.ts", vulnerable);
    expect(findings.some((f) => f.category === "raw-user-response")).toBe(true);

    const hardened = `
      export function handleSaml(user: any) {
        return json({ success: true, user: sanitizeUserForClient(user) });
      }
    `;
    const clean = scanAstRisk("src/databases/auth/saml-auth.ts", hardened);
    expect(clean.some((f) => f.category === "raw-user-response")).toBe(false);
  });

  it("flags unscoped order/idempotency lookups in commerce handlers", () => {
    const vulnerable = `
      export async function handleCommercePay(db: any, orderId: string) {
        return db.findOne({ _id: orderId });
      }
    `;
    const findings = scanAstRisk("src/routes/api/[...path]/handlers/commerce.ts", vulnerable);
    expect(findings.some((f) => f.category === "unscoped-order-idempotency-lookup")).toBe(true);

    const hardenedFilter = `
      export async function handleCommerceCheckout(db: any, scopedKey: string, sessionId: string) {
        return db.findOne({ idempotencyKey: scopedKey, sessionId });
      }
    `;
    expect(
      scanAstRisk("src/plugins/commerce/order-service.ts", hardenedFilter).some(
        (f) => f.category === "unscoped-order-idempotency-lookup",
      ),
    ).toBe(false);

    const hardenedGuard = `
      export async function handleCommercePay(db: any, orderId: string, customerId: string) {
        const order = await db.findOne({ _id: orderId });
        if (!ownsCheckoutOrder(order, customerId)) throw new Error("not found");
        return order;
      }
    `;
    expect(
      scanAstRisk("src/routes/api/[...path]/handlers/commerce.ts", hardenedGuard).some(
        (f) => f.category === "unscoped-order-idempotency-lookup",
      ),
    ).toBe(false);
  });

  it("flags method-blind isPublicRoute definitions alongside PUBLIC_EXACT_ROUTES", () => {
    const vulnerable = `
      const PUBLIC_EXACT_ROUTES = new Set(["/api/auth/sso-providers"]);
      export function isPublicRoute(pathname: string): boolean {
        return PUBLIC_EXACT_ROUTES.has(pathname);
      }
    `;
    const findings = scanAstRisk("src/utils/hook-utils.ts", vulnerable);
    expect(findings.some((f) => f.category === "public-route-method-exemption")).toBe(true);

    const hardened = `
      const PUBLIC_EXACT_ROUTES = new Set(["/api/auth/sso-providers"]);
      export function isPublicRoute(pathname: string, method?: string): boolean {
        if (pathname === "/api/auth/sso-providers") return method === "GET" || method === "HEAD";
        return PUBLIC_EXACT_ROUTES.has(pathname);
      }
    `;
    expect(
      scanAstRisk("src/utils/hook-utils.ts", hardened).some(
        (f) => f.category === "public-route-method-exemption",
      ),
    ).toBe(false);
  });

  it("flags disabled TLS certificate verification and verifies resolvePostgresSslMode", async () => {
    const vulnerableObj = `
      const pool = connect({ ssl: { rejectUnauthorized: false } });
    `;
    expect(
      scanAstRisk("src/databases/postgresql/adapter-core.ts", vulnerableObj).some(
        (f) => f.category === "tls-verification-disabled",
      ),
    ).toBe(true);

    const vulnerableEnv = `
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    `;
    expect(
      scanAstRisk("src/utils/network.ts", vulnerableEnv).some(
        (f) => f.category === "tls-verification-disabled",
      ),
    ).toBe(true);

    const hardened = `
      const opts = { tls: { rejectUnauthorized: process.env.NODE_ENV !== "development" } };
    `;
    expect(
      scanAstRisk("src/utils/email.server.ts", hardened).some(
        (f) => f.category === "tls-verification-disabled",
      ),
    ).toBe(false);

    const { resolvePostgresSslMode } = await import("@src/databases/postgresql/adapter-core");
    expect(resolvePostgresSslMode(null)).toBe(false);
    expect(resolvePostgresSslMode("disable")).toBe(false);
    expect(resolvePostgresSslMode("require")).toBe("require");
    expect(resolvePostgresSslMode("prefer")).toBe("prefer");
    expect(resolvePostgresSslMode("verify-ca")).toBe("verify-full");
    expect(resolvePostgresSslMode("verify-full")).toBe("verify-full");
  });

  it("flags stack trace exposure in HTTP responses unless guarded for development", () => {
    const vulnerable = `
      export function GET(err: Error) {
        return json({ error: err.message, stack: err.stack }, { status: 500 });
      }
    `;
    expect(
      scanAstRisk("src/routes/api/health/+server.ts", vulnerable).some(
        (f) => f.category === "stack-trace-response-leak",
      ),
    ).toBe(true);

    const hardened = `
      export function GET(err: Error, dev: boolean) {
        return json({ error: err.message, stack: dev ? err.stack : undefined }, { status: 500 });
      }
    `;
    expect(
      scanAstRisk("src/routes/api/health/+server.ts", hardened).some(
        (f) => f.category === "stack-trace-response-leak",
      ),
    ).toBe(false);
  });

  it("flags unsanitized Content-Disposition filename interpolation (CRLF / header injection)", () => {
    const vulnerable = `
      export function download(headers: Headers, filename: string) {
        headers.set("Content-Disposition", \`attachment; filename="\${filename}"\`);
      }
    `;
    expect(
      scanAstRisk("src/routes/api/[...path]/handlers/collections.ts", vulnerable).some(
        (f) => f.category === "crlf-content-disposition",
      ),
    ).toBe(true);

    const hardened = `
      export function download(headers: Headers, filename: string) {
        const safe = safeContentDispositionFilename(filename);
        headers.set("Content-Disposition", \`attachment; filename="\${safe}"\`);
      }
    `;
    expect(
      scanAstRisk("src/routes/api/[...path]/handlers/collections.ts", hardened).some(
        (f) => f.category === "crlf-content-disposition",
      ),
    ).toBe(false);
  });

  it("flags CSV serializers missing formula injection neutralization", () => {
    const vulnerable = `
      export function toCsv(rows: string[][]) {
        const csv = rows.map((r) => r.map((c) => \`"\${c.replace(/"/g, '""')}"\`).join(",")).join("\\n");
        return new Blob([csv], { type: "text/csv;charset=utf-8" });
      }
    `;
    expect(
      scanAstRisk("src/utils/bad-csv.ts", vulnerable).some(
        (f) => f.category === "csv-formula-injection",
      ),
    ).toBe(true);

    const hardened = `
      export function toCsv(rows: string[][]) {
        const esc = (c: string) => (/^[=+\\-@\\t\\r]/.test(c) ? \`"'\${c.replace(/"/g, '""')}"\` : \`"\${c.replace(/"/g, '""')}"\`);
        const csv = rows.map((r) => r.map(esc).join(",")).join("\\n");
        return new Blob([csv], { type: "text/csv;charset=utf-8" });
      }
    `;
    expect(
      scanAstRisk("src/utils/good-csv.ts", hardened).some(
        (f) => f.category === "csv-formula-injection",
      ),
    ).toBe(false);
  });

  it("flags Zip-Slip archive extraction without canonical path containment", () => {
    const vulnerable = `
      export function unpack(zip: any, targetDir: string) {
        zip.extractAllTo(targetDir, true);
      }
    `;
    expect(
      scanAstRisk("src/services/archive.ts", vulnerable).some(
        (f) => f.category === "zip-slip-archive-extraction",
      ),
    ).toBe(true);

    const hardened = `
      export function unpack(zip: any, entryPath: string, targetDir: string) {
        const resolved = path.resolve(targetDir, entryPath);
        if (!resolved.startsWith(path.resolve(targetDir) + path.sep)) throw new Error("zip-slip");
        zip.extractEntryTo(entryPath, targetDir, false, true);
      }
    `;
    expect(
      scanAstRisk("src/services/archive.ts", hardened).some(
        (f) => f.category === "zip-slip-archive-extraction",
      ),
    ).toBe(false);
  });

  it("flags cross-tenant webhook metadata.tenantId override", () => {
    const vulnerable = `
      export async function handleStripeWebhook(intent: any, tenantId: string) {
        const scopedTenant = String(intent.metadata?.tenantId || tenantId);
        return scopedTenant;
      }
    `;
    expect(
      scanAstRisk("src/plugins/stripe/server/webhooks.ts", vulnerable).some(
        (f) => f.category === "webhook-tenant-override",
      ),
    ).toBe(true);

    const hardened = `
      export async function handleStripeWebhook(intent: any, tenantId: string) {
        if (intent.metadata?.tenantId && String(intent.metadata.tenantId) !== String(tenantId)) {
          throw new Error("Webhook tenant mismatch");
        }
        return String(tenantId);
      }
    `;
    expect(
      scanAstRisk("src/plugins/stripe/server/webhooks.ts", hardened).some(
        (f) => f.category === "webhook-tenant-override",
      ),
    ).toBe(false);
  });
});

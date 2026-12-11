/**
 * @file src/hooks/handle-security.ts
 * @description
 * ESM-safe unified security middleware with v8 heap-aware load shedding and real payload analysis.
 *
 * ### Features:
 * - V8 heap load-shedding (503 under critical pressure)
 * - Honeypot routes for scanner bait
 * - GraphQL depth/complexity analysis (dynamic graphql import, cold path only)
 * - AI/scanner bot UA scoring via securityResponseService
 * - Client IP via `getClientIp()` only (no X-Forwarded-For spoofing)
 */

import { dev } from "$app/env";
import { metricsService } from "@src/services/observability/metrics-service";
import { getHeapUsedRatio } from "@utils/heap-pressure";
import { securityResponseService } from "@src/services/security/response-service";
import { error } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import { AppError, handleApiError } from "@utils/error-handling";
import { boundApiRequestBody } from "@utils/api-body-limits";
import { logger } from "@utils/logger";
import { getTenantIdFromHostname } from "@utils/tenant";
import { isMultiTenantEnabled } from "@utils/tenant-isolation.server";
import { getPrivateSettingSync } from "@src/services/core/settings-service";
import { getClientIp, isTestBypassRequest } from "@utils/hook-utils";
import { isAiOrScannerBot, isHoneypotPath } from "@src/services/security/threat-scan";
import { wafGuard } from "./handle-waf-guard";
import { PROFILE_WRITE_ENABLED } from "@utils/write-profiler";
import {
  SUBMISSION_GUARD_HEADER,
  decideSubmissionGuard,
  isValidSubmissionId,
  markSubmissionSeen,
  submissionReplayKey,
} from "@utils/security/submission-guard";
import { fastHash, FastLRU } from "@utils/native-utils";

// ESM-safe dynamic import for graphql
let graphqlModuleCache: typeof import("graphql") | false | null = null;
async function getGraphQL() {
  if (!graphqlModuleCache) {
    try {
      graphqlModuleCache = await import("graphql");
    } catch {
      graphqlModuleCache = false;
    }
  }
  return graphqlModuleCache;
}

const MULTI_TENANT = isMultiTenantEnabled();
const IS_DEMO = getPrivateSettingSync("DEMO");

const MAX_DEPTH = 12;
const MAX_COMPLEXITY = 1000;
/** Strict cap: a multi-MB query would synchronously block the event loop in
 * JSON.parse + the GraphQL AST parser BEFORE any validation runs (CPU DoS). */
const MAX_GRAPHQL_QUERY_LENGTH = 100 * 1024; // 100KB
const LIST_SIZE_ARGS = new Set(["first", "last", "limit", "pageSize", "take", "count"]);
const FAST_PATH_MAX_LENGTH = 256;

/**
 * O(n) brace-depth pre-filter. String literals and `#` comments are SKIPPED —
 * a JSON-stringified argument or a doc comment containing braces must not
 * trip the depth/braces counters (false 429s on valid queries).
 */
function quickComplexityCheck(query: string): number | null {
  if (query.length > MAX_GRAPHQL_QUERY_LENGTH) return MAX_COMPLEXITY + 1;

  let depth = 0,
    maxDepth = 0,
    braces = 0,
    inString = false,
    escaped = false,
    inComment = false;

  for (let i = 0; i < query.length; i++) {
    const char = query[i];
    if (inComment) {
      if (char === "\n") inComment = false;
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === "#") {
      inComment = true;
      continue;
    }
    if (char === "{") {
      depth++;
      braces++;
      if (depth > maxDepth) maxDepth = depth;
      if (depth > MAX_DEPTH) return MAX_COMPLEXITY + 1;
    } else if (char === "}") {
      depth--;
    }
  }

  if (query.length <= FAST_PATH_MAX_LENGTH && maxDepth <= 3 && braces <= 6)
    return braces * maxDepth;
  return null;
}

interface GraphqlComplexityResult {
  complexity: number;
  ast?: import("graphql").DocumentNode;
}

const GRAPHQL_COMPLEXITY_CACHE_MAX = 512;
const graphqlComplexityCache = new FastLRU<string, GraphqlComplexityResult>({
  max: GRAPHQL_COMPLEXITY_CACHE_MAX,
});

/**
 * Reads a GraphQL POST body without buffering past the query cap.
 *
 * A body with a valid `Content-Length` keeps the existing single clone+text read
 * (same cost as before, no extra copy). A chunked body has no declared size, so
 * it is drained through the shared bounded reader: the decoded text is capped at
 * {@link MAX_GRAPHQL_QUERY_LENGTH} and the client stream is cancelled at the
 * ceiling instead of being buffered first. The route reuses
 * `locals.__graphqlBodyText`, so consuming the original body here is safe.
 */
async function readGraphqlBodyText(request: Request): Promise<string> {
  const declaredHeader = request.headers.get("content-length");
  const declaredLength = declaredHeader === null ? Number.NaN : Number(declaredHeader);
  if (Number.isFinite(declaredLength) && declaredLength >= 0) {
    return request
      .clone()
      .text()
      .catch(() => "");
  }

  const bounded = boundApiRequestBody(request);
  const body = bounded.body;
  if (!body) return "";

  const reader = body.getReader();
  const decoder = new TextDecoder();
  // Byte ceiling below the char cap: 100 K UTF-16 code units need at most 400 KB
  // of UTF-8 (a surrogate pair is 2 units / 4 bytes), so memory stays bounded
  // while multibyte queries under the char cap are not falsely rejected.
  const maxBytes = MAX_GRAPHQL_QUERY_LENGTH * 4;
  let text = "";
  let received = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      received += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (received > maxBytes || text.length > MAX_GRAPHQL_QUERY_LENGTH) {
        // Stop pulling from the client before failing — nothing past the cap is kept.
        await reader.cancel().catch(() => {});
        throw new AppError("GraphQL Query exceeds maximum allowed length", 400);
      }
    }
    return text + decoder.decode();
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
}

async function calculateGraphqlComplexity(query: string): Promise<GraphqlComplexityResult> {
  const quickScore = quickComplexityCheck(query);
  if (quickScore !== null) return { complexity: quickScore };

  const queryHash = fastHash(query);
  const cached = graphqlComplexityCache.get(queryHash);
  if (cached) return cached;

  const gql = await getGraphQL();
  if (!gql) return { complexity: MAX_COMPLEXITY + 1 };

  try {
    const { parse, visit, Kind } = gql;
    const ast = parse(query);
    let complexity = 0;
    const multiplierStack: number[] = [1];

    visit(ast, {
      Field: {
        enter(node: import("graphql").FieldNode) {
          let fieldMultiplier = 1;
          if (node.arguments?.length) {
            for (const arg of node.arguments) {
              if (LIST_SIZE_ARGS.has(arg.name.value) && arg.value.kind === Kind.INT) {
                fieldMultiplier = Math.max(fieldMultiplier, parseInt(arg.value.value, 10));
              }
            }
          }
          const parentMultiplier = multiplierStack[multiplierStack.length - 1] || 1;
          complexity += parentMultiplier * fieldMultiplier;
          if (node.selectionSet) multiplierStack.push(parentMultiplier * fieldMultiplier);
          if (complexity > MAX_COMPLEXITY) return false;
        },
        leave(node: import("graphql").FieldNode) {
          if (node.selectionSet) multiplierStack.pop();
        },
      },
    });
    const result: GraphqlComplexityResult = { complexity, ast };
    graphqlComplexityCache.set(queryHash, result);
    return result;
  } catch {
    return { complexity: MAX_COMPLEXITY + 1 };
  }
}

export function setupSecurityBlockReason(reason: string | undefined): string {
  if (reason === "User-Agent is blocked") {
    return (
      "Setup was blocked by the security filter: this browser's User-Agent looks automated/headless. " +
      "Open /setup in a regular browser (or set a standard browser User-Agent) and retry."
    );
  }
  return `Setup was blocked by the security filter${reason ? `: ${reason}` : ""}. Check the browser/User-Agent and retry.`;
}

function isSetupPath(pathname: string): boolean {
  return pathname === "/setup" || pathname.startsWith("/setup/");
}

export const handleSecurity: Handle = async ({ event, resolve }) => {
  if (event.locals.__testBypass) return resolve(event);
  const { request, url } = event;
  const forceSecurity = request.headers.get("x-test-security") === "true";
  const flags = event.locals.__flags;
  // Only static asset bootstrap routes skip Layer-0 WAF checks.
  // Auth/login/setup/system routes still run WAF inspection before proceeding.
  if (flags?.isBootstrap && flags?.isStatic && !forceSecurity) return resolve(event);

  const clientIp = getClientIp(event);
  const isLocal =
    clientIp === "127.0.0.1" ||
    clientIp === "::1" ||
    clientIp === "0.0.0.0" ||
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1";
  // Security/WAF layer bypasses ONLY in explicit test environments (E2E/integration).
  // A validated x-test-secret alone is NOT sufficient — benchmark runs exercise
  // the full WAF/firewall path like real production traffic.
  if (isLocal && isTestBypassRequest(event) && !forceSecurity) return resolve(event);

  // Load shedding: use cached v8 heap_size_limit ratio (100ms sample window)
  const physicalLimitRatio = getHeapUsedRatio();
  if (
    !isTestBypassRequest(event) &&
    physicalLimitRatio > 0.95 &&
    request.method !== "GET" &&
    !url.pathname.startsWith("/api/system") &&
    !url.pathname.startsWith("/setup")
  ) {
    logger.error(
      `[LoadShedding] Physical memory limit reached (${(physicalLimitRatio * 100).toFixed(1)}%). Rejecting mutation.`,
    );
    return new Response(
      JSON.stringify({
        error: "Server under heavy load",
        message: "Mutations temporarily disabled.",
      }),
      {
        status: 503,
        headers: { "Content-Type": "application/json", "Retry-After": "30" },
      },
    );
  }

  let tenantId: string | undefined;
  if (MULTI_TENANT && !IS_DEMO) {
    try {
      tenantId = getTenantIdFromHostname(url.hostname, true) || undefined;
    } catch (error) {
      logger.debug("[handle-security] suppressed error", error);
    }
  }

  // Layer 0 WASM/JS WAF Inspection (memoized per request)
  const wafCheck = wafGuard.inspectEvent(event);
  if (wafCheck.blocked) {
    metricsService.incrementSecurityViolations(tenantId);
    logger.warn(`[WAF Blocked] ${wafCheck.reason} (${wafCheck.threatType}) from ${clientIp}`);
    return handleApiError(new AppError(wafCheck.reason ?? "Security Policy Violation", 400), event);
  }

  let payloadSnapshot:
    | {
        json?: unknown;
        text?: string;
      }
    | undefined;

  try {
    // 🛡️ Double-Submit & Form Replay Guard.
    //
    // Token channel: `X-Submission-Guard: <v7-uuid>` header or
    // `_sub_token=<v7-uuid>` query parameter, and nothing else. Both are
    // explicit: a request either declares a token or it does not, so the answer
    // never depends on what a payload value looks like.
    //
    // `_id` is NOT a token channel - not in the URL, not in a form payload, not
    // in a JSON body. `_id` is SveltyCMS's record id (the collection builder
    // posts its collection id as `_id` and `saveCollection` reads it back with
    // `formData.get("_id")`), so reading it as a token is what turned every
    // collection save into 400 "Invalid form submission token format" (CB1)
    // and what would throttle any route that puts a record id in `?_id`.
    //
    // A request without a token is simply not guarded: no error and no silent
    // engagement. A token that IS declared must be a v7 uuid (else 400), and it
    // is replay-checked per tenant+route+token (replay -> 429 with Retry-After).
    //
    // Cost: reading `url.searchParams` and one header, i.e. no `request.clone()`
    // and no `formData()` parse - the body is never touched here. An ordinary
    // write pays one `has()` lookup.
    if (request.method === "POST" && !url.pathname.startsWith("/api/")) {
      const contentType = request.headers.get("content-type") || "";
      const isFormSubmit =
        contentType.includes("application/x-www-form-urlencoded") ||
        contentType.includes("multipart/form-data");

      if (isFormSubmit) {
        const decision = decideSubmissionGuard(
          url.searchParams,
          request.headers.get(SUBMISSION_GUARD_HEADER),
        );

        if (decision.engaged) {
          if (!decision.submissionId || !isValidSubmissionId(decision.submissionId)) {
            metricsService.incrementSecurityViolations(tenantId);
            logger.warn(
              `[SubmissionGuard] Invalid submission token: ${String(decision.submissionId)} from ${clientIp}`,
            );
            return new Response("Invalid form submission token format", {
              status: 400,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            });
          }

          const replayKey = submissionReplayKey(tenantId, url.pathname, decision.submissionId);

          if (!markSubmissionSeen(replayKey)) {
            metricsService.incrementSecurityViolations(tenantId);
            logger.warn(`[SubmissionGuard] Replay attempt blocked: ${replayKey} from ${clientIp}`);
            return new Response("Duplicate form submission rejected", {
              status: 429,
              headers: {
                "Content-Type": "text/plain; charset=utf-8",
                "Retry-After": "60",
              },
            });
          }
        }
      }
    }

    const isGraphql = url.pathname.startsWith("/api/graphql");
    if (isGraphql && (request.method === "POST" || request.method === "GET")) {
      let queryText: string | undefined;

      if (request.method === "POST") {
        const declaredLength = Number(request.headers.get("content-length") ?? 0);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_GRAPHQL_QUERY_LENGTH) {
          metricsService.incrementSecurityViolations(tenantId);
          return handleApiError(
            new AppError("GraphQL Query exceeds maximum allowed length", 400),
            event,
          );
        }

        // 🛡️ The cap is enforced while reading: a chunked body is cancelled at
        // MAX_GRAPHQL_QUERY_LENGTH instead of being fully buffered, so an attacker
        // cannot block the event loop with a multi-MB JSON.parse / AST parse.
        let bodyText: string;
        try {
          bodyText = await readGraphqlBodyText(request);
        } catch (err) {
          metricsService.incrementSecurityViolations(tenantId);
          throw err;
        }

        if (bodyText.length > MAX_GRAPHQL_QUERY_LENGTH) {
          metricsService.incrementSecurityViolations(tenantId);
          return handleApiError(
            new AppError("GraphQL Query exceeds maximum allowed length", 400),
            event,
          );
        }

        let body: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(bodyText);
          if (Array.isArray(parsed)) {
            return handleApiError(
              new AppError("Batch GraphQL array payloads are not supported", 400),
              event,
            );
          }
          body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
        } catch {
          body = {};
        }
        payloadSnapshot = { json: body, text: bodyText };
        event.locals.__graphqlBodyText = bodyText;
        event.locals.__graphqlParsedBody = body;
        if (typeof body.query === "string") queryText = body.query;
      } else {
        // GET /api/graphql?query=... — same complexity gate as POST, so a
        // deeply nested query via GET cannot bypass the limit.
        queryText = url.searchParams.get("query") ?? undefined;
        if (queryText && queryText.length > MAX_GRAPHQL_QUERY_LENGTH) {
          metricsService.incrementSecurityViolations(tenantId);
          return handleApiError(
            new AppError("GraphQL Query exceeds maximum allowed length", 400),
            event,
          );
        }
      }

      if (typeof queryText === "string") {
        const t0 = PROFILE_WRITE_ENABLED ? performance.now() : 0;
        const result = await calculateGraphqlComplexity(queryText);
        if (result.ast) {
          event.locals.__graphqlAst = result.ast;
        }
        if (PROFILE_WRITE_ENABLED) {
          process.stderr.write(
            `[WRITE-PROFILE] sec:gql-complexity: ${(performance.now() - t0).toFixed(3)}ms\n`,
          );
        }
        if (result.complexity > MAX_COMPLEXITY) {
          metricsService.incrementSecurityViolations(tenantId);
          logger.warn(`GraphQL Complexity Limit Exceeded: ${result.complexity}`, {
            ip: clientIp,
          });
          return handleApiError(new AppError("GraphQL Query too complex", 400), event);
        }
      }
    }

    const userAgent = request.headers.get("user-agent") || "";
    const isKnownBot = isAiOrScannerBot(userAgent);
    const pathLower = url.pathname.toLowerCase();
    const hitHoneypot = isHoneypotPath(pathLower);

    if (hitHoneypot || (isKnownBot && !isLocal)) {
      metricsService.incrementSecurityViolations(tenantId);
      // Forensics: record the probe in the incident engine (fast — no socket hold).
      // No body clone: the honeypot/bot verdict is keyed on path/UA, and we return a
      // decoy immediately, so passing the request directly (with the bounded
      // payloadSnapshot when available) avoids duplicating an unbounded body (OOM).
      await securityResponseService.analyzeRequest(request, clientIp, tenantId, payloadSnapshot);

      // 🚨 NO TARPIT (removed Slowloris/DDoS vector): the previous 5-15s
      // setTimeout held the socket open, letting an attacker exhaust file
      // descriptors with cheap probes against /.{env,git}, /wp-admin, etc.
      // Honeypot hits are unambiguously hostile → flag the IP so the NEXT
      // request is rejected at the firewall layer, and close THIS socket
      // immediately with a decoy 200. Fire-and-forget: never delay the response.
      if (hitHoneypot) {
        securityResponseService
          .blockIp(clientIp, `Honeypot route hit: ${pathLower}`, tenantId)
          .catch(() => {});
      }

      return new Response("", {
        status: 200,
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": "0",
          "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
          "Cache-Control": "no-store",
        },
      });
    }

    const securityStatus = await securityResponseService.analyzeRequest(
      request,
      clientIp,
      tenantId,
      payloadSnapshot,
    );
    if (securityStatus.action !== "allow") {
      // In local development, never lock the developer out with a loopback IP block
      if (dev && isLocal && securityStatus.reason === "IP is blocked" && !forceSecurity) {
        return await resolve(event);
      }
      metricsService.incrementSecurityViolations(tenantId);
      const statusCode = securityStatus.action === "block" ? 403 : 429;
      if (url.pathname.startsWith("/api/"))
        return handleApiError(
          new AppError(securityStatus.reason || "Security violation", statusCode),
          event,
        );

      // The setup wizard's finalize is a remote-function POST. A SvelteKit error
      // page is unreadable to that client (it surfaces only a generic failure),
      // so answer /setup with a readable reason instead — the block itself is
      // unchanged. Headless/automated User-Agents are the common trigger.
      if (isSetupPath(url.pathname)) {
        return new Response(setupSecurityBlockReason(securityStatus.reason), {
          status: statusCode,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      throw error(statusCode, securityStatus.reason || "Forbidden");
    }

    return await resolve(event);
  } catch (err) {
    if (url.pathname.startsWith("/api/")) return handleApiError(err, event);
    if (err instanceof AppError) throw error(err.status, err.message);
    throw err;
  }
};

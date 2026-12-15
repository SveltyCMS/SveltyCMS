/**
 * @file scripts/security/test-backdoor-stripper-plugin.ts
 * @description Vite plugin that strips test backdoors and the test-mode tenant
 * header override from production builds via virtual module replacement.
 *
 * - `/api/testing` handler and `handle-test-isolation` -> `virtual:test-noop`
 * - `src/utils/tenant-header-override.server.ts` -> `virtual:tenant-header-noop`
 *   (every helper returns null, so `x-tenant-id` / `x-test-tenant-id` overrides
 *   are unreachable in the artifact even if a runtime env gate is misconfigured)
 * - TipTap/ProseMirror in SSR -> `virtual:ssr-stub`
 *
 * Gating: `NODE_ENV=production` and neither `TEST_MODE` nor
 * `COMPILE_ALL_ADAPTERS=true` — benchmark/e2e harness builds keep the real
 * modules, dev/test builds are untouched.
 */
import type { Plugin } from "vite";

export const TEST_BACKDOOR_STRIPPED_MARKER = "SVELTY_TEST_BACKDOOR_STRIPPED";
export const TENANT_HEADER_STRIPPED_MARKER = "SVELTY_TENANT_HEADER_STRIPPED";
export const TEST_NOOP_ID = "\0virtual:test-noop";
export const TENANT_HEADER_NOOP_ID = "\0virtual:tenant-header-noop";

/** True when test-only modules must be replaced by virtual no-ops. */
export function shouldStripTestModules(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "production" && !env.TEST_MODE && env.COMPILE_ALL_ADAPTERS !== "true";
}

/** Strips test backdoors + the tenant-header override in production and stubs TipTap/ProseMirror in SSR. */
export function testBackdoorStripperPlugin(): Plugin {
  return {
    name: "test-backdoor-stripper",
    enforce: "pre",
    resolveId(id, _importer, options) {
      if (!id.includes("/") && !id.includes("\\")) return null;
      const norm = id.replace(/\\/g, "/");
      if (options?.ssr && (norm.includes("tiptap") || norm.includes("prosemirror"))) {
        return `\0virtual:ssr-stub:${id}`;
      }
      if (shouldStripTestModules()) {
        if (norm.includes("tenant-header-override.server")) return TENANT_HEADER_NOOP_ID;
        if (norm.includes("handlers/testing") || norm.includes("src/hooks/handle-test-isolation")) {
          return TEST_NOOP_ID;
        }
      }
      return null;
    },
    load(id) {
      if (id === TEST_NOOP_ID) {
        return {
          code: `export const POST=()=>new Response("Not Found",{status:404});export const handleTestIsolation=({event,resolve})=>resolve(event);export const ${TEST_BACKDOOR_STRIPPED_MARKER}=true;export default{};`,
          map: null,
        };
      }
      if (id === TENANT_HEADER_NOOP_ID) {
        return {
          code:
            "const noop=()=>null;" +
            "export const readTenantHeaderOverride=noop;" +
            "export const readTestBypassTenantHeader=noop;" +
            "export const readRawTestTenantHeader=noop;" +
            "export const sanitizeTenantHeaderValue=noop;" +
            `export const ${TENANT_HEADER_STRIPPED_MARKER}=true;` +
            "export default{};",
          map: null,
        };
      }
      if (id.startsWith("\0virtual:ssr-stub:")) {
        return {
          code: "export const createEditor=()=>({});const noop=()=>({});export default new Proxy({},{get:()=>noop});",
          map: null,
        };
      }
      return null;
    },
  };
}

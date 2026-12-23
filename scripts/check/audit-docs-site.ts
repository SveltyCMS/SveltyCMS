/**
 * @file scripts/check/audit-docs-site.ts
 * @description Crawls the deployed documentation site and validates internal
 * pages, heading anchors, and optionally external links.
 *
 * The repository linter proves that a link resolves in the working tree. This
 * script proves the same link resolves on docs.sveltycms.com after deployment —
 * including route rewrites, redirects, and generated anchors that only exist in
 * the rendered HTML.
 *
 * ### Features:
 * - Same-origin crawl scoped to the docs URL prefix (`/docs`)
 * - Internal status, content-type, and fragment validation
 * - Optional, deduplicated external-link probe with timeout
 * - JSON output and warning-only external mode for scheduled runs
 * - Injectable fetch for deterministic fixture tests
 *
 * Usage:
 *   bun run scripts/check/audit-docs-site.ts --base-url https://docs.sveltycms.com --start-path /docs
 *   bun run scripts/check/audit-docs-site.ts --check-external --warn-external
 *   bun run scripts/check/audit-docs-site.ts --json
 */

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface AuditOptions {
  baseUrl: string;
  startPath?: string;
  maxPages?: number;
  maxExternal?: number;
  timeoutMs?: number;
  checkExternal?: boolean;
  warnExternal?: boolean;
  json?: boolean;
  fetchImpl?: FetchLike;
}

export interface AuditIssue {
  type: "page" | "fragment" | "external";
  url: string;
  source: string;
  status?: number;
  message: string;
}

export interface AuditResult {
  pages: number;
  links: number;
  issues: AuditIssue[];
}

const DEFAULT_START_PATH = "/docs";
const DEFAULT_MAX_PAGES = 500;
const DEFAULT_MAX_EXTERNAL = 50;
const DEFAULT_TIMEOUT_MS = 15_000;
const USER_AGENT = "SveltyCMS-Docs-Audit/1.0";
const NON_HTTP_PROTOCOLS = ["mailto:", "tel:", "javascript:", "data:", "blob:"];

const HTML_ENTITIES = new Map<string, string>([
  ["&amp;", "&"],
  ["&quot;", '"'],
  ["&#39;", "'"],
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&nbsp;", " "],
]);

function decodeEntity(entity: string): string {
  return HTML_ENTITIES.get(entity) ?? entity;
}

/** Decodes the small HTML-entity set used by href/id attributes. */
function decodeHtml(value: string): string {
  return value.replace(/&(?:amp|quot|#39|lt|gt|nbsp);/g, decodeEntity);
}

/** Extracts `href` values from anchor and area elements. */
export function extractLinks(html: string): string[] {
  const links: string[] = [];
  const re = /<(?:a|area)\b[^>]*\bhref\s*=\s*(["'])(.*?)\1/gi;
  for (const match of html.matchAll(re)) {
    const href = decodeHtml(match[2] ?? "").trim();
    if (href) links.push(href);
  }
  return links;
}

/** Extracts heading/element anchors from `id` and legacy `name` attributes. */
export function extractAnchors(html: string): Set<string> {
  const anchors = new Set<string>();
  const re = /\b(?:id|name)\s*=\s*(["'])(.*?)\1/gi;
  for (const match of html.matchAll(re)) {
    const value = decodeHtml(match[2] ?? "").trim();
    if (value) anchors.add(value.toLowerCase());
  }
  return anchors;
}

/** Removes a trailing slash while preserving the root path. */
function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) return pathname.replace(/\/+$/, "");
  return pathname;
}

/**
 * Resolves a raw href against a page URL and removes the hash/query so the same
 * deployed page is crawled once. Returns null for non-HTTP links.
 */
export function normalizeUrl(raw: string, base: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (NON_HTTP_PROTOCOLS.some((protocol) => trimmed.toLowerCase().startsWith(protocol)))
    return null;

  let url: URL;
  try {
    url = new URL(trimmed, base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  url.search = "";
  url.pathname = normalizePathname(url.pathname);
  return url.toString();
}

/** True when a URL belongs to the documentation prefix on the same origin. */
export function isDocsUrl(url: string, docsRoot: string): boolean {
  const candidate = new URL(url);
  const root = new URL(docsRoot);
  if (candidate.origin !== root.origin) return false;
  const pathname = normalizePathname(candidate.pathname);
  const rootPath = normalizePathname(root.pathname);
  return pathname === rootPath || pathname.startsWith(`${rootPath}/`);
}

/** Parses `--flag value` and boolean flags without mutating process.argv. */
function optionValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) return undefined;
  return value;
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Normalizes a docs prefix across POSIX shells, PowerShell, and Git Bash's
 * automatic `/docs` → `C:/Program Files/Git/docs` path conversion.
 */
export function normalizeStartPath(value: string): string {
  const normalized = value.replace(/\\/g, "/").trim();
  const msys = /^[A-Za-z]:\/.*\/([^/]+)$/.exec(normalized);
  if (msys) return `/${msys[1]}`;
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

/** Returns the fragment from a raw href, decoded and lowercased. */
function fragmentOf(raw: string): string | null {
  const hash = raw.indexOf("#");
  if (hash === -1) return null;
  const value = raw.slice(hash + 1);
  if (!value) return null;
  try {
    return decodeURIComponent(value).toLowerCase();
  } catch {
    return value.toLowerCase();
  }
}

/**
 * Crawls the deployed docs tree.
 *
 * Sequential by design: the docs site is small, and a deterministic order makes
 * CI failures reproducible. The fetch implementation is injectable for tests.
 */
export async function auditDocsSite(options: AuditOptions): Promise<AuditResult> {
  const fetchImpl: FetchLike = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const startPath = normalizeStartPath(options.startPath ?? DEFAULT_START_PATH);
  const startUrl = new URL(startPath, baseUrl).toString();
  const docsRoot = new URL(startPath, baseUrl).toString();
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const maxExternal = options.maxExternal ?? DEFAULT_MAX_EXTERNAL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const checkExternal = options.checkExternal === true;

  const issues: AuditIssue[] = [];
  const pageAnchors = new Map<string, Set<string>>();
  const queued = new Set<string>([normalizeUrl(startUrl, startUrl) ?? startUrl]);
  const queue: string[] = [...queued];
  const fragments: { target: string; fragment: string; source: string }[] = [];
  const external = new Map<string, string>();
  let links = 0;
  let pages = 0;
  let attempted = 0;

  const fetchPage = async (url: string): Promise<Response | null> => {
    try {
      return await fetchImpl(url, {
        redirect: "follow",
        headers: { "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      issues.push({
        type: "page",
        url,
        source: url,
        message: `request failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      return null;
    }
  };

  while (queue.length > 0 && attempted < maxPages) {
    const next = queue.shift();
    if (!next) break;
    attempted++;
    const response = await fetchPage(next);
    if (!response) continue;

    const finalUrl = normalizeUrl(response.url || next, next) ?? next;
    if (!response.ok) {
      issues.push({
        type: "page",
        url: finalUrl,
        source: next,
        status: response.status,
        message: `HTTP ${response.status}`,
      });
      continue;
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/html")) {
      // A non-HTML asset is a valid link target; it has no anchors to inspect.
      continue;
    }

    pages++;
    const html = await response.text();
    pageAnchors.set(finalUrl, extractAnchors(html));

    for (const raw of extractLinks(html)) {
      links++;
      const target = normalizeUrl(raw, finalUrl);
      if (!target) continue;
      const fragment = fragmentOf(raw);
      if (fragment) fragments.push({ target, fragment, source: finalUrl });

      if (isDocsUrl(target, docsRoot)) {
        if (!queued.has(target) && queue.length + attempted < maxPages) {
          queued.add(target);
          queue.push(target);
        }
      } else if (new URL(target).origin === new URL(baseUrl).origin) {
        // Same-origin app link (e.g. /login): check status, never crawl it.
        const appResponse = await fetchPage(target);
        if (appResponse && !appResponse.ok) {
          issues.push({
            type: "page",
            url: target,
            source: finalUrl,
            status: appResponse.status,
            message: `same-origin link HTTP ${appResponse.status}`,
          });
        }
      } else if (checkExternal) {
        external.set(target, finalUrl);
      }
    }
  }

  for (const { target, fragment, source } of fragments) {
    const anchors = pageAnchors.get(target);
    if (!anchors) continue; // target was not crawled (max-pages) or is non-HTML
    if (!anchors.has(fragment)) {
      issues.push({
        type: "fragment",
        url: `${target}#${fragment}`,
        source,
        message: `fragment #${fragment} not found`,
      });
    }
  }

  if (checkExternal) {
    let checked = 0;
    for (const [url, source] of external) {
      if (checked >= maxExternal) break;
      checked++;
      try {
        let response = await fetchImpl(url, {
          method: "HEAD",
          redirect: "follow",
          headers: { "user-agent": USER_AGENT },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 405 || response.status === 501) {
          response = await fetchImpl(url, {
            method: "GET",
            redirect: "follow",
            headers: { "user-agent": USER_AGENT },
            signal: AbortSignal.timeout(timeoutMs),
          });
        }
        if (!response.ok) {
          issues.push({
            type: "external",
            url,
            source,
            status: response.status,
            message: `external HTTP ${response.status}`,
          });
        }
      } catch (error) {
        issues.push({
          type: "external",
          url,
          source,
          message: `external request failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }

  return { pages, links, issues };
}

function printUsage(): void {
  console.log(`Usage: bun run scripts/check/audit-docs-site.ts [options]

Crawls the deployed documentation site and checks internal pages, fragments,
and optionally external links.

Options:
  --base-url <url>       Site origin (default: https://docs.sveltycms.com)
  --start-path <path>    Docs prefix to crawl (default: /docs)
  --max-pages <n>        Maximum HTML pages to crawl (default: 500)
  --max-external <n>     Maximum external links to probe (default: 50)
  --timeout <ms>         Per-request timeout (default: 15000)
  --check-external       Probe external links
  --warn-external        Do not fail the exit code on external issues
  --json                 Print the result as JSON
  --help                 Show this help`);
}

/** CLI entry point. */
export function main(argv: readonly string[] = process.argv.slice(2)): number {
  if (argv.includes("--help")) {
    printUsage();
    return 0;
  }

  const known = new Set([
    "--base-url",
    "--start-path",
    "--max-pages",
    "--max-external",
    "--timeout",
    "--check-external",
    "--warn-external",
    "--json",
    "--help",
  ]);
  const unknown = argv.filter((arg) => arg.startsWith("--") && !known.has(arg));
  if (unknown.length > 0) {
    console.error(`Unknown option(s): ${unknown.join(", ")}`);
    printUsage();
    return 1;
  }

  const baseUrl = optionValue(argv, "--base-url") ?? "https://docs.sveltycms.com";
  const startPath = normalizeStartPath(optionValue(argv, "--start-path") ?? DEFAULT_START_PATH);
  const checkExternal = argv.includes("--check-external");
  const warnExternal = argv.includes("--warn-external");

  auditDocsSite({
    baseUrl,
    startPath,
    maxPages: positiveInt(optionValue(argv, "--max-pages"), DEFAULT_MAX_PAGES),
    maxExternal: positiveInt(optionValue(argv, "--max-external"), DEFAULT_MAX_EXTERNAL),
    timeoutMs: positiveInt(optionValue(argv, "--timeout"), DEFAULT_TIMEOUT_MS),
    checkExternal,
  })
    .then((result) => {
      if (argv.includes("--json")) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `\n📚 Crawled ${result.pages} page(s), checked ${result.links} link(s), found ${result.issues.length} issue(s).`,
        );
        for (const issue of result.issues) {
          console.log(
            `   ❌ [${issue.type}] ${issue.url} (from ${issue.source}) — ${issue.message}`,
          );
        }
        if (result.issues.length === 0) console.log("\n✅ Deployed docs audit clean.\n");
      }

      const blocking = result.issues.filter((issue) => issue.type !== "external" || !warnExternal);
      process.exitCode = blocking.length > 0 ? 1 : 0;
    })
    .catch((error) => {
      console.error("Docs audit crashed:", error);
      process.exitCode = 1;
    });

  return 0;
}

if (import.meta.main) {
  main();
}

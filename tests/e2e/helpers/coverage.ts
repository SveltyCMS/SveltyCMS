/**
 * @file tests/e2e/helpers/coverage.ts
 * @description Opt-in Chromium V8 precise JavaScript coverage collection for E2E runs.
 *
 * Enabled only when `E2E_COVERAGE=true`; every other run takes the no-op path,
 * so default local and CI behavior is unchanged. Chromium projects (chromium,
 * mobile, tablet, chromium-csp) attach a CDP session per page, start
 * `Profiler.startPreciseCoverage({ callCount: true, detailed: true })` before
 * the test body and take the precise ranges on fixture teardown. Non-Chromium
 * engines (firefox-smoke, webkit) return a no-op handle: CDP is not available
 * there and the run must not fail for that reason.
 *
 * Features:
 * - One raw JSON file per test/worker under `coverage-e2e/raw/` with metadata
 *   (project, test title, file, testId, worker/retry indexes, baseURL, browser)
 * - Collects the fixture page plus extra pages opened in the same context
 * - Filter to collectable script URLs (http/https/file) while keeping each V8
 *   script entry's function ranges untouched
 * - Coverage failures log a warning and never fail the test
 * - `prepareRawCoverageDirectory()` clears stale raw files at run start
 * - Pure helpers (`isCollectableScriptUrl`, `filterCollectableEntries`,
 *   `buildRawCoverageFileName`) shared with `scripts/test/e2e-coverage.ts`
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, CDPSession, Page } from "@playwright/test";

export const RAW_COVERAGE_VERSION = 1;
export const E2E_COVERAGE_ROOT = join(process.cwd(), "coverage-e2e");
export const E2E_COVERAGE_RAW_DIR = join(E2E_COVERAGE_ROOT, "raw");

export interface RawV8Range {
  startOffset: number;
  endOffset: number;
  count: number;
}

export interface RawV8FunctionCoverage {
  functionName: string;
  ranges: RawV8Range[];
  isBlockCoverage: boolean;
}

export interface RawV8ScriptCoverage {
  scriptId?: string;
  url: string;
  functions: RawV8FunctionCoverage[];
}

export interface RawCoverageMetadata {
  project: string;
  testTitle: string;
  testFile?: string;
  testId?: string;
  workerIndex: number;
  retry: number;
  repeatEachIndex: number;
  baseURL?: string;
  browserName?: string;
  collectedAt: string;
}

export interface RawCoverageFile extends RawCoverageMetadata {
  version: number;
  entries: RawV8ScriptCoverage[];
}

/** Minimal TestInfo surface the collector needs; Playwright's TestInfo satisfies it. */
export interface CoverageTestInfo {
  title: string;
  file?: string;
  testId?: string;
  workerIndex: number;
  retry?: number;
  repeatEachIndex?: number;
  project: { name: string };
}

export interface StartPageCoverageOptions {
  page: Page;
  testInfo: CoverageTestInfo;
  baseURL?: string;
  rawDir?: string;
  /** Explicit override for unit-ish callers; defaults to the E2E_COVERAGE env flag. */
  enabled?: boolean;
}

export interface PageCoverageHandle {
  stop(): Promise<void>;
}

const NOOP_HANDLE: PageCoverageHandle = {
  stop: async () => {},
};

let rawFileSequence = 0;

export function isE2ECoverageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.E2E_COVERAGE === "true";
}

/** True for script URLs worth storing raw: http(s) app scripts and file URLs. */
export function isCollectableScriptUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("extensions::") || trimmed.startsWith("pptr:")) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "file:"
    );
  } catch {
    return false;
  }
}

/** Filter raw CDP script entries without mutating functions/ranges. */
export function filterCollectableEntries(
  entries: readonly RawV8ScriptCoverage[],
): RawV8ScriptCoverage[] {
  return entries.filter((entry) => isCollectableScriptUrl(entry.url));
}

export function sanitizeCoverageFilePart(value: string, maxLength = 48): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || "unknown").slice(0, maxLength);
}

export function buildRawCoverageFileName(
  meta: Pick<
    RawCoverageMetadata,
    "project" | "testTitle" | "testId" | "workerIndex" | "retry" | "repeatEachIndex"
  >,
  sequence: number,
  processId: number = process.pid,
): string {
  const project = sanitizeCoverageFilePart(meta.project, 24);
  const testPart = sanitizeCoverageFilePart(meta.testId ?? meta.testTitle, 48);
  return `${project}-w${meta.workerIndex}-${testPart}-r${meta.retry}-x${meta.repeatEachIndex}-p${processId}-${sequence}.json`;
}

/** Remove stale raw files and recreate the raw directory (run-start cleanup). */
export function prepareRawCoverageDirectory(rawDir: string = E2E_COVERAGE_RAW_DIR): void {
  rmSync(rawDir, { recursive: true, force: true });
  mkdirSync(rawDir, { recursive: true });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function openCoverageSession(
  context: BrowserContext,
  page: Page,
): Promise<CDPSession | null> {
  try {
    const session = await context.newCDPSession(page);
    await session.send("Profiler.enable");
    await session.send("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
    return session;
  } catch (error) {
    console.warn(
      `[e2e-coverage] Could not start coverage on ${page.url() || "page"}: ${errorMessage(error)}`,
    );
    return null;
  }
}

function mapScriptCoverage(
  result: ReadonlyArray<{
    scriptId?: string;
    url: string;
    functions: ReadonlyArray<{
      functionName: string;
      ranges: ReadonlyArray<{ startOffset: number; endOffset: number; count: number }>;
      isBlockCoverage: boolean;
    }>;
  }>,
): RawV8ScriptCoverage[] {
  const entries: RawV8ScriptCoverage[] = [];
  for (const script of result) {
    if (!isCollectableScriptUrl(script.url)) continue;
    entries.push({
      ...(script.scriptId ? { scriptId: script.scriptId } : {}),
      url: script.url,
      functions: script.functions.map((fn) => ({
        functionName: fn.functionName,
        isBlockCoverage: fn.isBlockCoverage,
        ranges: fn.ranges.map((range) => ({
          startOffset: range.startOffset,
          endOffset: range.endOffset,
          count: range.count,
        })),
      })),
    });
  }
  return entries;
}

function writeRawCoverageFile(rawDir: string, file: RawCoverageFile, sequence: number): void {
  try {
    mkdirSync(rawDir, { recursive: true });
    const fileName = buildRawCoverageFileName(file, sequence);
    writeFileSync(join(rawDir, fileName), `${JSON.stringify(file)}\n`, "utf8");
  } catch (error) {
    console.warn(`[e2e-coverage] Failed to write raw coverage file: ${errorMessage(error)}`);
  }
}

async function createPageCoverageHandle(
  options: StartPageCoverageOptions,
  browserName: string | undefined,
): Promise<PageCoverageHandle> {
  const { page, testInfo } = options;
  const context = page.context();
  const sessions = new Map<Page, CDPSession>();
  const startingPages = new Set<Page>();
  const pendingStarts: Array<Promise<void>> = [];

  const initialSession = await openCoverageSession(context, page);
  if (initialSession) sessions.set(page, initialSession);

  const onPage = (newPage: Page): void => {
    if (newPage === page || sessions.has(newPage) || startingPages.has(newPage)) return;
    startingPages.add(newPage);
    const task = openCoverageSession(context, newPage)
      .then((session) => {
        if (session) sessions.set(newPage, session);
      })
      .catch((error: unknown) => {
        console.warn(`[e2e-coverage] Coverage page start failed: ${errorMessage(error)}`);
      })
      .finally(() => {
        startingPages.delete(newPage);
      });
    pendingStarts.push(task);
  };

  context.on("page", onPage);

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;

    try {
      try {
        context.off("page", onPage);
      } catch (error) {
        console.debug(`[e2e-coverage] Could not detach page listener: ${errorMessage(error)}`);
      }

      await Promise.allSettled(pendingStarts);

      const entries: RawV8ScriptCoverage[] = [];
      for (const [coveredPage, session] of sessions) {
        try {
          const coverage = await session.send("Profiler.takePreciseCoverage");
          entries.push(...mapScriptCoverage(coverage.result));
          await session.send("Profiler.stopPreciseCoverage");
        } catch (error) {
          console.warn(
            `[e2e-coverage] Failed to collect coverage from ${coveredPage.url() || "page"}: ${errorMessage(error)}`,
          );
        } finally {
          try {
            await session.detach();
          } catch {
            /* catch-allow: the page or browser context may already be closed */
          }
        }
      }

      rawFileSequence += 1;
      const metadata: RawCoverageMetadata = {
        project: testInfo.project.name,
        testTitle: testInfo.title,
        ...(testInfo.file ? { testFile: testInfo.file } : {}),
        ...(testInfo.testId ? { testId: testInfo.testId } : {}),
        workerIndex: testInfo.workerIndex,
        retry: testInfo.retry ?? 0,
        repeatEachIndex: testInfo.repeatEachIndex ?? 0,
        ...(options.baseURL || process.env.PLAYWRIGHT_TEST_BASE_URL
          ? { baseURL: options.baseURL ?? process.env.PLAYWRIGHT_TEST_BASE_URL }
          : {}),
        ...(browserName ? { browserName } : {}),
        collectedAt: new Date().toISOString(),
      };

      const rawDir = options.rawDir ?? E2E_COVERAGE_RAW_DIR;
      writeRawCoverageFile(
        rawDir,
        {
          version: RAW_COVERAGE_VERSION,
          ...metadata,
          entries: filterCollectableEntries(entries),
        },
        rawFileSequence,
      );
    } catch (error) {
      console.warn(`[e2e-coverage] Coverage teardown failed: ${errorMessage(error)}`);
    }
  };

  return { stop };
}

/**
 * Start precise V8 coverage for the Playwright page fixture.
 * Returns a no-op handle when coverage is disabled or the engine is not Chromium.
 * Setup/teardown failures log a warning and never fail the test.
 */
export async function startPageCoverage(
  options: StartPageCoverageOptions,
): Promise<PageCoverageHandle> {
  const enabled = options.enabled ?? isE2ECoverageEnabled();
  if (!enabled) return NOOP_HANDLE;

  try {
    const browserName = options.page.context().browser()?.browserType().name();
    if (browserName && browserName !== "chromium") return NOOP_HANDLE;
    return await createPageCoverageHandle(options, browserName);
  } catch (error) {
    console.warn(`[e2e-coverage] Coverage setup failed: ${errorMessage(error)}`);
    return NOOP_HANDLE;
  }
}

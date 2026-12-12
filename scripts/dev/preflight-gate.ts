#!/usr/bin/env bun
/**
 * @file scripts/dev/preflight-gate.ts
 * @description Fail-fast preflight for the pre-push gate.
 *
 * Every expensive gate step below assumes services that live outside the
 * repository: a real Redis for the L2 contract suite, an installed dependency
 * tree, and a build that matches the current manifests. When one of them is
 * missing the gate does not say so — it runs the full build, the full suite and
 * the integration harness first, then fails after ten-plus minutes with a stack
 * trace from inside a test.
 *
 * This turns those three preconditions into a check that finishes in under two
 * seconds and prints the exact command that fixes the environment.
 *
 * Redis resolution (features):
 * - `TEST_REDIS_URL` wins when set, even if the local auto-detect would work.
 * - When unset, a plain local Redis at `redis://127.0.0.1:6379/15` is probed
 *   with a short PING timeout and used when it answers, so a developer with the
 *   docker-compose Redis running needs no export.
 * - Otherwise the actionable "TEST_REDIS_URL is not set" error is kept.
 * - A URL password is never printed: display/failure text goes through
 *   `redactRedisUrl`.
 *
 * The decision is a pure function (`resolveRedisUrl`) so the environment rules
 * are unit-tested without touching a socket.
 *
 * Exit codes: 0 ready, 1 environment blocks the gate.
 */

import { connect } from "node:net";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const REDIS_TIMEOUT_MS = 2_000;
/** Auto-detect must not make a cold gate noticeably slower when nothing listens. */
const AUTODETECT_TIMEOUT_MS = 750;

/** The conventional local Redis (docker-compose) database for contract tests. */
export const LOCAL_REDIS_URL = "redis://127.0.0.1:6379/15";

const REDIS_HINT =
  'export TEST_REDIS_URL="redis://:<password>@127.0.0.1:6379/15"   # password: docker inspect redis --format "{{range .Config.Env}}{{println .}}{{end}}" | grep REDIS_PASSWORD';

/** Outcome of probing a Redis candidate. `error` must already be safe to print. */
export interface RedisProbe {
  reachable: boolean;
  error?: string;
}

export type RedisResolution =
  | { ok: true; url: string; source: "env" | "local-default" }
  | { ok: false; message: string; hint: string };

function line(label: string, value: string): void {
  console.log(`  ${label.padEnd(22)} ${value}`);
}

function fail(message: string, hint?: string): never {
  console.error(`\n🛑 Gate preflight: ${message}`);
  if (hint) console.error(`   ${hint}`);
  process.exit(1);
}

/**
 * Render a Redis URL for logs without its password.
 *
 * Returns the scheme, optional username, host/port and database only. An
 * unparseable value renders a placeholder rather than echoing the input, so a
 * malformed URL cannot leak a secret either.
 */
export function redactRedisUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "<invalid redis url>";
  }
  const username = url.username ? `${encodeURIComponent(url.username)}@` : "";
  return `${url.protocol}//${username}${url.host}${url.pathname}`;
}

/**
 * Decide which Redis URL the gate should use.
 *
 * - An explicit `TEST_REDIS_URL` always wins (its reachability is checked by the
 *   caller, which keeps the existing "not usable" error).
 * - With no explicit URL, the auto-detected local default is used when the
 *   probe answered, and the actionable export hint is returned otherwise.
 */
export function resolveRedisUrl(
  env: { TEST_REDIS_URL?: string | null | undefined },
  localProbe: RedisProbe,
): RedisResolution {
  const explicit = env.TEST_REDIS_URL?.trim();
  if (explicit) {
    return { ok: true, url: explicit, source: "env" };
  }

  if (localProbe.reachable) {
    return { ok: true, url: LOCAL_REDIS_URL, source: "local-default" };
  }

  const reason = localProbe.error ? ` (${localProbe.error})` : "";
  return {
    ok: false,
    message:
      `TEST_REDIS_URL is not set and no local Redis answered at ` +
      `${redactRedisUrl(LOCAL_REDIS_URL)}${reason}. The L2 cache contract suite needs a real Redis.`,
    hint: REDIS_HINT,
  };
}

/** Minimal RESP PING: speaks the protocol directly so no client is required. */
function pingRedis(rawUrl: string, timeoutMs = REDIS_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = new URL(rawUrl);
    if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
      reject(new Error(`unsupported protocol ${url.protocol}`));
      return;
    }
    const host = url.hostname || "127.0.0.1";
    const port = Number(url.port || 6379);
    const password = decodeURIComponent(url.password || "");
    const dbIndex = url.pathname.replace(/^\//, "");

    const socket = connect({ host, port });
    let buffer = "";
    let sentAuth = false;
    let sentSelect = false;

    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no response within ${timeoutMs}ms`));
    }, timeoutMs);

    const send = (command: string) => socket.write(command);

    socket.on("connect", () => {
      if (password) {
        sentAuth = true;
        send(`AUTH ${password}\r\n`);
      } else {
        send("PING\r\n");
      }
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.startsWith("-NOAUTH")) {
        clearTimeout(timer);
        socket.destroy();
        reject(new Error("AUTH required but TEST_REDIS_URL carries no password"));
        return;
      }
      if (buffer.startsWith("-")) {
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(buffer.trim().slice(1)));
        return;
      }
      if (sentAuth && !sentSelect) {
        // AUTH answered; move to the configured database, then PING.
        sentSelect = true;
        if (dbIndex) send(`SELECT ${dbIndex}\r\n`);
        else send("PING\r\n");
        buffer = "";
        return;
      }
      if (sentSelect && dbIndex && !buffer.includes("PONG")) {
        send("PING\r\n");
        buffer = "";
        return;
      }
      if (buffer.includes("PONG")) {
        clearTimeout(timer);
        socket.end();
        resolve("PONG");
      }
    });

    socket.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ECONNREFUSED") {
        reject(new Error(`nothing listening on ${host}:${port}`));
      } else {
        reject(error);
      }
    });
  });
}

async function probeRedis(rawUrl: string, timeoutMs: number): Promise<RedisProbe> {
  try {
    await pingRedis(rawUrl, timeoutMs);
    return { reachable: true };
  } catch (error) {
    return { reachable: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function main(): Promise<void> {
  const explicit = process.env.TEST_REDIS_URL?.trim();
  const resolution = resolveRedisUrl(
    { TEST_REDIS_URL: process.env.TEST_REDIS_URL },
    // Only probe the local default when the developer did not pin a URL.
    explicit ? { reachable: false } : await probeRedis(LOCAL_REDIS_URL, AUTODETECT_TIMEOUT_MS),
  );

  if (!resolution.ok) {
    fail(resolution.message, resolution.hint);
  }

  // The auto-detected URL was already validated by the probe above; an explicit
  // one still needs its own PING (that failure keeps the original message).
  if (resolution.source === "env") {
    try {
      await pingRedis(resolution.url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(`Redis at ${redactRedisUrl(resolution.url)} is not usable: ${message}`, REDIS_HINT);
    }
  }

  const target = redactRedisUrl(resolution.url);
  line(
    "Redis (TEST_REDIS_URL)",
    resolution.source === "local-default"
      ? `reachable at ${target} (auto-detected local default)`
      : `reachable at ${target}`,
  );

  if (!existsSync(join(root, "node_modules"))) {
    fail("node_modules is missing in this worktree.", "bun install --frozen-lockfile");
  }
  line("Dependencies", "node_modules present");

  const buildDir = join(root, "build");
  if (!existsSync(buildDir)) {
    console.log("  Build                  absent — the gate will build (cold run is slower)");
  } else {
    const buildTime = statSync(buildDir).mtimeMs;
    const manifests = ["package.json", "bun.lock"].filter((file) => existsSync(join(root, file)));
    const newestManifest = Math.max(...manifests.map((file) => statSync(join(root, file)).mtimeMs));
    if (buildTime < newestManifest) {
      console.log("  Build                  stale vs package.json/bun.lock — the gate rebuilds");
    } else {
      console.log("  Build                  fresh");
    }
  }

  console.log("\n✅ Gate preflight passed");
}

if (import.meta.main) {
  await main();
}

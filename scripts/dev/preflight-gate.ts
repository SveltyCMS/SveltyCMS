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
 * Exit codes: 0 ready, 1 environment blocks the gate.
 */

import { connect } from "node:net";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const REDIS_TIMEOUT_MS = 2_000;

function line(label: string, value: string): void {
  console.log(`  ${label.padEnd(22)} ${value}`);
}

function fail(message: string, hint?: string): never {
  console.error(`\n🛑 Gate preflight: ${message}`);
  if (hint) console.error(`   ${hint}`);
  process.exit(1);
}

/** Minimal RESP PING: speaks the protocol directly so no client is required. */
function pingRedis(rawUrl: string): Promise<string> {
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
      reject(new Error(`no response within ${REDIS_TIMEOUT_MS}ms`));
    }, REDIS_TIMEOUT_MS);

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

const redisUrl = process.env.TEST_REDIS_URL;
if (!redisUrl) {
  fail(
    "TEST_REDIS_URL is not set — the L2 cache contract suite needs a real Redis.",
    'export TEST_REDIS_URL="redis://:<password>@127.0.0.1:6379/15"   # password: docker inspect redis --format "{{range .Config.Env}}{{println .}}{{end}}" | grep REDIS_PASSWORD',
  );
}

try {
  await pingRedis(redisUrl);
  line("Redis (TEST_REDIS_URL)", `reachable at ${new URL(redisUrl).host}`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  fail(
    `Redis at ${new URL(redisUrl).host} is not usable: ${message}`,
    'export TEST_REDIS_URL="redis://:<password>@127.0.0.1:6379/15"   # password: docker inspect redis --format "{{range .Config.Env}}{{println .}}{{end}}" | grep REDIS_PASSWORD',
  );
}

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

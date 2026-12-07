#!/usr/bin/env bun
/**
 * @file scripts/migrations/2026-12-06-share-token-hash.ts
 * @description One-shot migration for persisted media share links.
 *
 * Before this migration a link could carry the RAW capability token in
 * `metadata.sharedLinks[].token`. The read path no longer honours that field —
 * matching is hash-only against `tokenHash` — so every row must be rewritten
 * before the new code serves traffic. The migration:
 *
 * - rewrites `token` to `tokenHash` (hashing a raw token, keeping a value that
 *   already is a SHA-256 digest), then deletes `token`;
 * - moves the legacy `expiry` field to `expiresAt`, then deletes `expiry`.
 *
 * The rewrite is key-level (`media.files.updateMetadata` patches only
 * `metadata.sharedLinks`), so a concurrent variant job cannot lose its write.
 *
 * Dry run by default; `--apply` writes. Every write is tenant-scoped.
 *
 * Usage:
 *   bun run scripts/migrations/2026-12-06-share-token-hash.ts
 *   bun run scripts/migrations/2026-12-06-share-token-hash.ts --apply
 */

import { createHash } from "node:crypto";
import type { DatabaseId, IDBAdapter, MediaItem } from "@src/databases/db-interface";

const PAGE_SIZE = 100;
const SHA256_HEX = /^[a-f0-9]{64}$/;

export interface MigrationArgs {
  apply: boolean;
  help: boolean;
  tenantId?: DatabaseId;
  limit: number | null;
}

export interface MigrationStats {
  failed: number;
  rewritten: number;
  scanned: number;
}

/** A persisted share link, as stored before and after the migration. */
export type StoredShareLink = Record<string, unknown> & {
  expiresAt?: unknown;
  expiry?: unknown;
  token?: unknown;
  tokenHash?: unknown;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isSha256Hex(value: string): boolean {
  return SHA256_HEX.test(value);
}

/**
 * Rewrites one stored link to the hash-only shape. Pure: returns a new object
 * and never mutates the input. A link without a token gains nothing (it is
 * unusable either way and is left otherwise untouched).
 */
export function migrateShareLink(link: StoredShareLink): {
  changed: boolean;
  link: StoredShareLink;
} {
  const next: StoredShareLink = { ...link };
  let changed = false;

  if (typeof next.token === "string" && next.token.length > 0) {
    if (typeof next.tokenHash !== "string" || next.tokenHash.length === 0) {
      // A digest written by the transitional format is kept as-is; a raw token
      // is hashed. Only the digest is ever persisted.
      next.tokenHash = isSha256Hex(next.token) ? next.token : sha256(next.token);
    }
    delete next.token;
    changed = true;
  }

  if (typeof next.expiry === "string" && next.expiry.length > 0) {
    if (typeof next.expiresAt !== "string" || next.expiresAt.length === 0) {
      next.expiresAt = next.expiry;
    }
    delete next.expiry;
    changed = true;
  }

  return { changed, link: next };
}

/** Rewrites a `sharedLinks` array; `changed` is false when it is already clean. */
export function migrateSharedLinks(links: unknown): {
  changed: boolean;
  links: unknown;
} {
  if (!Array.isArray(links)) return { changed: false, links };
  let changed = false;
  const migrated = links.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const result = migrateShareLink(entry as StoredShareLink);
    if (result.changed) changed = true;
    return result.link;
  });
  return { changed, links: migrated };
}

function installBunRuneStubs(): void {
  const runes = globalThis as unknown as Record<string, unknown>;
  if (typeof runes.$state === "undefined") {
    const identity = <T>(value: T): T => value;
    runes.$state = Object.assign(identity, { raw: identity });
  }
  if (typeof runes.$derived === "undefined") {
    runes.$derived = <T>(value: T): T => value;
  }
}

export function parseArgs(argv: readonly string[]): MigrationArgs {
  const args: MigrationArgs = { apply: false, help: false, limit: null };
  for (const raw of argv) {
    if (raw === "--help" || raw === "-h") {
      args.help = true;
    } else if (raw === "--apply") {
      args.apply = true;
    } else if (raw.startsWith("--tenant=")) {
      const value = raw.slice("--tenant=".length).trim();
      if (!value) throw new Error("--tenant requires a value");
      args.tenantId = value as DatabaseId;
    } else if (raw.startsWith("--limit=")) {
      const value = Number(raw.slice("--limit=".length));
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error("--limit requires a positive integer");
      }
      args.limit = value;
    } else {
      throw new Error(`unknown argument: ${raw}`);
    }
  }
  return args;
}

function printHelp(): void {
  console.log(`Usage: bun run scripts/migrations/2026-12-06-share-token-hash.ts [options]

  --apply             Write the rewritten links (default: dry run)
  --tenant=<id>       Restrict the sweep to one tenant
  --limit=<n>         Stop after n rewritten rows
  --help              Show this help

Run this ONCE before deploying the hash-only share read path. Rows that still
carry a raw token do not match after the deploy and fail closed (404).`);
}

/** Walk every media folder (root included) and rewrite legacy share links. */
export async function migrateShareTokens(
  db: IDBAdapter,
  args: MigrationArgs,
): Promise<MigrationStats> {
  const stats: MigrationStats = { failed: 0, rewritten: 0, scanned: 0 };
  const seen = new Set<string>();
  const tenantOptions = { tenantId: args.tenantId };

  const folders = await db.media.folders.getTree(undefined, tenantOptions);
  if (!folders.success) {
    throw new Error(folders.message || "could not list media folders");
  }
  const folderIds: Array<DatabaseId | undefined> = [
    undefined,
    ...folders.data.map((folder) => folder._id),
  ];

  let limitReached = false;
  scan: for (const folderId of folderIds) {
    let page = 1;
    for (;;) {
      const result = await db.media.files.getByFolder(folderId, {
        ...tenantOptions,
        page,
        pageSize: PAGE_SIZE,
        sortField: "createdAt",
        sortDirection: "asc",
      });
      if (!result.success) {
        throw new Error(
          result.message || `could not list media (folder "${String(folderId ?? "root")}")`,
        );
      }

      for (const row of result.data.items) {
        const rowId = String(row._id);
        if (seen.has(rowId)) continue;
        seen.add(rowId);
        stats.scanned += 1;

        const metadata = (row as MediaItem).metadata as
          | (Record<string, unknown> & { sharedLinks?: unknown })
          | undefined;
        const current = metadata?.sharedLinks;
        const migrated = migrateSharedLinks(current);
        if (!migrated.changed) continue;

        const label = typeof row.filename === "string" && row.filename ? row.filename : rowId;
        if (!args.apply) {
          stats.rewritten += 1;
          if (stats.rewritten <= 20) console.log(`  • ${label}: would rewrite share token(s)`);
        } else {
          try {
            const updated = await db.media.files.updateMetadata(
              row._id,
              { sharedLinks: migrated.links } as never,
              tenantOptions,
            );
            if (!updated.success) throw new Error(updated.message || "update failed");
            stats.rewritten += 1;
          } catch (err) {
            stats.failed += 1;
            console.error(`  ✖ ${label}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        if (args.limit !== null && stats.rewritten >= args.limit) {
          limitReached = true;
          break scan;
        }
      }

      if (!result.data.hasNextPage) break;
      page += 1;
    }
  }

  if (limitReached) console.log(`  (stopped at --limit=${args.limit})`);
  return stats;
}

export async function main(argv: readonly string[]): Promise<number> {
  let args: MigrationArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`[migrate:share-token-hash] ${err instanceof Error ? err.message : String(err)}`);
    printHelp();
    return 1;
  }
  if (args.help) {
    printHelp();
    return 0;
  }

  installBunRuneStubs();

  let db: IDBAdapter;
  try {
    const [{ loadAdapters }, dbModule, configState] = await Promise.all([
      import("@src/databases/db-init"),
      import("@src/databases/db"),
      import("@src/databases/config-state"),
    ]);
    const config = dbModule.loadPrivateConfig();
    const adapter = await loadAdapters(config);
    if (!adapter) throw new Error("could not load a database adapter");
    const connected = await adapter.connect(configState.getDatabaseConnectionString());
    if (!connected.success) throw new Error(connected.message || "database connection failed");
    db = adapter;
  } catch (err) {
    console.error(
      `[migrate:share-token-hash] fatal: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }

  try {
    console.log(
      `\n[migrate:share-token-hash] mode=${args.apply ? "APPLY" : "DRY RUN"} tenant=${args.tenantId ?? "all"}\n`,
    );
    const stats = await migrateShareTokens(db, args);
    console.log(
      `\n  scanned ${stats.scanned} · ${args.apply ? "rewritten" : "would rewrite"} ${stats.rewritten} · failed ${stats.failed}`,
    );
    if (!args.apply) console.log("  re-run with --apply to persist\n");
    return stats.failed > 0 ? 2 : 0;
  } finally {
    await db.disconnect?.();
  }
}

const isDirectCLI =
  typeof process !== "undefined" &&
  (process.argv?.[1]?.includes("2026-12-06-share-token-hash") === true ||
    process.argv?.[1]?.endsWith("2026-12-06-share-token-hash.ts") === true);

if (isDirectCLI) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error("Fatal:", err);
      process.exit(1);
    });
}

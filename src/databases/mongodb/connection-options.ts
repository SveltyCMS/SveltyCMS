/**
 * @file src/databases/mongodb/connection-options.ts
 * @description Pure, validated parsing for MongoDB connection environment variables
 * and shared write-concern normalization.
 *
 * Features:
 * - Strict allowlist for `MONGO_COMPRESSORS` (`auto`, `none`, `zstd`, `snappy`, `zstd,snappy`)
 * - Integer validation for `MONGODB_IDLE_TIMEOUT_MS` / `MONGODB_HEARTBEAT_MS`
 * - Optional `MONGODB_FAMILY`, `MONGODB_READ_CONCERN`, `MONGODB_WRITE_CONCERN`,
 *   `MONGODB_RETRY_WRITES`, `MONGODB_RETRY_READS`
 * - Single `{ w, j, wtimeout }` write-concern normalizer shared by Mongoose bulk
 *   options and raw driver command options
 */

export type MongoCompressor = "zstd" | "snappy";
export type MongoCompressorMode = "auto" | "none" | "explicit";

export interface CompressorSelection {
  mode: MongoCompressorMode;
  requested: MongoCompressor[];
}

export type MongoReadConcern = "local" | "majority" | "snapshot" | "linearizable" | "available";

export interface NormalizedWriteConcern {
  w?: number | "majority";
  j?: boolean;
  wtimeout?: number;
}

export interface MongoConnectionEnv {
  idleTimeoutMs: number;
  heartbeatMs: number;
  compressors: CompressorSelection;
  family?: 4 | 6;
  readConcern?: MongoReadConcern;
  writeConcern?: NormalizedWriteConcern;
  retryWrites?: boolean;
  retryReads?: boolean;
}

export type EnvWarn = (message: string) => void;

/** Driver `W` accepts a replica-set count or the `majority` tag. */
function normalizeW(value: unknown): number | "majority" | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "majority") return "majority";
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
  }
  return undefined;
}

const READ_CONCERNS: ReadonlySet<string> = new Set([
  "local",
  "majority",
  "snapshot",
  "linearizable",
  "available",
]);

const ALLOWED_COMPRESSOR_VALUES: Readonly<Record<string, CompressorSelection>> = Object.freeze({
  auto: { mode: "auto", requested: [] },
  none: { mode: "none", requested: [] },
  zstd: { mode: "explicit", requested: ["zstd"] },
  snappy: { mode: "explicit", requested: ["snappy"] },
  "zstd,snappy": { mode: "explicit", requested: ["zstd", "snappy"] },
});

/**
 * Parses `MONGO_COMPRESSORS` against the documented allowlist. Unknown values
 * log a warning and fall back to `auto` instead of silently picking a mode.
 */
export function parseCompressorSelection(
  raw: string | undefined,
  warn: EnvWarn = () => {},
): CompressorSelection {
  if (raw === undefined || raw.trim() === "") {
    return ALLOWED_COMPRESSOR_VALUES.auto;
  }
  const normalized = raw.trim().toLowerCase();
  const selected = ALLOWED_COMPRESSOR_VALUES[normalized];
  if (!selected) {
    warn(
      `[MongoDB] Invalid MONGO_COMPRESSORS="${raw}" — expected one of: auto, none, zstd, snappy, zstd,snappy. Falling back to auto.`,
    );
    return ALLOWED_COMPRESSOR_VALUES.auto;
  }
  return { mode: selected.mode, requested: [...selected.requested] };
}

/**
 * Parses a non-negative integer environment variable. Rejects empty strings,
 * non-integers, negative values, and non-finite numbers.
 */
export function parseEnvInteger(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
  warn: EnvWarn = () => {},
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    warn(`[MongoDB] Invalid ${name}="${raw}" — expected an integer >= ${min}. Using ${fallback}.`);
    return fallback;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < min) {
    warn(`[MongoDB] Invalid ${name}="${raw}" — expected an integer >= ${min}. Using ${fallback}.`);
    return fallback;
  }
  return parsed;
}

/** Parses a strict boolean-like environment variable (`true/false`, `1/0`). */
export function parseEnvBoolean(
  raw: string | undefined,
  name: string,
  warn: EnvWarn = () => {},
): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  warn(`[MongoDB] Invalid ${name}="${raw}" — expected true/false or 1/0. Ignoring.`);
  return undefined;
}

/** Parses `MONGODB_FAMILY` (`4` or `6`); unset/invalid means let the driver decide. */
export function parseFamilyEnv(
  raw: string | undefined,
  warn: EnvWarn = () => {},
): 4 | 6 | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim();
  if (normalized === "4") return 4;
  if (normalized === "6") return 6;
  warn(`[MongoDB] Invalid MONGODB_FAMILY="${raw}" — expected 4 or 6. Ignoring.`);
  return undefined;
}

/** Parses `MONGODB_READ_CONCERN` against the supported read-concern levels. */
export function parseReadConcernEnv(
  raw: string | undefined,
  warn: EnvWarn = () => {},
): MongoReadConcern | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (READ_CONCERNS.has(normalized)) return normalized as MongoReadConcern;
  warn(`[MongoDB] Invalid MONGODB_READ_CONCERN="${raw}" — ignoring.`);
  return undefined;
}

/**
 * Normalizes a write-concern hint/env value into the single
 * `{ w, j, wtimeout }` shape used for both MongoDB bulk options (`writeConcern`)
 * and raw collection command options. Driver 7.9 ignores the legacy top-level
 * `w` option on bulk writes, so scalar hints must be wrapped.
 */
export function normalizeWriteConcern(value: unknown): NormalizedWriteConcern | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return { w: value };
  }
  if (typeof value === "string") {
    return normalizeW(value) !== undefined ? { w: normalizeW(value) } : undefined;
  }
  if (typeof value !== "object" || Array.isArray(value)) return undefined;

  const record = value as Record<string, unknown>;
  const normalized: NormalizedWriteConcern = {};

  const w = normalizeW(record.w);
  if (w !== undefined) {
    normalized.w = w;
  }

  const journal = record.j ?? record.journal;
  if (typeof journal === "boolean") {
    normalized.j = journal;
  } else if (typeof journal === "string") {
    const lower = journal.trim().toLowerCase();
    if (lower === "true" || lower === "1") normalized.j = true;
    else if (lower === "false" || lower === "0") normalized.j = false;
  }

  const wtimeout = record.wtimeout ?? record.wtimeoutMS;
  const parsedTimeout =
    typeof wtimeout === "number"
      ? wtimeout
      : typeof wtimeout === "string" && /^\d+$/.test(wtimeout.trim())
        ? Number(wtimeout.trim())
        : NaN;
  if (Number.isFinite(parsedTimeout) && parsedTimeout >= 0) {
    normalized.wtimeout = parsedTimeout;
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Parses `MONGODB_WRITE_CONCERN` (numeric `w` or a string like `majority`). */
export function parseWriteConcernEnv(
  raw: string | undefined,
  warn: EnvWarn = () => {},
): NormalizedWriteConcern | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  const numeric = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
  const normalized = normalizeWriteConcern(numeric ?? trimmed);
  if (!normalized) {
    warn(`[MongoDB] Invalid MONGODB_WRITE_CONCERN="${raw}" — ignoring.`);
  }
  return normalized;
}

/** Parses and validates every connection-level MongoDB environment variable once. */
export function parseMongoConnectionEnv(
  env: Record<string, string | undefined>,
  warn: EnvWarn = () => {},
): MongoConnectionEnv {
  return {
    idleTimeoutMs: parseEnvInteger(
      env.MONGODB_IDLE_TIMEOUT_MS,
      "MONGODB_IDLE_TIMEOUT_MS",
      0,
      0,
      warn,
    ),
    // The MongoDB driver rejects heartbeatFrequencyMS below 500ms.
    heartbeatMs: parseEnvInteger(
      env.MONGODB_HEARTBEAT_MS,
      "MONGODB_HEARTBEAT_MS",
      10000,
      500,
      warn,
    ),
    compressors: parseCompressorSelection(env.MONGO_COMPRESSORS, warn),
    family: parseFamilyEnv(env.MONGODB_FAMILY, warn),
    readConcern: parseReadConcernEnv(env.MONGODB_READ_CONCERN, warn),
    writeConcern: parseWriteConcernEnv(env.MONGODB_WRITE_CONCERN ?? env.MONGO_WRITE_CONCERN, warn),
    retryWrites: parseEnvBoolean(env.MONGODB_RETRY_WRITES, "MONGODB_RETRY_WRITES", warn),
    retryReads: parseEnvBoolean(env.MONGODB_RETRY_READS, "MONGODB_RETRY_READS", warn),
  };
}

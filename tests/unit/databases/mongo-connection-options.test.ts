/**
 * @file tests/unit/databases/mongo-connection-options.test.ts
 * @description Unit tests for MongoDB connection environment validation and
 * shared write-concern normalization.
 *
 * ### Features:
 * - MONGO_COMPRESSORS strict allowlist + invalid fallback
 * - numeric validation for idle timeout / heartbeat
 * - family, readConcern, writeConcern, retry flags parsing
 * - normalizeWriteConcern scalar/object/alias shapes
 */

import { describe, expect, it, vi } from "vitest";
import {
  normalizeWriteConcern,
  parseCompressorSelection,
  parseEnvBoolean,
  parseEnvInteger,
  parseFamilyEnv,
  parseMongoConnectionEnv,
  parseReadConcernEnv,
  parseWriteConcernEnv,
} from "@src/databases/mongodb/connection-options";

describe("MongoDB connection env parsing", () => {
  it("validates MONGO_COMPRESSORS against the allowlist", () => {
    expect(parseCompressorSelection(undefined)).toEqual({ mode: "auto", requested: [] });
    expect(parseCompressorSelection("none")).toEqual({ mode: "none", requested: [] });
    expect(parseCompressorSelection("ZSTD")).toEqual({ mode: "explicit", requested: ["zstd"] });
    expect(parseCompressorSelection("snappy")).toEqual({ mode: "explicit", requested: ["snappy"] });
    expect(parseCompressorSelection("zstd,snappy")).toEqual({
      mode: "explicit",
      requested: ["zstd", "snappy"],
    });

    const warn = vi.fn();
    expect(parseCompressorSelection("snappy,zstd", warn)).toEqual({ mode: "auto", requested: [] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Invalid MONGO_COMPRESSORS"));
  });

  it("validates numeric env vars and rejects invalid values", () => {
    const warn = vi.fn();
    expect(parseEnvInteger("2500", "MONGODB_IDLE_TIMEOUT_MS", 0, 0, warn)).toBe(2500);
    expect(parseEnvInteger("0", "MONGODB_IDLE_TIMEOUT_MS", 99, 0, warn)).toBe(0);
    expect(parseEnvInteger("-5", "MONGODB_IDLE_TIMEOUT_MS", 0, 0, warn)).toBe(0);
    expect(parseEnvInteger("abc", "MONGODB_IDLE_TIMEOUT_MS", 0, 0, warn)).toBe(0);
    expect(parseEnvInteger("1.5", "MONGODB_IDLE_TIMEOUT_MS", 0, 0, warn)).toBe(0);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("parses booleans, family, and read concern", () => {
    expect(parseEnvBoolean("true", "X")).toBe(true);
    expect(parseEnvBoolean("0", "X")).toBe(false);
    expect(parseEnvBoolean("maybe", "X", () => {})).toBeUndefined();
    expect(parseFamilyEnv("4")).toBe(4);
    expect(parseFamilyEnv("6")).toBe(6);
    expect(parseFamilyEnv("5", () => {})).toBeUndefined();
    expect(parseReadConcernEnv("majority")).toBe("majority");
    expect(parseReadConcernEnv("bogus", () => {})).toBeUndefined();
  });

  it("normalizes scalar and object write concerns", () => {
    expect(normalizeWriteConcern(undefined)).toBeUndefined();
    expect(normalizeWriteConcern(1)).toEqual({ w: 1 });
    expect(normalizeWriteConcern("majority")).toEqual({ w: "majority" });
    expect(normalizeWriteConcern({ w: "majority", j: true, wtimeout: 500 })).toEqual({
      w: "majority",
      j: true,
      wtimeout: 500,
    });
    expect(normalizeWriteConcern({ w: 1, journal: false, wtimeoutMS: 250 })).toEqual({
      w: 1,
      j: false,
      wtimeout: 250,
    });
    expect(parseWriteConcernEnv("majority")).toEqual({ w: "majority" });
    expect(parseWriteConcernEnv("0")).toEqual({ w: 0 });
  });

  it("parses the full connection env with safe defaults and warnings", () => {
    const warn = vi.fn();
    const config = parseMongoConnectionEnv(
      {
        MONGO_COMPRESSORS: "bogus",
        MONGODB_IDLE_TIMEOUT_MS: "300000",
        MONGODB_HEARTBEAT_MS: "100",
        MONGODB_FAMILY: "6",
        MONGODB_READ_CONCERN: "majority",
        MONGODB_WRITE_CONCERN: "majority",
        MONGODB_RETRY_WRITES: "false",
        MONGODB_RETRY_READS: "true",
      },
      warn,
    );

    expect(config.idleTimeoutMs).toBe(300000);
    expect(config.heartbeatMs).toBe(10000); // below 500ms driver floor → fallback
    expect(config.compressors).toEqual({ mode: "auto", requested: [] });
    expect(config.family).toBe(6);
    expect(config.readConcern).toBe("majority");
    expect(config.writeConcern).toEqual({ w: "majority" });
    expect(config.retryWrites).toBe(false);
    expect(config.retryReads).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Invalid MONGO_COMPRESSORS"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Invalid MONGODB_HEARTBEAT_MS"));
  });
});

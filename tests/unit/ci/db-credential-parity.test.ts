/**
 * @file tests/unit/ci/db-credential-parity.test.ts
 * @description
 * Ensures docker-compose.yml, CI matrix, and integration runner defaults
 * all use the same official Docker image default credentials.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildDbMatrix } from "../../../.github/workflows/db-matrix";
import {
  DOCKER_DEFAULT_DB_CREDENTIALS,
  getBenchmarkTestEnv,
  getBenchmarkUdhPgDatabase,
  UDH_BENCHMARK_FIXTURE_DB,
} from "@src/utils/test-db-credentials";

const ROOT = join(import.meta.dirname, "../../..");

function readRepoFile(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), "utf8");
}

const CI_YML = readRepoFile(".github/workflows/ci.yml");

describe("Docker default DB credential parity", () => {
  it("docker-compose uses official image defaults (no custom testuser)", () => {
    const compose = readRepoFile("tests/docker-compose.yml");

    expect(compose).not.toContain("MONGO_INITDB_ROOT_USERNAME");
    expect(compose).not.toContain("MARIADB_USER:");
    expect(compose).toContain("MARIADB_ROOT_PASSWORD: mariadb");
    expect(compose).toContain("POSTGRES_PASSWORD: postgres");
    expect(compose).not.toContain("POSTGRES_USER:");
    expect(compose).toContain('pg_isready", "-U", "postgres"');
  });

  it("db-matrix.ts declares per-DB credentials matching test-db-credentials.ts", () => {
    const matrixSource = readRepoFile(".github/workflows/db-matrix.ts");

    for (const [db, expected] of Object.entries(DOCKER_DEFAULT_DB_CREDENTIALS)) {
      const userLiteral = JSON.stringify(expected.user);
      const passLiteral = JSON.stringify(expected.password);

      expect(matrixSource, `db-matrix missing db: "${db}" block`).toContain(`db: "${db}"`);
      expect(matrixSource).toContain(`db_user: ${userLiteral}`);
      expect(matrixSource).toContain(`db_password: ${passLiteral}`);
    }
  });

  it("getBenchmarkTestEnv mirrors ci.yml bench-core UDH_PG_DATABASE split", () => {
    expect(getBenchmarkUdhPgDatabase("postgresql")).toBe(UDH_BENCHMARK_FIXTURE_DB);
    expect(getBenchmarkUdhPgDatabase("mariadb")).toBe("sveltycms_test");

    const pgEnv = getBenchmarkTestEnv("postgresql");
    expect(pgEnv.UDH_PG_DATABASE).toBe(UDH_BENCHMARK_FIXTURE_DB);
    expect(pgEnv.PASSWORD_MIN_LENGTH).toBe("8");
    expect(pgEnv.BENCHMARK_NO_REDIS).toBe("1");

    const ci = CI_YML;
    expect(ci).toContain("UDH_PG_DATABASE:");
    expect(ci).toContain("sveltycms_udh_fixture");
  });

  it("passes Redis coordinates to the server for USE_REDIS=true benchmark variants", () => {
    const redisEnv = getBenchmarkTestEnv("sqlite", { USE_REDIS: "true" });
    expect(redisEnv.USE_REDIS).toBe("true");
    expect(redisEnv.BENCHMARK_NO_REDIS).toBe("0");
    expect(redisEnv.REDIS_HOST).toBe(process.env.REDIS_HOST || "127.0.0.1");
    expect(redisEnv.REDIS_PORT).toBe(process.env.REDIS_PORT || "6379");
    // The default matrix must not point at Redis at all.
    expect(getBenchmarkTestEnv("sqlite").REDIS_HOST).toBeUndefined();
  });

  it("ci.yml db-tests and bench-core use matrix db_user/db_password from the bootstrap matrix outputs", () => {
    const ci = CI_YML;

    expect(ci).toContain("DB_USER: ${{ matrix.db_user }}");
    expect(ci).toContain("DB_PASSWORD: ${{ matrix.db_password }}");
    expect(ci).not.toContain("Create MongoDB test user");
    // The matrix generator moved into bootstrap to avoid two extra runners.
    expect(ci).toMatch(
      /db-tests:[\s\S]*matrix: \$\{\{ fromJson\(needs\.bootstrap\.outputs\.db-matrix\) \}\}/,
    );
    // bench-core reads the narrowed matrix: PR / `next` development triggers run
    // SQLite alone under the fail gate (see db-matrix.ts --bench).
    expect(ci).toMatch(
      /bench-core:[\s\S]*matrix: \$\{\{ fromJson\(needs\.bootstrap\.outputs\.bench-matrix\) \}\}/,
    );
    // bench-summary must depend on bench-core; the tier gate (`plan`) is an
    // extra direct dependency, so match the list, not a fixed pair.
    expect(ci).toMatch(/bench-summary:[\s\S]*needs: \[[^\]]*bench-core[^\]]*\]/);
  });

  it("bench matrix narrows to SQLite on PR/next development triggers only", () => {
    expect(
      buildDbMatrix({ benchOnly: true, eventName: "push", ref: "refs/heads/main" }).db,
    ).toEqual(["sqlite", "mongodb", "mariadb", "postgresql"]);

    const nextPush = buildDbMatrix({ benchOnly: true, eventName: "push", ref: "refs/heads/next" });
    expect(nextPush.db).toEqual(["sqlite"]);
    expect(nextPush.include).toHaveLength(1);

    const pr = buildDbMatrix({
      benchOnly: true,
      eventName: "pull_request",
      ref: "refs/pull/42/merge",
    });
    expect(pr.db).toEqual(["sqlite"]);
    expect(pr.include).toHaveLength(1);

    // Merge queue, nightly and manual dispatch keep the full matrix even with --bench.
    for (const eventName of ["merge_group", "schedule", "workflow_dispatch"]) {
      expect(
        buildDbMatrix({ benchOnly: true, eventName, ref: "refs/heads/next" }).db,
        eventName,
      ).toHaveLength(4);
    }

    // Non-bench matrices are always full.
    expect(buildDbMatrix({ benchOnly: false, eventName: "pull_request" }).db).toHaveLength(4);
  });
});

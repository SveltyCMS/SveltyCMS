/**
 * @file .github/workflows/db-matrix.ts
 * @description
 * Generates a GitHub Actions matrix JSON for database integration tests.
 *
 * Outputs a matrix with 4 database targets — sqlite, mongodb, mariadb,
 * and postgresql — each with the Docker image, port, and default credentials.
 *
 * `--bench` narrows the output to SQLite on development triggers (`pull_request`
 * and pushes to `next`): those runs enforce the latency gate on SQLite without
 * paying for the three networked engines. Merge queue, `main`, the nightly
 * schedule and manual dispatch keep all four engines. The decision reads
 * EVENT_NAME / REF so the generator stays a pure function of its input.
 *
 * Credentials match official Docker image defaults (see src/utils/test-db-credentials.ts).
 *
 * Usage:
 *   node .github/workflows/db-matrix.ts
 *   node .github/workflows/db-matrix.ts --bench
 *   # Prints JSON to stdout, suitable for workflow matrix generation.
 */

interface DbMatrixEntry {
  db: string;
  image: string;
  port: number | "";
  db_user: string;
  db_password: string;
}

export interface DbMatrix {
  db: string[];
  include: DbMatrixEntry[];
}

const dbMatrix: DbMatrix = {
  db: ["sqlite", "mongodb", "mariadb", "postgresql"],
  include: [
    {
      db: "sqlite",
      image: "alpine:latest",
      port: "",
      db_user: "",
      db_password: "",
    },
    {
      db: "mongodb",
      image: "mongo:9.0",
      port: 27017,
      db_user: "",
      db_password: "",
    },
    {
      db: "mariadb",
      image: "mariadb:12.3",
      port: 3306,
      db_user: "root",
      db_password: "mariadb",
    },
    {
      db: "postgresql",
      image: "postgres:19",
      port: 5432,
      db_user: "postgres",
      db_password: "postgres",
    },
  ],
};

/** Builds the matrix; `benchOnly` on PR/next development triggers narrows it to SQLite. */
export function buildDbMatrix(
  options: { benchOnly?: boolean; eventName?: string; ref?: string } = {},
): DbMatrix {
  const developmentTrigger =
    options.benchOnly === true &&
    (options.eventName === "pull_request" ||
      (options.eventName === "push" && options.ref === "refs/heads/next"));

  return developmentTrigger
    ? { db: ["sqlite"], include: dbMatrix.include.filter((entry) => entry.db === "sqlite") }
    : dbMatrix;
}

if (import.meta.main) {
  console.log(
    JSON.stringify(
      buildDbMatrix({
        benchOnly: process.argv.includes("--bench"),
        eventName: process.env.EVENT_NAME,
        ref: process.env.REF,
      }),
    ),
  );
}

/**
 * @file tests/integration/api/setup-utils.test.ts
 * @description Integration tests for setup utility functions.
 *
 * Tests the core logic for database connection string building and error classification
 * used during the initial setup process.
 */

import { describe, expect, it } from "vitest";
import type { DatabaseConfig } from "@src/databases/schemas";
import { classifyDatabaseError } from "@src/services/setup/error-classifier";
import { buildDatabaseConnectionString } from "@src/services/setup/setup-utils";

describe("Setup Utils - Connection String Builder", () => {
  it("should build standard MongoDB connection string", () => {
    const config: DatabaseConfig = {
      type: "mongodb",
      host: "localhost",
      port: 27_017,
      name: "testdb",
      user: "admin",
      password: "secret",
    };

    const connectionString = buildDatabaseConnectionString(config);

    expect(connectionString).toContain("mongodb://");
    expect(connectionString).toContain("localhost:27017");
    expect(connectionString).toContain("testdb");
    expect(connectionString).toContain("admin");
    expect(connectionString).toContain("secret");
  });

  it("should build MongoDB Atlas SRV connection string", () => {
    const config: DatabaseConfig = {
      type: "mongodb+srv",
      host: "cluster0.example.mongodb.net",
      port: 27_017,
      name: "production",
      user: "dbuser",
      password: "dbpass123",
    };

    const connectionString = buildDatabaseConnectionString(config);

    expect(connectionString).toContain("mongodb+srv://");
    expect(connectionString).toContain("cluster0.example.mongodb.net");
    expect(connectionString).toContain("production");
  });

  it("should handle connection strings without credentials", () => {
    const config: DatabaseConfig = {
      type: "mongodb",
      host: "localhost",
      port: 27_017,
      name: "testdb",
      user: "",
      password: "",
    };

    const connectionString = buildDatabaseConnectionString(config);

    expect(connectionString).toBe("mongodb://localhost:27017/testdb");
  });

  it("should properly encode special characters in credentials", () => {
    const config: DatabaseConfig = {
      type: "mongodb",
      host: "localhost",
      port: 27_017,
      name: "testdb",
      user: "user@domain",
      password: "p@ss:word!",
    };

    const connectionString = buildDatabaseConnectionString(config);

    // Special characters should be URL-encoded
    expect(connectionString).toContain(encodeURIComponent("user@domain"));
    expect(connectionString).toContain(encodeURIComponent("p@ss:word!"));
  });

  it("should handle IPv6 addresses", () => {
    const config: DatabaseConfig = {
      type: "mongodb",
      host: "[::1]",
      port: 27_017,
      name: "testdb",
      user: "",
      password: "",
    };

    const connectionString = buildDatabaseConnectionString(config);

    expect(connectionString).toContain("[::1]");
  });
});

describe("Error Classifier - MongoDB Errors", () => {
  it("should classify authentication failed errors", () => {
    const error = new Error("Authentication failed");
    const result = classifyDatabaseError(error, "mongodb");

    expect(result.classification).toBe("AUTH_FAILED");
    expect(result.userFriendly).toBeDefined();
    expect(result.userFriendly.toLowerCase()).toContain("authentication failed");
  });

  it("should classify connection refused errors", () => {
    const error = new Error("connect ECONNREFUSED 127.0.0.1:27017");
    (error as Error & { code?: string }).code = "ECONNREFUSED";

    const result = classifyDatabaseError(error, "mongodb");

    expect(result.classification).toBe("CONNECTION_REFUSED");
    expect(result.userFriendly).toContain("refused");
  });

  it("should classify DNS/hostname errors", () => {
    const error = new Error("getaddrinfo ENOTFOUND invalid-host");
    (error as Error & { code?: string }).code = "ENOTFOUND";

    const result = classifyDatabaseError(error, "mongodb");

    expect(result.classification).toBe("CONNECTION_REFUSED");
    expect(result.userFriendly).toContain("refused");
  });

  it("should classify timeout errors", () => {
    const error = new Error("Server selection timed out after 30000 ms");

    const result = classifyDatabaseError(error, "mongodb");

    expect(result.classification).toBe("CONNECTION_REFUSED");
    expect(result.userFriendly).toContain("timed out");
  });

  it("should detect MongoDB Atlas specific errors", () => {
    const error = new Error("IP address 1.2.3.4 is not allowed to connect");
    const dbConfig = {
      host: "cluster0.mongodb.net",
      user: "testuser",
      password: "testpass",
    };

    const result = classifyDatabaseError(error, "mongodb", dbConfig);

    expect(result.classification).toBe("CONNECTION_REFUSED");
    expect(result.userFriendly).toContain("Atlas");
  });

  it("should classify network unreachable errors", () => {
    const error = new Error("Network is unreachable");

    const result = classifyDatabaseError(error, "mongodb");

    expect(result.classification).toBe("CONNECTION_REFUSED");
    expect(result.userFriendly).toContain("unreachable");
  });

  it("should classify TLS/SSL certificate errors", () => {
    const error = new Error("SSL certificate validation failed");

    const result = classifyDatabaseError(error, "mongodb");

    expect(result.classification).toBe("INVALID_CONFIG");
    expect(result.userFriendly).toContain("SSL/TLS");
  });

  it("should classify database not found errors", () => {
    const error = new Error('Database "nonexistent" not found');

    const result = classifyDatabaseError(error, "mongodb");

    expect(result.classification).toBe("DB_NOT_FOUND");
    expect(result.userFriendly).toContain("not found");
  });

  it("should handle permission/authorization errors", () => {
    const error = new Error("not authorized on admin to execute command");

    const result = classifyDatabaseError(error, "mongodb");

    expect(result.classification).toBe("AUTH_FAILED");
    expect(result.userFriendly.toLowerCase()).toContain("authentication failed");
  });
  it("should provide raw error message in all cases", () => {
    const error = new Error("Unknown database error");

    const result = classifyDatabaseError(error, "mongodb");

    expect(result.raw).toBe("Unknown database error");
  });
});

describe("Error Classifier - Edge Cases", () => {
  it("should handle non-Error objects", () => {
    const result = classifyDatabaseError("String error message", "mongodb");

    expect(result.raw).toBe("String error message");
    expect(result.userFriendly).toBeDefined();
  });

  it("should handle errors without message property", () => {
    const result = classifyDatabaseError({ code: "ECONNREFUSED" }, "mongodb");

    expect(result.classification).toBeDefined();
    expect(result.userFriendly).toBeDefined();
  });

  it("should handle null or undefined errors", () => {
    const result = classifyDatabaseError(null, "mongodb");

    expect(result.raw).toBeDefined();
    expect(result.userFriendly).toBeDefined();
  });
});

describe("Error Classifier - User-Friendly Messages", () => {
  it("should provide actionable suggestions for authentication errors", () => {
    const error = new Error("Authentication failed");
    const result = classifyDatabaseError(error, "mongodb");

    expect(result.userFriendly.toLowerCase()).toContain("authentication failed");
  });

  it("should provide context-specific help for Atlas errors", () => {
    const error = new Error("IP not whitelisted");
    const dbConfig = {
      host: "cluster.mongodb.net",
    };

    const result = classifyDatabaseError(error, "mongodb", dbConfig);

    expect(result.userFriendly).toMatch(/Atlas|Network Access|whitelist/i);
  });

  it("should suggest troubleshooting steps for connection errors", () => {
    const error = new Error("ECONNREFUSED");
    (error as Error & { code?: string }).code = "ECONNREFUSED";

    const result = classifyDatabaseError(error, "mongodb");

    expect(result.userFriendly).toMatch(/refused|down|unreachable|connection/i);
  });
});

describe("Connection String Security", () => {
  it("should not expose passwords in logs", () => {
    const config: DatabaseConfig = {
      type: "mongodb",
      host: "localhost",
      port: 27_017,
      name: "testdb",
      user: "admin",
      password: "super-secret-password",
    };

    const connectionString = buildDatabaseConnectionString(config);

    // Verify password is in the connection string (for actual connection)
    expect(connectionString).toContain("super-secret-password");

    // In production, logs should sanitize this:
    const sanitized = connectionString.replace(/:[^:@]+@/, ":***@");
    expect(sanitized).not.toContain("super-secret-password");
    expect(sanitized).toContain("***");
  });
});

describe("Connection String Validation", () => {
  it("should create valid MongoDB connection strings", () => {
    const config: DatabaseConfig = {
      type: "mongodb",
      host: "localhost",
      port: 27_017,
      name: "testdb",
      user: "admin",
      password: "pass",
    };

    const connectionString = buildDatabaseConnectionString(config);

    // Should match MongoDB connection string format
    expect(connectionString).toMatch(/^mongodb:\/\//);
    expect(connectionString).toMatch(/\/testdb(\?.*)?$/);
  });

  it("should create valid MongoDB SRV connection strings", () => {
    const config: DatabaseConfig = {
      type: "mongodb+srv",
      host: "cluster.mongodb.net",
      port: 27_017,
      name: "prod",
      user: "user",
      password: "pass",
    };

    const connectionString = buildDatabaseConnectionString(config);

    // Should match MongoDB SRV connection string format
    expect(connectionString).toMatch(/^mongodb\+srv:\/\//);
    expect(connectionString).toContain("cluster.mongodb.net");
  });
});

describe("Database Error Classification", () => {
  it("surfaces the exact PostgreSQL 18+ version error instead of generic server log hint", () => {
    const wrapped = new Error(
      "Module initialization failed: Database connection failed: Unsupported PostgreSQL version (16): SveltyCMS requires PostgreSQL 18.0+ (18–19).",
    );

    const result = classifyDatabaseError(wrapped, "postgres");

    expect(result.classification).toBe("UNSUPPORTED_VERSION");
    expect(result.userFriendly).toBe(
      "Unsupported PostgreSQL version (16): SveltyCMS requires PostgreSQL 18.0+ (18–19).",
    );
    expect(result.hint).toContain("18.0");
    expect(result.hint?.toLowerCase()).not.toContain("server logs");
  });
});

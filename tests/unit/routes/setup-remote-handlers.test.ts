/**
 * @file tests/unit/routes/setup-remote-handlers.test.ts
 * @description Executes the /setup remote handlers behind the transport wrapper:
 * the fail-closed guard, the setup-token gate, the delegation into `setup.server`,
 * the session-cookie hand-off after completion and the driver installer.
 *
 * The registration test only pins the primitive (`command` vs `query`) and the
 * payload schema. A handler that skipped its guard, dropped the caller's flags
 * or forgot to clear the setup cache afterwards would still pass that one.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "@utils/logger";

const mocks = vi.hoisted(() => ({
  isSetupCompleteAsync: vi.fn(),
  invalidateSetupCache: vi.fn(),
  assertSetupAccessAllowed: vi.fn(),
  assertSetupToken: vi.fn(),
  readSetupTokenFromRequest: vi.fn(),
  resolveSetupClientAddress: vi.fn(),
  setCookie: vi.fn(),
  readFile: vi.fn(),
  existsSync: vi.fn(),
  execFile: vi.fn(),
  server: {
    testDatabaseConnection: vi.fn(),
    seedDatabase: vi.fn(),
    completeSetup: vi.fn(),
    testEmailConnection: vi.fn(),
    testRedisConnection: vi.fn(),
    probeRedis: vi.fn(),
  },
}));

const state = vi.hoisted(() => ({
  url: new URL("https://cms.example.com/setup"),
}));

vi.mock("$app/server", () => ({
  query: (_schema: unknown, handler: unknown) => handler,
  command: (_schema: unknown, handler: unknown) => handler,
  getRequestEvent: () => ({
    url: state.url,
    request: new Request(state.url, { method: "POST" }),
    cookies: { set: mocks.setCookie, get: vi.fn(), delete: vi.fn() },
    getClientAddress: () => "127.0.0.1",
  }),
}));

vi.mock("@utils/server/setup-check", () => ({
  isSetupCompleteAsync: mocks.isSetupCompleteAsync,
  invalidateSetupCache: mocks.invalidateSetupCache,
}));
vi.mock("@src/utils/server/setup-check", () => ({
  isSetupCompleteAsync: mocks.isSetupCompleteAsync,
  invalidateSetupCache: mocks.invalidateSetupCache,
}));

vi.mock("@src/services/setup/setup-token.server", () => ({
  assertSetupAccessAllowed: mocks.assertSetupAccessAllowed,
  assertSetupToken: mocks.assertSetupToken,
  readSetupTokenFromRequest: mocks.readSetupTokenFromRequest,
  resolveSetupClientAddress: mocks.resolveSetupClientAddress,
}));

vi.mock("@src/services/setup/setup.server", () => ({ ...mocks.server }));

vi.mock("@src/databases/auth/constants", () => ({
  getSessionCookieName: (isSecure: boolean) =>
    isSecure ? "__Secure-auth_sessions" : "auth_sessions",
  isSecureCookieContext: (protocol: string, hostname: string) =>
    protocol === "https:" && hostname !== "localhost" && hostname !== "127.0.0.1",
}));

vi.mock("node:fs/promises", () => ({ readFile: mocks.readFile }));
vi.mock("node:fs", () => ({ existsSync: mocks.existsSync }));
vi.mock("node:child_process", () => ({ execFile: mocks.execFile }));

import * as setupRemote from "@src/routes/setup/setup.remote";

/* The transport wrappers are mocked to return the bare handler, so each export
   is callable with its parsed payload. */
const readSetupHints = setupRemote.readSetupHints as unknown as () => Promise<{
  template: string;
  db: string;
}>;
const testDatabaseConnection = setupRemote.testDatabaseConnection as unknown as (input: {
  configData: Record<string, unknown>;
  createIfMissing?: boolean;
  allowOverwrite?: boolean;
  ownsDatabase?: boolean;
}) => Promise<unknown>;
const seedDatabase = setupRemote.seedDatabase as unknown as (input: {
  configData: Record<string, unknown>;
  systemData?: Record<string, unknown>;
}) => Promise<unknown>;
const completeSetup = setupRemote.completeSetup as unknown as (input: {
  database: Record<string, unknown>;
  admin: Record<string, unknown>;
  system?: Record<string, unknown>;
  emailSettings?: Record<string, unknown>;
}) => Promise<{
  success?: boolean;
  sessionCookie?: { value: string; attributes: Record<string, unknown> };
}>;
const testEmailConnection = setupRemote.testEmailConnection as unknown as (
  input: Record<string, unknown>,
) => Promise<unknown>;
const testRedisConnection = setupRemote.testRedisConnection as unknown as (input: {
  host?: string;
  port?: number;
  password?: string;
}) => Promise<unknown>;
const probeRedis = setupRemote.probeRedis as unknown as () => Promise<unknown>;
const installDatabaseDriver = setupRemote.installDatabaseDriver as unknown as (
  dbType: string,
) => Promise<{ success: boolean; message?: string; alreadyInstalled?: boolean; package?: string }>;

const dbConfig = { type: "postgresql", host: "db", port: 5432, name: "cms" };

describe("setup remote guard", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    state.url = new URL("https://cms.example.com/setup");
    mocks.isSetupCompleteAsync.mockResolvedValue(false);
    mocks.readSetupTokenFromRequest.mockReturnValue("setup-token");
    mocks.existsSync.mockReturnValue(true);
    mocks.resolveSetupClientAddress.mockImplementation((read: () => string) => read());
  });

  it("fails closed with 403 once setup is complete and calls nothing else", async () => {
    mocks.isSetupCompleteAsync.mockResolvedValue(true);

    await expect(readSetupHints()).rejects.toMatchObject({
      status: 403,
      code: "SETUP_ALREADY_COMPLETE",
    });
    await expect(probeRedis()).rejects.toMatchObject({ status: 403 });
    expect(mocks.assertSetupAccessAllowed).not.toHaveBeenCalled();
    expect(mocks.server.probeRedis).not.toHaveBeenCalled();
  });

  it("hands the resolved client address to the access check", async () => {
    mocks.resolveSetupClientAddress.mockImplementation((read: () => string) => read());
    mocks.server.probeRedis.mockResolvedValue({ available: true });

    await probeRedis();

    expect(mocks.assertSetupAccessAllowed).toHaveBeenCalledWith("127.0.0.1");
  });

  it("propagates a refused access check before touching setup.server", async () => {
    mocks.assertSetupAccessAllowed.mockImplementationOnce(() => {
      throw new Error("Setup is local-only");
    });

    await expect(probeRedis()).rejects.toThrow("Setup is local-only");
    expect(mocks.server.probeRedis).not.toHaveBeenCalled();
  });

  it("refuses a command when the setup token does not match", async () => {
    mocks.assertSetupToken.mockImplementationOnce(() => {
      throw new Error("Invalid setup token");
    });

    await expect(testDatabaseConnection({ configData: dbConfig })).rejects.toThrow(
      "Invalid setup token",
    );
    expect(mocks.server.testDatabaseConnection).not.toHaveBeenCalled();
  });

  it("reads the token from the request and passes it to the assertion", async () => {
    mocks.server.probeRedis.mockResolvedValue({ available: true });

    await probeRedis();

    expect(mocks.assertSetupToken).toHaveBeenCalledWith("setup-token");
  });
});

describe("setup remote delegation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    state.url = new URL("https://cms.example.com/setup");
    mocks.isSetupCompleteAsync.mockResolvedValue(false);
    mocks.readSetupTokenFromRequest.mockReturnValue("setup-token");
    mocks.existsSync.mockReturnValue(true);
    mocks.resolveSetupClientAddress.mockImplementation((read: () => string) => read());
  });

  it("forwards the database config and the caller's flags", async () => {
    mocks.server.testDatabaseConnection.mockResolvedValue({ success: true });

    await testDatabaseConnection({
      configData: dbConfig,
      createIfMissing: true,
      allowOverwrite: true,
      ownsDatabase: true,
    });

    expect(mocks.server.testDatabaseConnection).toHaveBeenCalledWith(dbConfig, true, true, true);
  });

  it("defaults the optional database flags to false", async () => {
    mocks.server.testDatabaseConnection.mockResolvedValue({ success: true });

    await testDatabaseConnection({ configData: dbConfig });

    expect(mocks.server.testDatabaseConnection).toHaveBeenCalledWith(dbConfig, false, false, false);
  });

  it("defaults seedDatabase systemData to an empty object", async () => {
    mocks.server.seedDatabase.mockResolvedValue({ success: true });

    await seedDatabase({ configData: dbConfig });

    expect(mocks.server.seedDatabase).toHaveBeenCalledWith(dbConfig, {});
  });

  it("forwards the email settings verbatim", async () => {
    const cfg = {
      host: "smtp.example.com",
      port: 587,
      user: "mailer",
      password: "secret",
      from: "cms@example.com",
      secure: false,
      testEmail: "admin@example.com",
    };
    mocks.server.testEmailConnection.mockResolvedValue({ success: true });

    await testEmailConnection(cfg);

    expect(mocks.server.testEmailConnection).toHaveBeenCalledWith(cfg);
  });

  it("defaults the Redis target to localhost:6379", async () => {
    mocks.server.testRedisConnection.mockResolvedValue({ success: true });

    await testRedisConnection({});

    expect(mocks.server.testRedisConnection).toHaveBeenCalledWith("localhost", 6379, undefined);
  });

  it("forwards an explicit Redis target and password", async () => {
    mocks.server.testRedisConnection.mockResolvedValue({ success: true });

    await testRedisConnection({ host: "redis", port: 6380, password: "pw" });

    expect(mocks.server.testRedisConnection).toHaveBeenCalledWith("redis", 6380, "pw");
  });

  it("returns the probeRedis result", async () => {
    mocks.server.probeRedis.mockResolvedValue({ available: false, reason: "connection refused" });

    await expect(probeRedis()).resolves.toEqual({
      available: false,
      reason: "connection refused",
    });
  });
});

describe("completeSetup session hand-off", () => {
  const payload = {
    database: dbConfig,
    admin: { username: "admin", email: "admin@example.com", password: "Password123!" },
    system: {},
    emailSettings: {},
  };
  const finished = {
    success: true,
    sessionCookie: { value: "session-value", attributes: { httpOnly: true, sameSite: "lax" } },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    state.url = new URL("https://cms.example.com/setup");
    mocks.isSetupCompleteAsync.mockResolvedValue(false);
    mocks.readSetupTokenFromRequest.mockReturnValue("setup-token");
    mocks.resolveSetupClientAddress.mockImplementation((read: () => string) => read());
  });

  it("sets the secure session cookie and clears the setup cache", async () => {
    mocks.server.completeSetup.mockResolvedValue(finished);

    await completeSetup(payload);

    expect(mocks.setCookie).toHaveBeenCalledWith(
      "__Secure-auth_sessions",
      "session-value",
      expect.objectContaining({ secure: true, path: "/", httpOnly: true }),
    );
    expect(mocks.invalidateSetupCache).toHaveBeenCalledWith(false, true);
  });

  it("uses the plain cookie name on an insecure loopback origin", async () => {
    state.url = new URL("http://localhost/setup");
    mocks.server.completeSetup.mockResolvedValue(finished);

    await completeSetup(payload);

    expect(mocks.setCookie).toHaveBeenCalledWith(
      "auth_sessions",
      "session-value",
      expect.objectContaining({ secure: false, path: "/" }),
    );
  });

  it("sets no cookie when completion did not return one", async () => {
    mocks.server.completeSetup.mockResolvedValue({ success: false });

    await expect(completeSetup(payload)).resolves.toEqual({ success: false });
    expect(mocks.setCookie).not.toHaveBeenCalled();
    expect(mocks.invalidateSetupCache).not.toHaveBeenCalled();
  });

  it("still returns the result when setting the cookie throws", async () => {
    mocks.server.completeSetup.mockResolvedValue(finished);
    mocks.setCookie.mockImplementationOnce(() => {
      throw new Error("cookie boom");
    });

    await expect(completeSetup(payload)).resolves.toEqual(finished);
    expect(vi.mocked(logger.error)).toHaveBeenCalled();
  });
});

describe("installDatabaseDriver", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    state.url = new URL("https://cms.example.com/setup");
    mocks.isSetupCompleteAsync.mockResolvedValue(false);
    mocks.readSetupTokenFromRequest.mockReturnValue("setup-token");
    mocks.existsSync.mockReturnValue(true);
    mocks.resolveSetupClientAddress.mockImplementation((read: () => string) => read());
  });

  it("needs no package for sqlite", async () => {
    await expect(installDatabaseDriver("sqlite")).resolves.toMatchObject({
      success: true,
      message: "No driver installation needed (or invalid type).",
    });
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it("reports an already installed driver instead of installing it", async () => {
    await expect(installDatabaseDriver("postgresql")).resolves.toMatchObject({
      success: true,
      alreadyInstalled: true,
      package: "postgres",
    });
    expect(mocks.execFile).not.toHaveBeenCalled();
  });
});

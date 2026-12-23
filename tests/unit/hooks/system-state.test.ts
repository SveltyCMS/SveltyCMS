/**
 * @file tests/unit/hooks/system-state.test.ts
 * @description Table-driven tests for the handleSystemState gatekeeper state × route matrix.
 *
 * Features:
 * - Allowed route matrix across READY, DEGRADED, IDLE, INITIALIZING, FAILED and setup-incomplete states
 * - Restricted route matrix: setup redirects and 503 responses (API JSON + page error)
 * - Keeps the degraded-services locals contract and a single FAILED 503 assertion
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetSystemState,
  setSystemState,
  updateServiceHealth,
  type ServiceName,
} from "@src/stores/system/state.svelte.ts";
import { handleSystemState, resetInitializationState } from "@src/hooks/handle-system-state";
import { createMockEvent } from "./hooks-fixtures";

// Disable TEST_MODE so the state machine logic actually runs (CI sets TEST_MODE=true)
const originalTestMode = process.env.TEST_MODE;
delete process.env.TEST_MODE;

const mockResolve = vi.fn(() => Promise.resolve(new Response("OK", { status: 200 })));

const ALL_SERVICES: ServiceName[] = [
  "database",
  "auth",
  "cache",
  "contentSystem",
  "themeManager",
  "widgets",
];

interface StateRow {
  label: string;
  state: string;
  setupComplete: boolean;
  path: string;
  /** Service health overrides applied after every service starts healthy. */
  unhealthy?: ServiceName[];
  /** Expected `locals.degradedServices` for this response. */
  degradedServices?: string[];
}

const ALLOW_ROWS: StateRow[] = [
  {
    label: "READY · /dashboard resolves",
    state: "READY",
    setupComplete: true,
    path: "/dashboard",
  },
  {
    label: "READY · API route resolves",
    state: "READY",
    setupComplete: true,
    path: "/api/collections/get",
  },
  {
    label: "READY (setup incomplete) · setup route resolves",
    state: "READY",
    setupComplete: false,
    path: "/setup/database",
  },
  {
    label: "DEGRADED · page resolves",
    state: "DEGRADED",
    setupComplete: true,
    path: "/dashboard",
    unhealthy: ["cache"],
  },
  {
    label: "DEGRADED · API route resolves with degradedServices",
    state: "DEGRADED",
    setupComplete: true,
    path: "/api/collections",
    unhealthy: ["cache"],
    degradedServices: ["cache"],
  },
  {
    label: "DEGRADED · health check resolves",
    state: "DEGRADED",
    setupComplete: true,
    path: "/api/system/health",
    unhealthy: ["cache"],
  },
  {
    label: "IDLE · /setup resolves",
    state: "IDLE",
    setupComplete: false,
    path: "/setup",
  },
  {
    label: "IDLE · /setup/database resolves",
    state: "IDLE",
    setupComplete: false,
    path: "/setup/database",
  },
  {
    label: "IDLE · health check resolves",
    state: "IDLE",
    setupComplete: false,
    path: "/api/system/health",
  },
  {
    label: "IDLE · /static asset resolves",
    state: "IDLE",
    setupComplete: false,
    path: "/static/logo.png",
  },
  {
    label: "IDLE · root resolves",
    state: "IDLE",
    setupComplete: false,
    path: "/",
  },
  {
    label: "IDLE · /login resolves",
    state: "IDLE",
    setupComplete: false,
    path: "/login",
  },
  {
    label: "IDLE · /assets asset resolves",
    state: "IDLE",
    setupComplete: false,
    path: "/assets/main.js",
  },
  {
    label: "IDLE · /favicon.ico resolves",
    state: "IDLE",
    setupComplete: false,
    path: "/favicon.ico",
  },
  {
    label: "IDLE · /_app internal asset resolves",
    state: "IDLE",
    setupComplete: false,
    path: "/_app/immutable/assets/main.js",
  },
  {
    label: "INITIALIZING · setup route resolves",
    state: "INITIALIZING",
    setupComplete: false,
    path: "/setup/database",
  },
  {
    label: "INITIALIZING · health check resolves",
    state: "INITIALIZING",
    setupComplete: true,
    path: "/api/system/health",
  },
  {
    label: "INITIALIZING · dashboard resolves via self-healing bypass",
    state: "INITIALIZING",
    setupComplete: true,
    path: "/dashboard",
  },
  {
    label: "FAILED · health check resolves",
    state: "FAILED",
    setupComplete: true,
    path: "/api/system/health",
    unhealthy: ["database"],
  },
  {
    label: "FAILED · dashboard health check resolves",
    state: "FAILED",
    setupComplete: true,
    path: "/api/dashboard/health",
    unhealthy: ["database"],
  },
  {
    label: "FAILED · well-known bootstrap route resolves",
    state: "FAILED",
    setupComplete: true,
    path: "/.well-known/security.txt",
    unhealthy: ["database"],
  },
  {
    label: "FAILED (setup incomplete) · setup route resolves so admin can reconfigure",
    state: "FAILED",
    setupComplete: false,
    path: "/setup",
    unhealthy: ["database"],
  },
];

interface RestrictedRow {
  label: string;
  state: string;
  setupComplete: boolean;
  path: string;
  expectation:
    | { kind: "redirect"; status: number; location: string }
    | { kind: "api-503" }
    | { kind: "page-503" };
}

const RESTRICTED_ROWS: RestrictedRow[] = [
  {
    label: "READY (setup complete) · /setup redirects to /login",
    state: "READY",
    setupComplete: true,
    path: "/setup",
    expectation: { kind: "redirect", status: 302, location: "/login" },
  },
  {
    label: "IDLE (setup incomplete) · non-setup page redirects to /setup",
    state: "IDLE",
    setupComplete: false,
    path: "/dashboard",
    expectation: { kind: "redirect", status: 302, location: "/setup" },
  },
  {
    label: "IDLE (setup incomplete) · non-setup API returns 503 JSON",
    state: "IDLE",
    setupComplete: false,
    path: "/api/collections/get",
    expectation: { kind: "api-503" },
  },
  {
    label: "FAILED · non-bootstrap page returns 503",
    state: "FAILED",
    setupComplete: true,
    path: "/dashboard",
    expectation: { kind: "page-503" },
  },
];

function prepareState(row: Pick<StateRow, "state" | "setupComplete" | "unhealthy">): void {
  resetInitializationState();
  resetSystemState();
  for (const service of ALL_SERVICES) {
    updateServiceHealth(
      service,
      row.unhealthy?.includes(service) ? "unhealthy" : "healthy",
      "test",
    );
  }
  setSystemState(row.state as never);
  (globalThis as any).mockSetupCheck.setSetupComplete(row.setupComplete);
  mockResolve.mockClear();
}

describe("handleSystemState - state × route matrix", () => {
  beforeEach(() => {
    delete process.env.TEST_MODE;
  });

  afterAll(() => {
    if (originalTestMode === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = originalTestMode;
  });

  it("allows bootstrap, health, static, ready, and degraded routes across states", async () => {
    for (const row of ALLOW_ROWS) {
      prepareState(row);
      const event = createMockEvent(row.path);

      const response = await handleSystemState({ event, resolve: mockResolve });

      expect(response.status, row.label).toBe(200);
      expect(mockResolve, row.label).toHaveBeenCalledWith(event);
      if (row.degradedServices) {
        expect(event.locals.degradedServices, row.label).toEqual(row.degradedServices);
      }
    }
  });

  it("redirects or blocks restricted state × route combinations", async () => {
    for (const row of RESTRICTED_ROWS) {
      prepareState(row);
      const event = createMockEvent(row.path);

      if (row.expectation.kind === "redirect") {
        const response = await handleSystemState({ event, resolve: mockResolve });
        expect(response.status, row.label).toBe(row.expectation.status);
        expect(response.headers.get("Location"), row.label).toBe(row.expectation.location);
        expect(mockResolve, row.label).not.toHaveBeenCalled();
      } else if (row.expectation.kind === "api-503") {
        const response = await handleSystemState({ event, resolve: mockResolve });
        expect(response.status, row.label).toBe(503);
        const data = (await response.json()) as { message?: string };
        expect(data.message, row.label).toMatch(/temporarily unavailable/i);
        expect(mockResolve, row.label).not.toHaveBeenCalled();
      } else {
        await expect(
          handleSystemState({ event, resolve: mockResolve }),
          row.label,
        ).rejects.toMatchObject({ status: 503 });
        expect(mockResolve, row.label).not.toHaveBeenCalled();
      }
    }
  });
});

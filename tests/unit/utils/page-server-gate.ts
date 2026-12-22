/**
 * @file tests/unit/utils/page-server-gate.ts
 * @description Shared test helpers for `+page.server.ts` admin gates.
 *
 * ### Features:
 * - `makePageLocals()` builds admin or non-admin page `locals` with tenant defaults
 * - `expectAdminGate()` runs a loader as admin, asserts the non-admin 403, and returns
 *   the admin result
 */

import { expect } from "vitest";

export interface PageLocalsOverrides {
  admin?: boolean;
  user?: Record<string, unknown> | null;
  isAdmin?: boolean;
  roles?: Array<Record<string, unknown>>;
  tenantId?: string | null;
  [key: string]: unknown;
}

const DEFAULT_ADMIN_USER = {
  _id: "admin-1",
  email: "admin@example.com",
  role: "admin",
};

const DEFAULT_EDITOR_USER = {
  _id: "editor-1",
  email: "editor@example.com",
  role: "editor",
};

export function makePageLocals(overrides: PageLocalsOverrides = {}): Record<string, unknown> {
  const {
    admin = true,
    user: userOverride,
    isAdmin: isAdminOverride,
    roles: rolesOverride,
    tenantId: tenantIdOverride,
    ...extra
  } = overrides;
  return {
    ...extra,
    user:
      userOverride === undefined
        ? admin
          ? DEFAULT_ADMIN_USER
          : DEFAULT_EDITOR_USER
        : userOverride,
    isAdmin: isAdminOverride === undefined ? admin : isAdminOverride,
    roles: rolesOverride === undefined ? [] : rolesOverride,
    tenantId: tenantIdOverride === undefined ? "t1" : tenantIdOverride,
  };
}

export interface AdminGateOptions {
  /** Base event fields (url, params, parent, depends, ...) merged into both calls. */
  event?: Record<string, unknown>;
  /** Locals overrides for the admin call. */
  adminLocals?: PageLocalsOverrides;
  /** Locals overrides for the non-admin call. */
  nonAdminLocals?: PageLocalsOverrides;
  /** Optional expected admin result shape. */
  expectAdmin?: Record<string, unknown>;
  /** Optional custom assertion on the admin result. */
  checkAdmin?: (result: unknown) => void | Promise<void>;
  /** Optional assertion after the non-admin rejection (e.g. no DB read). */
  afterDenied?: () => void | Promise<void>;
}

export async function expectAdminGate<T = unknown>(
  load: (event: never) => T | Promise<T>,
  options: AdminGateOptions = {},
): Promise<T> {
  const event = options.event ?? {};
  const adminResult = await load({
    ...event,
    locals: makePageLocals(options.adminLocals),
  } as never);
  if (options.expectAdmin) expect(adminResult).toMatchObject(options.expectAdmin);
  if (options.checkAdmin) await options.checkAdmin(adminResult);

  await expect(
    Promise.resolve().then(() =>
      load({
        ...event,
        locals: makePageLocals({ admin: false, ...options.nonAdminLocals }),
      } as never),
    ),
  ).rejects.toMatchObject({ status: 403 });

  if (options.afterDenied) await options.afterDenied();
  return adminResult;
}

/**
 * @file src/routes/api/[...path]/endpoint-permissions.ts
 * @description Single source of truth for the fail-closed namespace → permission
 * mapping used by the API dispatcher. The OpenAPI service imports it to publish
 * the complete namespace inventory (documented + undocumented).
 *
 * ### Features:
 * - Method-aware capabilities (read vs write) for every API namespace
 * - Shared by the catch-all dispatcher and the OpenAPI inventory
 */

import { API_ROUTE_TABLE, buildEndpointPermissions, type EndpointPermission } from "./route-table";

// Fail-closed mapping of namespaces/methods to core SveltyCMS permission IDs,
// derived from the single declarative `API_ROUTE_TABLE` (null-prototype object
// prevents prototype-chain keys like `toString` / `constructor` from resolving).
export const ENDPOINT_PERMISSIONS: Record<string, EndpointPermission> =
  buildEndpointPermissions(API_ROUTE_TABLE);

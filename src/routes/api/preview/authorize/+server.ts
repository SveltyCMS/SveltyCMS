/**
 * @file src/routes/api/preview/authorize/+server.ts
 * @description Legacy/API alias for Live Preview authorization.
 *
 * The product UI posts to `/api/preview` (public at the middleware layer, so
 * editors and reviewers are not blocked before the handler). This alias keeps
 * API/WebMCP callers working with the same behavior and the same handler-owned
 * CSRF/authentication/collection-read checks.
 */

import { handlePreviewAuthorize } from "@src/services/content/preview-authorize-server";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async (event) => handlePreviewAuthorize(event);

/**
 * @file src/routes/(app)/mediagallery/upload-media/remote-upload.remote.ts
 * @description Remote URL upload — LocalCMS/MediaService, no form-action HTTP hop.
 */

import { getRequestEvent, command } from "$app/server";
import * as v from "valibot";
import type { DatabaseId } from "@src/content/types";
import { getAuthenticatedUser, requirePagePermission } from "@utils/page-guards.server";
import { saveRemoteMediaUrls, type RemoteUploadResult } from "../save-remote-urls.server";
import { remoteErrorMessage } from "@utils/server/request-cms.server";

const uploadRemoteUrlsSchema = v.object({
  urls: v.pipe(
    v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(2048))),
    v.minLength(1),
    v.maxLength(50),
  ),
  folder: v.optional(v.pipe(v.string(), v.maxLength(256)), "global"),
});

export const uploadRemoteUrls = command(
  uploadRemoteUrlsSchema,
  async ({ urls, folder = "global" }): Promise<RemoteUploadResult> => {
    try {
      const event = getRequestEvent();
      const user = getAuthenticatedUser(event.locals);
      requirePagePermission(
        event.locals,
        "media:write",
        "Insufficient permissions to upload media",
      );
      return await saveRemoteMediaUrls({
        urls,
        folder,
        userId: String(user._id),
        tenantId: (event.locals.tenantId as DatabaseId | null) ?? null,
      });
    } catch (err) {
      return {
        success: false,
        error: remoteErrorMessage(err, "Upload failed"),
        processed: 0,
        failed: urls.length,
      };
    }
  },
);

/**
 * @file src/routes/api/[...path]/handlers/media/upload.ts
 * @description Streaming, TUS resumable, and direct-to-storage media upload handlers.
 *
 * Features:
 * - Multipart streaming upload with size/concurrency limits
 * - TUS v1.0.0 resumable chunked upload
 * - Direct-to-storage upload instructions and completion
 */

import { logger } from "@utils/logger";
import { generateUUID } from "@utils/native-utils";
import { readFile } from "node:fs/promises";
import { AppError, raise, rethrow } from "@utils/error-handling";
import type { RequestEvent } from "@sveltejs/kit";
import type { LocalCMS } from "@src/services/sdk";
import type { DatabaseId } from "@src/databases/db-interface";
import { successResponse } from "../base";
import { hasMediaPermission } from "../media-permissions";
import { parseMultipartStream } from "@utils/media/streaming-upload";
import { API_MAX_BODY_SIZE_BYTES } from "@utils/api-body-limits";
import { resolveRemoteAssetMime } from "@src/utils/media/slim-sniffer.server";
import {
  createUploadInstruction,
  filenameFromStagingKey,
  verifyDirectUploadToken,
} from "@utils/media/direct-upload.server";
import { getStorageAdapter } from "@utils/media/storage-adapters";
import {
  appendTusChunk,
  createTusSession,
  deleteTusSession,
  getTusSession,
  parseTusMetadata,
  signTusToken,
  TUS_EXTENSIONS,
  TUS_MAX_BYTES,
  TUS_PATCH_CONTENT_TYPE,
  TUS_VERSION,
  TusError,
} from "@src/services/media/tus-upload.server";
import {
  actorIdOf,
  extractErrorMessage,
  type MediaActor,
  type MediaUploadItemResult,
} from "./shared";

export async function handleMediaStreamUpload(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
) {
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for media upload", 403, "FORBIDDEN");
  }

  const operationId = generateUUID();
  let uploadFolder = "global";
  const uploaded: MediaUploadItemResult[] = [];

  try {
    await parseMultipartStream(
      event.request,
      {
        onFile: async (info) => {
          const chunks: Uint8Array[] = [];
          let received = 0;
          const reader = info.stream.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value) continue;

              received += value.length;
              if (received > API_MAX_BODY_SIZE_BYTES) {
                // Abort incrementally: drop what was buffered, stop pulling from the
                // client, and fail the whole transaction before more heap is used.
                chunks.length = 0;
                await reader.cancel().catch(() => {});
                raise(413, `File exceeds maximum size: ${info.filename}`, "PAYLOAD_TOO_LARGE");
              }

              chunks.push(value);
            }
          } catch (err) {
            chunks.length = 0;
            throw err;
          }

          const totalLength = chunks.reduce((s, c) => s + c.length, 0);
          const buffer = new Uint8Array(totalLength);
          let offset = 0;
          for (const chunk of chunks) {
            buffer.set(chunk, offset);
            offset += chunk.length;
          }

          try {
            const res = await cms.media.upload(
              new File([buffer], info.filename, { type: info.contentType }),
              {
                userId: actorIdOf(user),
                tenantId,
                folder: uploadFolder,
              },
            );
            uploaded.push({
              fileName: info.filename,
              success: !!res.success,
              data: "data" in res ? res.data : undefined,
              message: res.success ? undefined : res.message,
            });
          } catch (err: unknown) {
            const code =
              err instanceof AppError
                ? err.code
                : (err as NodeJS.ErrnoException | null)?.code || undefined;
            uploaded.push({
              fileName: info.filename,
              success: false,
              message: extractErrorMessage(err),
              ...(code ? { code } : {}),
            });
          }
        },
        onField: (name, value) => {
          if (name === "folder" && value) {
            uploadFolder = value;
          }
        },
      },
      {
        // A chunked body carries no Content-Length, so the dispatcher's API body
        // guard never runs — enforce the same ceiling incrementally here.
        maxFileSize: API_MAX_BODY_SIZE_BYTES,
        maxTotalSize: API_MAX_BODY_SIZE_BYTES,
      },
    );
  } catch (err: unknown) {
    rethrow(err);
    if (err instanceof AppError) throw err;
    throw new AppError(
      extractErrorMessage(err) || "Streaming upload transaction failed",
      500,
      "STREAM_UPLOAD_ERROR",
    );
  }

  return successResponse(event, {
    operationId,
    status: "completed",
    files: uploaded,
  });
}

// ─── Resumable (TUS) + direct-to-storage uploads ─────────────────────────────

const TUS_HEADERS = {
  "Tus-Resumable": TUS_VERSION,
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function tusResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { ...TUS_HEADERS, ...headers } });
}

function tusErrorResponse(error: unknown): Response {
  if (error instanceof TusError) {
    return new Response(
      JSON.stringify({ success: false, error: { message: error.message, code: error.code } }),
      {
        status: error.status,
        headers: {
          ...TUS_HEADERS,
          "Content-Type": "application/json",
          ...(error.expectedOffset !== undefined
            ? { "Upload-Offset": String(error.expectedOffset) }
            : {}),
        },
      },
    );
  }
  if (error instanceof AppError) {
    return new Response(
      JSON.stringify({ success: false, error: { message: error.message, code: error.code } }),
      { status: error.status, headers: { ...TUS_HEADERS, "Content-Type": "application/json" } },
    );
  }
  return new Response(
    JSON.stringify({
      success: false,
      error: {
        message: error instanceof Error ? error.message : "Upload failed",
        code: "TUS_ERROR",
      },
    }),
    { status: 500, headers: { ...TUS_HEADERS, "Content-Type": "application/json" } },
  );
}

/** `POST /api/media/tus` — create a resumable upload session. */
export async function handleMediaTusCreate(
  event: RequestEvent,
  tenantId: DatabaseId,
  user: MediaActor,
): Promise<Response> {
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for media upload", 403, "FORBIDDEN");
  }
  if (!user?._id) throw new AppError("Authentication required", 401, "UNAUTHORIZED");

  try {
    const metadata = parseTusMetadata(event.request.headers.get("upload-metadata"));
    const lengthHeader = event.request.headers.get("upload-length");
    const size = Number(lengthHeader);
    if (!lengthHeader || !Number.isInteger(size)) {
      return tusErrorResponse(
        new TusError(400, "Upload-Length header is required", "TUS_LENGTH_REQUIRED"),
      );
    }

    const session = await createTusSession({
      tenantId: String(tenantId ?? "global"),
      userId: String(user._id),
      filename: metadata.filename || "upload",
      mimeType: metadata.filetype || "application/octet-stream",
      size,
      folder: metadata.folder,
      access: metadata.access === "public" ? "public" : "private",
    });
    const token = signTusToken(session.id, session.tenantId, session.userId);

    return tusResponse(201, {
      Location: `/api/media/tus/${session.id}`,
      "X-Upload-Token": token,
      "Upload-Offset": "0",
      "Upload-Length": String(session.size),
    });
  } catch (err: unknown) {
    rethrow(err);
    return tusErrorResponse(err);
  }
}

/**
 * `HEAD|PATCH|DELETE|OPTIONS /api/media/tus/{id}` — continue, inspect, abort or
 * discover a resumable upload. Ownership is enforced by the signed token and by
 * the authenticated caller's `(tenantId, userId)`.
 */
export async function handleMediaTus(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
  segments: string[],
): Promise<Response> {
  const id = segments[2] || "";
  const token =
    event.request.headers.get("x-upload-token") ?? event.url.searchParams.get("token");

  if (event.request.method === "OPTIONS") {
    return tusResponse(204, {
      "Tus-Version": TUS_VERSION,
      "Tus-Extension": TUS_EXTENSIONS.join(","),
      "Tus-Max-Size": String(TUS_MAX_BYTES),
    });
  }

  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for media upload", 403, "FORBIDDEN");
  }
  if (!user?._id) throw new AppError("Authentication required", 401, "UNAUTHORIZED");
  if (!id) return tusErrorResponse(new TusError(404, "Upload not found", "TUS_NOT_FOUND"));

  try {
    if (event.request.method === "HEAD") {
      const session = await getTusSession(
        id,
        token,
        String(tenantId ?? "global"),
        String(user._id),
      );
      if (!session) return tusResponse(404);
      return tusResponse(200, {
        "Upload-Offset": String(session.offset),
        "Upload-Length": String(session.size),
        ...(session.finalized && session.mediaId ? { "X-Media-Id": session.mediaId } : {}),
      });
    }

    if (event.request.method === "DELETE") {
      const session = await getTusSession(
        id,
        token,
        String(tenantId ?? "global"),
        String(user._id),
      );
      if (!session) return tusResponse(404);
      await deleteTusSession(id);
      return tusResponse(204);
    }

    if (event.request.method === "PATCH") {
      const contentType = event.request.headers.get("content-type") || "";
      if (!contentType.toLowerCase().startsWith(TUS_PATCH_CONTENT_TYPE)) {
        return tusErrorResponse(
          new TusError(
            415,
            `PATCH requires Content-Type: ${TUS_PATCH_CONTENT_TYPE}`,
            "TUS_INVALID_CONTENT_TYPE",
          ),
        );
      }
      const offsetHeader = event.request.headers.get("upload-offset");
      const offset = Number(offsetHeader);
      if (!offsetHeader || !Number.isInteger(offset) || offset < 0) {
        return tusErrorResponse(
          new TusError(400, "Upload-Offset header is required", "TUS_OFFSET_REQUIRED"),
        );
      }

      const body = Buffer.from(await event.request.arrayBuffer());
      if (body.length > TUS_MAX_BYTES) {
        return tusErrorResponse(
          new TusError(413, "Chunk exceeds the upload limit", "TUS_CHUNK_TOO_LARGE"),
        );
      }

      const session = await appendTusChunk(
        id,
        token,
        String(tenantId ?? "global"),
        String(user._id),
        offset,
        body,
        async (pending, filePath) => {
          const buffer = await readFile(filePath);
          const declaredMime =
            pending.mimeType && pending.mimeType !== "application/octet-stream"
              ? pending.mimeType
              : undefined;
          const mime = resolveRemoteAssetMime({
            filename: pending.filename,
            declaredMime,
            buffer,
          });
          const result = await cms.media.upload(
            new File([new Uint8Array(buffer)], pending.filename, { type: mime }),
            {
              userId: pending.userId,
              tenantId,
              folder: pending.folder,
              access: pending.access,
            },
          );
          if (!result.success) {
            throw new AppError(
              result.message || "Resumable upload ingestion failed",
              500,
              "TUS_FINALIZE_FAILED",
            );
          }
          return {
            mediaId: String((result.data as { _id?: unknown } | undefined)?._id ?? ""),
            result: result.data,
          };
        },
      );

      return tusResponse(204, {
        "Upload-Offset": String(session.offset),
        ...(session.finalized && session.mediaId ? { "X-Media-Id": session.mediaId } : {}),
      });
    }

    return tusResponse(405);
  } catch (err: unknown) {
    rethrow(err);
    return tusErrorResponse(err);
  }
}

/** `POST /api/media/upload-instructions` — presigned PUT or TUS fallback. */
export async function handleMediaUploadInstructions(
  event: RequestEvent,
  tenantId: DatabaseId,
  user: MediaActor,
) {
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for media upload", 403, "FORBIDDEN");
  }
  if (!user?._id) throw new AppError("Authentication required", 401, "UNAUTHORIZED");

  const body = (await event.request.json().catch(() => ({}))) as {
    access?: unknown;
    filename?: unknown;
    folder?: unknown;
    mimeType?: unknown;
    size?: unknown;
  };
  const filename = typeof body.filename === "string" ? body.filename.trim() : "";
  const size = typeof body.size === "number" ? body.size : Number(body.size);
  if (!filename || !Number.isFinite(size)) {
    throw new AppError("filename and size are required", 400, "INVALID_UPLOAD_REQUEST");
  }

  const instruction = createUploadInstruction({
    tenantId: String(tenantId ?? "global"),
    userId: String(user._id),
    filename,
    mimeType: typeof body.mimeType === "string" ? body.mimeType : "application/octet-stream",
    size,
    folder: typeof body.folder === "string" ? body.folder : undefined,
    access: body.access === "private" ? "private" : "public",
  });
  return successResponse(event, instruction);
}

/** `POST /api/media/direct-upload/complete` — validate + ingest a staged object. */
export async function handleMediaDirectUploadComplete(
  event: RequestEvent,
  cms: LocalCMS,
  tenantId: DatabaseId,
  user: MediaActor,
) {
  if (!hasMediaPermission(event, user, "media:write")) {
    throw new AppError("Insufficient permissions for media upload", 403, "FORBIDDEN");
  }
  if (!user?._id) throw new AppError("Authentication required", 401, "UNAUTHORIZED");

  const body = (await event.request.json().catch(() => ({}))) as {
    access?: unknown;
    folder?: unknown;
    key?: unknown;
    size?: unknown;
    token?: unknown;
    uploadId?: unknown;
  };
  const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
  const key = typeof body.key === "string" ? body.key : "";
  const size = typeof body.size === "number" ? body.size : Number(body.size);
  const token = typeof body.token === "string" ? body.token : null;
  if (!uploadId || !key || !Number.isFinite(size)) {
    throw new AppError("uploadId, key and size are required", 400, "INVALID_UPLOAD_REQUEST");
  }

  if (
    !verifyDirectUploadToken({
      uploadId,
      tenantId: String(tenantId ?? "global"),
      userId: String(user._id),
      key,
      size,
      token,
    })
  ) {
    throw new AppError("Invalid or expired upload token", 403, "DIRECT_UPLOAD_INVALID_TOKEN");
  }

  let buffer: Buffer;
  try {
    buffer = await getStorageAdapter().download(key);
  } catch (err: unknown) {
    throw new AppError(
      err instanceof Error ? err.message : "Staged object is not readable",
      404,
      "DIRECT_UPLOAD_NOT_FOUND",
    );
  }

  if (buffer.length !== size) {
    throw new AppError(
      `Uploaded size ${buffer.length} does not match the declared ${size}`,
      400,
      "DIRECT_UPLOAD_SIZE_MISMATCH",
    );
  }

  const filename = filenameFromStagingKey(key);
  const mime = resolveRemoteAssetMime({ filename, declaredMime: undefined, buffer });
  const result = await cms.media.upload(
    new File([new Uint8Array(buffer)], filename, { type: mime }),
    {
      userId: String(user._id),
      tenantId,
      folder: typeof body.folder === "string" ? body.folder : undefined,
      access: body.access === "private" ? "private" : "public",
    },
  );
  if (!result.success) {
    throw result.error || new AppError(result.message || "Direct upload ingestion failed", 500);
  }

  await getStorageAdapter()
    .remove(key)
    .catch((err: unknown) => {
      logger.warn("[Media] Staging object cleanup failed after direct upload", {
        key,
        error: err instanceof Error ? err.message : String(err),
      });
    });

  return successResponse(event, result.data);
}

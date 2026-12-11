/**
 * @file src/utils/media/media-upload-limits.ts
 * @description Shared media upload size ceiling for the browser uploader and the
 * TUS session server.
 *
 * The upload page advertises this limit; the client sends anything at or above
 * {@link TUS_UPLOAD_THRESHOLD_BYTES} over resumable TUS (5 MiB chunks, so the
 * generic API body cap never applies to the whole file) and the server rejects a
 * session whose declared length exceeds {@link MEDIA_MAX_UPLOAD_BYTES}.
 *
 * Features:
 * - one source of truth for the advertised 50 MB media limit
 * - keeps the client's TUS eligibility and the server's session cap in lockstep
 */

/** Maximum size of a single media file (50 MB, as shown in the uploader). */
export const MEDIA_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * Files at or above this size use resumable TUS instead of a single multipart
 * request. Below it the multipart route (bounded by the API body cap) is cheaper.
 */
export const TUS_UPLOAD_THRESHOLD_BYTES = 6 * 1024 * 1024;

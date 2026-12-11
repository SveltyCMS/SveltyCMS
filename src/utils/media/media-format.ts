/**
 * @file src/utils/media/media-format.ts
 * @description Pure format decisions shared by the browser optimizer, the upload
 * path and the server-side image editor.
 *
 * ### Why
 * Canvas re-encoding and Sharp manipulation each pick an output encoder. When
 * that choice disagreed with the filename extension (or with the declared MIME),
 * the stored bytes no longer matched what `/files/**` served: a one-frame WebP
 * could arrive as `loop.gif`, and an edited GIF was written as JPEG bytes under
 * the original `.gif` name. These helpers make extension + MIME follow the bytes.
 *
 * ### Features:
 * - `alignMediaFilenameExtension` — rewrite/extend a name to match detected bytes
 * - `browserOptimizationSupported` — never send GIF/SVG through the canvas encoder
 * - `resolveManipulationEncoding` — keep GIF (or refuse animated sources)
 */

import { getMimeType, normalizeMime } from "./media-utils";

/** Canonical extension per MIME; `image/jpeg` prefers the short `jpg` form. */
const MIME_TO_EXTENSION: Record<string, string> = {
  "image/avif": "avif",
  "image/gif": "gif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/svg+xml": "svg",
  "image/webp": "webp",
};

/** Images the Canvas 2D re-encoder can safely rewrite. */
const BROWSER_OPTIMIZABLE = new Set(["image/avif", "image/jpeg", "image/png", "image/webp"]);

export type ManipulationFormat = "avif" | "gif" | "jpeg" | "png" | "webp";

export interface ManipulationEncodingDecision {
  /** True when the editor must refuse (animated source). */
  refuse: boolean;
  /** Encoder to use; present even when refusing so callers can log the source. */
  format: ManipulationFormat;
  /** Output extension that matches the encoded bytes. */
  ext: string;
  /** Output MIME that matches the encoded bytes. */
  mime: string;
  /** Human-readable refusal reason when `refuse` is true. */
  reason?: string;
}

/**
 * Make a filename's extension agree with the MIME detected from its bytes.
 * An already-correct extension (including `jpg`/`jpeg` aliases and mixed case)
 * is preserved; an unknown MIME leaves the name untouched.
 */
export function alignMediaFilenameExtension(filename: string, mime: string): string {
  const normalized = normalizeMime(mime);
  if (!normalized) return filename;

  const current = getMimeType(filename);
  if (current === normalized) return filename;

  const extension = MIME_TO_EXTENSION[normalized];
  if (!extension) return filename;

  const base = (filename.replace(/\\/g, "/").split("/").pop() ?? filename).trim();
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${stem || "file"}.${extension}`;
}

/** True when the browser optimizer may decode + re-encode this MIME. */
export function browserOptimizationSupported(mime: string): boolean {
  return BROWSER_OPTIMIZABLE.has(normalizeMime(mime));
}

/**
 * Resolve the encoder + output identity for a manipulated image.
 *
 * Animated sources are refused: the Sharp pipeline renders one frame, so a
 * "successful" edit would silently destroy the animation. Static GIFs keep the
 * GIF encoder instead of falling through to the JPEG default.
 */
export function resolveManipulationEncoding(input: {
  ext?: string | null;
  mime?: string | null;
  pages?: number | null;
}): ManipulationEncodingDecision {
  const ext = (input.ext ?? "").toLowerCase().replace(/^\./, "");
  const normalized =
    normalizeMime(input.mime ?? "") || (ext ? (getMimeType(`x.${ext}`) ?? "") : "");

  if ((input.pages ?? 1) > 1) {
    return {
      refuse: true,
      format: "gif",
      ext: "gif",
      mime: "image/gif",
      reason: "Animated images cannot be edited without losing their animation",
    };
  }

  switch (normalized) {
    case "image/png":
      return { refuse: false, format: "png", ext: "png", mime: "image/png" };
    case "image/webp":
      return { refuse: false, format: "webp", ext: "webp", mime: "image/webp" };
    case "image/avif":
      return { refuse: false, format: "avif", ext: "avif", mime: "image/avif" };
    case "image/gif":
      return { refuse: false, format: "gif", ext: "gif", mime: "image/gif" };
    case "image/jpeg":
      return {
        refuse: false,
        format: "jpeg",
        ext: ext === "jpeg" ? "jpeg" : "jpg",
        mime: "image/jpeg",
      };
    default:
      return { refuse: false, format: "jpeg", ext: "jpg", mime: "image/jpeg" };
  }
}

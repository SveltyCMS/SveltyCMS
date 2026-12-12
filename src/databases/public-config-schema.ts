/**
 * @file src/databases/public-config-schema.ts
 * @description Defines the validation schema for public application configuration.
 */

import {
  array,
  boolean,
  literal,
  maxLength,
  maxValue,
  minLength,
  minValue,
  number,
  object,
  optional,
  pipe,
  string,
  union,
} from "valibot";
import type { InferOutput } from "valibot";

/** Max characters for `SITE_NAME` — keeps the sidebar brand lockup from overflowing. */
export const SITE_NAME_MAX_LENGTH = 40;
/** Max characters for the optional custom `SITE_SLOGAN` (blank = translated default). */
export const SITE_SLOGAN_MAX_LENGTH = 60;

// The PUBLIC configuration for the application.
export const publicConfigSchema = object({
  // --- Host configuration ---
  HOST_DEV: pipe(string(), minLength(1)),
  HOST_PROD: pipe(string(), minLength(1)),
  // Optional origin for live-preview links. Blank falls through to HOST_PROD.
  PREVIEW_BASE_URL: optional(string()),

  // --- Site configuration ---
  SITE_NAME: pipe(string(), minLength(1), maxLength(SITE_NAME_MAX_LENGTH)),
  // Optional custom tagline under the logo. Blank (the seeded default) means
  // "use the translated `logo_slogan` catalog value".
  SITE_SLOGAN: optional(pipe(string(), maxLength(SITE_SLOGAN_MAX_LENGTH))),
  TIMEZONE: optional(string()),
  PASSWORD_MIN_LENGTH: optional(pipe(number(), minValue(8), maxValue(128)), 12),

  // --- Language Configuration ---
  DEFAULT_CONTENT_LANGUAGE: pipe(string(), minLength(1)),
  AVAILABLE_CONTENT_LANGUAGES: pipe(array(pipe(string(), minLength(1))), minLength(1)),
  BASE_LOCALE: pipe(string(), minLength(1)),
  LOCALES: pipe(array(pipe(string(), minLength(1))), minLength(1)),

  // --- Media configuration ---
  MEDIA_STORAGE_TYPE: union([
    literal("local"),
    literal("s3"),
    literal("r2"),
    literal("cloudinary"),
  ]),
  MEDIA_FOLDER: pipe(string(), minLength(1)),
  MEDIA_OUTPUT_FORMAT_QUALITY: object({
    // `jpeg` is the default derivative format; `jpg` is its historical spelling.
    format: union([
      literal("jpeg"),
      literal("jpg"),
      literal("webp"),
      literal("avif"),
      literal("original"),
    ]),
    quality: pipe(number(), minValue(1), maxValue(100)),
  }),
  MEDIASERVER_URL: optional(string()),
  MEDIA_BUCKET_NAME: optional(pipe(string(), minLength(1))),

  IMAGE_SIZES: object({}),
  MAX_FILE_SIZE: optional(pipe(number(), minValue(1))),
  BODY_SIZE_LIMIT: optional(pipe(number(), minValue(1))),
  EXTRACT_DATA_PATH: optional(string()),
  USE_ARCHIVE_ON_DELETE: optional(boolean()),

  // --- Cloud Storage Configuration ---
  MEDIA_CLOUD_REGION: optional(string()),
  MEDIA_CLOUD_ENDPOINT: optional(string()),
  MEDIA_CLOUD_PUBLIC_URL: optional(string()),
  MEDIA_ACCESS_KEY_ID: optional(string()),
  MEDIA_SECRET_ACCESS_KEY: optional(string()),
  CLOUDINARY_CLOUD_NAME: optional(string()),
  CLOUDINARY_API_KEY: optional(string()),
  CLOUDINARY_API_SECRET: optional(string()),

  // --- Seasons Icons ---
  SEASONS: optional(boolean()),
  SEASON_REGION: optional(
    union([
      literal("Western_Europe"),
      literal("South_Asia"),
      literal("East_Asia"),
      literal("Global"),
    ]),
  ),

  // --- Versioning ---
  PKG_VERSION: optional(string()),

  // --- Logging ---
  LOG_LEVELS: pipe(
    array(
      union([
        literal("none"),
        literal("error"),
        literal("info"),
        literal("warn"),
        literal("debug"),
        literal("fatal"),
        literal("trace"),
      ]),
    ),
    minLength(1),
  ),
  LOG_RETENTION_DAYS: optional(pipe(number(), minValue(1))),
  LOG_ROTATION_SIZE: optional(pipe(number(), minValue(1))),

  // --- Site Starter (optional in-repo SvelteKit frontend) ---
  SITE_STARTER_ENABLED: optional(boolean()),

  // --- Search indexing & AI crawlers ---
  // IndexNow key: auto-generated with a CSPRNG on first publish ping, served
  // at /indexnow.txt for ownership verification (premium SEO feature).
  INDEXNOW_KEY: optional(pipe(string(), minLength(1))),
  // AI crawler directives in robots.txt: "allow" (default) sends no
  // directives; "block-training" disallows training crawlers (GPTBot,
  // Google-Extended, ClaudeBot, CCBot) while keeping search surfaces
  // (OAI-SearchBot) reachable; "block-all" disallows all listed AI crawlers.
  AI_CRAWLER_POLICY: optional(
    union([literal("allow"), literal("block-training"), literal("block-all")]),
  ),

  // --- Demo Mode ---
  USE_GOOGLE_OAUTH: optional(boolean()),
  DEMO_TTL: optional(pipe(number(), minValue(1))),

  // --- AI ---
  USE_AI_TAGGING: optional(boolean()),

  // --- Maps ---
  GOOGLE_MAPS_API_KEY: optional(pipe(string(), minLength(1))),

  // --- Signed Media URLs ---
  MEDIA_SIGNED_URL_ENABLED: optional(boolean()),

  /**
   * Opt-in: enforce the stored `access` field on `/files/**`. When on, an asset
   * whose media record says `private` requires an authenticated caller that owns
   * it (same tenant) or a system admin; a valid signed URL still works. Uploads
   * default to `public`, so enabling this does not lock out new media.
   */
  MEDIA_ENFORCE_PRIVATE_ACCESS: optional(boolean()),

  /**
   * Opt-in: serve published collection reads to cookie-less anonymous callers
   * through the warm read lane. Off by default — `/api/collections` is not a
   * public route, so enabling this deliberately publishes read-only, published
   * rows. Drafts, previews and tenant overrides remain refused.
   */
  PUBLIC_COLLECTION_READS: optional(boolean()),
});

export type PublicConfig = InferOutput<typeof publicConfigSchema>;

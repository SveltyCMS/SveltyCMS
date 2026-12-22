/**
 * @file src/services/content/preview-service.ts
 * @description Centralized service for generating authorized live preview URLs using Signed Tokens.
 *
 * ### Security Hardening (2026-05-24):
 * - Fail-closed when PREVIEW_SECRET is missing
 * - Timing-safe signature comparison via crypto.timingSafeEqual
 * - Structured signed payload with tenantId, entryId, exp, aud fields
 * - Full HMAC-SHA256 (no truncation)
 * - URL-encoded query parameter prevents delimiter injection
 */

import crypto from "node:crypto";
import type { CollectionEntry, Schema } from "@src/content/types";
import {
  getPrivateSettingSync,
  getPublicSettingSync,
  setPrivateSetting,
} from "../core/settings-service";
import { logger } from "@utils/logger";

const TOKEN_TTL_MS = 1000 * 60 * 30; // 30 minutes

interface PreviewPayload {
  sub: string; // userId
  entryId: string;
  tenantId: string;
  exp: number; // expiry timestamp (ms)
  aud: string; // audience = host
  /** Origin of the CMS editor that minted the token (framing + handshake trust). */
  parentOrigin?: string;
}

export interface PreviewValidationResult {
  valid: boolean;
  userId: string;
  tenantId: string;
  entryId: string;
  /** Present for tokens minted with a known CMS origin; empty for legacy tokens. */
  parentOrigin?: string;
}

/** Normalize an absolute http(s) origin, or `null` when the value is malformed. */
function normalizeHttpOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

class PreviewService {
  private static instance: PreviewService;
  private secretBootstrap: Promise<boolean> | null = null;

  private constructor() {}

  public static getInstance(): PreviewService {
    if (!PreviewService.instance) {
      PreviewService.instance = new PreviewService();
    }
    return PreviewService.instance;
  }

  /**
   * Ensures a PREVIEW_SECRET exists, generating and persisting one on first use.
   *
   * Setup seeds only an empty placeholder row (an empty DB value would shadow
   * an operator's environment value), so Live Preview was impossible to enable
   * without editing the environment. The secret is generated here with the
   * platform CSPRNG and written through the settings service, which keeps
   * synchronous readers (`getPrivateSettingSync`) current.
   *
   * Concurrent first calls share one generation promise so two requests cannot
   * race and invalidate each other's token.
   */
  public async ensurePreviewSecret(): Promise<boolean> {
    if (getPrivateSettingSync("PREVIEW_SECRET")) return true;
    if (typeof window !== "undefined") return false;

    if (!this.secretBootstrap) {
      this.secretBootstrap = this.generateAndPersistSecret().finally(() => {
        this.secretBootstrap = null;
      });
    }
    return this.secretBootstrap;
  }

  private async generateAndPersistSecret(): Promise<boolean> {
    try {
      // Double-check after awaiting: another process may have written it.
      const existing = getPrivateSettingSync("PREVIEW_SECRET");
      if (existing) return true;

      const secret = crypto.randomBytes(32).toString("hex");
      await setPrivateSetting("PREVIEW_SECRET", secret);
      return true;
    } catch (err) {
      logger.error("Failed to generate PREVIEW_SECRET for Live Preview", { error: err });
      return false;
    }
  }

  /**
   * Generates an authorized preview URL using a short-lived Signed Token.
   * 🛡️ FAIL-CLOSED: Returns empty string if PREVIEW_SECRET is missing.
   */
  public generatePreviewUrl(
    schema: Schema,
    entry: CollectionEntry,
    contentLanguage: string,
    tenantId?: string | null,
    userId?: string,
    previewTargetUrl?: string,
    requestOrigin?: string,
  ): string {
    let base = "";
    if (previewTargetUrl) {
      base = this.resolveUrlPattern(
        previewTargetUrl,
        entry,
        contentLanguage,
        tenantId,
        requestOrigin,
      );
    } else if (schema.livePreview === true) {
      const slug = this.getFieldValue(entry, "slug", contentLanguage) || entry._id || "draft";
      const path = slug === "home" ? "/" : `/${slug}`;
      base = this.resolveUrlPattern(path, entry, contentLanguage, tenantId, requestOrigin);
    } else {
      base = this.resolveBasePattern(schema, entry, contentLanguage, tenantId, requestOrigin);
    }
    if (!base) return "";

    const secret = getPrivateSettingSync("PREVIEW_SECRET");
    if (!secret) {
      logger.error("PREVIEW_SECRET is not configured. Preview URLs disabled for security.");
      return ""; // 🛡️ FAIL-CLOSED
    }

    // 1. Create structured signed payload. The parent origin is the CMS editor
    // origin that requested authorization; the preview page uses it to permit
    // framing (CSP frame-ancestors) and to target the postMessage handshake
    // when the preview target is cross-origin.
    const parentOrigin = normalizeHttpOrigin(requestOrigin) ?? normalizeHttpOrigin(base);
    const payload: PreviewPayload = {
      sub: userId || "anon",
      entryId: String(entry._id),
      tenantId: tenantId || "default",
      exp: Date.now() + TOKEN_TTL_MS,
      aud: this.getAudience(base),
      ...(parentOrigin ? { parentOrigin } : {}),
    };

    // 2. Sign with full HMAC-SHA256
    const payloadJson = JSON.stringify(payload);
    const signature = crypto
      .createHmac("sha256", secret as string)
      .update(payloadJson)
      .digest("hex"); // Full 64-char hex

    // 3. Encode as Base64URL (payload + signature)
    const token = Buffer.from(`${payloadJson}.${signature}`).toString("base64url");

    // 4. Construct Final URL
    const separator = base.includes("?") ? "&" : "?";
    return `${base}${separator}preview_token=${encodeURIComponent(token)}`;
  }

  /**
   * Validates a Signed Preview Token.
   * 🛡️ Uses timingSafeEqual to prevent timing attacks.
   */
  public validateToken(
    token: string,
    entryId?: string,
    expectedAudience?: string,
  ): PreviewValidationResult {
    const invalid = (): PreviewValidationResult => ({
      valid: false,
      userId: "",
      tenantId: "",
      entryId: "",
      parentOrigin: "",
    });
    try {
      const secret = getPrivateSettingSync("PREVIEW_SECRET") as string;
      if (!secret) return invalid();

      const decoded = Buffer.from(token, "base64url").toString();
      const separatorIdx = decoded.lastIndexOf(".");
      if (separatorIdx === -1) return invalid();

      const payloadJson = decoded.slice(0, separatorIdx);
      const providedSig = decoded.slice(separatorIdx + 1);

      // Re-calculate expected signature
      const expectedSig = crypto.createHmac("sha256", secret).update(payloadJson).digest("hex");

      // 🛡️ TIMING-SAFE comparison
      const providedBuf = Buffer.from(providedSig, "hex");
      const expectedBuf = Buffer.from(expectedSig, "hex");
      if (
        providedBuf.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(providedBuf, expectedBuf)
      ) {
        return invalid();
      }

      // Parse payload
      const payload: PreviewPayload = JSON.parse(payloadJson);

      // Check expiration
      if (Date.now() > payload.exp) return invalid();

      // Check entry ID binding (if provided)
      if (entryId && payload.entryId !== entryId) {
        return invalid();
      }

      // Check audience binding (if provided)
      if (
        expectedAudience &&
        payload.aud &&
        payload.aud !== expectedAudience &&
        payload.aud !== this.getAudience(expectedAudience)
      ) {
        return invalid();
      }

      return {
        valid: true,
        userId: payload.sub,
        tenantId: payload.tenantId,
        entryId: payload.entryId,
        parentOrigin: normalizeHttpOrigin(payload.parentOrigin) ?? "",
      };
    } catch {
      return invalid();
    }
  }

  private getAudience(baseUrl: string): string {
    try {
      return new URL(baseUrl).hostname;
    } catch {
      return "localhost";
    }
  }

  /**
   * Helper to resolve the base pattern from collection schema
   */
  private resolveBasePattern(
    schema: Schema,
    entry: CollectionEntry,
    contentLanguage: string,
    tenantId?: string | null,
    requestOrigin?: string,
  ): string {
    const pattern = schema.livePreview;
    if (!pattern || typeof pattern !== "string") return "";
    return this.resolveUrlPattern(pattern, entry, contentLanguage, tenantId, requestOrigin);
  }

  private resolveUrlPattern(
    pattern: string,
    entry: CollectionEntry,
    contentLanguage: string,
    tenantId?: string | null,
    requestOrigin?: string,
  ): string {
    const baseUrl =
      requestOrigin ||
      getPublicSettingSync("PREVIEW_BASE_URL") ||
      getPublicSettingSync("HOST_PROD") ||
      getPublicSettingSync("HOST_DEV") ||
      "http://localhost:5173";
    let resolvedPath = pattern;

    const slugValue = this.getFieldValue(entry, "slug", contentLanguage) || entry._id || "draft";
    const publicSlug = slugValue === "home" ? "" : String(slugValue);
    resolvedPath = resolvedPath.replace(/{slug}/g, publicSlug);
    resolvedPath = resolvedPath.replace(/{_id}/g, String(entry._id || "draft"));
    resolvedPath = resolvedPath.replace(/{id}/g, String(entry._id || "draft"));
    resolvedPath = resolvedPath.replace(/{lang}/g, contentLanguage);

    if (!resolvedPath.includes("lang=")) {
      const separator = resolvedPath.includes("?") ? "&" : "?";
      resolvedPath += `${separator}lang=${contentLanguage}`;
    }

    if (tenantId && !resolvedPath.includes("tenantId=")) {
      const separator = resolvedPath.includes("?") ? "&" : "?";
      resolvedPath += `${separator}tenantId=${tenantId}`;
    }

    if (resolvedPath.startsWith("http://") || resolvedPath.startsWith("https://")) {
      try {
        const parsedTarget = new URL(resolvedPath);
        const allowedBaseOrigins = new Set<string>();
        for (const candidate of [
          baseUrl,
          getPublicSettingSync("PREVIEW_BASE_URL"),
          getPublicSettingSync("HOST_PROD"),
          getPublicSettingSync("HOST_DEV"),
          process.env.PUBLIC_SITE_URL,
        ]) {
          if (typeof candidate === "string" && candidate.trim()) {
            try {
              allowedBaseOrigins.add(new URL(candidate).origin);
            } catch {
              /* ignore invalid candidate */
            }
          }
        }
        if (allowedBaseOrigins.size > 0 && !allowedBaseOrigins.has(parsedTarget.origin)) {
          logger.warn(
            `[PreviewService] Blocked external preview URL origin: ${parsedTarget.origin}`,
          );
          return "";
        }
      } catch {
        return "";
      }
      return resolvedPath;
    }

    return baseUrl.endsWith("/") && resolvedPath.startsWith("/")
      ? baseUrl + resolvedPath.slice(1)
      : baseUrl + resolvedPath;
  }

  private getFieldValue(entry: Record<string, any>, fieldName: string, language: string): any {
    const value = entry[fieldName];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value[language] || value.en || Object.values(value)[0];
    }
    return value;
  }
}

export const previewService = PreviewService.getInstance();

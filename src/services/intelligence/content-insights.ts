/**
 * @file src/services/intelligence/content-insights.ts
 * @description Content intelligence service — auto-tagging via Ollama NPU or keyword extraction.
 *
 * ### Features:
 * - AutoTagging: Generate tags from content analysis (Ollama NPU or keyword extraction)
 *
 * ### Privacy: All analysis is server-side, tenant-isolated, zero PII exposure.
 */

import { getPrivateSetting } from "@src/services/core/settings-service";
import { logger } from "@utils/logger";
import { rethrow } from "@utils/error-handling";
import { safeFetch, validateEgressUrl } from "@utils/egress-guard";

/** Tag generation is a best-effort enrichment — keep the bound tight. */
const TAG_TIMEOUT_MS = 5_000;
const TAG_MAX_RESPONSE_BYTES = 1024 * 1024;

// ─── Types ────────────────────────────────────────────────────────────────

export interface TagSuggestion {
  tag: string;
  confidence: number; // 0–1
  source: "ai" | "keyword";
}

// ─── Auto-Tagging ─────────────────────────────────────────────────────────

/**
 * Generate tag suggestions from content text.
 * Uses Ollama (NPU-accelerated) when available, keyword extraction as fallback.
 */
export async function generateTags(
  text: string,
  existingTags: string[] = [],
  limit = 8,
): Promise<TagSuggestion[]> {
  // Try Ollama first (NPU-accelerated)
  try {
    const { getEmbeddingBackendInfo } = await import("./embedding-service");
    const backend = getEmbeddingBackendInfo();

    if (backend.available) {
      // Use Ollama for intelligent tag generation
      const prompt = `
        Extract ${limit} relevant tags from this content.
        Return ONLY a comma-separated list of lowercase tags, no explanation.
        Avoid these existing tags: ${existingTags.join(", ") || "none"}.

        Content: ${text.slice(0, 2000)}
      `.trim();

      const ollamaUrl = (await getPrivateSetting("OLLAMA_URL")) || "http://127.0.0.1:11434";
      // 🛡️ SSRF: OLLAMA_URL is admin-configured; allowPrivate keeps localhost/LAN
      // model servers reachable while metadata/link-local hosts remain blocked.
      const url = `${ollamaUrl}/api/generate`;
      await validateEgressUrl(url, { allowHttp: true, allowPrivate: true });
      const response = await safeFetch(url, {
        allowHttp: true,
        allowPrivate: true,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "llama3.2:1b", // Small, fast model for tagging
          prompt,
          stream: false,
          options: { num_predict: 100, temperature: 0.3 },
        }),
        timeoutMs: TAG_TIMEOUT_MS,
        maxSizeBytes: TAG_MAX_RESPONSE_BYTES,
      });

      if (response.success && response.body) {
        const data = JSON.parse(response.body) as { response?: string };
        const tags = (data.response || "")
          .split(/[,;\n]/)
          .map((t: string) => t.trim().toLowerCase())
          .filter((t: string) => t.length > 1 && !existingTags.includes(t));

        return tags.slice(0, limit).map((tag: string) => ({
          tag,
          confidence: 0.8,
          source: "ai" as const,
        }));
      }
    }
  } catch (err) {
    rethrow(err);
    // Ollama unavailable — fall through to keyword extraction
    logger.debug("[ContentInsights] Ollama tag generation unavailable", err);
  }

  // Keyword extraction fallback
  const stopWords = new Set([
    "the",
    "a",
    "an",
    "and",
    "or",
    "but",
    "in",
    "on",
    "at",
    "to",
    "for",
    "of",
    "with",
    "by",
    "from",
    "is",
    "are",
    "was",
    "were",
    "be",
    "been",
    "being",
    "have",
    "has",
    "had",
    "do",
    "does",
    "did",
    "will",
    "would",
    "could",
    "should",
    "may",
    "might",
    "can",
    "shall",
    "you",
    "your",
    "it",
    "its",
    "this",
    "that",
    "these",
    "those",
    "i",
    "me",
    "my",
    "we",
    "our",
    "they",
    "them",
    "their",
    "he",
    "she",
    "his",
    "her",
    "not",
    "no",
    "nor",
    "so",
    "if",
    "then",
    "than",
    "too",
    "very",
    "just",
  ]);

  const words = text
    .toLowerCase()
    .split(/\W+/)
    .filter((w) => w.length > 3 && !stopWords.has(w) && !existingTags.includes(w));

  const wordFreq = new Map<string, number>();
  for (const word of words) {
    wordFreq.set(word, (wordFreq.get(word) || 0) + 1);
  }

  return [...wordFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([tag, count]) => ({
      tag,
      confidence: Math.min(1, count / Math.max(1, words.length / 10)),
      source: "keyword" as const,
    }));
}

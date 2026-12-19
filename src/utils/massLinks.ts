import { normalizeDeepLinkVideoUrl } from "@/utils/url";
import { isValidUrl } from "@/utils/validate";
import type { MassExtractResult } from "@/types";

export const MIN_BATCH_CONCURRENCY = 1;
export const MAX_BATCH_CONCURRENCY = 8;
export const DEFAULT_BATCH_CONCURRENCY = 3;

const URL_TOKEN_PATTERN = /https?:\/\/[^\s"'<>`]+/gi;
const TRAILING_STRIP_CHARS = new Set([".", ",", ";", ":", "!", "?", "'", '"', ">", "`"]);

/**
 * Clamp batch worker concurrency to a safe range for spawning parallel yt-dlp processes.
 */
export const clampBatchConcurrency = (value: number): number => {
  if (!Number.isFinite(value)) return DEFAULT_BATCH_CONCURRENCY;
  return Math.min(MAX_BATCH_CONCURRENCY, Math.max(MIN_BATCH_CONCURRENCY, Math.round(value)));
};

const countChar = (text: string, ch: string): number => {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ch) count += 1;
  }
  return count;
};

/**
 * Strip trailing prose/Markdown/HTML delimiters from an extracted URL while keeping balanced parens.
 */
export const cleanExtractedUrl = (raw: string): string => {
  let cleaned = raw.trim();
  while (cleaned.length > 0) {
    const last = cleaned[cleaned.length - 1];
    if (TRAILING_STRIP_CHARS.has(last)) {
      cleaned = cleaned.slice(0, -1);
      continue;
    }
    if (last === ")" && countChar(cleaned, ")") > countChar(cleaned, "(")) {
      cleaned = cleaned.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(cleaned, "]") > countChar(cleaned, "[")) {
      cleaned = cleaned.slice(0, -1);
      continue;
    }
    if (last === "}" && countChar(cleaned, "}") > countChar(cleaned, "{")) {
      cleaned = cleaned.slice(0, -1);
      continue;
    }
    break;
  }
  return cleaned;
};

/**
 * Extract, validate, and deduplicate HTTP(S) URLs from arbitrary text, CSV, Markdown, JSON, or HTML.
 */
export const extractUrlsFromText = (
  sourceText: string,
  options: { normalizeYouTubeWatch?: boolean } = {},
): MassExtractResult => {
  const matches = sourceText.match(URL_TOKEN_PATTERN) ?? [];
  const seen = new Set<string>();
  const urls: string[] = [];
  let totalMatches = 0;

  for (const match of matches) {
    const cleaned = cleanExtractedUrl(match);
    if (!isValidUrl(cleaned)) continue;
    const candidate = options.normalizeYouTubeWatch ? normalizeDeepLinkVideoUrl(cleaned) : cleaned;
    if (!isValidUrl(candidate)) continue;
    totalMatches += 1;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      urls.push(candidate);
    }
  }

  return {
    urls,
    totalMatches,
    duplicatesRemoved: totalMatches - urls.length,
  };
};

const parseFilterTokens = (raw?: string): string[] =>
  (raw ?? "")
    .split(/[\s,]+/)
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);

/**
 * Filter extracted URLs by include/exclude keywords and optionally skip already-known URLs.
 */
export const filterMassUrls = (
  urls: readonly string[],
  options: { include?: string; exclude?: string; skipUrls?: ReadonlySet<string> } = {},
): { urls: string[]; skippedExisting: number; filteredOut: number } => {
  const includeTokens = parseFilterTokens(options.include);
  const excludeTokens = parseFilterTokens(options.exclude);
  const skipUrls = options.skipUrls;

  const result: string[] = [];
  let skippedExisting = 0;
  let filteredOut = 0;

  for (const url of urls) {
    const lower = url.toLowerCase();
    if (includeTokens.length > 0 && !includeTokens.some((token) => lower.includes(token))) {
      filteredOut += 1;
      continue;
    }
    if (excludeTokens.length > 0 && excludeTokens.some((token) => lower.includes(token))) {
      filteredOut += 1;
      continue;
    }
    if (skipUrls?.has(url)) {
      skippedExisting += 1;
      continue;
    }
    result.push(url);
  }

  return { urls: result, skippedExisting, filteredOut };
};

/**
 * Group extracted URLs by hostname (stripping leading `www.`) sorted by descending frequency.
 */
export const summarizeDomains = (
  urls: readonly string[],
  limit = 8,
): Array<{ domain: string; count: number }> => {
  const counts = new Map<string, number>();
  for (const rawUrl of urls) {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
      if (!host) continue;
      counts.set(host, (counts.get(host) ?? 0) + 1);
    } catch {
      // Ignore invalid entries
    }
  }
  return Array.from(counts.entries())
    .map(([domain, count]) => ({ domain, count }))
    .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain))
    .slice(0, limit);
};

/**
 * Process items across a bounded async worker pool with AbortSignal cancellation support.
 */
export const runWithConcurrency = async <T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> => {
  if (items.length === 0 || signal?.aborted) return;
  const workerCount = Math.min(items.length, clampBatchConcurrency(concurrency));
  let cursor = 0;

  const runWorker = async (): Promise<void> => {
    while (!signal?.aborted) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) break;
      await worker(items[index], index);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
};

import {
  fetchNativePageHtml,
  getEphemeralHostSession,
  getHostSessionRevision,
  isNativePageHtmlAvailable,
  proxyAwareFetch,
} from './nativeBrowser.ts';

const PLACEHOLDER_POSTER_FILE_RE =
  /(?:blank|spacer|transparent|loading|spinner|placeholder|1x1|no[-_]?(?:image|cover|poster)|default[-_]?(?:cover|poster|thumb|image|img)|favicon|site[-_]?logo)\.(?:gif|png|jpe?g|webp|svg|ico)(?:[?#]|$)/i;

const PLACEHOLDER_POSTER_PATH_RE =
  /\/(?:flag|flags|badge|badges|icon|icons|emoji|avatar|logo)\//i;

const STANDALONE_LOGO_RE = /\/logo\.(?:png|jpe?g|webp|svg|gif)(?:[?#]|$)/i;

/**
 * Unified placeholder / logo / icon / lazy-stub filter shared by search parsing,
 * detail metadata extraction, and automatic cover recovery.
 */
export function isPlaceholderPosterUrl(raw?: string): boolean {
  const cleaned = (raw || '').trim();
  if (!cleaned) return true;
  const low = cleaned.toLowerCase();
  if (low.startsWith('data:') || low.startsWith('javascript:') || low.startsWith('blob:')) {
    return true;
  }
  if (PLACEHOLDER_POSTER_FILE_RE.test(low)) return true;
  if (STANDALONE_LOGO_RE.test(low)) return true;
  if (PLACEHOLDER_POSTER_PATH_RE.test(low)) return true;
  return false;
}

/**
 * Extracts prioritized remote cover/poster URL candidates from a detail page HTML snippet.
 * Rendered DOM cover elements (`img.cover`, `.card__cover img`, `video[poster]`, etc.) are
 * ranked ahead of `<meta property="og:image">` because many video sites migrate image CDNs
 * in the live DOM while leaving stale/403 URLs in `og:image` tags.
 */
export function extractPosterCandidatesFromHtml(html: string, baseUrl: string): string[] {
  if (!html) return [];
  const results: string[] = [];
  const resolve = (raw?: string): string | null => {
    const cleaned = (raw || '').trim().replace(/&amp;/g, '&');
    if (isPlaceholderPosterUrl(cleaned)) return null;
    try {
      const abs = new URL(cleaned, baseUrl).toString();
      return /^https?:\/\//i.test(abs) ? abs : null;
    } catch {
      return null;
    }
  };
  const push = (raw?: string) => {
    const url = resolve(raw);
    if (url && !results.includes(url)) results.push(url);
  };

  // 1) High-confidence rendered DOM covers: <img class="...cover/poster..."> and explicit cover containers
  for (const m of html.matchAll(
    /<img\b[^>]*\bclass=["'][^"']*\b(?:cover|poster|vod-?poster|movie-?poster|detail-?poster)\b[^"']*["'][^>]*>/gi
  )) {
    const tag = m[0];
    for (const attrRe of [
      /\bdata-original=["']([^"']+)["']/i,
      /\bdata-src=["']([^"']+)["']/i,
      /\bdata-lazy-src=["']([^"']+)["']/i,
      /\bdata-lazy=["']([^"']+)["']/i,
      /\bsrc=["']([^"']+)["']/i,
    ]) {
      const am = tag.match(attrRe);
      if (am?.[1]) push(am[1]);
    }
  }
  for (const m of html.matchAll(
    /<div\b[^>]*\bclass=["'][^"']*(?:card__cover|movie-poster|detail-poster|video-poster|player-poster|stui-content__thumb|module-info-poster)[^"']*["'][^>]*>[\s\S]{0,600}?<img\b[^>]*>/gi
  )) {
    const imgMatch = m[0].match(/<img\b[^>]*>/i);
    if (!imgMatch) continue;
    const tag = imgMatch[0];
    for (const attrRe of [
      /\bdata-original=["']([^"']+)["']/i,
      /\bdata-src=["']([^"']+)["']/i,
      /\bdata-lazy-src=["']([^"']+)["']/i,
      /\bdata-lazy=["']([^"']+)["']/i,
      /\bsrc=["']([^"']+)["']/i,
    ]) {
      const am = tag.match(attrRe);
      if (am?.[1]) push(am[1]);
    }
  }

  // 2) <video poster="..."> or data-poster="..."
  for (const m of html.matchAll(/<(?:video|div|section)[^>]+(?:data-poster|poster)=["']([^"']+)["']/gi)) {
    if (m[1]) push(m[1]);
  }

  // 3) Meta tags (og:image / twitter:image)
  const metaPatterns = [
    /<meta[^>]+(?:property|name)=["'](?:og:image:secure_url|og:image|twitter:image|twitter:image:src)["'][^>]+content=["']([^"']+)["']/gi,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image:secure_url|og:image|twitter:image|twitter:image:src)["']/gi,
  ];
  for (const re of metaPatterns) {
    for (const m of html.matchAll(re)) {
      if (m[1]) push(m[1]);
    }
  }

  // 4) JSON-LD thumbnailUrl / image
  for (const m of html.matchAll(/"(?:thumbnailUrl|poster|image)"\s*:\s*"(https?:[^"]+)"/gi)) {
    if (m[1]) push(m[1].replace(/\\\//g, '/'));
  }

  // 5) CSS background-image cover on player/poster containers
  for (const m of html.matchAll(/background-image\s*:\s*url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
    const url = resolve(m[1]);
    if (url && /\.(?:jpe?g|png|webp|avif)(?:[?#]|$)/i.test(url) && !results.includes(url)) {
      results.push(url);
    }
  }

  // 6) Fallback: plausible poster/cover <img> tags
  for (const m of html.matchAll(
    /<img[^>]+(?:data-original|data-src|data-lazy-src|data-lazy|src)=["']([^"']+)["'][^>]*>/gi
  )) {
    const url = resolve(m[1]);
    if (url && /\.(?:jpe?g|png|webp|avif)(?:[?#]|$)/i.test(url) && !results.includes(url)) {
      results.push(url);
    }
    if (results.length >= 6) break;
  }

  return results.slice(0, 6);
}

export interface RecoverPosterOptions {
  detailUrl: string;
  siteUrl?: string;
  useProxy?: boolean;
  failedUrls?: string[];
  timeoutMs?: number;
  /** Optional HTML fetcher override for deterministic unit testing. */
  fetcher?: (url: string) => Promise<string>;
}

export interface RecoveredPosterResult {
  posterUrl: string;
  fallbackUrls: string[];
  allCandidates: string[];
}

interface RecoveryCacheEntry {
  candidates: string[];
  expiresAt: number;
  hostRev: number;
}

const RECOVERY_SUCCESS_TTL_MS = 15 * 60 * 1000;
const RECOVERY_EMPTY_TTL_MS = 90 * 1000;
const MAX_CONCURRENT_RECOVERY = 2;

const recoveryCache = new Map<string, RecoveryCacheEntry>();
const inFlightRecovery = new Map<string, Promise<string[]>>();
const waitQueue: Array<() => void> = [];
let activeRecoveryTasks = 0;

function runQueuedRecovery<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      activeRecoveryTasks += 1;
      fn()
        .then(resolve, reject)
        .finally(() => {
          activeRecoveryTasks = Math.max(0, activeRecoveryTasks - 1);
          const next = waitQueue.shift();
          if (next) next();
        });
    };
    if (activeRecoveryTasks < MAX_CONCURRENT_RECOVERY) {
      start();
    } else {
      waitQueue.push(start);
    }
  });
}

export function clearPosterRecoveryCache(): void {
  recoveryCache.clear();
  inFlightRecovery.clear();
}

async function fetchDetailHtmlForPoster(
  detailUrl: string,
  useProxy: boolean | undefined,
  timeoutMs: number
): Promise<string> {
  const session = getEphemeralHostSession(detailUrl);
  if (isNativePageHtmlAvailable()) {
    const res = await fetchNativePageHtml({
      url: detailUrl,
      ua: 'mobile',
      cookie: session?.cookies,
      useProxy: useProxy !== false,
      timeoutMs,
    });
    return res?.html || '';
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer =
    controller && typeof setTimeout === 'function'
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined;
  try {
    const res = await proxyAwareFetch(
      detailUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          ...(session?.cookies ? { Cookie: session.cookies } : {}),
        },
        ...(controller ? { signal: controller.signal } : {}),
      },
      useProxy !== false
    );
    if (!res.ok) return '';
    return await res.text();
  } catch {
    return '';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Universal zero-config cover auto-recovery:
 * Given a video detail page URL whose search-card poster is missing or failed to load,
 * politely fetches the detail HTML (bounded concurrency + deduplicated + cached per host session),
 * extracts prioritized live DOM cover candidates, excludes already-failed URLs, and returns
 * the best fresh cover + fallback chain.
 */
export async function recoverPosterFromDetailPage(
  options: RecoverPosterOptions
): Promise<RecoveredPosterResult | null> {
  const detailUrl = (options.detailUrl || '').trim();
  if (!detailUrl || !/^https?:\/\//i.test(detailUrl)) return null;

  const hostRev = getHostSessionRevision();
  const now = Date.now();
  const cacheKey = `${detailUrl}::${options.useProxy === false ? 'direct' : 'proxy'}`;
  const failedSet = new Set(
    (options.failedUrls || []).map((u) => (u || '').trim()).filter(Boolean)
  );

  const pickFromCandidates = (all: string[]): RecoveredPosterResult | null => {
    const fresh = all.filter((u) => !failedSet.has(u));
    if (fresh.length === 0) return null;
    return {
      posterUrl: fresh[0],
      fallbackUrls: fresh.slice(1, 5),
      allCandidates: all,
    };
  };

  if (!options.fetcher) {
    const cached = recoveryCache.get(cacheKey);
    if (cached && cached.hostRev === hostRev && cached.expiresAt > now) {
      return pickFromCandidates(cached.candidates);
    }
  }

  const execute = async (): Promise<string[]> => {
    const timeoutMs = Math.max(3000, Math.min(12000, options.timeoutMs ?? 7500));
    const html = options.fetcher
      ? await options.fetcher(detailUrl).catch(() => '')
      : await fetchDetailHtmlForPoster(detailUrl, options.useProxy, timeoutMs);
    const extracted = html ? extractPosterCandidatesFromHtml(html, detailUrl) : [];
    if (!options.fetcher) {
      recoveryCache.set(cacheKey, {
        candidates: extracted,
        hostRev,
        expiresAt:
          Date.now() + (extracted.length > 0 ? RECOVERY_SUCCESS_TTL_MS : RECOVERY_EMPTY_TTL_MS),
      });
    }
    return extracted;
  };

  let promise = !options.fetcher ? inFlightRecovery.get(cacheKey) : undefined;
  if (!promise) {
    promise = runQueuedRecovery(execute);
    if (!options.fetcher) {
      inFlightRecovery.set(cacheKey, promise);
      void promise.finally(() => {
        if (inFlightRecovery.get(cacheKey) === promise) {
          inFlightRecovery.delete(cacheKey);
        }
      });
    }
  }

  const allCandidates = await promise;
  return pickFromCandidates(allCandidates);
}

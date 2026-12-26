import * as cheerio from 'cheerio';
import {
  autoDecryptPlayerPayloadAsync,
  decodeBase64Xor,
  isLikelyAdOrPreviewStreamUrl,
  rankAndFilterExtractedStreams,
  resolveBestBrowserStreamHeaders,
} from './autoDecrypt.ts';
import {
  mergeProbedRouteResult,
  rankRoutesBySpeedAndQuality,
} from './verifyQueue.ts';
import {
  detectDynamicPlayerConfig,
  isExternalSocialOrPromoUrl,
  normalizeSafeUrl,
  xorDecryptBase64,
} from './extractor.ts';
import {
  buildEncodedSearchUrl,
  extractJsCookieGate,
  liveSearchSite,
  matchesSearchQuery,
  parseSearchResponse,
  urlMatchesDetailQuery,
  type GenericSearchFetcher,
} from './searchEngine.ts';
import { isAntiBotChallengeHtml } from './fallbackExtract.ts';
import { stripEphemeralAntiBotCookies } from './nativeBrowser.ts';
import {
  ADBLOCK_BYPASS_PARAM_STAGES,
  extractAdblockBypassSignals,
  isAdblockErrorPayload,
} from './adblockBypass.ts';
import {
  extractSeriesCatalogFromHtml,
  extractSeriesCatalogFromProxyDetails,
} from './seriesTemplate.ts';
import type {
  CapturedDecryptKeys,
  CapturedStreamHeaders,
  DynamicPlayerConfig,
  ExtractedSiteProfile,
  PlaybackVerificationStatus,
  SeriesCatalog,
  PlaybackVerificationSummary,
  SampleVideoItem,
  SegmentMagicKind,
  StreamHints,
  VerifiedStreamRoute,
  VideoDetailMetadata,
  VideoSpecInfo,
} from '../types/cloudstream.ts';
import {
  inferQualityFromHints,
  mapDimensionsToQualityLabel,
  parseDashMpdSpecs,
  parseHlsMasterSpecs,
  parseMp4Dimensions,
} from './videoSpecs.ts';

export interface VerifierFetchRequest {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: Record<string, string>;
  jsonBody?: unknown;
  timeoutMs?: number;
  acceptJson?: boolean;
  maxBytes?: number;
}

export interface VerifierFetchResponse {
  finalUrl: string;
  status: number;
  contentType: string;
  text: string;
  bytes?: Uint8Array;
  setCookies?: string[];
  contentLength?: number;
  challengeRefreshed?: boolean;
}

export type VerifierFetcher = (
  url: string,
  opts?: VerifierFetchRequest
) => Promise<VerifierFetchResponse>;

export interface BrowserSniffCandidate {
  streamUrl: string;
  streamType: 'hls' | 'mp4' | 'dash';
  embedUrl?: string;
  referer?: string;
  origin?: string;
  userAgent?: string;
  cookie?: string;
  contentType?: string;
  serverLabel?: string;
}

export interface BrowserSniffResult {
  used: boolean;
  available: boolean;
  challengeDetected?: boolean;
  error?: string;
  cookies?: string;
  userAgent?: string;
  capturedApis: Array<{ url: string; method: string; keys: string[] }>;
  streams: BrowserSniffCandidate[];
  embeds?: string[];
  logs: string[];
}

export interface VerifyPlaybackResult {
  verification: PlaybackVerificationSummary;
  searchItems?: SampleVideoItem[];
  searchQueryUsed?: string;
  logs: string[];
}

export const DEFAULT_VERIFIER_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

// In-memory player script cache + in-flight fetch dedup (avoids N parallel clicks downloading the same theme JS)
const playerScriptCache = new Map<string, { text: string; fetchedAt: number }>();
const inFlightScriptFetches = new Map<string, Promise<string>>();
const SCRIPT_CACHE_TTL_MS = 15 * 60 * 1000;

// Learned winning playlist header mode per CDN hostname (skips wasted 403 RTTs on subsequent videos)
const learnedPlaylistHeaderMode = new Map<string, { modeKey: string; learnedAt: number }>();
const HEADER_MODE_CACHE_TTL_MS = 30 * 60 * 1000;

function getPlaylistHeaderModeKey(
  captured: CapturedStreamHeaders,
  hasCookie: boolean,
  altReferer?: string
): string {
  if (!captured.referer && !captured.origin && !hasCookie) return 'no-referer';
  if (captured.referer && captured.origin && altReferer && captured.referer === altReferer) {
    return 'alt-referer';
  }
  if (!captured.referer && captured.origin) return 'origin-only';
  return `${captured.referer ? 'ref' : 'noref'}-${captured.origin ? 'org' : 'noorg'}-${hasCookie ? 'c' : 'nc'}`;
}

function prioritizeLearnedHeaderVariant<
  T extends { headers: Record<string, string>; captured: CapturedStreamHeaders },
>(variants: T[], playlistUrl: string, altReferer?: string): T[] {
  if (variants.length <= 1) return variants;
  let host = '';
  try {
    host = new URL(playlistUrl).hostname.toLowerCase();
  } catch {
    return variants;
  }
  const entry = learnedPlaylistHeaderMode.get(host);
  if (!entry) return variants;
  if (Date.now() - entry.learnedAt > HEADER_MODE_CACHE_TTL_MS) {
    learnedPlaylistHeaderMode.delete(host);
    return variants;
  }
  const idx = variants.findIndex(
    (v) =>
      getPlaylistHeaderModeKey(v.captured, Boolean(v.headers['Cookie']), altReferer) ===
      entry.modeKey
  );
  if (idx <= 0) return variants;
  return [variants[idx], ...variants.slice(0, idx), ...variants.slice(idx + 1)];
}

function rememberPlaylistHeaderMode(
  playlistUrl: string,
  captured: CapturedStreamHeaders,
  hasCookie: boolean,
  altReferer?: string
): void {
  try {
    const host = new URL(playlistUrl).hostname.toLowerCase();
    if (!host) return;
    if (learnedPlaylistHeaderMode.size > 128) {
      const oldest = learnedPlaylistHeaderMode.keys().next().value;
      if (oldest) learnedPlaylistHeaderMode.delete(oldest);
    }
    learnedPlaylistHeaderMode.set(host, {
      modeKey: getPlaylistHeaderModeKey(captured, hasCookie, altReferer),
      learnedAt: Date.now(),
    });
  } catch {
    // ignore invalid playlist URL
  }
}

function getCachedScript(url: string): string | undefined {
  const entry = playerScriptCache.get(url);
  if (!entry) return undefined;
  if (Date.now() - entry.fetchedAt > SCRIPT_CACHE_TTL_MS) {
    playerScriptCache.delete(url);
    return undefined;
  }
  return entry.text;
}

function setCachedScript(url: string, text: string): void {
  if (!text || text.length > 300_000) return;
  if (playerScriptCache.size > 80) {
    const oldest = playerScriptCache.keys().next().value;
    if (oldest) playerScriptCache.delete(oldest);
  }
  playerScriptCache.set(url, { text, fetchedAt: Date.now() });
}

interface LearnedSitePlayerEntry {
  config: DynamicPlayerConfig;
  scriptUrls: string[];
  sourceMode: 'inline' | 'script' | 'fallback';
  learnedAt: number;
}

const learnedSitePlayerMemory = new Map<string, LearnedSitePlayerEntry>();
const LEARNED_MEMORY_TTL_MS = 60 * 60 * 1000;
const BROAD_SCRIPT_SCAN_LIMIT = 8;
const PIPELINE_EARLY_EXIT_GRACE_MS = 180;
const ROUTE_VERIFY_TIMEOUT_MS = 12000;
const VERIFY_MASTER_DEADLINE_MS = 28000;

export function isDisguisedStreamRoute(
  route: Pick<VerifiedStreamRoute, 'segmentMagic' | 'streamUrl'>
): boolean {
  if (
    route.segmentMagic === 'ts-bmp-wrapped' ||
    route.segmentMagic === 'ts-disguised-mime'
  ) {
    return true;
  }
  return /\.txt(?:\?|$|#)/i.test(route.streamUrl || '');
}

async function withSoftTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function clearLearnedSitePlayerMemory(origin?: string): void {
  if (!origin) {
    learnedSitePlayerMemory.clear();
    playerScriptCache.clear();
    inFlightScriptFetches.clear();
    learnedPlaylistHeaderMode.clear();
    return;
  }
  learnedSitePlayerMemory.delete(origin);
  for (const key of Array.from(playerScriptCache.keys())) {
    if (key.startsWith(origin)) playerScriptCache.delete(key);
  }
  for (const key of Array.from(inFlightScriptFetches.keys())) {
    if (key.startsWith(origin)) inFlightScriptFetches.delete(key);
  }
}

function getLearnedSitePlayer(origin: string): LearnedSitePlayerEntry | undefined {
  const entry = learnedSitePlayerMemory.get(origin);
  if (!entry) return undefined;
  if (Date.now() - entry.learnedAt > LEARNED_MEMORY_TTL_MS) {
    learnedSitePlayerMemory.delete(origin);
    return undefined;
  }
  return entry;
}

function shortScriptName(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const parts = u.pathname.split('/').filter(Boolean);
    return parts[parts.length - 1] || u.hostname;
  } catch {
    return rawUrl.split('/').filter(Boolean).pop() || rawUrl;
  }
}


function formatIsoDuration(raw: string): string {
  const s = raw.trim();
  const iso = s.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (iso) {
    const h = iso[1] ? Number.parseInt(iso[1], 10) : 0;
    const m = iso[2] ? Number.parseInt(iso[2], 10) : 0;
    const sec = iso[3] ? Number.parseInt(iso[3], 10) : 0;
    const total = h * 3600 + m * 60 + sec;
    if (total > 0) return formatDurationLabel(total);
  }
  return s.replace(/\s+/g, ' ').slice(0, 32);
}

const GENERIC_OR_LANGUAGE_TITLE_RE =
  /^(?:english|japanese|chinese|korean|thai|vietnamese|malay|indonesian|german|french|spanish|portuguese|russian|日本語|中文|简体中文|繁體中文|英文|英语|日文|日语|韩文|韩语|字幕|中字|无码|有码|uncensored|censored|sub|subtitle|subtitles|hd|fhd|4k|1080p|720p|login|sign\s*in|sign\s*up|register|home|menu|search|video|movie|watch|play|untitled|未命名影片|未命名样本)$/i;

/**
 * Returns true if a title is blank, a generic placeholder, or just a language/badge label (e.g. "English").
 */
export function isGenericOrLanguageTitle(title?: string): boolean {
  const clean = (title || '').replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  if (GENERIC_OR_LANGUAGE_TITLE_RE.test(clean)) return true;
  if (clean.length <= 2 && !/[\u4e00-\u9fff\u3040-\u30ff]/.test(clean)) return true;
  return false;
}

function isPlaceholderMetaImage(val: string): boolean {
  const low = val.trim().toLowerCase();
  if (!low || low.startsWith('data:image/')) return true;
  if (
    /(?:blank|spacer|transparent|loading|placeholder|1x1|no[-_]?(?:image|cover|poster)|default[-_]?(?:cover|poster|thumb|image|img)|favicon|site[-_]?logo)\.(?:gif|png|jpe?g|webp|svg|ico)(?:[?#]|$)/i.test(
      low
    )
  ) {
    return true;
  }
  if (/\/logo\.(?:png|jpe?g|webp|svg|gif)(?:[?#]|$)/i.test(low)) {
    return true;
  }
  return /\/(?:flag|flags|badge|badges|icon|icons|emoji|avatar|logo)\//i.test(low);
}

function buildAlternateDetailUrls(detailUrl: string): string[] {
  try {
    const parsed = new URL(detailUrl);
    const alts: string[] = [];
    const seen = new Set<string>([detailUrl]);
    const pushAlt = (pathname: string) => {
      const normalized = pathname.startsWith('/') ? pathname : `/${pathname}`;
      const candidate = `${parsed.origin}${normalized}${parsed.search}`;
      if (!seen.has(candidate)) {
        seen.add(candidate);
        alts.push(candidate);
      }
    };

    const pathname = parsed.pathname;
    // Strip accidental `/v/` prefix (e.g. sextb.net `/v/sdmm-248-rm` -> `/sdmm-248-rm`)
    const strippedV = pathname.match(/^\/v\/([^/]+\/?)$/i);
    if (strippedV?.[1]) {
      pushAlt(`/${strippedV[1]}`);
    }
    // Strip accidental `/video/` prefix
    const strippedVideo = pathname.match(/^\/video\/([^/]+\/?)$/i);
    if (strippedVideo?.[1]) {
      pushAlt(`/${strippedVideo[1]}`);
    }

    // Strip leading shard / mirror / locale prefixes one segment at a time
    // e.g. `/dm43/en/club-176` -> `/en/club-176` -> `/club-176`
    //      `/en/dldss-588` -> `/dldss-588`
    const parts = pathname.split('/').filter(Boolean);
    const trailingSlash = pathname.endsWith('/') && parts.length > 0 ? '/' : '';
    const isPrefixSegment = (seg: string) =>
      /^(?:dm\d{1,4}|s\d{1,3}|c\d{1,3}|en|ja|jp|cn|zh|ko|tw|hk|vi|th|id|ms|de|fr|es|pt|ru|v|video|videos|watch|movie|movies|play|detail)$/i.test(
        seg
      );
    for (let i = 0; i < Math.min(parts.length - 1, 3); i++) {
      if (!isPrefixSegment(parts[i])) break;
      const rest = parts.slice(i + 1).join('/');
      if (rest) {
        pushAlt(`/${rest}${trailingSlash}`);
      }
    }

    // Try adding `/v/` prefix for root-level slugs
    const rootSlug = pathname.match(/^\/([a-z0-9][a-z0-9_-]{2,}(?:\.html?)?)\/?$/i);
    if (rootSlug?.[1]) {
      pushAlt(`/v/${rootSlug[1]}`);
    }
    return alts;
  } catch {
    return [];
  }
}

function extractRecoveryQueryFromDetailUrl(detailUrl: string, titleHint?: string): string | null {
  try {
    const parsed = new URL(detailUrl);
    const lastSeg = parsed.pathname.split('/').filter(Boolean).pop() || '';
    const cleanSeg = decodeURIComponent(lastSeg).replace(/\.(?:html?|php|aspx?)$/i, '').trim();
    const codeMatch = cleanSeg.match(/^([a-z]{2,8}-\d{2,6})\b/i) || cleanSeg.match(/\b([a-z]{2,8}-\d{2,6})\b/i);
    if (codeMatch?.[1]) {
      return codeMatch[1].toUpperCase();
    }
    if (titleHint) {
      const titleCode = titleHint.match(/\b([a-z]{2,8}-\d{2,6})\b/i);
      if (titleCode?.[1]) return titleCode[1].toUpperCase();
    }
    if (cleanSeg.length >= 4 && /[a-z]/i.test(cleanSeg)) {
      return cleanSeg.slice(0, 64);
    }
    return null;
  } catch {
    return null;
  }
}

function splitCleanList(raw: string, maxItems = 16): string[] {
  const items = raw
    .split(/[,，、/|;；\n]+/)
    .map((x) => x.replace(/\s+/g, ' ').trim())
    .filter((x) => x.length >= 1 && x.length <= 48 && !/^(?:n\/a|none|unknown|暂无|未知|-+)$/i.test(x));
  return Array.from(new Set(items)).slice(0, maxItems);
}

/**
 * Extracts structured metadata (poster, code, release date, duration, director, actors,
 * studio, label, series, genres, rating, synopsis) from a video detail page HTML document.
 */
export function extractVideoDetailMetadata(
  $: cheerio.CheerioAPI,
  detailUrl: string,
  titleHint?: string
): VideoDetailMetadata {
  const meta: VideoDetailMetadata = {};

  const primaryDomPosters: string[] = [];
  const metaPosters: string[] = [];
  const fallbackPosters: string[] = [];

  const pushPosterTo = (bucket: string[], raw?: string) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (isPlaceholderMetaImage(trimmed)) return;
    const norm = normalizeSafeUrl(trimmed, detailUrl);
    if (norm && !bucket.includes(norm)) bucket.push(norm);
  };
  const setPoster = (raw?: string) => pushPosterTo(metaPosters, raw);

  // 1) JSON-LD structured data (VideoObject / Movie)
  $('script[type="application/ld+json"]').each((_, el) => {
    const txt = $(el).text().trim();
    if (!txt || txt.length > 200_000) return;
    try {
      const parsed = JSON.parse(txt) as unknown;
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const walk = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        const obj = node as Record<string, unknown>;
        if (Array.isArray(obj['@graph'])) {
          for (const g of obj['@graph']) walk(g);
        }
        const rawType = String(obj['@type'] || '');
        if (!/(?:VideoObject|Movie|TVSeries|TVEpisode|CreativeWork)/i.test(rawType)) return;
        const img = obj['image'] ?? obj['thumbnailUrl'];
        if (typeof img === 'string') setPoster(img);
        else if (Array.isArray(img) && typeof img[0] === 'string') setPoster(img[0]);
        else if (img && typeof img === 'object' && typeof (img as Record<string, unknown>)['url'] === 'string') {
          setPoster((img as Record<string, unknown>)['url'] as string);
        }
        if (!meta.description && typeof obj['description'] === 'string') {
          const d = obj['description'].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          if (d.length >= 12) meta.description = d.slice(0, 1200);
        }
        if (!meta.duration && typeof obj['duration'] === 'string') {
          meta.duration = formatIsoDuration(obj['duration']);
        }
        if (!meta.releaseDate) {
          const dt = obj['datePublished'] ?? obj['uploadDate'];
          if (typeof dt === 'string' && dt.trim()) {
            meta.releaseDate = dt.trim().slice(0, 24);
          }
        }
        const readPeople = (v: unknown): string[] => {
          const arr = Array.isArray(v) ? v : v ? [v] : [];
          return arr
            .map((p) =>
              typeof p === 'string'
                ? p.trim()
                : p && typeof p === 'object' && typeof (p as Record<string, unknown>)['name'] === 'string'
                  ? ((p as Record<string, unknown>)['name'] as string).trim()
                  : ''
            )
            .filter(Boolean);
        };
        if (!meta.director) {
          const dirs = readPeople(obj['director']);
          if (dirs.length) meta.director = dirs.slice(0, 3).join(', ');
        }
        if (!meta.actors?.length) {
          const acts = readPeople(obj['actor'] ?? obj['actors']);
          if (acts.length) meta.actors = Array.from(new Set(acts)).slice(0, 16);
        }
        if (!meta.studio) {
          const st = readPeople(obj['productionCompany'] ?? obj['publisher'] ?? obj['creator']);
          if (st.length) meta.studio = st.slice(0, 2).join(', ');
        }
        if (!meta.genres?.length) {
          const g = Array.isArray(obj['genre'])
            ? obj['genre'].map((x) => String(x || '').trim()).filter(Boolean)
            : typeof obj['genre'] === 'string'
              ? splitCleanList(obj['genre'], 12)
              : [];
          if (g.length) meta.genres = g.slice(0, 12);
        }
        if (!meta.rating && obj['aggregateRating'] && typeof obj['aggregateRating'] === 'object') {
          const r = (obj['aggregateRating'] as Record<string, unknown>)['ratingValue'];
          if (r !== undefined && r !== null && String(r).trim()) {
            meta.rating = String(r).trim().slice(0, 12);
          }
        }
      };
      for (const item of list) walk(item);
    } catch {
      // ignore invalid JSON-LD
    }
  });

  // 2) Rendered DOM cover images + Meta tags (prefer real rendered detail covers over stale og:image CDNs)
  const isInsideNoiseContainer = (el: cheerio.Cheerio<any>) =>
    el.closest(
      'header, nav, footer, aside, .related, .recommend, .similar, .sidebar, [class*="related"], [class*="recommend"], [class*="similar"]'
    ).length > 0;

  const readImgPosterAttr = (el: cheerio.Cheerio<any>): string | undefined => {
    const candidates = [
      el.attr('poster'),
      el.attr('data-poster'),
      el.attr('data-original'),
      el.attr('data-src'),
      el.attr('data-lazy-src'),
      el.attr('data-lazy'),
      el.attr('data-echo'),
      el.attr('content'),
      el.attr('src'),
    ];
    return candidates.find((c) => c && !isPlaceholderMetaImage(c.trim()));
  };

  // Tier 1: High-confidence rendered detail cover images (what browsers actually render on the page)
  $(
    'img.cover, img.poster, video[poster], .movie-poster img, .detail-poster img, .video-poster img, .player-poster img, .stui-content__thumb img, .module-info-poster img, #tab-info .card__cover img, .card__cover img, [itemprop="image"]'
  ).each((_, el) => {
    const node = $(el);
    if (isInsideNoiseContainer(node)) return;
    // Skip .card__cover inside a multi-card catalog/grid list
    if (node.closest('.catalog, .row--grid').length > 0 && node.closest('#tab-info, .content').length === 0) {
      return;
    }
    pushPosterTo(primaryDomPosters, readImgPosterAttr(node));
  });

  // Tier 2: Meta tags (og:image / twitter:image)
  pushPosterTo(metaPosters, $('meta[property="og:image:secure_url"]').attr('content'));
  pushPosterTo(metaPosters, $('meta[property="og:image"]').attr('content'));
  pushPosterTo(metaPosters, $('meta[name="twitter:image"]').attr('content'));
  pushPosterTo(metaPosters, $('meta[name="twitter:image:src"]').attr('content'));

  // Tier 3: Secondary cover / gallery / thumbnail fallbacks
  $(
    '.module-item-pic img, .poster img, .cover img, .thumb img, [data-poster], .gallery img, [itemprop="thumbnail"]'
  ).each((_, el) => {
    const node = $(el);
    if (isInsideNoiseContainer(node)) return;
    pushPosterTo(fallbackPosters, readImgPosterAttr(node));
  });

  // Deduplicate ordered candidates: rendered DOM covers -> meta/JSON-LD -> secondary/gallery fallbacks
  const orderedPosters: string[] = [];
  for (const url of [...primaryDomPosters, ...metaPosters, ...fallbackPosters]) {
    if (!orderedPosters.includes(url)) orderedPosters.push(url);
  }
  if (orderedPosters.length > 0) {
    meta.posterUrl = orderedPosters[0];
    if (orderedPosters.length > 1) {
      meta.posterFallbacks = orderedPosters.slice(1, 5);
    }
  }

  // 3) Labeled HTML metadata rows (table tr, dl dt/dd, li, p, div with "Label: Value")
  const assignField = (labelRaw: string, valueRaw: string) => {
    const label = labelRaw.replace(/[:：\s]+$/g, '').trim().toLowerCase();
    const value = valueRaw
      .replace(/[♡♥☆★]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!label || !value || value.length > 260) return;

    if (!meta.code && /^(?:id|code|dvd id|product code|番号|编号|品番|影片编号|识别码)$/i.test(label)) {
      meta.code = value.slice(0, 32);
    } else if (!meta.releaseDate && /^(?:release(?: date)?|date|published|year|air date|发行(?:日期|时间)?|上映(?:日期|时间)?|配信開始日|配信日|年份|年代|更新(?:时间)?)$/i.test(label)) {
      meta.releaseDate = value.slice(0, 32);
    } else if (!meta.duration && /^(?:duration|runtime|running time|length|run time|时长|片长|収録時間|时间)$/i.test(label)) {
      meta.duration = formatIsoDuration(value);
    } else if (!meta.director && /^(?:director|directed by|导演|監督)$/i.test(label)) {
      meta.director = value.slice(0, 80);
    } else if (!meta.actors?.length && /^(?:actress(?:es)?|actor(?:s)?|model(?:\(s\)|s)?|cast|star(?:s|ring)?|performer(?:s)?|演员|主演|出演(?:者)?|女优|艺人)$/i.test(label)) {
      const list = splitCleanList(value, 16);
      if (list.length) meta.actors = list;
    } else if (!meta.studio && /^(?:maker|studio|producer|production|publisher|厂商|片商|制作(?:商|公司)?|出品(?:方)?|メーカー|制片)$/i.test(label)) {
      meta.studio = value.slice(0, 80);
    } else if (!meta.label && /^(?:label|brand|distributor|厂牌|发行商|レーベル)$/i.test(label)) {
      meta.label = value.slice(0, 80);
    } else if (!meta.series && /^(?:series|collection|franchise|系列|シリーズ)$/i.test(label)) {
      meta.series = value.slice(0, 80);
    } else if (!meta.genres?.length && /^(?:genre(?:s)?|categor(?:y|ies)|tag(?:s)?|类型|分类|标签|题材|ジャンル)$/i.test(label)) {
      const list = splitCleanList(value, 14);
      if (list.length) meta.genres = list;
    } else if (!meta.rating && /^(?:rating|score|评分|豆瓣评分)$/i.test(label)) {
      meta.rating = value.slice(0, 16);
    }
  };

  $('tr').each((_, tr) => {
    const cells = $(tr).find('th, td');
    if (cells.length >= 2) {
      const lbl = $(cells[0]).text();
      const valEl = $(cells[1]);
      const links = valEl
        .find('a')
        .map((__, a) => $(a).text().trim())
        .get()
        .filter(Boolean);
      const val = links.length > 1 ? links.join(', ') : valEl.text();
      assignField(lbl, val);
    }
  });
  $('dl dt').each((_, dt) => {
    const dd = $(dt).next('dd');
    if (dd.length > 0) {
      const links = dd
        .find('a')
        .map((__, a) => $(a).text().trim())
        .get()
        .filter(Boolean);
      assignField($(dt).text(), links.length > 1 ? links.join(', ') : dd.text());
    }
  });
  $(
    '.card__meta li, .video-meta li, .movie-meta li, .movie-info li, .video-info-items, .module-info-item, .info-list li, .detail-info li, .meta-item, .data, .stui-content__detail p, .myui-content__detail p, .video-details li, .details-list li'
  ).each((_, el) => {
    const node = $(el);
    const titleEl = node.find('.module-info-item-title, .label, .key, strong, b, span').first();
    const rawText = node.text().replace(/\s+/g, ' ').trim();
    if (titleEl.length > 0) {
      const lbl = titleEl.text().replace(/\s+/g, ' ').trim();
      const lblClean = lbl.replace(/[:：\s]+$/g, '');
      if (lblClean && lblClean.length <= 20 && rawText.startsWith(lbl)) {
        const rest = rawText.slice(lbl.length).replace(/^[:：\s]+/, '').trim();
        const links = node
          .find('a')
          .map((__, a) => $(a).text().trim())
          .get()
          .filter(Boolean);
        assignField(lblClean, links.length > 0 ? links.join(', ') : rest);
        return;
      }
    }
    const colonMatch = rawText.match(/^([^:：]{1,18})[:：]\s*(.{1,220})$/);
    if (colonMatch) {
      assignField(colonMatch[1], colonMatch[2]);
    }
  });

  // Fallback code extraction from title or URL slug (e.g. SDMM-248, ABW-252)
  if (!meta.code) {
    const codeFromTitle = (titleHint || '').match(/\b([A-Z]{2,6}-\d{2,6})\b/);
    const codeFromUrl = detailUrl.match(/\/([a-z]{2,6}-\d{2,6})(?:-[a-z0-9]+)?\/?$/i);
    if (codeFromTitle?.[1]) meta.code = codeFromTitle[1];
    else if (codeFromUrl?.[1]) meta.code = codeFromUrl[1].toUpperCase();
  }

  // 4) Description / synopsis
  if (!meta.description) {
    const descCandidates = [
      $('[itemprop="description"]').first().text(),
      $('.card__description').first().text(),
      $('.module-info-introduction-content').first().text(),
      $('.video-info-content').first().text(),
      $('.stui-content__desc').first().text(),
      $('.synopsis, .movie-description, .video-description, .detail-desc, .detail-content, .summary, .desc').first().text(),
      $('meta[property="og:description"]').attr('content') || '',
      $('meta[name="description"]').attr('content') || '',
    ];
    for (const c of descCandidates) {
      const cleaned = c.replace(/\s+/g, ' ').trim();
      if (
        cleaned.length >= 16 &&
        cleaned.toLowerCase() !== (titleHint || '').trim().toLowerCase() &&
        !/^(?:watch free|stream online|free hd)/i.test(cleaned)
      ) {
        meta.description = cleaned.slice(0, 1200);
        break;
      }
    }
  }

  return meta;
}

function isHlsUrl(url: string): boolean {
  const low = url.toLowerCase();
  return (
    low.includes('.m3u8') ||
    low.includes('type=hls') ||
    low.includes('format=hls') ||
    /\/hls\d*\//i.test(low) ||
    /\/(?:playlist|master|index|chunklist)[^/?#]*\.txt(?:\?|$)/i.test(low) ||
    low.includes('f4splay.') ||
    url.includes('/v/eyJ')
  );
}

function inferStreamType(url: string, contentType = ''): 'hls' | 'mp4' | 'dash' {
  const ct = contentType.toLowerCase();
  if (ct.includes('mpegurl') || isHlsUrl(url)) return 'hls';
  if (ct.includes('dash+xml') || /\.mpd(?:\?|$)/i.test(url)) return 'dash';
  return 'mp4';
}

/**
 * Classifies the first bytes of a downloaded video segment or file.
 */
export function classifySegmentBytes(
  bytes: Uint8Array | undefined,
  contentType = '',
  opts?: { isHlsAesEncrypted?: boolean }
): { kind: SegmentMagicKind; valid: boolean; note: string } {
  const ct = (contentType || '').toLowerCase();
  const sampleAscii = bytes
    ? new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 256)).trim().toLowerCase()
    : '';

  if (
    ct.includes('text/html') ||
    ct.includes('application/xhtml') ||
    sampleAscii.startsWith('<!doctype') ||
    sampleAscii.startsWith('<html') ||
    sampleAscii.startsWith('<head')
  ) {
    return { kind: 'html-error', valid: false, note: '返回 HTML 报错页，非视频流' };
  }

  if (!bytes || bytes.byteLength < 8) {
    if (opts?.isHlsAesEncrypted) {
      return { kind: 'hls-aes128', valid: false, note: '加密片段为空或长度不足' };
    }
    return { kind: 'unknown', valid: false, note: '分片响应体为空' };
  }

  // MPEG-TS sync byte 0x47
  if (bytes[0] === 0x47) {
    const isDisguised =
      ct.startsWith('image/') ||
      ct.startsWith('font/') ||
      ct.startsWith('text/css') ||
      ct.startsWith('application/javascript') ||
      ct.startsWith('text/plain');
    return {
      kind: isDisguised ? 'ts-disguised-mime' : 'ts-clean',
      valid: true,
      note: isDisguised
        ? `MPEG-TS (0x47) · 伪装 MIME (${ct.split(';')[0] || 'unknown'})`
        : 'MPEG-TS (0x47) 标准分片',
    };
  }

  // BMP-wrapped MPEG-TS ("BM" header followed by 0x47 sync byte)
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const scanLimit = Math.min(bytes.byteLength - 1, 4096);
    for (let i = 14; i < scanLimit; i++) {
      if (bytes[i] === 0x47 && (i + 188 >= bytes.byteLength || bytes[i + 188] === 0x47)) {
        return {
          kind: 'ts-bmp-wrapped',
          valid: true,
          note: `BMP 伪装头部 (+${i}B) 包裹 MPEG-TS 流`,
        };
      }
    }
  }

  // ISO BMFF / MP4 / fMP4 ("ftyp", "moov", "moof", "styp")
  if (bytes.byteLength >= 12) {
    const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (box === 'ftyp' || box === 'moov' || box === 'moof' || box === 'styp') {
      const kind: SegmentMagicKind = box === 'moof' || box === 'styp' ? 'fmp4' : 'mp4';
      return {
        kind,
        valid: true,
        note: `${kind.toUpperCase()} 容器 (${box})`,
      };
    }
  }

  // WebM / Matroska EBML header (0x1A 0x45 0xDF 0xA3)
  if (
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return { kind: 'webm', valid: true, note: 'WebM/MKV 容器' };
  }

  if (opts?.isHlsAesEncrypted && bytes.byteLength >= 16) {
    return {
      kind: 'hls-aes128',
      valid: true,
      note: 'HLS AES-128 加密视频分片（密钥可访问）',
    };
  }

  if (ct.startsWith('video/') || ct === 'application/octet-stream') {
    return {
      kind: 'unknown',
      valid: bytes.byteLength >= 256,
      note: `二进制媒体分片 (${ct.split(';')[0] || 'binary'})`,
    };
  }

  return {
    kind: 'unknown',
    valid: false,
    note: `未知非标准分片格式 (${ct.split(';')[0] || '0x' + bytes[0].toString(16)})`,
  };
}

function mergeCookieStrings(existing: string, incoming: string[]): string {
  const map = new Map<string, string>();
  const addPart = (raw: string) => {
    for (const seg of raw.split(';')) {
      const trimmed = seg.trim();
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (
        k &&
        !/^(?:path|expires|max-age|domain|samesite|secure|httponly)$/i.test(k)
      ) {
        map.set(k, v);
      }
    }
  };
  if (existing) addPart(existing);
  for (const item of incoming) {
    const firstSeg = item.split(';')[0]?.trim();
    if (firstSeg && firstSeg.includes('=')) addPart(firstSeg);
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function createCookieSession(
  baseFetcher: VerifierFetcher,
  opts?: { customCookie?: string; customUserAgent?: string }
) {
  const jar = new Map<string, string>();
  const ua = opts?.customUserAgent?.trim() || DEFAULT_VERIFIER_UA;

  const getOrigin = (url: string): string => {
    try {
      return new URL(url).origin;
    } catch {
      return '';
    }
  };

  const getCookieFor = (url: string): string | undefined => {
    const origin = getOrigin(url);
    const originCookies = origin ? jar.get(origin) || '' : '';
    const merged = mergeCookieStrings(
      opts?.customCookie?.trim() || '',
      originCookies
        ? originCookies
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)
        : []
    );
    return merged || undefined;
  };

  const request = async (
    url: string,
    reqOpts?: VerifierFetchRequest
  ): Promise<VerifierFetchResponse> => {
    const origin = getOrigin(url);
    const effectiveCookie = mergeCookieStrings(
      getCookieFor(url) || '',
      reqOpts?.headers?.['Cookie']
        ? reqOpts.headers['Cookie']
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)
        : []
    );
    const mergedHeaders: Record<string, string> = {
      'User-Agent': ua,
      ...reqOpts?.headers,
      ...(effectiveCookie ? { Cookie: effectiveCookie } : {}),
    };
    let res = await baseFetcher(url, { ...reqOpts, headers: mergedHeaders });
    if (res.setCookies && res.setCookies.length > 0 && origin) {
      jar.set(origin, mergeCookieStrings(jar.get(origin) || '', res.setCookies));
    }

    // Solve lightweight JS cookie gates transparently
    const gateCookie = res.text ? extractJsCookieGate(res.text) : null;
    if (gateCookie && origin) {
      const prev = jar.get(origin) || '';
      if (!prev.includes(gateCookie)) {
        jar.set(origin, mergeCookieStrings(prev, [gateCookie]));
        const retryCookie = getCookieFor(url);
        res = await baseFetcher(url, {
          ...reqOpts,
          headers: {
            ...mergedHeaders,
            ...(retryCookie ? { Cookie: retryCookie } : {}),
          },
        });
      }
    }
    return res;
  };

  const getAllCapturedCookies = (primaryOrigin?: string): string | undefined => {
    if (primaryOrigin && jar.get(primaryOrigin)) {
      return jar.get(primaryOrigin);
    }
    const all = Array.from(jar.values()).filter(Boolean);
    return all.length > 0 ? all.join('; ') : undefined;
  };

  return { request, jar, ua, getCookieFor, getAllCapturedCookies };
}

/**
 * Formats duration in seconds into a concise clock label (`1:58:20`, `12:30`, `0:15`).
 */
export function formatDurationLabel(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) return `${hrs}:${pad(mins)}:${pad(secs)}`;
  return `${mins}:${pad(secs)}`;
}

const MIN_FULL_VIDEO_SECONDS = 180; // 3 minutes threshold to distinguish real features from short clips
const LIKELY_AD_MAX_SECONDS = 45; // < 45 seconds strongly suggests pre-roll ad / bumper
const MIN_FULL_MP4_BYTES = 35_000_000; // < 35 MB MP4 is almost always a sample / preview / short clip
const LIKELY_AD_MP4_BYTES = 15_000_000; // < 15 MB MP4 strongly suggests a short preview/sample clip

function parsePlaylistInfo(playlistText: string): {
  isMaster: boolean;
  firstTarget?: string;
  keyMethod?: string;
  keyUri?: string;
  mapUri?: string;
  durationSeconds?: number;
  segmentCount: number;
  hasEndList: boolean;
  isLiveRollingWindow: boolean;
} {
  const lines = playlistText.split(/\r?\n/).map((l) => l.trim());
  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
  const hasEndList = lines.some((l) => l.startsWith('#EXT-X-ENDLIST'));

  let keyMethod: string | undefined;
  let keyUri: string | undefined;
  let mapUri: string | undefined;
  let durationSum = 0;
  let extInfCount = 0;
  let segmentCount = 0;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:')) {
      const mMethod = line.match(/METHOD=([A-Z0-9-]+)/i);
      const mUri = line.match(/URI="([^"]+)"/i);
      if (mMethod?.[1]) keyMethod = mMethod[1].toUpperCase();
      if (mUri?.[1]) keyUri = mUri[1].trim();
    } else if (line.startsWith('#EXT-X-MAP:') && !mapUri) {
      const mMap = line.match(/URI="([^"]+)"/i);
      if (mMap?.[1]) mapUri = mMap[1].trim();
    } else if (line.startsWith('#EXTINF:')) {
      const durMatch = line.match(/^#EXTINF:\s*([\d.]+)/i);
      if (durMatch?.[1]) {
        const val = Number.parseFloat(durMatch[1]);
        if (Number.isFinite(val) && val > 0 && val < 86400) {
          durationSum += val;
          extInfCount += 1;
        }
      }
    } else if (line && !line.startsWith('#')) {
      segmentCount += 1;
    }
  }

  let firstTarget: string | undefined;
  if (isMaster) {
    // Pick the highest-bandwidth variant stream (preferring non-audio) to avoid selecting tiny previews
    let bestBw = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
        const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/i);
        const bw = bwMatch?.[1] ? Number.parseInt(bwMatch[1], 10) : 0;
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j];
          if (!next) continue;
          if (!next.startsWith('#')) {
            if (bw > bestBw || !firstTarget) {
              bestBw = bw;
              firstTarget = next;
            }
            break;
          }
        }
      }
    }
  }
  if (!firstTarget) {
    firstTarget = lines.find((l) => l && !l.startsWith('#'));
  }

  const durationSeconds = !isMaster && extInfCount > 0 ? Math.round(durationSum * 10) / 10 : undefined;
  const hasMediaSequence = lines.some((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
  const hasTargetDuration = lines.some((l) => l.startsWith('#EXT-X-TARGETDURATION:'));
  const isLiveRollingWindow =
    !isMaster &&
    !hasEndList &&
    segmentCount >= 2 &&
    segmentCount <= 8 &&
    (hasMediaSequence || (hasTargetDuration && extInfCount >= 2)) &&
    durationSeconds !== undefined &&
    durationSeconds < 90;
  return {
    isMaster,
    firstTarget,
    keyMethod,
    keyUri,
    mapUri,
    durationSeconds,
    segmentCount: isMaster ? 0 : segmentCount,
    hasEndList,
    isLiveRollingWindow,
  };
}

function shouldRetryPlaylistStatus(status: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 502 || status === 503;
}

export function buildPlaylistHeaderVariants(
  baseHeaders: Record<string, string>,
  captured: CapturedStreamHeaders,
  playlistUrl: string,
  altReferer?: string
): Array<{ headers: Record<string, string>; captured: CapturedStreamHeaders }> {
  let streamHost = '';
  try {
    streamHost = new URL(playlistUrl).hostname.toLowerCase();
  } catch {
    // ignore invalid stream URL
  }
  const refHost = (() => {
    try {
      return captured.referer ? new URL(captured.referer).hostname.toLowerCase() : '';
    } catch {
      return '';
    }
  })();
  const isCrossOriginStream = Boolean(streamHost && refHost && streamHost !== refHost);

  // Never leak the main site's cookies (e.g. missav.ws `__cf_bm`) onto a different-hostname CDN (e.g. c.surrit.com)
  const cleanInitialHeaders: Record<string, string> = { ...baseHeaders };
  const cleanInitialCaptured: CapturedStreamHeaders = { ...captured };
  if (isCrossOriginStream) {
    delete cleanInitialHeaders['Cookie'];
    delete cleanInitialCaptured.cookie;
  }

  const variants: Array<{ headers: Record<string, string>; captured: CapturedStreamHeaders }> = [
    { headers: cleanInitialHeaders, captured: cleanInitialCaptured },
  ];
  const seen = new Set<string>([
    `${cleanInitialCaptured.referer || ''}|${cleanInitialCaptured.origin || ''}|${cleanInitialHeaders['Cookie'] ? 'C' : ''}`,
  ]);
  const addVariant = (referer?: string, origin?: string, includeCookie = false) => {
    const useCookie = includeCookie && !isCrossOriginStream && Boolean(baseHeaders['Cookie']);
    const key = `${referer || ''}|${origin || ''}|${useCookie ? 'C' : ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    const hdrs: Record<string, string> = { Accept: '*/*' };
    if (baseHeaders['User-Agent']) hdrs['User-Agent'] = baseHeaders['User-Agent'];
    if (referer) hdrs['Referer'] = referer;
    if (origin) hdrs['Origin'] = origin;
    if (useCookie && baseHeaders['Cookie']) hdrs['Cookie'] = baseHeaders['Cookie'];
    variants.push({
      headers: hdrs,
      captured: {
        userAgent: captured.userAgent,
        ...(referer ? { referer } : {}),
        ...(origin ? { origin } : {}),
        ...(useCookie && captured.cookie ? { cookie: captured.cookie } : {}),
      },
    });
  };

  // Strict HLS CDNs (e.g. surrit.com / MissAV) commonly require origin-root Referer (`https://site/`)
  // with or without Origin, and reject mismatched CDN-origin headers or foreign-domain cookies.
  if (captured.referer) {
    try {
      const refOrigin = new URL(captured.referer).origin;
      addVariant(`${refOrigin}/`, refOrigin, false);
      addVariant(`${refOrigin}/`, undefined, false);
    } catch {
      // ignore invalid referer
    }
    addVariant(captured.referer, undefined, false);
  }
  if (altReferer) {
    try {
      const altOrigin = new URL(altReferer).origin;
      addVariant(altReferer, altOrigin, false);
      addVariant(`${altOrigin}/`, altOrigin, false);
      addVariant(`${altOrigin}/`, undefined, false);
    } catch {
      addVariant(altReferer, undefined, false);
    }
  }
  try {
    const streamOrigin = new URL(playlistUrl).origin;
    addVariant(`${streamOrigin}/`, streamOrigin, false);
  } catch {
    // ignore invalid stream URL
  }
  // Finally try completely without Referer/Origin (many CDNs block hotlink Referer or reject mismatches)
  addVariant(undefined, undefined, false);
  return variants;
}

/**
 * Verifies whether a candidate stream URL is truly playable by downloading the playlist,
 * following variant playlists / `#EXT-X-KEY`, and inspecting the first media segment bytes.
 */
export async function verifyStreamPlayability(
  candidate: {
    serverLabel: string;
    embedUrl?: string;
    streamUrl: string;
    streamType?: 'hls' | 'mp4' | 'dash';
    decryptionChain: string[];
    headers: CapturedStreamHeaders;
    keys?: CapturedDecryptKeys;
    source: 'http-decrypt' | 'browser-sniff';
  },
  sessionRequest: (url: string, opts?: VerifierFetchRequest) => Promise<VerifierFetchResponse>
): Promise<VerifiedStreamRoute> {
  const urlLooksDirectDownload =
    /\/download(?:\/|\?)|[?&]fid=/i.test(candidate.streamUrl) &&
    !isHlsUrl(candidate.streamUrl);
  const effectiveType =
    urlLooksDirectDownload && (!candidate.streamType || candidate.streamType === 'hls')
      ? 'mp4'
      : candidate.streamType || inferStreamType(candidate.streamUrl);
  const timeoutRoute: VerifiedStreamRoute = {
    serverLabel: candidate.serverLabel,
    embedUrl: candidate.embedUrl,
    streamUrl: candidate.streamUrl,
    streamType: effectiveType,
    decryptionChain: candidate.decryptionChain,
    capturedHeaders: candidate.headers,
    capturedKeys: candidate.keys,
    playable: false,
    statusText: '线路检验超时',
    errorReason: '单条线路验证超时 (12s)',
    source: candidate.source,
  };
  const guarded = await withSoftTimeout(
    verifyStreamPlayabilityInner(candidate, sessionRequest, effectiveType),
    ROUTE_VERIFY_TIMEOUT_MS
  );
  return guarded ?? timeoutRoute;
}

async function verifyStreamPlayabilityInner(
  candidate: {
    serverLabel: string;
    embedUrl?: string;
    streamUrl: string;
    streamType?: 'hls' | 'mp4' | 'dash';
    decryptionChain: string[];
    headers: CapturedStreamHeaders;
    keys?: CapturedDecryptKeys;
    source: 'http-decrypt' | 'browser-sniff';
  },
  sessionRequest: (url: string, opts?: VerifierFetchRequest) => Promise<VerifierFetchResponse>,
  effectiveType: 'hls' | 'mp4' | 'dash'
): Promise<VerifiedStreamRoute> {
  const probeStartedAt = Date.now();
  const reqHeaders: Record<string, string> = {
    Accept: '*/*',
    ...(candidate.headers.userAgent ? { 'User-Agent': candidate.headers.userAgent } : {}),
    ...(candidate.headers.referer ? { Referer: candidate.headers.referer } : {}),
    ...(candidate.headers.origin ? { Origin: candidate.headers.origin } : {}),
    ...(candidate.headers.cookie ? { Cookie: candidate.headers.cookie } : {}),
  };

  if (effectiveType === 'hls') {
    try {
      const headerVariants = prioritizeLearnedHeaderVariant(
        buildPlaylistHeaderVariants(
          reqHeaders,
          candidate.headers,
          candidate.streamUrl,
          candidate.embedUrl
        ),
        candidate.streamUrl,
        candidate.embedUrl
      );
      let activeReqHeaders = headerVariants[0].headers;
      let activeCapturedHeaders = headerVariants[0].captured;
      let mRes = await sessionRequest(candidate.streamUrl, {
        timeoutMs: 3000,
        headers: activeReqHeaders,
      });

      if (shouldRetryPlaylistStatus(mRes.status) || !(mRes.text || '').includes('#EXTM3U')) {
        const retryVariants = headerVariants.slice(1);
        if (retryVariants.length > 0) {
          try {
            const winner = await Promise.any(
              retryVariants.map(async (variant) => {
                const retryRes = await sessionRequest(candidate.streamUrl, {
                  timeoutMs: 2200,
                  headers: variant.headers,
                });
                if (
                  retryRes.status >= 200 &&
                  retryRes.status < 400 &&
                  (retryRes.text || '').includes('#EXTM3U')
                ) {
                  return { retryRes, variant };
                }
                throw new Error('non-m3u8');
              })
            );
            mRes = winner.retryRes;
            activeReqHeaders = winner.variant.headers;
            activeCapturedHeaders = winner.variant.captured;
            rememberPlaylistHeaderMode(
              candidate.streamUrl,
              activeCapturedHeaders,
              Boolean(activeReqHeaders['Cookie']),
              candidate.embedUrl
            );
          } catch {
            // none of the alternate header variants succeeded
          }
        }
      }

      if (mRes.status < 200 || mRes.status >= 400) {
        const isCdnWafBlock =
          mRes.status === 403 &&
          /sorry,\s*you have been blocked|you are unable to access|attention required!\s*\|\s*cloudflare|cf-error-details|just\s*a\s*moment|cf-challenge|turnstile|enable\s+javascript\s+and\s+cookies/i.test(
            mRes.text || ''
          );
        return {
          serverLabel: candidate.serverLabel,
          embedUrl: candidate.embedUrl,
          streamUrl: candidate.streamUrl,
          streamType: effectiveType,
          decryptionChain: candidate.decryptionChain,
          capturedHeaders: activeCapturedHeaders,
          capturedKeys: candidate.keys,
          playable: false,
          statusText: isCdnWafBlock
            ? '播放列表被 CDN 防盗链或 Cloudflare 拦截 (HTTP 403)'
            : `播放列表请求失败 (HTTP ${mRes.status})`,
          playlistStatus: mRes.status,
          errorReason: isCdnWafBlock
            ? 'CDN 拦截直连请求 (HTTP 403)，需在内置浏览器打开视频详情页过人机验证或直接播测抓流'
            : `HTTP ${mRes.status}`,
          source: candidate.source,
        };
      }

      const body = (mRes.text || '').trim();
      if (!body.includes('#EXTM3U')) {
        return {
          serverLabel: candidate.serverLabel,
          embedUrl: candidate.embedUrl,
          streamUrl: candidate.streamUrl,
          streamType: effectiveType,
          decryptionChain: candidate.decryptionChain,
          capturedHeaders: activeCapturedHeaders,
          capturedKeys: candidate.keys,
          playable: false,
          statusText: '播放列表未返回有效 #EXTM3U 内容',
          playlistStatus: mRes.status,
          segmentMagic: /<html|<!doctype/i.test(body) ? 'html-error' : 'unknown',
          errorReason: /<html|<!doctype/i.test(body) ? '返回了 HTML 页面而非 M3U8' : '缺少 #EXTM3U 标识',
          source: candidate.source,
        };
      }

      let mediaPlaylistUrl = mRes.finalUrl || candidate.streamUrl;
      let parsed = parsePlaylistInfo(body);
      let subPlaylistUrl: string | undefined;
      let videoSpec: VideoSpecInfo | undefined = parsed.isMaster
        ? parseHlsMasterSpecs(body)
        : undefined;

      if (parsed.isMaster && parsed.firstTarget) {
        subPlaylistUrl = new URL(parsed.firstTarget, mediaPlaylistUrl).toString();
        let subRes = await sessionRequest(subPlaylistUrl, {
          timeoutMs: 3000,
          headers: activeReqHeaders,
        });
        if (shouldRetryPlaylistStatus(subRes.status) || !(subRes.text || '').includes('#EXTM3U')) {
          const subVariants = prioritizeLearnedHeaderVariant(
            buildPlaylistHeaderVariants(
              activeReqHeaders,
              activeCapturedHeaders,
              subPlaylistUrl,
              candidate.embedUrl
            ),
            subPlaylistUrl,
            candidate.embedUrl
          ).slice(1);
          if (subVariants.length > 0) {
            try {
              const winner = await Promise.any(
                subVariants.map(async (variant) => {
                  const retrySub = await sessionRequest(subPlaylistUrl!, {
                    timeoutMs: 2200,
                    headers: variant.headers,
                  });
                  if (
                    retrySub.status >= 200 &&
                    retrySub.status < 400 &&
                    (retrySub.text || '').includes('#EXTM3U')
                  ) {
                    return { retrySub, variant };
                  }
                  throw new Error('non-m3u8');
                })
              );
              subRes = winner.retrySub;
              activeReqHeaders = winner.variant.headers;
              activeCapturedHeaders = winner.variant.captured;
              rememberPlaylistHeaderMode(
                subPlaylistUrl,
                activeCapturedHeaders,
                Boolean(activeReqHeaders['Cookie']),
                candidate.embedUrl
              );
            } catch {
              // continue
            }
          }
        }
        if (subRes.status < 200 || subRes.status >= 400 || !(subRes.text || '').includes('#EXTM3U')) {
          return {
            serverLabel: candidate.serverLabel,
            embedUrl: candidate.embedUrl,
            streamUrl: candidate.streamUrl,
            streamType: effectiveType,
            decryptionChain: candidate.decryptionChain,
            capturedHeaders: activeCapturedHeaders,
            capturedKeys: candidate.keys,
            playable: false,
            statusText: `子码率列表无效 (HTTP ${subRes.status})`,
            playlistStatus: subRes.status,
            subPlaylistUrl,
            ...(videoSpec ? { videoSpec } : {}),
            errorReason: `子播放列表 HTTP ${subRes.status}`,
            source: candidate.source,
          };
        }
        mediaPlaylistUrl = subRes.finalUrl || subPlaylistUrl;
        parsed = parsePlaylistInfo(subRes.text);
      }
      if (!videoSpec) {
        videoSpec = inferQualityFromHints(candidate.streamUrl, candidate.serverLabel, candidate.embedUrl);
      }

      const mergedKeys: CapturedDecryptKeys | undefined =
        candidate.keys || parsed.keyMethod || parsed.keyUri
          ? {
              ...candidate.keys,
              ...(parsed.keyMethod ? { hlsKeyMethod: parsed.keyMethod } : {}),
              ...(parsed.keyUri
                ? { hlsKeyUri: new URL(parsed.keyUri, mediaPlaylistUrl).toString() }
                : {}),
            }
          : undefined;

      const isEncryptedHls = Boolean(parsed.keyMethod && parsed.keyMethod !== 'NONE' && parsed.keyUri);
      const firstSegRef = parsed.mapUri || parsed.firstTarget;
      if (!firstSegRef) {
        return {
          serverLabel: candidate.serverLabel,
          embedUrl: candidate.embedUrl,
          streamUrl: candidate.streamUrl,
          streamType: effectiveType,
          decryptionChain: candidate.decryptionChain,
          capturedHeaders: activeCapturedHeaders,
          capturedKeys: mergedKeys,
          playable: false,
          statusText: 'M3U8 中未找到视频分片路径',
          playlistStatus: mRes.status,
          subPlaylistUrl,
          errorReason: '空播放列表',
          source: candidate.source,
        };
      }

      const segmentUrl = new URL(firstSegRef, mediaPlaylistUrl).toString();
      // Run EXT-X-KEY check and 4 KB Range segment probe IN PARALLEL (16x smaller than 64 KB; covers 0x47, BMP+0x47 up to 4096B, ftyp/moof, WebM EBML)
      const [keyOutcome, initialSegRes] = await Promise.all([
        isEncryptedHls && mergedKeys?.hlsKeyUri
          ? sessionRequest(mergedKeys.hlsKeyUri, {
              timeoutMs: 2500,
              headers: activeReqHeaders,
              maxBytes: 1024,
            })
              .then((res) => ({ ok: res.status >= 200 && res.status < 400 && Boolean(res.bytes && res.bytes.byteLength >= 8), status: res.status, err: '' }))
              .catch((err: unknown) => ({ ok: false, status: 0, err: err instanceof Error ? err.message : 'EXT-X-KEY 请求异常' }))
          : Promise.resolve({ ok: true, status: 200, err: '' }),
        sessionRequest(segmentUrl, {
          timeoutMs: 2500,
          headers: { ...activeReqHeaders, Range: 'bytes=0-4095' },
          maxBytes: 4096,
        }),
      ]);

      if (isEncryptedHls && !keyOutcome.ok) {
        return {
          serverLabel: candidate.serverLabel,
          embedUrl: candidate.embedUrl,
          streamUrl: candidate.streamUrl,
          streamType: effectiveType,
          decryptionChain: candidate.decryptionChain,
          capturedHeaders: activeCapturedHeaders,
          capturedKeys: mergedKeys,
          playable: false,
          statusText: keyOutcome.status ? `HLS 密钥下载失败 (HTTP ${keyOutcome.status})` : 'HLS 密钥请求失败',
          playlistStatus: mRes.status,
          subPlaylistUrl,
          durationSeconds: parsed.durationSeconds,
          segmentCount: parsed.segmentCount,
          ...(videoSpec ? { videoSpec } : {}),
          errorReason: keyOutcome.err || `EXT-X-KEY (${parsed.keyMethod}) 无法获取`,
          source: candidate.source,
        };
      }

      let segRes = initialSegRes;
      if (
        (segRes.status === 403 || segRes.status === 400 || segRes.status === 502) &&
        (activeReqHeaders['Referer'] || activeReqHeaders['Origin'])
      ) {
        const cleanSegHeaders: Record<string, string> = { Accept: '*/*', Range: 'bytes=0-4095' };
        if (activeReqHeaders['User-Agent']) cleanSegHeaders['User-Agent'] = activeReqHeaders['User-Agent'];
        segRes = await sessionRequest(segmentUrl, {
          timeoutMs: 2000,
          headers: cleanSegHeaders,
          maxBytes: 4096,
        });
      }

      const durationSeconds = parsed.durationSeconds;
      const segmentCount = parsed.segmentCount;
      const isLiveStream = parsed.isLiveRollingWindow;
      const isAdSuspect =
        isLikelyAdOrPreviewStreamUrl(candidate.streamUrl) ||
        isLiveStream ||
        (durationSeconds !== undefined && durationSeconds < LIKELY_AD_MAX_SECONDS);
      const isShortClip =
        isLiveStream ||
        (durationSeconds !== undefined && durationSeconds < MIN_FULL_VIDEO_SECONDS);

      if (segRes.status < 200 || segRes.status >= 400) {
        return {
          serverLabel: candidate.serverLabel,
          embedUrl: candidate.embedUrl,
          streamUrl: candidate.streamUrl,
          streamType: effectiveType,
          decryptionChain: candidate.decryptionChain,
          capturedHeaders: activeCapturedHeaders,
          capturedKeys: mergedKeys,
          playable: false,
          statusText: `视频分片下载失败 (HTTP ${segRes.status})`,
          playlistStatus: mRes.status,
          subPlaylistUrl,
          segmentUrl,
          segmentStatus: segRes.status,
          segmentContentType: segRes.contentType,
          durationSeconds,
          segmentCount,
          isShortClip,
          isAdSuspect,
          ...(videoSpec ? { videoSpec } : {}),
          errorReason: `分片返回 HTTP ${segRes.status}`,
          source: candidate.source,
        };
      }

      const magic = classifySegmentBytes(segRes.bytes, segRes.contentType, {
        isHlsAesEncrypted: isEncryptedHls,
      });
      const durPart =
        durationSeconds !== undefined
          ? `时长 ${formatDurationLabel(durationSeconds)}${segmentCount > 0 ? ` · ${segmentCount} 分片` : ''}`
          : segmentCount > 0
            ? `${segmentCount} 分片`
            : '';
      const prefix = !magic.valid
        ? ''
        : isLiveStream
          ? '疑似直播广告窗 · '
          : isAdSuspect
            ? '疑似广告/片头 · '
            : isShortClip
              ? '短片/预告 · '
              : '可播 · ';
      const responseLatencyMs = Math.max(1, Date.now() - probeStartedAt);
      return {
        serverLabel: candidate.serverLabel,
        embedUrl: candidate.embedUrl,
        streamUrl: candidate.streamUrl,
        streamType: effectiveType,
        decryptionChain: candidate.decryptionChain,
        capturedHeaders: activeCapturedHeaders,
        capturedKeys: mergedKeys,
        playable: magic.valid,
        statusText: magic.valid
          ? `${prefix}${durPart ? `${durPart} · ` : ''}${magic.note}`
          : magic.note,
        playlistStatus: mRes.status,
        subPlaylistUrl,
        segmentUrl,
        segmentStatus: segRes.status,
        segmentContentType: segRes.contentType,
        segmentMagic: magic.kind,
        requiresReferer: Boolean(activeCapturedHeaders.referer),
        durationSeconds,
        segmentCount,
        isShortClip,
        isAdSuspect,
        ...(isLiveStream ? { isLiveStream: true } : {}),
        responseLatencyMs,
        lastProbedAt: Date.now(),
        ...(videoSpec ? { videoSpec } : {}),
        ...(magic.valid ? {} : { errorReason: magic.note }),
        source: candidate.source,
      };
    } catch (err) {
      return {
        serverLabel: candidate.serverLabel,
        embedUrl: candidate.embedUrl,
        streamUrl: candidate.streamUrl,
        streamType: effectiveType,
        decryptionChain: candidate.decryptionChain,
        capturedHeaders: candidate.headers,
        capturedKeys: candidate.keys,
        playable: false,
        statusText: 'HLS 验证请求异常',
        errorReason: err instanceof Error ? err.message : '网络请求失败',
        source: candidate.source,
      };
    }
  }

  // MP4 / DASH direct media probe
  try {
    const segRes = await sessionRequest(candidate.streamUrl, {
      timeoutMs: 3000,
      headers: { ...reqHeaders, Range: 'bytes=0-4095' },
      maxBytes: 4096,
    });
    if (segRes.status < 200 || segRes.status >= 400) {
      return {
        serverLabel: candidate.serverLabel,
        embedUrl: candidate.embedUrl,
        streamUrl: candidate.streamUrl,
        streamType: effectiveType,
        decryptionChain: candidate.decryptionChain,
        capturedHeaders: candidate.headers,
        capturedKeys: candidate.keys,
        playable: false,
        statusText: `视频直链请求失败 (HTTP ${segRes.status})`,
        segmentUrl: candidate.streamUrl,
        segmentStatus: segRes.status,
        segmentContentType: segRes.contentType,
        errorReason: `HTTP ${segRes.status}`,
        source: candidate.source,
      };
    }
    if (effectiveType === 'dash' && (segRes.text || '').includes('<MPD')) {
      const dashSpec =
        parseDashMpdSpecs(segRes.text) ||
        inferQualityFromHints(candidate.streamUrl, candidate.serverLabel, candidate.embedUrl);
      return {
        serverLabel: candidate.serverLabel,
        embedUrl: candidate.embedUrl,
        streamUrl: candidate.streamUrl,
        streamType: 'dash',
        decryptionChain: candidate.decryptionChain,
        capturedHeaders: candidate.headers,
        capturedKeys: candidate.keys,
        playable: true,
        statusText: dashSpec?.qualityLabel
          ? `可播 · ${dashSpec.qualityLabel} · DASH MPD 清单`
          : '可播 · DASH MPD 清单',
        playlistStatus: segRes.status,
        segmentContentType: segRes.contentType,
        requiresReferer: Boolean(candidate.headers.referer),
        ...(dashSpec ? { videoSpec: dashSpec } : {}),
        source: candidate.source,
      };
    }
    const magic = classifySegmentBytes(segRes.bytes, segRes.contentType);
    const totalBytes = segRes.contentLength;
    const isShortMp4 = totalBytes !== undefined && totalBytes > 0 && totalBytes < MIN_FULL_MP4_BYTES;
    const isAdSuspect =
      isLikelyAdOrPreviewStreamUrl(candidate.streamUrl) ||
      (totalBytes !== undefined && totalBytes > 0 && totalBytes < LIKELY_AD_MP4_BYTES);
    const sizeHint =
      totalBytes !== undefined && totalBytes > 0
        ? ` · ${(totalBytes / 1024 / 1024).toFixed(1)} MB`
        : '';
    const mp4Dims = parseMp4Dimensions(segRes.bytes);
    const hintSpec = inferQualityFromHints(candidate.streamUrl, candidate.serverLabel, candidate.embedUrl);
    const mp4Spec: VideoSpecInfo | undefined = mp4Dims
      ? {
          qualityLabel: mapDimensionsToQualityLabel(mp4Dims.width, mp4Dims.height) || hintSpec?.qualityLabel || '未知',
          width: mp4Dims.width,
          height: mp4Dims.height,
          source: 'mp4-header',
          ...(totalBytes ? { fileSizeBytes: totalBytes } : {}),
        }
      : hintSpec
        ? { ...hintSpec, ...(totalBytes ? { fileSizeBytes: totalBytes } : {}) }
        : totalBytes
          ? { qualityLabel: '', source: 'mp4-header', fileSizeBytes: totalBytes }
          : undefined;
    const responseLatencyMs = Math.max(1, Date.now() - probeStartedAt);
    return {
      serverLabel: candidate.serverLabel,
      embedUrl: candidate.embedUrl,
      streamUrl: candidate.streamUrl,
      streamType: effectiveType,
      decryptionChain: candidate.decryptionChain,
      capturedHeaders: candidate.headers,
      capturedKeys: candidate.keys,
      playable: magic.valid,
      statusText: magic.valid
        ? `${isAdSuspect ? '疑似广告/短片 · ' : isShortMp4 ? '短片 · ' : '可播 · '}${magic.note}${sizeHint}`
        : magic.note,
      segmentUrl: candidate.streamUrl,
      segmentStatus: segRes.status,
      segmentContentType: segRes.contentType,
      segmentMagic: magic.kind,
      requiresReferer: Boolean(candidate.headers.referer),
      isShortClip: isShortMp4,
      isAdSuspect,
      responseLatencyMs,
      lastProbedAt: Date.now(),
      ...(mp4Spec && (mp4Spec.qualityLabel || mp4Spec.width) ? { videoSpec: mp4Spec } : {}),
      ...(magic.valid ? {} : { errorReason: magic.note }),
      source: candidate.source,
    };
  } catch (err) {
    return {
      serverLabel: candidate.serverLabel,
      embedUrl: candidate.embedUrl,
      streamUrl: candidate.streamUrl,
      streamType: effectiveType,
      decryptionChain: candidate.decryptionChain,
      capturedHeaders: candidate.headers,
      capturedKeys: candidate.keys,
      playable: false,
      statusText: '视频直链验证异常',
      errorReason: err instanceof Error ? err.message : '网络请求失败',
      source: candidate.source,
    };
  }
}

function findPlayUrlsInDetailHtml(detailHtml: string, detailUrl: string): string[] {
  const $ = cheerio.load(detailHtml);
  let origin = '';
  try {
    origin = new URL(detailUrl).origin;
  } catch {
    return [];
  }
  const selectors = [
    '.module-play-list-link',
    '.hl-plays-list a',
    '.anthology-list-play a',
    '.stui-content__playlist a',
    '.myui-content__list a',
    '.fed-play-item a',
    '.episodios a',
    'a[href*="/vodplay/"]',
    'a[href*="/vod/play/"]',
    'a[href*="/player/"]',
    'a[href*="/play/"]',
  ];
  const found = new Set<string>();
  for (const sel of selectors) {
    $(sel).each((_, el) => {
      if (found.size >= 3) return;
      const href = ($(el).attr('href') || '').trim();
      if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
      const resolved = normalizeSafeUrl(href, detailUrl);
      if (resolved && resolved.startsWith(origin) && resolved !== detailUrl) {
        found.add(resolved);
      }
    });
    if (found.size > 0) break;
  }
  return Array.from(found);
}

/**
 * Resolves and byte-verifies playable streams for a specific video detail page across all
 * discovered dynamic servers, embeds, encrypted payloads, and optional headless browser fallback.
 */
export async function verifyPlayableStreamsForDetailPage(
  site: ExtractedSiteProfile,
  detailUrl: string,
  baseFetcher: VerifierFetcher,
  options?: {
    testedTitle?: string;
    customCookie?: string;
    customReferer?: string;
    customUserAgent?: string;
    onBrowserSniffFallback?: (url: string) => Promise<BrowserSniffResult>;
    onWarmAdblockSession?: (url: string) => Promise<{ warmed: boolean; cookies?: string; userAgent?: string }>;
    forceBrowserSniff?: boolean;
    maxRoutesToVerify?: number;
  }
): Promise<{ verification: PlaybackVerificationSummary; logs: string[] }> {
  const verifyStartedAt = Date.now();
  const logs: string[] = [];
  const maxRoutes = options?.maxRoutesToVerify ?? 6;
  const session = createCookieSession(baseFetcher, {
    customCookie: [stripEphemeralAntiBotCookies(site.searchConfig?.autoCookie), options?.customCookie]
      .filter(Boolean)
      .join('; '),
    customUserAgent: options?.customUserAgent,
  });

  let effectiveDetailUrl = detailUrl;
  let detailOrigin = (() => {
    try {
      return new URL(detailUrl).origin;
    } catch {
      return site.mainUrl;
    }
  })();

  const candidates: Array<{
    serverLabel: string;
    embedUrl?: string;
    streamUrl: string;
    streamType?: 'hls' | 'mp4' | 'dash';
    decryptionChain: string[];
    headers: CapturedStreamHeaders;
    keys?: CapturedDecryptKeys;
    source: 'http-decrypt' | 'browser-sniff';
  }> = [];

  const seenStreamUrls = new Set<string>();
  const discoveredMethods = new Set<string>();
  let discoveredDynamicPlayer: DynamicPlayerConfig | undefined = site.dynamicPlayer
    ? { ...site.dynamicPlayer }
    : undefined;
  let capturedTitle = isGenericOrLanguageTitle(options?.testedTitle)
    ? undefined
    : options?.testedTitle?.trim();
  let capturedMetadata: VideoDetailMetadata | undefined;
  let capturedSeriesCatalog: SeriesCatalog | undefined;

  let learnedScriptUrls: string[] = [];
  let scriptCacheStatus: PlaybackVerificationSummary['scriptCacheStatus'];
  let dynamicSourceMode: 'inline' | 'script' | 'fallback' | undefined = site.dynamicPlayer?.sourceMode;
  let challengeExpired = false;
  let adblockBlocked = false;
  let dynAuthBlocked403Count = 0;

  // Pipelined verification & early-exit state (overlaps segment checks with ongoing discovery)
  const verifiedRoutes: VerifiedStreamRoute[] = [];
  const verifiedRouteUrls = new Set<string>();
  const skippedVerifyCandidates: Array<(typeof candidates)[number]> = [];
  const inFlightVerifyPromises: Array<Promise<void>> = [];
  let startedVerifyCount = 0;
  let stopDiscovery = false;
  let earlyExitTriggered = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveEarlyExit!: () => void;
  const earlyExitSignal = new Promise<void>((resolve) => {
    resolveEarlyExit = resolve;
  });

  const triggerEarlyExit = () => {
    if (earlyExitTriggered) return;
    earlyExitTriggered = true;
    stopDiscovery = true;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
    resolveEarlyExit();
  };

  const masterDeadlineTimer = setTimeout(triggerEarlyExit, VERIFY_MASTER_DEADLINE_MS);

  const scheduleGraceExit = () => {
    stopDiscovery = true;
    if (earlyExitTriggered || graceTimer) return;
    graceTimer = setTimeout(triggerEarlyExit, PIPELINE_EARLY_EXIT_GRACE_MS);
  };

  const awaitOrEarlyExit = async <T,>(promise: Promise<T>): Promise<T | undefined> => {
    if (earlyExitTriggered) return undefined;
    return Promise.race([promise, earlyExitSignal.then(() => undefined)]);
  };

  const startPipelineVerify = (cand: (typeof candidates)[number]) => {
    if (options?.forceBrowserSniff) return;
    if (earlyExitTriggered) return;
    if (isLikelyAdOrPreviewStreamUrl(cand.streamUrl) || startedVerifyCount >= maxRoutes) {
      skippedVerifyCandidates.push(cand);
      return;
    }
    startedVerifyCount += 1;
    const p = verifyStreamPlayability(cand, session.request)
      .then((res) => {
        if (verifiedRouteUrls.has(res.streamUrl)) return;
        verifiedRouteUrls.add(res.streamUrl);
        verifiedRoutes.push(res);
        // Only short-circuit remaining discovery when a CLEAN (non-disguised .txt/BMP) full-length route passes
        if (res.playable && !res.isAdSuspect && !res.isShortClip && !isDisguisedStreamRoute(res)) {
          scheduleGraceExit();
        }
      })
      .catch(() => {
        // ignore individual probe failure
      });
    inFlightVerifyPromises.push(p);
  };

  const pushCandidate = (cand: (typeof candidates)[number]) => {
    const cleanUrl = cand.streamUrl.trim();
    if (!/^https?:\/\//i.test(cleanUrl) || seenStreamUrls.has(cleanUrl)) return;
    seenStreamUrls.add(cleanUrl);
    for (const m of cand.decryptionChain) discoveredMethods.add(m);
    const normalizedCand = { ...cand, streamUrl: cleanUrl };
    candidates.push(normalizedCand);
    startPipelineVerify(normalizedCand);
  };

  // Helper to inspect an embed page or direct stream URL
  const inspectEmbedAndCollect = async (
    embedUrl: string,
    refererUrl: string,
    serverLabel: string,
    baseChain: string[],
    keys?: CapturedDecryptKeys
  ) => {
    if (isHlsUrl(embedUrl) || /\.(?:mp4|mpd)(?:\?|$)/i.test(embedUrl)) {
      pushCandidate({
        serverLabel,
        embedUrl,
        streamUrl: embedUrl,
        decryptionChain: [...baseChain, '直链地址'],
        headers: {
          referer: refererUrl,
          origin: (() => {
            try {
              return new URL(refererUrl).origin;
            } catch {
              return undefined;
            }
          })(),
          userAgent: session.ua,
          cookie: session.getCookieFor(embedUrl),
        },
        keys,
        source: 'http-decrypt',
      });
      return;
    }

    try {
      const eRes = await session.request(embedUrl, {
        timeoutMs: 3000,
        headers: { Referer: refererUrl },
      });
      const embedOrigin = new URL(embedUrl).origin;
      const eHtml = eRes.text || '';

      // 1) Try embed data-api (e.g. f4scdn /api/...) with automatic &ab=0 anti-adblock bypass
      const dataApiMatch = eHtml.match(/data-api=["'](\/api\/[^"']+)["']/i);
      if (dataApiMatch?.[1]) {
        const apiPath = dataApiMatch[1];
        const refQs = encodeURIComponent(refererUrl);
        const sep = apiPath.includes('?') ? '&' : '?';
        const tryApi = async (qs: string) =>
          session.request(`${embedOrigin}${apiPath}${sep}${qs}`, {
            timeoutMs: 3000,
            acceptJson: true,
            headers: {
              Referer: embedUrl,
              Origin: embedOrigin,
              Accept: 'application/json',
            },
          });

        let apiRes: VerifierFetchResponse | null = null;
        let usedAbZero = Boolean(discoveredDynamicPlayer?.embedNeedsAbZero) || apiPath.includes('/api/play/');
        if (usedAbZero) {
          apiRes = await tryApi(`r=${refQs}&ab=0`).catch(() => null);
        } else {
          apiRes = await tryApi(`r=${refQs}`).catch(() => null);
          if (!apiRes || apiRes.status === 403 || /"adblock"\s*:\s*true/i.test(apiRes.text || '')) {
            apiRes = await tryApi(`r=${refQs}&ab=0`).catch(() => null);
            if (apiRes && apiRes.status >= 200 && apiRes.status < 300) {
              usedAbZero = true;
            }
          }
        }
        if (apiRes?.text?.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(apiRes.text.trim()) as {
              src?: string;
              url?: string;
              type?: string;
            };
            const chain = [...baseChain, usedAbZero ? 'embed data-api (ab=0)' : 'embed data-api'];
            if (parsed.src && /^https?:\/\//i.test(parsed.src)) {
              pushCandidate({
                serverLabel: `${serverLabel} HLS-API`,
                embedUrl,
                streamUrl: parsed.src,
                streamType: parsed.type === 'mp4' ? 'mp4' : 'hls',
                decryptionChain: chain,
                headers: {
                  referer: embedUrl,
                  origin: embedOrigin,
                  userAgent: session.ua,
                  cookie: session.getCookieFor(parsed.src),
                },
                keys,
                source: 'http-decrypt',
              });
            }
            // Only add relative proxy url if direct `src` wasn't returned
            if (!parsed.src && parsed.url) {
              const proxyAbs = normalizeSafeUrl(parsed.url, embedOrigin);
              if (proxyAbs) {
                pushCandidate({
                  serverLabel: `${serverLabel} HLS-Proxy`,
                  embedUrl,
                  streamUrl: proxyAbs,
                  streamType: parsed.type === 'mp4' ? 'mp4' : 'hls',
                  decryptionChain: chain,
                  headers: {
                    referer: embedUrl,
                    origin: embedOrigin,
                    userAgent: session.ua,
                    cookie: session.getCookieFor(proxyAbs),
                  },
                  keys,
                  source: 'http-decrypt',
                });
              }
            }
          } catch {
            // ignore JSON parse error
          }
        }
      }

      // 1b) Try POST /api/stream JSON API (e.g. abjav.xyz / Servervidara `/e/{filecode}`, including MIRROR fallback)
      if (/\/api\/stream\b/i.test(eHtml)) {
        const fcFromHtml = eHtml.match(/filecode['"]?\s*[:=]\s*['"]([A-Za-z0-9_-]{6,})['"]/i)?.[1];
        const fcFromUrl = new URL(embedUrl).pathname.match(/\/e\/([A-Za-z0-9_-]{6,})/i)?.[1];
        const filecode = fcFromHtml || fcFromUrl;
        const mirrorUrl = eHtml.match(/(?:window\.)?(?:MIRROR|mirror_url)\s*=\s*['"](https?:\/\/[^'"]+)['"]/i)?.[1];
        const apiOrigins = [embedOrigin];
        if (mirrorUrl) {
          try {
            const mo = new URL(mirrorUrl).origin;
            if (mo && !apiOrigins.includes(mo)) apiOrigins.push(mo);
          } catch {
            // ignore invalid mirror URL
          }
        }
        if (filecode) {
          try {
            const winningApi = await Promise.any(
              apiOrigins.map(async (apiOrigin) => {
                const streamApiRes = await session.request(`${apiOrigin}/api/stream`, {
                  method: 'POST',
                  jsonBody: {
                    filecode,
                    device: 'desktop',
                    codecs: ['h264', 'hevc', 'av1'],
                  },
                  timeoutMs: 4000,
                  acceptJson: true,
                  headers: {
                    Referer: apiOrigin === embedOrigin ? embedUrl : `${apiOrigin}/e/${filecode}`,
                    Origin: apiOrigin,
                    Accept: 'application/json',
                  },
                });
                if (streamApiRes.text?.trim().startsWith('{')) {
                  const sJson = JSON.parse(streamApiRes.text.trim()) as Record<string, unknown>;
                  const urls: string[] = [];
                  for (const k of ['streaming_url', 'src', 'url', 'hls', 'm3u8', 'file']) {
                    const v = sJson[k];
                    if (typeof v === 'string' && /^https?:\/\//i.test(v)) {
                      urls.push(v);
                    }
                  }
                  if (urls.length > 0) {
                    return { apiOrigin, urls };
                  }
                }
                throw new Error('no-stream-url');
              })
            );
            for (const v of winningApi.urls) {
              pushCandidate({
                serverLabel: `${serverLabel} POST /api/stream`,
                embedUrl,
                streamUrl: v,
                decryptionChain: [...baseChain, 'POST /api/stream'],
                headers: {
                  referer: `${winningApi.apiOrigin}/`,
                  origin: winningApi.apiOrigin,
                  userAgent: session.ua,
                  cookie: session.getCookieFor(v),
                },
                keys,
                source: 'http-decrypt',
              });
            }
          } catch {
            // continue to static decryptors
          }
        }
      }

      // 2) Run full static/Packer/StreamTape/atob/fromCharCode/CryptoJS.AES decryptor on embed HTML
      const embedAuto = await autoDecryptPlayerPayloadAsync(eHtml, { baseUrl: embedUrl });
      if (embedAuto.streamUrls.length > 0) {
        for (const sUrl of embedAuto.streamUrls.slice(0, 3)) {
          pushCandidate({
            serverLabel,
            embedUrl,
            streamUrl: sUrl,
            decryptionChain: [...baseChain, ...embedAuto.methodsUsed],
            headers: {
              referer: `${embedOrigin}/`,
              origin: embedOrigin,
              userAgent: session.ua,
              cookie: session.getCookieFor(sUrl),
            },
            keys,
            source: 'http-decrypt',
          });
        }
      } else if (embedAuto.iframeUrls.length > 0) {
        // Check 1 level deeper nested iframe
        const nested = embedAuto.iframeUrls[0];
        if (nested && nested !== embedUrl) {
          await inspectEmbedAndCollect(
            nested,
            embedUrl,
            `${serverLabel} 嵌套页`,
            [...baseChain, ...embedAuto.methodsUsed],
            keys
          );
        }
      }
    } catch (err) {
      logs.push(
        `嵌入页 ${serverLabel} (${embedUrl}) 解析异常：${err instanceof Error ? err.message : '请求失败'}`
      );
    }
  };

  // Step 1: Fetch detail page (unless proxy.php?action=detail JSON API)
  let detailHtml = '';
  if (/proxy\.php\?action=detail/i.test(detailUrl)) {
    try {
      const proxyRes = await session.request(detailUrl, {
        timeoutMs: 10000,
        acceptJson: true,
        headers: { Referer: `${site.mainUrl}/` },
      });
      if (proxyRes.text.trim().startsWith('{')) {
        const j = JSON.parse(proxyRes.text.trim()) as {
          details?: Array<{
            name?: string;
            episodes?: Array<{ name?: string; episodes?: Array<{ name?: string; url?: string }> }>;
          }>;
        };
        const item = j.details?.[0];
        if (item?.name && !capturedTitle) capturedTitle = item.name;
        const proxySeries = extractSeriesCatalogFromProxyDetails(item?.episodes, detailUrl);
        if (proxySeries) {
          capturedSeriesCatalog = proxySeries;
          logs.push(
            `已识别剧集结构：${proxySeries.sourceCount} 条线路 · 最多 ${proxySeries.totalEpisodes} 集`
          );
        }
        for (const grp of item?.episodes || []) {
          for (const ep of grp.episodes || []) {
            if (ep.url && /^https?:\/\//i.test(ep.url) && isHlsUrl(ep.url)) {
              pushCandidate({
                serverLabel: grp.name || ep.name || 'Proxy线路',
                streamUrl: ep.url,
                decryptionChain: ['proxy-api 直连'],
                headers: { userAgent: session.ua },
                source: 'http-decrypt',
              });
              break;
            }
          }
        }
      }
    } catch (err) {
      logs.push(`Proxy 详情 API 请求失败：${err instanceof Error ? err.message : '失败'}`);
    }
  } else if (!options?.forceBrowserSniff) {
    try {
      let detRes = await session.request(effectiveDetailUrl, {
        timeoutMs: 5000,
        headers: { Referer: options?.customReferer || `${site.mainUrl}/` },
      });
      // Track HTTP redirects (301/302) so relative assets & Referer match the real sharded/locale path
      if (
        detRes.status >= 200 &&
        detRes.status < 400 &&
        detRes.finalUrl &&
        detRes.finalUrl !== effectiveDetailUrl
      ) {
        effectiveDetailUrl = detRes.finalUrl;
        try {
          detailOrigin = new URL(effectiveDetailUrl).origin;
        } catch {
          // ignore
        }
      }
      // Smart 404/410 recovery (e.g. sextb.net `/v/sdmm-248-rm` -> `/sdmm-248-rm`,
      // or missav.ws sharded paths `/en/club-176` -> `/dm43/en/club-176`)
      if (detRes.status === 404 || detRes.status === 410) {
        const originalStatus = detRes.status;
        let recovered = false;
        const altUrls = buildAlternateDetailUrls(effectiveDetailUrl);
        if (altUrls.length > 0) {
          try {
            const winner = await Promise.any(
              altUrls.map(async (altUrl) => {
                const altRes = await session.request(altUrl, {
                  timeoutMs: 3000,
                  headers: { Referer: options?.customReferer || `${site.mainUrl}/` },
                });
                if (altRes.status >= 200 && altRes.status < 400 && (altRes.text || '').length > 500) {
                  return { altUrl, altRes };
                }
                throw new Error('alt-miss');
              })
            );
            logs.push(
              `原详情页返回 HTTP ${originalStatus}，已自动修正路径（并发探测） → ${winner.altRes.finalUrl || winner.altUrl} (${winner.altRes.status})`
            );
            effectiveDetailUrl = winner.altRes.finalUrl || winner.altUrl;
            try {
              detailOrigin = new URL(effectiveDetailUrl).origin;
            } catch {
              // ignore
            }
            detRes = winner.altRes;
            recovered = true;
          } catch {
            // none of the alternate paths succeeded
          }
        }

        // Universal search-based recovery for sites with dynamic shard/directory prefixes
        if (!recovered && site.searchUrlTemplate) {
          const recoveryQuery = extractRecoveryQueryFromDetailUrl(
            effectiveDetailUrl,
            options?.testedTitle || capturedTitle
          );
          if (recoveryQuery) {
            try {
              const recoverySearchUrl = buildEncodedSearchUrl(
                site.searchUrlTemplate,
                recoveryQuery,
                site.mainUrl
              );
              const searchRes = await session.request(recoverySearchUrl, {
                timeoutMs: 5000,
                headers: { Referer: `${site.mainUrl}/` },
              });
              if (searchRes.status >= 200 && searchRes.status < 400 && (searchRes.text || '').trim().length > 20) {
                const parsed = parseSearchResponse(
                  searchRes.text,
                  searchRes.finalUrl || recoverySearchUrl,
                  site.mainUrl,
                  recoveryQuery,
                  site.selectors,
                  site.searchConfig?.detailUrlPattern
                );
                const candidate = parsed.items.find(
                  (it) =>
                    it.url &&
                    it.url !== effectiveDetailUrl &&
                    (urlMatchesDetailQuery(it.url, recoveryQuery) ||
                      matchesSearchQuery(it.title, recoveryQuery))
                );
                if (candidate?.url) {
                  const recRes = await session.request(candidate.url, {
                    timeoutMs: 5000,
                    headers: { Referer: recoverySearchUrl },
                  });
                  if (recRes.status >= 200 && recRes.status < 400 && (recRes.text || '').length > 200) {
                    const resolvedUrl = recRes.finalUrl || candidate.url;
                    logs.push(
                      `原详情页返回 HTTP ${originalStatus}，已通过站内搜索定位真实路径 → ${resolvedUrl} (${recRes.status})`
                    );
                    effectiveDetailUrl = resolvedUrl;
                    try {
                      detailOrigin = new URL(effectiveDetailUrl).origin;
                    } catch {
                      // ignore
                    }
                    detRes = recRes;
                  }
                }
              }
            } catch {
              // search recovery is best-effort
            }
          }
        }
      }
      detailHtml = detRes.text || '';
      logs.push(`已获取详情页 (${detRes.status})，长度 ${detailHtml.length} 字符`);
      if (detRes.status === 403 || detRes.status === 503 || isAntiBotChallengeHtml(detailHtml)) {
        challengeExpired = true;
        logs.push(
          `检测到 Cloudflare / 人机验证挑战 (HTTP ${detRes.status})，请先在内置浏览器打开该页面完成验证，自动同步会话 Cookie + UA 或直接播放以捕获流地址`
        );
      }

      const $det = cheerio.load(detailHtml);
      if (detRes.status >= 200 && detRes.status < 400) {
        if (!capturedTitle || isGenericOrLanguageTitle(capturedTitle)) {
          const titleCandidates = [
            $det('h1').first().text().trim(),
            $det('meta[property="og:title"]').attr('content')?.trim() || '',
            $det('title').first().text().trim(),
          ].filter((t) => Boolean(t));
          capturedTitle =
            titleCandidates.find((t) => !isGenericOrLanguageTitle(t)) ||
            titleCandidates[0] ||
            capturedTitle;
        }
        capturedMetadata = extractVideoDetailMetadata($det, effectiveDetailUrl, capturedTitle);
        if ((!capturedTitle || isGenericOrLanguageTitle(capturedTitle)) && capturedMetadata?.code) {
          capturedTitle = capturedMetadata.code;
        }
        const htmlSeries = extractSeriesCatalogFromHtml(detailHtml, effectiveDetailUrl);
        if (htmlSeries) {
          capturedSeriesCatalog = htmlSeries;
          logs.push(
            `已识别剧集模板 (${htmlSeries.template})：${htmlSeries.sourceCount} 条线路 · 最多 ${htmlSeries.totalEpisodes} 集`
          );
        }
      }

      // Helper: collect candidate same-origin non-vendor script URLs (broad default: up to 8)
      const collectCandidateScriptUrls = (): string[] => {
        const urls: string[] = [];
        $det('script[src]').each((_, el) => {
          if (urls.length >= BROAD_SCRIPT_SCAN_LIMIT) return;
          const src = ($det(el).attr('src') || '').trim();
          if (!src) return;
          if (
            /(?:jquery|bootstrap|owl|magnific|photoswipe|scrollbar|plyr|swiper|slick|popper|fontawesome|gtag|analytics|adsbygoogle|cloudflare|turnstile|recaptcha|hcaptcha|lz-string|crypto-js|hls(?:\.min)?\.js)/i.test(
              src
            )
          ) {
            return;
          }
          const abs = normalizeSafeUrl(src, effectiveDetailUrl);
          if (abs && abs.startsWith(detailOrigin) && !urls.includes(abs)) {
            urls.push(abs);
          }
        });
        return urls;
      };

      const fetchScriptText = async (sUrl: string): Promise<string> => {
        const cached = getCachedScript(sUrl);
        if (cached !== undefined) return cached;
        const inFlight = inFlightScriptFetches.get(sUrl);
        if (inFlight) return inFlight;
        const reqPromise = (async () => {
          try {
            const sRes = await session.request(sUrl, {
              timeoutMs: 3200,
              headers: { Referer: effectiveDetailUrl },
            });
            if (sRes.text && sRes.text.length < 400_000) {
              setCachedScript(sUrl, sRes.text);
              return sRes.text;
            }
          } catch {
            // ignore single script failure
          } finally {
            inFlightScriptFetches.delete(sUrl);
          }
          return '';
        })();
        inFlightScriptFetches.set(sUrl, reqPromise);
        return reqPromise;
      };

      // Race broad script scan: resolve IMMEDIATELY once any single script yields a dynamic player config
      const scanScriptsWithRace = async (): Promise<{
        config?: DynamicPlayerConfig;
        winningUrls: string[];
        combinedText: string;
        scannedCount: number;
      }> => {
        const urls = collectCandidateScriptUrls();
        if (urls.length === 0) {
          return { config: undefined, winningUrls: [], combinedText: '', scannedCount: 0 };
        }
        const textsByUrl = new Map<string, string>();
        let resolved = false;

        return new Promise((resolve) => {
          let remaining = urls.length;
          let scanTimer: ReturnType<typeof setTimeout> | undefined;
          const settleAll = () => {
            if (resolved) return;
            resolved = true;
            if (scanTimer) {
              clearTimeout(scanTimer);
              scanTimer = undefined;
            }
            const combinedText = urls
              .map((u) => textsByUrl.get(u) || '')
              .filter(Boolean)
              .join('\n');
            const combinedConfig = detectDynamicPlayerConfig(detailHtml, combinedText);
            let winningUrls: string[] = [];
            if (combinedConfig) {
              const needles = [
                combinedConfig.endpoint,
                combinedConfig.tokenVar,
                combinedConfig.keyVar,
              ].filter((s): s is string => Boolean(s && s.length >= 2));
              winningUrls = urls.filter((u) => {
                const t = textsByUrl.get(u) || '';
                return t && needles.some((n) => t.includes(n));
              });
              if (winningUrls.length === 0) {
                winningUrls = urls.filter((u) => Boolean(textsByUrl.get(u)));
              }
            }
            resolve({
              config: combinedConfig,
              winningUrls,
              combinedText,
              scannedCount: urls.length,
            });
          };

          scanTimer = setTimeout(settleAll, 5000);

          urls.forEach((sUrl) => {
            fetchScriptText(sUrl)
              .then((txt) => {
                if (txt) textsByUrl.set(sUrl, txt);
                if (resolved || !txt) return;
                const hit = detectDynamicPlayerConfig(detailHtml, txt);
                if (hit) {
                  resolved = true;
                  if (scanTimer) {
                    clearTimeout(scanTimer);
                    scanTimer = undefined;
                  }
                  const gatheredText = urls
                    .map((u) => textsByUrl.get(u) || '')
                    .filter(Boolean)
                    .join('\n');
                  resolve({
                    config: hit,
                    winningUrls: [sUrl],
                    combinedText: gatheredText || txt,
                    scannedCount: urls.length,
                  });
                }
              })
              .catch(() => {
                // ignore
              })
              .finally(() => {
                remaining -= 1;
                if (remaining <= 0) settleAll();
              });
          });
        });
      };

      const buildFallbackDynConfig = (): DynamicPlayerConfig | undefined => {
        const hasFallbackButtons =
          $det(
            '.switch-source[data-source], .btn-player, .episode-item[data-id], .server-item[data-id], button[data-source], a[data-source], [data-film][data-ep], [data-episode][data-source]'
          ).length > 0;
        if (!hasFallbackButtons) return undefined;
        const hasDataSource = $det('[data-source]').length > 0;
        const hasDataFilm = $det('[data-film]').length > 0;
        const hasDataMovie = $det('[data-movie]').length > 0;
        const hasDataVideo = $det('[data-video]').length > 0;
        const filmIdAttr = hasDataSource
          ? 'data-source'
          : hasDataFilm
            ? 'data-film'
            : hasDataMovie
              ? 'data-movie'
              : hasDataVideo
                ? 'data-video'
                : 'data-id';
        const episodeAttr =
          $det('[data-episode]').length > 0
            ? 'data-episode'
            : $det('[data-ep]').length > 0
              ? 'data-ep'
              : 'data-id';
        return {
          endpoint: '/ajax/player',
          method: 'POST',
          filmIdParam: 'filmId',
          episodeParam: 'episode',
          filmIdAttr,
          episodeAttr,
          tokenVar: '__pt',
          tokenParam: 'pt',
          keyVar: '__pk',
          encField: 'player_enc',
          nextTokenField: 'next_pt',
          nextKeyField: 'next_pk',
          encryption: 'base64-xor',
          serverButtonSelector:
            '.switch-source[data-source], .btn-player, .episode-item[data-id], .server-item[data-id], button[data-source], a[data-source], [data-film][data-ep], [data-episode][data-source]',
        };
      };

      const extractDynamicJsonFields = (
        root: Record<string, unknown>,
        preferredEnc?: string,
        preferredNextToken?: string,
        preferredNextKey?: string
      ): {
        encRaw: string;
        matchedKey?: string;
        nextToken?: string;
        nextKey?: string;
        isExplicitError: boolean;
        isAdblockError: boolean;
        diag: string;
      } => {
        const encKeys = Array.from(
          new Set(
            [
              preferredEnc || '',
              'player_enc',
              'embed_enc',
              'iframe_enc',
              'player_html',
              'embed_html',
              'player_url',
              'embed_url',
              'iframe_url',
              'player',
              'embed',
              'iframe',
              'html',
              'url',
              'src',
              'link',
              'video',
              'source',
              'enc',
              'content',
              'payload',
              'body',
              'data',
              'result',
              'response',
              'code',
            ].filter(Boolean)
          )
        );
        const tokenKeys = Array.from(
          new Set([preferredNextToken || '', 'next_pt', 'nextPt', 'next_token', 'nextToken', 'pt'].filter(Boolean))
        );
        const keyKeys = Array.from(
          new Set([preferredNextKey || '', 'next_pk', 'nextPk', 'next_key', 'nextKey', 'pk'].filter(Boolean))
        );

        const isLikelyPlayerString = (raw: string): boolean => {
          const s = raw.trim();
          if (s.length < 6) return false;
          if (/^(?:ok|true|false|error|success|fail|failed|invalid|denied|not\s*found|e?_?adblock|\d+)$/i.test(s)) {
            return false;
          }
          return true;
        };

        const containers: Record<string, unknown>[] = [root];
        for (const nestedKey of ['data', 'result', 'response', 'payload', 'player']) {
          const nested = root[nestedKey];
          if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
            containers.push(nested as Record<string, unknown>);
          }
        }

        let nextToken: string | undefined;
        let nextKey: string | undefined;
        for (const obj of containers) {
          if (!nextToken) {
            for (const k of tokenKeys) {
              const v = obj[k];
              if (typeof v === 'string' && v.trim()) {
                nextToken = v.trim();
                break;
              }
            }
          }
          if (!nextKey) {
            for (const k of keyKeys) {
              const v = obj[k];
              if (typeof v === 'string' && v.trim()) {
                nextKey = v.trim();
                break;
              }
            }
          }
        }

        let encRaw = '';
        let matchedKey: string | undefined;
        for (const obj of containers) {
          for (const k of encKeys) {
            const v = obj[k];
            if (typeof v === 'string' && isLikelyPlayerString(v)) {
              encRaw = v.trim();
              matchedKey = k;
              break;
            }
          }
          if (encRaw) break;
        }

        const statusVal = root['status'] ?? root['ok'] ?? root['success'];
        const codeVal = root['code'];
        const msgVal = root['msg'] ?? root['message'] ?? root['error'] ?? root['reason'];
        const codeStr = typeof codeVal === 'string' || typeof codeVal === 'number' ? String(codeVal).trim() : '';
        const msgStr = typeof msgVal === 'string' ? msgVal.trim() : '';
        const isAdblockError = isAdblockErrorPayload('', {
          code: codeVal,
          msg: msgVal,
          adblock: root['adblock'],
        });
        const isExplicitError =
          isAdblockError ||
          statusVal === false ||
          statusVal === 0 ||
          statusVal === '0' ||
          statusVal === 'error' ||
          statusVal === 'fail' ||
          (typeof root['error'] === 'string' && root['error'].trim().length > 0);
        const keysPreview = Object.keys(root).slice(0, 8).join(',');
        const codeSnippet = codeStr ? `, code="${codeStr.slice(0, 32)}"` : '';
        const msgSnippet = msgStr
          ? `, msg="${msgStr.replace(/\s+/g, ' ').slice(0, 80)}"`
          : '';
        const statusSnippet = statusVal !== undefined ? `, status=${String(statusVal).slice(0, 16)}` : '';
        return {
          encRaw,
          matchedKey,
          nextToken,
          nextKey,
          isExplicitError,
          isAdblockError,
          diag: `keys=[${keysPreview}]${statusSnippet}${codeSnippet}${msgSnippet}`,
        };
      };

      const runDynamicConfigProbe = async (
        activeDynConfig: DynamicPlayerConfig,
        scriptsText: string,
        isFallbackDynProbe: boolean
      ): Promise<{ yieldedMedia: boolean; resolvedConfig?: DynamicPlayerConfig }> => {
        let dynProbeYieldedMedia = false;
        const filmAttr = activeDynConfig.filmIdAttr || 'data-source';
        const epAttr = activeDynConfig.episodeAttr || 'data-id';
        const tokenVarName = activeDynConfig.tokenVar || '__pt';
        const keyVarName = activeDynConfig.keyVar || '__pk';

        let csrfMetaToken = (
          $det('meta[name="csrf-token"]').attr('content') ||
          $det('meta[name="x-csrf-token"]').attr('content') ||
          ''
        ).trim();
        const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const findVarValue = (source: string, name: string, fallbackRe: RegExp): string =>
          source.match(
            new RegExp(`(?:window\\.|var\\s+|let\\s+|const\\s+)${escapeRe(name)}\\s*=\\s*["']([^"']+)["']`)
          )?.[1] ||
          source.match(fallbackRe)?.[1] ||
          '';
        const tokenFallbackRe = /(?:window\.|var\s+|let\s+|const\s+)(?:__pt|_pt|__token|__player_token)\s*=\s*["']([^"']+)["']/;
        const keyFallbackRe = /(?:window\.|var\s+|let\s+|const\s+)(?:__pk|_pk|__key|__player_key)\s*=\s*["']([^"']+)["']/;
        const readTokensFromHtml = (html: string, $doc: cheerio.CheerioAPI) => ({
          token:
            findVarValue(html, tokenVarName, tokenFallbackRe) ||
            findVarValue(scriptsText, tokenVarName, tokenFallbackRe) ||
            html.match(/window\[["'](?:__pt|_pt|__token)["']\]\s*=\s*["']([^"']+)["']/)?.[1] ||
            $doc('[data-pt]').first().attr('data-pt')?.trim() ||
            $doc('[data-token]').first().attr('data-token')?.trim() ||
            '',
          key:
            findVarValue(html, keyVarName, keyFallbackRe) ||
            findVarValue(scriptsText, keyVarName, keyFallbackRe) ||
            html.match(/window\[["'](?:__pk|_pk|__key)["']\]\s*=\s*["']([^"']+)["']/)?.[1] ||
            $doc('[data-pk]').first().attr('data-pk')?.trim() ||
            $doc('[data-key]').first().attr('data-key')?.trim() ||
            '',
          csrf: (
            $doc('meta[name="csrf-token"]').attr('content') ||
            $doc('meta[name="x-csrf-token"]').attr('content') ||
            ''
          ).trim(),
        });
        const initialTokens = readTokensFromHtml(detailHtml, $det);
        let activeToken = initialTokens.token;
        let activeKey = initialTokens.key;
        let didRefreshDetailTokens = false;

        const btnProbes: Array<{ label: string; filmId: string; epId: string }> = [];
        try {
          $det(activeDynConfig.serverButtonSelector || '.switch-source[data-source]').each((_, el) => {
            const btn = $det(el);
            if (btn.hasClass('btn-player-vip')) return;
            const filmId = (
              btn.attr(filmAttr) ||
              btn.attr('data-source') ||
              btn.attr('data-film') ||
              btn.attr('data-movie') ||
              btn.attr('data-video') ||
              ''
            ).trim();
            const epId = (
              btn.attr(epAttr) ||
              btn.attr('data-episode') ||
              btn.attr('data-ep') ||
              btn.attr('data-id') ||
              '0'
            ).trim();
            const label = btn.text().replace(/\s+/g, ' ').trim() || `线路${btnProbes.length + 1}`;
            if (filmId && epId && !epId.startsWith('-')) {
              if (!btnProbes.some((b) => b.filmId === filmId && b.epId === epId)) {
                btnProbes.push({ label, filmId, epId });
              }
            }
          });
        } catch {
          // ignore selector errors
        }

        if (btnProbes.length === 0) {
          const filmMatch = detailHtml.match(new RegExp(`${filmAttr}=["']([^"'\\s]+)["']`, 'i'));
          if (filmMatch?.[1]) {
            btnProbes.push({ label: '默认线路', filmId: filmMatch[1], epId: '0' });
          }
        }

        if (btnProbes.length > 0 && !isFallbackDynProbe) {
          logs.push(`检测到动态接口 ${activeDynConfig.endpoint}，发现 ${btnProbes.length} 条候选按钮`);
        }

        // Prioritize clean FL/ST routes ahead of F4
        btnProbes.sort((a, b) => {
          const score = (lbl: string) => {
            const low = lbl.toLowerCase();
            if (low === 'fl') return 0;
            if (low === 'st') return 1;
            if (low === 'f4') return 3;
            return 2;
          };
          return score(a.label) - score(b.label);
        });

        // Sniff extra static/window POST params declared around the endpoint in scriptsText (e.g. ab: 0, v: 2, etc.)
        const extraScriptParams: Record<string, string> = {};
        const scriptParamKeys: string[] = [];
        const reservedParamKeys = new Set(
          [
            activeDynConfig.episodeParam || 'episode',
            activeDynConfig.filmIdParam || 'filmId',
            activeDynConfig.tokenParam || 'pt',
            'id',
            'source',
          ].map((k) => k.toLowerCase())
        );
        const combinedScriptSrc = `${scriptsText}\n${detailHtml}`;
        if (activeDynConfig.endpoint) {
          const epEsc = escapeRe(activeDynConfig.endpoint);
          const epBlockMatch = combinedScriptSrc.match(
            new RegExp(`${epEsc}['"][\\s\\S]{0,600}`, 'i')
          );
          if (epBlockMatch?.[0]) {
            const block = epBlockMatch[0];
            const objMatch =
              block.match(/data\s*:\s*\{([^{}]{1,400})\}/i) ||
              block.match(/\.\s*post\s*\([^,]+,\s*\{([^{}]{1,400})\}/i);
            const objBody = objMatch?.[1] || '';
            if (objBody) {
              const kvRe = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(?:'([^']*)'|"([^"]*)"|(\d+(?:\.\d+)?)|(true|false)|window\.([a-zA-Z_][a-zA-Z0-9_]*)|([a-zA-Z_$][a-zA-Z0-9_$.]*))/g;
              let m: RegExpExecArray | null;
              while ((m = kvRe.exec(objBody)) !== null) {
                const k = m[1];
                if (!k) continue;
                if (!scriptParamKeys.includes(k)) scriptParamKeys.push(k);
                if (reservedParamKeys.has(k.toLowerCase())) continue;
                if (m[2] !== undefined || m[3] !== undefined) {
                  extraScriptParams[k] = m[2] ?? m[3] ?? '';
                } else if (m[4] !== undefined) {
                  extraScriptParams[k] = m[4];
                } else if (m[5] !== undefined) {
                  extraScriptParams[k] = m[5] === 'true' ? '1' : '0';
                } else if (m[6]) {
                  const winVal = combinedScriptSrc.match(
                    new RegExp(`window\\.${escapeRe(m[6])}\\s*=\\s*(?:["']([^"']*)["']|(\\d+))`)
                  );
                  const resolvedWinVal = winVal?.[1] ?? winVal?.[2];
                  if (resolvedWinVal !== undefined) {
                    extraScriptParams[k] = resolvedWinVal;
                  }
                }
              }
            }
          }
        }
        const scriptParamDiag = scriptParamKeys.length > 0 ? `, scriptParams=[${scriptParamKeys.slice(0, 8).join(',')}]` : '';
        const adblockSignals = extractAdblockBypassSignals(combinedScriptSrc, detailOrigin);
        const adblockBypassStages = ADBLOCK_BYPASS_PARAM_STAGES;
        let didRunAdblockSignals = false;
        let didWarmAdblockSession = false;

        const activeEmbedPromises: Array<Promise<void>> = [];
            const processDynProbeInner = async (
              probe: { label: string; filmId: string; epId: string },
              tokenSnapshot: string,
              keySnapshot: string,
              useAltParams = false,
              isTokenRefreshRetry = false,
              abBypassStage = 0,
              afterAbWarm = false
            ): Promise<void> => {
              if (stopDiscovery) return;
              try {
                const apiUrl = `${detailOrigin}${activeDynConfig.endpoint.startsWith('/') ? '' : '/'}${activeDynConfig.endpoint}`;
                const formPayload: Record<string, string> = useAltParams
                  ? {
                      id: probe.epId,
                      source: probe.filmId,
                    }
                  : {
                      ...extraScriptParams,
                      [activeDynConfig.episodeParam || 'episode']: probe.epId,
                      [activeDynConfig.filmIdParam || 'filmId']: probe.filmId,
                    };
                if (tokenSnapshot) {
                  formPayload[activeDynConfig.tokenParam || 'pt'] = tokenSnapshot;
                }
                if (abBypassStage > 0) {
                  const stageCfg = adblockBypassStages[abBypassStage - 1];
                  if (stageCfg) {
                    Object.assign(formPayload, stageCfg.extra);
                  }
                }
                const reqHeaders: Record<string, string> = {
                  Accept: 'application/json, text/javascript, */*; q=0.01',
                  Referer: effectiveDetailUrl,
                  Origin: detailOrigin,
                  'X-Requested-With': 'XMLHttpRequest',
                  'Sec-Fetch-Site': 'same-origin',
                  'Sec-Fetch-Mode': 'cors',
                  'Sec-Fetch-Dest': 'empty',
                  ...(csrfMetaToken ? { 'X-CSRF-TOKEN': csrfMetaToken } : {}),
                };
                const pRes = await session.request(apiUrl, {
                  method: activeDynConfig.method,
                  body: activeDynConfig.method === 'POST' ? formPayload : undefined,
                  timeoutMs: 3200,
                  acceptJson: true,
                  headers: reqHeaders,
                });
                const pTrim = (pRes.text || '').trim();
                if (pRes.status < 200 || pRes.status >= 400) {
                  // If HTTP 403 happened while using a page-bound token / CSRF header (or after challenge cookie refresh),
                  // re-fetch the detail page ONCE so we pick up fresh tokens matching the current session cookie.
                  if (
                    pRes.status === 403 &&
                    !didRefreshDetailTokens &&
                    !isTokenRefreshRetry &&
                    (Boolean(tokenSnapshot) || Boolean(csrfMetaToken) || Boolean(pRes.challengeRefreshed))
                  ) {
                    didRefreshDetailTokens = true;
                    try {
                      // Drop stale anti-bot cookies inside session jar before re-fetching detail page
                      const prevJar = session.jar.get(detailOrigin);
                      if (prevJar) {
                        const kept = stripEphemeralAntiBotCookies(prevJar);
                        if (kept) session.jar.set(detailOrigin, kept);
                        else session.jar.delete(detailOrigin);
                      }
                      const refRes = await session.request(effectiveDetailUrl, {
                        timeoutMs: 4500,
                        headers: { Referer: options?.customReferer || `${site.mainUrl}/` },
                      });
                      if (refRes.status >= 200 && refRes.status < 400 && (refRes.text || '').length > 200) {
                        const $ref = cheerio.load(refRes.text);
                        const refreshed = readTokensFromHtml(refRes.text, $ref);
                        const tokenChanged =
                          (refreshed.token && refreshed.token !== tokenSnapshot) ||
                          (refreshed.csrf && refreshed.csrf !== csrfMetaToken) ||
                          Boolean(pRes.challengeRefreshed);
                        if (tokenChanged) {
                          if (refreshed.token) activeToken = refreshed.token;
                          if (refreshed.key) activeKey = refreshed.key;
                          if (refreshed.csrf) csrfMetaToken = refreshed.csrf;
                          logs.push('检测到 HTTP 403，已重新拉取详情页同步最新令牌/CSRF 并重试当前线路');
                          await processDynProbeInner(
                            probe,
                            refreshed.token || tokenSnapshot,
                            refreshed.key || keySnapshot,
                            useAltParams,
                            true
                          );
                          return;
                        }
                      }
                    } catch {
                      // fall through to standard 403 reporting
                    }
                  }

                  const safeErrPreview = pTrim
                    .replace(/<[^>]+>/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 80);
                  const errDiag = `len=${pTrim.length}, pt=${tokenSnapshot ? '有' : '无'}${safeErrPreview ? `, preview="${safeErrPreview}"` : ''}`;
                  logs.push(`动态线路 [${probe.label}] 请求返回 HTTP ${pRes.status} (${errDiag})`);
                  if (pRes.status === 403) {
                    const isLikelyChallenge403 =
                      isAntiBotChallengeHtml(pTrim) ||
                      !pTrim.startsWith('{') ||
                      /\b(?:forbidden|unauthorized|expired|csrf|challenge|turnstile|captcha|access\s*denied)\b/i.test(
                        pTrim
                      );
                    if (isLikelyChallenge403) {
                      dynAuthBlocked403Count += 1;
                      if (isAntiBotChallengeHtml(pTrim) || dynAuthBlocked403Count >= 2) {
                        challengeExpired = true;
                        stopDiscovery = true;
                      }
                    }
                  }
                  return;
                }
            if (!pTrim) {
              logs.push(`动态线路 [${probe.label}] 返回空内容`);
              return;
            }

            let decrypted = '';
            let usedKey = keySnapshot;
            let matchedField = '';
            let rawEncLen = 0;
            if (pTrim.startsWith('{')) {
              const pJson = JSON.parse(pTrim) as Record<string, unknown>;
              const extracted = extractDynamicJsonFields(
                pJson,
                activeDynConfig.encField,
                activeDynConfig.nextTokenField,
                activeDynConfig.nextKeyField
              );
              if (extracted.nextToken) {
                activeToken = extracted.nextToken;
              }
              usedKey = keySnapshot || extracted.nextKey || '';
              if (extracted.nextKey) {
                activeKey = extracted.nextKey;
              }

              if (extracted.isAdblockError || isAdblockErrorPayload(pTrim)) {
                // Stage 1: pure-HTTP anti-adblock cookie flags & beacon endpoints sniffed from site JS
                if (!didRunAdblockSignals && (adblockSignals.cookies.length > 0 || adblockSignals.beaconEndpoints.length > 0)) {
                  didRunAdblockSignals = true;
                  if (adblockSignals.cookies.length > 0) {
                    const prev = session.jar.get(detailOrigin) || '';
                    session.jar.set(detailOrigin, mergeCookieStrings(prev, adblockSignals.cookies));
                  }
                  for (const beacon of adblockSignals.beaconEndpoints) {
                    try {
                      await session.request(beacon.url, {
                        method: beacon.method,
                        timeoutMs: 2600,
                        acceptJson: true,
                        headers: {
                          Referer: effectiveDetailUrl,
                          Origin: detailOrigin,
                          'X-Requested-With': 'XMLHttpRequest',
                        },
                      });
                    } catch {
                      // ignore beacon error and continue
                    }
                  }
                  logs.push('检测到 E_ADBLOCK，已自动同步站点 JS 反广告 Cookie/信标并重试');
                  await processDynProbeInner(
                    probe,
                    extracted.nextToken || tokenSnapshot,
                    usedKey,
                    useAltParams,
                    isTokenRefreshRetry,
                    Math.max(1, abBypassStage),
                    afterAbWarm
                  );
                  return;
                }

                // Stage 2: generic POST parameter bypass stages (ab=0 -> extended flags)
                if (abBypassStage < adblockBypassStages.length) {
                  const nextStage = abBypassStage + 1;
                  await processDynProbeInner(
                    probe,
                    extracted.nextToken || tokenSnapshot,
                    usedKey,
                    useAltParams,
                    isTokenRefreshRetry,
                    nextStage,
                    afterAbWarm
                  );
                  return;
                }

                // Stage 3: automatic invisible 1x1 WebView session warm-up (NO popup, preserves existing cf_clearance!)
                if (!didWarmAdblockSession && options?.onWarmAdblockSession) {
                  didWarmAdblockSession = true;
                  logs.push('检测到反广告拦截检查 (E_ADBLOCK)，正在无弹窗静默预热本站会话（后续影片直连免预热）...');
                  try {
                    const warmRes = await withSoftTimeout(
                      options.onWarmAdblockSession(effectiveDetailUrl),
                      12000
                    );
                    if (warmRes?.warmed) {
                      if (warmRes.cookies) {
                        const prev = session.jar.get(detailOrigin) || '';
                        const cookiePairs = warmRes.cookies
                          .split(';')
                          .map((seg) => seg.trim())
                          .filter((seg) => seg.includes('='));
                        session.jar.set(detailOrigin, mergeCookieStrings(prev, cookiePairs));
                      }
                      // Re-fetch detail page once so page-bound tokens match the warmed session
                      let retryTok = extracted.nextToken || tokenSnapshot;
                      let retryKey = usedKey;
                      try {
                        const refRes = await session.request(effectiveDetailUrl, {
                          timeoutMs: 4500,
                          headers: { Referer: options?.customReferer || `${site.mainUrl}/` },
                        });
                        if (refRes.status >= 200 && refRes.status < 400 && (refRes.text || '').length > 200) {
                          const $ref = cheerio.load(refRes.text);
                          const refreshed = readTokensFromHtml(refRes.text, $ref);
                          if (refreshed.token) {
                            activeToken = refreshed.token;
                            retryTok = refreshed.token;
                          }
                          if (refreshed.key) {
                            activeKey = refreshed.key;
                            retryKey = refreshed.key;
                          }
                          if (refreshed.csrf) {
                            csrfMetaToken = refreshed.csrf;
                          }
                        }
                      } catch {
                        // proceed with existing token snapshot
                      }
                      logs.push('静默预热反广告会话完成，正在自动重试当前线路...');
                      await processDynProbeInner(
                        probe,
                        retryTok,
                        retryKey,
                        useAltParams,
                        isTokenRefreshRetry,
                        0,
                        true
                      );
                      return;
                    }
                    logs.push('静默预热未能完成反广告检查，可点“内置浏览器打开播测”手动触发一次');
                  } catch {
                    // fall through to adblockBlocked reporting
                  }
                }

                adblockBlocked = true;
                logs.push(
                  `动态线路 [${probe.label}] 被站点反广告拦截检查拒绝 (E_ADBLOCK, ${extracted.diag}${scriptParamDiag})，非视频资源过期或脚本缺失`
                );
                return;
              }
              if (afterAbWarm) {
                logs.push(`动态线路 [${probe.label}] 静默预热会话后已成功通过 E_ADBLOCK`);
              } else if (abBypassStage > 0) {
                logs.push(
                  `动态线路 [${probe.label}] 自动附加反广告绕过参数 (${adblockBypassStages[abBypassStage - 1]?.label}) 已通过 E_ADBLOCK`
                );
              }

              if (!extracted.encRaw) {
                if (isFallbackDynProbe && !useAltParams && extracted.isExplicitError) {
                  await processDynProbe(probe, extracted.nextToken || tokenSnapshot, usedKey, true);
                  return;
                }
                logs.push(`动态线路 [${probe.label}] JSON 缺少播放器字段 (${extracted.diag})`);
                return;
              }
              const encRaw = extracted.encRaw;
              matchedField = extracted.matchedKey || '';
              rawEncLen = encRaw.length;
              const unescapePayload = (raw: string): string => {
                let s = raw
                  .replace(/\\\//g, '/')
                  .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)))
                  .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)));
                if (/%3C|%2F%2F|%3A%2F%2F/i.test(s)) {
                  try {
                    s = decodeURIComponent(s);
                  } catch {
                    // ignore malformed percent-encoding
                  }
                }
                return s;
              };
              const mediaLikeRe = /(?:https?:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,}\/|<iframe|<video|<source|data-(?:embed|src)|\.m3u8|\.mp4)/i;
              const plainCandidate = unescapePayload(encRaw);
              if (mediaLikeRe.test(plainCandidate)) {
                decrypted = plainCandidate;
              } else {
                const candidateKeys = Array.from(
                  new Set([keySnapshot, extracted.nextKey || '', ''].filter((k, i, a) => a.indexOf(k) === i))
                );
                const reversedRaw = encRaw.split('').reverse().join('');
                const attempts: string[] = [];
                for (const k of candidateKeys) {
                  if (k) {
                    const x1 = decodeBase64Xor(encRaw, k);
                    if (x1) attempts.push(unescapePayload(x1));
                    const x2 = xorDecryptBase64(encRaw, k);
                    if (x2) attempts.push(unescapePayload(x2));
                    const xr = decodeBase64Xor(reversedRaw, k);
                    if (xr) attempts.push(unescapePayload(xr));
                  } else {
                    const b1 = decodeBase64Xor(encRaw, '');
                    if (b1) attempts.push(unescapePayload(b1));
                    const b2 = decodeBase64Xor(reversedRaw, '');
                    if (b2) attempts.push(unescapePayload(b2));
                  }
                }
                decrypted = attempts.find((a) => mediaLikeRe.test(a)) || plainCandidate;
              }
            } else {
              decrypted = pTrim;
              if (!/<iframe|\.m3u8|\.mp4|eval\s*\(/i.test(decrypted)) {
                logs.push(`动态线路 [${probe.label}] 返回非 JSON 文本 (${pRes.status}，长度 ${pTrim.length})`);
                return;
              }
            }

            const dynAuto = await autoDecryptPlayerPayloadAsync(decrypted, { baseUrl: detailOrigin });
            const trimmedDec = decrypted.trim();
            const embedTarget =
              decrypted.match(/<iframe[^>]+(?:src|data-src)=["']([^"']+)["']/i)?.[1] ||
              decrypted.match(/data-(?:embed|player-url|src)=["'](https?:\/\/[^"']+|\/\/[^"']+)["']/i)?.[1] ||
              dynAuto.iframeUrls[0] ||
              dynAuto.streamUrls[0] ||
              (/^(?:https?:\/\/|\/\/)[^\s"'<>]+$/i.test(trimmedDec) ? trimmedDec : '');
            if (!embedTarget) {
              const safePreview = trimmedDec
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 60);
              const diag = matchedField
                ? `field=${matchedField}, len=${rawEncLen}, key=${usedKey ? '有' : '无'}${safePreview ? `, preview="${safePreview}"` : ''}`
                : `len=${trimmedDec.length}`;
              logs.push(`动态线路 [${probe.label}] 未能从响应中解析出嵌入页或视频流 (${diag})`);
              return;
            }

            const fullEmbed = normalizeSafeUrl(embedTarget, detailOrigin);
            if (!fullEmbed || stopDiscovery) return;

            dynProbeYieldedMedia = true;
            logs.push(
              `动态接口解密 [${probe.label}] (${activeDynConfig.endpoint} · ${pTrim.startsWith('{') ? activeDynConfig.encryption : 'html'}) → ${fullEmbed}`
            );
            // Start embed inspection & pipelined segment verification IMMEDIATELY!
            activeEmbedPromises.push(
              inspectEmbedAndCollect(
                fullEmbed,
                effectiveDetailUrl,
                probe.label,
                [`${activeDynConfig.method} ${activeDynConfig.endpoint} (${pTrim.startsWith('{') ? activeDynConfig.encryption : 'html'})`],
                { pt: tokenSnapshot || undefined, pk: usedKey || undefined }
              )
            );
          } catch (err) {
            logs.push(
              `动态线路 [${probe.label}] 解密失败：${err instanceof Error ? err.message : '异常'}`
            );
          }
        };

        const processDynProbe = (
          probe: { label: string; filmId: string; epId: string },
          tokenSnapshot: string,
          keySnapshot: string,
          useAltParams = false
        ) => processDynProbeInner(probe, tokenSnapshot, keySnapshot, useAltParams, false);

        const probesToRun = btnProbes.slice(0, 4);
        if (!activeToken) {
          // No rotating token -> fire ALL /ajax/player probes in parallel!
          await awaitOrEarlyExit(
            Promise.all(probesToRun.map((probe) => processDynProbe(probe, '', activeKey)))
          );
        } else {
          // Rotating token -> step sequentially for /ajax/player, while embeds & verification fly in parallel!
          for (const probe of probesToRun) {
            if (stopDiscovery) {
              const hasFullPlayable = verifiedRoutes.some(
                (r) => r.playable && !r.isAdSuspect && !r.isShortClip
              );
              logs.push(
                challengeExpired && !hasFullPlayable
                  ? '检测到 HTTP 403 验证失效，已提前中止剩余动态线路探测'
                  : '已验证可播正片，提前中止剩余动态线路探测以提速'
              );
              break;
            }
            await awaitOrEarlyExit(processDynProbe(probe, activeToken, activeKey));
          }
        }

        if (activeEmbedPromises.length > 0 && !earlyExitTriggered) {
          await awaitOrEarlyExit(Promise.all(activeEmbedPromises));
        }

        if (dynAuthBlocked403Count >= probesToRun.length && probesToRun.length > 0 && !dynProbeYieldedMedia) {
          challengeExpired = true;
        }
        if (challengeExpired && !dynProbeYieldedMedia) {
          logs.push(
            '动态接口返回 HTTP 403：本站人机验证或会话 Cookie 可能已过期（非脚本缺失），已停止重复探测/重扫脚本'
          );
        }

        if (!isFallbackDynProbe || dynProbeYieldedMedia) {
          return {
            yieldedMedia: dynProbeYieldedMedia,
            resolvedConfig: isFallbackDynProbe
              ? { ...activeDynConfig, encryption: activeKey ? 'base64-xor' : 'plain' }
              : activeDynConfig,
          };
        }
        return { yieldedMedia: dynProbeYieldedMedia, resolvedConfig: undefined };
      };

      const hasFullLengthPlayableNow = () =>
        verifiedRoutes.some((r) => r.playable && !r.isAdSuspect && !r.isShortClip);

      // Step 1A: Adaptive script memory lookup (Inline -> Warm Memory -> Broad 8-script racing scan)
      const memoryEntry = getLearnedSitePlayer(detailOrigin);
      const warmConfig = site.dynamicPlayer || memoryEntry?.config;
      const warmScriptUrls =
        (site.dynamicPlayer?.sourceScriptUrls?.length
          ? site.dynamicPlayer.sourceScriptUrls
          : memoryEntry?.scriptUrls) || [];
      const warmMode = site.dynamicPlayer?.sourceMode || memoryEntry?.sourceMode;
      const inlineDynConfig = detectDynamicPlayerConfig(detailHtml, '');
      const hasWarmButtons = Boolean(
        warmConfig &&
          (() => {
            try {
              const btnSel = warmConfig.serverButtonSelector || '.switch-source[data-source]';
              return $det(btnSel).length > 0 || detailHtml.includes(warmConfig.filmIdAttr || 'data-source');
            } catch {
              return true;
            }
          })()
      );

      let didBroadScan = false;
      let usedWarmMemory = false;

      if (inlineDynConfig && !memoryEntry && !site.dynamicPlayer) {
        scriptCacheStatus = 'inline-hit';
        dynamicSourceMode = 'inline';
        learnedScriptUrls = [];
        logs.push('详情页内联脚本已包含播放器配置（0 外链脚本请求）');
        const out = await runDynamicConfigProbe(inlineDynConfig, '', false);
        if (out.resolvedConfig) discoveredDynamicPlayer = out.resolvedConfig;
      } else if (warmConfig && hasWarmButtons) {
        usedWarmMemory = true;
        let warmScriptText = '';
        if (warmMode !== 'inline' && warmScriptUrls.length > 0) {
          const texts = await Promise.all(warmScriptUrls.map((u) => fetchScriptText(u)));
          warmScriptText = texts.filter(Boolean).join('\n');
          scriptCacheStatus = 'memory-hit';
          dynamicSourceMode = 'script';
          learnedScriptUrls = [...warmScriptUrls];
          logs.push(
            `已命中站点记忆脚本 (${warmScriptUrls.map(shortScriptName).join(', ')})，跳过宽扫描直连解密`
          );
        } else {
          scriptCacheStatus = memoryEntry ? 'memory-hit' : 'inline-hit';
          dynamicSourceMode = warmMode || 'inline';
          learnedScriptUrls = [...warmScriptUrls];
          logs.push(
            memoryEntry
              ? '已命中站点内联记忆规则（0 外链脚本请求）'
              : '已复用保存的站点动态播放器规则（0 外链脚本请求）'
          );
        }

        const warmOut = await runDynamicConfigProbe(warmConfig, warmScriptText, false);
        if (warmOut.resolvedConfig) discoveredDynamicPlayer = warmOut.resolvedConfig;
        if (!warmOut.yieldedMedia && !earlyExitTriggered) {
          // Wait briefly for any already-dispatched verifications before deciding to self-heal
          if (inFlightVerifyPromises.length > 0) {
            await awaitOrEarlyExit(Promise.all(inFlightVerifyPromises));
          }
        }
        // Self-healing fallback: if warm memory yielded NO media / NO playable non-ad candidates, broad-scan once!
        // Skip rescan when the server blocked us with HTTP 403 / expired challenge or E_ADBLOCK (the script itself is valid).
        if (
          !challengeExpired &&
          !adblockBlocked &&
          !hasFullLengthPlayableNow() &&
          !candidates.some((c) => !isLikelyAdOrPreviewStreamUrl(c.streamUrl)) &&
          !earlyExitTriggered
        ) {
          logs.push('原记忆脚本/规则未提取到有效流，正在清空本站记忆并重新宽扫学习...');
          clearLearnedSitePlayerMemory(detailOrigin);
          didBroadScan = true;
          const rescan = await scanScriptsWithRace();
          if (rescan.config) {
            scriptCacheStatus = 'fallback-relearned';
            dynamicSourceMode = rescan.winningUrls.length > 0 ? 'script' : 'inline';
            learnedScriptUrls = rescan.winningUrls;
            logs.push(
              `重新宽扫 ${rescan.scannedCount} 个脚本后锁定：${rescan.winningUrls.map(shortScriptName).join(', ') || '内联脚本'}`
            );
            const rescanOut = await runDynamicConfigProbe(rescan.config, rescan.combinedText, false);
            if (rescanOut.resolvedConfig) discoveredDynamicPlayer = rescanOut.resolvedConfig;
          } else {
            const fbConfig = buildFallbackDynConfig();
            if (fbConfig) {
              const fbOut = await runDynamicConfigProbe(fbConfig, rescan.combinedText, true);
              if (fbOut.resolvedConfig) {
                discoveredDynamicPlayer = fbOut.resolvedConfig;
                dynamicSourceMode = 'fallback';
                scriptCacheStatus = 'fallback-relearned';
                learnedScriptUrls = [];
              }
            }
          }
        }
      } else {
        // Cold first-time site: broad race scan up to 8 non-vendor same-origin scripts
        didBroadScan = true;
        const scanRes = await scanScriptsWithRace();
        if (scanRes.config) {
          scriptCacheStatus = scanRes.winningUrls.length > 0 ? 'learned-new' : 'inline-hit';
          dynamicSourceMode = scanRes.winningUrls.length > 0 ? 'script' : 'inline';
          learnedScriptUrls = scanRes.winningUrls;
          logs.push(
            scanRes.winningUrls.length > 0
              ? `首次极速竞速扫描 ${scanRes.scannedCount} 个脚本，命中：${scanRes.winningUrls.map(shortScriptName).join(', ')}`
              : `首次解析从内联脚本命中播放器配置`
          );
          const scanOut = await runDynamicConfigProbe(scanRes.config, scanRes.combinedText, false);
          if (scanOut.resolvedConfig) discoveredDynamicPlayer = scanOut.resolvedConfig;
        } else {
          const fbConfig = buildFallbackDynConfig();
          if (fbConfig) {
            logs.push(`未在 ${scanRes.scannedCount} 个脚本中匹配到配置，启用通用动态按钮探测 (${fbConfig.endpoint})`);
            const fbOut = await runDynamicConfigProbe(fbConfig, scanRes.combinedText, true);
            if (fbOut.resolvedConfig) {
              discoveredDynamicPlayer = fbOut.resolvedConfig;
              dynamicSourceMode = 'fallback';
              learnedScriptUrls = [];
            }
          } else {
            logs.push(`未检测到动态播放器接口（已扫描 ${scanRes.scannedCount} 个同源脚本）`);
          }
        }
      }

      // DooPlay AJAX & REST v2 player option probing (.dooplay_player_option -> /wp-admin/admin-ajax.php OR /wp-json/dooplayer/v2/{post}/{type}/{nume})
      const hasFullLengthPlayableStatic = () =>
        verifiedRoutes.some((r) => r.playable && !r.isAdSuspect && !r.isShortClip && !isDisguisedStreamRoute(r));
      const dooplayOptions: Array<{ post: string; nume: string; type: string; label: string }> = [];
      $det('.dooplay_player_option[data-post][data-nume], [data-post][data-nume][data-type], li[id^="player-option-"][data-post][data-nume]').each((_, el) => {
        const $el = $det(el);
        const post = ($el.attr('data-post') || '').trim();
        const nume = ($el.attr('data-nume') || '').trim();
        const type = ($el.attr('data-type') || '').trim() || 'movie';
        if (!post || !nume || /trailer/i.test(nume)) return;
        const label = $el.text().replace(/\s+/g, ' ').trim() || `DooPlay-${nume}`;
        if (!dooplayOptions.some((o) => o.post === post && o.nume === nume && o.type === type)) {
          dooplayOptions.push({ post, nume, type, label });
        }
      });
      const extractDooPlayEmbedUrl = (rawText: string): string => {
        const trimmed = (rawText || '').trim();
        if (!trimmed || trimmed === '0' || trimmed === '-1') return '';
        if (trimmed.startsWith('{')) {
          try {
            const j = JSON.parse(trimmed) as { embed_url?: string; url?: string; iframe?: string };
            const rawField = (j.embed_url || j.url || j.iframe || '').trim();
            if (/<iframe/i.test(rawField)) {
              return rawField.match(/<iframe[^>]+src=["']([^"']+)["']/i)?.[1] || '';
            }
            return rawField;
          } catch {
            // fall through to regex
          }
        }
        return trimmed.match(/<iframe[^>]+src=["']([^"']+)["']/i)?.[1] || '';
      };
      if (dooplayOptions.length > 0 && !hasFullLengthPlayableStatic() && !earlyExitTriggered) {
        logs.push(`检测到 ${dooplayOptions.length} 条 WordPress DooPlay 播放线路，正在并发解析...`);
        await awaitOrEarlyExit(
          Promise.all(
            dooplayOptions.slice(0, 4).map(async (opt) => {
              if (stopDiscovery) return;
              try {
                let targetEmbed = '';
                let methodNote = 'POST /wp-admin/admin-ajax.php (doo_player_ajax)';
                const dpRes = await session.request(`${detailOrigin}/wp-admin/admin-ajax.php`, {
                  method: 'POST',
                  body: {
                    action: 'doo_player_ajax',
                    post: opt.post,
                    nume: opt.nume,
                    type: opt.type,
                  },
                  timeoutMs: 3500,
                  acceptJson: true,
                  headers: {
                    Referer: effectiveDetailUrl,
                    Origin: detailOrigin,
                    'X-Requested-With': 'XMLHttpRequest',
                  },
                });
                targetEmbed = extractDooPlayEmbedUrl(dpRes.text || '');

                // Fallback to DooPlay v2 WordPress REST API when admin-ajax returns empty/blocked
                if (!targetEmbed && !stopDiscovery) {
                  const restUrl = `${detailOrigin}/wp-json/dooplayer/v2/${encodeURIComponent(opt.post)}/${encodeURIComponent(opt.type)}/${encodeURIComponent(opt.nume)}`;
                  const restRes = await session.request(restUrl, {
                    method: 'GET',
                    timeoutMs: 3500,
                    acceptJson: true,
                    headers: {
                      Referer: effectiveDetailUrl,
                      Origin: detailOrigin,
                    },
                  });
                  targetEmbed = extractDooPlayEmbedUrl(restRes.text || '');
                  if (targetEmbed) {
                    methodNote = `GET /wp-json/dooplayer/v2/${opt.post}/${opt.type}/${opt.nume}`;
                  }
                }

                const absEmbed = normalizeSafeUrl(targetEmbed, detailOrigin);
                if (absEmbed && !stopDiscovery) {
                  await inspectEmbedAndCollect(absEmbed, effectiveDetailUrl, opt.label, [methodNote]);
                }
              } catch {
                // ignore single DooPlay option failure
              }
            })
          )
        );
      }

      // Direct & Play-Page static/multi-scheme decryption (skip completely if already verified or found non-ad candidates!)
      const hasNonAdCandidate = () =>
        candidates.some((c) => !isLikelyAdOrPreviewStreamUrl(c.streamUrl));

      if (!hasNonAdCandidate() && !earlyExitTriggered) {
        const pageUrlsToScan: Array<{ url: string; html: string; label: string; $doc?: cheerio.CheerioAPI }> = [
          { url: effectiveDetailUrl, html: detailHtml, label: '详情页', $doc: $det },
        ];
        const playUrls = findPlayUrlsInDetailHtml(detailHtml, effectiveDetailUrl).slice(0, 2);
        if (playUrls.length > 0) {
          const fetchedPlayPages = await Promise.all(
            playUrls.map(async (pUrl) => {
              try {
                const pRes = await session.request(pUrl, {
                  timeoutMs: 3200,
                  headers: { Referer: effectiveDetailUrl },
                });
                if (pRes.text) {
                  return { url: pRes.finalUrl || pUrl, html: pRes.text, label: '播放页' };
                }
              } catch {
                // ignore play page error
              }
              return null;
            })
          );
          for (const p of fetchedPlayPages) {
            if (p) pageUrlsToScan.push(p);
          }
        }

        // Scan detail page and play pages IN PARALLEL (instead of sequentially!)
        await awaitOrEarlyExit(
          Promise.all(
            pageUrlsToScan.map(async (page) => {
              if (stopDiscovery) return;
              const auto = await autoDecryptPlayerPayloadAsync(page.html, { baseUrl: page.url });
              for (const sUrl of auto.streamUrls.slice(0, 3)) {
                if (isLikelyAdOrPreviewStreamUrl(sUrl)) {
                  logs.push(`已跳过疑似样片/预览流：${sUrl.slice(0, 90)}`);
                  continue;
                }
                pushCandidate({
                  serverLabel: `${page.label}直解`,
                  streamUrl: sUrl,
                  decryptionChain: auto.methodsUsed,
                  headers: {
                    referer: page.url,
                    origin: (() => {
                      try {
                        return new URL(page.url).origin;
                      } catch {
                        return undefined;
                      }
                    })(),
                    userAgent: session.ua,
                    cookie: session.getCookieFor(sUrl),
                  },
                  source: 'http-decrypt',
                });
              }
              if (stopDiscovery) return;
              const iframeSkip = /(?:google|doubleclick|facebook|twitter|disqus|ads|analytics|recaptcha|t\.me\/|telegram\.(?:me|dog)|discord\.(?:gg|com))/i;
              const $p = page.$doc || cheerio.load(page.html);
              const iframes = new Set<string>(auto.iframeUrls);
              $p('iframe[src], iframe[data-src], iframe[data-lazy-src], iframe[data-litespeed-src], iframe[data-url]').each((_, el) => {
                const $el = $p(el);
                const src = (
                  $el.attr('src') ||
                  $el.attr('data-src') ||
                  $el.attr('data-lazy-src') ||
                  $el.attr('data-litespeed-src') ||
                  $el.attr('data-url') ||
                  ''
                ).trim();
                if (!src || src.startsWith('about:') || src.startsWith('javascript:') || iframeSkip.test(src)) {
                  return;
                }
                const abs = normalizeSafeUrl(src, page.url);
                if (abs && abs !== page.url) iframes.add(abs);
              });
              $p('[data-embed], [data-player], [data-player-url], [data-video]').each((_, el) => {
                const $el = $p(el);
                const src = (
                  $el.attr('data-embed') ||
                  $el.attr('data-player-url') ||
                  $el.attr('data-player') ||
                  $el.attr('data-video') ||
                  ''
                ).trim();
                if (!src || src.startsWith('about:') || src.startsWith('javascript:') || iframeSkip.test(src)) {
                  return;
                }
                const abs = normalizeSafeUrl(src, page.url);
                if (abs && abs !== page.url) iframes.add(abs);
              });
              const ifrBatch = Array.from(iframes).slice(0, 5);
              if (
                ifrBatch.length > 0 &&
                candidates.filter((c) => !isLikelyAdOrPreviewStreamUrl(c.streamUrl)).length < maxRoutes
              ) {
                await Promise.all(
                  ifrBatch.map((ifr) =>
                    inspectEmbedAndCollect(ifr, page.url, `${page.label}嵌入`, auto.methodsUsed)
                  )
                );
              }
            })
          )
        );
      }
      void usedWarmMemory;
      void didBroadScan;
    } catch (err) {
      logs.push(`详情页请求失败：${err instanceof Error ? err.message : '未知错误'}`);
    }
  }

  // Wait for pipelined verifications to settle (or exit immediately when 180ms early-exit grace fires)
  if (inFlightVerifyPromises.length > 0 && !earlyExitTriggered) {
    await awaitOrEarlyExit(Promise.all(inFlightVerifyPromises));
  }
  clearTimeout(masterDeadlineTimer);
  if (graceTimer) {
    clearTimeout(graceTimer);
    graceTimer = undefined;
  }

  // If zero non-ad streams passed verification, check any skipped ad/short candidates so UI accurately reports trailer-only
  if (verifiedRoutes.length === 0 && skippedVerifyCandidates.length > 0 && !options?.forceBrowserSniff) {
    const fallbackRanked = rankAndFilterExtractedStreams(
      skippedVerifyCandidates.map((c) => c.streamUrl),
      detailOrigin
    );
    const toProbe = fallbackRanked
      .map((u) => skippedVerifyCandidates.find((c) => c.streamUrl === u)!)
      .filter(Boolean)
      .slice(0, Math.min(2, maxRoutes));
    await Promise.all(
      toProbe.map((cand) =>
        verifyStreamPlayability(cand, session.request)
          .then((res) => {
            if (!verifiedRouteUrls.has(res.streamUrl)) {
              verifiedRouteUrls.add(res.streamUrl);
              verifiedRoutes.push(res);
            }
          })
          .catch(() => {})
      )
    );
  }

  const skippedCount = candidates.length - verifiedRoutes.length;
  if (skippedCount > 0 && !earlyExitTriggered) {
    const adSkipped = candidates.filter((c) => isLikelyAdOrPreviewStreamUrl(c.streamUrl)).length;
    if (adSkipped > 0) {
      logs.push(`已跳过 ${adSkipped} 条疑似样片/广告候选流`);
    }
  }

  for (const res of verifiedRoutes) {
    logs.push(
      `[HTTP 实测] ${res.serverLabel}: ${res.playable ? 'PASS' : 'FAIL'} (${res.statusText})`
    );
  }

  let playableCount = verifiedRoutes.filter((r) => r.playable).length;
  const hasFullLengthPlayable = verifiedRoutes.some(
    (r) => r.playable && !r.isAdSuspect && !r.isShortClip
  );
  let usedBrowserSniff = false;
  let browserSniffChallengeDetected = false;
  let browserSniffHadCleanStream = false;
  let browserCookies: string | undefined;

  // Step 2: Headless Chromium "Foolproof" Network Sniff Fallback
  // Triggers when HTTP decryption found zero playable routes, OR only found short clips/ads, OR user forced it.
  if (
    (!hasFullLengthPlayable || options?.forceBrowserSniff) &&
    options?.onBrowserSniffFallback
  ) {
    logs.push(
      playableCount > 0 && !hasFullLengthPlayable
        ? '仅命中疑似短片/广告流，正在启动后台静默 WebView 抓流兜底以寻找正片...'
        : '正在启动后台静默 WebView 渲染抓流模板...'
    );
    const sniff =
      (await withSoftTimeout(options.onBrowserSniffFallback(detailUrl), 19000)) ?? {
        used: true,
        available: true,
        error: '后台静默抓流超时（19秒），已自动结束',
        capturedApis: [],
        streams: [],
        logs: ['后台静默抓流超时已跳过'],
      };
    usedBrowserSniff = sniff.used;
    browserSniffChallengeDetected = Boolean(sniff.challengeDetected);
    browserCookies = sniff.cookies;
    if (sniff.logs.length > 0) logs.push(...sniff.logs);
    if (sniff.error) logs.push(`浏览器抓流提示：${sniff.error}`);

    const sniffToVerify = sniff.streams
      .slice(0, maxRoutes)
      .filter((s) => !verifiedRoutes.some((v) => v.streamUrl === s.streamUrl && v.playable));
    if (sniffToVerify.length > 0) {
      discoveredMethods.add('browser-network-sniff');
      const sniffResults = await Promise.all(
        sniffToVerify.map(async (s) => {
          const baseHeaders = resolveBestBrowserStreamHeaders(
            {
              url: s.streamUrl,
              referer: s.referer || s.embedUrl,
              origin: s.origin,
            },
            detailUrl,
            s.userAgent || sniff.userAgent || session.ua
          );
          const cookie = s.cookie || sniff.cookies || undefined;
          const adSuspect = isLikelyAdOrPreviewStreamUrl(s.streamUrl);
          if (!adSuspect) browserSniffHadCleanStream = true;
          const baseRoute: VerifiedStreamRoute = {
            serverLabel: s.serverLabel || '浏览器后台捕获流',
            ...(s.embedUrl ? { embedUrl: s.embedUrl } : {}),
            streamUrl: s.streamUrl,
            streamType: s.streamType,
            decryptionChain: ['后台静音 WebView 通用模板', s.embedUrl ? 'Iframe 自动下钻' : '直连捕获'],
            capturedHeaders: {
              ...baseHeaders,
              ...(cookie ? { cookie } : {}),
            },
            playable: !adSuspect,
            ...(adSuspect ? { isAdSuspect: true } : {}),
            statusText: adSuspect ? '疑似广告/直播窗流（已自动过滤）' : '后台静默已捕流（正在校验...）',
            source: 'browser-sniff',
          };
          const probed = await verifyStreamPlayability(
            {
              serverLabel: baseRoute.serverLabel,
              embedUrl: s.embedUrl,
              streamUrl: s.streamUrl,
              streamType: s.streamType,
              decryptionChain: baseRoute.decryptionChain,
              headers: baseRoute.capturedHeaders,
              source: 'browser-sniff',
            },
            session.request
          ).catch(() => null);
          if (!probed) return baseRoute;
          // Protect clean WebView-captured streams from probe-side 403/CORS/TLS downgrades
          const merged = mergeProbedRouteResult(baseRoute, {
            ...probed,
            capturedHeaders: baseRoute.capturedHeaders,
            source: 'browser-sniff' as const,
          });
          return merged;
        })
      );
      for (const verifySniff of sniffResults) {
        if (!verifySniff) continue;
        if (!verifiedRouteUrls.has(verifySniff.streamUrl)) {
          verifiedRouteUrls.add(verifySniff.streamUrl);
        }
        verifiedRoutes.push(verifySniff);
        logs.push(
          `[静默抓流实测] ${verifySniff.serverLabel}: ${verifySniff.playable ? 'PASS' : 'FAIL'} (${verifySniff.statusText})`
        );
      }
    }

    // Bridge WebView-discovered player iframes into our static multi-scheme embed decryptor when no full-length stream was caught yet
    const hasFullAfterSniff = verifiedRoutes.some(
      (r) => r.playable && !r.isAdSuspect && !r.isShortClip
    );
    const sniffEmbeds = Array.isArray(sniff.embeds) ? sniff.embeds.slice(0, 4) : [];
    if (!hasFullAfterSniff && sniffEmbeds.length > 0) {
      logs.push(`从 WebView 捕获到 ${sniffEmbeds.length} 个嵌入播放器，正在进行深度多方案解密...`);
      stopDiscovery = false;
      const beforeEmbedCandCount = candidates.length;
      await withSoftTimeout(
        (async () => {
          await Promise.all(
            sniffEmbeds.map((embUrl, idx) =>
              inspectEmbedAndCollect(embUrl, detailUrl, `WebView嵌入#${idx + 1}`, [
                'WebView Iframe 捕获',
              ]).catch(() => {})
            )
          );
          if (inFlightVerifyPromises.length > 0) {
            await Promise.all(inFlightVerifyPromises);
          }
          const pendingEmbedCands = candidates
            .slice(beforeEmbedCandCount)
            .filter((cand) => !verifiedRouteUrls.has(cand.streamUrl));
          if (pendingEmbedCands.length > 0) {
            const embedResults = await Promise.all(
              pendingEmbedCands.map((cand) =>
                verifyStreamPlayability(cand, session.request).catch(() => null)
              )
            );
            for (const res of embedResults) {
              if (res && !verifiedRouteUrls.has(res.streamUrl)) {
                verifiedRouteUrls.add(res.streamUrl);
                verifiedRoutes.push(res);
              }
            }
          }
        })(),
        5000
      );
    }
    playableCount = verifiedRoutes.filter((r) => r.playable).length;
  }

  const totalDecryptMs = Math.max(1, Date.now() - verifyStartedAt);
  const annotatedRoutes = verifiedRoutes.map((r) => ({
    ...r,
    decryptLatencyMs: r.decryptLatencyMs ?? totalDecryptMs,
  }));
  // Build final verification summary & rank clean full-length non-ad playable streams by speed & quality
  const sortedRoutes = rankRoutesBySpeedAndQuality(annotatedRoutes, {
    preferSpeed: true,
    isDisguised: isDisguisedStreamRoute,
  });
  const bestPlayable = sortedRoutes.find((r) => r.playable);
  const fullLengthPlayableCount = sortedRoutes.filter(
    (r) => r.playable && !r.isAdSuspect && !r.isShortClip
  ).length;
  const hasWafBlockedFullRoute =
    fullLengthPlayableCount === 0 &&
    !browserSniffHadCleanStream &&
    sortedRoutes.some(
      (r) =>
        !r.playable &&
        !r.isAdSuspect &&
        !r.isShortClip &&
        r.playlistStatus === 403 &&
        /cloudflare|防盗链|blocked|challenge|拦截/i.test(`${r.statusText} ${r.errorReason || ''}`)
    );
  if (browserSniffChallengeDetected && fullLengthPlayableCount === 0) {
    challengeExpired = true;
    logs.push(
      '后台静默抓流检测到交互式人机验证，需打开内置浏览器手动过一次勾选验证后即可恢复静默捕获'
    );
  } else if (hasWafBlockedFullRoute) {
    challengeExpired = true;
    logs.push(
      '检测到正片播放列表被 Cloudflare / CDN 拦截 (HTTP 403)，当前站点 Cookie 无法解锁该流，需在内置浏览器打开视频详情页过人机验证或直接播测抓流'
    );
  } else if (browserSniffHadCleanStream && fullLengthPlayableCount > 0) {
    // Silent WebView successfully captured a clean stream — do not pop open the manual browser
    challengeExpired = false;
  }
  const capturedCookies = mergeCookieStrings(
    session.getAllCapturedCookies(detailOrigin) || '',
    browserCookies ? [browserCookies] : []
  ) || undefined;

  const status: PlaybackVerificationStatus =
    fullLengthPlayableCount > 0 ? 'playable' : sortedRoutes.length > 0 ? 'partial' : 'failed';

  const bestQualityTag = bestPlayable?.videoSpec?.qualityLabel
    ? ` · ${bestPlayable.videoSpec.qualityLabel}`
    : '';
  const summaryText = hasWafBlockedFullRoute
    ? `正片线路被 Cloudflare / CDN 拦截 (HTTP 403)，${playableCount > 0 ? `仅捕获到 ${playableCount} 条样片/短片，` : ''}请点击「打开详情页过验证」在内置浏览器完成勾选并播放正片后自动回填`
    : bestPlayable
      ? fullLengthPlayableCount > 0
        ? `实测可播 (${fullLengthPlayableCount} 条正片 / ${sortedRoutes.length} 条线路) · 最佳：${bestPlayable.serverLabel}${bestQualityTag} · ${bestPlayable.statusText}`
        : `仅捕获到样片/短片或疑似广告 (${playableCount}/${sortedRoutes.length} 条，${
            bestPlayable.durationSeconds !== undefined
              ? `最长 ${formatDurationLabel(bestPlayable.durationSeconds)}`
              : bestPlayable.statusText
          })，建议在内置浏览器播放正片后再回填`
      : sortedRoutes.length > 0
        ? `发现 ${sortedRoutes.length} 条候选流，但分片未通过可播校验（${sortedRoutes[0]?.errorReason || sortedRoutes[0]?.statusText}）`
        : challengeExpired
          ? '人机验证或会话 Cookie 已过期（动态接口返回 HTTP 403），非脚本问题，请重新过人机验证后重试'
          : adblockBlocked
            ? '动态接口返回 E_ADBLOCK（站点反广告拦截检查未通过，非视频资源过期或脚本缺失），可点“内置浏览器打开播测”直接捕流'
            : '未能在静态或抓流模式中捕获到有效视频流（可能需手动在内置浏览器登录/过人机验证）';

  // Persist winning per-site dynamic script memory ONLY after a playable route is verified
  let persistedDynamicPlayer = discoveredDynamicPlayer;
  if (discoveredDynamicPlayer && playableCount > 0) {
    const mode: 'inline' | 'script' | 'fallback' =
      dynamicSourceMode || (learnedScriptUrls.length > 0 ? 'script' : 'inline');
    persistedDynamicPlayer = {
      ...discoveredDynamicPlayer,
      sourceMode: mode,
      ...(learnedScriptUrls.length > 0 ? { sourceScriptUrls: [...learnedScriptUrls] } : {}),
    };
    learnedSitePlayerMemory.set(detailOrigin, {
      config: persistedDynamicPlayer,
      scriptUrls: [...learnedScriptUrls],
      sourceMode: mode,
      learnedAt: Date.now(),
    });
    if (scriptCacheStatus === 'learned-new' && learnedScriptUrls.length > 0) {
      logs.push(`已记住本站解密脚本：${learnedScriptUrls.map(shortScriptName).join(', ')}（下次自动直连提速）`);
    } else if (scriptCacheStatus === 'fallback-relearned') {
      logs.push(
        `已完成重新学习并更新本站脚本记忆：${learnedScriptUrls.map(shortScriptName).join(', ') || '内联配置'}`
      );
    }
  }

  const suggestedSitePatch: PlaybackVerificationSummary['suggestedSitePatch'] = {};
  const persistableCookie = stripEphemeralAntiBotCookies(capturedCookies);
  if (persistableCookie && persistableCookie !== site.searchConfig?.autoCookie) {
    suggestedSitePatch.autoCookie = persistableCookie;
  }
  if (persistedDynamicPlayer) {
    suggestedSitePatch.dynamicPlayer = persistedDynamicPlayer;
  }
  if (bestPlayable) {
    suggestedSitePatch.streamHints = {
      hasM3u8: bestPlayable.streamType === 'hls' || site.streamHints.hasM3u8,
      hasMp4: bestPlayable.streamType === 'mp4' || site.streamHints.hasMp4,
      playerPattern: `实测可播 (${Array.from(discoveredMethods).slice(0, 3).join(' + ') || '直连'})`,
    };
    suggestedSitePatch.requiresWebView = usedBrowserSniff && !persistedDynamicPlayer;
  }

  const displayLearnedScripts = learnedScriptUrls.map(shortScriptName);
  logs.push(`极速并发解密测播完成，总耗时 ${((Date.now() - verifyStartedAt) / 1000).toFixed(2)}s`);

  return {
    verification: {
      verifiedAt: new Date().toISOString(),
      status,
      testedTitle: capturedTitle,
      testedDetailUrl: effectiveDetailUrl,
      ...(capturedMetadata && Object.keys(capturedMetadata).length > 0
        ? { testedMetadata: capturedMetadata }
        : {}),
      playableCount,
      totalRoutesTested: sortedRoutes.length,
      bestStreamUrl: bestPlayable?.streamUrl || sortedRoutes[0]?.streamUrl,
      bestStreamType: bestPlayable?.streamType || sortedRoutes[0]?.streamType,
      bestHeaders: bestPlayable?.capturedHeaders || sortedRoutes[0]?.capturedHeaders,
      ...(bestPlayable?.videoSpec ? { bestVideoSpec: bestPlayable.videoSpec } : {}),
      decryptionMethods: Array.from(discoveredMethods),
      capturedCookies,
      usedBrowserSniff,
      ...(challengeExpired && fullLengthPlayableCount === 0 ? { challengeExpired: true } : {}),
      ...(adblockBlocked && playableCount === 0 ? { adblockBlocked: true } : {}),
      ...(displayLearnedScripts.length > 0 ? { learnedScripts: displayLearnedScripts } : {}),
      ...(scriptCacheStatus ? { scriptCacheStatus } : {}),
      summaryText,
      totalDecryptMs,
      routes: sortedRoutes,
      ...(capturedSeriesCatalog ? { seriesCatalog: capturedSeriesCatalog } : {}),
      suggestedSitePatch:
        Object.keys(suggestedSitePatch).length > 0 ? suggestedSitePatch : undefined,
    },
    logs,
  };
}

/**
 * Full end-to-end "Search Movie -> Decrypt -> Verify Playability" workflow used by `/api/verify-playback`
 * and on-device verification.
 */
export async function verifySitePlaybackWorkflow(
  site: ExtractedSiteProfile,
  baseFetcher: VerifierFetcher,
  options?: {
    query?: string;
    detailUrl?: string;
    customCookie?: string;
    customReferer?: string;
    customUserAgent?: string;
    forceBrowserSniff?: boolean;
    onBrowserSniffFallback?: (url: string) => Promise<BrowserSniffResult>;
    onWarmAdblockSession?: (url: string) => Promise<{ warmed: boolean; cookies?: string; userAgent?: string }>;
  }
): Promise<VerifyPlaybackResult> {
  const logs: string[] = [];
  let targetDetailUrl = options?.detailUrl?.trim() || '';
  let testedTitle: string | undefined;
  let searchItems: SampleVideoItem[] | undefined;
  const query = (options?.query || '').trim();

  // Step 1: Search if query was provided and no explicit detailUrl given
  if (!targetDetailUrl && query) {
    const origin = (() => {
      try {
        return new URL(site.mainUrl).origin;
      } catch {
        return site.mainUrl;
      }
    })();
    const session = createCookieSession(baseFetcher, {
      customCookie: [stripEphemeralAntiBotCookies(site.searchConfig?.autoCookie), options?.customCookie]
        .filter(Boolean)
        .join('; '),
      customUserAgent: options?.customUserAgent,
    });
    const searchFetcher: GenericSearchFetcher = async (url, sOpts) => {
      const r = await session.request(url, {
        method: sOpts?.method || 'GET',
        body: sOpts?.body,
        timeoutMs: sOpts?.timeoutMs ?? 6500,
        acceptJson: sOpts?.acceptJson,
        headers: {
          ...(sOpts?.referer ? { Referer: sOpts.referer } : {}),
          ...(sOpts?.cookie ? { Cookie: sOpts.cookie } : {}),
        },
      });
      return { finalUrl: r.finalUrl, body: r.text, status: r.status };
    };

    const searchRes = await liveSearchSite(site, query, searchFetcher, {
      maxCandidates: 6,
      timeoutMs: 6500,
    });
    logs.push(...searchRes.trace);
    searchItems = searchRes.items;
    if (searchRes.items.length > 0) {
      const directHit = searchRes.items.find((it) => matchesSearchQuery(it.title, query));
      const picked = directHit || searchRes.items[0];
      targetDetailUrl = picked.url;
      testedTitle = picked.title;
      logs.push(`搜片命中「${picked.title}」→ 开始解密并实测播放 (${origin})`);
    } else {
      const hitChallenge = searchRes.trace.some((t) =>
        /Cloudflare|人机验证|cf_clearance|验证码/i.test(t)
      );
      if (hitChallenge) {
        throw new Error(
          `搜索「${query}」被 Cloudflare / 人机验证拦截，请先在内置浏览器打开站点完成验证（自动同步 Cookie + UA）后再试`
        );
      }
      throw new Error(`未能在该站搜索到关键词「${query}」的影片，请更换关键词或直接粘贴影片详情页 URL`);
    }
  }

  // Step 2: Fall back to first real non-social sample item if neither query nor detailUrl was provided
  if (!targetDetailUrl) {
    const fallbackItem = site.sampleItems.find(
      (it) => Boolean(it?.url) && !isExternalSocialOrPromoUrl(it.url, it.title)
    );
    if (!fallbackItem?.url) {
      throw new Error('当前站点没有可用于验证播放的详情页样本，请先输入片名搜索或粘贴详情页网址');
    }
    targetDetailUrl = fallbackItem.url;
    testedTitle = fallbackItem.title;
    logs.push(`使用站点样本影片「${fallbackItem.title}」验证播放`);
  }

  const res = await verifyPlayableStreamsForDetailPage(site, targetDetailUrl, baseFetcher, {
    testedTitle,
    customCookie: options?.customCookie,
    customReferer: options?.customReferer,
    customUserAgent: options?.customUserAgent,
    forceBrowserSniff: options?.forceBrowserSniff,
    onBrowserSniffFallback: options?.onBrowserSniffFallback,
    onWarmAdblockSession: options?.onWarmAdblockSession,
  });

  return {
    verification: res.verification,
    ...(searchItems ? { searchItems, searchQueryUsed: query } : {}),
    logs: [...logs, ...res.logs],
  };
}

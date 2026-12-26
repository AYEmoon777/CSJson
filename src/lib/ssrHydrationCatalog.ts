import * as cheerio from 'cheerio';
import type { SampleVideoItem } from '../types/cloudstream.ts';

export type HydratedSourceKind =
  | 'nuxt-data'
  | 'next-data'
  | 'json-ld'
  | 'embedded-json'
  | 'spa-dom';

export interface HydratedCatalogResult {
  items: SampleVideoItem[];
  sourceKind: HydratedSourceKind | null;
  totalCount?: number;
  previewLimitSeconds?: number;
  hasEmbeddedVideoFile: boolean;
  pageTitle?: string;
}

interface RawScoredArray {
  items: Array<Record<string, unknown>>;
  score: number;
  sourceKind: HydratedSourceKind;
  parentTotalCount?: number;
}

const BROWSE_ALL_QUERY_RE = /^(?:\*|all|list|index|全部|所有|列表|目录|浏览|全部视频|全部文件)$/i;
const NAV_NOISE_TITLE_RE =
  /^(?:home|index|learn\s*more|english|中文|简体中文|繁體中文|日本語|한국어|español|português|русский|login|log\s*in|sign\s*in|sign\s*up|register|settings?|about|privacy|terms|contact|help|faq|feedback|download|app|newer|older|next|prev|previous|more|sort|filter|all|cancel|ok|close|save|share|copy|首页|登录|注册|设置|关于|隐私|条款|帮助|反馈|下载|更多|下一页|上一页|取消|确定|关闭|分享|复制|排序)$/i;
const SKIP_ARRAY_KEY_RE =
  /(?:locale|i18n|fallback|route|nav|menu|sidebar|header|footer|theme|currency|currencies|lang|language|permission|setting|config|crumb|breadcrumb|tag_?list|shortcut|plan|price|pricing|banner|swiper|toast|notification)/i;
const ICON_COVER_RE =
  /(?:\/icons?\/|\/emoji\/|\/avatars?\/|favicon|sprite|placeholder|default[-_]?cover|loading\.gif|1x1\.png|googleusercontent\.com\/a\/)/i;
const VIDEO_EXT_RE = /\.(?:mp4|mkv|m3u8|webm|mov|avi|flv|ts|wmv|m4v|mpg|mpeg)$/i;
const TITLE_KEYS = ['name', 'title', 'vod_name', 'displayName', 'display_name', 'file_name', 'filename', 'label'];
const COVER_KEYS = [
  'thumbnail_link',
  'thumbnailUrl',
  'thumbnail_url',
  'thumbnail',
  'posterUrl',
  'poster_url',
  'poster',
  'coverUrl',
  'cover_url',
  'cover',
  'vod_pic',
  'pic',
  'image',
  'img',
  'thumb',
];
const LINK_KEYS = ['url', 'href', 'link', 'permalink', 'detailUrl', 'detail_url', 'webUrl', 'pageUrl', 'path'];
const PREVIEW_LIMIT_KEYS = new Set([
  'anonymous_play_seconds',
  'preview_seconds',
  'trial_seconds',
  'guest_play_seconds',
  'free_play_seconds',
  'max_preview_seconds',
]);
const TOTAL_COUNT_KEYS = new Set(['total_count', 'totalCount', 'total_num', 'totalNum', 'total']);

function normalizeHttpUrl(raw: unknown, baseUrl: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('javascript:') || trimmed.startsWith('data:') || trimmed.startsWith('#')) {
    return '';
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return '';
    return resolved.toString();
  } catch {
    return '';
  }
}

function isUsableCoverUrl(url: string): boolean {
  if (!url) return false;
  if (ICON_COVER_RE.test(url)) return false;
  return /^https?:\/\//i.test(url);
}

function extractCoverString(raw: unknown, baseUrl: string): string {
  if (typeof raw === 'string') {
    const norm = normalizeHttpUrl(raw, baseUrl);
    return isUsableCoverUrl(norm) ? norm : '';
  }
  if (Array.isArray(raw)) {
    for (const el of raw) {
      const found = extractCoverString(el, baseUrl);
      if (found) return found;
    }
    return '';
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const nested = obj.url ?? obj.src ?? obj.contentUrl ?? obj.href ?? obj.large ?? obj.medium;
    return extractCoverString(nested, baseUrl);
  }
  return '';
}

function formatByteSize(raw: unknown): string {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : 0;
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1024 ** 3) return `${(num / 1024 ** 3).toFixed(1)}GB`;
  if (num >= 1024 ** 2) return `${(num / 1024 ** 2).toFixed(0)}MB`;
  if (num >= 1024) return `${Math.round(num / 1024)}KB`;
  return `${num}B`;
}

function toPositiveInt(raw: unknown, max = 10_000_000): number | undefined {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(num) || num <= 0 || num > max) return undefined;
  return Math.floor(num);
}

/**
 * Decodes official Nuxt 3 `devalue` serialized reference arrays (`<script id="__NUXT_DATA__">`).
 * Handles Reactive / ShallowReactive / Ref / ShallowRef / Set wrappers and circular references safely.
 */
export function decodeNuxtDevaluePayload(raw: unknown): unknown {
  if (!Array.isArray(raw) || raw.length === 0) return raw;
  const arr = raw;
  const cache = new Map<number, unknown>();

  const resolve = (idx: unknown, depth: number): unknown => {
    if (typeof idx !== 'number' || !Number.isInteger(idx)) return idx;
    if (idx < 0 || idx >= arr.length || depth > 32) return undefined;
    if (cache.has(idx)) return cache.get(idx);

    const val = arr[idx];
    if (val === null || typeof val !== 'object') {
      return val;
    }

    if (Array.isArray(val)) {
      if (val.length >= 1 && typeof val[0] === 'string') {
        const tag = val[0];
        if (
          tag === 'Reactive' ||
          tag === 'ShallowReactive' ||
          tag === 'Ref' ||
          tag === 'ShallowRef'
        ) {
          const inner = val.length >= 2 ? resolve(val[1], depth + 1) : undefined;
          cache.set(idx, inner);
          return inner;
        }
        if (tag === 'EmptyRef' || tag === 'EmptyShallowRef' || tag === 'null') {
          cache.set(idx, null);
          return null;
        }
        if (tag === 'Date' && typeof val[1] === 'string') {
          cache.set(idx, val[1]);
          return val[1];
        }
        if (tag === 'Set') {
          const out: unknown[] = [];
          cache.set(idx, out);
          for (let i = 1; i < val.length; i++) {
            out.push(resolve(val[i], depth + 1));
          }
          return out;
        }
        if (tag === 'Map') {
          const out: Record<string, unknown> = {};
          cache.set(idx, out);
          for (let i = 1; i + 1 < val.length; i += 2) {
            const k = resolve(val[i], depth + 1);
            out[String(k)] = resolve(val[i + 1], depth + 1);
          }
          return out;
        }
      }

      const out: unknown[] = [];
      cache.set(idx, out);
      for (const el of val) {
        out.push(resolve(el, depth + 1));
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    cache.set(idx, out);
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = resolve(v, depth + 1);
    }
    return out;
  };

  return resolve(0, 0);
}

function pickStringField(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function isOpaqueNodeId(segment: string): boolean {
  if (!segment || segment.length < 10 || segment.length > 96) return false;
  if (/\.(?:html?|php|jsp|aspx?|json|xml)$/i.test(segment)) return false;
  return /^[a-zA-Z0-9_-]+$/.test(segment);
}

function buildSynthesizedItemUrl(obj: Record<string, unknown>, pageUrl: string): string {
  for (const key of LINK_KEYS) {
    const resolved = normalizeHttpUrl(obj[key], pageUrl);
    if (resolved) return resolved;
  }

  const rawId = typeof obj.id === 'string' ? obj.id.trim() : typeof obj.id === 'number' ? String(obj.id) : '';
  if (rawId && /^[a-zA-Z0-9_-]{4,96}$/.test(rawId)) {
    try {
      const parsed = new URL(pageUrl);
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length >= 3 && isOpaqueNodeId(segments[segments.length - 1])) {
        const nextPath = `/${segments.slice(0, -1).join('/')}/${encodeURIComponent(rawId)}`;
        return `${parsed.origin}${nextPath}`;
      }
      if (segments.length === 2 && !segments[1].includes('.')) {
        return `${parsed.origin}/${segments.join('/')}/${encodeURIComponent(rawId)}`;
      }
      if (segments.length === 1 && !segments[0].includes('.')) {
        return `${parsed.origin}/${segments[0]}/${encodeURIComponent(rawId)}`;
      }
    } catch {
      // fall back to exact pageUrl
    }
  }

  return pageUrl;
}

function isFolderLikeObject(obj: Record<string, unknown>): boolean {
  const kind = typeof obj.kind === 'string' ? obj.kind.toLowerCase() : '';
  const type = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
  return kind.includes('folder') || kind.includes('dir') || type === 'folder' || type === 'directory';
}

function isVideoLikeObject(obj: Record<string, unknown>, title: string): boolean {
  const mime = typeof obj.mime_type === 'string' ? obj.mime_type : typeof obj.mimeType === 'string' ? obj.mimeType : '';
  const ext = typeof obj.file_extension === 'string' ? obj.file_extension : typeof obj.ext === 'string' ? obj.ext : '';
  if (/^video\//i.test(mime)) return true;
  if (/^\.?(?:mp4|mkv|m3u8|webm|mov|avi|flv|ts|wmv|m4v)$/i.test(ext.trim())) return true;
  return VIDEO_EXT_RE.test(title);
}

function buildItemBadge(obj: Record<string, unknown>, title: string, previewLimitSeconds?: number): string {
  const parts: string[] = [];
  const rawExt =
    typeof obj.file_extension === 'string'
      ? obj.file_extension.replace(/^\./, '').trim().toUpperCase()
      : typeof obj.ext === 'string'
        ? obj.ext.replace(/^\./, '').trim().toUpperCase()
        : '';
  const params = obj.params && typeof obj.params === 'object' ? (obj.params as Record<string, unknown>) : null;
  const sizeStr = formatByteSize(obj.size) || (params ? formatByteSize(params.total_size) : '');

  if (rawExt && rawExt.length <= 5) {
    parts.push(rawExt);
  } else if (VIDEO_EXT_RE.test(title)) {
    const extMatch = title.match(VIDEO_EXT_RE);
    if (extMatch) parts.push(extMatch[0].slice(1).toUpperCase());
  } else if (isFolderLikeObject(obj)) {
    parts.push('目录');
  }

  if (sizeStr) {
    parts.push(sizeStr);
  }

  if (parts.length === 0 && typeof obj.duration === 'string' && obj.duration.trim()) {
    parts.push(obj.duration.trim().slice(0, 12));
  }

  if (parts.length === 0 && previewLimitSeconds) {
    parts.push(`试看${previewLimitSeconds}s`);
  }

  return parts.join(' · ') || '页面条目';
}

function scoreCandidateArray(arr: unknown[], pathKey: string): {
  items: Array<Record<string, unknown>>;
  score: number;
} | null {
  if (arr.length < 1 || arr.length > 5000) return null;
  if (pathKey && SKIP_ARRAY_KEY_RE.test(pathKey)) return null;

  const objectItems: Array<Record<string, unknown>> = [];
  let titleHits = 0;
  let coverHits = 0;
  let linkOrIdHits = 0;
  let mediaMetaHits = 0;
  let noiseTitles = 0;

  const sampleLimit = Math.min(arr.length, 60);
  for (let i = 0; i < arr.length; i++) {
    const el = arr[i];
    if (!el || typeof el !== 'object' || Array.isArray(el)) continue;
    const obj = el as Record<string, unknown>;
    objectItems.push(obj);
    if (i >= sampleLimit) continue;

    const title = pickStringField(obj, TITLE_KEYS);
    if (title) {
      titleHits++;
      if (title.length < 2 || NAV_NOISE_TITLE_RE.test(title)) {
        noiseTitles++;
      }
    }
    const hasCoverKey = COVER_KEYS.some((k) => {
      const v = obj[k];
      return typeof v === 'string' && /^https?:\/\//i.test(v) && !ICON_COVER_RE.test(v);
    });
    if (hasCoverKey) coverHits++;

    if (
      LINK_KEYS.some((k) => typeof obj[k] === 'string' && obj[k].trim().length > 1) ||
      (typeof obj.id === 'string' && obj.id.trim().length >= 4)
    ) {
      linkOrIdHits++;
    }

    if (
      'kind' in obj ||
      'mime_type' in obj ||
      'mimeType' in obj ||
      'file_extension' in obj ||
      'size' in obj ||
      'duration' in obj ||
      'vod_id' in obj ||
      'vod_pic' in obj ||
      'slug' in obj
    ) {
      mediaMetaHits++;
    }
  }

  if (objectItems.length === 0) return null;
  const inspected = Math.min(objectItems.length, sampleLimit);
  if (titleHits === 0 || titleHits / inspected < 0.6) return null;
  if (noiseTitles / Math.max(1, titleHits) > 0.5) return null;
  if (linkOrIdHits === 0 && coverHits === 0) return null;
  if (mediaMetaHits === 0 && coverHits === 0 && objectItems.length < 3) return null;

  let score =
    objectItems.length * 1.2 +
    titleHits * 2 +
    coverHits * 6 +
    mediaMetaHits * 4 +
    linkOrIdHits * 1.5 -
    noiseTitles * 5;

  if (/(?:files|items|list|videos|entries|results|posts|records|curDirFiles|catalog)/i.test(pathKey)) {
    score += 18;
  }

  return { items: objectItems, score };
}

function collectMetadataAndArrays(
  root: unknown,
  sourceKind: HydratedSourceKind,
  outArrays: RawScoredArray[],
  meta: { totalCount?: number; previewLimitSeconds?: number }
): void {
  const seen = new WeakSet<object>();
  let visited = 0;
  const MAX_VISITED = 25000;

  const walk = (node: unknown, pathKey: string, depth: number, parentTotal?: number) => {
    if (!node || typeof node !== 'object' || depth > 20 || visited > MAX_VISITED) return;
    if (seen.has(node as object)) return;
    seen.add(node as object);
    visited++;

    if (Array.isArray(node)) {
      const scored = scoreCandidateArray(node, pathKey);
      if (scored) {
        outArrays.push({
          items: scored.items,
          score: scored.score,
          sourceKind,
          parentTotalCount: parentTotal,
        });
      }
      const cap = Math.min(node.length, 40);
      for (let i = 0; i < cap; i++) {
        walk(node[i], pathKey, depth + 1, parentTotal);
      }
      return;
    }

    const obj = node as Record<string, unknown>;
    let localTotal = parentTotal;
    for (const [k, v] of Object.entries(obj)) {
      if (PREVIEW_LIMIT_KEYS.has(k)) {
        const secs = toPositiveInt(v, 3600);
        if (secs && (!meta.previewLimitSeconds || secs < meta.previewLimitSeconds)) {
          meta.previewLimitSeconds = secs;
        }
      }
      if (TOTAL_COUNT_KEYS.has(k)) {
        const tc = toPositiveInt(v, 10_000_000);
        if (tc) {
          localTotal = tc;
          if (!meta.totalCount || tc > meta.totalCount) {
            meta.totalCount = tc;
          }
        }
      }
    }

    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object') {
        walk(v, k, depth + 1, localTotal);
      }
    }
  };

  walk(root, '', 0);
}

function extractBalancedJsonObject(src: string, startIdx: number): string | null {
  const openChar = src[startIdx];
  const closeChar = openChar === '{' ? '}' : openChar === '[' ? ']' : '';
  if (!closeChar) return null;

  let depth = 0;
  let inStr = false;
  let quote = '';
  let escaped = false;
  const maxEnd = Math.min(src.length, startIdx + 1_500_000);

  for (let i = startIdx; i < maxEnd; i++) {
    const ch = src[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inStr = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
    } else if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return src.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

function extractJsonLdCatalog(payload: unknown, outArrays: RawScoredArray[]): void {
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      const scored = scoreCandidateArray(node, 'itemList');
      if (scored) {
        outArrays.push({ items: scored.items, score: scored.score + 10, sourceKind: 'json-ld' });
      }
      for (const el of node) visit(el);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.itemListElement)) {
      const flattened = obj.itemListElement
        .map((el) => {
          if (el && typeof el === 'object' && 'item' in (el as Record<string, unknown>)) {
            const inner = (el as Record<string, unknown>).item;
            if (inner && typeof inner === 'object') return inner;
          }
          return el;
        })
        .filter((el): el is Record<string, unknown> => Boolean(el && typeof el === 'object'));
      if (flattened.length > 0) {
        outArrays.push({
          items: flattened,
          score: flattened.length * 4 + 25,
          sourceKind: 'json-ld',
        });
      }
    }
    if (Array.isArray(obj['@graph'])) {
      visit(obj['@graph']);
    }
    const typeVal = String(obj['@type'] || '');
    if (/^(?:VideoObject|Movie|TVSeries|Episode)$/i.test(typeVal)) {
      outArrays.push({ items: [obj], score: 15, sourceKind: 'json-ld' });
    }
  };
  visit(payload);
}

function extractNoHrefSpaDomItems(
  $: cheerio.CheerioAPI,
  pageUrl: string,
  previewLimitSeconds?: number
): SampleVideoItem[] {
  const seen = new Set<string>();
  const items: SampleVideoItem[] = [];
  const selectors = [
    'a.name:not([href])',
    '[role="listitem"] .name',
    '[role="row"] .name',
    '.file-item .name',
    '.list-item .name',
    '.file-name',
  ];

  for (const sel of selectors) {
    $(sel).each((_, el) => {
      if (items.length >= 200) return;
      const node = $(el);
      if (node.closest('header, nav, footer').length > 0) return;
      const title = node.text().replace(/\s+/g, ' ').trim();
      if (!title || title.length < 3 || title.length > 260) return;
      if (NAV_NOISE_TITLE_RE.test(title)) return;
      const key = title.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);

      const container = node.closest('li, [role="listitem"], [role="row"], .file-item, .list-item, div');
      const img = container.find('img').first();
      const rawPoster =
        img.attr('data-src') || img.attr('data-original') || img.attr('src') || '';
      const posterUrl = extractCoverString(rawPoster, pageUrl);
      items.push({
        title,
        url: pageUrl,
        posterUrl,
        badge: previewLimitSeconds ? `试看${previewLimitSeconds}s` : 'SPA条目',
      });
    });
    if (items.length >= 3) break;
  }

  return items;
}

/**
 * Universally extracts structured catalog items from SSR hydration payloads
 * (Nuxt 3 `__NUXT_DATA__`, Next.js `__NEXT_DATA__`, JSON-LD, embedded JSON state)
 * or falls back to no-`href` SPA list entries when regular `<a href>` cards don't exist.
 * Contains zero site-specific hardcoding and requires no login.
 */
export function extractHydratedCatalogFromHtml(
  html: string,
  pageUrl: string,
  options?: { maxItems?: number }
): HydratedCatalogResult {
  const maxItems = options?.maxItems ?? 300;
  if (!html || !html.trim()) {
    return { items: [], sourceKind: null, hasEmbeddedVideoFile: false };
  }

  const $ = cheerio.load(html);
  const pageTitle = $('title').first().text().replace(/\s+/g, ' ').trim() || undefined;
  const candidateArrays: RawScoredArray[] = [];
  const meta: { totalCount?: number; previewLimitSeconds?: number } = {};

  // 1. Nuxt 3 official `<script id="__NUXT_DATA__">` (devalue reference array)
  const nuxtRaw = $('script#__NUXT_DATA__').first().text().trim();
  if (nuxtRaw && nuxtRaw.length < 4_000_000) {
    try {
      const parsed = JSON.parse(nuxtRaw);
      const decoded = decodeNuxtDevaluePayload(parsed);
      collectMetadataAndArrays(decoded, 'nuxt-data', candidateArrays, meta);
    } catch {
      // ignore malformed payload
    }
  }

  // 2. Next.js official `<script id="__NEXT_DATA__">`
  const nextRaw = $('script#__NEXT_DATA__').first().text().trim();
  if (nextRaw && nextRaw.length < 4_000_000) {
    try {
      const parsed = JSON.parse(nextRaw);
      collectMetadataAndArrays(parsed, 'next-data', candidateArrays, meta);
    } catch {
      // ignore malformed payload
    }
  }

  // 3. Schema.org JSON-LD (`<script type="application/ld+json">`)
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text().trim();
    if (!raw || raw.length > 500_000) return;
    try {
      const parsed = JSON.parse(raw);
      extractJsonLdCatalog(parsed, candidateArrays);
    } catch {
      // ignore malformed JSON-LD
    }
  });

  // 4. Generic embedded JSON script blocks & window.__INITIAL_STATE__ / __PRELOADED_STATE__
  if (candidateArrays.length === 0) {
    $('script[type="application/json"]').each((_, el) => {
      const id = ($(el).attr('id') || '').toLowerCase();
      if (id === '__nuxt_data__' || id === '__next_data__') return;
      const raw = $(el).text().trim();
      if (!raw || raw.length < 30 || raw.length > 2_000_000) return;
      try {
        const parsed = JSON.parse(raw);
        collectMetadataAndArrays(parsed, 'embedded-json', candidateArrays, meta);
      } catch {
        // ignore
      }
    });

    const stateRe =
      /window\.(?:__INITIAL_STATE__|__PRELOADED_STATE__|__APP_STATE__|__NUXT__|__STORE_DATA__)\s*=\s*/g;
    let m: RegExpExecArray | null;
    while ((m = stateRe.exec(html)) !== null) {
      const start = m.index + m[0].length;
      const jsonText = extractBalancedJsonObject(html, start);
      if (!jsonText) continue;
      try {
        const parsed = JSON.parse(jsonText);
        collectMetadataAndArrays(parsed, 'embedded-json', candidateArrays, meta);
      } catch {
        // ignore JS-object literals that are not strict JSON
      }
    }
  }

  candidateArrays.sort((a, b) => b.score - a.score);

  let hasEmbeddedVideoFile = false;
  let bestSourceKind: HydratedSourceKind | null = null;
  let bestTotalCount = meta.totalCount;
  const deduped = new Map<string, SampleVideoItem>();

  if (candidateArrays.length > 0) {
    const winner = candidateArrays[0];
    bestSourceKind = winner.sourceKind;
    if (winner.parentTotalCount && (!bestTotalCount || winner.parentTotalCount > bestTotalCount)) {
      bestTotalCount = winner.parentTotalCount;
    }

    for (const obj of winner.items) {
      const title = pickStringField(obj, TITLE_KEYS).replace(/\s+/g, ' ').trim();
      if (!title || title.length < 2 || NAV_NOISE_TITLE_RE.test(title)) continue;
      if (isVideoLikeObject(obj, title)) {
        hasEmbeddedVideoFile = true;
      }

      let posterUrl = '';
      for (const k of COVER_KEYS) {
        posterUrl = extractCoverString(obj[k], pageUrl);
        if (posterUrl) break;
      }
      const url = buildSynthesizedItemUrl(obj, pageUrl);
      const badge = buildItemBadge(obj, title, meta.previewLimitSeconds);
      const rawId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
      const key = (rawId || `${url}|${title}`).toLowerCase();
      const prev = deduped.get(key);
      if (!prev || (!prev.posterUrl && posterUrl)) {
        deduped.set(key, {
          title: title.slice(0, 220),
          url,
          posterUrl,
          badge,
        });
      }
      if (deduped.size >= maxItems) break;
    }
  }

  if (deduped.size > 0) {
    return {
      items: Array.from(deduped.values()),
      sourceKind: bestSourceKind,
      ...(bestTotalCount ? { totalCount: bestTotalCount } : {}),
      ...(meta.previewLimitSeconds ? { previewLimitSeconds: meta.previewLimitSeconds } : {}),
      hasEmbeddedVideoFile,
      pageTitle,
    };
  }

  // 5. Fallback: no-href SPA rendered directory entries
  const domItems = extractNoHrefSpaDomItems($, pageUrl, meta.previewLimitSeconds);
  if (domItems.length > 0) {
    return {
      items: domItems.slice(0, maxItems),
      sourceKind: 'spa-dom',
      ...(bestTotalCount ? { totalCount: bestTotalCount } : {}),
      ...(meta.previewLimitSeconds ? { previewLimitSeconds: meta.previewLimitSeconds } : {}),
      hasEmbeddedVideoFile: domItems.some((it) => VIDEO_EXT_RE.test(it.title)),
      pageTitle,
    };
  }

  return {
    items: [],
    sourceKind: null,
    ...(meta.previewLimitSeconds ? { previewLimitSeconds: meta.previewLimitSeconds } : {}),
    hasEmbeddedVideoFile: false,
    pageTitle,
  };
}

/**
 * Returns true when the site's root URL includes a meaningful sub-path or query
 * (e.g. a shared folder link `/s/...`, `/share/...`, `/folder/...`) rather than just `/`.
 */
export function shouldSearchPageCatalog(homePageUrl?: string, mainUrl?: string): boolean {
  if (!homePageUrl || !homePageUrl.trim()) return false;
  try {
    const parsed = new URL(homePageUrl, mainUrl || undefined);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (cleanPath && cleanPath !== '/') return true;
    if (parsed.search && parsed.search !== '?') return true;
    return false;
  } catch {
    return false;
  }
}

export function isBrowseAllCatalogQuery(query: string): boolean {
  return BROWSE_ALL_QUERY_RE.test((query || '').trim());
}

function compactSearchToken(text: string): string {
  return text.toLowerCase().replace(/[\s\-_.:：·•/\\[\]()（）【】]+/g, '');
}

/**
 * Filters hydrated catalog items locally by keyword, multi-token AND matching,
 * or normalized code/ID matching (e.g. `mida669` matches `MIDA-669`).
 * Browse queries (`*`, `全部`, `列表`, `目录`, `all`) return all items.
 */
export function filterHydratedCatalogItems(
  items: SampleVideoItem[],
  rawQuery: string,
  maxResults = 100
): SampleVideoItem[] {
  const query = (rawQuery || '').trim();
  if (!query || isBrowseAllCatalogQuery(query)) {
    return items.slice(0, maxResults);
  }

  const lowerQuery = query.toLowerCase();
  const compactQuery = compactSearchToken(query);
  const tokens = lowerQuery.split(/\s+/).filter(Boolean);

  const exact: SampleVideoItem[] = [];
  const compactHits: SampleVideoItem[] = [];
  const tokenHits: SampleVideoItem[] = [];

  for (const item of items) {
    const haystack = `${item.title} ${item.badge || ''} ${item.url}`.toLowerCase();
    if (haystack.includes(lowerQuery)) {
      exact.push(item);
      continue;
    }
    if (compactQuery.length >= 2 && compactSearchToken(item.title).includes(compactQuery)) {
      compactHits.push(item);
      continue;
    }
    if (tokens.length > 1 && tokens.every((tok) => haystack.includes(tok))) {
      tokenHits.push(item);
    }
  }

  return [...exact, ...compactHits, ...tokenHits].slice(0, maxResults);
}

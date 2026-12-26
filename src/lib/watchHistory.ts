import { isLikelyAdOrPreviewStreamUrl } from './autoDecrypt.ts';
import { extractPosterCandidatesFromHtml } from './posterResolver.ts';

export { extractPosterCandidatesFromHtml };

export type WatchHistoryFilter = 'all' | 'in_progress' | 'completed';
export type WatchHistoryLayout = 'large' | 'grid';
export type WatchHistoryTagMatchMode = 'all' | 'any';

export const WATCH_HISTORY_TAG_COLORS_KEY = 'cloudstream_forge_watch_history_tag_colors_v1';
export const MAX_TAGS_PER_HISTORY_ITEM = 8;
export const DEFAULT_HISTORY_PRESET_TAGS = [
  '电影',
  '剧集',
  '动漫',
  '综艺',
  '纪录',
  '收藏',
  '精彩',
  '待看',
];

export interface WatchHistoryTagColorToken {
  id: string;
  badge: string;
  pill: string;
  pillActive: string;
  dot: string;
}

export const WATCH_HISTORY_TAG_PALETTE: WatchHistoryTagColorToken[] = [
  {
    id: 'rose',
    badge: 'bg-rose-500/95 text-white',
    pill: 'bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100',
    pillActive: 'bg-rose-600 text-white border-rose-600 shadow-xs',
    dot: 'bg-rose-500',
  },
  {
    id: 'blue',
    badge: 'bg-blue-600/95 text-white',
    pill: 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100',
    pillActive: 'bg-blue-600 text-white border-blue-600 shadow-xs',
    dot: 'bg-blue-500',
  },
  {
    id: 'emerald',
    badge: 'bg-emerald-600/95 text-white',
    pill: 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100',
    pillActive: 'bg-emerald-600 text-white border-emerald-600 shadow-xs',
    dot: 'bg-emerald-500',
  },
  {
    id: 'amber',
    badge: 'bg-amber-500/95 text-slate-950',
    pill: 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100',
    pillActive: 'bg-amber-500 text-slate-950 border-amber-500 shadow-xs',
    dot: 'bg-amber-500',
  },
  {
    id: 'violet',
    badge: 'bg-violet-600/95 text-white',
    pill: 'bg-violet-50 text-violet-700 border-violet-200 hover:bg-violet-100',
    pillActive: 'bg-violet-600 text-white border-violet-600 shadow-xs',
    dot: 'bg-violet-500',
  },
  {
    id: 'cyan',
    badge: 'bg-cyan-600/95 text-white',
    pill: 'bg-cyan-50 text-cyan-700 border-cyan-200 hover:bg-cyan-100',
    pillActive: 'bg-cyan-600 text-white border-cyan-600 shadow-xs',
    dot: 'bg-cyan-500',
  },
  {
    id: 'orange',
    badge: 'bg-orange-500/95 text-white',
    pill: 'bg-orange-50 text-orange-700 border-orange-200 hover:bg-orange-100',
    pillActive: 'bg-orange-500 text-white border-orange-500 shadow-xs',
    dot: 'bg-orange-500',
  },
  {
    id: 'pink',
    badge: 'bg-pink-500/95 text-white',
    pill: 'bg-pink-50 text-pink-700 border-pink-200 hover:bg-pink-100',
    pillActive: 'bg-pink-500 text-white border-pink-500 shadow-xs',
    dot: 'bg-pink-500',
  },
  {
    id: 'teal',
    badge: 'bg-teal-600/95 text-white',
    pill: 'bg-teal-50 text-teal-700 border-teal-200 hover:bg-teal-100',
    pillActive: 'bg-teal-600 text-white border-teal-600 shadow-xs',
    dot: 'bg-teal-500',
  },
  {
    id: 'indigo',
    badge: 'bg-indigo-600/95 text-white',
    pill: 'bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100',
    pillActive: 'bg-indigo-600 text-white border-indigo-600 shadow-xs',
    dot: 'bg-indigo-500',
  },
  {
    id: 'lime',
    badge: 'bg-lime-600/95 text-white',
    pill: 'bg-lime-50 text-lime-800 border-lime-200 hover:bg-lime-100',
    pillActive: 'bg-lime-600 text-white border-lime-600 shadow-xs',
    dot: 'bg-lime-500',
  },
  {
    id: 'fuchsia',
    badge: 'bg-fuchsia-600/95 text-white',
    pill: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200 hover:bg-fuchsia-100',
    pillActive: 'bg-fuchsia-600 text-white border-fuchsia-600 shadow-xs',
    dot: 'bg-fuchsia-500',
  },
  {
    id: 'sky',
    badge: 'bg-sky-600/95 text-white',
    pill: 'bg-sky-50 text-sky-700 border-sky-200 hover:bg-sky-100',
    pillActive: 'bg-sky-600 text-white border-sky-600 shadow-xs',
    dot: 'bg-sky-500',
  },
  {
    id: 'slate',
    badge: 'bg-slate-600/95 text-white',
    pill: 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200',
    pillActive: 'bg-slate-700 text-white border-slate-700 shadow-xs',
    dot: 'bg-slate-500',
  },
];

export interface WatchHistoryItem {
  id: string;
  title: string;
  siteId?: string;
  siteName?: string;
  siteUrl?: string;
  detailUrl?: string;
  pageUrl?: string;
  embedUrl?: string;
  posterUrl?: string;
  streamUrl?: string;
  streamType?: 'hls' | 'mp4' | 'dash';
  serverLabel?: string;
  referer?: string;
  origin?: string;
  userAgent?: string;
  resolutionLabel?: string;
  captureMethod?: string;
  episodeLabel?: string;
  lineName?: string;
  isSeries?: boolean;
  seriesKey?: string;
  useProxy?: boolean;
  requiresChallenge?: boolean;
  lastSource?: 'direct' | 'silent_sniff' | 'browser_verify';
  currentTimeSeconds: number;
  durationSeconds: number;
  progressRatio: number;
  completed: boolean;
  watchCount: number;
  firstWatchedAt: string;
  lastWatchedAt: string;
  tags?: string[];
  notes?: string[];
}

export interface WatchHistoryUpsertInput {
  id?: string;
  title: string;
  siteId?: string;
  siteName?: string;
  siteUrl?: string;
  detailUrl?: string;
  pageUrl?: string;
  embedUrl?: string;
  posterUrl?: string;
  streamUrl?: string;
  streamType?: 'hls' | 'mp4' | 'dash';
  serverLabel?: string;
  referer?: string;
  origin?: string;
  userAgent?: string;
  resolutionLabel?: string;
  captureMethod?: string;
  episodeLabel?: string;
  lineName?: string;
  isSeries?: boolean;
  seriesKey?: string;
  useProxy?: boolean;
  requiresChallenge?: boolean;
  lastSource?: 'direct' | 'silent_sniff' | 'browser_verify';
  currentTimeSeconds?: number;
  durationSeconds?: number;
  incrementWatchCount?: boolean;
  tags?: string[];
  notes?: string[];
  nowIso?: string;
}

export const WATCH_HISTORY_STORAGE_KEY = 'cloudstream_forge_watch_history_v1';
export const WATCH_HISTORY_LAYOUT_KEY = 'cloudstream_forge_watch_history_layout_v1';
export const MAX_WATCH_HISTORY_ITEMS = 200;
const COMPLETE_THRESHOLD_RATIO = 0.95;

const VOLATILE_QUERY_KEYS = new Set([
  'token',
  'sign',
  'sig',
  'signature',
  'expires',
  'expire',
  'exp',
  'key',
  'auth',
  'auth_key',
  't',
  'ts',
  'timestamp',
  '_',
  'nonce',
]);

function normalizeStableUrl(rawUrl?: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    u.hash = '';
    const kept = new URLSearchParams();
    u.searchParams.forEach((value, key) => {
      if (!VOLATILE_QUERY_KEYS.has(key.toLowerCase())) {
        kept.append(key, value);
      }
    });
    const sorted = Array.from(kept.entries()).sort(([a], [b]) => a.localeCompare(b));
    u.search = sorted.length > 0 ? `?${new URLSearchParams(sorted).toString()}` : '';
    const normalizedPath = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.origin.toLowerCase()}${normalizedPath}${u.search}`;
  } catch {
    return trimmed.split('#')[0].trim().toLowerCase();
  }
}

const EPISODE_QUERY_KEYS = new Set([
  'ep',
  'episode',
  'e',
  'p',
  'num',
  'line',
  'src',
  'source',
  'play',
  'nid',
  'sid',
]);

export function cleanSeriesTitle(rawTitle?: string): string {
  const original = (rawTitle || '').replace(/\s+/g, ' ').trim();
  if (!original) return '';
  let t = original
    .replace(/^(?:在线播放|高清在线观看|免费观看|在线观看)\s*/i, '')
    .replace(/[\s\-–—_·|【\[（(]*(?:第\s*\d{1,4}\s*[集话話期回]|(?:ep?|episode)\s*0*\d{1,4}|s\d{1,2}\s*e\s*0*\d{1,4})[\s】\]）)]*/gi, ' ')
    .replace(/\s*(?:[-–—|]\s*)?(?:免费在线观看|高清在线观看|在线播放|免费观看|在线观看)\s*$/i, '')
    .replace(/(?:\s*[-–—|]\s*|\s+)(?:高清资源|超清资源|蓝光资源|HD|BD|4K)\s*(?=[-–—|]|$)/gi, '')
    .replace(/\s*[-–—|]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length >= 2 ? t : original;
}

function normalizeSeriesUrlStem(rawUrl?: string): { key: string; matchedEpisodePattern: boolean } | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    const origin = u.origin.toLowerCase();
    const path = u.pathname.replace(/\/+$/, '') || '/';

    // MacCMS patterns: /vodplay/127730-1-2.html, /voddetail/127730.html, /detail/127730.html, /play/127730-1-2.html
    const macVod = path.match(/\/(?:vodplay|voddetail|vod|detail|play)\/(\d+)(?:-\d+(?:-\d+)?)?(?:\.html?)?$/i);
    if (macVod) {
      return {
        key: `series:${origin}/vod/${macVod[1]}`,
        matchedEpisodePattern: /\/(?:vodplay|play)\/\d+-\d+/i.test(path),
      };
    }

    // Play/detail path with episode suffix: /play/abc/ep-2, /watch/abc/episode/3, /series/abc/s1e2
    const epPath = path.match(
      /^(\/(?:vodplay|voddetail|play|watch|detail|series|anime|bangumi|tv|show|drama)\/[^/]+)\/(?:ep|episode|e|p|s\d+e\d+)[-_/\d]*(?:\.html?)?$/i
    );
    if (epPath) {
      return {
        key: `series:${origin}${epPath[1].toLowerCase()}`,
        matchedEpisodePattern: true,
      };
    }

    // Slug with trailing episode segment: /my-drama-episode-2/ or /my-drama-ep-02.html
    const slugEp = path.match(/^(.+?)[-_/](?:episode|ep)[-_]?\d{1,4}(?:\.html?)?$/i);
    if (slugEp && slugEp[1].length > 2) {
      return {
        key: `series:${origin}${slugEp[1].toLowerCase()}`,
        matchedEpisodePattern: true,
      };
    }

    // Query-param episode selection: ?id=123&ep=2
    let hadEpQuery = false;
    const kept = new URLSearchParams();
    u.searchParams.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (EPISODE_QUERY_KEYS.has(lower)) {
        hadEpQuery = true;
      } else if (!VOLATILE_QUERY_KEYS.has(lower)) {
        kept.append(key, value);
      }
    });
    if (hadEpQuery) {
      const sorted = Array.from(kept.entries()).sort(([a], [b]) => a.localeCompare(b));
      const qs = sorted.length > 0 ? `?${new URLSearchParams(sorted).toString()}` : '';
      return {
        key: `series:${origin}${path.toLowerCase()}${qs}`,
        matchedEpisodePattern: true,
      };
    }

    return {
      key: `${origin}${path}${u.search}`,
      matchedEpisodePattern: false,
    };
  } catch {
    return null;
  }
}

export function deriveSeriesKey(input: {
  detailUrl?: string;
  pageUrl?: string;
  siteUrl?: string;
  title?: string;
  isSeries?: boolean;
  episodeLabel?: string;
  seriesKey?: string;
}): string | undefined {
  if (input.seriesKey && input.seriesKey.trim()) {
    return input.seriesKey.trim();
  }
  const urlCandidates = [input.detailUrl, input.pageUrl].filter(Boolean) as string[];
  for (const u of urlCandidates) {
    const stem = normalizeSeriesUrlStem(u);
    if (stem && (stem.matchedEpisodePattern || (input.isSeries && stem.key.startsWith('series:')))) {
      return stem.key;
    }
  }
  if (input.isSeries || Boolean(input.episodeLabel && input.episodeLabel.trim())) {
    let host = '';
    const hostCandidate = input.siteUrl || input.detailUrl || input.pageUrl || '';
    if (hostCandidate) {
      try {
        host = new URL(hostCandidate).hostname.replace(/^www\./i, '').toLowerCase();
      } catch {
        host = '';
      }
    }
    const baseTitle = cleanSeriesTitle(input.title).toLowerCase();
    if (baseTitle && baseTitle !== '未命名影片') {
      return `series:${host || 'unknown'}::${baseTitle}`;
    }
  }
  return undefined;
}

export function buildWatchHistoryKey(input: {
  detailUrl?: string;
  pageUrl?: string;
  streamUrl?: string;
  episodeLabel?: string;
  siteUrl?: string;
  title?: string;
  isSeries?: boolean;
  seriesKey?: string;
}): string {
  const seriesKey = deriveSeriesKey(input);
  if (seriesKey) {
    return seriesKey;
  }
  const baseUrl =
    normalizeStableUrl(input.detailUrl) ||
    normalizeStableUrl(input.pageUrl) ||
    normalizeStableUrl(input.streamUrl);
  if (baseUrl) {
    return baseUrl;
  }
  const site = normalizeStableUrl(input.siteUrl) || 'unknown';
  const title = (input.title || 'untitled').trim().toLowerCase();
  return `${site}::${title}`;
}

export function computeProgressMetrics(
  currentTimeSeconds: number,
  durationSeconds: number
): { currentTimeSeconds: number; durationSeconds: number; progressRatio: number; completed: boolean } {
  const dur =
    Number.isFinite(durationSeconds) && durationSeconds > 0 ? Math.max(0, durationSeconds) : 0;
  let cur =
    Number.isFinite(currentTimeSeconds) && currentTimeSeconds > 0
      ? Math.max(0, currentTimeSeconds)
      : 0;
  if (dur > 0 && cur > dur) {
    cur = dur;
  }
  const rawRatio = dur > 0 ? cur / dur : 0;
  const progressRatio = Math.max(0, Math.min(1, Number(rawRatio.toFixed(4))));
  const completed = dur >= 10 && progressRatio >= COMPLETE_THRESHOLD_RATIO;
  return {
    currentTimeSeconds: Number(cur.toFixed(2)),
    durationSeconds: Number(dur.toFixed(2)),
    progressRatio,
    completed,
  };
}

function sanitizeOptionalString(val?: string): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed ? trimmed : undefined;
}

function mergeUniqueNotes(existing?: string[], incoming?: string[]): string[] | undefined {
  const merged = Array.from(
    new Set(
      [...(existing || []), ...(incoming || [])]
        .map((n) => (typeof n === 'string' ? n.trim() : ''))
        .filter(Boolean)
    )
  ).slice(0, 8);
  return merged.length > 0 ? merged : undefined;
}

export function normalizeTagName(tag: string): string {
  return (tag || '').trim().replace(/\s+/g, ' ').slice(0, 16);
}

export function normalizeTagKey(tag: string): string {
  return normalizeTagName(tag).toLowerCase();
}

export function mergeUniqueTags(existing?: string[], incoming?: string[]): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...(existing || []), ...(incoming || [])]) {
    if (typeof raw !== 'string') continue;
    const clean = normalizeTagName(raw);
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_TAGS_PER_HISTORY_ITEM) break;
  }
  return out.length > 0 ? out : undefined;
}

function hashTagString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0);
}

export function loadTagColorMap(): Record<string, number> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(WATCH_HISTORY_TAG_COLORS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < WATCH_HISTORY_TAG_PALETTE.length) {
        clean[k.toLowerCase()] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function saveTagColorMap(colorMap: Record<string, number>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WATCH_HISTORY_TAG_COLORS_KEY, JSON.stringify(colorMap));
  } catch {
    // ignore quota errors
  }
}

/**
 * Assigns a persistent, deterministic color index for a tag name:
 * - Same tag name ALWAYS resolves to the exact same color.
 * - Different tag names prefer distinct unused colors from the palette.
 */
export function resolveTagColorIndex(
  tagName: string,
  colorMap: Record<string, number>
): { index: number; updatedMap: Record<string, number>; changed: boolean } {
  const key = normalizeTagKey(tagName);
  if (!key) return { index: 0, updatedMap: colorMap, changed: false };
  const existing = colorMap[key];
  if (typeof existing === 'number' && existing >= 0 && existing < WATCH_HISTORY_TAG_PALETTE.length) {
    return { index: existing, updatedMap: colorMap, changed: false };
  }
  const used = new Set(Object.values(colorMap));
  const total = WATCH_HISTORY_TAG_PALETTE.length;
  const start = hashTagString(key) % total;
  let chosen = start;
  for (let offset = 0; offset < total; offset++) {
    const candidate = (start + offset) % total;
    if (!used.has(candidate)) {
      chosen = candidate;
      break;
    }
  }
  return {
    index: chosen,
    updatedMap: { ...colorMap, [key]: chosen },
    changed: true,
  };
}

export function getTagColorToken(
  tagName: string,
  colorMap: Record<string, number> = {}
): WatchHistoryTagColorToken {
  const key = normalizeTagKey(tagName);
  const existing = key ? colorMap[key] : undefined;
  const idx =
    typeof existing === 'number' && existing >= 0 && existing < WATCH_HISTORY_TAG_PALETTE.length
      ? existing
      : hashTagString(key || 'tag') % WATCH_HISTORY_TAG_PALETTE.length;
  return WATCH_HISTORY_TAG_PALETTE[idx];
}

export function getHistoryItemSiteKey(item: Pick<WatchHistoryItem, 'siteUrl' | 'detailUrl' | 'pageUrl' | 'siteName'>): string {
  const candidate = item.siteUrl || item.detailUrl || item.pageUrl || '';
  if (candidate) {
    try {
      return new URL(candidate).hostname.replace(/^www\./i, '').toLowerCase();
    } catch {
      // fall through
    }
  }
  return (item.siteName || 'unknown').trim().toLowerCase();
}

export function getHistoryItemSiteLabel(item: Pick<WatchHistoryItem, 'siteUrl' | 'detailUrl' | 'pageUrl' | 'siteName'>): string {
  if (item.siteName && item.siteName.trim()) return item.siteName.trim();
  const key = getHistoryItemSiteKey(item);
  return key === 'unknown' ? '未知站点' : key;
}

export function collectHistorySites(
  items: WatchHistoryItem[]
): Array<{ key: string; label: string; count: number }> {
  const map = new Map<string, { key: string; label: string; count: number }>();
  for (const item of items) {
    const key = getHistoryItemSiteKey(item);
    const label = getHistoryItemSiteLabel(item);
    const prev = map.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      map.set(key, { key, label, count: 1 });
    }
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export function collectHistoryTags(
  items: WatchHistoryItem[]
): Array<{ tag: string; key: string; count: number }> {
  const map = new Map<string, { tag: string; key: string; count: number }>();
  for (const item of items) {
    const seenInItem = new Set<string>();
    for (const raw of item.tags || []) {
      const clean = normalizeTagName(raw);
      const key = clean.toLowerCase();
      if (!clean || seenInItem.has(key)) continue;
      seenInItem.add(key);
      const prev = map.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        map.set(key, { tag: clean, key, count: 1 });
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export function updateWatchHistoryTags(
  items: WatchHistoryItem[],
  id: string,
  tags: string[]
): WatchHistoryItem[] {
  const idx = items.findIndex((item) => item.id === id);
  if (idx < 0) return items;
  const normalized = mergeUniqueTags(tags);
  const copy = items.slice();
  copy[idx] = { ...copy[idx], tags: normalized };
  return copy;
}

function sanitizeHistoryItem(raw: WatchHistoryItem): WatchHistoryItem {
  const metrics = computeProgressMetrics(raw.currentTimeSeconds, raw.durationSeconds);
  const derivedSeriesKey = deriveSeriesKey(raw);
  const isSeriesItem = Boolean(raw.isSeries || derivedSeriesKey);
  const rawTitle = (raw.title || '未命名影片').trim();
  const displayTitle = isSeriesItem ? cleanSeriesTitle(rawTitle) || rawTitle : rawTitle;
  return {
    ...raw,
    id: derivedSeriesKey || raw.id || buildWatchHistoryKey(raw),
    title: displayTitle,
    isSeries: isSeriesItem || raw.isSeries,
    ...(derivedSeriesKey ? { seriesKey: derivedSeriesKey } : {}),
    currentTimeSeconds: metrics.currentTimeSeconds,
    durationSeconds: metrics.durationSeconds,
    progressRatio: metrics.progressRatio,
    completed: metrics.completed,
    watchCount: Math.max(1, Math.floor(raw.watchCount || 1)),
    tags: mergeUniqueTags(Array.isArray(raw.tags) ? raw.tags : undefined),
    notes: mergeUniqueNotes(raw.notes),
  };
}

export function dedupeSeriesHistoryItems(items: WatchHistoryItem[]): WatchHistoryItem[] {
  const byKey = new Map<string, WatchHistoryItem>();
  for (const raw of items) {
    const clean = sanitizeHistoryItem(raw);
    const key = clean.seriesKey || clean.id;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...clean, id: key });
      continue;
    }
    const prevTs = Date.parse(prev.lastWatchedAt) || 0;
    const curTs = Date.parse(clean.lastWatchedAt) || 0;
    const newer = curTs >= prevTs ? clean : prev;
    const older = curTs >= prevTs ? prev : clean;
    const earliestFirst =
      (Date.parse(older.firstWatchedAt) || Infinity) < (Date.parse(newer.firstWatchedAt) || Infinity)
        ? older.firstWatchedAt
        : newer.firstWatchedAt;
    byKey.set(key, {
      ...older,
      ...newer,
      id: key,
      seriesKey: newer.seriesKey || older.seriesKey,
      isSeries: Boolean(newer.isSeries || older.isSeries),
      title:
        newer.isSeries || older.isSeries
          ? cleanSeriesTitle(newer.title) || newer.title
          : newer.title,
      posterUrl: newer.posterUrl || older.posterUrl,
      tags: mergeUniqueTags(prev.tags, clean.tags),
      notes: mergeUniqueNotes(prev.notes, clean.notes),
      watchCount: Math.max(prev.watchCount, clean.watchCount),
      firstWatchedAt: earliestFirst || newer.firstWatchedAt,
    });
  }
  return Array.from(byKey.values()).sort(
    (a, b) => (Date.parse(b.lastWatchedAt) || 0) - (Date.parse(a.lastWatchedAt) || 0)
  );
}

export function upsertWatchHistory(
  items: WatchHistoryItem[],
  input: WatchHistoryUpsertInput,
  maxItems = MAX_WATCH_HISTORY_ITEMS
): { items: WatchHistoryItem[]; record: WatchHistoryItem } {
  const nowIso = input.nowIso || new Date().toISOString();
  const computedSeriesKey = deriveSeriesKey(input);
  const isSeriesRecord = Boolean(input.isSeries || computedSeriesKey);
  const id = computedSeriesKey || input.id || buildWatchHistoryKey(input);

  const existingIndex = items.findIndex((item) => {
    if (item.id === id) return true;
    if (computedSeriesKey) {
      if (item.seriesKey === computedSeriesKey) return true;
      const itemKey = deriveSeriesKey(item);
      if (itemKey && itemKey === computedSeriesKey) return true;
    }
    return false;
  });
  const existing = existingIndex >= 0 ? items[existingIndex] : undefined;

  const incomingEp = sanitizeOptionalString(input.episodeLabel);
  const incomingDetailUrl = sanitizeOptionalString(input.detailUrl);
  const switchedEpisode = Boolean(
    existing &&
      isSeriesRecord &&
      ((incomingEp &&
        existing.episodeLabel &&
        incomingEp.toLowerCase() !== existing.episodeLabel.toLowerCase()) ||
        (incomingDetailUrl &&
          existing.detailUrl &&
          normalizeStableUrl(incomingDetailUrl) !== normalizeStableUrl(existing.detailUrl)))
  );

  const incomingCur =
    typeof input.currentTimeSeconds === 'number' && Number.isFinite(input.currentTimeSeconds)
      ? input.currentTimeSeconds
      : undefined;
  const incomingDur =
    typeof input.durationSeconds === 'number' && Number.isFinite(input.durationSeconds)
      ? input.durationSeconds
      : undefined;

  const nextCur = switchedEpisode
    ? incomingCur ?? 0
    : incomingCur !== undefined && (incomingCur > 0 || !existing || existing.currentTimeSeconds <= 0)
      ? incomingCur
      : existing?.currentTimeSeconds ?? 0;
  const nextDur = switchedEpisode
    ? incomingDur && incomingDur > 0
      ? incomingDur
      : 0
    : incomingDur !== undefined && incomingDur > 0
      ? incomingDur
      : existing?.durationSeconds ?? 0;

  const metrics = computeProgressMetrics(nextCur, nextDur);
  const rawIncomingTitle = sanitizeOptionalString(input.title);
  const cleanTitle =
    (isSeriesRecord
      ? cleanSeriesTitle(rawIncomingTitle) || cleanSeriesTitle(existing?.title)
      : rawIncomingTitle || existing?.title) || '未命名影片';

  const record: WatchHistoryItem = {
    id: computedSeriesKey || existing?.id || id,
    title: cleanTitle,
    siteId: sanitizeOptionalString(input.siteId) ?? existing?.siteId,
    siteName: sanitizeOptionalString(input.siteName) ?? existing?.siteName,
    siteUrl: sanitizeOptionalString(input.siteUrl) ?? existing?.siteUrl,
    detailUrl: incomingDetailUrl ?? existing?.detailUrl,
    pageUrl: sanitizeOptionalString(input.pageUrl) ?? existing?.pageUrl,
    embedUrl: sanitizeOptionalString(input.embedUrl) ?? existing?.embedUrl,
    posterUrl: sanitizeOptionalString(input.posterUrl) ?? existing?.posterUrl,
    streamUrl: sanitizeOptionalString(input.streamUrl) ?? existing?.streamUrl,
    streamType: input.streamType ?? existing?.streamType,
    serverLabel: sanitizeOptionalString(input.serverLabel) ?? existing?.serverLabel,
    referer: sanitizeOptionalString(input.referer) ?? existing?.referer,
    origin: sanitizeOptionalString(input.origin) ?? existing?.origin,
    userAgent: sanitizeOptionalString(input.userAgent) ?? existing?.userAgent,
    resolutionLabel: sanitizeOptionalString(input.resolutionLabel) ?? existing?.resolutionLabel,
    captureMethod: sanitizeOptionalString(input.captureMethod) ?? existing?.captureMethod,
    episodeLabel: incomingEp ?? existing?.episodeLabel,
    lineName: sanitizeOptionalString(input.lineName) ?? existing?.lineName,
    isSeries: isSeriesRecord || existing?.isSeries,
    ...(computedSeriesKey || existing?.seriesKey
      ? { seriesKey: computedSeriesKey || existing?.seriesKey }
      : {}),
    useProxy: input.useProxy ?? existing?.useProxy,
    requiresChallenge: input.requiresChallenge ?? existing?.requiresChallenge,
    lastSource: input.lastSource ?? existing?.lastSource,
    currentTimeSeconds: metrics.currentTimeSeconds,
    durationSeconds: metrics.durationSeconds,
    progressRatio: metrics.progressRatio,
    completed: metrics.completed,
    watchCount: existing
      ? existing.watchCount + (input.incrementWatchCount ? 1 : 0)
      : 1,
    firstWatchedAt: existing?.firstWatchedAt || nowIso,
    lastWatchedAt: nowIso,
    tags: mergeUniqueTags(existing?.tags, input.tags),
    notes: mergeUniqueNotes(existing?.notes, input.notes),
  };

  // Remove existing match AND any stray legacy episode rows belonging to the same seriesKey
  const withoutMatches = items.filter((item, idx) => {
    if (idx === existingIndex) return false;
    if (computedSeriesKey) {
      if (item.seriesKey === computedSeriesKey) return false;
      const itemKey = deriveSeriesKey(item);
      if (itemKey && itemKey === computedSeriesKey) return false;
    }
    return true;
  });

  const next = [record, ...withoutMatches].slice(0, Math.max(1, maxItems));
  return { items: next, record };
}

export function updateWatchProgress(
  items: WatchHistoryItem[],
  id: string,
  currentTimeSeconds: number,
  durationSeconds?: number,
  extras?: { resolutionLabel?: string; nowIso?: string }
): WatchHistoryItem[] {
  const idx = items.findIndex((item) => item.id === id);
  if (idx < 0) return items;
  const current = items[idx];

  const validIncomingCur =
    Number.isFinite(currentTimeSeconds) && currentTimeSeconds >= 0 ? currentTimeSeconds : 0;
  const validIncomingDur =
    typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds > 0
      ? durationSeconds
      : 0;

  // Avoid wiping saved progress with transient 0s right after player mount/teardown
  if (validIncomingCur <= 0.5 && current.currentTimeSeconds >= 3) {
    if (validIncomingDur > 0 && validIncomingDur !== current.durationSeconds) {
      const updatedMetrics = computeProgressMetrics(current.currentTimeSeconds, validIncomingDur);
      const patched: WatchHistoryItem = {
        ...current,
        ...updatedMetrics,
        ...(extras?.resolutionLabel ? { resolutionLabel: extras.resolutionLabel } : {}),
      };
      const copy = items.slice();
      copy[idx] = patched;
      return copy;
    }
    return items;
  }

  const nextDur = validIncomingDur > 0 ? validIncomingDur : current.durationSeconds;
  const metrics = computeProgressMetrics(validIncomingCur, nextDur);
  const deltaCur = Math.abs(metrics.currentTimeSeconds - current.currentTimeSeconds);
  const deltaDur = Math.abs(metrics.durationSeconds - current.durationSeconds);
  const resChanged = Boolean(extras?.resolutionLabel && extras.resolutionLabel !== current.resolutionLabel);

  if (deltaCur < 0.8 && deltaDur < 0.8 && !resChanged && metrics.completed === current.completed) {
    return items;
  }

  const updated: WatchHistoryItem = {
    ...current,
    ...metrics,
    ...(extras?.resolutionLabel ? { resolutionLabel: extras.resolutionLabel } : {}),
    lastWatchedAt: extras?.nowIso || new Date().toISOString(),
  };

  const next = items.slice();
  next.splice(idx, 1);
  next.unshift(updated);
  return next;
}

export function removeWatchHistoryItem(
  items: WatchHistoryItem[],
  id: string
): WatchHistoryItem[] {
  return items.filter((item) => item.id !== id);
}

export function filterWatchHistory(
  items: WatchHistoryItem[],
  query: string,
  filter: WatchHistoryFilter,
  options?: {
    siteKey?: string;
    selectedTags?: string[];
    tagMatchMode?: WatchHistoryTagMatchMode;
  }
): WatchHistoryItem[] {
  const q = (query || '').trim().toLowerCase();
  const siteFilter = (options?.siteKey || '').trim().toLowerCase();
  const selectedTagKeys = Array.from(
    new Set((options?.selectedTags || []).map((t) => normalizeTagKey(t)).filter(Boolean))
  );
  const tagMode = options?.tagMatchMode || 'all';

  return items.filter((item) => {
    if (filter === 'in_progress' && item.completed) return false;
    if (filter === 'completed' && !item.completed) return false;
    if (siteFilter && siteFilter !== 'all' && getHistoryItemSiteKey(item) !== siteFilter) {
      return false;
    }
    if (selectedTagKeys.length > 0) {
      const itemTagKeys = new Set((item.tags || []).map((t) => normalizeTagKey(t)).filter(Boolean));
      const matched =
        tagMode === 'any'
          ? selectedTagKeys.some((k) => itemTagKeys.has(k))
          : selectedTagKeys.every((k) => itemTagKeys.has(k));
      if (!matched) return false;
    }
    if (!q) return true;
    const hay = [
      item.title,
      item.siteName,
      item.siteUrl,
      item.detailUrl,
      item.episodeLabel,
      item.lineName,
      item.serverLabel,
      item.resolutionLabel,
      ...(item.tags || []),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

export function formatHistoryTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function formatRelativeWatchTime(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '-';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  const now = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const timePart = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${timePart}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${timePart}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function shouldAutoResumeViaSniff(item: WatchHistoryItem): boolean {
  if (!item.streamUrl || !/^https?:\/\//i.test(item.streamUrl)) {
    return true;
  }
  if (isLikelyAdOrPreviewStreamUrl(item.streamUrl)) {
    return true;
  }
  if (item.requiresChallenge) {
    return true;
  }
  if (item.captureMethod && /browser|sniff|webview/i.test(item.captureMethod)) {
    // Tokens in browser-sniffed streams frequently expire after a short window
    const ageMs = Date.now() - (Date.parse(item.lastWatchedAt) || 0);
    if (ageMs > 25 * 60 * 1000) {
      return true;
    }
  }
  return false;
}

export function getResumeTargetPageUrl(item: WatchHistoryItem): string | null {
  const candidates = [item.detailUrl, item.embedUrl, item.pageUrl, item.siteUrl];
  for (const c of candidates) {
    if (c && /^https?:\/\//i.test(c) && !/\.(?:m3u8|mp4|mpd)(?:[?#]|$)/i.test(c)) {
      return c;
    }
  }
  return null;
}

export function loadWatchHistory(): WatchHistoryItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(WATCH_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return dedupeSeriesHistoryItems(
      parsed.filter((entry): entry is WatchHistoryItem =>
        Boolean(entry && typeof entry === 'object' && entry.title)
      )
    ).slice(0, MAX_WATCH_HISTORY_ITEMS);
  } catch {
    return [];
  }
}

export function saveWatchHistory(items: WatchHistoryItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    // Never persist ephemeral cookies or credentials into localStorage
    const clean = items.slice(0, MAX_WATCH_HISTORY_ITEMS).map((item) => {
      const safe = { ...item } as WatchHistoryItem & { cookie?: string; cookies?: string };
      delete safe.cookie;
      delete safe.cookies;
      return safe;
    });
    window.localStorage.setItem(WATCH_HISTORY_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // ignore storage quota errors gracefully
  }
}

export function loadWatchHistoryLayout(): WatchHistoryLayout {
  if (typeof window === 'undefined') return 'large';
  try {
    const v = window.localStorage.getItem(WATCH_HISTORY_LAYOUT_KEY);
    return v === 'grid' ? 'grid' : 'large';
  } catch {
    return 'large';
  }
}

export function saveWatchHistoryLayout(layout: WatchHistoryLayout): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WATCH_HISTORY_LAYOUT_KEY, layout);
  } catch {
    // ignore
  }
}

export const WATCH_HISTORY_EXPORT_FORMAT = 'watch-history' as const;
export const WATCH_HISTORY_EXPORT_SCHEMA_VERSION = 1 as const;

export interface WatchHistoryExportItem {
  id: string;
  title: string;
  siteName?: string;
  siteUrl?: string;
  detailUrl?: string;
  pageUrl?: string;
  embedUrl?: string;
  streamType?: 'hls' | 'mp4' | 'dash';
  serverLabel?: string;
  referer?: string;
  origin?: string;
  resolutionLabel?: string;
  captureMethod?: string;
  episodeLabel?: string;
  lineName?: string;
  isSeries?: boolean;
  seriesKey?: string;
  useProxy?: boolean;
  requiresChallenge?: boolean;
  currentTimeSeconds: number;
  durationSeconds: number;
  progressRatio: number;
  completed: boolean;
  watchCount: number;
  firstWatchedAt: string;
  lastWatchedAt: string;
  tags?: string[];
  notes?: string[];
}

export interface WatchHistoryExportFile {
  schemaVersion: 1;
  app: 'CloudStreamForge';
  format: 'watch-history';
  exportedAt: string;
  includesCovers: false;
  includesMedia: false;
  count: number;
  items: WatchHistoryExportItem[];
}

/**
 * Exports lightweight watch history JSON containing ONLY metadata and playback positions.
 * Explicitly excludes cover images, data URLs, video files/streams, and temporary cookies.
 */
export function buildWatchHistoryExportPayload(
  items: WatchHistoryItem[],
  nowIso = new Date().toISOString()
): WatchHistoryExportFile {
  const cleanItems: WatchHistoryExportItem[] = items.slice(0, MAX_WATCH_HISTORY_ITEMS).map((item) => {
    const metrics = computeProgressMetrics(item.currentTimeSeconds, item.durationSeconds);
    return {
      id: item.id,
      title: item.title,
      ...(item.siteName ? { siteName: item.siteName } : {}),
      ...(item.siteUrl ? { siteUrl: item.siteUrl } : {}),
      ...(item.detailUrl ? { detailUrl: item.detailUrl } : {}),
      ...(item.pageUrl ? { pageUrl: item.pageUrl } : {}),
      ...(item.embedUrl ? { embedUrl: item.embedUrl } : {}),
      ...(item.streamType ? { streamType: item.streamType } : {}),
      ...(item.serverLabel ? { serverLabel: item.serverLabel } : {}),
      ...(item.referer ? { referer: item.referer } : {}),
      ...(item.origin ? { origin: item.origin } : {}),
      ...(item.resolutionLabel ? { resolutionLabel: item.resolutionLabel } : {}),
      ...(item.captureMethod ? { captureMethod: item.captureMethod } : {}),
      ...(item.episodeLabel ? { episodeLabel: item.episodeLabel } : {}),
      ...(item.lineName ? { lineName: item.lineName } : {}),
      ...(item.isSeries !== undefined ? { isSeries: item.isSeries } : {}),
      ...(item.seriesKey ? { seriesKey: item.seriesKey } : {}),
      ...(item.useProxy !== undefined ? { useProxy: item.useProxy } : {}),
      ...(item.requiresChallenge !== undefined ? { requiresChallenge: item.requiresChallenge } : {}),
      currentTimeSeconds: metrics.currentTimeSeconds,
      durationSeconds: metrics.durationSeconds,
      progressRatio: metrics.progressRatio,
      completed: metrics.completed,
      watchCount: Math.max(1, Math.floor(item.watchCount || 1)),
      firstWatchedAt: item.firstWatchedAt || nowIso,
      lastWatchedAt: item.lastWatchedAt || nowIso,
      ...(item.tags && item.tags.length > 0 ? { tags: item.tags.slice(0, MAX_TAGS_PER_HISTORY_ITEM) } : {}),
      ...(item.notes && item.notes.length > 0 ? { notes: item.notes.slice(0, 8) } : {}),
    };
  });

  return {
    schemaVersion: WATCH_HISTORY_EXPORT_SCHEMA_VERSION,
    app: 'CloudStreamForge',
    format: WATCH_HISTORY_EXPORT_FORMAT,
    exportedAt: nowIso,
    includesCovers: false,
    includesMedia: false,
    count: cleanItems.length,
    items: cleanItems,
  };
}

export function buildWatchHistoryExportFilename(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `cloudstream-watch-history-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(
    date.getDate()
  )}-${pad(date.getHours())}${pad(date.getMinutes())}.json`;
}

export function serializeWatchHistoryExport(items: WatchHistoryItem[]): string {
  return JSON.stringify(buildWatchHistoryExportPayload(items), null, 2);
}

export function parseWatchHistoryImportText(rawText: string):
  | { ok: true; items: WatchHistoryItem[]; exportedAt?: string }
  | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(rawText) as Partial<WatchHistoryExportFile>;
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, error: '无效的历史记录 JSON 文件' };
    }
    if (parsed.format !== WATCH_HISTORY_EXPORT_FORMAT || !Array.isArray(parsed.items)) {
      return { ok: false, error: '不是有效的观看历史导出文件' };
    }
    const items: WatchHistoryItem[] = [];
    for (const raw of parsed.items) {
      if (!raw || typeof raw !== 'object' || typeof raw.title !== 'string' || !raw.title.trim()) {
        continue;
      }
      const metrics = computeProgressMetrics(raw.currentTimeSeconds ?? 0, raw.durationSeconds ?? 0);
      items.push({
        id:
          typeof raw.id === 'string' && raw.id.trim()
            ? raw.id.trim()
            : buildWatchHistoryKey(raw),
        title: raw.title.trim(),
        siteName: sanitizeOptionalString(raw.siteName),
        siteUrl: sanitizeOptionalString(raw.siteUrl),
        detailUrl: sanitizeOptionalString(raw.detailUrl),
        pageUrl: sanitizeOptionalString(raw.pageUrl),
        embedUrl: sanitizeOptionalString(raw.embedUrl),
        streamType:
          raw.streamType === 'mp4' || raw.streamType === 'dash' || raw.streamType === 'hls'
            ? raw.streamType
            : undefined,
        serverLabel: sanitizeOptionalString(raw.serverLabel),
        referer: sanitizeOptionalString(raw.referer),
        origin: sanitizeOptionalString(raw.origin),
        resolutionLabel: sanitizeOptionalString(raw.resolutionLabel),
        captureMethod: sanitizeOptionalString(raw.captureMethod),
        episodeLabel: sanitizeOptionalString(raw.episodeLabel),
        lineName: sanitizeOptionalString(raw.lineName),
        isSeries: typeof raw.isSeries === 'boolean' ? raw.isSeries : undefined,
        seriesKey: sanitizeOptionalString(raw.seriesKey),
        useProxy: typeof raw.useProxy === 'boolean' ? raw.useProxy : undefined,
        requiresChallenge:
          typeof raw.requiresChallenge === 'boolean' ? raw.requiresChallenge : undefined,
        currentTimeSeconds: metrics.currentTimeSeconds,
        durationSeconds: metrics.durationSeconds,
        progressRatio: metrics.progressRatio,
        completed: metrics.completed,
        watchCount: Math.max(1, Math.floor(raw.watchCount || 1)),
        firstWatchedAt: sanitizeOptionalString(raw.firstWatchedAt) || new Date().toISOString(),
        lastWatchedAt: sanitizeOptionalString(raw.lastWatchedAt) || new Date().toISOString(),
        tags: mergeUniqueTags(Array.isArray(raw.tags) ? raw.tags : undefined),
        notes: mergeUniqueNotes(Array.isArray(raw.notes) ? raw.notes : undefined),
      });
    }
    return {
      ok: true,
      items: items.slice(0, MAX_WATCH_HISTORY_ITEMS),
      exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : undefined,
    };
  } catch {
    return { ok: false, error: '历史记录文件 JSON 解析失败' };
  }
}

export function mergeWatchHistoryItems(
  existing: WatchHistoryItem[],
  incoming: WatchHistoryItem[],
  mode: 'merge' | 'replace' = 'merge'
): WatchHistoryItem[] {
  if (mode === 'replace') {
    return [...incoming]
      .sort((a, b) => (Date.parse(b.lastWatchedAt) || 0) - (Date.parse(a.lastWatchedAt) || 0))
      .slice(0, MAX_WATCH_HISTORY_ITEMS);
  }
  const byId = new Map<string, WatchHistoryItem>();
  for (const item of existing) {
    byId.set(item.id, item);
  }
  for (const inc of incoming) {
    const prev = byId.get(inc.id);
    if (!prev) {
      byId.set(inc.id, inc);
      continue;
    }
    const prevTs = Date.parse(prev.lastWatchedAt) || 0;
    const incTs = Date.parse(inc.lastWatchedAt) || 0;
    const newer = incTs >= prevTs ? inc : prev;
    const older = incTs >= prevTs ? prev : inc;
    byId.set(inc.id, {
      ...older,
      ...newer,
      // Preserve any already-resolved posterUrl or streamUrl on merge, and combine manual tags
      posterUrl: newer.posterUrl || older.posterUrl,
      streamUrl: newer.streamUrl || older.streamUrl,
      tags: mergeUniqueTags(prev.tags, inc.tags),
      watchCount: Math.max(prev.watchCount, inc.watchCount),
    });
  }
  return dedupeSeriesHistoryItems(Array.from(byId.values())).slice(0, MAX_WATCH_HISTORY_ITEMS);
}

/**
 * Extracts a remote cover/poster URL from a detail page HTML snippet so exported
 * image-free watch history records can lazily restore covers when scrolled into view.
 */
export function extractPosterUrlFromHtml(html: string, baseUrl: string): string | null {
  return extractPosterCandidatesFromHtml(html, baseUrl)[0] ?? null;
}

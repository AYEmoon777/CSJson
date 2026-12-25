export type WatchHistoryFilter = 'all' | 'in_progress' | 'completed' | 'series';
export type WatchHistoryLayout = 'large' | 'grid';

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
  useProxy?: boolean;
  requiresChallenge?: boolean;
  lastSource?: 'direct' | 'silent_sniff' | 'browser_verify';
  currentTimeSeconds?: number;
  durationSeconds?: number;
  incrementWatchCount?: boolean;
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

export function buildWatchHistoryKey(input: {
  detailUrl?: string;
  pageUrl?: string;
  streamUrl?: string;
  episodeLabel?: string;
  siteUrl?: string;
  title?: string;
}): string {
  const ep = (input.episodeLabel || '').trim().toLowerCase();
  const baseUrl =
    normalizeStableUrl(input.detailUrl) ||
    normalizeStableUrl(input.pageUrl) ||
    normalizeStableUrl(input.streamUrl);
  if (baseUrl) {
    return ep ? `${baseUrl}::ep:${ep}` : baseUrl;
  }
  const site = normalizeStableUrl(input.siteUrl) || 'unknown';
  const title = (input.title || 'untitled').trim().toLowerCase();
  return ep ? `${site}::${title}::ep:${ep}` : `${site}::${title}`;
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

function sanitizeHistoryItem(raw: WatchHistoryItem): WatchHistoryItem {
  const metrics = computeProgressMetrics(raw.currentTimeSeconds, raw.durationSeconds);
  return {
    ...raw,
    id: raw.id || buildWatchHistoryKey(raw),
    title: (raw.title || '未命名影片').trim(),
    currentTimeSeconds: metrics.currentTimeSeconds,
    durationSeconds: metrics.durationSeconds,
    progressRatio: metrics.progressRatio,
    completed: metrics.completed,
    watchCount: Math.max(1, Math.floor(raw.watchCount || 1)),
    notes: mergeUniqueNotes(raw.notes),
  };
}

export function upsertWatchHistory(
  items: WatchHistoryItem[],
  input: WatchHistoryUpsertInput,
  maxItems = MAX_WATCH_HISTORY_ITEMS
): { items: WatchHistoryItem[]; record: WatchHistoryItem } {
  const nowIso = input.nowIso || new Date().toISOString();
  const id = input.id || buildWatchHistoryKey(input);
  const existingIndex = items.findIndex((item) => item.id === id);
  const existing = existingIndex >= 0 ? items[existingIndex] : undefined;

  const incomingCur =
    typeof input.currentTimeSeconds === 'number' && Number.isFinite(input.currentTimeSeconds)
      ? input.currentTimeSeconds
      : undefined;
  const incomingDur =
    typeof input.durationSeconds === 'number' && Number.isFinite(input.durationSeconds)
      ? input.durationSeconds
      : undefined;

  const nextCur =
    incomingCur !== undefined && (incomingCur > 0 || !existing || existing.currentTimeSeconds <= 0)
      ? incomingCur
      : existing?.currentTimeSeconds ?? 0;
  const nextDur =
    incomingDur !== undefined && incomingDur > 0
      ? incomingDur
      : existing?.durationSeconds ?? 0;

  const metrics = computeProgressMetrics(nextCur, nextDur);
  const cleanTitle = sanitizeOptionalString(input.title) || existing?.title || '未命名影片';

  const record: WatchHistoryItem = {
    id,
    title: cleanTitle,
    siteId: sanitizeOptionalString(input.siteId) ?? existing?.siteId,
    siteName: sanitizeOptionalString(input.siteName) ?? existing?.siteName,
    siteUrl: sanitizeOptionalString(input.siteUrl) ?? existing?.siteUrl,
    detailUrl: sanitizeOptionalString(input.detailUrl) ?? existing?.detailUrl,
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
    episodeLabel: sanitizeOptionalString(input.episodeLabel) ?? existing?.episodeLabel,
    lineName: sanitizeOptionalString(input.lineName) ?? existing?.lineName,
    isSeries: input.isSeries ?? existing?.isSeries,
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
    notes: mergeUniqueNotes(existing?.notes, input.notes),
  };

  const withoutExisting =
    existingIndex >= 0
      ? [...items.slice(0, existingIndex), ...items.slice(existingIndex + 1)]
      : items;

  const next = [record, ...withoutExisting].slice(0, Math.max(1, maxItems));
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
  filter: WatchHistoryFilter
): WatchHistoryItem[] {
  const q = (query || '').trim().toLowerCase();
  return items.filter((item) => {
    if (filter === 'in_progress' && item.completed) return false;
    if (filter === 'completed' && !item.completed) return false;
    if (filter === 'series' && !item.isSeries && !item.episodeLabel) return false;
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
    return parsed
      .filter((entry): entry is WatchHistoryItem => Boolean(entry && typeof entry === 'object' && entry.title))
      .map(sanitizeHistoryItem)
      .sort((a, b) => (Date.parse(b.lastWatchedAt) || 0) - (Date.parse(a.lastWatchedAt) || 0))
      .slice(0, MAX_WATCH_HISTORY_ITEMS);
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
  useProxy?: boolean;
  requiresChallenge?: boolean;
  currentTimeSeconds: number;
  durationSeconds: number;
  progressRatio: number;
  completed: boolean;
  watchCount: number;
  firstWatchedAt: string;
  lastWatchedAt: string;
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
      ...(item.useProxy !== undefined ? { useProxy: item.useProxy } : {}),
      ...(item.requiresChallenge !== undefined ? { requiresChallenge: item.requiresChallenge } : {}),
      currentTimeSeconds: metrics.currentTimeSeconds,
      durationSeconds: metrics.durationSeconds,
      progressRatio: metrics.progressRatio,
      completed: metrics.completed,
      watchCount: Math.max(1, Math.floor(item.watchCount || 1)),
      firstWatchedAt: item.firstWatchedAt || nowIso,
      lastWatchedAt: item.lastWatchedAt || nowIso,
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
      // Preserve any already-resolved posterUrl or streamUrl on merge
      posterUrl: newer.posterUrl || older.posterUrl,
      streamUrl: newer.streamUrl || older.streamUrl,
      watchCount: Math.max(prev.watchCount, inc.watchCount),
    });
  }
  return Array.from(byId.values())
    .sort((a, b) => (Date.parse(b.lastWatchedAt) || 0) - (Date.parse(a.lastWatchedAt) || 0))
    .slice(0, MAX_WATCH_HISTORY_ITEMS);
}

/**
 * Extracts a remote cover/poster URL from a detail page HTML snippet so exported
 * image-free watch history records can lazily restore covers when scrolled into view.
 */
export function extractPosterUrlFromHtml(html: string, baseUrl: string): string | null {
  if (!html) return null;
  const resolve = (raw?: string): string | null => {
    const cleaned = (raw || '').trim().replace(/&amp;/g, '&');
    if (!cleaned || cleaned.startsWith('data:') || cleaned.startsWith('javascript:')) return null;
    if (/logo|icon|avatar|favicon|placeholder|loading|spinner|blank\./i.test(cleaned)) return null;
    try {
      const abs = new URL(cleaned, baseUrl).toString();
      return /^https?:\/\//i.test(abs) ? abs : null;
    } catch {
      return null;
    }
  };

  const metaPatterns = [
    /<meta[^>]+(?:property|name)=["'](?:og:image|og:image:secure_url|twitter:image|twitter:image:src)["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|og:image:secure_url|twitter:image|twitter:image:src)["']/i,
  ];
  for (const re of metaPatterns) {
    const m = html.match(re);
    const url = resolve(m?.[1]);
    if (url) return url;
  }

  // Fallback: JSON-LD thumbnailUrl / image
  const jsonThumb = html.match(/"(?:thumbnailUrl|poster|image)"\s*:\s*"(https?:[^"]+)"/i);
  if (jsonThumb?.[1]) {
    const url = resolve(jsonThumb[1].replace(/\\\//g, '/'));
    if (url) return url;
  }

  // Fallback: first plausible poster/cover <img>
  const imgMatches = html.matchAll(
    /<img[^>]+(?:data-src|data-original|data-lazy-src|src)=["']([^"']+)["'][^>]*>/gi
  );
  for (const m of imgMatches) {
    const url = resolve(m[1]);
    if (url && /\.(?:jpe?g|png|webp|avif)(?:[?#]|$)/i.test(url)) {
      return url;
    }
  }
  return null;
}

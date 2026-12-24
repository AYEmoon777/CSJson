/**
 * Pure TypeScript async concurrency pool & in-flight deduplicator for
 * non-blocking multi-video playback verification.
 */

export const DEFAULT_VERIFY_CONCURRENCY = 6;
export const DEFAULT_SEARCH_PAGE_SIZE = 5;
export const MIN_SEARCH_PAGE_SIZE = 1;
export const MAX_SEARCH_PAGE_SIZE = 20;

export function clampSearchPageSize(raw: number | string | null | undefined): number {
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(num)) return DEFAULT_SEARCH_PAGE_SIZE;
  return Math.min(MAX_SEARCH_PAGE_SIZE, Math.max(MIN_SEARCH_PAGE_SIZE, Math.round(num)));
}

export interface VerifyQueueSnapshot {
  activeKeys: string[];
  queuedKeys: string[];
  totalActive: number;
  totalQueued: number;
}

export class QueueCancelledError extends Error {
  constructor(message = '已取消排队解析') {
    super(message);
    this.name = 'QueueCancelledError';
  }
}

interface PendingTask<T> {
  key: string;
  run: () => Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
  promise: Promise<T>;
}

export interface AsyncVerifyPool<T> {
  concurrency: number;
  enqueue: (key: string, run: () => Promise<T>) => Promise<T>;
  cancelQueued: () => number;
  getSnapshot: () => VerifyQueueSnapshot;
  subscribe: (listener: (snapshot: VerifyQueueSnapshot) => void) => () => void;
  isRunningOrQueued: (key: string) => boolean;
  getQueuePosition: (key: string) => number;
}

/**
 * Bounded FIFO async pool with per-key in-flight deduplication.
 * - Up to `concurrency` tasks run simultaneously without blocking the UI.
 * - Enqueueing a key that is already running or queued returns the existing Promise.
 * - `cancelQueued()` drops waiting tasks while leaving in-flight tasks untouched.
 */
export function createAsyncVerifyPool<T = void>(options?: {
  concurrency?: number;
}): AsyncVerifyPool<T> {
  const concurrency = Math.max(1, Math.min(20, Math.round(options?.concurrency ?? DEFAULT_VERIFY_CONCURRENCY)));
  const active = new Map<string, Promise<T>>();
  const queued: PendingTask<T>[] = [];
  const queuedByKey = new Map<string, PendingTask<T>>();
  const listeners = new Set<(snapshot: VerifyQueueSnapshot) => void>();

  const buildSnapshot = (): VerifyQueueSnapshot => ({
    activeKeys: Array.from(active.keys()),
    queuedKeys: queued.map((t) => t.key),
    totalActive: active.size,
    totalQueued: queued.length,
  });

  const emit = () => {
    const snap = buildSnapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  };

  const pump = () => {
    while (active.size < concurrency && queued.length > 0) {
      const next = queued.shift()!;
      queuedByKey.delete(next.key);
      const wrapped = (async () => {
        try {
          return await next.run();
        } finally {
          active.delete(next.key);
          emit();
          pump();
        }
      })();
      active.set(next.key, next.promise);
      wrapped.then(next.resolve, next.reject);
    }
    emit();
  };

  const enqueue = (key: string, run: () => Promise<T>): Promise<T> => {
    const existingActive = active.get(key);
    if (existingActive) return existingActive;
    const existingQueued = queuedByKey.get(key);
    if (existingQueued) return existingQueued.promise;

    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    const entry: PendingTask<T> = { key, run, resolve, reject, promise };
    queued.push(entry);
    queuedByKey.set(key, entry);
    pump();
    return promise;
  };

  const cancelQueued = (): number => {
    if (queued.length === 0) return 0;
    const dropped = queued.splice(0, queued.length);
    queuedByKey.clear();
    for (const task of dropped) {
      task.reject(new QueueCancelledError());
    }
    emit();
    return dropped.length;
  };

  return {
    concurrency,
    enqueue,
    cancelQueued,
    getSnapshot: buildSnapshot,
    subscribe(listener) {
      listeners.add(listener);
      listener(buildSnapshot());
      return () => {
        listeners.delete(listener);
      };
    },
    isRunningOrQueued(key: string) {
      return active.has(key) || queuedByKey.has(key);
    },
    getQueuePosition(key: string) {
      if (active.has(key)) return 0;
      const idx = queued.findIndex((t) => t.key === key);
      return idx >= 0 ? idx + 1 : -1;
    },
  };
}

/**
 * Lightweight concurrency limiter useful for throttling heavy WebView/browser sniff
 * fallbacks while keeping fast HTTP decryption workers unblocked.
 */
export function createSemaphore(maxPermits: number) {
  const limit = Math.max(1, Math.round(maxPermits));
  let inUse = 0;
  const waiters: Array<() => void> = [];

  return async function withPermit<R>(fn: () => Promise<R>): Promise<R> {
    if (inUse >= limit) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
    inUse += 1;
    try {
      return await fn();
    } finally {
      inUse -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

export interface RankableRouteLike {
  streamUrl: string;
  streamType: 'hls' | 'mp4' | 'dash';
  playable: boolean;
  isAdSuspect?: boolean;
  isShortClip?: boolean;
  isLiveStream?: boolean;
  durationSeconds?: number;
  segmentCount?: number;
  decryptLatencyMs?: number;
  responseLatencyMs?: number;
  videoSpec?: {
    qualityLabel?: string;
    width?: number;
    height?: number;
    bandwidthBps?: number;
  };
}

export function getRouteTotalLatencyMs(route: Pick<RankableRouteLike, 'decryptLatencyMs' | 'responseLatencyMs'>): number | undefined {
  const hasResp = typeof route.responseLatencyMs === 'number' && Number.isFinite(route.responseLatencyMs);
  const hasDec = typeof route.decryptLatencyMs === 'number' && Number.isFinite(route.decryptLatencyMs);
  if (hasResp && hasDec) return Math.round(route.decryptLatencyMs! + route.responseLatencyMs!);
  if (hasResp) return Math.round(route.responseLatencyMs!);
  if (hasDec) return Math.round(route.decryptLatencyMs!);
  return undefined;
}

export function formatLatencyLabel(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 2)}s`;
  return `${Math.round(ms)}ms`;
}

export function getLatencyTone(ms?: number): 'fast' | 'medium' | 'slow' | 'unknown' {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'unknown';
  if (ms < 800) return 'fast';
  if (ms <= 2200) return 'medium';
  return 'slow';
}

function routeQualityScore(route: RankableRouteLike): number {
  const s = route.videoSpec;
  if (!s) return 0;
  const shortEdge = s.width && s.height ? Math.min(s.width, s.height) : s.height || s.width || 0;
  if (shortEdge > 0) return shortEdge * 1000 + Math.round((s.bandwidthBps || 0) / 100_000);
  const ql = s.qualityLabel || '';
  if (ql === '4K') return 2160 * 1000;
  const n = Number.parseInt(ql.replace(/[^\d]/g, ''), 10) || 0;
  return n * 1000;
}

/**
 * Ranks stream routes cleanly by playability -> non-ad/non-live/full-VOD -> direct response latency ->
 * total latency (decrypt + response) -> quality/resolution.
 * When `preferSpeed` is true (default), faster healthy VOD streams take priority in numbering.
 */
export function rankRoutesBySpeedAndQuality<T extends RankableRouteLike>(
  routes: T[],
  options?: { preferSpeed?: boolean; isDisguised?: (route: T) => boolean }
): T[] {
  const preferSpeed = options?.preferSpeed !== false;
  const isDisguised = options?.isDisguised ?? (() => false);
  return [...routes].sort((a, b) => {
    if (a.playable !== b.playable) return Number(b.playable) - Number(a.playable);
    if (Boolean(a.isAdSuspect) !== Boolean(b.isAdSuspect)) {
      return Number(Boolean(a.isAdSuspect)) - Number(Boolean(b.isAdSuspect));
    }
    if (Boolean(a.isLiveStream) !== Boolean(b.isLiveStream)) {
      return Number(Boolean(a.isLiveStream)) - Number(Boolean(b.isLiveStream));
    }
    if (Boolean(a.isShortClip) !== Boolean(b.isShortClip)) {
      return Number(Boolean(a.isShortClip)) - Number(Boolean(b.isShortClip));
    }
    const dA = isDisguised(a);
    const dB = isDisguised(b);
    if (dA !== dB) return Number(dA) - Number(dB);

    if (preferSpeed) {
      const rA = typeof a.responseLatencyMs === 'number' ? a.responseLatencyMs : Number.POSITIVE_INFINITY;
      const rB = typeof b.responseLatencyMs === 'number' ? b.responseLatencyMs : Number.POSITIVE_INFINITY;
      if (Number.isFinite(rA) || Number.isFinite(rB)) {
        if (Math.abs(rA - rB) >= 40) return rA - rB;
      }
      const tA = getRouteTotalLatencyMs(a) ?? Number.POSITIVE_INFINITY;
      const tB = getRouteTotalLatencyMs(b) ?? Number.POSITIVE_INFINITY;
      if (Number.isFinite(tA) || Number.isFinite(tB)) {
        if (Math.abs(tA - tB) >= 40) return tA - tB;
      }
    }

    const durA = a.durationSeconds ?? -1;
    const durB = b.durationSeconds ?? -1;
    if (Math.abs(durA - durB) >= 30) return durB - durA;

    const qA = routeQualityScore(a);
    const qB = routeQualityScore(b);
    if (qA !== qB) return qB - qA;

    return (a.streamType === 'hls' ? 0 : 1) - (b.streamType === 'hls' ? 0 : 1);
  });
}

export interface MergeableRouteLike extends RankableRouteLike {
  source?: 'http-decrypt' | 'browser-sniff';
  playlistStatus?: number;
  segmentStatus?: number;
  segmentMagic?: string;
  statusText?: string;
  errorReason?: string;
  lastProbedAt?: number;
}

/**
 * Merges a freshly probed route result back into its original route while protecting
 * real Chromium WebView captures (`source === 'browser-sniff'`) from false downgrades
 * caused by probe-side WAF/403/CORS/TLS limits. Confirmed ads, rolling live windows,
 * 404/410 expired URLs, and HTML-instead-of-M3U8 responses are still applied honestly.
 */
export function mergeProbedRouteResult<T extends MergeableRouteLike>(
  original: T,
  probed: T
): T {
  if (original.source !== 'browser-sniff' || !original.playable) {
    return probed;
  }
  if (probed.playable) {
    return probed;
  }
  // Confirmed ad, live-cam rolling window, or non-media HTML body
  if (
    probed.isAdSuspect ||
    probed.isLiveStream ||
    probed.segmentMagic === 'html-error'
  ) {
    return probed;
  }
  const status = probed.playlistStatus ?? probed.segmentStatus;
  // Confirmed missing/removed resource
  if (status === 404 || status === 410 || status === 451) {
    return probed;
  }
  const isProbeBlockedOrTransport =
    status === 403 ||
    status === 401 ||
    status === 429 ||
    status === 0 ||
    status === undefined ||
    (status >= 500 && status <= 599);
  if (!isProbeBlockedOrTransport) {
    return probed;
  }

  return {
    ...original,
    responseLatencyMs: probed.responseLatencyMs ?? original.responseLatencyMs,
    lastProbedAt: probed.lastProbedAt ?? Date.now(),
    playlistStatus: probed.playlistStatus,
    segmentStatus: probed.segmentStatus,
    errorReason: undefined,
    statusText:
      status && status > 0
        ? `内置浏览器已捕获（直连测速受限 HTTP ${status}，可点「预览试播」播放）`
        : '内置浏览器已捕获（直连测速受限/超时，可点「预览试播」播放）',
  };
}

export const DEFAULT_SILENT_SNIFF_CONCURRENCY = 2;

export interface SilentBatchSniffOptions<T, R> {
  concurrency?: number;
  shouldAbort?: () => boolean;
  isChallengeHit?: (result: R) => boolean;
  onItemDone?: (item: T, result: R, done: number, total: number) => void;
}

export interface SilentBatchSniffSummary<T, R> {
  results: Array<{ item: T; result: R }>;
  aborted: boolean;
  challengeHit: boolean;
  challengeItem?: T;
}

/**
 * Executes silent background WebView stream captures with strictly bounded concurrency
 * (default 2) so batch speed tests never overwhelm mobile RAM/CPU, supports instant cancel,
 * and stops immediately when an interactive Cloudflare challenge is detected.
 */
export async function runSilentBatchSniff<T, R>(
  items: T[],
  worker: (item: T) => Promise<R>,
  options?: SilentBatchSniffOptions<T, R>
): Promise<SilentBatchSniffSummary<T, R>> {
  const total = items.length;
  const results: Array<{ item: T; result: R }> = [];
  if (total === 0) {
    return { results, aborted: false, challengeHit: false };
  }
  const concurrency = Math.max(
    1,
    Math.min(4, Math.round(options?.concurrency ?? DEFAULT_SILENT_SNIFF_CONCURRENCY))
  );
  let cursor = 0;
  let done = 0;
  let aborted = false;
  let challengeHit = false;
  let challengeItem: T | undefined;

  const shouldStop = () => aborted || challengeHit || Boolean(options?.shouldAbort?.());

  const runWorker = async () => {
    while (!shouldStop()) {
      const idx = cursor++;
      if (idx >= total) break;
      const item = items[idx];
      const result = await worker(item);
      results.push({ item, result });
      done += 1;
      if (options?.isChallengeHit?.(result) && !challengeHit) {
        challengeHit = true;
        challengeItem = item;
      }
      options?.onItemDone?.(item, result, done, total);
    }
  };

  const workerCount = Math.min(concurrency, total);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (!challengeHit && options?.shouldAbort?.()) {
    aborted = true;
  }
  return {
    results,
    aborted,
    challengeHit,
    ...(challengeItem !== undefined ? { challengeItem } : {}),
  };
}

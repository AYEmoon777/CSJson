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

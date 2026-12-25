import Hls from 'hls.js';
import {
  createCapacitorHlsLoaderClass,
  getNativeHttpClient,
} from './hlsNativeBridge';
import type { CapturedStreamHeaders } from '../types/cloudstream';

export const SLICE_INITIAL_COUNT = 5;
export const SLICE_MAX_BATCH = 20;
export const SLICE_MIN_BATCH = 1;

export interface VideoSliceItem {
  id: string;
  index: number;
  timeSeconds: number;
  timeLabel: string;
  width: number;
  height: number;
  blobUrl: string;
  blobSizeBytes: number;
  capturedAt: number;
}

export interface SliceCaptureRange {
  startSeconds?: number;
  endSeconds?: number;
}

export type SlicePresetMode = 'random_full' | 'intro_highlight' | 'climax_even' | 'custom';

export interface CaptureSlicesParams {
  src: string;
  streamType: 'hls' | 'mp4' | 'dash';
  count: number;
  durationHintSeconds?: number;
  startIndex: number;
  range?: SliceCaptureRange;
  presetMode?: SlicePresetMode;
  existingTimes?: number[];
  requestHeaders?: CapturedStreamHeaders;
  useProxy?: boolean;
  signal?: AbortSignal;
  onDurationResolved?: (durationSeconds: number) => void;
  onProgress?: (done: number, total: number, currentTimeLabel: string) => void;
  onSlice: (slice: VideoSliceItem, done: number, total: number) => void;
}

export interface CaptureSlicesResult {
  capturedCount: number;
  durationSeconds?: number;
  aborted: boolean;
  error?: string;
}

export function clampSliceBatchCount(raw: number): number {
  if (!Number.isFinite(raw)) return SLICE_INITIAL_COUNT;
  return Math.max(SLICE_MIN_BATCH, Math.min(SLICE_MAX_BATCH, Math.round(raw)));
}

export function formatSliceTime(rawSeconds: number): string {
  if (!Number.isFinite(rawSeconds) || rawSeconds < 0) return '00:00';
  const total = Math.floor(rawSeconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function formatBlobSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function parseSliceTimeInput(raw: string): number | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const parts = trimmed.split(':').map((p) => p.trim());
  if (parts.length < 2 || parts.length > 3) return null;
  if (parts.some((p) => !/^\d+(?:\.\d+)?$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (nums.length === 2) {
    return nums[0] * 60 + nums[1];
  }
  return nums[0] * 3600 + nums[1] * 60 + nums[2];
}

export function resolvePresetRange(
  durationSeconds: number,
  presetMode: SlicePresetMode
): { startSeconds: number; endSeconds: number } {
  const safeDur = Math.max(1, durationSeconds);
  const edgePad = safeDur > 40 ? Math.min(8, safeDur * 0.02) : 0.5;
  if (presetMode === 'intro_highlight') {
    const end = Math.min(safeDur - 0.5, Math.max(Math.min(safeDur * 0.18, 420), Math.min(safeDur * 0.25, 45)));
    return {
      startSeconds: Math.min(edgePad, Math.max(0, end - 1)),
      endSeconds: Math.max(1, end),
    };
  }
  if (presetMode === 'climax_even') {
    return {
      startSeconds: safeDur * 0.18,
      endSeconds: Math.max(safeDur * 0.18 + 1, safeDur * 0.92),
    };
  }
  return {
    startSeconds: edgePad,
    endSeconds: Math.max(edgePad + 0.5, safeDur - edgePad),
  };
}

/**
 * Generates completely random (unsorted) timestamps inside [start, end],
 * keeping reasonable spacing away from existing timestamps when the span allows.
 */
export function pickRandomSliceTimes(
  durationSeconds: number,
  rawCount: number,
  options?: {
    startSeconds?: number;
    endSeconds?: number;
    existingTimes?: number[];
    rng?: () => number;
  }
): number[] {
  const count = clampSliceBatchCount(rawCount);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 1) return [];

  const rng = options?.rng || Math.random;
  const defaultPadStart = durationSeconds > 40 ? Math.min(8, durationSeconds * 0.02) : 0.5;
  const defaultPadEnd = durationSeconds > 40 ? Math.min(8, durationSeconds * 0.02) : 0.5;

  let start =
    typeof options?.startSeconds === 'number' && Number.isFinite(options.startSeconds)
      ? Math.max(0, Math.min(durationSeconds - 0.5, options.startSeconds))
      : defaultPadStart;
  let end =
    typeof options?.endSeconds === 'number' && Number.isFinite(options.endSeconds)
      ? Math.max(start + 0.5, Math.min(durationSeconds - 0.25, options.endSeconds))
      : Math.max(start + 0.5, durationSeconds - defaultPadEnd);

  if (end <= start) {
    start = 0;
    end = Math.max(0.5, durationSeconds - 0.25);
  }

  const span = Math.max(0.5, end - start);
  const existing = (options?.existingTimes || []).filter(
    (t) => Number.isFinite(t) && t >= 0 && t <= durationSeconds
  );
  const idealGap = Math.max(1, span / Math.max(count + existing.length + 2, 4));
  const picked: number[] = [];

  for (let i = 0; i < count; i++) {
    let chosen: number | null = null;
    for (let attempt = 0; attempt < 28; attempt++) {
      const gapScale = attempt < 12 ? 0.65 : attempt < 20 ? 0.3 : 0.08;
      const minGap = idealGap * gapScale;
      const candidate = Number((start + rng() * span).toFixed(2));
      const tooClose =
        picked.some((p) => Math.abs(p - candidate) < minGap) ||
        existing.some((e) => Math.abs(e - candidate) < minGap);
      if (!tooClose) {
        chosen = candidate;
        break;
      }
    }
    if (chosen === null) {
      chosen = Number((start + rng() * span).toFixed(2));
    }
    picked.push(Math.max(start, Math.min(end, chosen)));
  }

  return picked;
}

/**
 * Picks timestamps according to the selected preset mode.
 * - `climax_even`: evenly spaced across the core climax arc (18%–92%) with subtle jitter to avoid duplicates.
 * - `intro_highlight`: random timestamps inside the opening highlight zone (first ~18%, capped cleanly).
 * - `random_full` / `custom`: unsorted random timestamps across the requested range.
 */
export function pickSliceTimes(
  durationSeconds: number,
  rawCount: number,
  options?: {
    presetMode?: SlicePresetMode;
    startSeconds?: number;
    endSeconds?: number;
    existingTimes?: number[];
    rng?: () => number;
  }
): number[] {
  const mode: SlicePresetMode = options?.presetMode || 'random_full';
  const count = clampSliceBatchCount(rawCount);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 1) return [];

  const hasExplicitRange =
    typeof options?.startSeconds === 'number' || typeof options?.endSeconds === 'number';
  const presetRange = resolvePresetRange(durationSeconds, mode);
  const start =
    hasExplicitRange && typeof options?.startSeconds === 'number'
      ? Math.max(0, Math.min(durationSeconds - 0.5, options.startSeconds))
      : presetRange.startSeconds;
  const end =
    hasExplicitRange && typeof options?.endSeconds === 'number'
      ? Math.max(start + 0.5, Math.min(durationSeconds - 0.25, options.endSeconds))
      : Math.max(start + 0.5, presetRange.endSeconds);

  if (mode === 'climax_even') {
    const rng = options?.rng || Math.random;
    const span = Math.max(0.5, end - start);
    const step = span / count;
    const existing = options?.existingTimes || [];
    const results: number[] = [];
    for (let i = 0; i < count; i++) {
      const slotStart = start + i * step;
      let candidate = slotStart + step * (0.2 + rng() * 0.6);
      if (existing.some((t) => Math.abs(t - candidate) < Math.min(3, step * 0.2))) {
        candidate = slotStart + step * (0.1 + rng() * 0.8);
      }
      results.push(Number(Math.max(start, Math.min(end, candidate)).toFixed(2)));
    }
    return results;
  }

  return pickRandomSliceTimes(durationSeconds, count, {
    startSeconds: start,
    endSeconds: end,
    existingTimes: options?.existingTimes,
    rng: options?.rng,
  });
}

export function revokeSliceItems(items: VideoSliceItem[] | undefined): void {
  if (!items || items.length === 0) return;
  for (const item of items) {
    if (item.blobUrl && item.blobUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(item.blobUrl);
      } catch {
        // ignore revoke errors
      }
    }
  }
}

function waitForEvent(
  target: HTMLVideoElement,
  eventName: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      target.removeEventListener(eventName, onEvent);
      target.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const onEvent = () => finish(true);
    const onError = () => finish(false);
    const onAbort = () => finish(false);
    const timer = window.setTimeout(() => finish(false), timeoutMs);
    target.addEventListener(eventName, onEvent, { once: true });
    target.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitFrameDecoded(video: HTMLVideoElement, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const rvfc = (video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    }).requestVideoFrameCallback;
    if (typeof rvfc === 'function') {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      }, 170);
      rvfc.call(video, () => {
        if (!settled) {
          settled = true;
          window.clearTimeout(timer);
          resolve();
        }
      });
      return;
    }
    window.requestAnimationFrame(() => {
      window.setTimeout(resolve, 40);
    });
  });
}

function exportCanvasLosslessPng(
  canvas: HTMLCanvasElement
): Promise<{ blobUrl: string; size: number } | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            resolve(null);
            return;
          }
          resolve({ blobUrl: URL.createObjectURL(blob), size: blob.size });
        },
        'image/png'
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Silently loads a decrypted HLS/MP4 stream into a detached muted video element,
 * seeks using low-heat chronological scheduling over random/preset target timestamps,
 * and exports lossless native-resolution PNG blobs.
 */
export async function captureVideoFrameSlices(
  params: CaptureSlicesParams
): Promise<CaptureSlicesResult> {
  const count = clampSliceBatchCount(params.count);
  const { signal, src, streamType } = params;

  if (!src || signal?.aborted) {
    return { capturedCount: 0, aborted: Boolean(signal?.aborted) };
  }

  const video = document.createElement('video');
  video.muted = true;
  video.defaultMuted = true;
  video.volume = 0;
  video.playsInline = true;
  video.preload = 'metadata';
  video.crossOrigin = 'anonymous';
  video.setAttribute('playsinline', '');
  video.setAttribute('muted', '');
  // Keep detached/offscreen so it never shifts layout or flashes on screen
  video.style.position = 'fixed';
  video.style.left = '-9999px';
  video.style.top = '-9999px';
  video.style.width = '1px';
  video.style.height = '1px';
  video.style.opacity = '0';
  video.style.pointerEvents = 'none';
  document.body.appendChild(video);

  let hls: Hls | null = null;
  let canvas: HTMLCanvasElement | null = null;
  let capturedCount = 0;
  let resolvedDuration = params.durationHintSeconds;

  const cleanup = () => {
    if (hls) {
      try {
        hls.destroy();
      } catch {
        // ignore
      }
      hls = null;
    }
    if (canvas) {
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch {
        // ignore
      }
      canvas = null;
    }
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore
    }
    try {
      video.remove();
    } catch {
      // ignore
    }
  };

  try {
    const useCapacitorLoader =
      Boolean(getNativeHttpClient()) && /^https?:\/\//i.test(src);

    if (streamType === 'hls' && Hls.isSupported()) {
      const CustomLoader = useCapacitorLoader
        ? createCapacitorHlsLoaderClass(params.requestHeaders, undefined, {
            useProxy: params.useProxy,
          })
        : undefined;

      hls = new Hls({
        enableWorker: false,
        lowLatencyMode: false,
        autoStartLoad: true,
        // Low-heat & low-bandwidth buffering: keep only a tiny window around each seek
        maxBufferLength: 4,
        maxMaxBufferLength: 8,
        maxBufferSize: 6 * 1000 * 1000,
        backBufferLength: 0,
        fragLoadingMaxRetry: 1,
        manifestLoadingMaxRetry: 1,
        ...(CustomLoader
          ? {
              loader: CustomLoader as unknown as typeof Hls.DefaultConfig.loader,
            }
          : {}),
      });

      const manifestReady = await new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (ok: boolean) => {
          if (done) return;
          done = true;
          window.clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(ok);
        };
        const onAbort = () => finish(false);
        const timer = window.setTimeout(() => finish(false), 12000);
        signal?.addEventListener('abort', onAbort, { once: true });

        hls!.on(Hls.Events.MANIFEST_PARSED, () => finish(true));
        hls!.on(Hls.Events.ERROR, (_e, data) => {
          if (data.fatal) finish(false);
        });
        hls!.loadSource(src);
        hls!.attachMedia(video);
      });

      if (!manifestReady || signal?.aborted) {
        return {
          capturedCount: 0,
          aborted: Boolean(signal?.aborted),
          error: signal?.aborted ? undefined : '切片初始化失败：HLS 清单加载超时或受阻',
        };
      }

      if (video.readyState < 1) {
        await waitForEvent(video, 'loadedmetadata', 8000, signal);
      }
    } else {
      video.src = src;
      const metaOk = await waitForEvent(video, 'loadedmetadata', 11000, signal);
      if (!metaOk || signal?.aborted) {
        return {
          capturedCount: 0,
          aborted: Boolean(signal?.aborted),
          error: signal?.aborted ? undefined : '切片初始化失败：视频元数据加载失败',
        };
      }
    }

    // Some HLS streams report duration only after the first media fragment loads
    if (!Number.isFinite(video.duration) || video.duration <= 1) {
      await sleepAbortable(450, signal);
    }
    if (Number.isFinite(video.duration) && video.duration > 1) {
      resolvedDuration = video.duration;
    }

    if (!resolvedDuration || !Number.isFinite(resolvedDuration) || resolvedDuration <= 1) {
      return {
        capturedCount: 0,
        aborted: Boolean(signal?.aborted),
        error: '无法读取该视频总时长，暂不支持随机跳帧切片',
      };
    }

    params.onDurationResolved?.(resolvedDuration);

    const rawTargets = pickSliceTimes(resolvedDuration, count, {
      presetMode: params.presetMode,
      startSeconds: params.range?.startSeconds,
      endSeconds: params.range?.endSeconds,
      existingTimes: params.existingTimes,
    });

    if (rawTargets.length === 0) {
      return {
        capturedCount: 0,
        durationSeconds: resolvedDuration,
        aborted: Boolean(signal?.aborted),
        error: '选定时间区间过短，无法生成随机切片',
      };
    }

    // Sort internal seek schedule chronologically to reuse buffered HLS segments (faster + much cooler)
    const decodeQueue = [...rawTargets].sort((a, b) => a - b);

    canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: false });
    if (!ctx) {
      return {
        capturedCount: 0,
        durationSeconds: resolvedDuration,
        aborted: false,
        error: '浏览器不支持 Canvas 帧提取',
      };
    }

    let taintedError = false;
    let consecutiveMisses = 0;

    for (let i = 0; i < decodeQueue.length; i++) {
      if (signal?.aborted) break;

      // Throttle gracefully if tab is backgrounded to avoid wasting battery/heat
      if (typeof document !== 'undefined' && document.hidden) {
        await sleepAbortable(320, signal);
        if (signal?.aborted) break;
      }

      const targetSec = decodeQueue[i];
      const timeLabel = formatSliceTime(targetSec);
      params.onProgress?.(i, decodeQueue.length, timeLabel);

      const seekPromise = waitForEvent(video, 'seeked', 8500, signal);
      try {
        video.currentTime = targetSec;
      } catch {
        consecutiveMisses += 1;
        if (consecutiveMisses >= 3) break;
        continue;
      }
      const seekOk = await seekPromise;
      if (signal?.aborted) break;
      if (!seekOk) {
        consecutiveMisses += 1;
        if (consecutiveMisses >= 3) break;
        continue;
      }

      if (video.readyState < 2) {
        await waitForEvent(video, 'canplay', 4500, signal);
        if (signal?.aborted) break;
      }
      await waitFrameDecoded(video, signal);
      if (signal?.aborted) break;

      // Pause immediately so the hardware decoder cools down during PNG compression
      try {
        video.pause();
      } catch {
        // ignore
      }

      const w = video.videoWidth;
      const h = video.videoHeight;
      if (!w || !h) {
        consecutiveMisses += 1;
        continue;
      }

      consecutiveMisses = 0;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, 0, 0, w, h);

      // Cooperative yield keeps scrolling and touch gestures jank-free
      await sleepAbortable(0, signal);
      if (signal?.aborted) break;

      const exported = await exportCanvasLosslessPng(canvas);
      if (!exported) {
        taintedError = true;
        break;
      }

      capturedCount += 1;
      const slice: VideoSliceItem = {
        id: `slice_${Date.now()}_${params.startIndex + capturedCount}_${Math.random()
          .toString(36)
          .slice(2, 6)}`,
        index: params.startIndex + capturedCount,
        timeSeconds: targetSec,
        timeLabel,
        width: w,
        height: h,
        blobUrl: exported.blobUrl,
        blobSizeBytes: exported.size,
        capturedAt: Date.now(),
      };
      params.onSlice(slice, i + 1, decodeQueue.length);

      // Short thermal breather between frames keeps mobile CPU cool
      if (i < decodeQueue.length - 1) {
        await sleepAbortable(65, signal);
      }
    }

    if (taintedError && capturedCount === 0) {
      return {
        capturedCount: 0,
        durationSeconds: resolvedDuration,
        aborted: false,
        error: '该播放源受跨域限制无法直接导出无损原图，请先通过内置代理或切换线路后重试',
      };
    }

    return {
      capturedCount,
      durationSeconds: resolvedDuration,
      aborted: Boolean(signal?.aborted),
      ...(capturedCount === 0 && !signal?.aborted
        ? { error: '未能成功截取有效画面帧，可点击重试或调整时间区间' }
        : {}),
    };
  } finally {
    cleanup();
  }
}

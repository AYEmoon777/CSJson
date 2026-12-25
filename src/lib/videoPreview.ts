import Hls from 'hls.js';
import {
  createCapacitorHlsLoaderClass,
  getNativeHttpClient,
} from './hlsNativeBridge';
import { formatSliceTime } from './videoSlices';
import type { CapturedStreamHeaders } from '../types/cloudstream';

export type PreviewMode = 'smart' | 'even';

export interface PreviewHighlightSegment {
  index: number;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  startLabel: string;
  tag: '开场' | '铺垫' | '精彩' | '高潮' | '尾声' | '精选';
  score: number;
}

export interface PreviewFrameScore {
  timeSeconds: number;
  lumaMean: number;
  contrast: number;
  saturation: number;
  sharpness: number;
  motionDelta: number;
  score: number;
}

export interface PreviewGenerationProgress {
  stage: 'analyzing' | 'recording' | 'finalizing' | 'ready';
  percent: number;
  currentSegment?: number;
  totalSegments?: number;
  text: string;
}

export interface GeneratedPreviewReel {
  mode: PreviewMode;
  kind: 'stitched' | 'storyboard';
  previewUrl?: string;
  mimeType?: string;
  fileSizeBytes?: number;
  totalDurationSeconds: number;
  segments: PreviewHighlightSegment[];
  notice?: string;
  createdAt: number;
}

export interface GeneratePreviewParams {
  src: string;
  streamType: 'hls' | 'mp4' | 'dash';
  mode: PreviewMode;
  targetTotalSeconds: number; // e.g., 15 | 30 | 45
  clipDurationSeconds?: number; // default 3.5s
  durationHintSeconds?: number;
  requestHeaders?: CapturedStreamHeaders;
  useProxy?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: PreviewGenerationProgress) => void;
}

/**
 * Pure heuristic visual quality & dynamism scorer over a small downscaled RGBA frame buffer.
 * Favors well-exposed, colorful, sharp, high-contrast shots and penalizes black fades / flat frames.
 */
export function scoreImageRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  prevRgba?: Uint8ClampedArray
): Omit<PreviewFrameScore, 'timeSeconds'> {
  const pixelCount = Math.max(1, width * height);
  let lumaSum = 0;
  let lumaSqSum = 0;
  let satSum = 0;
  let motionSum = 0;
  let edgeSum = 0;
  let edgeCount = 0;

  // Subsample slightly for low CPU cost even on small canvases
  const lumas = new Float32Array(pixelCount);

  for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    lumas[i] = luma;
    lumaSum += luma;
    lumaSqSum += luma * luma;

    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC > 8 ? (maxC - minC) / maxC : 0;
    satSum += sat;

    if (prevRgba && prevRgba.length === rgba.length) {
      const dr = Math.abs(r - prevRgba[p]);
      const dg = Math.abs(g - prevRgba[p + 1]);
      const db = Math.abs(b - prevRgba[p + 2]);
      motionSum += (dr + dg + db) / 3;
    }
  }

  for (let y = 0; y < height - 1; y += 2) {
    const row = y * width;
    for (let x = 0; x < width - 1; x += 2) {
      const idx = row + x;
      const gx = Math.abs(lumas[idx] - lumas[idx + 1]);
      const gy = Math.abs(lumas[idx] - lumas[idx + width]);
      edgeSum += gx + gy;
      edgeCount += 1;
    }
  }

  const lumaMean = lumaSum / pixelCount;
  const variance = Math.max(0, lumaSqSum / pixelCount - lumaMean * lumaMean);
  const contrast = Math.sqrt(variance); // 0..128
  const saturation = satSum / pixelCount; // 0..1
  const sharpness = edgeCount > 0 ? edgeSum / edgeCount : 0; // 0..255
  const motionDelta = prevRgba ? motionSum / pixelCount : 0; // 0..255

  // Exposure curve: penalize very dark fades or whiteouts
  let exposureFactor = 1;
  if (lumaMean < 22) exposureFactor = Math.max(0.08, lumaMean / 22);
  else if (lumaMean < 42) exposureFactor = 0.55 + ((lumaMean - 22) / 20) * 0.45;
  else if (lumaMean > 235) exposureFactor = Math.max(0.15, (255 - lumaMean) / 20);
  else if (lumaMean > 210) exposureFactor = 0.65 + ((210 - lumaMean) / 25) * 0.35;

  const normContrast = Math.min(1, contrast / 62);
  const normSat = Math.min(1, saturation / 0.55);
  const normSharp = Math.min(1, sharpness / 28);
  const normMotion = Math.min(1, motionDelta / 22);

  const rawScore =
    normContrast * 0.3 +
    normSat * 0.28 +
    normSharp * 0.24 +
    normMotion * 0.18;

  const score = Number((rawScore * exposureFactor * 100).toFixed(2));
  return {
    lumaMean: Number(lumaMean.toFixed(1)),
    contrast: Number(contrast.toFixed(1)),
    saturation: Number(saturation.toFixed(3)),
    sharpness: Number(sharpness.toFixed(1)),
    motionDelta: Number(motionDelta.toFixed(1)),
    score,
  };
}

function resolveSegmentTag(
  index: number,
  total: number,
  score: number,
  maxScore: number,
  mode: PreviewMode
): PreviewHighlightSegment['tag'] {
  if (mode === 'even') return '精选';
  if (index === 0) return '开场';
  if (index === total - 1 && total >= 4) return '尾声';
  if (score >= maxScore * 0.88) return '高潮';
  if (index <= Math.floor(total * 0.35)) return '铺垫';
  return '精彩';
}

export function buildEvenSegments(
  durationSeconds: number,
  targetTotalSeconds: number,
  clipDurationSeconds = 3.5
): PreviewHighlightSegment[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 4) return [];
  const safeClip = Math.max(2, Math.min(6, clipDurationSeconds));
  const desiredCount = Math.max(
    2,
    Math.min(12, Math.round(targetTotalSeconds / safeClip))
  );
  const padStart = durationSeconds > 60 ? Math.min(12, durationSeconds * 0.04) : 1;
  const padEnd = durationSeconds > 60 ? Math.min(15, durationSeconds * 0.05) : 1;
  const usable = Math.max(safeClip, durationSeconds - padStart - padEnd - safeClip);
  const count = Math.min(desiredCount, Math.max(2, Math.floor(durationSeconds / safeClip)));
  const step = count > 1 ? usable / (count - 1) : 0;

  return Array.from({ length: count }, (_, idx) => {
    const start = Number(
      Math.max(0, Math.min(durationSeconds - safeClip, padStart + idx * step)).toFixed(2)
    );
    return {
      index: idx + 1,
      startSeconds: start,
      endSeconds: Number(Math.min(durationSeconds, start + safeClip).toFixed(2)),
      durationSeconds: safeClip,
      startLabel: formatSliceTime(start),
      tag: '精选',
      score: 50,
    };
  });
}

/**
 * Selects non-overlapping highlight segments spread across narrative acts
 * from scored candidate samples, returned in chronological order.
 */
export function selectHighlightSegments(
  scores: PreviewFrameScore[],
  durationSeconds: number,
  targetTotalSeconds: number,
  clipDurationSeconds = 3.5
): PreviewHighlightSegment[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 4) return [];
  const safeClip = Math.max(2, Math.min(6, clipDurationSeconds));
  const desiredCount = Math.max(
    2,
    Math.min(12, Math.round(targetTotalSeconds / safeClip))
  );

  if (scores.length === 0) {
    return buildEvenSegments(durationSeconds, targetTotalSeconds, safeClip);
  }

  const minGap = Math.max(safeClip * 1.6, durationSeconds / Math.max(desiredCount * 2.2, 4));
  const bucketCount = Math.min(desiredCount, Math.max(2, scores.length));
  const bucketSize = durationSeconds / bucketCount;
  const chosen: PreviewFrameScore[] = [];

  // First pick the top-scoring frame from each story arc bucket so preview covers the whole film
  for (let b = 0; b < bucketCount; b++) {
    const lo = b * bucketSize;
    const hi = (b + 1) * bucketSize;
    const inBucket = scores
      .filter((s) => s.timeSeconds >= lo && s.timeSeconds < hi)
      .sort((a, c) => c.score - a.score);
    const pick = inBucket.find(
      (cand) => !chosen.some((ex) => Math.abs(ex.timeSeconds - cand.timeSeconds) < minGap)
    );
    if (pick) chosen.push(pick);
  }

  // Fill any remaining slots with highest global scores respecting spacing
  if (chosen.length < desiredCount) {
    const sorted = [...scores].sort((a, b) => b.score - a.score);
    for (const cand of sorted) {
      if (chosen.length >= desiredCount) break;
      if (chosen.some((ex) => Math.abs(ex.timeSeconds - cand.timeSeconds) < minGap)) {
        continue;
      }
      chosen.push(cand);
    }
  }

  chosen.sort((a, b) => a.timeSeconds - b.timeSeconds);
  const maxScore = Math.max(1, ...chosen.map((c) => c.score));

  return chosen.map((c, idx) => {
    const start = Number(
      Math.max(0, Math.min(durationSeconds - safeClip, c.timeSeconds)).toFixed(2)
    );
    const end = Number(Math.min(durationSeconds, start + safeClip).toFixed(2));
    return {
      index: idx + 1,
      startSeconds: start,
      endSeconds: end,
      durationSeconds: Number((end - start).toFixed(2)),
      startLabel: formatSliceTime(start),
      tag: resolveSegmentTag(idx, chosen.length, c.score, maxScore, 'smart'),
      score: c.score,
    };
  });
}

function waitForVideoEvent(
  video: HTMLVideoElement,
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
      video.removeEventListener(eventName, onEv);
      video.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const onEv = () => finish(true);
    const onErr = () => finish(false);
    const onAbort = () => finish(false);
    const timer = window.setTimeout(() => finish(false), timeoutMs);
    video.addEventListener(eventName, onEv, { once: true });
    video.addEventListener('error', onErr, { once: true });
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

function pickSupportedRecorderMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // ignore
    }
  }
  return undefined;
}

export function revokePreviewReel(reel: GeneratedPreviewReel | null | undefined): void {
  if (!reel?.previewUrl) return;
  if (reel.previewUrl.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(reel.previewUrl);
    } catch {
      // ignore
    }
  }
}

/**
 * Generates a short highlight preview reel (with audio when MediaRecorder + Web Audio are supported),
 * falling back seamlessly to a smart-scored storyboard segment playlist when recording is blocked.
 */
export async function generateVideoPreviewReel(
  params: GeneratePreviewParams
): Promise<GeneratedPreviewReel | { aborted: true } | { error: string }> {
  const { signal, src, streamType, mode } = params;
  const targetTotal = Math.max(12, Math.min(60, Math.round(params.targetTotalSeconds || 30)));
  const clipDur = Math.max(2.5, Math.min(5, params.clipDurationSeconds || 3.5));

  if (!src || signal?.aborted) return { aborted: true };

  const video = document.createElement('video');
  // Keep speakers silent during background stitching by routing audio via Web Audio destination
  video.muted = false;
  video.volume = 1;
  video.playsInline = true;
  video.preload = 'metadata';
  video.crossOrigin = 'anonymous';
  video.setAttribute('playsinline', '');
  video.style.position = 'fixed';
  video.style.left = '-9999px';
  video.style.top = '-9999px';
  video.style.width = '1px';
  video.style.height = '1px';
  video.style.opacity = '0';
  video.style.pointerEvents = 'none';
  document.body.appendChild(video);

  let hls: Hls | null = null;
  let audioCtx: AudioContext | null = null;
  let recorder: MediaRecorder | null = null;
  let recCanvas: HTMLCanvasElement | null = null;
  let scoreCanvas: HTMLCanvasElement | null = null;
  let rafId = 0;

  const cleanup = () => {
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // ignore
      }
      recorder = null;
    }
    if (audioCtx) {
      try {
        void audioCtx.close();
      } catch {
        // ignore
      }
      audioCtx = null;
    }
    if (recCanvas) {
      try {
        recCanvas.width = 0;
        recCanvas.height = 0;
      } catch {
        // ignore
      }
      recCanvas = null;
    }
    if (scoreCanvas) {
      try {
        scoreCanvas.width = 0;
        scoreCanvas.height = 0;
      } catch {
        // ignore
      }
      scoreCanvas = null;
    }
    if (hls) {
      try {
        hls.destroy();
      } catch {
        // ignore
      }
      hls = null;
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
    params.onProgress?.({
      stage: 'analyzing',
      percent: 4,
      text: '正在连接视频流并读取时长...',
    });

    // Mute video element until Web Audio graph captures it safely without speaker bleed
    video.muted = true;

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
        maxBufferLength: 6,
        maxMaxBufferLength: 12,
        maxBufferSize: 10 * 1000 * 1000,
        backBufferLength: 0,
        fragLoadingMaxRetry: 1,
        manifestLoadingMaxRetry: 1,
        ...(CustomLoader
          ? {
              loader: CustomLoader as unknown as typeof Hls.DefaultConfig.loader,
            }
          : {}),
      });

      const ready = await new Promise<boolean>((resolve) => {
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
        hls!.on(Hls.Events.ERROR, (_e, d) => {
          if (d.fatal) finish(false);
        });
        hls!.loadSource(src);
        hls!.attachMedia(video);
      });

      if (signal?.aborted) return { aborted: true };
      if (!ready) return { error: '预览初始化失败：HLS 清单加载超时' };
      if (video.readyState < 1) {
        await waitForVideoEvent(video, 'loadedmetadata', 8000, signal);
      }
    } else {
      video.src = src;
      const ok = await waitForVideoEvent(video, 'loadedmetadata', 11000, signal);
      if (signal?.aborted) return { aborted: true };
      if (!ok) return { error: '预览初始化失败：视频元数据加载失败' };
    }

    if (!Number.isFinite(video.duration) || video.duration <= 2) {
      await sleepAbortable(450, signal);
    }
    const duration =
      Number.isFinite(video.duration) && video.duration > 2
        ? video.duration
        : params.durationHintSeconds;

    if (!duration || !Number.isFinite(duration) || duration <= 4) {
      return { error: '无法读取视频时长，暂不支持拼接预览' };
    }

    // Step 1: Lightweight smart scene scoring (96x54 canvas — negligible CPU & heat)
    let segments: PreviewHighlightSegment[];
    let canvasTainted = false;

    if (mode === 'smart') {
      const sampleCount = Math.max(8, Math.min(12, Math.round(targetTotal / 3)));
      const padStart = duration > 60 ? Math.min(10, duration * 0.03) : 1;
      const padEnd = duration > 60 ? Math.min(12, duration * 0.04) : 1;
      const usable = Math.max(clipDur, duration - padStart - padEnd - clipDur);
      const step = usable / Math.max(1, sampleCount - 1);

      scoreCanvas = document.createElement('canvas');
      scoreCanvas.width = 96;
      scoreCanvas.height = 54;
      const sCtx = scoreCanvas.getContext('2d', { willReadFrequently: true });
      const scores: PreviewFrameScore[] = [];
      let prevRgba: Uint8ClampedArray | undefined;

      if (sCtx) {
        for (let i = 0; i < sampleCount; i++) {
          if (signal?.aborted) return { aborted: true };
          const ts = Number(Math.max(0, Math.min(duration - clipDur, padStart + i * step)).toFixed(2));
          params.onProgress?.({
            stage: 'analyzing',
            percent: Math.round(8 + (i / sampleCount) * 32),
            currentSegment: i + 1,
            totalSegments: sampleCount,
            text: `正在智能识别精彩片段 (${i + 1}/${sampleCount}) · ${formatSliceTime(ts)}`,
          });

          const seekP = waitForVideoEvent(video, 'seeked', 7000, signal);
          try {
            video.currentTime = ts;
          } catch {
            continue;
          }
          const ok = await seekP;
          if (!ok || signal?.aborted) continue;

          try {
            sCtx.drawImage(video, 0, 0, 96, 54);
            const img = sCtx.getImageData(0, 0, 96, 54);
            const scored = scoreImageRgba(img.data, 96, 54, prevRgba);
            prevRgba = new Uint8ClampedArray(img.data);
            scores.push({ timeSeconds: ts, ...scored });
          } catch {
            canvasTainted = true;
            break;
          }
          await sleepAbortable(35, signal);
        }
      }

      segments = selectHighlightSegments(scores, duration, targetTotal, clipDur);
    } else {
      segments = buildEvenSegments(duration, targetTotal, clipDur);
    }

    if (segments.length === 0) {
      return { error: '未能选出有效的预览片段' };
    }

    const totalSegDur = Number(
      segments.reduce((sum, s) => sum + s.durationSeconds, 0).toFixed(1)
    );

    // Check if MediaRecorder + captureStream stitching is feasible
    const canRecord =
      !canvasTainted &&
      typeof MediaRecorder !== 'undefined' &&
      typeof HTMLCanvasElement !== 'undefined' &&
      typeof HTMLCanvasElement.prototype.captureStream === 'function';

    if (!canRecord) {
      params.onProgress?.({
        stage: 'ready',
        percent: 100,
        text: '已生成智能分镜预览列表',
      });
      return {
        mode,
        kind: 'storyboard',
        totalDurationSeconds: totalSegDur,
        segments,
        notice: canvasTainted
          ? '当前视频源限制跨源合成文件，已自动切换为带音频的「智能分段连播」预览'
          : '当前浏览器不支持后台拼接封装，已自动切换为带音频的「智能分段连播」预览',
        createdAt: Date.now(),
      };
    }

    // Step 2: Record stitched highlight reel WITH silent-captured audio track!
    const vw = video.videoWidth || 640;
    const vh = video.videoHeight || 360;
    const maxW = 720;
    const scale = vw > maxW ? maxW / vw : 1;
    const rw = Math.max(320, Math.round((vw * scale) / 2) * 2);
    const rh = Math.max(180, Math.round((vh * scale) / 2) * 2);

    recCanvas = document.createElement('canvas');
    recCanvas.width = rw;
    recCanvas.height = rh;
    const rCtx = recCanvas.getContext('2d');
    if (!rCtx) {
      return {
        mode,
        kind: 'storyboard',
        totalDurationSeconds: totalSegDur,
        segments,
        notice: '已切换为智能分段连播预览',
        createdAt: Date.now(),
      };
    }

    const canvasStream = recCanvas.captureStream(20);
    const combinedTracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];

    // Capture audio silently via Web Audio destination (does NOT play out of device speakers)
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume().catch(() => {});
        }
        const source = audioCtx.createMediaElementSource(video);
        const dest = audioCtx.createMediaStreamDestination();
        source.connect(dest);
        video.muted = false;
        video.volume = 1;
        combinedTracks.push(...dest.stream.getAudioTracks());
      }
    } catch {
      // Proceed silently with video-only if audio graph fails
      video.muted = true;
    }

    const combinedStream = new MediaStream(combinedTracks);
    const mimeType = pickSupportedRecorderMime();
    const chunks: BlobPart[] = [];

    try {
      recorder = new MediaRecorder(
        combinedStream,
        mimeType
          ? { mimeType, videoBitsPerSecond: 950_000, audioBitsPerSecond: 64_000 }
          : { videoBitsPerSecond: 950_000 }
      );
    } catch {
      return {
        mode,
        kind: 'storyboard',
        totalDurationSeconds: totalSegDur,
        segments,
        notice: '已切换为带音频的「智能分段连播」预览',
        createdAt: Date.now(),
      };
    }

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    const stoppedPromise = new Promise<void>((resolve) => {
      if (!recorder) {
        resolve();
        return;
      }
      recorder.onstop = () => resolve();
      recorder.onerror = () => resolve();
    });

    let recordingActive = false;
    const drawLoop = () => {
      if (signal?.aborted || !recCanvas || !rCtx) return;
      if (recordingActive && video.readyState >= 2) {
        try {
          rCtx.drawImage(video, 0, 0, rw, rh);
        } catch {
          canvasTainted = true;
        }
      }
      rafId = window.requestAnimationFrame(drawLoop);
    };

    recorder.start(250);
    // Start paused so seek transitions don't bake frozen frames into the output reel
    try {
      recorder.pause();
    } catch {
      // ignore
    }
    rafId = window.requestAnimationFrame(drawLoop);

    let recordedAny = false;
    for (let i = 0; i < segments.length; i++) {
      if (signal?.aborted || canvasTainted) break;
      const seg = segments[i];
      const basePct = 42 + (i / segments.length) * 53;
      params.onProgress?.({
        stage: 'recording',
        percent: Math.round(basePct),
        currentSegment: i + 1,
        totalSegments: segments.length,
        text: `正在拼接第 ${i + 1}/${segments.length} 段（${seg.tag} · ${seg.startLabel}）`,
      });

      const seekP = waitForVideoEvent(video, 'seeked', 8000, signal);
      try {
        video.currentTime = seg.startSeconds;
      } catch {
        continue;
      }
      const seekOk = await seekP;
      if (!seekOk || signal?.aborted) continue;

      if (video.readyState < 2) {
        await waitForVideoEvent(video, 'canplay', 4500, signal);
        if (signal?.aborted) continue;
      }

      try {
        await video.play();
      } catch {
        // Retry muted if autoplay policy blocks unmuted capture
        video.muted = true;
        await video.play().catch(() => {});
      }

      recordingActive = true;
      if (recorder.state === 'paused') {
        try {
          recorder.resume();
        } catch {
          // ignore
        }
      }

      // Draw initial frame right away
      try {
        rCtx.drawImage(video, 0, 0, rw, rh);
      } catch {
        canvasTainted = true;
        break;
      }

      // Record smoothly for seg.durationSeconds while updating progress bar
      const segStartWall = performance.now();
      const targetMs = seg.durationSeconds * 1000;
      while (performance.now() - segStartWall < targetMs) {
        if (signal?.aborted || canvasTainted) break;
        const innerRatio = Math.min(1, (performance.now() - segStartWall) / targetMs);
        const pct = Math.round(basePct + (innerRatio * 53) / segments.length);
        params.onProgress?.({
          stage: 'recording',
          percent: Math.min(96, pct),
          currentSegment: i + 1,
          totalSegments: segments.length,
          text: `正在拼接第 ${i + 1}/${segments.length} 段（${seg.tag} · ${seg.startLabel}）`,
        });
        await sleepAbortable(160, signal);
      }

      recordedAny = true;
      recordingActive = false;
      try {
        video.pause();
      } catch {
        // ignore
      }
      if (recorder.state === 'recording') {
        try {
          recorder.pause();
        } catch {
          // ignore
        }
      }
    }

    if (signal?.aborted) return { aborted: true };

    params.onProgress?.({
      stage: 'finalizing',
      percent: 98,
      text: '正在封装音视频预览短片...',
    });

    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }
    await stoppedPromise;

    if (canvasTainted || !recordedAny || chunks.length === 0) {
      return {
        mode,
        kind: 'storyboard',
        totalDurationSeconds: totalSegDur,
        segments,
        notice: '无法后台合成单文件，已自动切换为带音频的「智能分段连播」预览',
        createdAt: Date.now(),
      };
    }

    const finalMime = recorder?.mimeType || mimeType || 'video/webm';
    const blob = new Blob(chunks, { type: finalMime });
    if (blob.size < 2048) {
      return {
        mode,
        kind: 'storyboard',
        totalDurationSeconds: totalSegDur,
        segments,
        notice: '合成文件过小，已自动切换为带音频的「智能分段连播」预览',
        createdAt: Date.now(),
      };
    }

    const previewUrl = URL.createObjectURL(blob);
    params.onProgress?.({
      stage: 'ready',
      percent: 100,
      text: '预览短片已就绪',
    });

    return {
      mode,
      kind: 'stitched',
      previewUrl,
      mimeType: finalMime,
      fileSizeBytes: blob.size,
      totalDurationSeconds: totalSegDur,
      segments,
      createdAt: Date.now(),
    };
  } finally {
    cleanup();
  }
}

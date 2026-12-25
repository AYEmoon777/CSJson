import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  Download,
  Film,
  Loader2,
  Pause,
  Play,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  createCapacitorHlsLoaderClass,
  getNativeHttpClient,
} from '../lib/hlsNativeBridge';
import { formatBlobSize } from '../lib/videoSlices';
import type {
  GeneratedPreviewReel,
  PreviewGenerationProgress,
  PreviewMode,
} from '../lib/videoPreview';
import type { CapturedStreamHeaders } from '../types/cloudstream';

interface VideoPreviewReelProps {
  streamSrc: string;
  streamType: 'hls' | 'mp4' | 'dash';
  requestHeaders?: CapturedStreamHeaders;
  useProxy?: boolean;
  reel: GeneratedPreviewReel | null;
  isGenerating: boolean;
  progress: PreviewGenerationProgress | null;
  error?: string | null;
  title?: string;
  onGenerate: (mode: PreviewMode, targetTotalSeconds: number) => void;
  onStop: () => void;
  onClear: () => void;
  onJumpToTime: (seconds: number) => void;
}

export function VideoPreviewReel({
  streamSrc,
  streamType,
  requestHeaders,
  useProxy = true,
  reel,
  isGenerating,
  progress,
  error,
  title,
  onGenerate,
  onStop,
  onClear,
  onJumpToTime,
}: VideoPreviewReelProps) {
  const [mode, setMode] = useState<PreviewMode>('smart');
  const [targetSec, setTargetSec] = useState<number>(30);

  // Storyboard fallback inline player state (plays highlight segments with real audio)
  const sbVideoRef = useRef<HTMLVideoElement | null>(null);
  const sbHlsRef = useRef<Hls | null>(null);
  const [sbPlaying, setSbPlaying] = useState(false);
  const [sbMuted, setSbMuted] = useState(false);
  const [sbSegIdx, setSbSegIdx] = useState(0);
  const [sbOverallPct, setSbOverallPct] = useState(0);

  const isStoryboard = reel?.kind === 'storyboard' && reel.segments.length > 0;

  useEffect(() => {
    setSbPlaying(false);
    setSbSegIdx(0);
    setSbOverallPct(0);
    if (sbHlsRef.current) {
      sbHlsRef.current.destroy();
      sbHlsRef.current = null;
    }
  }, [reel?.createdAt]);

  useEffect(() => {
    if (!isStoryboard || !sbPlaying || !reel) return;
    const video = sbVideoRef.current;
    if (!video) return;

    const useCapacitorLoader =
      Boolean(getNativeHttpClient()) && /^https?:\/\//i.test(streamSrc);

    const startSegmentPlayback = (idx: number) => {
      const seg = reel.segments[idx];
      if (!seg) {
        setSbPlaying(false);
        return;
      }
      setSbSegIdx(idx);
      const onSeeked = () => {
        void video.play().catch(() => {});
      };
      video.addEventListener('seeked', onSeeked, { once: true });
      try {
        video.currentTime = seg.startSeconds;
      } catch {
        video.removeEventListener('seeked', onSeeked);
      }
    };

    let alive = true;
    const boot = () => {
      if (!alive) return;
      startSegmentPlayback(sbSegIdx);
    };

    if (streamType === 'hls' && Hls.isSupported() && !sbHlsRef.current) {
      const CustomLoader = useCapacitorLoader
        ? createCapacitorHlsLoaderClass(requestHeaders, undefined, { useProxy })
        : undefined;
      const hls = new Hls({
        enableWorker: false,
        maxBufferLength: 6,
        maxMaxBufferLength: 10,
        backBufferLength: 0,
        ...(CustomLoader
          ? { loader: CustomLoader as unknown as typeof Hls.DefaultConfig.loader }
          : {}),
      });
      sbHlsRef.current = hls;
      hls.on(Hls.Events.MANIFEST_PARSED, boot);
      hls.loadSource(streamSrc);
      hls.attachMedia(video);
    } else if (!video.src && streamType !== 'hls') {
      video.src = streamSrc;
      video.addEventListener('loadedmetadata', boot, { once: true });
    } else if (video.readyState >= 1) {
      boot();
    }

    const onTimeUpdate = () => {
      const seg = reel.segments[sbSegIdx];
      if (!seg) return;
      const elapsedInSeg = Math.max(0, video.currentTime - seg.startSeconds);
      const totalDur = Math.max(1, reel.totalDurationSeconds);
      const prior = reel.segments
        .slice(0, sbSegIdx)
        .reduce((acc, s) => acc + s.durationSeconds, 0);
      setSbOverallPct(Math.min(100, ((prior + Math.min(elapsedInSeg, seg.durationSeconds)) / totalDur) * 100));
      if (video.currentTime >= seg.endSeconds - 0.1) {
        if (sbSegIdx < reel.segments.length - 1) {
          startSegmentPlayback(sbSegIdx + 1);
        } else {
          video.pause();
          setSbPlaying(false);
          setSbSegIdx(0);
          setSbOverallPct(100);
        }
      }
    };

    video.addEventListener('timeupdate', onTimeUpdate);
    return () => {
      alive = false;
      video.removeEventListener('timeupdate', onTimeUpdate);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStoryboard, sbPlaying, sbSegIdx, reel?.createdAt, streamSrc, streamType, useProxy]);

  useEffect(() => {
    return () => {
      if (sbHlsRef.current) {
        sbHlsRef.current.destroy();
        sbHlsRef.current = null;
      }
    };
  }, []);

  const handleDownloadReel = () => {
    if (!reel?.previewUrl) return;
    const ext = (reel.mimeType || '').includes('mp4') ? 'mp4' : 'webm';
    const safeTitle = (title || 'preview')
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .slice(0, 36);
    const a = document.createElement('a');
    a.href = reel.previewUrl;
    a.download = `${safeTitle}_精华预览_${Math.round(reel.totalDurationSeconds)}s.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <div
      data-testid="video-preview-reel"
      className="border-t border-slate-200/80 pt-2.5 space-y-2 min-w-0"
    >
      {/* Header row — completely flat, maximum mobile width */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className="inline-flex items-center gap-1 rounded bg-indigo-600 px-1.5 py-0.5 text-[10px] font-semibold text-white shrink-0">
            <Film className="w-3 h-3" aria-hidden="true" />
            精华预览
          </span>
          <div className="inline-flex items-center rounded border border-slate-200 bg-white overflow-hidden text-[10px]">
            <button
              type="button"
              onClick={() => setMode('smart')}
              className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 font-medium transition-colors ${
                mode === 'smart'
                  ? 'bg-indigo-50 text-indigo-700'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              <Sparkles className="w-2.5 h-2.5" aria-hidden="true" />
              智能高潮
            </button>
            <button
              type="button"
              onClick={() => setMode('even')}
              className={`px-1.5 py-0.5 font-medium border-l border-slate-200 transition-colors ${
                mode === 'even'
                  ? 'bg-indigo-50 text-indigo-700'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              均匀精选
            </button>
          </div>

          <div className="inline-flex items-center rounded border border-slate-200 bg-white overflow-hidden text-[10px] font-mono">
            {[15, 30, 45].map((sec, idx) => (
              <button
                key={sec}
                type="button"
                onClick={() => setTargetSec(sec)}
                className={`px-1.5 py-0.5 transition-colors ${
                  idx > 0 ? 'border-l border-slate-200' : ''
                } ${
                  targetSec === sec
                    ? 'bg-slate-900 text-white font-semibold'
                    : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                {sec}s
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {isGenerating ? (
            <button
              type="button"
              onClick={onStop}
              className="inline-flex items-center gap-1 rounded bg-rose-600 hover:bg-rose-700 px-2 py-1 text-[10px] font-medium text-white transition-colors whitespace-nowrap"
            >
              <Square className="w-2.5 h-2.5 fill-current" aria-hidden="true" />
              <span>取消</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onGenerate(mode, targetSec)}
              className="inline-flex items-center gap-1 rounded bg-indigo-600 hover:bg-indigo-700 px-2 py-1 text-[10px] font-medium text-white transition-colors whitespace-nowrap"
            >
              <Sparkles className="w-2.5 h-2.5" aria-hidden="true" />
              <span>{reel ? '重新生成' : '生成预览短片'}</span>
            </button>
          )}
          {reel && !isGenerating && (
            <>
              {reel.kind === 'stitched' && reel.previewUrl && (
                <button
                  type="button"
                  onClick={handleDownloadReel}
                  title="下载预览短片"
                  className="inline-flex items-center justify-center w-6 h-6 rounded border border-slate-200 bg-white text-slate-600 hover:text-indigo-700 hover:border-indigo-300 transition-colors"
                >
                  <Download className="w-3 h-3" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                onClick={onClear}
                title="清除预览短片"
                className="inline-flex items-center justify-center w-6 h-6 rounded border border-slate-200 bg-white text-slate-400 hover:text-rose-600 hover:border-rose-200 hover:bg-rose-50 transition-colors"
              >
                <Trash2 className="w-3 h-3" aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Live Generation Progress Bar */}
      {isGenerating && progress && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-[10px] text-indigo-700">
            <span className="inline-flex items-center gap-1 min-w-0 truncate">
              <Loader2 className="w-3 h-3 animate-spin shrink-0" aria-hidden="true" />
              <span className="truncate">{progress.text}</span>
            </span>
            <span className="font-mono font-semibold tabular-nums shrink-0">
              {progress.percent}%
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-indigo-100">
            <div
              className="h-full rounded-full bg-indigo-600 transition-[width] duration-200 ease-out"
              style={{ width: `${Math.max(3, Math.min(100, progress.percent))}%` }}
            />
          </div>
        </div>
      )}

      {/* Real Stitched Video Output (with audio!) */}
      {reel && reel.kind === 'stitched' && reel.previewUrl && !isGenerating && (
        <div className="space-y-1.5">
          <div className="relative overflow-hidden rounded-md bg-black">
            <video
              src={reel.previewUrl}
              controls
              playsInline
              preload="metadata"
              className="w-full max-h-60 object-contain block"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500">
            <span className="font-mono font-medium text-emerald-700">
              已拼接 {reel.segments.length} 段 · 约 {Math.round(reel.totalDurationSeconds)}s · 带音频
            </span>
            {typeof reel.fileSizeBytes === 'number' && (
              <span className="font-mono text-slate-400">
                {formatBlobSize(reel.fileSizeBytes)}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Seamless Storyboard Fallback Player (plays smart highlight segments with real audio) */}
      {isStoryboard && reel && !isGenerating && (
        <div className="space-y-1.5">
          <div className="relative overflow-hidden rounded-md bg-black">
            <video
              ref={sbVideoRef}
              playsInline
              muted={sbMuted}
              className="w-full max-h-56 object-contain block"
            />
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-2.5 py-2 space-y-1.5">
              <div className="h-1 w-full rounded-full bg-white/25 overflow-hidden">
                <div
                  className="h-full bg-indigo-400 transition-[width] duration-150"
                  style={{ width: `${sbOverallPct}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[10px] text-white">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const v = sbVideoRef.current;
                      if (sbPlaying) {
                        v?.pause();
                        setSbPlaying(false);
                      } else {
                        setSbPlaying(true);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded bg-white/20 hover:bg-white/30 px-2 py-0.5 font-medium"
                  >
                    {sbPlaying ? (
                      <>
                        <Pause className="w-3 h-3 fill-current" />
                        暂停
                      </>
                    ) : (
                      <>
                        <Play className="w-3 h-3 fill-current" />
                        连播预览
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSbMuted((m) => !m)}
                    aria-label={sbMuted ? '开启音频' : '静音'}
                    className="inline-flex items-center justify-center w-6 h-6 rounded bg-white/15 hover:bg-white/25"
                  >
                    {sbMuted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
                  </button>
                </div>
                <span className="font-mono text-white/90">
                  第 {sbSegIdx + 1}/{reel.segments.length} 段 ·{' '}
                  {reel.segments[sbSegIdx]?.tag} {reel.segments[sbSegIdx]?.startLabel}
                </span>
              </div>
            </div>
          </div>
          {reel.notice && (
            <p className="text-[10px] text-slate-500">{reel.notice}</p>
          )}
        </div>
      )}

      {/* Clickable Highlight Segment Chips */}
      {reel && reel.segments.length > 0 && !isGenerating && (
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 touch-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {reel.segments.map((seg, idx) => (
            <button
              key={`${seg.index}-${seg.startSeconds}`}
              type="button"
              onClick={() => {
                if (isStoryboard) {
                  setSbSegIdx(idx);
                  setSbPlaying(true);
                } else {
                  onJumpToTime(seg.startSeconds);
                }
              }}
              title={
                isStoryboard
                  ? `跳到预览第 ${seg.index} 段`
                  : `点击在主播放器从 ${seg.startLabel} 播放`
              }
              className={`shrink-0 inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors whitespace-nowrap ${
                isStoryboard && sbSegIdx === idx && sbPlaying
                  ? 'border-indigo-500 bg-indigo-50 text-indigo-700 font-semibold'
                  : seg.tag === '高潮'
                    ? 'border-rose-200 bg-rose-50/80 text-rose-700 hover:bg-rose-100'
                    : 'border-slate-200 bg-white text-slate-700 hover:border-indigo-300 hover:text-indigo-700'
              }`}
            >
              <span className="font-semibold">{seg.tag}</span>
              <span className="font-mono">{seg.startLabel}</span>
            </button>
          ))}
        </div>
      )}

      {!reel && !isGenerating && !error && (
        <p className="text-[10px] text-slate-500">
          自动识别清晰、鲜艳、动态丰富的高潮片段并拼接成带音频的短片预览，支持实时进度条提示与下载。
        </p>
      )}

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded bg-amber-50/90 px-2 py-1 text-[10px] text-amber-800">
          <span>{error}</span>
          {!isGenerating && (
            <button
              type="button"
              onClick={() => onGenerate(mode, targetSec)}
              className="shrink-0 font-medium text-indigo-700 hover:underline"
            >
              重试生成
            </button>
          )}
        </div>
      )}
    </div>
  );
}

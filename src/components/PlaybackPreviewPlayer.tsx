import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { AlertTriangle, Check, Copy, ExternalLink, Loader2, X } from 'lucide-react';
import {
  createCapacitorHlsLoaderClass,
  getNativeHttpClient,
} from '../lib/hlsNativeBridge';
import type { CapturedStreamHeaders } from '../types/cloudstream';

interface PlaybackPreviewPlayerProps {
  src: string;
  rawUrl?: string;
  streamType: 'hls' | 'mp4' | 'dash';
  title: string;
  requestHeaders?: CapturedStreamHeaders;
  embedUrl?: string;
  onOpenEmbed?: () => void;
  onClose: () => void;
}

export function PlaybackPreviewPlayer({
  src,
  rawUrl,
  streamType,
  title,
  requestHeaders,
  embedUrl,
  onOpenEmbed,
  onClose,
}: PlaybackPreviewPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedInfo, setCopiedInfo] = useState(false);

  const displayStreamUrl = rawUrl || src;
  const nativeHttpAvailable = Boolean(getNativeHttpClient());
  const useCapacitorLoader =
    nativeHttpAvailable &&
    /^https?:\/\//i.test(src) &&
    !src.includes('/api/media-proxy');

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;

    setStatus('loading');
    setErrorMsg(null);
    let hls: Hls | null = null;

    if (streamType === 'hls' && Hls.isSupported()) {
      const CustomLoader = useCapacitorLoader
        ? createCapacitorHlsLoaderClass(requestHeaders)
        : undefined;
      hls = new Hls({
        enableWorker: false,
        lowLatencyMode: false,
        ...(CustomLoader
          ? {
              loader: CustomLoader as unknown as typeof Hls.DefaultConfig.loader,
            }
          : {}),
      });
      hls.loadSource(src);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        setStatus('ready');
        void video.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) {
          setStatus('error');
          const respInfo = data.response as
            | { code?: number; text?: string }
            | undefined;
          const httpCode =
            respInfo && typeof respInfo.code === 'number' && respInfo.code > 0
              ? `HTTP ${respInfo.code}`
              : '';
          const reasonText =
            respInfo?.text && respInfo.text.trim()
              ? respInfo.text.trim()
              : data.details || '';
          if (httpCode || reasonText) {
            setErrorMsg(
              `播放器加载流失败 (${[httpCode, reasonText].filter(Boolean).join(' · ')})`
            );
          } else {
            setErrorMsg('无法解码当前 HLS 流，请更换其他线路或使用直接播放入口');
          }
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hls?.destroy();
          }
        }
      });
    } else if (
      streamType === 'hls' &&
      video.canPlayType('application/vnd.apple.mpegurl')
    ) {
      video.src = src;
      const onMeta = () => {
        setStatus('ready');
        void video.play().catch(() => {});
      };
      const onErr = () => {
        setStatus('error');
        setErrorMsg('系统原生播放器无法直接加载该防盗链 HLS 源，请尝试直开播放页或复制到外置播放器');
      };
      video.addEventListener('loadedmetadata', onMeta);
      video.addEventListener('error', onErr);
      return () => {
        video.removeEventListener('loadedmetadata', onMeta);
        video.removeEventListener('error', onErr);
      };
    } else {
      video.src = src;
      const onCanPlay = () => {
        setStatus('ready');
        void video.play().catch(() => {});
      };
      const onErr = () => {
        setStatus('error');
        setErrorMsg('内置播放器无法直接解码该视频地址（可能需要 Referer 或硬件解码），请使用下方直开/外置播放器');
      };
      video.addEventListener('canplay', onCanPlay);
      video.addEventListener('error', onErr);
      return () => {
        video.removeEventListener('canplay', onCanPlay);
        video.removeEventListener('error', onErr);
      };
    }

    return () => {
      if (hls) {
        hls.destroy();
      }
      if (video) {
        video.removeAttribute('src');
        video.load();
      }
    };
  }, [src, streamType, useCapacitorLoader, requestHeaders]);

  async function handleCopyStreamInfo() {
    const lines = [displayStreamUrl];
    if (requestHeaders?.referer) lines.push(`Referer: ${requestHeaders.referer}`);
    if (requestHeaders?.origin) lines.push(`Origin: ${requestHeaders.origin}`);
    if (requestHeaders?.userAgent) lines.push(`User-Agent: ${requestHeaders.userAgent}`);
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedInfo(true);
      setTimeout(() => setCopiedInfo(false), 2000);
    } catch {
      // ignore clipboard error in restricted webview
    }
  }

  return (
    <div
      className="rounded-lg border border-slate-200 bg-slate-950 text-white overflow-hidden"
      data-testid="playback-preview-player"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2 bg-slate-900 border-b border-slate-800 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          {status === 'loading' && (
            <Loader2 className="h-3.5 w-3.5 text-blue-400 animate-spin shrink-0" />
          )}
          <span className="font-medium truncate">在线试播：{title}</span>
          <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px] uppercase shrink-0">
            {streamType}
          </span>
          {useCapacitorLoader && (
            <span className="px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800/70 text-[10px] shrink-0">
              本机原生请求
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {onOpenEmbed && (embedUrl || displayStreamUrl) && (
            <button
              type="button"
              onClick={onOpenEmbed}
              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 transition-colors"
            >
              <ExternalLink className="h-3 w-3" />
              直开播放页
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭视频试播"
            className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {errorMsg ? (
        <div className="p-4 flex items-start gap-2.5 text-xs text-amber-200 bg-slate-900/95">
          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-2 min-w-0 flex-1">
            <div className="font-medium">{errorMsg}</div>
            <div className="text-[11px] text-slate-400 break-all">{displayStreamUrl}</div>
            {requestHeaders?.referer && (
              <div className="text-[11px] text-slate-400 break-all">
                Referer: {requestHeaders.referer}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {onOpenEmbed && (embedUrl || displayStreamUrl) && (
                <button
                  type="button"
                  onClick={onOpenEmbed}
                  className="inline-flex items-center gap-1 rounded bg-blue-600 hover:bg-blue-700 px-2.5 py-1 text-[11px] font-medium text-white"
                >
                  <ExternalLink className="h-3 w-3" />
                  用内置浏览器直开播放页
                </button>
              )}
              <button
                type="button"
                onClick={handleCopyStreamInfo}
                className="inline-flex items-center gap-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-200"
              >
                {copiedInfo ? (
                  <Check className="h-3 w-3 text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedInfo ? '已复制直链与请求头' : '复制直链 + Referer (MX/VLC)'}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="relative aspect-video bg-black">
          <video
            ref={videoRef}
            controls
            playsInline
            className="w-full h-full object-contain"
          />
        </div>
      )}
    </div>
  );
}

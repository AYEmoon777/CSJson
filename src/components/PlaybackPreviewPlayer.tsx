import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { AlertTriangle, Loader2, X } from 'lucide-react';

interface PlaybackPreviewPlayerProps {
  src: string;
  streamType: 'hls' | 'mp4' | 'dash';
  title: string;
  onClose: () => void;
}

export function PlaybackPreviewPlayer({
  src,
  streamType,
  title,
  onClose,
}: PlaybackPreviewPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;

    setStatus('loading');
    setErrorMsg(null);
    let hls: Hls | null = null;

    if (streamType === 'hls' && Hls.isSupported()) {
      hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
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
          setErrorMsg(
            data.details
              ? `播放器加载流失败 (${data.details})`
              : '无法解码当前 HLS 流，请更换其他线路重试'
          );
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
        setErrorMsg('浏览器原生播放器无法加载该 HLS 源');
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
        setErrorMsg('浏览器无法直接解码该视频地址');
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
  }, [src, streamType]);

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
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭视频试播"
          className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800 transition-colors shrink-0"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {errorMsg ? (
        <div className="p-4 flex items-start gap-2 text-xs text-amber-200 bg-slate-900/90">
          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-medium">{errorMsg}</div>
            <div className="text-[11px] text-slate-400 break-all">{src}</div>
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

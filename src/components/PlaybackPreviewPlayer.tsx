import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertTriangle,
  AppWindow,
  Check,
  Copy,
  ExternalLink,
  GripHorizontal,
  Layers,
  Loader2,
  Maximize2,
  Pause,
  PictureInPicture2,
  Play,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  createCapacitorHlsLoaderClass,
  getNativeHttpClient,
} from '../lib/hlsNativeBridge';
import {
  getNativeOverlayStatus,
  isNativeFloatingPipAvailable,
  setNativeFloatingPipMuted,
  startNativeFloatingPip,
  stopNativeFloatingPip,
} from '../lib/nativeBrowser';
import {
  clampPipRect,
  formatAspectRatioLabel,
  getDefaultPipRect,
  PIP_DEFAULT_HEADER_HEIGHT,
  resizePipFromCorner,
  sanitizeAspectRatio,
  type PipRect,
} from '../lib/pipGeometry';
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

const PIP_WIDTH_STORAGE_KEY = 'sf_pip_preferred_width';

function loadPreferredPipWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(PIP_WIDTH_STORAGE_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 160 ? n : null;
  } catch {
    return null;
  }
}

function savePreferredPipWidth(width: number): void {
  try {
    window.localStorage.setItem(PIP_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // ignore storage quota errors
  }
}

function getViewportSize() {
  return {
    width: typeof window !== 'undefined' ? window.innerWidth : 390,
    height: typeof window !== 'undefined' ? window.innerHeight : 844,
  };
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
  const cardRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const videoWrapRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedInfo, setCopiedInfo] = useState(false);

  const [isMuted, setIsMuted] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isFloating, setIsFloating] = useState(false);
  const [isSystemPip, setIsSystemPip] = useState(false);
  const [isPhoneOverlayActive, setIsPhoneOverlayActive] = useState(false);
  const [phoneOverlayStarting, setPhoneOverlayStarting] = useState(false);
  const [overlayHint, setOverlayHint] = useState<string | null>(null);
  const [videoDims, setVideoDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [resizeIndicator, setResizeIndicator] = useState<string | null>(null);

  const aspectRatioRef = useRef(16 / 9);
  const pipRectRef = useRef<PipRect | null>(null);
  const isPhoneOverlayActiveRef = useRef(false);
  const suppressNativeMuteEchoRef = useRef(false);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startRect: PipRect;
  } | null>(null);
  const resizeStateRef = useRef<{
    pointerId: number;
    corner: 'bottom-right' | 'bottom-left';
    startX: number;
    startY: number;
    startRect: PipRect;
  } | null>(null);
  const pinchStateRef = useRef<{
    startDist: number;
    startRect: PipRect;
  } | null>(null);

  const displayStreamUrl = rawUrl || src;
  const nativeHttpAvailable = Boolean(getNativeHttpClient());
  const useCapacitorLoader =
    nativeHttpAvailable &&
    /^https?:\/\//i.test(src) &&
    !src.includes('/api/media-proxy');

  const getWebkitPipVideo = (video: HTMLVideoElement | null) => {
    const v = video as (HTMLVideoElement & {
      webkitSupportsPresentationMode?: (mode: string) => boolean;
      webkitPresentationMode?: string;
      webkitSetPresentationMode?: (mode: string) => void;
    }) | null;
    if (!v || typeof v.webkitSupportsPresentationMode !== 'function') return null;
    return v.webkitSupportsPresentationMode('picture-in-picture') ? v : null;
  };

  const standardPipSupported =
    typeof document !== 'undefined' && Boolean(document.pictureInPictureEnabled);
  const systemPipSupported =
    standardPipSupported || Boolean(getWebkitPipVideo(videoRef.current));

  const nativeFloatingPipAvailable = isNativeFloatingPipAvailable();
  const canLaunchPhoneOverlay =
    nativeFloatingPipAvailable && /^https?:\/\//i.test(displayStreamUrl);

  const ratioLabel = formatAspectRatioLabel(videoDims.w, videoDims.h);

  const getHeaderHeight = useCallback(() => {
    const h = headerRef.current?.offsetHeight || PIP_DEFAULT_HEADER_HEIGHT;
    const f = footerRef.current?.offsetHeight || (isFloating ? 20 : 0);
    return h + f;
  }, [isFloating]);

  const applyAspectRatio = useCallback(() => {
    if (videoWrapRef.current) {
      videoWrapRef.current.style.aspectRatio = String(aspectRatioRef.current);
    }
  }, []);

  const applyFloatingRect = useCallback(
    (rect: PipRect) => {
      pipRectRef.current = rect;
      if (!cardRef.current) return;
      cardRef.current.style.left = `${rect.x}px`;
      cardRef.current.style.top = `${rect.y}px`;
      cardRef.current.style.width = `${rect.width}px`;
      applyAspectRatio();
    },
    [applyAspectRatio]
  );

  const clearFloatingStyles = useCallback(() => {
    if (!cardRef.current) return;
    cardRef.current.style.left = '';
    cardRef.current.style.top = '';
    cardRef.current.style.width = '';
    applyAspectRatio();
  }, [applyAspectRatio]);

  // Keep video element HLS / native source lifecycle stable across inline <-> floating transitions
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

  // Sync mute, play/pause, intrinsic aspect ratio, and system PiP state from <video>
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const syncDims = () => {
      const w = video.videoWidth || 0;
      const h = video.videoHeight || 0;
      if (w > 0 && h > 0) {
        aspectRatioRef.current = sanitizeAspectRatio(w, h);
        setVideoDims({ w, h });
        applyAspectRatio();
        if (isFloating && pipRectRef.current) {
          applyFloatingRect(
            clampPipRect(
              pipRectRef.current,
              getViewportSize(),
              aspectRatioRef.current,
              getHeaderHeight()
            )
          );
        }
      }
    };
    const syncMute = () => {
      const nextMuted = video.muted || video.volume === 0;
      setIsMuted(nextMuted);
      if (isPhoneOverlayActiveRef.current && !suppressNativeMuteEchoRef.current) {
        void setNativeFloatingPipMuted(nextMuted);
      }
    };
    const syncPlay = () => setIsPlaying(!video.paused && !video.ended);
    const onEnterPip = () => setIsSystemPip(true);
    const onLeavePip = () => setIsSystemPip(false);
    const onWebkitModeChange = () => {
      const wv = getWebkitPipVideo(video);
      if (wv) setIsSystemPip(wv.webkitPresentationMode === 'picture-in-picture');
    };

    syncDims();
    syncMute();
    syncPlay();

    video.addEventListener('loadedmetadata', syncDims);
    video.addEventListener('resize', syncDims);
    video.addEventListener('volumechange', syncMute);
    video.addEventListener('play', syncPlay);
    video.addEventListener('pause', syncPlay);
    video.addEventListener('ended', syncPlay);
    video.addEventListener('enterpictureinpicture', onEnterPip);
    video.addEventListener('leavepictureinpicture', onLeavePip);
    video.addEventListener('webkitpresentationmodechanged', onWebkitModeChange);

    return () => {
      video.removeEventListener('loadedmetadata', syncDims);
      video.removeEventListener('resize', syncDims);
      video.removeEventListener('volumechange', syncMute);
      video.removeEventListener('play', syncPlay);
      video.removeEventListener('pause', syncPlay);
      video.removeEventListener('ended', syncPlay);
      video.removeEventListener('enterpictureinpicture', onEnterPip);
      video.removeEventListener('leavepictureinpicture', onLeavePip);
      video.removeEventListener('webkitpresentationmodechanged', onWebkitModeChange);
    };
  }, [isFloating, applyAspectRatio, applyFloatingRect, getHeaderHeight]);

  // Publish MediaSession title & transport actions so desktop/system PiP windows stay informative
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const video = videoRef.current;
    if (!video || status !== 'ready') return;
    try {
      if (typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: title || '在线试播',
          artist: `云流源工坊 · ${streamType.toUpperCase()}`,
        });
      }
      navigator.mediaSession.setActionHandler('play', () => {
        void video.play().catch(() => {});
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        video.pause();
      });
      navigator.mediaSession.setActionHandler('seekbackward', () => {
        video.currentTime = Math.max(0, video.currentTime - 10);
      });
      navigator.mediaSession.setActionHandler('seekforward', () => {
        const dur = Number.isFinite(video.duration) ? video.duration : video.currentTime + 10;
        video.currentTime = Math.min(dur, video.currentTime + 10);
      });
    } catch {
      // ignore restricted WebView mediaSession errors
    }
    return () => {
      try {
        navigator.mediaSession.setActionHandler('play', null);
        navigator.mediaSession.setActionHandler('pause', null);
        navigator.mediaSession.setActionHandler('seekbackward', null);
        navigator.mediaSession.setActionHandler('seekforward', null);
      } catch {
        // ignore
      }
    };
  }, [title, streamType, status]);

  // Apply or clear floating PiP geometry whenever mode toggles
  useLayoutEffect(() => {
    if (!isFloating) {
      clearFloatingStyles();
      return;
    }
    const viewport = getViewportSize();
    const headerH = getHeaderHeight();
    const nextRect = pipRectRef.current
      ? clampPipRect(pipRectRef.current, viewport, aspectRatioRef.current, headerH)
      : getDefaultPipRect(viewport, aspectRatioRef.current, loadPreferredPipWidth(), headerH);
    applyFloatingRect(nextRect);
  }, [isFloating, applyFloatingRect, clearFloatingStyles, getHeaderHeight]);

  // Keep floating PiP safely inside viewport on window resize / rotation
  useEffect(() => {
    if (!isFloating) return;
    const handleViewportResize = () => {
      if (!pipRectRef.current) return;
      const clamped = clampPipRect(
        pipRectRef.current,
        getViewportSize(),
        aspectRatioRef.current,
        getHeaderHeight()
      );
      applyFloatingRect(clamped);
    };
    window.addEventListener('resize', handleViewportResize);
    return () => window.removeEventListener('resize', handleViewportResize);
  }, [isFloating, applyFloatingRect, getHeaderHeight]);

  const applyLocalMuteFromOverlay = useCallback((muted: boolean) => {
    const video = videoRef.current;
    suppressNativeMuteEchoRef.current = true;
    try {
      if (video) {
        video.muted = muted;
        if (!muted && video.volume === 0) {
          video.volume = 1;
        }
      }
      setIsMuted(muted);
    } finally {
      window.setTimeout(() => {
        suppressNativeMuteEchoRef.current = false;
      }, 0);
    }
  }, []);

  const applyLocalPositionFromOverlay = useCallback((positionMs?: number) => {
    const video = videoRef.current;
    if (!video || typeof positionMs !== 'number' || !Number.isFinite(positionMs) || positionMs <= 0) {
      return;
    }
    const targetSec = positionMs / 1000;
    try {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = Math.min(targetSec, Math.max(0, video.duration - 0.5));
      } else {
        video.currentTime = targetSec;
      }
    } catch {
      // ignore seek before metadata is loaded
    }
  }, []);

  // Keep ref in sync for event listeners
  useEffect(() => {
    isPhoneOverlayActiveRef.current = isPhoneOverlayActive;
  }, [isPhoneOverlayActive]);

  // Sync native Android overlay running state, mute state & playback position when active or returning
  useEffect(() => {
    if (!nativeFloatingPipAvailable) return;
    let cancelled = false;
    const syncOverlay = async () => {
      const statusInfo = await getNativeOverlayStatus();
      if (cancelled) return;
      const wasActive = isPhoneOverlayActiveRef.current;
      if (typeof statusInfo.muted === 'boolean' && (statusInfo.running || wasActive)) {
        applyLocalMuteFromOverlay(statusInfo.muted);
      }
      if (wasActive && !statusInfo.running) {
        applyLocalPositionFromOverlay(statusInfo.positionMs);
      }
      isPhoneOverlayActiveRef.current = statusInfo.running;
      setIsPhoneOverlayActive(statusInfo.running);
    };
    void syncOverlay();
    const onVisChange = () => {
      if (document.visibilityState === 'visible') {
        void syncOverlay();
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    const pollTimer = isPhoneOverlayActive
      ? window.setInterval(() => {
          void syncOverlay();
        }, 900)
      : null;
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisChange);
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
      }
    };
  }, [
    nativeFloatingPipAvailable,
    isPhoneOverlayActive,
    applyLocalMuteFromOverlay,
    applyLocalPositionFromOverlay,
  ]);

  // Ensure system PiP exits cleanly if user closes the preview player
  useEffect(() => {
    return () => {
      if (
        typeof document !== 'undefined' &&
        document.pictureInPictureElement === videoRef.current
      ) {
        void document.exitPictureInPicture().catch(() => {});
      }
    };
  }, []);

  function handleToggleMute() {
    const video = videoRef.current;
    if (!video) return;
    const nextMuted = !(video.muted || video.volume === 0);
    video.muted = nextMuted;
    if (!nextMuted && video.volume === 0) {
      video.volume = 1;
    }
    setIsMuted(nextMuted);
    if (isPhoneOverlayActiveRef.current) {
      void setNativeFloatingPipMuted(nextMuted);
    }
  }

  function handleTogglePlayPause() {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      void video.play().catch(() => {});
    } else {
      video.pause();
    }
  }

  function handleToggleFloatingPip() {
    setResizeIndicator(null);
    setIsFloating((prev) => !prev);
  }

  async function handleToggleSystemPip() {
    const video = videoRef.current;
    if (!video) return;
    try {
      const webkitVideo = getWebkitPipVideo(video);
      if (standardPipSupported) {
        if (document.pictureInPictureElement === video) {
          await document.exitPictureInPicture();
        } else {
          await video.requestPictureInPicture();
        }
        return;
      }
      if (webkitVideo && webkitVideo.webkitSetPresentationMode) {
        const nextMode =
          webkitVideo.webkitPresentationMode === 'picture-in-picture'
            ? 'inline'
            : 'picture-in-picture';
        webkitVideo.webkitSetPresentationMode(nextMode);
        return;
      }
      // Fallback to in-app floating PiP when browser lacks desktop/system PiP
      setIsFloating(true);
    } catch {
      setIsFloating(true);
    }
  }

  async function handleTogglePhoneOverlay() {
    if (!nativeFloatingPipAvailable) return;
    setOverlayHint(null);
    if (isPhoneOverlayActive) {
      const lastState = await stopNativeFloatingPip();
      isPhoneOverlayActiveRef.current = false;
      setIsPhoneOverlayActive(false);
      if (typeof lastState.muted === 'boolean') {
        applyLocalMuteFromOverlay(lastState.muted);
      }
      applyLocalPositionFromOverlay(lastState.positionMs);
      void videoRef.current?.play().catch(() => {});
      return;
    }

    const video = videoRef.current;
    const startPositionMs =
      video && Number.isFinite(video.currentTime) && video.currentTime > 0
        ? Math.round(video.currentTime * 1000)
        : 0;
    const preferredW = loadPreferredPipWidth();
    const widthDp = Math.max(180, Math.min(360, Math.round(preferredW ?? 260)));

    if (video && !video.paused) {
      video.pause();
    }

    setPhoneOverlayStarting(true);
    try {
      const effectiveMuted = Boolean(video?.muted || video?.volume === 0 || isMuted);
      const res = await startNativeFloatingPip({
        url: displayStreamUrl,
        streamType,
        title: title || '悬浮试播',
        referer: requestHeaders?.referer,
        origin: requestHeaders?.origin,
        userAgent: requestHeaders?.userAgent,
        cookie: requestHeaders?.cookie,
        muted: effectiveMuted,
        startPositionMs,
        widthDp,
      });
      if (res.started) {
        isPhoneOverlayActiveRef.current = true;
        setIsPhoneOverlayActive(true);
        setIsFloating(false);
        return;
      }
      if (res.needsPermission) {
        setOverlayHint('已打开系统设置，请允许「显示在其他应用上层」权限后返回再点「手机悬浮」');
        return;
      }
      if (res.error) {
        setOverlayHint(res.error);
      }
    } finally {
      setPhoneOverlayStarting(false);
    }
  }

  async function handleStopPhoneOverlayOnly() {
    const lastState = await stopNativeFloatingPip();
    isPhoneOverlayActiveRef.current = false;
    setIsPhoneOverlayActive(false);
    if (typeof lastState.muted === 'boolean') {
      applyLocalMuteFromOverlay(lastState.muted);
    }
    applyLocalPositionFromOverlay(lastState.positionMs);
  }

  function handleCyclePipPresetSize() {
    if (!isFloating || !pipRectRef.current) return;
    const viewport = getViewportSize();
    const headerH = getHeaderHeight();
    const presets = viewport.width < 640 ? [200, 280, 360] : [260, 380, 520];
    const currentW = pipRectRef.current.width;
    const nextW = presets.find((p) => p > currentW + 24) ?? presets[0];
    const rightEdge = pipRectRef.current.x + pipRectRef.current.width;
    const nextRect = clampPipRect(
      {
        x: rightEdge - nextW,
        y: pipRectRef.current.y,
        width: nextW,
      },
      viewport,
      aspectRatioRef.current,
      headerH
    );
    applyFloatingRect(nextRect);
    savePreferredPipWidth(nextRect.width);
    setResizeIndicator(`${nextRect.width}px${ratioLabel ? ` · ${ratioLabel}` : ''}`);
    window.setTimeout(() => {
      setResizeIndicator((cur) =>
        cur?.startsWith(`${nextRect.width}px`) ? null : cur
      );
    }, 900);
  }

  function handlePlayerKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const video = videoRef.current;
    if (e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      handleToggleMute();
    } else if (e.key === 'p' || e.key === 'P') {
      e.preventDefault();
      handleToggleFloatingPip();
    } else if ((e.key === ' ' || e.key === 'k' || e.key === 'K') && video && tag !== 'BUTTON') {
      e.preventDefault();
      handleTogglePlayPause();
    } else if (e.key === 'ArrowLeft' && video) {
      e.preventDefault();
      video.currentTime = Math.max(0, video.currentTime - 5);
    } else if (e.key === 'ArrowRight' && video) {
      e.preventDefault();
      const dur = Number.isFinite(video.duration) ? video.duration : video.currentTime + 5;
      video.currentTime = Math.min(dur, video.currentTime + 5);
    }
  }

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

  // Header pointer drag (moves floating PiP)
  function handleHeaderPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!isFloating || e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button')) return;
    const current =
      pipRectRef.current ||
      getDefaultPipRect(
        getViewportSize(),
        aspectRatioRef.current,
        loadPreferredPipWidth(),
        getHeaderHeight()
      );
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startRect: current,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handleHeaderPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const next = clampPipRect(
      {
        x: drag.startRect.x + (e.clientX - drag.startX),
        y: drag.startRect.y + (e.clientY - drag.startY),
        width: drag.startRect.width,
      },
      getViewportSize(),
      aspectRatioRef.current,
      getHeaderHeight()
    );
    applyFloatingRect(next);
  }

  function handleHeaderPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (dragStateRef.current?.pointerId === e.pointerId) {
      dragStateRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
  }

  // Corner pointer drag (resizes floating PiP while locking natural aspect ratio)
  function startCornerResize(
    corner: 'bottom-right' | 'bottom-left',
    e: React.PointerEvent<HTMLDivElement>
  ) {
    if (!isFloating || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const current =
      pipRectRef.current ||
      getDefaultPipRect(
        getViewportSize(),
        aspectRatioRef.current,
        loadPreferredPipWidth(),
        getHeaderHeight()
      );
    resizeStateRef.current = {
      pointerId: e.pointerId,
      corner,
      startX: e.clientX,
      startY: e.clientY,
      startRect: current,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    setResizeIndicator(
      `${current.width}px${ratioLabel ? ` · ${ratioLabel}` : ''}`
    );
  }

  function handleCornerResizeMove(e: React.PointerEvent<HTMLDivElement>) {
    const rs = resizeStateRef.current;
    if (!rs || rs.pointerId !== e.pointerId) return;
    e.stopPropagation();
    const next = resizePipFromCorner(
      rs.startRect,
      rs.corner,
      e.clientX - rs.startX,
      e.clientY - rs.startY,
      getViewportSize(),
      aspectRatioRef.current,
      getHeaderHeight()
    );
    applyFloatingRect(next);
    setResizeIndicator(`${next.width}px${ratioLabel ? ` · ${ratioLabel}` : ''}`);
  }

  function handleCornerResizeEnd(e: React.PointerEvent<HTMLDivElement>) {
    const rs = resizeStateRef.current;
    if (!rs || rs.pointerId !== e.pointerId) return;
    e.stopPropagation();
    resizeStateRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (pipRectRef.current) {
      savePreferredPipWidth(pipRectRef.current.width);
    }
    setResizeIndicator(null);
  }

  // Two-finger pinch zoom inside floating video area (aspect-ratio locked)
  function handleVideoTouchStart(e: React.TouchEvent<HTMLDivElement>) {
    if (!isFloating || e.touches.length !== 2 || !pipRectRef.current) return;
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    const dist = Math.hypot(dx, dy);
    if (dist > 12) {
      pinchStateRef.current = { startDist: dist, startRect: pipRectRef.current };
    }
  }

  function handleVideoTouchMove(e: React.TouchEvent<HTMLDivElement>) {
    const pinch = pinchStateRef.current;
    if (!isFloating || !pinch || e.touches.length !== 2) return;
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    const dist = Math.hypot(dx, dy);
    if (dist <= 12) return;
    const scale = dist / pinch.startDist;
    const targetWidth = pinch.startRect.width * scale;
    const centerX = pinch.startRect.x + pinch.startRect.width / 2;
    const next = clampPipRect(
      {
        x: centerX - targetWidth / 2,
        y: pinch.startRect.y,
        width: targetWidth,
      },
      getViewportSize(),
      aspectRatioRef.current,
      getHeaderHeight()
    );
    applyFloatingRect(next);
    setResizeIndicator(`${next.width}px${ratioLabel ? ` · ${ratioLabel}` : ''}`);
  }

  function handleVideoTouchEnd() {
    if (!pinchStateRef.current) return;
    pinchStateRef.current = null;
    if (pipRectRef.current) {
      savePreferredPipWidth(pipRectRef.current.width);
    }
    setResizeIndicator(null);
  }

  return (
    <>
      {isFloating && (
        <div
          className="rounded-lg border border-dashed border-blue-300 bg-blue-50/70 px-3 py-2.5 flex items-center justify-between gap-2 text-xs text-blue-800"
          data-testid="pip-inline-placeholder"
        >
          <div className="flex items-center gap-2 min-w-0">
            <PictureInPicture2 className="h-4 w-4 text-blue-600 shrink-0" />
            <span className="truncate">
              正在画中画悬浮试播：{title}（可拖动标题栏、缩放四角或双指捏合）
            </span>
          </div>
          <button
            type="button"
            onClick={handleToggleFloatingPip}
            className="shrink-0 inline-flex items-center gap-1 rounded-md bg-blue-600 hover:bg-blue-700 px-2.5 py-1 text-[11px] font-medium text-white transition-colors"
          >
            <Maximize2 className="h-3 w-3" />
            还原窗口
          </button>
        </div>
      )}

      <div
        ref={cardRef}
        tabIndex={-1}
        onKeyDown={handlePlayerKeyDown}
        data-testid="playback-preview-player"
        data-pip-floating={isFloating ? 'true' : 'false'}
        className={
          isFloating
            ? 'fixed z-50 rounded-xl border border-slate-600/80 bg-slate-950/95 text-white overflow-hidden shadow-2xl shadow-slate-950/70 ring-1 ring-white/10 focus:outline-none'
            : 'rounded-lg border border-slate-200 bg-slate-950 text-white overflow-hidden focus:outline-none focus:ring-2 focus:ring-blue-500/40'
        }
      >
        {/* Header bar (draggable when floating) */}
        <div
          ref={headerRef}
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={handleHeaderPointerUp}
          onPointerCancel={handleHeaderPointerUp}
          onDoubleClick={() => {
            if (isFloating) handleToggleFloatingPip();
          }}
          className={`flex items-center justify-between gap-1.5 bg-slate-900/95 border-b border-slate-800 select-none ${
            isFloating
              ? 'px-2 py-1.5 text-[11px] cursor-grab active:cursor-grabbing touch-none'
              : 'px-2.5 sm:px-3 py-2 text-xs'
          }`}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            {isFloating && (
              <GripHorizontal className="h-3.5 w-3.5 text-slate-500 shrink-0" />
            )}
            {status === 'loading' && (
              <Loader2 className="h-3.5 w-3.5 text-blue-400 animate-spin shrink-0" />
            )}
            <span className="font-medium truncate">
              {isFloating ? title : `在线试播：${title}`}
            </span>
            {!isFloating && (
              <>
                <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px] uppercase shrink-0">
                  {streamType}
                </span>
                {videoDims.w > 0 && videoDims.h > 0 && (
                  <span className="hidden sm:inline-flex px-1.5 py-0.5 rounded bg-slate-800/80 text-sky-300 font-mono text-[10px] shrink-0">
                    {videoDims.w}×{videoDims.h}
                    {ratioLabel ? ` · ${ratioLabel}` : ''}
                  </span>
                )}
                {useCapacitorLoader && (
                  <span className="hidden sm:inline-flex px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800/70 text-[10px] shrink-0">
                    本机原生请求
                  </span>
                )}
              </>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {/* Play / Pause shortcut in floating mode */}
            {isFloating && !errorMsg && (
              <button
                type="button"
                onClick={handleTogglePlayPause}
                aria-label={isPlaying ? '暂停' : '播放'}
                title={isPlaying ? '暂停' : '播放'}
                className="p-1 rounded text-slate-300 hover:text-white hover:bg-slate-800 transition-colors"
              >
                {isPlaying ? (
                  <Pause className="h-3.5 w-3.5" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
              </button>
            )}

            {/* Mute / Unmute toggle (both inline & floating) */}
            <button
              type="button"
              data-testid="preview-mute-btn"
              onClick={handleToggleMute}
              aria-label={isMuted ? '取消静音' : '静音'}
              title={isMuted ? '点击取消静音' : '点击静音'}
              className={`inline-flex items-center gap-1 rounded transition-colors ${
                isFloating ? 'p-1' : 'px-1.5 py-1 text-[11px]'
              } ${
                isMuted
                  ? 'bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800'
              }`}
            >
              {isMuted ? (
                <VolumeX className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <Volume2 className="h-3.5 w-3.5 shrink-0" />
              )}
              {!isFloating && (
                <span className="hidden sm:inline">{isMuted ? '已静音' : '静音'}</span>
              )}
            </button>

            {/* In-app floating PiP toggle / restore */}
            <button
              type="button"
              data-testid="preview-pip-btn"
              onClick={handleToggleFloatingPip}
              aria-label={isFloating ? '还原试播窗口' : '悬浮画中画'}
              title={
                isFloating
                  ? '还原到页面内'
                  : '开启悬浮画中画（可拖动、按原比例缩放）'
              }
              className={`inline-flex items-center gap-1 rounded transition-colors ${
                isFloating
                  ? 'p-1 text-blue-300 hover:text-white hover:bg-blue-600/40'
                  : 'px-1.5 py-1 text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-200'
              }`}
            >
              {isFloating ? (
                <Maximize2 className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <PictureInPicture2 className="h-3.5 w-3.5 shrink-0" />
              )}
              {!isFloating && <span className="hidden sm:inline">画中画</span>}
            </button>

            {/* Native Android phone screen-top floating overlay (independent audio focus) */}
            {canLaunchPhoneOverlay && !errorMsg && (
              <button
                type="button"
                data-testid="preview-phone-overlay-btn"
                disabled={phoneOverlayStarting}
                onClick={() => void handleTogglePhoneOverlay()}
                aria-label={isPhoneOverlayActive ? '关闭手机桌面悬浮' : '手机桌面最上层悬浮'}
                title={
                  isPhoneOverlayActive
                    ? '关闭手机屏幕最上层悬浮并回到这里播放'
                    : '在手机屏幕最上层悬浮播放（切到桌面/其他应用仍置顶，独立音频不抢占其他软件焦点）'
                }
                className={`inline-flex items-center gap-1 rounded transition-colors disabled:opacity-60 ${
                  isFloating ? 'p-1' : 'px-1.5 py-1 text-[11px]'
                } ${
                  isPhoneOverlayActive
                    ? 'bg-emerald-600/30 text-emerald-300 hover:bg-emerald-600/40 border border-emerald-500/40'
                    : 'bg-indigo-600/80 hover:bg-indigo-600 text-white'
                }`}
              >
                {phoneOverlayStarting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                ) : (
                  <Layers className="h-3.5 w-3.5 shrink-0" />
                )}
                {!isFloating && (
                  <span>{isPhoneOverlayActive ? '悬浮中' : '手机悬浮'}</span>
                )}
              </button>
            )}

            {/* System / desktop PiP (floats above desktop, other tabs & apps when supported) */}
            {systemPipSupported && !errorMsg && status === 'ready' && (
              <button
                type="button"
                data-testid="preview-system-pip-btn"
                onClick={() => void handleToggleSystemPip()}
                aria-label={isSystemPip ? '收回桌面画中画' : '弹出桌面画中画'}
                title={
                  isSystemPip
                    ? '退出系统桌面画中画'
                    : '弹出为桌面小窗（切到其他标签页、桌面或其他应用时仍置顶悬浮）'
                }
                className={`inline-flex items-center gap-1 rounded transition-colors ${
                  isFloating ? 'p-1' : 'px-1.5 py-1 text-[11px]'
                } ${
                  isSystemPip
                    ? 'bg-blue-600/30 text-blue-300 hover:bg-blue-600/40'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800'
                }`}
              >
                <AppWindow className="h-3.5 w-3.5 shrink-0" />
                {!isFloating && (
                  <span className="hidden md:inline">
                    {isSystemPip ? '收回小窗' : '桌面小窗'}
                  </span>
                )}
              </button>
            )}

            {/* Quick copy stream URL + headers in inline mode */}
            {!isFloating && (
              <button
                type="button"
                onClick={() => void handleCopyStreamInfo()}
                aria-label="复制直链与请求头"
                title="复制直链 + Referer (MX/VLC)"
                className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              >
                {copiedInfo ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </button>
            )}

            {!isFloating && onOpenEmbed && (embedUrl || displayStreamUrl) && (
              <button
                type="button"
                onClick={onOpenEmbed}
                title="用内置浏览器直开播放页"
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 transition-colors"
              >
                <ExternalLink className="h-3 w-3 shrink-0" />
                <span className="hidden sm:inline">直开播放页</span>
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              aria-label="关闭视频试播"
              title="关闭试播"
              className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800 transition-colors shrink-0"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Permission / error notice banner for phone screen-top overlay */}
        {overlayHint && (
          <div
            data-testid="phone-overlay-hint"
            className="flex items-start justify-between gap-2 border-b border-amber-500/30 bg-amber-950/80 px-2.5 py-1.5 text-[11px] text-amber-200"
          >
            <div className="flex items-start gap-1.5 min-w-0">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
              <span className="leading-snug">{overlayHint}</span>
            </div>
            <button
              type="button"
              onClick={() => setOverlayHint(null)}
              aria-label="关闭提示"
              className="p-0.5 text-amber-300/80 hover:text-amber-100 shrink-0"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Body: error panel or aspect-ratio-locked video */}
        {errorMsg ? (
          <div className="p-3 sm:p-4 flex items-start gap-2.5 text-xs text-amber-200 bg-slate-900/95">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-2 min-w-0 flex-1">
              <div className="font-medium leading-snug">{errorMsg}</div>
              {!isFloating && (
                <>
                  <div className="text-[11px] text-slate-400 break-all">{displayStreamUrl}</div>
                  {requestHeaders?.referer && (
                    <div className="text-[11px] text-slate-400 break-all">
                      Referer: {requestHeaders.referer}
                    </div>
                  )}
                </>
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
                  onClick={() => void handleCopyStreamInfo()}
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
          <div
            ref={videoWrapRef}
            onTouchStart={handleVideoTouchStart}
            onTouchMove={handleVideoTouchMove}
            onTouchEnd={handleVideoTouchEnd}
            onTouchCancel={handleVideoTouchEnd}
            className="relative aspect-video bg-black"
          >
            <video
              ref={videoRef}
              controls
              playsInline
              className="w-full h-full object-contain"
            />

            {/* Clear status overlay when popped out into Android screen-top floating overlay */}
            {isPhoneOverlayActive && (
              <div
                data-testid="phone-overlay-active"
                className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-950/92 px-4 text-center"
              >
                <Layers className="h-6 w-6 text-emerald-400" />
                <div className="space-y-0.5">
                  <div className="text-xs font-medium text-white">
                    已在手机屏幕最上层悬浮播放
                  </div>
                  <div className="text-[11px] text-slate-400">
                    独立音频播放，不抢占音乐或其他应用的播放焦点
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() => void handleTogglePhoneOverlay()}
                    className="inline-flex items-center gap-1 rounded-md bg-emerald-600 hover:bg-emerald-700 px-2.5 py-1 text-[11px] font-medium text-white transition-colors"
                  >
                    <Maximize2 className="h-3 w-3" />
                    回到这里播放
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleStopPhoneOverlayOnly()}
                    className="inline-flex items-center gap-1 rounded-md bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-200 transition-colors"
                  >
                    <X className="h-3 w-3" />
                    关闭桌面悬浮
                  </button>
                </div>
              </div>
            )}

            {/* Clear status overlay when popped out into system/desktop PiP */}
            {!isPhoneOverlayActive && isSystemPip && (
              <div
                data-testid="system-pip-overlay"
                className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-950/90 px-4 text-center"
              >
                <AppWindow className="h-6 w-6 text-blue-400" />
                <div className="space-y-0.5">
                  <div className="text-xs font-medium text-white">
                    已在系统桌面画中画播放
                  </div>
                  <div className="text-[11px] text-slate-400">
                    切到桌面、其他标签页或其他应用时也会置顶悬浮
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleToggleSystemPip()}
                  className="inline-flex items-center gap-1 rounded-md bg-blue-600 hover:bg-blue-700 px-2.5 py-1 text-[11px] font-medium text-white transition-colors"
                >
                  <Maximize2 className="h-3 w-3" />
                  收回播放窗口
                </button>
              </div>
            )}

            {/* Live width & locked ratio readout during drag-resize or pinch */}
            {resizeIndicator && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <span className="rounded-md bg-slate-950/80 border border-white/15 px-2 py-1 text-[11px] font-mono text-white shadow-lg">
                  {resizeIndicator}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Dedicated bottom resize strip in floating mode (keeps native video controls unobstructed) */}
        {isFloating && !errorMsg && (
          <div
            ref={footerRef}
            className="flex items-center justify-between h-5 bg-slate-900/95 border-t border-slate-800/80 select-none"
          >
            <div
              role="separator"
              aria-label="左下角按比例缩放"
              data-testid="pip-resize-bl"
              onPointerDown={(e) => startCornerResize('bottom-left', e)}
              onPointerMove={handleCornerResizeMove}
              onPointerUp={handleCornerResizeEnd}
              onPointerCancel={handleCornerResizeEnd}
              className="h-full w-10 cursor-nesw-resize touch-none flex items-center justify-start pl-2 group"
            >
              <span className="h-2.5 w-2.5 border-b-2 border-l-2 border-slate-400 group-hover:border-blue-400 rounded-bl-[2px] transition-colors" />
            </div>

            <button
              type="button"
              onClick={handleCyclePipPresetSize}
              title="点击切换小 / 中 / 大尺寸（保持原比例）"
              className="text-[10px] font-mono text-slate-400 hover:text-blue-300 truncate px-1.5 transition-colors"
            >
              {resizeIndicator ||
                [ratioLabel || '原比例', isMuted ? '已静音' : '点此切尺寸']
                  .filter(Boolean)
                  .join(' · ')}
            </button>

            <div
              role="separator"
              aria-label="右下角按比例缩放"
              data-testid="pip-resize-br"
              onPointerDown={(e) => startCornerResize('bottom-right', e)}
              onPointerMove={handleCornerResizeMove}
              onPointerUp={handleCornerResizeEnd}
              onPointerCancel={handleCornerResizeEnd}
              className="h-full w-10 cursor-nwse-resize touch-none flex items-center justify-end pr-2 group"
            >
              <span className="h-2.5 w-2.5 border-b-2 border-r-2 border-slate-400 group-hover:border-blue-400 rounded-br-[2px] transition-colors" />
            </div>
          </div>
        )}
      </div>
    </>
  );
}

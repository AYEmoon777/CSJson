import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertTriangle,
  AppWindow,
  Captions,
  Check,
  ChevronDown,
  Cloud,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  GripHorizontal,
  Layers,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Music2,
  Pause,
  PictureInPicture2,
  Play,
  RotateCw,
  ScrollText,
  Settings2,
  Sparkles,
  Square,
  Timer,
  Trash2,
  Unlock,
  Volume2,
  VolumeX,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import { apiUrl, clearApiBaseUrl, getApiBaseUrl, setApiBaseUrl } from '../lib/api';
import {
  createCapacitorHlsLoaderClass,
  getNativeHttpClient,
} from '../lib/hlsNativeBridge';
import {
  appendSubtitleHistory,
  loadSubtitlePrefs,
  normalizeSubtitleLine,
  resolveAutoSubtitlePlan,
  saveSubtitlePrefs,
  startWebVideoSubtitleTap,
  type KaraokeProgressState,
  type SubtitleActiveEngine,
  type SubtitleCloudProvider,
  type SubtitleDisplayMode,
  type SubtitleEnginePref,
  type SubtitleEntry,
  type SubtitleFontSize,
  type WebSubtitleTapController,
} from '../lib/liveSubtitle';
import {
  controlNativeFloatingPip,
  getNativeOverlayStatus,
  isNativeFloatingPipAvailable,
  isNativeSeamlessDockAvailable,
  manageNativeSubtitleModel,
  proxyAwareFetch,
  revealNativeFloatingPip,
  setNativeFloatingPipMode,
  setNativeFloatingPipMuted,
  setNativeFloatingPipSubtitle,
  startNativeFloatingPip,
  stopNativeFloatingPip,
  updateNativeFloatingPipBounds,
  type NativeDockRect,
} from '../lib/nativeBrowser';
import {
  applyRubberBandRect,
  clamp01,
  clampPipRect,
  computeCompanionListMotion,
  computeYoutubeTransitionFrame,
  formatAspectRatioLabel,
  getDefaultPipRect,
  getMiniPipBounds,
  getTopBarBottomOffset,
  getYoutubeExpandedRect,
  PIP_DEFAULT_HEADER_HEIGHT,
  resizePipFromCorner,
  sanitizeAspectRatio,
  stepDampedSpring,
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
  pageUrl?: string;
  useProxy?: boolean;
  globalProxyEnabled?: boolean;
  initialSeekSeconds?: number;
  forceFloating?: boolean;
  pinnedFloating?: boolean;
  onFloatingChange?: (floating: boolean, source: 'user' | 'auto') => void;
  onInlineHeightChange?: (heightPx: number) => void;
  dockSyncKey?: string;
  onExitAutoFloating?: () => void;
  youtubeMode?: boolean;
  youtubeMinimized?: boolean;
  youtubeTopOffset?: number;
  youtubeEnterNonce?: number;
  onYoutubeMinimizedChange?: (minimized: boolean) => void;
  onYoutubeCompanionStyle?: (style: {
    translateY: number;
    opacity: number;
    pointerEvents: 'auto' | 'none';
    topPx: number;
    progress: number;
  }) => void;
  onPlaybackProgress?: (info: {
    currentTimeSeconds: number;
    durationSeconds: number;
    videoWidth?: number;
    videoHeight?: number;
  }) => void;
  onPlaybackReady?: (info: {
    durationSeconds: number;
    videoWidth?: number;
    videoHeight?: number;
  }) => void;
  onPlaybackError?: (errorMessage: string) => void;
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

function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function PlaybackPreviewPlayer({
  src,
  rawUrl,
  streamType,
  title,
  requestHeaders,
  embedUrl,
  pageUrl,
  useProxy = true,
  globalProxyEnabled = false,
  initialSeekSeconds,
  forceFloating,
  pinnedFloating = false,
  onFloatingChange,
  onInlineHeightChange,
  dockSyncKey,
  onExitAutoFloating,
  youtubeMode = false,
  youtubeMinimized = false,
  youtubeTopOffset,
  youtubeEnterNonce,
  onYoutubeMinimizedChange,
  onYoutubeCompanionStyle,
  onPlaybackProgress,
  onPlaybackReady,
  onPlaybackError,
  onOpenEmbed,
  onClose,
}: PlaybackPreviewPlayerProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const fullscreenStageRef = useRef<HTMLDivElement | null>(null);
  const videoWrapRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedInfo, setCopiedInfo] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const [isMuted, setIsMuted] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isFloating, setIsFloating] = useState(Boolean(forceFloating));
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [orientationMode, setOrientationMode] = useState<'auto' | 'landscape' | 'portrait'>('auto');
  const [isSystemPip, setIsSystemPip] = useState(false);
  const [isPhoneOverlayActive, setIsPhoneOverlayActive] = useState(false);
  const [phoneOverlayStarting, setPhoneOverlayStarting] = useState(false);
  const [overlayHint, setOverlayHint] = useState<string | null>(null);
  const [videoDims, setVideoDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [resizeIndicator, setResizeIndicator] = useState<string | null>(null);
  const [nativeOverlayPerm, setNativeOverlayPerm] = useState<boolean | null>(null);
  const [nativePosMs, setNativePosMs] = useState(0);
  const [nativeDurMs, setNativeDurMs] = useState(0);
  const [nativeSeeking, setNativeSeeking] = useState(false);
  const [usingWebViewRelay, setUsingWebViewRelay] = useState(false);

  // Real-time Japanese -> Chinese dual subtitle state
  const [subtitleEnabled, setSubtitleEnabled] = useState(false);
  const [subtitleMode, setSubtitleMode] = useState<SubtitleDisplayMode>(
    () => loadSubtitlePrefs().mode
  );
  const [subtitleFontSize, setSubtitleFontSize] = useState<SubtitleFontSize>(
    () => loadSubtitlePrefs().fontSize
  );
  const [subtitleEnginePref, setSubtitleEnginePref] = useState<SubtitleEnginePref>(
    () => loadSubtitlePrefs().enginePref
  );
  const [subtitleCloudProvider, setSubtitleCloudProvider] = useState<SubtitleCloudProvider>(
    () => loadSubtitlePrefs().cloudProvider
  );
  const [subtitleSyncEnabled, setSubtitleSyncEnabled] = useState<boolean>(
    () => loadSubtitlePrefs().syncEnabled
  );
  const [subtitleKaraokeEnabled, setSubtitleKaraokeEnabled] = useState<boolean>(
    () => loadSubtitlePrefs().karaokeEnabled
  );
  const [subtitleSyncLeadMs, setSubtitleSyncLeadMs] = useState(4800);
  const [subtitleMeasuredLatencyMs, setSubtitleMeasuredLatencyMs] = useState(0);
  const [webKaraokeState, setWebKaraokeState] = useState<KaraokeProgressState | null>(null);
  const [subtitleActiveEngine, setSubtitleActiveEngine] = useState<SubtitleActiveEngine>('none');
  const [showCloudSettings, setShowCloudSettings] = useState(false);
  const [cloudBackendInput, setCloudBackendInput] = useState(() => getApiBaseUrl());
  const [cloudBackendVersion, setCloudBackendVersion] = useState(0);
  const [cloudBackendHint, setCloudBackendHint] = useState<{ ok: boolean; text: string } | null>(
    null
  );
  const [cloudTesting, setCloudTesting] = useState(false);
  const [nativeAndroidSdk, setNativeAndroidSdk] = useState(0);
  const [nativeAndroidRelease, setNativeAndroidRelease] = useState('');
  const [subtitleModelState, setSubtitleModelState] = useState({
    sherpaAvailable: true,
    downloaded: false,
    downloading: false,
    progress: 0,
    status: '',
    sizeBytes: 0,
  });
  const [confirmDeleteModel, setConfirmDeleteModel] = useState(false);
  const [subtitleJa, setSubtitleJa] = useState('');
  const [subtitleZh, setSubtitleZh] = useState('');
  const [subtitleStatus, setSubtitleStatus] = useState('');
  const [subtitleEngine, setSubtitleEngine] = useState('');
  const [subtitleVisible, setSubtitleVisible] = useState(false);
  const [subtitleHistory, setSubtitleHistory] = useState<SubtitleEntry[]>([]);
  const [showSubtitleHistory, setShowSubtitleHistory] = useState(false);
  const [copiedTranscript, setCopiedTranscript] = useState(false);

  const aspectRatioRef = useRef(16 / 9);
  const prevForceFloatingRef = useRef<boolean | undefined>(forceFloating);
  const nativeFsEnteredRef = useRef(false);
  const pipRectRef = useRef<PipRect | null>(null);
  const flipPrevRectRef = useRef<DOMRect | null>(null);
  const warmupAttemptIdRef = useRef(0);
  const isPhoneOverlayActiveRef = useRef(false);
  const suppressNativeMuteEchoRef = useRef(false);
  const nativeDockedStartedRef = useRef(false);
  const boundsRafRef = useRef<number | null>(null);
  const syncBurstRafRef = useRef<number | null>(null);
  const lastSentDockKeyRef = useRef<string>('');
  const lastReportedInlineHRef = useRef(0);
  const nativeSeekingRef = useRef(false);
  const lastPlayedPosMsRef = useRef(0);
  const lastStreamKeyRef = useRef('');
  const lastReportedPosSecRef = useRef(0);
  const lastReportedDurSecRef = useRef(0);
  const lastReportedDimsRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const lastReportAtMsRef = useRef(0);
  const onPlaybackProgressRef = useRef(onPlaybackProgress);
  const onPlaybackReadyRef = useRef(onPlaybackReady);
  const onPlaybackErrorRef = useRef(onPlaybackError);
  onPlaybackProgressRef.current = onPlaybackProgress;
  onPlaybackReadyRef.current = onPlaybackReady;
  onPlaybackErrorRef.current = onPlaybackError;
  const tapSeekDebounceRef = useRef<number | null>(null);
  const webSubtitleTapRef = useRef<WebSubtitleTapController | null>(null);
  const subtitleFadeTimerRef = useRef<number | null>(null);
  const lastNativeSubtitleSeqRef = useRef(-1);
  const subtitleEnabledRef = useRef(false);
  const subtitleModeRef = useRef<SubtitleDisplayMode>(subtitleMode);
  const subtitleFontSizeRef = useRef<SubtitleFontSize>(subtitleFontSize);
  const subtitleEnginePrefRef = useRef<SubtitleEnginePref>(subtitleEnginePref);
  const subtitleCloudProviderRef = useRef<SubtitleCloudProvider>(subtitleCloudProvider);
  const subtitleSyncEnabledRef = useRef<boolean>(subtitleSyncEnabled);
  const subtitleKaraokeEnabledRef = useRef<boolean>(subtitleKaraokeEnabled);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    lastTime: number;
    vx: number;
    vy: number;
    startTime: number;
    moved: boolean;
    source: 'header' | 'video';
    startRect: PipRect;
  } | null>(null);
  const ytDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    vy: number;
    active: boolean;
    source: 'header' | 'video';
    startProgress: number;
  } | null>(null);
  const ytProgressRef = useRef<number>(youtubeMinimized ? 1 : 0);
  const ytCustomMiniRectRef = useRef<PipRect | null>(null);
  const ytAnimRafRef = useRef<number | null>(null);
  const springRafRef = useRef<number | null>(null);
  const ytVideoSuppressClickRef = useRef(false);
  const ytCompanionStyleRef = useRef(onYoutubeCompanionStyle);
  const ytMinimizedChangeRef = useRef(onYoutubeMinimizedChange);
  ytCompanionStyleRef.current = onYoutubeCompanionStyle;
  ytMinimizedChangeRef.current = onYoutubeMinimizedChange;
  const ytTopOffsetRef = useRef(youtubeTopOffset);
  ytTopOffsetRef.current = youtubeTopOffset;
  const ytModeRef = useRef(youtubeMode);
  ytModeRef.current = youtubeMode;
  const miniProgressBarRef = useRef<HTMLDivElement | null>(null);
  const [ytEntering, setYtEntering] = useState(false);
  const [isYtTransitioning, setIsYtTransitioning] = useState(false);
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
  const nativeSeamlessDockAvailable =
    isNativeSeamlessDockAvailable() && /^https?:\/\//i.test(displayStreamUrl);
  const useSingleNativeEngine =
    nativeSeamlessDockAvailable && nativeOverlayPerm === true;
  const canLaunchPhoneOverlay =
    nativeFloatingPipAvailable && /^https?:\/\//i.test(displayStreamUrl);

  const ratioLabel = formatAspectRatioLabel(videoDims.w, videoDims.h);

  const computeDockRect = useCallback((): NativeDockRect => {
    const el = videoWrapRef.current;
    if (!el || typeof window === 'undefined') {
      return { x: 0, y: 0, width: 0, height: 0, fullHeight: 0, offsetY: 0, radiusDp: 0, visible: false };
    }
    const r = el.getBoundingClientRect();
    const fullH = Math.max(0, r.height);
    if (r.width <= 4 || fullH <= 4) {
      return { x: 0, y: 0, width: 0, height: 0, fullHeight: 0, offsetY: 0, radiusDp: 0, visible: false };
    }
    const stickyTop = isFloating ? 0 : 0;
    const visTop = Math.max(stickyTop, r.top);
    const visBottom = Math.min(window.innerHeight, r.bottom);
    const visH = visBottom - visTop;
    const visLeft = Math.max(0, r.left);
    const visRight = Math.min(window.innerWidth, r.right);
    const visW = visRight - visLeft;
    if (visW <= 4 || visH <= 12) {
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: 0,
        fullHeight: Math.round(fullH),
        offsetY: 0,
        radiusDp: 0,
        visible: false,
      };
    }
    return {
      x: Math.round(visLeft),
      y: Math.round(visTop),
      width: Math.round(visW),
      height: Math.round(visH),
      fullHeight: Math.round(fullH),
      offsetY: Math.round(r.top - visTop),
      radiusDp: 0,
      visible: true,
    };
  }, [isFloating]);

  const pushDockedBoundsNow = useCallback(
    (force = false) => {
      if (!useSingleNativeEngine || isPhoneOverlayActiveRef.current || !nativeDockedStartedRef.current) {
        return;
      }
      const rect = computeDockRect();
      const key = `${rect.x},${rect.y},${rect.width},${rect.height},${rect.fullHeight},${rect.offsetY},${rect.visible ? 1 : 0}`;
      if (!force && key === lastSentDockKeyRef.current) return;
      lastSentDockKeyRef.current = key;
      updateNativeFloatingPipBounds(rect);
    },
    [useSingleNativeEngine, computeDockRect]
  );

  const scheduleDockedBoundsSync = useCallback(() => {
    if (!useSingleNativeEngine || isPhoneOverlayActiveRef.current) return;
    if (boundsRafRef.current !== null) return;
    boundsRafRef.current = window.requestAnimationFrame(() => {
      boundsRafRef.current = null;
      pushDockedBoundsNow(false);
    });
  }, [useSingleNativeEngine, pushDockedBoundsNow]);

  // Runs a tight rAF bounds-sync loop during mode switches so native ExoPlayer stays locked to the card frame
  const syncDockedBoundsBurst = useCallback(
    (durationMs = 280) => {
      if (!useSingleNativeEngine || isPhoneOverlayActiveRef.current) return;
      if (syncBurstRafRef.current !== null) {
        window.cancelAnimationFrame(syncBurstRafRef.current);
        syncBurstRafRef.current = null;
      }
      const endAt = performance.now() + durationMs;
      let first = true;
      const tick = () => {
        pushDockedBoundsNow(first);
        first = false;
        if (performance.now() < endAt && !isPhoneOverlayActiveRef.current && nativeDockedStartedRef.current) {
          syncBurstRafRef.current = window.requestAnimationFrame(tick);
        } else {
          syncBurstRafRef.current = null;
        }
      };
      syncBurstRafRef.current = window.requestAnimationFrame(tick);
    },
    [useSingleNativeEngine, pushDockedBoundsNow]
  );

  const getHeaderHeight = useCallback(() => {
    const h = headerRef.current?.offsetHeight || PIP_DEFAULT_HEADER_HEIGHT;
    const f = footerRef.current?.offsetHeight || (isFloating ? 20 : 0);
    return h + f;
  }, [isFloating]);

  const applyAspectRatio = useCallback(() => {
    const wrap = videoWrapRef.current;
    if (!wrap) return;
    const ar = Number.isFinite(aspectRatioRef.current) && aspectRatioRef.current > 0
      ? aspectRatioRef.current
      : 16 / 9;

    if (!isFullscreen) {
      wrap.style.width = '';
      wrap.style.height = '';
      wrap.style.aspectRatio = String(ar);
      return;
    }

    // Strict letterbox fit inside fullscreen stage so neither Web <video> nor native ExoPlayer ever stretches
    const stage = fullscreenStageRef.current;
    const stageW = stage ? stage.clientWidth : window.innerWidth;
    const stageH = stage ? stage.clientHeight : window.innerHeight;
    if (stageW <= 0 || stageH <= 0) {
      wrap.style.width = '';
      wrap.style.height = '';
      wrap.style.aspectRatio = String(ar);
      return;
    }
    let fitW = stageW;
    let fitH = stageW / ar;
    if (fitH > stageH) {
      fitH = stageH;
      fitW = stageH * ar;
    }
    wrap.style.width = `${Math.floor(fitW)}px`;
    wrap.style.height = `${Math.floor(fitH)}px`;
    wrap.style.aspectRatio = String(ar);
  }, [isFullscreen]);

  const applyFloatingRect = useCallback(
    (rect: PipRect) => {
      pipRectRef.current = rect;
      if (!cardRef.current) return;
      cardRef.current.style.left = `${rect.x}px`;
      cardRef.current.style.top = `${rect.y}px`;
      cardRef.current.style.width = `${rect.width}px`;
      applyAspectRatio();
      if (useSingleNativeEngine && !isPhoneOverlayActiveRef.current && nativeDockedStartedRef.current) {
        updateNativeFloatingPipBounds(computeDockRect());
      }
    },
    [applyAspectRatio, useSingleNativeEngine, computeDockRect]
  );

  const clearFloatingStyles = useCallback(() => {
    if (!cardRef.current) return;
    cardRef.current.style.left = '';
    cardRef.current.style.top = '';
    cardRef.current.style.width = '';
    cardRef.current.style.borderRadius = '';
    cardRef.current.style.boxShadow = '';
    cardRef.current.style.willChange = '';
    applyAspectRatio();
    if (useSingleNativeEngine && !isPhoneOverlayActiveRef.current && nativeDockedStartedRef.current) {
      scheduleDockedBoundsSync();
    }
  }, [applyAspectRatio, useSingleNativeEngine, scheduleDockedBoundsSync]);

  const stopMotionLoops = useCallback(() => {
    if (ytAnimRafRef.current !== null) {
      window.cancelAnimationFrame(ytAnimRafRef.current);
      ytAnimRafRef.current = null;
    }
    if (springRafRef.current !== null) {
      window.cancelAnimationFrame(springRafRef.current);
      springRafRef.current = null;
    }
  }, []);

  const resolveYoutubeTopOffset = useCallback(() => {
    if (typeof ytTopOffsetRef.current === 'number' && ytTopOffsetRef.current > 0) {
      return ytTopOffsetRef.current;
    }
    return getTopBarBottomOffset();
  }, []);

  const applyYoutubeFrame = useCallback(
    (progress: number, customMiniRect?: PipRect | null) => {
      const p = clamp01(progress);
      ytProgressRef.current = p;
      const viewport = getViewportSize();
      const topBarBottom = resolveYoutubeTopOffset();
      const ar = aspectRatioRef.current || 16 / 9;
      const expH = headerRef.current?.offsetHeight || 36;
      const miniH = 50;
      const frame = computeYoutubeTransitionFrame({
        progress: p,
        viewport,
        aspectRatio: ar,
        topBarBottom,
        expandedHeaderHeight: expH,
        miniHeaderHeight: miniH,
        preferredMiniWidth: loadPreferredPipWidth(),
        customMiniRect: customMiniRect ?? ytCustomMiniRectRef.current,
      });

      const el = cardRef.current;
      if (el && !isFullscreen) {
        el.style.left = `${frame.x}px`;
        el.style.top = `${frame.y}px`;
        el.style.width = `${frame.width}px`;
        el.style.borderRadius = `${frame.borderRadius}px`;
        el.style.boxShadow =
          frame.shadowOpacity > 0.02
            ? `0 ${Math.round(6 + frame.shadowOpacity * 16)}px ${Math.round(14 + frame.shadowOpacity * 26)}px rgba(2, 6, 23, ${(0.35 + frame.shadowOpacity * 0.4).toFixed(3)})`
            : '0 2px 10px rgba(2, 6, 23, 0.25)';
      }

      const wrap = videoWrapRef.current;
      if (wrap && !isFullscreen) {
        wrap.style.width = '';
        wrap.style.height = `${frame.videoHeight}px`;
        wrap.style.aspectRatio = String(ar);
      }

      if (p >= 0.995) {
        pipRectRef.current = {
          x: Math.round(frame.x),
          y: Math.round(frame.y),
          width: Math.round(frame.width),
        };
      }

      const expRect = getYoutubeExpandedRect({
        viewport,
        aspectRatio: ar,
        topBarBottom,
        headerHeight: expH,
      });
      const companion = computeCompanionListMotion(p);
      ytCompanionStyleRef.current?.({
        translateY: companion.translateY,
        opacity: companion.opacity,
        pointerEvents: companion.pointerEvents,
        topPx: Math.round(expRect.y + expRect.totalHeight),
        progress: p,
      });

      if (useSingleNativeEngine && !isPhoneOverlayActiveRef.current && nativeDockedStartedRef.current) {
        updateNativeFloatingPipBounds(computeDockRect());
      }
    },
    [isFullscreen, resolveYoutubeTopOffset, useSingleNativeEngine, computeDockRect]
  );

  const animateYoutubeTo = useCallback(
    (targetProgress: 0 | 1) => {
      stopMotionLoops();
      const startProgress = ytProgressRef.current;
      if (Math.abs(targetProgress - startProgress) < 0.005) {
        applyYoutubeFrame(targetProgress, targetProgress === 0 ? ytCustomMiniRectRef.current : undefined);
        if (targetProgress === 0) {
          ytCustomMiniRectRef.current = null;
          setIsFloating(false);
          ytMinimizedChangeRef.current?.(false);
          onFloatingChange?.(false, 'user');
        } else {
          setIsFloating(true);
          ytMinimizedChangeRef.current?.(true);
          onFloatingChange?.(true, 'user');
        }
        setIsYtTransitioning(false);
        return;
      }

      setIsYtTransitioning(true);
      const distance = Math.abs(targetProgress - startProgress);
      const durationMs = Math.max(190, Math.min(340, Math.round(distance * 330)));
      const startedAt = performance.now();
      const customRectSnapshot =
        targetProgress === 0 ? ytCustomMiniRectRef.current : null;

      if (cardRef.current) {
        cardRef.current.style.willChange = 'left, top, width, border-radius';
      }

      const step = (now: number) => {
        const rawT = Math.min(1, (now - startedAt) / durationMs);
        // Crisp YouTube ease-out deceleration curve
        const eased = 1 - Math.pow(1 - rawT, 3.2);
        const cur = startProgress + (targetProgress - startProgress) * eased;
        applyYoutubeFrame(cur, customRectSnapshot);
        if (rawT < 1) {
          ytAnimRafRef.current = window.requestAnimationFrame(step);
        } else {
          ytAnimRafRef.current = null;
          if (cardRef.current) {
            cardRef.current.style.willChange = '';
          }
          setIsYtTransitioning(false);
          if (targetProgress === 0) {
            ytCustomMiniRectRef.current = null;
            setIsFloating(false);
            ytMinimizedChangeRef.current?.(false);
            onFloatingChange?.(false, 'user');
            if (useSingleNativeEngine) {
              lastSentDockKeyRef.current = '';
              syncDockedBoundsBurst(180);
            }
          } else {
            setIsFloating(true);
            ytMinimizedChangeRef.current?.(true);
            onFloatingChange?.(true, 'user');
            if (useSingleNativeEngine) {
              lastSentDockKeyRef.current = '';
              syncDockedBoundsBurst(180);
            }
          }
        }
      };
      ytAnimRafRef.current = window.requestAnimationFrame(step);
    },
    [stopMotionLoops, applyYoutubeFrame, onFloatingChange, useSingleNativeEngine, syncDockedBoundsBurst]
  );

  const launchMiniPipSpring = useCallback(
    (startRect: PipRect, initVx: number, initVy: number) => {
      stopMotionLoops();
      const viewport = getViewportSize();
      const headerH = getHeaderHeight();
      const topSafeInset = ytModeRef.current ? Math.max(8, resolveYoutubeTopOffset()) : 8;
      const bounds = getMiniPipBounds(
        startRect.width,
        viewport,
        aspectRatioRef.current,
        headerH,
        topSafeInset
      );

      // Gentle momentum projection so edge flicks bounce elastically, while mid-screen drops stay where placed
      const projectedX = startRect.x + initVx * 0.095;
      const projectedY = startRect.y + initVy * 0.095;
      const targetX = Math.max(bounds.minX, Math.min(bounds.maxX, projectedX));
      const targetY = Math.max(bounds.minY, Math.min(bounds.maxY, projectedY));

      let x = startRect.x;
      let y = startRect.y;
      let vx = initVx * 0.65;
      let vy = initVy * 0.65;
      let lastNow = performance.now();

      const tick = (now: number) => {
        const dt = (now - lastNow) / 1000;
        lastNow = now;
        const sx = stepDampedSpring({ value: x, target: targetX, velocity: vx }, dt, 290, 20);
        const sy = stepDampedSpring({ value: y, target: targetY, velocity: vy }, dt, 290, 20);
        x = sx.value;
        y = sy.value;
        vx = sx.velocity;
        vy = sy.velocity;

        const nextRect: PipRect = { x, y, width: bounds.width };
        pipRectRef.current = nextRect;
        if (ytModeRef.current) {
          ytCustomMiniRectRef.current = nextRect;
        }
        if (cardRef.current) {
          cardRef.current.style.left = `${x}px`;
          cardRef.current.style.top = `${y}px`;
          cardRef.current.style.width = `${bounds.width}px`;
        }
        if (useSingleNativeEngine && !isPhoneOverlayActiveRef.current && nativeDockedStartedRef.current) {
          updateNativeFloatingPipBounds(computeDockRect());
        }

        if (!sx.settled || !sy.settled) {
          springRafRef.current = window.requestAnimationFrame(tick);
        } else {
          springRafRef.current = null;
          const settledRect: PipRect = {
            x: Math.round(targetX),
            y: Math.round(targetY),
            width: bounds.width,
          };
          pipRectRef.current = settledRect;
          if (ytModeRef.current) {
            ytCustomMiniRectRef.current = settledRect;
          }
          if (cardRef.current) {
            cardRef.current.style.left = `${settledRect.x}px`;
            cardRef.current.style.top = `${settledRect.y}px`;
          }
        }
      };
      springRafRef.current = window.requestAnimationFrame(tick);
    },
    [stopMotionLoops, getHeaderHeight, resolveYoutubeTopOffset, useSingleNativeEngine, computeDockRect]
  );

  // Clean up any running transition / spring loop on unmount
  useEffect(() => {
    return () => {
      stopMotionLoops();
    };
  }, [stopMotionLoops]);

  // Check Android overlay permission once (and re-check when returning from Settings)
  useEffect(() => {
    if (!nativeSeamlessDockAvailable) {
      setNativeOverlayPerm(false);
      return;
    }
    let cancelled = false;
    const checkPerm = async () => {
      const st = await getNativeOverlayStatus();
      if (!cancelled) {
        setNativeOverlayPerm(Boolean(st.canDrawOverlays));
      }
    };
    void checkPerm();
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void checkPerm();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [nativeSeamlessDockAvailable]);

  // Single-engine native ExoPlayer lifecycle (docked inside videoWrapRef for 0ms zero-reload switching)
  useEffect(() => {
    if (!useSingleNativeEngine) return;
    let cancelled = false;
    const isSameStreamRetry = lastStreamKeyRef.current === displayStreamUrl;
    if (!isSameStreamRetry) {
      lastStreamKeyRef.current = displayStreamUrl;
      lastPlayedPosMsRef.current = 0;
    }
    const seedSeekMs =
      !isSameStreamRetry &&
      typeof initialSeekSeconds === 'number' &&
      Number.isFinite(initialSeekSeconds) &&
      initialSeekSeconds > 0
        ? Math.round(initialSeekSeconds * 1000)
        : 0;
    const resumeFromMs = isSameStreamRetry
      ? Math.max(0, lastPlayedPosMsRef.current)
      : seedSeekMs;

    setStatus('loading');
    setErrorMsg(null);
    setNativePosMs(resumeFromMs);
    if (!isSameStreamRetry) {
      setNativeDurMs(0);
    }
    setUsingWebViewRelay(false);
    nativeDockedStartedRef.current = false;

    const boot = async () => {
      const rect = computeDockRect();
      const preferredW = loadPreferredPipWidth();
      const widthDp = Math.max(180, Math.min(340, Math.round(preferredW ?? 250)));
      const res = await startNativeFloatingPip({
        url: displayStreamUrl,
        streamType,
        title: title || '悬浮试播',
        referer: requestHeaders?.referer,
        origin: requestHeaders?.origin,
        pageUrl: pageUrl || embedUrl,
        userAgent: requestHeaders?.userAgent,
        cookie: requestHeaders?.cookie,
        muted: isMuted,
        startPositionMs: resumeFromMs,
        widthDp,
        mode: 'docked',
        dockRect: rect,
        useProxy,
      });
      if (cancelled) return;
      if (res.needsPermission) {
        setNativeOverlayPerm(false);
        return;
      }
      if (!res.started) {
        setStatus('error');
        setErrorMsg(res.error || '原生播放器启动失败，请重试或直开播放页');
        return;
      }
      nativeDockedStartedRef.current = true;
      isPhoneOverlayActiveRef.current = false;
      setIsPhoneOverlayActive(false);
      if (subtitleEnabledRef.current) {
        const cloudBase = getApiBaseUrl();
        void setNativeFloatingPipSubtitle({
          enabled: true,
          mode: subtitleModeRef.current,
          fontSize: subtitleFontSizeRef.current,
          enginePref: subtitleEnginePrefRef.current,
          cloudProvider: subtitleCloudProviderRef.current,
          cloudEndpoint: cloudBase ? apiUrl('/api/subtitle/transcribe-ja') : '',
          syncEnabled: subtitleSyncEnabledRef.current,
          karaokeEnabled: subtitleKaraokeEnabledRef.current,
        });
      }
      // Push crisp post-layout rect right after service attaches
      window.setTimeout(() => {
        if (!cancelled && !isPhoneOverlayActiveRef.current) {
          updateNativeFloatingPipBounds(computeDockRect());
        }
      }, 120);
    };
    void boot();

    const timer = window.setInterval(async () => {
      if (cancelled) return;
      const st = await getNativeOverlayStatus();
      if (cancelled) return;
      if (st.error) {
        setStatus('error');
        setErrorMsg(`无法播放：${st.error}`);
      } else if (st.ready) {
        setStatus('ready');
      }
      if (typeof st.muted === 'boolean') {
        setIsMuted(st.muted);
      }
      if (typeof st.playing === 'boolean') {
        setIsPlaying(st.playing);
      }
      if (typeof st.usingWebViewRelay === 'boolean') {
        setUsingWebViewRelay(st.usingWebViewRelay);
      }
      if (typeof st.androidSdk === 'number' && st.androidSdk > 0) {
        setNativeAndroidSdk((prev) => (prev === st.androidSdk ? prev : st.androidSdk!));
      }
      if (st.androidRelease) {
        setNativeAndroidRelease((prev) => (prev === st.androidRelease ? prev : st.androidRelease!));
      }
      if (st.subtitleActiveEngine) {
        setSubtitleActiveEngine((prev) =>
          prev === st.subtitleActiveEngine ? prev : st.subtitleActiveEngine!
        );
      }
      if (
        typeof st.subtitleModelDownloaded === 'boolean' ||
        typeof st.subtitleModelDownloading === 'boolean'
      ) {
        setSubtitleModelState((prev) => {
          const next = {
            sherpaAvailable: st.subtitleSherpaAvailable ?? prev.sherpaAvailable,
            downloaded: st.subtitleModelDownloaded ?? prev.downloaded,
            downloading: st.subtitleModelDownloading ?? prev.downloading,
            progress: st.subtitleModelProgress ?? prev.progress,
            status: st.subtitleModelStatus ?? prev.status,
            sizeBytes: st.subtitleModelSizeBytes ?? prev.sizeBytes,
          };
          if (
            prev.sherpaAvailable === next.sherpaAvailable &&
            prev.downloaded === next.downloaded &&
            prev.downloading === next.downloading &&
            prev.progress === next.progress &&
            prev.status === next.status &&
            prev.sizeBytes === next.sizeBytes
          ) {
            return prev;
          }
          return next;
        });
      }
      if (typeof st.subtitleSyncLeadMs === 'number' && st.subtitleSyncLeadMs > 0) {
        setSubtitleSyncLeadMs((prev) =>
          prev === st.subtitleSyncLeadMs ? prev : st.subtitleSyncLeadMs!
        );
      }
      if (typeof st.subtitleMeasuredLatencyMs === 'number' && st.subtitleMeasuredLatencyMs >= 0) {
        setSubtitleMeasuredLatencyMs((prev) =>
          prev === st.subtitleMeasuredLatencyMs ? prev : st.subtitleMeasuredLatencyMs!
        );
      }
      if (
        subtitleEnabledRef.current &&
        typeof st.subtitleSeq === 'number' &&
        st.subtitleSeq !== lastNativeSubtitleSeqRef.current
      ) {
        lastNativeSubtitleSeqRef.current = st.subtitleSeq;
        const ja = normalizeSubtitleLine(st.subtitleJa || '');
        const zh = normalizeSubtitleLine(st.subtitleZh || '');
        setSubtitleJa(ja);
        setSubtitleZh(zh);
        setSubtitleStatus(st.subtitleStatus || '');
        if (st.subtitleEngine) setSubtitleEngine(st.subtitleEngine);
        if (ja || zh) {
          setSubtitleHistory((prev) => appendSubtitleHistory(prev, ja, zh));
        }
      }
      if (!nativeSeekingRef.current && typeof st.positionMs === 'number') {
        setNativePosMs(st.positionMs);
        if (st.positionMs > 0) {
          lastPlayedPosMsRef.current = st.positionMs;
          lastReportedPosSecRef.current = st.positionMs / 1000;
        }
      }
      if (typeof st.durationMs === 'number' && st.durationMs > 0) {
        setNativeDurMs(st.durationMs);
        lastReportedDurSecRef.current = st.durationMs / 1000;
      }
      if (
        typeof st.videoWidth === 'number' &&
        st.videoWidth > 0 &&
        typeof st.videoHeight === 'number' &&
        st.videoHeight > 0
      ) {
        lastReportedDimsRef.current = { w: st.videoWidth, h: st.videoHeight };
        const nextRatio = sanitizeAspectRatio(st.videoWidth, st.videoHeight);
        if (Math.abs(nextRatio - aspectRatioRef.current) > 0.01) {
          aspectRatioRef.current = nextRatio;
          setVideoDims({ w: st.videoWidth, h: st.videoHeight });
          applyAspectRatio();
          scheduleDockedBoundsSync();
        }
      }
      if (onPlaybackProgressRef.current && st.ready) {
        const now = Date.now();
        if (now - lastReportAtMsRef.current >= 2500) {
          lastReportAtMsRef.current = now;
          onPlaybackProgressRef.current({
            currentTimeSeconds: lastReportedPosSecRef.current,
            durationSeconds: lastReportedDurSecRef.current,
            videoWidth: lastReportedDimsRef.current.w || undefined,
            videoHeight: lastReportedDimsRef.current.h || undefined,
          });
        }
      }
      if (st.running && (st.mode === 'overlay' || st.mode === 'docked')) {
        const overlayOn = st.mode === 'overlay';
        if (isPhoneOverlayActiveRef.current !== overlayOn) {
          isPhoneOverlayActiveRef.current = overlayOn;
          setIsPhoneOverlayActive(overlayOn);
          if (!overlayOn) {
            scheduleDockedBoundsSync();
          }
        }
      }
    }, 300);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      nativeDockedStartedRef.current = false;
      isPhoneOverlayActiveRef.current = false;
      void stopNativeFloatingPip();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useSingleNativeEngine, displayStreamUrl, streamType, retryNonce, useProxy]);

  // Keep docked native ExoPlayer glued pixel-perfectly on scroll / resize / layout changes
  useEffect(() => {
    if (!useSingleNativeEngine || isPhoneOverlayActive) return;
    scheduleDockedBoundsSync();
    const onScrollOrResize = () => scheduleDockedBoundsSync();
    window.addEventListener('scroll', onScrollOrResize, { passive: true, capture: true });
    window.addEventListener('resize', onScrollOrResize, { passive: true });
    const ro =
      typeof ResizeObserver !== 'undefined' && videoWrapRef.current
        ? new ResizeObserver(() => scheduleDockedBoundsSync())
        : null;
    if (ro && videoWrapRef.current) {
      ro.observe(videoWrapRef.current);
    }
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, { capture: true } as EventListenerOptions);
      window.removeEventListener('resize', onScrollOrResize);
      ro?.disconnect();
      if (boundsRafRef.current !== null) {
        window.cancelAnimationFrame(boundsRafRef.current);
        boundsRafRef.current = null;
      }
    };
  }, [useSingleNativeEngine, isPhoneOverlayActive, isFloating, scheduleDockedBoundsSync]);

  // WebView HLS / native <video> lifecycle (used on Web/iOS or when overlay permission isn't granted yet)
  useEffect(() => {
    if (nativeSeamlessDockAvailable && nativeOverlayPerm !== false) return;
    const video = videoRef.current;
    if (!video || !src) return;

    setStatus('loading');
    setErrorMsg(null);
    setUsingWebViewRelay(false);
    let hls: Hls | null = null;

    if (streamType === 'hls' && Hls.isSupported()) {
      const CustomLoader = useCapacitorLoader
        ? createCapacitorHlsLoaderClass(requestHeaders, undefined, {
            onRelayActivated: () => setUsingWebViewRelay(true),
            useProxy,
          })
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
  }, [src, streamType, useCapacitorLoader, requestHeaders, nativeSeamlessDockAvailable, nativeOverlayPerm, retryNonce, useProxy]);

  const appliedSeekKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      typeof initialSeekSeconds !== 'number' ||
      !Number.isFinite(initialSeekSeconds) ||
      initialSeekSeconds < 0
    ) {
      return;
    }
    const seekKey = `${src}::${initialSeekSeconds}`;
    if (appliedSeekKeyRef.current === seekKey) return;
    if (status !== 'ready') return;
    const video = videoRef.current;
    if (!video) return;
    const applySeek = () => {
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
      const target = dur ? Math.min(Math.max(0, initialSeekSeconds), Math.max(0, dur - 0.25)) : initialSeekSeconds;
      try {
        video.currentTime = target;
        appliedSeekKeyRef.current = seekKey;
        void video.play().catch(() => {});
      } catch {
        // ignore seek error before metadata ready
      }
    };
    if (video.readyState >= 1) {
      applySeek();
      return;
    }
    const onMeta = () => applySeek();
    video.addEventListener('loadedmetadata', onMeta, { once: true });
    return () => video.removeEventListener('loadedmetadata', onMeta);
  }, [src, status, initialSeekSeconds]);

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

    const reportProgress = (force = false) => {
      const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      if (cur > 0) lastReportedPosSecRef.current = cur;
      if (dur > 0) lastReportedDurSecRef.current = dur;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        lastReportedDimsRef.current = { w: video.videoWidth, h: video.videoHeight };
      }
      if (!onPlaybackProgressRef.current) return;
      const now = Date.now();
      if (!force && now - lastReportAtMsRef.current < 2500) return;
      lastReportAtMsRef.current = now;
      onPlaybackProgressRef.current({
        currentTimeSeconds: lastReportedPosSecRef.current,
        durationSeconds: lastReportedDurSecRef.current,
        videoWidth: lastReportedDimsRef.current.w || undefined,
        videoHeight: lastReportedDimsRef.current.h || undefined,
      });
    };
    const onTimeUpdate = () => reportProgress(false);
    const onPauseOrSeek = () => reportProgress(true);
    const onVisFlush = () => {
      if (document.visibilityState === 'hidden') reportProgress(true);
    };

    syncDims();
    syncMute();
    syncPlay();

    video.addEventListener('loadedmetadata', syncDims);
    video.addEventListener('resize', syncDims);
    video.addEventListener('volumechange', syncMute);
    video.addEventListener('play', syncPlay);
    video.addEventListener('pause', syncPlay);
    video.addEventListener('pause', onPauseOrSeek);
    video.addEventListener('seeked', onPauseOrSeek);
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('ended', syncPlay);
    video.addEventListener('ended', onPauseOrSeek);
    video.addEventListener('enterpictureinpicture', onEnterPip);
    video.addEventListener('leavepictureinpicture', onLeavePip);
    video.addEventListener('webkitpresentationmodechanged', onWebkitModeChange);
    document.addEventListener('visibilitychange', onVisFlush);

    return () => {
      reportProgress(true);
      video.removeEventListener('loadedmetadata', syncDims);
      video.removeEventListener('resize', syncDims);
      video.removeEventListener('volumechange', syncMute);
      video.removeEventListener('play', syncPlay);
      video.removeEventListener('pause', syncPlay);
      video.removeEventListener('pause', onPauseOrSeek);
      video.removeEventListener('seeked', onPauseOrSeek);
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('ended', syncPlay);
      video.removeEventListener('ended', onPauseOrSeek);
      video.removeEventListener('enterpictureinpicture', onEnterPip);
      video.removeEventListener('leavepictureinpicture', onLeavePip);
      video.removeEventListener('webkitpresentationmodechanged', onWebkitModeChange);
      document.removeEventListener('visibilitychange', onVisFlush);
    };
  }, [isFloating, applyAspectRatio, applyFloatingRect, getHeaderHeight]);

  // Notify parent when playback transitions to ready or error
  const prevReportedStatusRef = useRef<'loading' | 'ready' | 'error'>('loading');
  useEffect(() => {
    if (status === 'ready' && prevReportedStatusRef.current !== 'ready') {
      const video = videoRef.current;
      const dur =
        video && Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : lastReportedDurSecRef.current;
      if (dur > 0) lastReportedDurSecRef.current = dur;
      onPlaybackReadyRef.current?.({
        durationSeconds: dur,
        videoWidth: video?.videoWidth || lastReportedDimsRef.current.w || undefined,
        videoHeight: video?.videoHeight || lastReportedDimsRef.current.h || undefined,
      });
    } else if (status === 'error' && errorMsg && prevReportedStatusRef.current !== 'error') {
      onPlaybackErrorRef.current?.(errorMsg);
    }
    prevReportedStatusRef.current = status;
  }, [status, errorMsg]);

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

  // Helper to apply/release ScreenOrientation lock gracefully
  const applyOrientationPreference = useCallback(
    (mode: 'auto' | 'landscape' | 'portrait') => {
      try {
        const ori = (typeof screen !== 'undefined' ? screen.orientation : undefined) as
          | (ScreenOrientation & {
              lock?: (type: 'landscape' | 'portrait') => Promise<void>;
              unlock?: () => void;
            })
          | undefined;
        if (!ori) return;
        if (mode === 'auto') {
          ori.unlock?.();
        } else if (typeof ori.lock === 'function') {
          void ori.lock(mode).catch(() => {});
        }
      } catch {
        // Orientation lock is optional and restricted on some desktop browsers/WebViews
      }
    },
    []
  );

  // Sync cross-tab auto-floating ONLY on transitions AND never override user-pinned 应用内悬浮
  useEffect(() => {
    if (youtubeMode) return;
    const prevForced = prevForceFloatingRef.current;
    prevForceFloatingRef.current = forceFloating;
    if (forceFloating === true && prevForced !== true) {
      if (isFullscreen) {
        setIsFullscreen(false);
        setOrientationMode('auto');
        applyOrientationPreference('auto');
      }
      setIsFloating(true);
      syncDockedBoundsBurst(280);
    } else if (forceFloating === false && prevForced === true) {
      if (pinnedFloating) {
        // User explicitly chose mode 2 (应用内悬浮) — keep floating across all tab switches
        return;
      }
      setIsFloating(false);
      syncDockedBoundsBurst(280);
    }
  }, [youtubeMode, forceFloating, pinnedFloating, isFullscreen, syncDockedBoundsBurst, applyOrientationPreference]);

  // Synchronize YouTube mode transitions (entrance from workbench, external minimize on tab switch, expand)
  useLayoutEffect(() => {
    if (!youtubeMode || isFullscreen) return;
    if (youtubeMinimized && ytProgressRef.current < 0.99) {
      animateYoutubeTo(1);
    } else if (!youtubeMinimized && ytProgressRef.current > 0.01) {
      animateYoutubeTo(0);
    } else {
      applyYoutubeFrame(youtubeMinimized ? 1 : 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [youtubeMode, youtubeMinimized, youtubeTopOffset, isFullscreen]);

  // Play crisp entrance animation when switching from ExtractorWorkbench to History YouTube view
  useEffect(() => {
    if (!youtubeMode || !youtubeEnterNonce || youtubeMinimized) return;
    ytCustomMiniRectRef.current = null;
    ytProgressRef.current = 0;
    setIsFloating(false);
    setYtEntering(true);
    applyYoutubeFrame(0);
    const t = window.setTimeout(() => setYtEntering(false), 320);
    return () => window.clearTimeout(t);
  }, [youtubeMode, youtubeEnterNonce, youtubeMinimized, applyYoutubeFrame]);

  // Keep mini-player progress bar updated smoothly (Web <video> + native ExoPlayer)
  useEffect(() => {
    const bar = miniProgressBarRef.current;
    if (!bar) return;
    if (useSingleNativeEngine) {
      const ratio = nativeDurMs > 0 ? Math.min(1, Math.max(0, nativePosMs / nativeDurMs)) : 0;
      bar.style.width = `${(ratio * 100).toFixed(2)}%`;
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    const syncBar = () => {
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const ratio = dur > 0 ? Math.min(1, Math.max(0, cur / dur)) : 0;
      if (miniProgressBarRef.current) {
        miniProgressBarRef.current.style.width = `${(ratio * 100).toFixed(2)}%`;
      }
    };
    syncBar();
    video.addEventListener('timeupdate', syncBar);
    return () => video.removeEventListener('timeupdate', syncBar);
  }, [isFloating, useSingleNativeEngine, nativePosMs, nativeDurMs, src]);

  // Measure and report inline card height so history card slots stay pixel-matched with zero overlap
  useEffect(() => {
    if (!onInlineHeightChange || isFloating || isFullscreen) return;
    const el = cardRef.current;
    if (!el) return;
    const report = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 40 && Math.abs(h - lastReportedInlineHRef.current) >= 1) {
        lastReportedInlineHRef.current = h;
        onInlineHeightChange(h);
      }
    };
    report();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(report) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [onInlineHeightChange, isFloating, isFullscreen, status, errorMsg, videoDims.w, videoDims.h, useSingleNativeEngine]);

  // Immediately re-sync native ExoPlayer when inline dock slot position moves (e.g., switching history cards)
  useLayoutEffect(() => {
    if (!dockSyncKey || !useSingleNativeEngine || isFloating || isFullscreen || isPhoneOverlayActive) {
      return;
    }
    lastSentDockKeyRef.current = '';
    syncDockedBoundsBurst(200);
  }, [dockSyncKey, useSingleNativeEngine, isFloating, isFullscreen, isPhoneOverlayActive, syncDockedBoundsBurst]);

  // Refit strict aspect-ratio fullscreen box on resize / gravity-sensor rotation
  useEffect(() => {
    applyAspectRatio();
    if (!isFullscreen) return;
    const onRefit = () => {
      window.requestAnimationFrame(() => {
        applyAspectRatio();
        if (useSingleNativeEngine) {
          scheduleDockedBoundsSync();
        }
      });
    };
    window.addEventListener('resize', onRefit, { passive: true });
    window.addEventListener('orientationchange', onRefit, { passive: true });
    const stage = fullscreenStageRef.current;
    const ro = typeof ResizeObserver !== 'undefined' && stage ? new ResizeObserver(onRefit) : null;
    if (ro && stage) ro.observe(stage);
    onRefit();
    return () => {
      window.removeEventListener('resize', onRefit);
      window.removeEventListener('orientationchange', onRefit);
      ro?.disconnect();
    };
  }, [isFullscreen, videoDims.w, videoDims.h, applyAspectRatio, useSingleNativeEngine, scheduleDockedBoundsSync]);

  // Sync native browser Fullscreen API exit (Escape / system back gesture)
  useEffect(() => {
    const onFsChange = () => {
      const fsEl =
        document.fullscreenElement ||
        (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement;
      if (!fsEl && nativeFsEnteredRef.current) {
        nativeFsEnteredRef.current = false;
        setIsFullscreen(false);
        setOrientationMode('auto');
        applyOrientationPreference('auto');
      }
      window.requestAnimationFrame(() => {
        applyAspectRatio();
        if (useSingleNativeEngine) {
          window.setTimeout(() => scheduleDockedBoundsSync(), 120);
        }
      });
    };
    const onKeyEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreen) {
        e.preventDefault();
        nativeFsEnteredRef.current = false;
        setIsFullscreen(false);
        setOrientationMode('auto');
        applyOrientationPreference('auto');
        const doc = document as Document & {
          webkitFullscreenElement?: Element;
          webkitExitFullscreen?: () => Promise<void> | void;
        };
        if (document.fullscreenElement) {
          void document.exitFullscreen?.().catch(() => {});
        } else if (doc.webkitFullscreenElement) {
          void doc.webkitExitFullscreen?.();
        }
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    window.addEventListener('keydown', onKeyEsc);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
      window.removeEventListener('keydown', onKeyEsc);
    };
  }, [isFullscreen, useSingleNativeEngine, scheduleDockedBoundsSync, applyAspectRatio, applyOrientationPreference]);

  // Lock body scroll while in immersive fullscreen
  useEffect(() => {
    if (!isFullscreen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [isFullscreen]);

  // Apply or clear floating PiP geometry cleanly with frame-locked native ExoPlayer sync
  useLayoutEffect(() => {
    const el = cardRef.current;
    flipPrevRectRef.current = null;

    if (youtubeMode && !isFullscreen) {
      applyYoutubeFrame(youtubeMinimized ? 1 : 0);
      if (useSingleNativeEngine) {
        lastSentDockKeyRef.current = '';
        syncDockedBoundsBurst(240);
      }
      return;
    }

    if (!isFloating || isFullscreen) {
      clearFloatingStyles();
    } else {
      const viewport = getViewportSize();
      const headerH = getHeaderHeight();
      const nextRect = pipRectRef.current
        ? clampPipRect(pipRectRef.current, viewport, aspectRatioRef.current, headerH)
        : getDefaultPipRect(viewport, aspectRatioRef.current, loadPreferredPipWidth(), headerH);
      applyFloatingRect(nextRect);
    }

    if (useSingleNativeEngine) {
      // Zero transform animation on native ExoPlayer so SurfaceView NEVER lags behind the card frame
      lastSentDockKeyRef.current = '';
      syncDockedBoundsBurst(260);
      return;
    }

    // Lightweight non-stretching fade settle on Web <video> for crisp stutter-free switching
    if (el && typeof el.animate === 'function') {
      try {
        el.animate([{ opacity: 0.88 }, { opacity: 1 }], {
          duration: 130,
          easing: 'ease-out',
        });
      } catch {
        // ignore Web Animations API restrictions
      }
    }
  }, [youtubeMode, youtubeMinimized, isFloating, isFullscreen, useSingleNativeEngine, applyYoutubeFrame, applyFloatingRect, clearFloatingStyles, getHeaderHeight, syncDockedBoundsBurst]);

  // Keep floating PiP / YouTube docked frame safely inside viewport on window resize / rotation
  useEffect(() => {
    if (!isFloating && !youtubeMode) return;
    const handleViewportResize = () => {
      if (youtubeMode && !isFullscreen) {
        applyYoutubeFrame(ytProgressRef.current);
        return;
      }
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
  }, [isFloating, youtubeMode, isFullscreen, applyYoutubeFrame, applyFloatingRect, getHeaderHeight]);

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

  // Sync legacy dual-player overlay state (only when single-engine dock is unavailable)
  useEffect(() => {
    if (!nativeFloatingPipAvailable || useSingleNativeEngine) return;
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
    useSingleNativeEngine,
    isPhoneOverlayActive,
    applyLocalMuteFromOverlay,
    applyLocalPositionFromOverlay,
  ]);

  // Keep subtitle refs synced & persist user preferences
  useEffect(() => {
    subtitleEnabledRef.current = subtitleEnabled;
    subtitleModeRef.current = subtitleMode;
    subtitleFontSizeRef.current = subtitleFontSize;
    subtitleEnginePrefRef.current = subtitleEnginePref;
    subtitleCloudProviderRef.current = subtitleCloudProvider;
    subtitleSyncEnabledRef.current = subtitleSyncEnabled;
    subtitleKaraokeEnabledRef.current = subtitleKaraokeEnabled;
    saveSubtitlePrefs({
      mode: subtitleMode,
      fontSize: subtitleFontSize,
      enginePref: subtitleEnginePref,
      cloudProvider: subtitleCloudProvider,
      syncEnabled: subtitleSyncEnabled,
      karaokeEnabled: subtitleKaraokeEnabled,
    });
  }, [
    subtitleEnabled,
    subtitleMode,
    subtitleFontSize,
    subtitleEnginePref,
    subtitleCloudProvider,
    subtitleSyncEnabled,
    subtitleKaraokeEnabled,
  ]);

  // Query native Android SDK version & offline Japanese model status when subtitles are enabled
  useEffect(() => {
    if (!nativeFloatingPipAvailable || !subtitleEnabled) return;
    let cancelled = false;
    const syncModelStatus = async () => {
      const info = await manageNativeSubtitleModel('status');
      if (cancelled || !info) return;
      if (info.androidSdk > 0) setNativeAndroidSdk(info.androidSdk);
      if (info.androidRelease) setNativeAndroidRelease(info.androidRelease);
      setSubtitleModelState({
        sherpaAvailable: info.sherpaAvailable,
        downloaded: info.downloaded,
        downloading: info.downloading,
        progress: info.progress,
        status: info.status,
        sizeBytes: info.sizeBytes,
      });
    };
    void syncModelStatus();
    const poll = subtitleModelState.downloading
      ? window.setInterval(() => {
          void syncModelStatus();
        }, 550)
      : null;
    return () => {
      cancelled = true;
      if (poll !== null) window.clearInterval(poll);
    };
  }, [nativeFloatingPipAvailable, subtitleEnabled, subtitleModelState.downloading]);

  // Push subtitle configuration (mode, font size, engine, cloud provider, sync & karaoke) to native ExoPlayer engine
  useEffect(() => {
    if (!useSingleNativeEngine && !isPhoneOverlayActive) return;
    lastNativeSubtitleSeqRef.current = -1;
    const cloudBase = getApiBaseUrl();
    void setNativeFloatingPipSubtitle({
      enabled: subtitleEnabled,
      mode: subtitleMode,
      fontSize: subtitleFontSize,
      enginePref: subtitleEnginePref,
      cloudProvider: subtitleCloudProvider,
      cloudEndpoint: cloudBase ? apiUrl('/api/subtitle/transcribe-ja') : '',
      syncEnabled: subtitleSyncEnabled,
      karaokeEnabled: subtitleKaraokeEnabled,
    });
    if (!subtitleEnabled) {
      setSubtitleJa('');
      setSubtitleZh('');
      setSubtitleStatus('');
      setSubtitleEngine('');
      setSubtitleActiveEngine('none');
      setWebKaraokeState(null);
      setSubtitleVisible(false);
    }
  }, [
    useSingleNativeEngine,
    isPhoneOverlayActive,
    subtitleEnabled,
    subtitleMode,
    subtitleFontSize,
    subtitleEnginePref,
    subtitleCloudProvider,
    subtitleSyncEnabled,
    subtitleKaraokeEnabled,
    cloudBackendVersion,
  ]);

  // Web <video> real-time Japanese -> Chinese subtitle audio tap with VOD Look-Ahead Sync & 60fps Karaoke
  useEffect(() => {
    if (useSingleNativeEngine || isPhoneOverlayActive || !subtitleEnabled) {
      webSubtitleTapRef.current?.stop();
      webSubtitleTapRef.current = null;
      setWebKaraokeState(null);
      return;
    }
    const video = videoRef.current;
    if (!video) return;

    const bumpAutoFade = () => {
      setSubtitleVisible(true);
      if (subtitleFadeTimerRef.current !== null) {
        window.clearTimeout(subtitleFadeTimerRef.current);
      }
      subtitleFadeTimerRef.current = window.setTimeout(() => {
        subtitleFadeTimerRef.current = null;
        setSubtitleVisible(false);
      }, 5500);
    };

    const controller = startWebVideoSubtitleTap(
      video,
      {
        onCaption: ({ ja, zh, engine }) => {
          setSubtitleJa(ja);
          setSubtitleZh(zh);
          setSubtitleStatus('');
          if (engine) setSubtitleEngine(engine);
          setSubtitleActiveEngine('cloud');
          if (ja || zh) {
            setSubtitleHistory((prev) => appendSubtitleHistory(prev, ja, zh));
            bumpAutoFade();
          } else {
            setSubtitleVisible(false);
            setWebKaraokeState(null);
          }
        },
        onStatus: (nextStatus, engine) => {
          setSubtitleStatus(nextStatus);
          if (engine) setSubtitleEngine(engine);
        },
        onKaraokeTick: (tick) => {
          if (tick.visible && (tick.ja || tick.zh)) {
            setWebKaraokeState(tick.karaoke);
            setSubtitleVisible(true);
          } else {
            setWebKaraokeState(null);
            setSubtitleVisible(false);
          }
        },
        onSyncState: (st) => {
          if (st.leadMs > 0) setSubtitleSyncLeadMs(st.leadMs);
          if (st.measuredLatencyMs >= 0) setSubtitleMeasuredLatencyMs(st.measuredLatencyMs);
        },
      },
      {
        endpointUrl: apiUrl('/api/subtitle/transcribe-ja'),
        syncEnabled: subtitleSyncEnabled,
        attachShadowMedia: (shadowVideo) => {
          if (streamType === 'hls' && Hls.isSupported()) {
            const CustomLoader = useCapacitorLoader
              ? createCapacitorHlsLoaderClass(requestHeaders, undefined, { useProxy })
              : undefined;
            const shadowHls = new Hls({
              enableWorker: false,
              lowLatencyMode: false,
              ...(CustomLoader
                ? { loader: CustomLoader as unknown as typeof Hls.DefaultConfig.loader }
                : {}),
            });
            shadowHls.loadSource(src);
            shadowHls.attachMedia(shadowVideo);
            return () => {
              shadowHls.destroy();
              shadowVideo.removeAttribute('src');
              shadowVideo.load();
            };
          }
          shadowVideo.src = src;
          return () => {
            shadowVideo.removeAttribute('src');
            shadowVideo.load();
          };
        },
      }
    );
    webSubtitleTapRef.current = controller;

    const onSeeking = () => {
      controller.reset();
      setSubtitleJa('');
      setSubtitleZh('');
      setWebKaraokeState(null);
      setSubtitleVisible(false);
    };
    video.addEventListener('seeking', onSeeking);

    return () => {
      video.removeEventListener('seeking', onSeeking);
      controller.stop();
      webSubtitleTapRef.current = null;
      setWebKaraokeState(null);
    };
  }, [
    useSingleNativeEngine,
    isPhoneOverlayActive,
    subtitleEnabled,
    subtitleSyncEnabled,
    src,
    streamType,
    useCapacitorLoader,
    requestHeaders,
    useProxy,
  ]);

  // Cancel any in-flight warm-up and exit system PiP cleanly on unmount
  useEffect(() => {
    return () => {
      warmupAttemptIdRef.current += 1;
      webSubtitleTapRef.current?.stop();
      webSubtitleTapRef.current = null;
      if (subtitleFadeTimerRef.current !== null) {
        window.clearTimeout(subtitleFadeTimerRef.current);
        subtitleFadeTimerRef.current = null;
      }
      if (tapSeekDebounceRef.current !== null) {
        window.clearTimeout(tapSeekDebounceRef.current);
        tapSeekDebounceRef.current = null;
      }
      if (syncBurstRafRef.current !== null) {
        window.cancelAnimationFrame(syncBurstRafRef.current);
        syncBurstRafRef.current = null;
      }
      if (
        typeof document !== 'undefined' &&
        document.pictureInPictureElement === videoRef.current
      ) {
        void document.exitPictureInPicture().catch(() => {});
      }
      try {
        const ori = (typeof screen !== 'undefined' ? screen.orientation : undefined) as
          | (ScreenOrientation & { unlock?: () => void })
          | undefined;
        ori?.unlock?.();
      } catch {
        // ignore orientation unlock restrictions
      }
    };
  }, []);

  function handleToggleSubtitle() {
    setSubtitleEnabled((prev) => {
      const next = !prev;
      if (!next) {
        setShowSubtitleHistory(false);
        setShowCloudSettings(false);
        setSubtitleJa('');
        setSubtitleZh('');
        setSubtitleStatus('');
        setWebKaraokeState(null);
        setSubtitleVisible(false);
      }
      return next;
    });
  }

  function renderKaraokeJapanese(text: string, jaOnly: boolean) {
    if (!subtitleKaraokeEnabled || !webKaraokeState || !text) {
      return text;
    }
    const chars = Array.from(text);
    if (chars.length === 0) {
      return text;
    }
    const { litCount, activeIndex } = webKaraokeState;
    return chars.map((ch, idx) => {
      if (idx < litCount) {
        return (
          <span
            key={idx}
            className="text-amber-300 font-semibold drop-shadow-[0_0_6px_rgba(251,191,36,0.55)] transition-colors duration-75"
          >
            {ch}
          </span>
        );
      }
      if (idx === activeIndex) {
        return (
          <span
            key={idx}
            className="text-amber-100 font-bold drop-shadow-[0_0_10px_rgba(253,224,71,0.9)] transition-colors duration-75"
          >
            {ch}
          </span>
        );
      }
      return (
        <span
          key={idx}
          className={jaOnly ? 'text-slate-200/75' : 'text-slate-300/70'}
        >
          {ch}
        </span>
      );
    });
  }

  function handleCycleSubtitleFontSize() {
    setSubtitleFontSize((cur) => (cur === 'sm' ? 'md' : cur === 'md' ? 'lg' : 'sm'));
  }

  function handleOneTapFreeCloud() {
    setSubtitleCloudProvider('free_cloud');
    setSubtitleEnginePref('cloud');
    setConfirmDeleteModel(false);
    setCloudBackendHint({
      ok: true,
      text: '已一键启用免费公益云端（SenseVoice CPU 优先 + GPU 限额兜底，零配置低发热）',
    });
  }

  function handleSaveCustomBackend() {
    const raw = cloudBackendInput.trim().replace(/\/+$/, '');
    if (!raw) {
      setCloudBackendHint({ ok: false, text: '请输入自建后端地址（如 https://your-server.example）' });
      return;
    }
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('invalid_protocol');
      }
    } catch {
      setCloudBackendHint({ ok: false, text: '地址格式无效，请以 http:// 或 https:// 开头' });
      return;
    }
    setApiBaseUrl(raw);
    setCloudBackendInput(getApiBaseUrl());
    setSubtitleCloudProvider('custom_backend');
    setSubtitleEnginePref('cloud');
    setCloudBackendVersion((v) => v + 1);
    setCloudBackendHint({ ok: true, text: '已保存自建后端地址并切换至自建云端通道' });
  }

  function handleClearCustomBackend() {
    clearApiBaseUrl();
    setCloudBackendInput('');
    setSubtitleCloudProvider('free_cloud');
    setCloudBackendVersion((v) => v + 1);
    setCloudBackendHint({ ok: true, text: '已清空自建后端地址，已自动切回免费公益云端' });
  }

  async function handleTestCustomBackend() {
    const candidate = (cloudBackendInput.trim() || getApiBaseUrl()).replace(/\/+$/, '');
    if (!candidate) {
      setCloudBackendHint({ ok: false, text: '请先填入自建后端地址再测速' });
      return;
    }
    setCloudTesting(true);
    setCloudBackendHint(null);
    const t0 = Date.now();
    try {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 6500);
      const resp = await proxyAwareFetch(
        `${candidate}/api/subtitle/translate-ja`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'テスト' }),
          signal: ctrl.signal,
        },
        true
      );
      window.clearTimeout(timer);
      const elapsed = Date.now() - t0;
      if (!resp.ok) {
        setCloudBackendHint({ ok: false, text: `后端响应异常 (HTTP ${resp.status} · ${elapsed}ms)` });
        return;
      }
      const data = (await resp.json().catch(() => ({}))) as { zh?: string };
      setCloudBackendHint({
        ok: true,
        text: `连接正常 (${elapsed}ms${data.zh ? ` · 译文「${data.zh}」` : ''})`,
      });
    } catch {
      setCloudBackendHint({ ok: false, text: '无法连接该后端地址，请检查域名与网络或使用免费公益云端' });
    } finally {
      setCloudTesting(false);
    }
  }

  async function handleSubtitleModelAction(action: 'download' | 'cancel' | 'delete') {
    if (action === 'delete' && !confirmDeleteModel) {
      setConfirmDeleteModel(true);
      window.setTimeout(() => setConfirmDeleteModel(false), 3500);
      return;
    }
    setConfirmDeleteModel(false);
    const info = await manageNativeSubtitleModel(action);
    if (!info) return;
    if (info.androidSdk > 0) setNativeAndroidSdk(info.androidSdk);
    if (info.androidRelease) setNativeAndroidRelease(info.androidRelease);
    setSubtitleModelState({
      sherpaAvailable: info.sherpaAvailable,
      downloaded: info.downloaded,
      downloading: info.downloading,
      progress: info.progress,
      status: info.status,
      sizeBytes: info.sizeBytes,
    });
  }

  async function handleCopySubtitleHistory() {
    if (subtitleHistory.length === 0) return;
    const text = subtitleHistory
      .map((item) => [item.zh, item.ja].filter(Boolean).join('\n'))
      .join('\n\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTranscript(true);
      window.setTimeout(() => setCopiedTranscript(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  }

  function handleToggleMute() {
    if (useSingleNativeEngine) {
      const nextMuted = !isMuted;
      setIsMuted(nextMuted);
      void setNativeFloatingPipMuted(nextMuted);
      return;
    }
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
    if (useSingleNativeEngine) {
      void controlNativeFloatingPip('toggle');
      setIsPlaying((p) => !p);
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      void video.play().catch(() => {});
    } else {
      video.pause();
    }
  }

  function handleCycleOrientationMode() {
    const next: 'auto' | 'landscape' | 'portrait' =
      orientationMode === 'auto'
        ? 'landscape'
        : orientationMode === 'landscape'
          ? 'portrait'
          : 'auto';
    setOrientationMode(next);
    applyOrientationPreference(next);
    window.setTimeout(() => {
      applyAspectRatio();
      if (useSingleNativeEngine) scheduleDockedBoundsSync();
    }, 180);
  }

  function handleToggleFullscreen() {
    setResizeIndicator(null);
    const nextFs = !isFullscreen;
    if (nextFs && isFloating) {
      setIsFloating(false);
    }
    setIsFullscreen(nextFs);
    if (nextFs) {
      // Default to gravity-sensor auto rotation when entering fullscreen
      setOrientationMode('auto');
      applyOrientationPreference('auto');
    } else {
      nativeFsEnteredRef.current = false;
      setOrientationMode('auto');
      applyOrientationPreference('auto');
    }
    const el = cardRef.current as
      | (HTMLDivElement & {
          webkitRequestFullscreen?: () => Promise<void> | void;
        })
      | null;
    const doc = document as Document & {
      webkitFullscreenElement?: Element;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    try {
      if (nextFs) {
        if (el?.requestFullscreen) {
          void el
            .requestFullscreen()
            .then(() => {
              nativeFsEnteredRef.current = true;
            })
            .catch(() => {});
        } else if (el?.webkitRequestFullscreen) {
          void el.webkitRequestFullscreen();
          nativeFsEnteredRef.current = true;
        }
      } else {
        if (document.fullscreenElement) {
          void document.exitFullscreen?.().catch(() => {});
        } else if (doc.webkitFullscreenElement) {
          void doc.webkitExitFullscreen?.();
        }
      }
    } catch {
      // CSS immersive fullscreen fallback still stays active seamlessly
    }
    window.setTimeout(() => {
      applyAspectRatio();
      if (useSingleNativeEngine) scheduleDockedBoundsSync();
    }, 180);
  }

  function handleToggleFloatingPip() {
    setResizeIndicator(null);
    if (isFullscreen) {
      nativeFsEnteredRef.current = false;
      setIsFullscreen(false);
      setOrientationMode('auto');
      applyOrientationPreference('auto');
      if (document.fullscreenElement) {
        void document.exitFullscreen?.().catch(() => {});
      }
    }
    const enteringFloat = !isFloating;
    if (youtubeMode && !isPhoneOverlayActiveRef.current) {
      animateYoutubeTo(enteringFloat ? 1 : 0);
      return;
    }
    setIsFloating(enteringFloat);
    onFloatingChange?.(enteringFloat, 'user');
    if (!enteringFloat && forceFloating) {
      onExitAutoFloating?.();
    }
    if (useSingleNativeEngine && isPhoneOverlayActiveRef.current) {
      isPhoneOverlayActiveRef.current = false;
      setIsPhoneOverlayActive(false);
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          lastSentDockKeyRef.current = '';
          void setNativeFloatingPipMode({ mode: 'docked', dockRect: computeDockRect() });
          syncDockedBoundsBurst(280);
        });
      });
    } else if (useSingleNativeEngine) {
      lastSentDockKeyRef.current = '';
      syncDockedBoundsBurst(280);
    }
  }

  async function handleSelectInlineMode() {
    setOverlayHint(null);
    warmupAttemptIdRef.current += 1;
    setPhoneOverlayStarting(false);

    if (youtubeMode && !isPhoneOverlayActive) {
      animateYoutubeTo(0);
      return;
    }

    if (useSingleNativeEngine && isPhoneOverlayActive) {
      isPhoneOverlayActiveRef.current = false;
      setIsPhoneOverlayActive(false);
      if (isFloating) {
        setResizeIndicator(null);
        setIsFloating(false);
      }
      onFloatingChange?.(false, 'user');
      onExitAutoFloating?.();
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          lastSentDockKeyRef.current = '';
          void setNativeFloatingPipMode({ mode: 'docked', dockRect: computeDockRect() });
          syncDockedBoundsBurst(280);
        });
      });
      return;
    }

    if (isPhoneOverlayActive) {
      const lastState = await stopNativeFloatingPip();
      isPhoneOverlayActiveRef.current = false;
      setIsPhoneOverlayActive(false);
      if (typeof lastState.muted === 'boolean') {
        applyLocalMuteFromOverlay(lastState.muted);
      }
      applyLocalPositionFromOverlay(lastState.positionMs);
      void videoRef.current?.play().catch(() => {});
    }
    if (isSystemPip) {
      await handleToggleSystemPip();
    }
    if (isFullscreen) {
      nativeFsEnteredRef.current = false;
      setIsFullscreen(false);
      setOrientationMode('auto');
      applyOrientationPreference('auto');
      if (document.fullscreenElement) {
        void document.exitFullscreen?.().catch(() => {});
      }
    }
    setResizeIndicator(null);
    setIsFloating(false);
    onFloatingChange?.(false, 'user');
    if (forceFloating) {
      onExitAutoFloating?.();
    }
    if (useSingleNativeEngine) {
      lastSentDockKeyRef.current = '';
      syncDockedBoundsBurst(280);
    }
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
      if (cardRef.current) {
        flipPrevRectRef.current = cardRef.current.getBoundingClientRect();
      }
      setIsFloating(true);
    } catch {
      if (cardRef.current) {
        flipPrevRectRef.current = cardRef.current.getBoundingClientRect();
      }
      setIsFloating(true);
    }
  }

  async function handleTogglePhoneOverlay() {
    if (!nativeFloatingPipAvailable) return;
    setOverlayHint(null);

    // FAST PATH: Single shared Media3 ExoPlayer — 0ms reload, 0 frame drop, 0 audio gap!
    if (useSingleNativeEngine && nativeDockedStartedRef.current) {
      if (isPhoneOverlayActive) {
        isPhoneOverlayActiveRef.current = false;
        setIsPhoneOverlayActive(false);
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            lastSentDockKeyRef.current = '';
            void setNativeFloatingPipMode({ mode: 'docked', dockRect: computeDockRect() });
            syncDockedBoundsBurst(280);
          });
        });
      } else {
        const preferredW = loadPreferredPipWidth();
        const overlayWidthDp = Math.max(180, Math.min(340, Math.round(preferredW ?? 250)));
        isPhoneOverlayActiveRef.current = true;
        setIsPhoneOverlayActive(true);
        void setNativeFloatingPipMode({ mode: 'overlay', overlayWidthDp });
        if (isFloating) {
          setIsFloating(false);
          onFloatingChange?.(false, 'user');
        }
      }
      return;
    }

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

    // Cancel any previous warm-up attempt if tapped again while warming
    if (phoneOverlayStarting) {
      warmupAttemptIdRef.current += 1;
      setPhoneOverlayStarting(false);
      void stopNativeFloatingPip();
      return;
    }

    const video = videoRef.current;
    const startPositionMs =
      video && Number.isFinite(video.currentTime) && video.currentTime > 0
        ? Math.round(video.currentTime * 1000)
        : 0;
    const preferredW = loadPreferredPipWidth();
    const widthDp = Math.max(180, Math.min(340, Math.round(preferredW ?? 250)));
    const effectiveMuted = Boolean(video?.muted || video?.volume === 0 || isMuted);

    // Keep inline <video> playing continuously while FloatingPipService warms up silently in background!
    const attemptId = ++warmupAttemptIdRef.current;
    setPhoneOverlayStarting(true);
    try {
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
        warmup: true,
        useProxy,
      });

      if (attemptId !== warmupAttemptIdRef.current) return;

      if (res.needsPermission) {
        setOverlayHint('请先开启「显示在其他应用上层」权限后再点击置顶图标');
        return;
      }
      if (!res.started) {
        if (res.error) setOverlayHint(res.error);
        return;
      }

      // Poll silently until native MediaPlayer decodes & renders its first frame (max 12s)
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        await new Promise((r) => window.setTimeout(r, 180));
        if (attemptId !== warmupAttemptIdRef.current) return;
        const st = await getNativeOverlayStatus();
        if (attemptId !== warmupAttemptIdRef.current) return;

        if (st.error) {
          setOverlayHint(`置顶悬浮无法播放：${st.error}`);
          void stopNativeFloatingPip();
          return;
        }
        if (!st.running) {
          setOverlayHint('置顶悬浮启动被取消或当前线路暂不支持系统解码');
          return;
        }
        if (st.ready) {
          const liveVideo = videoRef.current;
          const livePosMs =
            liveVideo && Number.isFinite(liveVideo.currentTime) && liveVideo.currentTime > 0
              ? Math.round(liveVideo.currentTime * 1000)
              : startPositionMs;
          const liveMuted = Boolean(liveVideo?.muted || liveVideo?.volume === 0 || isMuted);

          await revealNativeFloatingPip({ muted: liveMuted, positionMs: livePosMs });
          if (liveVideo && !liveVideo.paused) {
            liveVideo.pause();
          }
          isPhoneOverlayActiveRef.current = true;
          setIsPhoneOverlayActive(true);
          if (isFloating) {
            if (cardRef.current) {
              flipPrevRectRef.current = cardRef.current.getBoundingClientRect();
            }
            setIsFloating(false);
          }
          return;
        }
      }

      // Timed out waiting for first frame — keep inline playback running uninterrupted
      void stopNativeFloatingPip();
      setOverlayHint('当前线路缓冲较慢，已保持页面内流畅播放，可稍后重试');
    } finally {
      if (attemptId === warmupAttemptIdRef.current) {
        setPhoneOverlayStarting(false);
      }
    }
  }

  async function handleStopPhoneOverlayOnly() {
    warmupAttemptIdRef.current += 1;
    setPhoneOverlayStarting(false);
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
    } else if (e.key === 'c' || e.key === 'C') {
      e.preventDefault();
      handleToggleSubtitle();
    } else if (e.key === 'p' || e.key === 'P') {
      e.preventDefault();
      handleToggleFloatingPip();
    } else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      handleToggleFullscreen();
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

  // Header pointer drag (YouTube expanded pull-to-minimize OR free floating drag with elastic bounce)
  function startFreeMiniDrag(
    source: 'header' | 'video',
    e: React.PointerEvent<HTMLDivElement>
  ) {
    stopMotionLoops();
    const current =
      pipRectRef.current ||
      getDefaultPipRect(
        getViewportSize(),
        aspectRatioRef.current,
        loadPreferredPipWidth(),
        getHeaderHeight()
      );
    const now = performance.now();
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      lastTime: now,
      vx: 0,
      vy: 0,
      startTime: now,
      moved: false,
      source,
      startRect: current,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }
  }

  function handleHeaderPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || isFullscreen) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, input, [data-no-yt-drag="true"]')) return;

    if (youtubeMode && !isFloating) {
      stopMotionLoops();
      const now = performance.now();
      ytDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastY: e.clientY,
        lastTime: now,
        vy: 0,
        active: true,
        source: 'header',
        startProgress: ytProgressRef.current,
      };
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      return;
    }

    if (!isFloating) return;
    startFreeMiniDrag('header', e);
  }

  function handleHeaderPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const ytDrag = ytDragRef.current;
    if (ytDrag && ytDrag.pointerId === e.pointerId && ytDrag.source === 'header') {
      const viewport = getViewportSize();
      const dragRange = Math.max(220, viewport.height * 0.44);
      const dy = e.clientY - ytDrag.startY;
      const now = performance.now();
      const dt = Math.max(4, now - ytDrag.lastTime);
      const instVy = (e.clientY - ytDrag.lastY) / dt;
      ytDrag.vy = ytDrag.vy * 0.45 + instVy * 0.55;
      ytDrag.lastY = e.clientY;
      ytDrag.lastTime = now;
      applyYoutubeFrame(clamp01(ytDrag.startProgress + dy / dragRange));
      return;
    }

    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId || drag.source !== 'header') return;
    const now = performance.now();
    const dt = Math.max(4, now - drag.lastTime);
    const vx = ((e.clientX - drag.lastX) / dt) * 1000;
    const vy = ((e.clientY - drag.lastY) / dt) * 1000;
    drag.vx = drag.vx * 0.4 + vx * 0.6;
    drag.vy = drag.vy * 0.4 + vy * 0.6;
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;
    drag.lastTime = now;
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) >= 8) {
      drag.moved = true;
    }

    const topSafeInset = ytModeRef.current ? Math.max(8, resolveYoutubeTopOffset()) : 8;
    const banded = applyRubberBandRect(
      {
        x: drag.startRect.x + (e.clientX - drag.startX),
        y: drag.startRect.y + (e.clientY - drag.startY),
        width: drag.startRect.width,
      },
      getViewportSize(),
      aspectRatioRef.current,
      getHeaderHeight(),
      topSafeInset
    );
    applyFloatingRect(banded);
    if (ytModeRef.current) {
      ytCustomMiniRectRef.current = banded;
    }
  }

  function handleHeaderPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const ytDrag = ytDragRef.current;
    if (ytDrag && ytDrag.pointerId === e.pointerId && ytDrag.source === 'header') {
      ytDragRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const shouldMinimize = ytProgressRef.current > 0.24 || ytDrag.vy > 0.45;
      animateYoutubeTo(shouldMinimize ? 1 : 0);
      return;
    }

    const drag = dragStateRef.current;
    if (drag && drag.pointerId === e.pointerId && drag.source === 'header') {
      dragStateRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const elapsed = performance.now() - drag.startTime;
      if (!drag.moved && elapsed < 280 && youtubeMode && isFloating) {
        animateYoutubeTo(0);
        return;
      }
      if (pipRectRef.current) {
        launchMiniPipSpring(pipRectRef.current, drag.vx, drag.vy);
      }
    }
  }

  // Video surface pointer drag (YouTube pull-down from video area OR tap-to-expand & free drag when minimized)
  function handleVideoPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (isFullscreen || e.button !== 0 || e.pointerType === 'mouse' && !youtubeMode && !isFloating) {
      return;
    }
    const target = e.target as HTMLElement;
    if (target.closest('button, input, [data-no-yt-drag="true"]')) return;

    if (isFloating) {
      startFreeMiniDrag('video', e);
      return;
    }

    if (!youtubeMode) return;
    // Leave the bottom 48px of Web <video> untouched so native play/seek/fullscreen controls always work smoothly
    if (!useSingleNativeEngine) {
      const rect = e.currentTarget.getBoundingClientRect();
      if (e.clientY > rect.bottom - 48) return;
    }
    stopMotionLoops();
    const now = performance.now();
    ytDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastY: e.clientY,
      lastTime: now,
      vy: 0,
      active: false,
      source: 'video',
      startProgress: ytProgressRef.current,
    };
  }

  function handleVideoPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const ytDrag = ytDragRef.current;
    if (ytDrag && ytDrag.pointerId === e.pointerId && ytDrag.source === 'video') {
      const dx = e.clientX - ytDrag.startX;
      const dy = e.clientY - ytDrag.startY;
      if (!ytDrag.active) {
        if (dy > 8 && Math.abs(dy) > Math.abs(dx) * 1.15) {
          ytDrag.active = true;
          ytVideoSuppressClickRef.current = true;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // ignore
          }
        } else {
          return;
        }
      }
      const viewport = getViewportSize();
      const dragRange = Math.max(220, viewport.height * 0.44);
      const now = performance.now();
      const dt = Math.max(4, now - ytDrag.lastTime);
      const instVy = (e.clientY - ytDrag.lastY) / dt;
      ytDrag.vy = ytDrag.vy * 0.45 + instVy * 0.55;
      ytDrag.lastY = e.clientY;
      ytDrag.lastTime = now;
      applyYoutubeFrame(clamp01(ytDrag.startProgress + dy / dragRange));
      return;
    }

    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId || drag.source !== 'video') return;
    const now = performance.now();
    const dt = Math.max(4, now - drag.lastTime);
    const vx = ((e.clientX - drag.lastX) / dt) * 1000;
    const vy = ((e.clientY - drag.lastY) / dt) * 1000;
    drag.vx = drag.vx * 0.4 + vx * 0.6;
    drag.vy = drag.vy * 0.4 + vy * 0.6;
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;
    drag.lastTime = now;
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) >= 8) {
      drag.moved = true;
      ytVideoSuppressClickRef.current = true;
    }
    const topSafeInset = ytModeRef.current ? Math.max(8, resolveYoutubeTopOffset()) : 8;
    const banded = applyRubberBandRect(
      {
        x: drag.startRect.x + (e.clientX - drag.startX),
        y: drag.startRect.y + (e.clientY - drag.startY),
        width: drag.startRect.width,
      },
      getViewportSize(),
      aspectRatioRef.current,
      getHeaderHeight(),
      topSafeInset
    );
    applyFloatingRect(banded);
    if (ytModeRef.current) {
      ytCustomMiniRectRef.current = banded;
    }
  }

  function handleVideoPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const ytDrag = ytDragRef.current;
    if (ytDrag && ytDrag.pointerId === e.pointerId && ytDrag.source === 'video') {
      const wasActive = ytDrag.active;
      const vy = ytDrag.vy;
      ytDragRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      if (wasActive) {
        const shouldMinimize = ytProgressRef.current > 0.24 || vy > 0.45;
        animateYoutubeTo(shouldMinimize ? 1 : 0);
        window.setTimeout(() => {
          ytVideoSuppressClickRef.current = false;
        }, 80);
      }
      return;
    }

    const drag = dragStateRef.current;
    if (drag && drag.pointerId === e.pointerId && drag.source === 'video') {
      dragStateRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const elapsed = performance.now() - drag.startTime;
      if (!drag.moved && elapsed < 280 && youtubeMode && isFloating) {
        ytVideoSuppressClickRef.current = true;
        animateYoutubeTo(0);
        window.setTimeout(() => {
          ytVideoSuppressClickRef.current = false;
        }, 120);
        return;
      }
      if (pipRectRef.current) {
        launchMiniPipSpring(pipRectRef.current, drag.vx, drag.vy);
      }
      window.setTimeout(() => {
        ytVideoSuppressClickRef.current = false;
      }, 80);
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
      {isFloating && !youtubeMode && (
        <div
          className="rounded-xl border border-slate-700/70 bg-slate-900/90 px-3 py-2 flex items-center justify-between gap-2 text-xs text-slate-200 shadow-sm"
          data-testid="pip-inline-placeholder"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="h-2 w-2 rounded-full bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.85)] shrink-0" />
            <span className="truncate text-[11px]">{title}</span>
          </div>
          <button
            type="button"
            onClick={() => void handleSelectInlineMode()}
            aria-label="还原内嵌窗口"
            title="还原到页面内"
            className="shrink-0 inline-flex items-center gap-1 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/30 px-2 py-1 text-[11px] font-medium text-sky-200 transition-colors"
          >
            <Maximize2 className="h-3 w-3" />
          </button>
        </div>
      )}

      <div
        ref={cardRef}
        tabIndex={-1}
        onKeyDown={handlePlayerKeyDown}
        data-testid="playback-preview-player"
        data-pip-floating={isFloating ? 'true' : 'false'}
        data-youtube-mode={youtubeMode ? 'true' : 'false'}
        data-fullscreen={isFullscreen ? 'true' : 'false'}
        className={
          isFullscreen
            ? 'fixed inset-0 z-[70] h-[100dvh] w-full bg-black text-white flex flex-col overflow-hidden focus:outline-none'
            : youtubeMode
              ? `fixed z-40 bg-slate-950 text-white overflow-hidden border border-white/10 focus:outline-none ${
                  ytEntering ? 'animate-sf-yt-dock-enter' : ''
                } ${isFloating ? 'ring-1 ring-sky-400/25' : ''}`
              : isFloating
                ? 'fixed z-50 rounded-2xl border border-white/15 bg-slate-950/95 text-white overflow-hidden shadow-2xl shadow-slate-950/80 ring-1 ring-sky-400/20 focus:outline-none'
                : 'rounded-xl border border-slate-800 bg-slate-950 text-white overflow-hidden shadow-sm focus:outline-none focus:ring-2 focus:ring-sky-500/40'
        }
      >
        {/* Sleek icon-first header bar (draggable when floating or in YouTube top-docked mode) */}
        <div
          ref={headerRef}
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={handleHeaderPointerUp}
          onPointerCancel={handleHeaderPointerUp}
          onDoubleClick={() => {
            if (isFloating) {
              if (youtubeMode) animateYoutubeTo(0);
              else handleToggleFloatingPip();
            }
          }}
          className={`relative flex items-center justify-between gap-1.5 bg-slate-900/95 border-b border-white/5 select-none ${
            isFloating
              ? 'px-2 py-1.5 text-[11px] cursor-grab active:cursor-grabbing touch-none'
              : youtubeMode
                ? 'px-2.5 sm:px-3 pt-2.5 pb-1.5 text-xs cursor-grab active:cursor-grabbing touch-none'
                : 'px-2.5 sm:px-3 py-1.5 text-xs'
          }`}
        >
          {/* YouTube-style pull-down grabber pill */}
          {youtubeMode && !isFloating && !isFullscreen && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1 left-1/2 -translate-x-1/2 h-1 w-9 rounded-full bg-white/30"
            />
          )}
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            {isFloating && (
              <GripHorizontal className="h-3.5 w-3.5 text-slate-500 shrink-0" />
            )}
            {status === 'loading' && (
              <Loader2 className="h-3.5 w-3.5 text-sky-400 animate-spin shrink-0" />
            )}
            <span className="font-medium truncate text-slate-100">
              {title}
            </span>
            {!isFloating && (
              <>
                <span className="hidden sm:inline-flex px-1.5 py-0.5 rounded bg-white/5 text-slate-300 font-mono text-[10px] uppercase shrink-0">
                  {streamType}
                </span>
                {videoDims.w > 0 && videoDims.h > 0 && (
                  <span className="hidden sm:inline-flex px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-300 font-mono text-[10px] shrink-0">
                    {videoDims.w}×{videoDims.h}
                    {ratioLabel ? ` · ${ratioLabel}` : ''}
                  </span>
                )}
                {usingWebViewRelay && (
                  <span
                    title="已自动启用浏览器内核代理以绕过 CDN/Cloudflare TLS 校验"
                    className="inline-flex px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 text-[10px] font-medium shrink-0"
                  >
                    内核代理
                  </span>
                )}
                {useCapacitorLoader && !usingWebViewRelay && (
                  <span className="hidden md:inline-flex px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/25 text-[10px] shrink-0">
                    原生请求
                  </span>
                )}
                {globalProxyEnabled && (
                  <span
                    title={useProxy ? '当前播放通道：SOCKS5 代理' : '当前播放通道：默认直连'}
                    className={`inline-flex px-1.5 py-0.5 rounded border text-[10px] font-medium shrink-0 ${
                      useProxy
                        ? 'bg-violet-500/20 text-violet-200 border-violet-400/40'
                        : 'bg-slate-700/80 text-slate-300 border-slate-600'
                    }`}
                  >
                    {useProxy ? '代理' : '直连'}
                  </span>
                )}
              </>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {/* One-tap minimize chevron when in YouTube expanded top-docked mode */}
            {youtubeMode && !isFloating && !isFullscreen && !errorMsg && (
              <button
                type="button"
                data-testid="yt-minimize-btn"
                onClick={() => animateYoutubeTo(1)}
                aria-label="收起为右下角小窗"
                title="下拉视频或点击收起为右下角小窗"
                className="h-6 w-6 inline-flex items-center justify-center rounded-md text-slate-300 hover:text-white hover:bg-white/10 transition-colors"
              >
                <ChevronDown className="h-4 w-4" />
              </button>
            )}

            {/* Play / Pause shortcut in floating mode */}
            {isFloating && !errorMsg && (
              <button
                type="button"
                onClick={handleTogglePlayPause}
                aria-label={isPlaying ? '暂停' : '播放'}
                title={isPlaying ? '暂停' : '播放'}
                className="h-6 w-6 inline-flex items-center justify-center rounded-md text-slate-300 hover:text-white hover:bg-white/10 transition-colors"
              >
                {isPlaying ? (
                  <Pause className="h-3.5 w-3.5" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
              </button>
            )}

            {/* Real-time Japanese -> Chinese Dual Subtitle toggle */}
            {!errorMsg && (
              <button
                type="button"
                data-testid="preview-subtitle-btn"
                onClick={handleToggleSubtitle}
                aria-label={subtitleEnabled ? '关闭实时日语双语字幕' : '开启实时日语→中文字幕'}
                title={subtitleEnabled ? '关闭实时字幕 (C)' : '实时日语识别 + 中文字幕 (C)'}
                className={`h-6 px-1.5 inline-flex items-center justify-center gap-1 rounded-md text-[10px] font-medium transition-all ${
                  subtitleEnabled
                    ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/40 hover:bg-emerald-500/30'
                    : 'text-slate-300 hover:text-white hover:bg-white/10'
                }`}
              >
                <Captions className="h-3.5 w-3.5 shrink-0" />
                {!isFloating && <span className="hidden xs:inline sm:inline">日中</span>}
              </button>
            )}

            {/* Icon-only Mute / Unmute toggle */}
            <button
              type="button"
              data-testid="preview-mute-btn"
              onClick={handleToggleMute}
              aria-label={isMuted ? '取消静音' : '静音'}
              title={isMuted ? '取消静音 (M)' : '静音 (M)'}
              className={`h-6 w-6 inline-flex items-center justify-center rounded-md transition-colors ${
                isMuted
                  ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-400/30 hover:bg-amber-500/30'
                  : 'text-slate-300 hover:text-white hover:bg-white/10'
              }`}
            >
              {isMuted ? (
                <VolumeX className="h-3.5 w-3.5" />
              ) : (
                <Volume2 className="h-3.5 w-3.5" />
              )}
            </button>

            {/* Orientation lock toggle (visible inside fullscreen: Auto gravity sensor / Landscape / Portrait) */}
            {isFullscreen && !errorMsg && (
              <button
                type="button"
                data-testid="preview-orientation-lock-btn"
                onClick={handleCycleOrientationMode}
                aria-label={
                  orientationMode === 'auto'
                    ? '当前自动随重力旋转，点击锁定横屏'
                    : orientationMode === 'landscape'
                      ? '当前已锁定横屏，点击锁定竖屏'
                      : '当前已锁定竖屏，点击恢复自动旋转'
                }
                title={
                  orientationMode === 'auto'
                    ? '自动随重力感应旋转（点击锁定横屏）'
                    : orientationMode === 'landscape'
                      ? '已锁定横屏（点击锁定竖屏）'
                      : '已锁定竖屏（点击恢复自动旋转）'
                }
                className={`h-6 px-2 inline-flex items-center gap-1 rounded-md text-[10px] font-medium transition-all ${
                  orientationMode === 'auto'
                    ? 'bg-slate-800/90 text-slate-200 hover:bg-slate-700 border border-white/10'
                    : 'bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/45 hover:bg-amber-500/30'
                }`}
              >
                {orientationMode === 'auto' ? (
                  <Unlock className="h-3 w-3 shrink-0" />
                ) : (
                  <Lock className="h-3 w-3 shrink-0" />
                )}
                <span>
                  {orientationMode === 'auto'
                    ? '自动'
                    : orientationMode === 'landscape'
                      ? '横屏'
                      : '竖屏'}
                </span>
              </button>
            )}

            {/* Standalone Fullscreen toggle (keeps original 3-mode switcher design clean and intact) */}
            {!errorMsg && (
              <button
                type="button"
                data-testid="preview-fullscreen-btn"
                onClick={handleToggleFullscreen}
                aria-label={isFullscreen ? '退出全屏' : '全屏播放'}
                title={isFullscreen ? '退出全屏 (F / Esc)' : '全屏播放 (F)'}
                className={`h-6 w-6 inline-flex items-center justify-center rounded-md transition-all duration-150 ${
                  isFullscreen
                    ? 'bg-blue-600 text-white shadow-sm shadow-blue-500/40'
                    : 'text-slate-300 hover:text-white hover:bg-white/10'
                }`}
              >
                {isFullscreen ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
              </button>
            )}

            {/* Restored original 3-mode icon-only segmented window switcher (Inline | In-App PiP | Top-Layer/Desktop) */}
            {!errorMsg && !isFullscreen && (
              <div
                className="inline-flex items-center rounded-lg bg-slate-800/90 border border-white/10 p-0.5 gap-0.5"
                role="group"
                aria-label="播放窗口模式"
              >
                <button
                  type="button"
                  data-testid="preview-inline-btn"
                  onClick={() => void handleSelectInlineMode()}
                  aria-label="内嵌播放"
                  title="内嵌播放"
                  className={`h-6 w-6 inline-flex items-center justify-center rounded-md transition-all duration-150 ${
                    !isFloating && !isPhoneOverlayActive && !isSystemPip
                      ? 'bg-slate-600/90 text-white shadow-sm'
                      : 'text-slate-400 hover:text-white hover:bg-white/5'
                  }`}
                >
                  <Square className="h-3 w-3" />
                </button>

                <button
                  type="button"
                  data-testid="preview-pip-btn"
                  onClick={handleToggleFloatingPip}
                  aria-label={isFloating ? '退出应用内悬浮' : '应用内悬浮小窗'}
                  title={isFloating ? '退出应用内悬浮 (P)' : '应用内悬浮小窗（切换任何页签不中断）(P)'}
                  className={`h-6 w-6 inline-flex items-center justify-center rounded-md transition-all duration-150 ${
                    isFloating
                      ? 'bg-sky-500 text-white shadow-sm shadow-sky-500/40'
                      : 'text-slate-400 hover:text-sky-300 hover:bg-white/5'
                  }`}
                >
                  <PictureInPicture2 className="h-3.5 w-3.5" />
                </button>

                {canLaunchPhoneOverlay ? (
                  <button
                    type="button"
                    data-testid="preview-phone-overlay-btn"
                    onClick={() => void handleTogglePhoneOverlay()}
                    aria-label={
                      phoneOverlayStarting
                        ? '取消置顶预加载'
                        : isPhoneOverlayActive
                          ? '退出置顶悬浮'
                          : '屏幕最上层置顶悬浮'
                    }
                    title={
                      phoneOverlayStarting
                        ? '正在后台预加载首帧，完成后无缝切换（再点取消）'
                        : isPhoneOverlayActive
                          ? '退出置顶悬浮并回到当前窗口'
                          : '置顶悬浮在桌面与其他应用上方（独立音频不抢焦点）'
                    }
                    className={`h-6 w-6 inline-flex items-center justify-center rounded-md transition-all duration-150 ${
                      isPhoneOverlayActive
                        ? 'bg-gradient-to-tr from-indigo-500 to-cyan-400 text-white shadow-sm shadow-cyan-500/40'
                        : phoneOverlayStarting
                          ? 'bg-indigo-500/30 text-cyan-200 ring-1 ring-cyan-400/50'
                          : 'text-slate-400 hover:text-cyan-300 hover:bg-white/5'
                    }`}
                  >
                    {phoneOverlayStarting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Layers className="h-3.5 w-3.5" />
                    )}
                  </button>
                ) : systemPipSupported && status === 'ready' ? (
                  <button
                    type="button"
                    data-testid="preview-system-pip-btn"
                    onClick={() => void handleToggleSystemPip()}
                    aria-label={isSystemPip ? '退出桌面小窗' : '桌面置顶小窗'}
                    title={isSystemPip ? '退出桌面小窗' : '桌面置顶小窗'}
                    className={`h-6 w-6 inline-flex items-center justify-center rounded-md transition-all duration-150 ${
                      isSystemPip
                        ? 'bg-gradient-to-tr from-indigo-500 to-cyan-400 text-white shadow-sm shadow-cyan-500/40'
                        : 'text-slate-400 hover:text-cyan-300 hover:bg-white/5'
                    }`}
                  >
                    <AppWindow className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </div>
            )}

            {/* Quick copy stream URL + headers in inline mode */}
            {!isFloating && (
              <button
                type="button"
                onClick={() => void handleCopyStreamInfo()}
                aria-label="复制直链与请求头"
                title="复制直链 + Referer (MX/VLC)"
                className="h-6 w-6 inline-flex items-center justify-center rounded-md text-slate-400 hover:text-white hover:bg-white/10 transition-colors"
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
                aria-label="直开播放页"
                title="用内置浏览器直开播放页"
                className="h-6 w-6 inline-flex items-center justify-center rounded-md text-slate-400 hover:text-white hover:bg-white/10 transition-colors"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              aria-label="关闭视频试播"
              title="关闭试播"
              className="h-6 w-6 inline-flex items-center justify-center rounded-md text-slate-400 hover:text-rose-300 hover:bg-rose-500/15 transition-colors shrink-0"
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
              {/403|cloudflare/i.test(errorMsg) && (
                <div className="text-[11px] text-amber-200/80 leading-snug">
                  提示：部分 CDN 会校验浏览器内核或 TLS 指纹，若重试仍被拦截，请点「用内置浏览器直开播放页」在真实内核观看。
                </div>
              )}
              {/PARSING_CONTAINER_MALFORMED|PARSING_MANIFEST/i.test(errorMsg) && (
                <div className="text-[11px] text-amber-200/80 leading-snug">
                  提示：大幅拖动进度条或单个分片传输中断时可能触发解析异常，点击下方重试将自动从上次进度继续播放。
                </div>
              )}
              {!isFloating && (
                <div className="space-y-1">
                  <div
                    title="左右滑动查看完整直链"
                    className="w-full min-w-0 overflow-x-auto whitespace-nowrap rounded border border-white/10 bg-slate-950/70 px-2 py-1 font-mono text-[10.5px] text-slate-300 select-all"
                  >
                    {displayStreamUrl}
                  </div>
                  {requestHeaders?.referer && (
                    <div className="w-full min-w-0 overflow-x-auto whitespace-nowrap text-[10.5px] font-mono text-slate-400">
                      Referer: {requestHeaders.referer}
                    </div>
                  )}
                  {requestHeaders?.origin &&
                    (!requestHeaders.referer || !requestHeaders.referer.startsWith(requestHeaders.origin)) && (
                      <div className="w-full min-w-0 overflow-x-auto whitespace-nowrap text-[10.5px] font-mono text-slate-400">
                        Origin: {requestHeaders.origin}
                      </div>
                    )}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setErrorMsg(null);
                    setStatus('loading');
                    setRetryNonce((n) => n + 1);
                  }}
                  className="inline-flex items-center gap-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-100"
                >
                  <RotateCw className="h-3 w-3" />
                  {lastPlayedPosMsRef.current > 5000
                    ? `从 ${formatDurationMs(lastPlayedPosMsRef.current)} 继续重试`
                    : '重试播放'}
                </button>
                {onOpenEmbed && (embedUrl || pageUrl || displayStreamUrl) && (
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
            ref={fullscreenStageRef}
            className={
              isFullscreen
                ? 'relative flex-1 min-h-0 w-full bg-black flex items-center justify-center overflow-hidden'
                : 'w-full'
            }
          >
            <div
              ref={videoWrapRef}
              onPointerDown={handleVideoPointerDown}
              onPointerMove={handleVideoPointerMove}
              onPointerUp={handleVideoPointerUp}
              onPointerCancel={handleVideoPointerUp}
              onTouchStart={handleVideoTouchStart}
              onTouchMove={handleVideoTouchMove}
              onTouchEnd={handleVideoTouchEnd}
              onTouchCancel={handleVideoTouchEnd}
              className={
                isFullscreen
                  ? 'relative bg-black shrink-0 overflow-hidden'
                  : `relative aspect-video bg-black ${
                      youtubeMode || isFloating ? 'touch-none' : ''
                    } ${isFloating && youtubeMode ? 'cursor-grab active:cursor-grabbing' : ''}`
              }
              onClick={() => {
                if (ytVideoSuppressClickRef.current) return;
                if (youtubeMode && isFloating) {
                  // Tap on minimized video restores along exact reverse path
                  animateYoutubeTo(0);
                  return;
                }
                if (useSingleNativeEngine && !isPhoneOverlayActive) {
                  handleTogglePlayPause();
                }
              }}
            >
            {!useSingleNativeEngine ? (
              <video
                ref={videoRef}
                controls={!isFloating || !youtubeMode}
                playsInline
                crossOrigin={src.startsWith('/api/media-proxy') ? 'anonymous' : undefined}
                className={`w-full h-full object-contain ${
                  isFloating && youtubeMode ? 'pointer-events-none' : ''
                }`}
              />
            ) : (
              <div
                data-testid="native-dock-slot"
                className="w-full h-full bg-black flex items-center justify-center"
              >
                {status === 'loading' && !isPhoneOverlayActive && (
                  <div className="flex flex-col items-center gap-2 text-slate-400">
                    <Loader2 className="h-6 w-6 text-sky-400/85 animate-spin" />
                    <span className="text-[11px] tracking-wide">
                      {usingWebViewRelay ? '正在通过内核代理缓冲视频...' : '正在连接播放源...'}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Thin YouTube-style progress bar along bottom edge of minimized mini-player */}
            {isFloating && !isFullscreen && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[2.5px] bg-white/15 z-20">
                <div
                  ref={miniProgressBarRef}
                  className="h-full bg-gradient-to-r from-sky-400 to-blue-500 transition-[width] duration-150 ease-linear"
                  style={{ width: '0%' }}
                />
              </div>
            )}

            {/* Subtle restore overlay pill on minimized YouTube mini-player */}
            {isFloating && youtubeMode && !isYtTransitioning && (
              <div className="pointer-events-none absolute inset-x-2 top-2 flex items-center justify-between z-20 opacity-85">
                <span className="px-1.5 py-0.5 rounded bg-black/55 backdrop-blur-[2px] text-[9px] font-medium text-white/90">
                  点按展开 · 拖拽移动
                </span>
              </div>
            )}

            {/* Web <video> real-time Japanese -> Chinese dual subtitle overlay with 60fps KTV karaoke highlight */}
            {!useSingleNativeEngine &&
              subtitleEnabled &&
              !isPhoneOverlayActive &&
              !isSystemPip &&
              subtitleVisible &&
              (subtitleZh || subtitleJa) && (
                <div
                  data-testid="web-live-subtitle-overlay"
                  className={`pointer-events-none absolute inset-x-2.5 flex justify-center z-10 transition-opacity duration-75 ${
                    isFloating ? 'bottom-3' : 'bottom-11'
                  }`}
                >
                  <div className="max-w-[92%] rounded-lg bg-slate-950/84 backdrop-blur-[3px] border border-white/12 px-3 py-1.5 text-center shadow-xl">
                    {(subtitleMode === 'bilingual' || subtitleMode === 'zh') && (subtitleZh || subtitleJa) && (
                      <div
                        className={`font-semibold text-white leading-[1.35] tracking-[0.02em] drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)] ${
                          subtitleFontSize === 'sm'
                            ? 'text-xs'
                            : subtitleFontSize === 'lg'
                              ? 'text-base'
                              : 'text-sm'
                        }`}
                      >
                        {subtitleZh || subtitleJa}
                      </div>
                    )}
                    {subtitleMode === 'bilingual' && subtitleJa && (
                      <div
                        className={`text-slate-200/90 leading-[1.32] tracking-[0.015em] mt-0.5 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)] ${
                          subtitleFontSize === 'sm'
                            ? 'text-[10px]'
                            : subtitleFontSize === 'lg'
                              ? 'text-xs'
                              : 'text-[11px]'
                        }`}
                      >
                        {renderKaraokeJapanese(subtitleJa, false)}
                      </div>
                    )}
                    {subtitleMode === 'ja' && (subtitleJa || subtitleZh) && (
                      <div
                        className={`font-semibold text-white leading-[1.35] tracking-[0.02em] drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)] ${
                          subtitleFontSize === 'sm'
                            ? 'text-xs'
                            : subtitleFontSize === 'lg'
                              ? 'text-base'
                              : 'text-sm'
                        }`}
                      >
                        {subtitleJa ? renderKaraokeJapanese(subtitleJa, true) : subtitleZh}
                      </div>
                    )}
                  </div>
                </div>
              )}

            {/* Subtle status badge when warming up screen-top overlay on legacy fallback */}
            {phoneOverlayStarting && !isPhoneOverlayActive && (
              <div className="pointer-events-none absolute top-2 right-2 inline-flex items-center gap-1.5 rounded-full bg-slate-950/75 border border-cyan-400/30 px-2.5 py-1 text-[10px] text-cyan-200 shadow-lg backdrop-blur-sm">
                <Loader2 className="h-3 w-3 animate-spin text-cyan-300" />
                <span>同步置顶中</span>
              </div>
            )}

            {/* Minimal translucent status overlay when popped out into Android screen-top floating overlay */}
            {isPhoneOverlayActive && (
              <div
                data-testid="phone-overlay-active"
                className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-slate-950/90 px-4 text-center backdrop-blur-sm"
              >
                <div className="h-10 w-10 rounded-2xl bg-gradient-to-tr from-indigo-500/25 to-cyan-400/25 border border-cyan-400/35 flex items-center justify-center shadow-lg shadow-cyan-500/10">
                  <Layers className="h-5 w-5 text-cyan-300" />
                </div>
                <div className="text-xs font-medium text-white">置顶悬浮中</div>
                <div className="flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleTogglePhoneOverlay()}
                    aria-label="回到当前窗口播放"
                    className="inline-flex items-center gap-1 rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 hover:from-indigo-400 hover:to-cyan-400 px-3 py-1.5 text-[11px] font-medium text-white shadow-sm transition-all"
                  >
                    <Maximize2 className="h-3 w-3" />
                    <span>收回</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleStopPhoneOverlayOnly()}
                    aria-label="关闭置顶悬浮"
                    className="inline-flex items-center gap-1 rounded-lg bg-white/10 hover:bg-white/15 border border-white/10 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 transition-colors"
                  >
                    <X className="h-3 w-3" />
                    <span>关闭</span>
                  </button>
                </div>
              </div>
            )}

            {/* Minimal translucent status overlay when popped out into system/desktop PiP */}
            {!isPhoneOverlayActive && isSystemPip && (
              <div
                data-testid="system-pip-overlay"
                className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-slate-950/90 px-4 text-center backdrop-blur-sm"
              >
                <div className="h-10 w-10 rounded-2xl bg-gradient-to-tr from-indigo-500/25 to-cyan-400/25 border border-cyan-400/35 flex items-center justify-center">
                  <AppWindow className="h-5 w-5 text-cyan-300" />
                </div>
                <div className="text-xs font-medium text-white">桌面小窗中</div>
                <button
                  type="button"
                  onClick={() => void handleToggleSystemPip()}
                  className="inline-flex items-center gap-1 rounded-lg bg-gradient-to-r from-indigo-500 to-cyan-500 hover:from-indigo-400 hover:to-cyan-400 px-3 py-1.5 text-[11px] font-medium text-white transition-all"
                >
                  <Maximize2 className="h-3 w-3" />
                  <span>收回</span>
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
          </div>
        )}

        {/* Slim playback bar for docked single-engine ExoPlayer (keeps video frame unobstructed & zero layout bloat) */}
        {useSingleNativeEngine && !isPhoneOverlayActive && !errorMsg && (
          <div className="flex items-center gap-2 px-2.5 py-1.5 bg-slate-900/95 border-t border-white/5 select-none">
            <button
              type="button"
              onClick={handleTogglePlayPause}
              aria-label={isPlaying ? '暂停' : '播放'}
              className="h-6 w-6 inline-flex items-center justify-center rounded-md text-slate-200 hover:bg-white/10 transition-colors shrink-0"
            >
              {isPlaying ? (
                <Pause className="h-3.5 w-3.5" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
            </button>
            <span
              className={`text-[10px] font-mono tabular-nums shrink-0 transition-colors ${
                nativeSeeking ? 'text-sky-300 font-semibold' : 'text-slate-300'
              }`}
            >
              {formatDurationMs(nativePosMs)}
            </span>
            <input
              type="range"
              min={0}
              max={Math.max(1000, nativeDurMs)}
              value={Math.min(nativePosMs, Math.max(1000, nativeDurMs))}
              aria-label="播放进度"
              onPointerDown={() => {
                if (tapSeekDebounceRef.current !== null) {
                  window.clearTimeout(tapSeekDebounceRef.current);
                  tapSeekDebounceRef.current = null;
                }
                nativeSeekingRef.current = true;
                setNativeSeeking(true);
              }}
              onTouchStart={() => {
                if (tapSeekDebounceRef.current !== null) {
                  window.clearTimeout(tapSeekDebounceRef.current);
                  tapSeekDebounceRef.current = null;
                }
                nativeSeekingRef.current = true;
                setNativeSeeking(true);
              }}
              onChange={(e) => {
                const nextMs = Number(e.target.value);
                setNativePosMs(nextMs);
                lastPlayedPosMsRef.current = nextMs;
                if (!nativeSeekingRef.current) {
                  if (tapSeekDebounceRef.current !== null) {
                    window.clearTimeout(tapSeekDebounceRef.current);
                  }
                  tapSeekDebounceRef.current = window.setTimeout(() => {
                    tapSeekDebounceRef.current = null;
                    void controlNativeFloatingPip('seek', nextMs);
                  }, 120);
                }
              }}
              onPointerUp={(e) => {
                if (!nativeSeekingRef.current) return;
                const nextMs = Number((e.target as HTMLInputElement).value);
                nativeSeekingRef.current = false;
                setNativeSeeking(false);
                lastPlayedPosMsRef.current = nextMs;
                void controlNativeFloatingPip('seek', nextMs);
              }}
              onTouchEnd={(e) => {
                if (!nativeSeekingRef.current) return;
                const nextMs = Number((e.target as HTMLInputElement).value);
                nativeSeekingRef.current = false;
                setNativeSeeking(false);
                lastPlayedPosMsRef.current = nextMs;
                void controlNativeFloatingPip('seek', nextMs);
              }}
              onPointerCancel={() => {
                nativeSeekingRef.current = false;
                setNativeSeeking(false);
              }}
              onTouchCancel={() => {
                nativeSeekingRef.current = false;
                setNativeSeeking(false);
              }}
              className="flex-1 h-1 accent-sky-400 cursor-pointer touch-none"
            />
            <span className="text-[10px] font-mono text-slate-400 tabular-nums shrink-0">
              {nativeDurMs > 0 ? formatDurationMs(nativeDurMs) : '--:--'}
            </span>
          </div>
        )}

        {/* Slim real-time Japanese -> Chinese subtitle toolbar (only visible when subtitles are ON) */}
        {subtitleEnabled && !errorMsg && !isFloating && (() => {
          const isNativeSubtitle = useSingleNativeEngine || isPhoneOverlayActive;
          const savedCloudBase = cloudBackendVersion >= 0 ? getApiBaseUrl() : '';
          const hasCloudBackend = Boolean(savedCloudBase);
          const plan = resolveAutoSubtitlePlan({
            isNative: isNativeSubtitle,
            androidSdk: nativeAndroidSdk,
            androidRelease: nativeAndroidRelease,
            enginePref: subtitleEnginePref,
            cloudProvider: subtitleCloudProvider,
            hasCloudEndpoint: hasCloudBackend,
            modelDownloaded: subtitleModelState.downloaded,
          });
          const showModelDownloadPrompt =
            isNativeSubtitle &&
            !subtitleModelState.downloaded &&
            !subtitleModelState.downloading &&
            subtitleModelState.sherpaAvailable &&
            (plan.needsModelDownload ||
              subtitleActiveEngine === 'sherpa_local' ||
              subtitleEnginePref === 'local');
          const showModelReadyStrip =
            isNativeSubtitle &&
            subtitleModelState.downloaded &&
            !subtitleModelState.downloading &&
            (subtitleEnginePref === 'local' || subtitleActiveEngine === 'sherpa_local');
          const showCloudMissingNotice =
            isNativeSubtitle &&
            plan.needsCloudConfig &&
            subtitleCloudProvider === 'custom_backend' &&
            !hasCloudBackend;
          const dotColor = subtitleModelState.downloading
            ? 'bg-sky-400'
            : showModelDownloadPrompt || showCloudMissingNotice
              ? 'bg-amber-400'
              : 'bg-emerald-400';
          const modelMb =
            subtitleModelState.sizeBytes > 0
              ? Math.round(subtitleModelState.sizeBytes / (1024 * 1024))
              : 228;

          return (
            <div
              data-testid="live-subtitle-toolbar"
              className="bg-slate-900/95 border-t border-white/5 px-2.5 py-2 space-y-1.5 select-none"
            >
              {/* Row 1: Live engine badge + OS auto-adapt readout + 1-tap Cloud Settings + transcript history */}
              <div className="flex items-center justify-between gap-1.5 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                  <span className={`h-1.5 w-1.5 rounded-full animate-pulse shrink-0 ${dotColor}`} />
                  <span className="text-[10.5px] font-medium text-emerald-300 shrink-0">
                    {subtitleEngine || plan.shortSummary}
                  </span>
                  {isNativeSubtitle && subtitleEnginePref === 'auto' && nativeAndroidSdk > 0 && (
                    <span className="hidden xs:inline-flex items-center rounded bg-white/5 border border-white/10 px-1 py-0.5 text-[9px] text-slate-300 shrink-0">
                      {nativeAndroidSdk >= 33 ? `${plan.osTag} 智能` : `${plan.osTag} 兼容`}
                    </span>
                  )}
                  {(() => {
                    const rawNotice = subtitleModelState.downloading
                      ? subtitleModelState.status
                      : subtitleStatus;
                    // Suppress routine listening/calibration chatter so the toolbar stays calm & unobtrusive
                    const isRoutineSyncChatter =
                      !subtitleModelState.downloading &&
                      /(监听|校准|预缓冲|正在实时识别)/.test(rawNotice || '');
                    if (!rawNotice || isRoutineSyncChatter) return null;
                    return (
                      <span className="text-[10px] text-slate-400 truncate">
                        · {rawNotice}
                      </span>
                    );
                  })()}
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    data-testid="subtitle-cloud-settings-btn"
                    onClick={() => {
                      setShowCloudSettings((v) => {
                        const next = !v;
                        if (next) {
                          setCloudBackendInput(getApiBaseUrl());
                          setCloudBackendHint(null);
                        }
                        return next;
                      });
                    }}
                    title="一键配置免费公益云端或自建云端字幕接口"
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] transition-colors shrink-0 ${
                      showCloudSettings
                        ? 'bg-sky-500/20 border-sky-400/40 text-sky-200'
                        : showCloudMissingNotice
                          ? 'bg-amber-500/20 border-amber-400/40 text-amber-200'
                          : 'bg-slate-800/90 border-white/10 text-slate-300 hover:text-white'
                    }`}
                  >
                    <Settings2 className="h-3 w-3" />
                    <span>云端设置</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowSubtitleHistory((v) => !v)}
                    title="查看与复制最近识别的双语字幕记录"
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] transition-colors shrink-0 ${
                      showSubtitleHistory
                        ? 'bg-sky-500/20 border-sky-400/35 text-sky-200'
                        : 'bg-slate-800/90 border-white/10 text-slate-300 hover:text-white'
                    }`}
                  >
                    <ScrollText className="h-3 w-3" />
                    <span>{subtitleHistory.length}</span>
                  </button>
                </div>
              </div>

              {/* Row 2: Engine selector (Auto / Local / Cloud) + Display mode + Font size */}
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div
                  className="inline-flex items-center rounded-md bg-slate-800/90 border border-white/10 p-0.5"
                  role="group"
                  aria-label="语音识别引擎"
                >
                  {(
                    [
                      ['auto', '自动', Sparkles, '自动识别 Android 11/12 与 13+ 系统选择最佳低耗方案'],
                      ['local', '本地', Cpu, '本地离线识别（原版 SenseVoice 日语模型，与云端同源高精度，支持音画同步与 KTV）'],
                      ['cloud', '云端', Cloud, '云端低耗识别（默认免费公益云端免配置，手机零算力发热）'],
                    ] as const
                  ).map(([val, label, Icon, tip]) => {
                    const disabled = !isNativeSubtitle && val === 'local';
                    const active = isNativeSubtitle
                      ? subtitleEnginePref === val
                      : val === 'cloud';
                    return (
                      <button
                        key={val}
                        type="button"
                        disabled={disabled}
                        title={disabled ? '本地离线识别仅限 Android 客户端使用' : tip}
                        onClick={() => {
                          if (!disabled) {
                            setSubtitleEnginePref(val);
                            setConfirmDeleteModel(false);
                          }
                        }}
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors ${
                          active
                            ? val === 'cloud'
                              ? 'bg-sky-500/25 text-sky-200'
                              : 'bg-emerald-500/25 text-emerald-200'
                            : disabled
                              ? 'text-slate-600 cursor-not-allowed'
                              : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        <Icon className="h-2.5 w-2.5" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    data-testid="subtitle-sync-toggle-btn"
                    onClick={() => setSubtitleSyncEnabled((v) => !v)}
                    title={
                      subtitleSyncEnabled
                        ? `智能音画同步已开启（后台静默预读 ${(subtitleSyncLeadMs / 1000).toFixed(1)}s${subtitleMeasuredLatencyMs > 0 ? ` · 实测延迟 ${subtitleMeasuredLatencyMs}ms` : ''}）`
                        : '开启智能音画同步（后台静默预读，让云端/本地字幕与语音精准对齐）'
                    }
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium transition-colors ${
                      subtitleSyncEnabled
                        ? 'bg-amber-500/15 border-amber-400/35 text-amber-200 hover:bg-amber-500/25'
                        : 'bg-slate-800/90 border-white/10 text-slate-400 hover:text-white'
                    }`}
                  >
                    <Timer className="h-2.5 w-2.5 shrink-0" />
                    <span>{subtitleSyncEnabled ? '音画同步' : '原速直出'}</span>
                  </button>

                  <button
                    type="button"
                    data-testid="subtitle-karaoke-toggle-btn"
                    onClick={() => setSubtitleKaraokeEnabled((v) => !v)}
                    title={
                      subtitleKaraokeEnabled
                        ? 'KTV 逐字跟读高亮已开启（日语原字幕随语音节拍同步变色）'
                        : '开启日语原字幕 KTV 卡拉OK逐字跟读特效'
                    }
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium transition-colors ${
                      subtitleKaraokeEnabled
                        ? 'bg-yellow-500/20 border-yellow-400/40 text-yellow-200 hover:bg-yellow-500/30'
                        : 'bg-slate-800/90 border-white/10 text-slate-400 hover:text-white'
                    }`}
                  >
                    <Music2 className="h-2.5 w-2.5 shrink-0" />
                    <span>KTV</span>
                  </button>

                  <div
                    className="inline-flex items-center rounded-md bg-slate-800/90 border border-white/10 p-0.5"
                    role="group"
                    aria-label="字幕显示模式"
                  >
                    {(
                      [
                        ['bilingual', '双语'],
                        ['zh', '中'],
                        ['ja', '日'],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        onClick={() => setSubtitleMode(val)}
                        className={`px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors ${
                          subtitleMode === val
                            ? 'bg-emerald-500/25 text-emerald-200'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    onClick={handleCycleSubtitleFontSize}
                    title="切换字幕字号（小 / 中 / 大）"
                    className="px-1.5 py-0.5 rounded-md bg-slate-800/90 border border-white/10 text-[10px] text-slate-300 hover:text-white transition-colors"
                  >
                    {subtitleFontSize === 'sm' ? '小字' : subtitleFontSize === 'lg' ? '大字' : '中字'}
                  </button>
                </div>
              </div>

              {/* Collapsible 1-Tap Cloud Settings Panel (works on Android 11/12, Android 13+, and Web) */}
              {showCloudSettings && (
                <div
                  data-testid="subtitle-cloud-settings-panel"
                  className="rounded-lg bg-slate-950/95 border border-sky-500/25 p-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Cloud className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                      <span className="text-[11px] font-medium text-slate-100 truncate">
                        云端识别一键设置
                      </span>
                      <span className="rounded bg-white/5 border border-white/10 px-1 py-0.5 text-[9px] text-slate-300 shrink-0">
                        {plan.osTag}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowCloudSettings(false)}
                      className="text-[10px] text-slate-400 hover:text-slate-200 px-1 py-0.5 rounded hover:bg-white/5 transition-colors shrink-0"
                    >
                      收起
                    </button>
                  </div>

                  {/* Two 1-tap cloud provider cards */}
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      data-testid="cloud-provider-free-btn"
                      onClick={handleOneTapFreeCloud}
                      className={`text-left rounded-lg border p-2 transition-all ${
                        subtitleCloudProvider === 'free_cloud'
                          ? 'bg-sky-500/15 border-sky-400/50 ring-1 ring-sky-400/25'
                          : 'bg-slate-900/90 border-white/10 hover:border-white/20'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-slate-100">
                          <Zap className="h-3 w-3 text-sky-300 shrink-0" />
                          <span>免费公益云端</span>
                        </span>
                        <span className="rounded bg-emerald-500/20 text-emerald-300 px-1 py-0.5 text-[8.5px] font-medium shrink-0">
                          免配置
                        </span>
                      </div>
                      <div className="text-[9.5px] text-slate-400 leading-snug mt-1">
                        SenseVoice CPU 优先 + GPU 每日限额自动兜底，零设置即开即用
                      </div>
                    </button>

                    <button
                      type="button"
                      data-testid="cloud-provider-custom-btn"
                      onClick={() => {
                        setSubtitleCloudProvider('custom_backend');
                        setCloudBackendHint(null);
                      }}
                      className={`text-left rounded-lg border p-2 transition-all ${
                        subtitleCloudProvider === 'custom_backend'
                          ? 'bg-sky-500/15 border-sky-400/50 ring-1 ring-sky-400/25'
                          : 'bg-slate-900/90 border-white/10 hover:border-white/20'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-slate-100">
                          <Wifi className="h-3 w-3 text-indigo-300 shrink-0" />
                          <span>自建后端接口</span>
                        </span>
                        {hasCloudBackend && (
                          <span className="rounded bg-sky-500/20 text-sky-300 px-1 py-0.5 text-[8.5px] font-medium shrink-0">
                            已配
                          </span>
                        )}
                      </div>
                      <div className="text-[9.5px] text-slate-400 leading-snug mt-1">
                        连接你部署的 /api/subtitle 服务，适合高频独享使用
                      </div>
                    </button>
                  </div>

                  {/* Custom backend URL bar (only shown when custom_backend selected; never asks for API keys) */}
                  {subtitleCloudProvider === 'custom_backend' && (
                    <div className="space-y-1.5 pt-0.5">
                      <div className="flex items-center gap-1.5">
                        <input
                          type="url"
                          value={cloudBackendInput}
                          onChange={(e) => setCloudBackendInput(e.target.value)}
                          placeholder="https://你的后端域名（无需填密钥）"
                          className="flex-1 min-w-0 rounded-md bg-slate-900 border border-white/15 px-2 py-1 text-[10.5px] font-mono text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400/60 select-text"
                        />
                        <button
                          type="button"
                          onClick={handleSaveCustomBackend}
                          className="rounded-md bg-sky-600 hover:bg-sky-500 px-2 py-1 text-[10px] font-medium text-white transition-colors shrink-0"
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          disabled={cloudTesting}
                          onClick={() => void handleTestCustomBackend()}
                          className="rounded-md bg-slate-800 hover:bg-slate-700 border border-white/10 px-2 py-1 text-[10px] text-slate-200 transition-colors shrink-0 disabled:opacity-50"
                        >
                          {cloudTesting ? '测速中' : '测速'}
                        </button>
                        {hasCloudBackend && (
                          <button
                            type="button"
                            onClick={handleClearCustomBackend}
                            className="rounded-md bg-slate-800 hover:bg-rose-500/20 border border-white/10 px-1.5 py-1 text-[10px] text-slate-400 hover:text-rose-200 transition-colors shrink-0"
                          >
                            清空
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {cloudBackendHint && (
                    <div
                      className={`text-[10px] leading-snug rounded-md px-2 py-1 border ${
                        cloudBackendHint.ok
                          ? 'bg-emerald-950/60 border-emerald-500/25 text-emerald-200'
                          : 'bg-amber-950/60 border-amber-500/25 text-amber-200'
                      }`}
                    >
                      {cloudBackendHint.text}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5 border-t border-white/5 text-[9.5px] text-slate-400">
                    <span className="leading-snug flex-1 min-w-0">
                      仅发送说话人声片段，静音自动跳过。免费节点高峰偶发限额时，可随时切换本地离线模型。
                    </span>
                    {isNativeSubtitle &&
                      !subtitleModelState.downloaded &&
                      !subtitleModelState.downloading &&
                      subtitleModelState.sherpaAvailable && (
                        <button
                          type="button"
                          onClick={() => {
                            setSubtitleEnginePref('local');
                            void handleSubtitleModelAction('download');
                          }}
                          className="inline-flex items-center gap-1 rounded bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/30 px-1.5 py-0.5 text-[9.5px] font-medium text-emerald-200 transition-colors shrink-0"
                        >
                          <Download className="h-2.5 w-2.5" />
                          <span>下离线模型</span>
                        </button>
                      )}
                  </div>
                </div>
              )}

              {/* Contextual Row 3A: Live offline model download progress bar */}
              {isNativeSubtitle && subtitleModelState.downloading && (
                <div className="rounded-lg bg-slate-950/85 border border-sky-500/25 px-2.5 py-1.5 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[10px]">
                    <span className="text-sky-200 truncate">
                      {subtitleModelState.status || `下载离线日语模型 ${subtitleModelState.progress}%`}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleSubtitleModelAction('cancel')}
                      className="rounded px-1.5 py-0.5 bg-white/5 hover:bg-rose-500/20 text-slate-300 hover:text-rose-200 transition-colors shrink-0"
                    >
                      取消
                    </button>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-sky-400 to-emerald-400 transition-all duration-300"
                      style={{ width: `${Math.max(4, subtitleModelState.progress)}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Contextual Row 3B: 1-tap offline model download card */}
              {showModelDownloadPrompt && (
                <div className="rounded-lg bg-slate-950/85 border border-emerald-500/25 px-2.5 py-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[10.5px] font-medium text-slate-100">
                        原版离线日语模型（SenseVoice INT8 · 约 228MB）
                      </span>
                      <span className="rounded bg-emerald-500/15 border border-emerald-400/25 px-1 py-0.5 text-[8.5px] font-medium text-emerald-300 shrink-0">
                        与云端同源
                      </span>
                    </div>
                    <div className="text-[9.5px] text-slate-400 leading-snug">
                      下载一次即可在 Android 11+ 全离线高精度识别日语，支持无标点 KTV 同步字幕，也可先一键用免费云端。
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleSubtitleModelAction('download')}
                      className="inline-flex items-center gap-1 rounded-md bg-emerald-600 hover:bg-emerald-500 px-2 py-1 text-[10px] font-medium text-white shadow-sm transition-colors"
                    >
                      <Download className="h-3 w-3" />
                      <span>下载离线模型</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleOneTapFreeCloud}
                      className="inline-flex items-center gap-1 rounded-md bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/35 px-2 py-1 text-[10px] font-medium text-sky-200 transition-colors"
                    >
                      <Zap className="h-3 w-3" />
                      <span>先用免费云端</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Contextual Row 3C: Compact ready strip with safe 2-tap model cleanup */}
              {showModelReadyStrip && (
                <div className="flex items-center justify-between gap-2 rounded-md bg-slate-950/70 border border-white/5 px-2 py-1 text-[10px]">
                  <span className="text-slate-400 truncate">
                    原版离线模型已就绪 · SenseVoice INT8 ({modelMb} MB · 与云端同源 · 低热)
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleSubtitleModelAction('delete')}
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors shrink-0 ${
                      confirmDeleteModel
                        ? 'bg-rose-500/25 text-rose-200 ring-1 ring-rose-400/40'
                        : 'text-slate-400 hover:text-rose-200 hover:bg-white/5'
                    }`}
                  >
                    <Trash2 className="h-2.5 w-2.5" />
                    <span>{confirmDeleteModel ? '再点确认清理' : '清理模型'}</span>
                  </button>
                </div>
              )}

              {/* Contextual Row 3D: Custom backend selected on APK without URL configured */}
              {showCloudMissingNotice && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-amber-950/60 border border-amber-500/25 px-2.5 py-1.5 text-[10px] text-amber-200">
                  <span className="truncate flex-1 min-w-0">
                    当前选择了「自建后端」但未填地址，可一键切换免费公益云端直接用
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={handleOneTapFreeCloud}
                      className="inline-flex items-center gap-1 rounded bg-sky-500/25 hover:bg-sky-500/35 border border-sky-400/40 px-2 py-0.5 text-[10px] font-medium text-sky-100 transition-colors"
                    >
                      <Zap className="h-2.5 w-2.5" />
                      <span>一键用免费云端</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCloudBackendInput(getApiBaseUrl());
                        setShowCloudSettings(true);
                      }}
                      className="rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/30 px-2 py-0.5 text-[10px] font-medium text-amber-100 transition-colors"
                    >
                      填后端地址
                    </button>
                  </div>
                </div>
              )}

              {showSubtitleHistory && (
                <div className="rounded-lg bg-slate-950/90 border border-white/10 p-2 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                    <span>最近识别双语台词（最多保留 30 条）</span>
                    <div className="flex items-center gap-1.5">
                      {subtitleHistory.length > 0 && (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleCopySubtitleHistory()}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 bg-white/5 hover:bg-white/10 text-slate-200 transition-colors"
                          >
                            {copiedTranscript ? (
                              <Check className="h-2.5 w-2.5 text-emerald-400" />
                            ) : (
                              <Copy className="h-2.5 w-2.5" />
                            )}
                            <span>{copiedTranscript ? '已复制' : '复制'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setSubtitleHistory([])}
                            className="rounded px-1.5 py-0.5 bg-white/5 hover:bg-rose-500/20 text-slate-400 hover:text-rose-200 transition-colors"
                          >
                            清空
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {subtitleHistory.length === 0 ? (
                    <div className="text-[11px] text-slate-500 py-1 text-center">
                      等待日语人声出现后自动记录...
                    </div>
                  ) : (
                    <div className="max-h-28 overflow-y-auto space-y-1.5 pr-1">
                      {subtitleHistory.slice(-15).map((item) => (
                        <div key={item.id} className="text-[11px] leading-snug border-b border-white/5 pb-1 last:border-b-0 last:pb-0">
                          {item.zh && <div className="text-slate-100 font-medium">{item.zh}</div>}
                          {item.ja && <div className="text-slate-400 text-[10px]">{item.ja}</div>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })()}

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

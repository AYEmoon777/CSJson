import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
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
  FastForward,
  Layers,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Music2,
  Pause,
  Play,
  Rewind,
  RotateCw,
  ScrollText,
  Settings2,
  Sparkles,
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
  type IngestedMediaSegment,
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
  isNativeSubtitleTranscribeAvailable,
  manageNativeSubtitleModel,
  proxyAwareFetch,
  revealNativeFloatingPip,
  setNativeFloatingPipMode,
  setNativeFloatingPipMuted,
  setNativeFloatingPipSubtitle,
  setNativeScreenOrientation,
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
  computePortraitFullscreenFrame,
  computeYoutubeTransitionFrame,
  formatAspectRatioLabel,
  getDefaultPipRect,
  getMiniPipBounds,
  getTopBarBottomOffset,
  getYoutubeExpandedRect,
  hasPlayerCrossedScreenCenter,
  sanitizeAspectRatio,
  stepDampedSpring,
  type PipRect,
} from '../lib/pipGeometry';
import type { CapturedStreamHeaders } from '../types/cloudstream';

export interface PlaybackPreviewPlayerHandle {
  setPortraitPullProgress: (progress: number) => void;
  releasePortraitPull: (velocityYPerMs: number) => void;
  enterFullscreen: (mode?: 'landscape_fs' | 'portrait_fs') => void;
  exitFullscreen: () => void;
  minimize: () => void;
  expand: () => void;
}

export interface YoutubeCinemaBackdropStyle {
  backdropOpacity: number;
  sheetTranslateY: number;
  sheetScale: number;
  sheetOpacity: number;
  sheetPointerEvents: 'auto' | 'none';
  topCurtainOffset: number;
  topPx: number;
  portraitProgress: number;
}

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
  onYoutubeCinemaBackdrop?: (style: YoutubeCinemaBackdropStyle) => void;
  onViewModeChange?: (mode: 'docked' | 'mini' | 'portrait_fs' | 'landscape_fs') => void;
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
  onReSniff?: () => void;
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

export const PlaybackPreviewPlayer = forwardRef<
  PlaybackPreviewPlayerHandle,
  PlaybackPreviewPlayerProps
>(function PlaybackPreviewPlayer(
  {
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
    onYoutubeCinemaBackdrop,
    onViewModeChange,
    onPlaybackProgress,
    onPlaybackReady,
    onPlaybackError,
    onReSniff,
    onOpenEmbed,
    onClose,
  },
  ref
) {
  const cardRef = useRef<HTMLDivElement | null>(null);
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
  const [webPosSec, setWebPosSec] = useState(0);
  const [webDurSec, setWebDurSec] = useState(0);
  const [webIsLive, setWebIsLive] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(false);
  const [seekFeedback, setSeekFeedback] = useState<{
    side: 'left' | 'right';
    totalDelta: number;
    pulseId: number;
  } | null>(null);
  const [usingWebViewRelay, setUsingWebViewRelay] = useState(false);

  const seekComboRef = useRef<{
    side: 'left' | 'right';
    baseSec: number;
    totalDelta: number;
    commitTimer: number | null;
    fadeTimer: number | null;
  } | null>(null);
  const miniTapTimerRef = useRef<number | null>(null);
  const zoneTapRef = useRef<{
    timer: number | null;
    lastTime: number;
    lastZone: 'left' | 'center' | 'right' | null;
  }>({ timer: null, lastTime: 0, lastZone: null });
  const lastHandledEnterNonceRef = useRef<number>(0);

  // Real-time Japanese -> Chinese dual subtitle state
  const [subtitleEnabled, setSubtitleEnabled] = useState(false);
  const [showSubtitlePanel, setShowSubtitlePanel] = useState(false);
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
  const hlsInitSegmentRef = useRef<Uint8Array | null>(null);
  const hlsSegmentCacheRef = useRef<IngestedMediaSegment[]>([]);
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
  const ytCinemaBackdropRef = useRef(onYoutubeCinemaBackdrop);
  const onViewModeChangeRef = useRef(onViewModeChange);
  ytCompanionStyleRef.current = onYoutubeCompanionStyle;
  ytMinimizedChangeRef.current = onYoutubeMinimizedChange;
  ytCinemaBackdropRef.current = onYoutubeCinemaBackdrop;
  onViewModeChangeRef.current = onViewModeChange;
  const ytTopOffsetRef = useRef(youtubeTopOffset);
  ytTopOffsetRef.current = youtubeTopOffset;
  const ytModeRef = useRef(youtubeMode);
  ytModeRef.current = youtubeMode;
  const miniProgressBarRef = useRef<HTMLDivElement | null>(null);
  const controlsHideTimerRef = useRef<number | null>(null);
  const controlsVisibleRef = useRef(false);
  const isDraggingRef = useRef(false);
  const statusPollInFlightRef = useRef(false);
  const pendingNativeRectRef = useRef<NativeDockRect | null>(null);
  const nativeRectRafRef = useRef<number | null>(null);
  const ytBaseRectRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  const detachWindowDragRef = useRef<(() => void) | null>(null);
  const webSeekingRef = useRef(false);
  const portraitProgressRef = useRef(0);
  const portraitAnimRafRef = useRef<number | null>(null);
  const fullscreenKindRef = useRef<'landscape_fs' | 'portrait_fs' | null>(null);
  const exitingFsSpringRef = useRef<{
    fromRect: { x: number; y: number; width: number; height: number };
    fromProgress: number;
  } | null>(null);
  const lastTapTimeRef = useRef(0);
  const fsExitDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    vy: number;
    dy: number;
    active: boolean;
  } | null>(null);
  const [ytEntering, setYtEntering] = useState(false);
  const [isYtTransitioning, setIsYtTransitioning] = useState(false);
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
  // In youtubeMode (borderless docked/mini/fullscreen with swipe transitions), keep playback inside
  // the unified WebView <video> engine so an OS-level TYPE_APPLICATION_OVERLAY window can never sit
  // above React's overlay controls, swallow taps, or get stuck at the bottom before layout settles.
  // The system-wide "置顶悬浮" button still launches FloatingPipService in overlay mode seamlessly.
  const useSingleNativeEngine =
    !youtubeMode && nativeSeamlessDockAvailable && nativeOverlayPerm === true;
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

  // Coalesce native ExoPlayer bounds IPC to at most 1 call per animation frame (zero bridge flooding)
  const flushNativeBoundsMath = useCallback(
    (rect: NativeDockRect) => {
      if (!useSingleNativeEngine || isPhoneOverlayActiveRef.current || !nativeDockedStartedRef.current) {
        return;
      }
      pendingNativeRectRef.current = rect;
      if (nativeRectRafRef.current !== null) return;
      nativeRectRafRef.current = window.requestAnimationFrame(() => {
        nativeRectRafRef.current = null;
        const r = pendingNativeRectRef.current;
        pendingNativeRectRef.current = null;
        if (!r || !nativeDockedStartedRef.current || isPhoneOverlayActiveRef.current) return;
        const key = `${r.x},${r.y},${r.width},${r.height},${r.fullHeight},${r.offsetY},${r.visible ? 1 : 0}`;
        if (key === lastSentDockKeyRef.current) return;
        lastSentDockKeyRef.current = key;
        updateNativeFloatingPipBounds(r);
      });
    },
    [useSingleNativeEngine]
  );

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
    if (!useSingleNativeEngine || isPhoneOverlayActiveRef.current || isDraggingRef.current) return;
    if (boundsRafRef.current !== null) return;
    boundsRafRef.current = window.requestAnimationFrame(() => {
      boundsRafRef.current = null;
      pushDockedBoundsNow(false);
    });
  }, [useSingleNativeEngine, pushDockedBoundsNow]);

  // Runs a light rAF bounds-sync loop during mode switches so native ExoPlayer stays locked to the card frame
  const syncDockedBoundsBurst = useCallback(
    (durationMs = 260) => {
      if (!useSingleNativeEngine || isPhoneOverlayActiveRef.current) return;
      if (syncBurstRafRef.current !== null) {
        window.cancelAnimationFrame(syncBurstRafRef.current);
        syncBurstRafRef.current = null;
      }
      const endAt = performance.now() + durationMs;
      let first = true;
      const tick = () => {
        if (!isDraggingRef.current) {
          pushDockedBoundsNow(first);
          first = false;
        }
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

  const getHeaderHeight = useCallback(() => 0, []);

  const updateMiniProgressBarDom = useCallback((ratio: number) => {
    const bar = miniProgressBarRef.current;
    if (!bar) return;
    const clamped = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
    bar.style.transform = `scaleX(${clamped.toFixed(4)})`;
  }, []);

  const revealControlsBriefly = useCallback((durationMs = 2800) => {
    controlsVisibleRef.current = true;
    setControlsVisible(true);
    if (controlsHideTimerRef.current !== null) {
      window.clearTimeout(controlsHideTimerRef.current);
      controlsHideTimerRef.current = null;
    }
    if (durationMs > 0) {
      controlsHideTimerRef.current = window.setTimeout(() => {
        controlsHideTimerRef.current = null;
        if (!nativeSeekingRef.current && !webSeekingRef.current) {
          controlsVisibleRef.current = false;
          setControlsVisible(false);
        }
      }, durationMs);
    }
  }, []);

  const hideControlsNow = useCallback(() => {
    if (controlsHideTimerRef.current !== null) {
      window.clearTimeout(controlsHideTimerRef.current);
      controlsHideTimerRef.current = null;
    }
    controlsVisibleRef.current = false;
    setControlsVisible(false);
  }, []);

  const toggleControlsVisibility = useCallback(() => {
    setControlsVisible((prev) => {
      const next = !prev;
      controlsVisibleRef.current = next;
      if (controlsHideTimerRef.current !== null) {
        window.clearTimeout(controlsHideTimerRef.current);
        controlsHideTimerRef.current = null;
      }
      if (next) {
        // Sync latest time right when user taps to reveal overlay
        if (useSingleNativeEngine) {
          setNativePosMs(lastPlayedPosMsRef.current);
        } else if (videoRef.current && Number.isFinite(videoRef.current.currentTime)) {
          setWebPosSec(videoRef.current.currentTime);
        }
        controlsHideTimerRef.current = window.setTimeout(() => {
          controlsHideTimerRef.current = null;
          if (!nativeSeekingRef.current && !webSeekingRef.current) {
            controlsVisibleRef.current = false;
            setControlsVisible(false);
          }
        }, 2800);
      }
      return next;
    });
  }, [useSingleNativeEngine]);

  const clearPendingTapTimers = useCallback(() => {
    if (miniTapTimerRef.current !== null) {
      window.clearTimeout(miniTapTimerRef.current);
      miniTapTimerRef.current = null;
    }
    if (zoneTapRef.current.timer !== null) {
      window.clearTimeout(zoneTapRef.current.timer);
      zoneTapRef.current.timer = null;
    }
  }, []);

  const commitSeekToSec = useCallback(
    (targetSec: number) => {
      const safeTarget = Math.max(0, targetSec);
      if (useSingleNativeEngine) {
        const durSec = nativeDurMs > 0 ? nativeDurMs / 1000 : 0;
        const clampedSec = durSec > 0 ? Math.min(durSec, safeTarget) : safeTarget;
        const targetMs = Math.round(clampedSec * 1000);
        setNativePosMs(targetMs);
        lastPlayedPosMsRef.current = targetMs;
        if (durSec > 0) updateMiniProgressBarDom(clampedSec / durSec);
        void controlNativeFloatingPip('seek', targetMs);
        return;
      }
      const video = videoRef.current;
      const durSec =
        video && Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : webDurSec;
      const clampedSec = durSec > 0 ? Math.min(durSec, safeTarget) : safeTarget;
      if (video) {
        try {
          video.currentTime = clampedSec;
        } catch {
          // ignore media not ready seek errors
        }
      }
      setWebPosSec(clampedSec);
      if (durSec > 0) updateMiniProgressBarDom(clampedSec / durSec);
    },
    [useSingleNativeEngine, nativeDurMs, webDurSec, updateMiniProgressBarDom]
  );

  // Accumulates consecutive +-10s taps and commits ONE smooth jump once tapping pauses
  const queueStepSeek = useCallback(
    (deltaSec: 10 | -10) => {
      const side: 'left' | 'right' = deltaSec > 0 ? 'right' : 'left';
      const curSec = useSingleNativeEngine
        ? lastPlayedPosMsRef.current / 1000
        : videoRef.current && Number.isFinite(videoRef.current.currentTime)
          ? videoRef.current.currentTime
          : webPosSec;

      const existing = seekComboRef.current;
      let combo: NonNullable<typeof seekComboRef.current>;
      if (existing && existing.side === side && existing.commitTimer !== null) {
        window.clearTimeout(existing.commitTimer);
        if (existing.fadeTimer !== null) {
          window.clearTimeout(existing.fadeTimer);
          existing.fadeTimer = null;
        }
        existing.totalDelta += deltaSec;
        combo = existing;
      } else {
        if (existing) {
          if (existing.commitTimer !== null) window.clearTimeout(existing.commitTimer);
          if (existing.fadeTimer !== null) window.clearTimeout(existing.fadeTimer);
        }
        combo = {
          side,
          baseSec: curSec,
          totalDelta: deltaSec,
          commitTimer: null,
          fadeTimer: null,
        };
        seekComboRef.current = combo;
      }

      setSeekFeedback({
        side,
        totalDelta: combo.totalDelta,
        pulseId: Date.now() + Math.random(),
      });

      combo.commitTimer = window.setTimeout(() => {
        combo.commitTimer = null;
        commitSeekToSec(combo.baseSec + combo.totalDelta);
        combo.fadeTimer = window.setTimeout(() => {
          if (seekComboRef.current === combo) {
            seekComboRef.current = null;
            setSeekFeedback(null);
          }
        }, 280);
      }, 560);
    },
    [useSingleNativeEngine, webPosSec, commitSeekToSec]
  );

  useEffect(() => {
    return () => {
      clearPendingTapTimers();
      const combo = seekComboRef.current;
      if (combo) {
        if (combo.commitTimer !== null) window.clearTimeout(combo.commitTimer);
        if (combo.fadeTimer !== null) window.clearTimeout(combo.fadeTimer);
        seekComboRef.current = null;
      }
    };
  }, [clearPendingTapTimers]);

  useEffect(() => {
    return () => {
      if (controlsHideTimerRef.current !== null) {
        window.clearTimeout(controlsHideTimerRef.current);
      }
      if (portraitAnimRafRef.current !== null) {
        window.cancelAnimationFrame(portraitAnimRafRef.current);
      }
      if (nativeRectRafRef.current !== null) {
        window.cancelAnimationFrame(nativeRectRafRef.current);
      }
      detachWindowDragRef.current?.();
      detachWindowDragRef.current = null;
    };
  }, []);

  const applyAspectRatio = useCallback(() => {
    const wrap = videoWrapRef.current;
    if (!wrap) return;
    const ar = Number.isFinite(aspectRatioRef.current) && aspectRatioRef.current > 0
      ? aspectRatioRef.current
      : 16 / 9;

    if (!isFullscreen) {
      if (ytModeRef.current) {
        wrap.style.width = '100%';
        wrap.style.height = '100%';
        wrap.style.aspectRatio = '';
      } else {
        wrap.style.width = '';
        wrap.style.height = '';
        wrap.style.aspectRatio = String(ar);
      }
      return;
    }

    // Strict letterbox fit inside fullscreen stage so neither Web <video> nor native ExoPlayer ever stretches
    const stage = fullscreenStageRef.current;
    const stageW = stage && stage.clientWidth > 0 ? stage.clientWidth : window.innerWidth;
    const stageH = stage && stage.clientHeight > 0 ? stage.clientHeight : window.innerHeight;
    if (!Number.isFinite(stageW) || !Number.isFinite(stageH) || stageW <= 0 || stageH <= 0) {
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

  const resolveYoutubeTopOffset = useCallback(() => {
    if (typeof ytTopOffsetRef.current === 'number' && ytTopOffsetRef.current > 0) {
      return ytTopOffsetRef.current;
    }
    return getTopBarBottomOffset();
  }, []);

  // Computes & caches docked rect metrics WITHOUT overwriting cardRef DOM styles (prevents 1-frame snap on expand!)
  const syncYoutubeBaseRectMetrics = useCallback(() => {
    if (!ytModeRef.current || isFullscreen) return null;
    const viewport = getViewportSize();
    const topBarBottom = resolveYoutubeTopOffset();
    const ar = Number.isFinite(aspectRatioRef.current) && aspectRatioRef.current > 0
      ? aspectRatioRef.current
      : 16 / 9;
    const exp = getYoutubeExpandedRect({
      viewport,
      aspectRatio: ar,
      topBarBottom,
      headerHeight: 0,
    });
    const base = {
      x: exp.x,
      y: exp.y,
      width: exp.width,
      height: exp.videoHeight,
    };
    ytBaseRectRef.current = base;
    return base;
  }, [isFullscreen, resolveYoutubeTopOffset]);

  // Sets the base docked box of cardRef in youtubeMode using left:0/top:0 + translate3d (Android 11 safe, zero scale() on <video>)
  const applyYoutubeBaseLayout = useCallback(() => {
    const base = syncYoutubeBaseRectMetrics();
    if (!base) return null;

    const el = cardRef.current;
    if (el) {
      el.style.left = '0px';
      el.style.top = '0px';
      el.style.width = `${base.width}px`;
      el.style.height = `${base.height}px`;
      el.style.transformOrigin = 'top left';
      el.style.transform = `translate3d(${base.x.toFixed(1)}px, ${base.y.toFixed(1)}px, 0)`;
      el.style.boxShadow = '';
    }
    const wrap = videoWrapRef.current;
    if (wrap) {
      wrap.style.width = '100%';
      wrap.style.height = '100%';
      wrap.style.aspectRatio = '';
    }
    return base;
  }, [syncYoutubeBaseRectMetrics]);

  // Unified real-pixel width/height + GPU translate3d positioning (NO CSS scale() on <video> so Android 11 WebView always shrinks 100% in sync!)
  const applyGpuBoxTransform = useCallback(
    (target: { x: number; y: number; width: number; height?: number; borderRadius?: number }) => {
      const el = cardRef.current;
      if (!el || isFullscreen) return;

      const ar = Number.isFinite(aspectRatioRef.current) && aspectRatioRef.current > 0
        ? aspectRatioRef.current
        : 16 / 9;
      const w = Math.max(120, Math.round(target.width));
      const h = Math.max(68, Math.round(target.height ?? target.width / ar));
      if (!Number.isFinite(target.x) || !Number.isFinite(target.y) || !Number.isFinite(w) || !Number.isFinite(h)) {
        return;
      }

      el.style.left = '0px';
      el.style.top = '0px';
      el.style.width = `${w}px`;
      el.style.height = `${h}px`;
      el.style.transformOrigin = 'top left';
      el.style.transform = `translate3d(${target.x.toFixed(1)}px, ${target.y.toFixed(1)}px, 0)`;
      if (typeof target.borderRadius === 'number') {
        el.style.borderRadius = `${Math.max(0, target.borderRadius).toFixed(1)}px`;
      }
      const wrap = videoWrapRef.current;
      if (wrap) {
        wrap.style.width = '100%';
        wrap.style.height = '100%';
        wrap.style.aspectRatio = '';
      }

      if (useSingleNativeEngine && !isPhoneOverlayActiveRef.current && nativeDockedStartedRef.current) {
        flushNativeBoundsMath({
          x: Math.round(target.x),
          y: Math.round(target.y),
          width: w,
          height: h,
          fullHeight: h,
          offsetY: 0,
          radiusDp: Math.round(target.borderRadius || 0),
          visible: w > 8 && h > 8,
        });
      }
    },
    [isFullscreen, useSingleNativeEngine, flushNativeBoundsMath]
  );

  // Exact 1:1 pixel box for the settled in-app floating mini window:
  // - Position moves purely via GPU translate3d(x, y, 0) for 60/120fps edge drag & spring bounce
  // - Real pixel width/height keeps pinch zoom 100% synced with readout and prevents corner icons from shrinking
  const applyMiniPixelRect = useCallback(
    (rect: PipRect) => {
      if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !Number.isFinite(rect.width)) {
        return;
      }
      const ar = aspectRatioRef.current || 16 / 9;
      const w = Math.max(120, Math.round(rect.width));
      const h = Math.max(68, Math.round(w / ar));
      const next: PipRect = { x: rect.x, y: rect.y, width: w };
      pipRectRef.current = next;
      if (ytModeRef.current) {
        ytCustomMiniRectRef.current = next;
      }
      const el = cardRef.current;
      if (el && !isFullscreen) {
        el.style.left = '0px';
        el.style.top = '0px';
        el.style.width = `${w}px`;
        el.style.height = `${h}px`;
        el.style.transformOrigin = 'top left';
        el.style.transform = `translate3d(${rect.x.toFixed(1)}px, ${rect.y.toFixed(1)}px, 0)`;
        el.style.borderRadius = '14px';
        el.style.boxShadow = '';
      }
      const wrap = videoWrapRef.current;
      if (wrap && !isFullscreen) {
        wrap.style.width = '100%';
        wrap.style.height = '100%';
        wrap.style.aspectRatio = '';
      }
      if (useSingleNativeEngine && !isPhoneOverlayActiveRef.current && nativeDockedStartedRef.current) {
        flushNativeBoundsMath({
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: w,
          height: h,
          fullHeight: h,
          offsetY: 0,
          radiusDp: 14,
          visible: true,
        });
      }
    },
    [isFullscreen, useSingleNativeEngine, flushNativeBoundsMath]
  );

  const applyFloatingRect = useCallback(
    (rect: PipRect) => {
      if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !Number.isFinite(rect.width)) {
        return;
      }
      if (ytModeRef.current && !isFullscreen) {
        applyMiniPixelRect(rect);
        return;
      }
      pipRectRef.current = rect;
      if (!cardRef.current) return;
      cardRef.current.style.left = `${rect.x}px`;
      cardRef.current.style.top = `${rect.y}px`;
      cardRef.current.style.width = `${rect.width}px`;
      cardRef.current.style.borderRadius = '12px';
      cardRef.current.style.transform = '';
      if (useSingleNativeEngine && !isPhoneOverlayActiveRef.current && nativeDockedStartedRef.current) {
        const ar = aspectRatioRef.current || 16 / 9;
        const h = Math.round(rect.width / ar);
        flushNativeBoundsMath({
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: h,
          fullHeight: h,
          offsetY: 0,
          radiusDp: 12,
          visible: true,
        });
      }
    },
    [isFullscreen, applyMiniPixelRect, useSingleNativeEngine, flushNativeBoundsMath]
  );

  const clearFloatingStyles = useCallback(() => {
    if (!cardRef.current) return;
    ytBaseRectRef.current = null;
    cardRef.current.style.left = '';
    cardRef.current.style.top = '';
    cardRef.current.style.width = '';
    cardRef.current.style.height = '';
    cardRef.current.style.transform = '';
    cardRef.current.style.transformOrigin = '';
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
    if (portraitAnimRafRef.current !== null) {
      window.cancelAnimationFrame(portraitAnimRafRef.current);
      portraitAnimRafRef.current = null;
    }
  }, []);

  const applyYoutubeFrame = useCallback(
    (progress: number, customMiniRect?: PipRect | null) => {
      const p = clamp01(progress);
      ytProgressRef.current = p;
      const viewport = getViewportSize();
      const topBarBottom = resolveYoutubeTopOffset();
      const ar = aspectRatioRef.current || 16 / 9;
      if (!ytBaseRectRef.current) {
        applyYoutubeBaseLayout();
      }
      const frame = computeYoutubeTransitionFrame({
        progress: p,
        viewport,
        aspectRatio: ar,
        topBarBottom,
        expandedHeaderHeight: 0,
        miniHeaderHeight: 0,
        preferredMiniWidth: null,
        customMiniRect: customMiniRect ?? ytCustomMiniRectRef.current,
      });

      if (!isFullscreen) {
        applyGpuBoxTransform({
          x: frame.x,
          y: frame.y,
          width: frame.width,
          height: frame.videoHeight,
          borderRadius: frame.borderRadius,
        });
      }

      if (p >= 0.995) {
        pipRectRef.current = {
          x: Math.round(frame.x),
          y: Math.round(frame.y),
          width: Math.round(frame.width),
        };
      }

      const expRect = ytBaseRectRef.current || {
        x: frame.x,
        y: topBarBottom,
        width: frame.width,
        height: frame.videoHeight,
      };
      const companion = computeCompanionListMotion(p);
      ytCompanionStyleRef.current?.({
        translateY: companion.translateY,
        opacity: companion.opacity,
        pointerEvents: companion.pointerEvents,
        topPx: Math.round(expRect.y + expRect.height),
        progress: p,
      });
    },
    [isFullscreen, resolveYoutubeTopOffset, applyYoutubeBaseLayout, applyGpuBoxTransform]
  );

  // Pull-down from docked TitleInfoCard -> centered portrait fullscreen (pure GPU transform, zero reflow!)
  const applyPortraitFullscreenFrame = useCallback(
    (progress: number) => {
      const p = clamp01(progress);
      portraitProgressRef.current = p;
      const viewport = getViewportSize();
      const topBarBottom = resolveYoutubeTopOffset();
      const ar = aspectRatioRef.current || 16 / 9;
      if (!ytBaseRectRef.current) {
        applyYoutubeBaseLayout();
      }
      const frame = computePortraitFullscreenFrame({
        progress: p,
        viewport,
        aspectRatio: ar,
        topBarBottom,
      });
      const base = ytBaseRectRef.current || { x: 0, y: topBarBottom, width: viewport.width, height: frame.height };

      if (!isFullscreen) {
        applyGpuBoxTransform({
          x: frame.x,
          y: frame.y,
          width: frame.width,
          height: frame.height,
          borderRadius: 0,
        });
      }

      ytCinemaBackdropRef.current?.({
        backdropOpacity: frame.backdropOpacity,
        sheetTranslateY: frame.sheetTranslateY,
        sheetScale: frame.sheetScale,
        sheetOpacity: frame.sheetOpacity,
        sheetPointerEvents: frame.sheetPointerEvents,
        topCurtainOffset: frame.topCurtainOffset,
        topPx: Math.round(base.y + base.height),
        portraitProgress: p,
      });
    },
    [isFullscreen, resolveYoutubeTopOffset, applyYoutubeBaseLayout, applyGpuBoxTransform]
  );

  const animatePortraitTo = useCallback(
    (
      targetProgress: 0 | 1,
      options?: {
        fromExitedFs?: boolean;
        fromRect?: { x: number; y: number; width: number; height: number };
        fromProgress?: number;
      }
    ) => {
      stopMotionLoops();
      const startProgress =
        typeof options?.fromProgress === 'number'
          ? clamp01(options.fromProgress)
          : options?.fromExitedFs
            ? 1
            : portraitProgressRef.current;
      const fromRect = options?.fromRect || null;
      const durationMs =
        targetProgress === 1
          ? Math.max(240, Math.round((1 - startProgress) * 360))
          : 400;
      const startedAt = performance.now();

      if (targetProgress === 1) {
        setIsFloating(false);
        hideControlsNow();
      }
      if (cardRef.current) {
        cardRef.current.style.willChange = 'transform';
      }

      const viewport = getViewportSize();
      const topBarBottom = resolveYoutubeTopOffset();
      const ar = aspectRatioRef.current || 16 / 9;
      const dockedRect = getYoutubeExpandedRect({
        viewport,
        aspectRatio: ar,
        topBarBottom,
        headerHeight: 0,
      });

      const getTopPx = () => {
        const b = ytBaseRectRef.current;
        if (b) return Math.round(b.y + b.height);
        return Math.round(dockedRect.y + dockedRect.videoHeight);
      };

      const startBlackOpacity = Math.pow(Math.max(0, startProgress), 0.55);

      const step = (now: number) => {
        const rawT = Math.min(1, (now - startedAt) / durationMs);
        // Smooth, unhurried ease-out (zero abrupt whip or harsh flicker)
        const eased = 1 - Math.pow(1 - rawT, 2.35);
        const cur = startProgress + (targetProgress - startProgress) * eased;

        if (targetProgress === 0 && fromRect) {
          portraitProgressRef.current = cur;
          const x = fromRect.x + (dockedRect.x - fromRect.x) * eased;
          const y = fromRect.y + (dockedRect.y - fromRect.y) * eased;
          const width = fromRect.width + (dockedRect.width - fromRect.width) * eased;
          const height = fromRect.height + (dockedRect.videoHeight - fromRect.height) * eased;
          applyGpuBoxTransform({ x, y, width, height, borderRadius: 0 });
          // Keep pure-black backdrop dissolving gradually across the full glide back to docked
          const smoothBlack = Math.max(0, startBlackOpacity * (1 - Math.pow(eased, 1.35)));
          const smoothSheetOpacity = Math.max(0, Math.min(1, Math.pow(eased, 1.45)));
          const smoothSheetY = 36 * (1 - eased);
          const smoothSheetScale = 0.96 + 0.04 * eased;
          const smoothTopOffset = -topBarBottom * (1 - eased);
          ytCinemaBackdropRef.current?.({
            backdropOpacity: Math.round(smoothBlack * 1000) / 1000,
            sheetTranslateY: Math.round(smoothSheetY * 10) / 10,
            sheetScale: Math.round(smoothSheetScale * 1000) / 1000,
            sheetOpacity: Math.round(smoothSheetOpacity * 1000) / 1000,
            sheetPointerEvents: 'none',
            topCurtainOffset: Math.round(smoothTopOffset * 10) / 10,
            topPx: getTopPx(),
            portraitProgress: cur,
          });
        } else {
          applyPortraitFullscreenFrame(cur);
        }

        if (rawT < 1) {
          portraitAnimRafRef.current = window.requestAnimationFrame(step);
        } else {
          portraitAnimRafRef.current = null;
          if (cardRef.current) {
            cardRef.current.style.willChange = 'auto';
          }
          if (targetProgress === 1) {
            // Do NOT clear cardRef inline geometry before React commits isFullscreen=true;
            // useLayoutEffect clears it & applies exact videoWrapRef dimensions synchronously before paint!
            fullscreenKindRef.current = 'portrait_fs';
            portraitProgressRef.current = 1;
            setIsFullscreen(true);
            onViewModeChangeRef.current?.('portrait_fs');
            // KEEP cinema backdrop at pure solid black (opacity: 1) continuously with zero layer-swap flash!
            ytCinemaBackdropRef.current?.({
              backdropOpacity: 1,
              sheetTranslateY: 56,
              sheetScale: 0.94,
              sheetOpacity: 0,
              sheetPointerEvents: 'none',
              topCurtainOffset: -resolveYoutubeTopOffset(),
              topPx: getTopPx(),
              portraitProgress: 1,
            });
          } else {
            fullscreenKindRef.current = null;
            portraitProgressRef.current = 0;
            applyYoutubeBaseLayout();
            applyYoutubeFrame(0);
            ytCinemaBackdropRef.current?.({
              backdropOpacity: 0,
              sheetTranslateY: 0,
              sheetScale: 1,
              sheetOpacity: 1,
              sheetPointerEvents: 'auto',
              topCurtainOffset: 0,
              topPx: getTopPx(),
              portraitProgress: 0,
            });
            onViewModeChangeRef.current?.('docked');
          }
        }
      };
      portraitAnimRafRef.current = window.requestAnimationFrame(step);
    },
    [
      stopMotionLoops,
      hideControlsNow,
      applyGpuBoxTransform,
      applyPortraitFullscreenFrame,
      applyYoutubeBaseLayout,
      applyYoutubeFrame,
      resolveYoutubeTopOffset,
    ]
  );

  const animateYoutubeTo = useCallback(
    (targetProgress: 0 | 1) => {
      stopMotionLoops();
      clearPendingTapTimers();
      portraitProgressRef.current = 0;
      const startProgress = ytProgressRef.current;
      const customRectSnapshot =
        targetProgress === 0 ? ytCustomMiniRectRef.current || pipRectRef.current : null;

      // Refresh docked target metrics ONLY — never snap cardRef to docked size before rAF starts!
      if (ytModeRef.current && !isFullscreen) {
        syncYoutubeBaseRectMetrics();
      }
      hideControlsNow();

      const settleState = () => {
        if (targetProgress === 0) {
          ytCustomMiniRectRef.current = null;
          hideControlsNow();
          setIsFloating(false);
          ytMinimizedChangeRef.current?.(false);
          onFloatingChange?.(false, 'user');
          onViewModeChangeRef.current?.('docked');
        } else {
          const finalFrame = computeYoutubeTransitionFrame({
            progress: 1,
            viewport: getViewportSize(),
            aspectRatio: aspectRatioRef.current || 16 / 9,
            topBarBottom: resolveYoutubeTopOffset(),
            expandedHeaderHeight: 0,
            miniHeaderHeight: 0,
            preferredMiniWidth: null,
            customMiniRect: ytCustomMiniRectRef.current,
          });
          applyMiniPixelRect({
            x: Math.round(finalFrame.x),
            y: Math.round(finalFrame.y),
            width: Math.round(finalFrame.width),
          });
          setIsFloating(true);
          hideControlsNow();
          ytMinimizedChangeRef.current?.(true);
          onFloatingChange?.(true, 'user');
          onViewModeChangeRef.current?.('mini');
        }
        setIsYtTransitioning(false);
      };

      if (Math.abs(targetProgress - startProgress) < 0.005) {
        applyYoutubeFrame(targetProgress, customRectSnapshot);
        settleState();
        return;
      }

      setIsYtTransitioning(true);
      const distance = Math.abs(targetProgress - startProgress);
      const durationMs = Math.max(190, Math.min(320, Math.round(distance * 300)));
      const startedAt = performance.now();

      if (cardRef.current) {
        cardRef.current.style.willChange = 'transform';
      }

      const step = (now: number) => {
        const rawT = Math.min(1, (now - startedAt) / durationMs);
        const eased = 1 - Math.pow(1 - rawT, 3.2);
        const cur = startProgress + (targetProgress - startProgress) * eased;
        applyYoutubeFrame(cur, customRectSnapshot);
        if (rawT < 1) {
          ytAnimRafRef.current = window.requestAnimationFrame(step);
        } else {
          ytAnimRafRef.current = null;
          if (cardRef.current) {
            cardRef.current.style.willChange = 'auto';
          }
          settleState();
        }
      };
      ytAnimRafRef.current = window.requestAnimationFrame(step);
    },
    [
      stopMotionLoops,
      clearPendingTapTimers,
      isFullscreen,
      syncYoutubeBaseRectMetrics,
      applyYoutubeFrame,
      applyMiniPixelRect,
      resolveYoutubeTopOffset,
      hideControlsNow,
      onFloatingChange,
    ]
  );

  const launchMiniPipSpring = useCallback(
    (startRect: PipRect, initVx: number, initVy: number) => {
      stopMotionLoops();
      const viewport = getViewportSize();
      const headerH = getHeaderHeight();
      // Allow docking against ANY screen edge (top, bottom, left, right) with elastic bounce-back when crossed
      const topSafeInset = 8;
      const ar = aspectRatioRef.current || 16 / 9;
      const bounds = getMiniPipBounds(
        startRect.width,
        viewport,
        ar,
        headerH,
        topSafeInset
      );

      const projectedX = startRect.x + initVx * 0.095;
      const projectedY = startRect.y + initVy * 0.095;
      const targetX = Math.max(bounds.minX, Math.min(bounds.maxX, projectedX));
      const targetY = Math.max(bounds.minY, Math.min(bounds.maxY, projectedY));

      let x = startRect.x;
      let y = startRect.y;
      let vx = initVx * 0.65;
      let vy = initVy * 0.65;
      let lastNow = performance.now();

      if (cardRef.current) {
        cardRef.current.style.willChange = 'transform';
      }

      const tick = (now: number) => {
        const dt = (now - lastNow) / 1000;
        lastNow = now;
        const sx = stepDampedSpring({ value: x, target: targetX, velocity: vx }, dt, 270, 20);
        const sy = stepDampedSpring({ value: y, target: targetY, velocity: vy }, dt, 270, 20);
        x = sx.value;
        y = sy.value;
        vx = sx.velocity;
        vy = sy.velocity;

        const nextRect: PipRect = { x, y, width: bounds.width };
        pipRectRef.current = nextRect;
        if (ytModeRef.current) {
          ytCustomMiniRectRef.current = nextRect;
        }
        applyFloatingRect(nextRect);

        if (!sx.settled || !sy.settled) {
          springRafRef.current = window.requestAnimationFrame(tick);
        } else {
          springRafRef.current = null;
          if (cardRef.current) {
            cardRef.current.style.willChange = 'auto';
          }
          const settledRect: PipRect = {
            x: Math.round(targetX),
            y: Math.round(targetY),
            width: bounds.width,
          };
          pipRectRef.current = settledRect;
          if (ytModeRef.current) {
            ytCustomMiniRectRef.current = settledRect;
          }
          applyFloatingRect(settledRect);
        }
      };
      springRafRef.current = window.requestAnimationFrame(tick);
    },
    [stopMotionLoops, getHeaderHeight, resolveYoutubeTopOffset, applyFloatingRect]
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
      lastReportedDurSecRef.current = 0;
      lastReportedPosSecRef.current = 0;
    }
    setUsingWebViewRelay(false);
    nativeDockedStartedRef.current = false;

    const boot = async () => {
      if (!displayStreamUrl || !/^https?:\/\//i.test(displayStreamUrl)) {
        setStatus('error');
        setErrorMsg('视频流地址无效或已过期，请返回重试');
        return;
      }
      if (document.visibilityState !== 'visible') {
        await new Promise<void>((resolve) => {
          const onVis = () => {
            if (document.visibilityState === 'visible') {
              document.removeEventListener('visibilitychange', onVis);
              window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
            }
          };
          document.addEventListener('visibilitychange', onVis);
          window.setTimeout(() => {
            document.removeEventListener('visibilitychange', onVis);
            resolve();
          }, 1500);
        });
      }
      if (cancelled) return;
      const rect = computeDockRect();
      const preferredW = loadPreferredPipWidth();
      const widthDp = Math.max(180, Math.min(340, Math.round(preferredW ?? 250)));
      const effectivePipStreamType =
        streamType === 'hls' &&
        /\/download(?:\/|\?)|\/file\/|[?&]fid=/i.test(displayStreamUrl) &&
        !/(?:\.m3u8|\/hls\d*\/|\/v\/eyj|(?:playlist|master|index|chunklist)[^/?#]*\.txt)(?:[/?#]|$)/i.test(
          displayStreamUrl
        )
          ? 'mp4'
          : streamType;
      const res = await startNativeFloatingPip({
        url: displayStreamUrl,
        streamType: effectivePipStreamType,
        title: title || '在线播放',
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
      window.setTimeout(() => {
        if (!cancelled && !isPhoneOverlayActiveRef.current) {
          updateNativeFloatingPipBounds(computeDockRect());
        }
      }, 120);
    };
    void boot();

    const timer = window.setInterval(async () => {
      if (cancelled || statusPollInFlightRef.current || isDraggingRef.current) return;
      statusPollInFlightRef.current = true;
      let st: Awaited<ReturnType<typeof getNativeOverlayStatus>>;
      try {
        st = await getNativeOverlayStatus();
      } finally {
        statusPollInFlightRef.current = false;
      }
      if (cancelled) return;
      if (st.error) {
        setStatus('error');
        setErrorMsg(`无法播放：${st.error}`);
      } else if (st.ready) {
        setStatus((prev) => (prev === 'ready' ? prev : 'ready'));
      }
      if (typeof st.muted === 'boolean') {
        setIsMuted((prev) => (prev === st.muted ? prev : st.muted!));
      }
      if (typeof st.playing === 'boolean') {
        setIsPlaying((prev) => (prev === st.playing ? prev : st.playing!));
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
        if (st.positionMs > 0) {
          lastPlayedPosMsRef.current = st.positionMs;
          lastReportedPosSecRef.current = st.positionMs / 1000;
        }
        const dur =
          typeof st.durationMs === 'number' && st.durationMs > 0
            ? st.durationMs
            : lastReportedDurSecRef.current * 1000;
        if (dur > 0) {
          updateMiniProgressBarDom(st.positionMs / dur);
        }
        // Only trigger React re-render for slider when overlay controls are actually visible
        if (controlsVisibleRef.current && !isDraggingRef.current) {
          setNativePosMs((prev) => (Math.abs(prev - st.positionMs!) >= 250 ? st.positionMs! : prev));
        }
      }
      if (typeof st.durationMs === 'number' && st.durationMs > 0) {
        lastReportedDurSecRef.current = st.durationMs / 1000;
        setNativeDurMs((prev) => (Math.abs(prev - st.durationMs!) >= 500 ? st.durationMs! : prev));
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
          if (ytModeRef.current && !isFullscreen) {
            applyYoutubeBaseLayout();
            applyYoutubeFrame(ytProgressRef.current);
          } else {
            applyAspectRatio();
            scheduleDockedBoundsSync();
          }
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

  // Keep docked native ExoPlayer glued pixel-perfectly on scroll / resize (skipped in youtubeMode to avoid ResizeObserver feedback loops)
  useEffect(() => {
    if (!useSingleNativeEngine || isPhoneOverlayActive || youtubeMode) return;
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
  }, [useSingleNativeEngine, isPhoneOverlayActive, isFloating, youtubeMode, scheduleDockedBoundsSync]);

  // WebView HLS / native <video> lifecycle (used in youtubeMode, Web/iOS, or when overlay permission isn't granted)
  useEffect(() => {
    if (useSingleNativeEngine) return;
    const video = videoRef.current;
    if (!video || !src) return;
    if (!/^https?:\/\//i.test(src) && !src.startsWith('/api/') && !src.startsWith('blob:')) {
      setStatus('error');
      setErrorMsg('视频流地址无效，请返回重试');
      return;
    }

    setStatus('loading');
    setErrorMsg(null);
    setWebPosSec(0);
    setWebDurSec(0);
    setWebIsLive(false);
    lastReportedDurSecRef.current = 0;
    lastReportedPosSecRef.current = 0;
    setUsingWebViewRelay(false);
    let hls: Hls | null = null;

    const urlLooksHls =
      /(?:\.m3u8|\/hls\d*\/|\/v\/eyj|(?:playlist|master|index|chunklist)[^/?#]*\.txt)(?:[/?#]|$)/i.test(
        src
      );
    const urlLooksDirectBinary =
      /\/download(?:\/|\?)|\/file\/|[?&]fid=/i.test(src) && !urlLooksHls;
    const effectiveWebStreamType =
      streamType === 'hls' && urlLooksDirectBinary ? 'mp4' : streamType;

    if (effectiveWebStreamType === 'hls' && Hls.isSupported()) {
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
      hlsInitSegmentRef.current = null;
      hlsSegmentCacheRef.current = [];
      const captureHlsSegment = (
        frag: { sn?: number | string; start?: number; duration?: number; type?: string; decryptdata?: { key?: unknown } | null },
        payload: ArrayBuffer | Uint8Array | undefined,
        fromDecryptedEvent: boolean
      ) => {
        if (!payload) return;
        const bytes =
          payload instanceof Uint8Array
            ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
            : new Uint8Array(payload);
        if (bytes.byteLength < 64) return;
        if (frag.sn === 'initSegment') {
          hlsInitSegmentRef.current = new Uint8Array(bytes);
          return;
        }
        // If AES-128 encrypted, wait for FRAG_DECRYPTED so bytes are plaintext TS/fMP4
        if (!fromDecryptedEvent && frag.decryptdata && frag.decryptdata.key) {
          return;
        }
        const startSec = typeof frag.start === 'number' && Number.isFinite(frag.start) ? frag.start : 0;
        const durationSec = typeof frag.duration === 'number' && Number.isFinite(frag.duration) ? frag.duration : 4;
        const segType = frag.type || 'main';
        const seg: IngestedMediaSegment = {
          key: `${segType}:${String(frag.sn ?? '')}:${Math.round(startSec * 10)}`,
          startSec,
          durationSec,
          bytes: new Uint8Array(bytes),
          initBytes: hlsInitSegmentRef.current,
          isAudioOnly: segType === 'audio',
        };
        const cache = hlsSegmentCacheRef.current;
        if (!cache.some((item) => item.key === seg.key)) {
          cache.push(seg);
          // Cap rolling in-memory cache at 6 recent segments (~6-12MB max) to keep RAM cool
          if (cache.length > 6) {
            cache.splice(0, cache.length - 6);
          }
        }
        webSubtitleTapRef.current?.ingestMediaSegment(seg);
      };
      hls.loadSource(src);
      hls.attachMedia(video);
      hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
        captureHlsSegment(data.frag, data.payload, false);
      });
      hls.on(Hls.Events.FRAG_DECRYPTED, (_event, data) => {
        captureHlsSegment(data.frag, data.payload, true);
      });
      hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
        const details = data?.details;
        if (!details) return;
        if (details.live) {
          setWebIsLive(true);
          return;
        }
        const total = details.totalduration;
        if (typeof total === 'number' && Number.isFinite(total) && total > 0) {
          setWebIsLive(false);
          setWebDurSec((prev) => (Math.abs(prev - total) >= 0.5 ? total : prev));
          lastReportedDurSecRef.current = total;
        }
      });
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
          if (
            reasonText === 'NON_HLS_PROGRESSIVE_STREAM' ||
            (!urlLooksHls && /manifestParsingError|manifestLoadError/i.test(data.details || ''))
          ) {
            try {
              hls?.destroy();
            } catch {
              // ignore destroy error
            }
            hls = null;
            video.src = src;
            setStatus('loading');
            setErrorMsg(null);
            void video.play().catch(() => {});
            return;
          }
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
      effectiveWebStreamType === 'hls' &&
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
  }, [src, streamType, useCapacitorLoader, requestHeaders, useSingleNativeEngine, retryNonce, useProxy]);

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

    const syncDuration = () => {
      if (video.duration === Infinity) {
        setWebIsLive(true);
        setWebDurSec(0);
        return;
      }
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      if (dur > 0) {
        setWebIsLive(false);
        setWebDurSec((prev) => (Math.abs(prev - dur) >= 0.5 ? dur : prev));
        lastReportedDurSecRef.current = dur;
      }
    };
    const reportProgress = (force = false) => {
      const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      if (video.duration === Infinity) {
        setWebIsLive(true);
      }
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      if (dur > 0) {
        setWebIsLive(false);
        updateMiniProgressBarDom(cur / dur);
        setWebDurSec((prev) => (Math.abs(prev - dur) >= 0.5 ? dur : prev));
        lastReportedDurSecRef.current = dur;
      }
      // Avoid triggering React re-renders of the entire player tree while controls are hidden or dragging
      if (!webSeekingRef.current && controlsVisibleRef.current && !isDraggingRef.current) {
        setWebPosSec(cur);
      }
      if (cur > 0) lastReportedPosSecRef.current = cur;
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
    syncDuration();
    syncMute();
    syncPlay();

    video.addEventListener('loadedmetadata', syncDims);
    video.addEventListener('loadedmetadata', syncDuration);
    video.addEventListener('durationchange', syncDuration);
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
      video.removeEventListener('loadedmetadata', syncDuration);
      video.removeEventListener('durationchange', syncDuration);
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
      if (dur > 0) {
        lastReportedDurSecRef.current = dur;
        if (!useSingleNativeEngine) {
          setWebDurSec((prev) => (Math.abs(prev - dur) >= 0.5 ? dur : prev));
        }
      }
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

  // Helper to apply/release ScreenOrientation lock gracefully (native Android sensor-landscape + Web API)
  const applyOrientationPreference = useCallback(
    (mode: 'auto' | 'landscape' | 'portrait', options?: { immersive?: boolean }) => {
      const nativeMode = mode === 'landscape' ? 'sensor_landscape' : mode;
      void setNativeScreenOrientation(nativeMode, options?.immersive);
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

  // Always release landscape lock & immersive bars if the player unmounts while in landscape fullscreen
  useEffect(() => {
    return () => {
      if (fullscreenKindRef.current === 'landscape_fs') {
        void setNativeScreenOrientation('auto', false);
        try {
          (screen.orientation as ScreenOrientation & { unlock?: () => void })?.unlock?.();
        } catch {
          // ignore
        }
      }
    };
  }, []);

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

  // Single source of truth for YouTube mode base layout & external minimize/expand sync (zero fighting useLayoutEffects!)
  useLayoutEffect(() => {
    if (!youtubeMode || isFullscreen || isDraggingRef.current) return;
    // Synchronous handoff when exiting fullscreen via pull-down: place at exact release box BEFORE paint!
    const pendingFsExit = exitingFsSpringRef.current;
    if (pendingFsExit) {
      exitingFsSpringRef.current = null;
      applyYoutubeBaseLayout();
      applyGpuBoxTransform({
        x: pendingFsExit.fromRect.x,
        y: pendingFsExit.fromRect.y,
        width: pendingFsExit.fromRect.width,
        height: pendingFsExit.fromRect.height,
        borderRadius: 0,
      });
      animatePortraitTo(0, {
        fromRect: pendingFsExit.fromRect,
        fromProgress: pendingFsExit.fromProgress,
      });
      return;
    }
    if (youtubeMinimized && ytProgressRef.current >= 0.99 && !isYtTransitioning) {
      if (pipRectRef.current) {
        applyMiniPixelRect(pipRectRef.current);
      }
      return;
    }
    if (youtubeMinimized && ytProgressRef.current < 0.99) {
      syncYoutubeBaseRectMetrics();
      animateYoutubeTo(1);
    } else if (!youtubeMinimized && ytProgressRef.current > 0.01) {
      syncYoutubeBaseRectMetrics();
      animateYoutubeTo(0);
    } else {
      applyYoutubeBaseLayout();
      applyYoutubeFrame(youtubeMinimized ? 1 : 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [youtubeMode, youtubeMinimized, youtubeTopOffset, isFullscreen]);

  // Reset entrance state cleanly ONLY when a new video starts (youtubeEnterNonce changes), NEVER when expanding from mini!
  useEffect(() => {
    if (!youtubeMode || !youtubeEnterNonce || youtubeMinimized) return;
    if (lastHandledEnterNonceRef.current === youtubeEnterNonce) return;
    lastHandledEnterNonceRef.current = youtubeEnterNonce;
    ytCustomMiniRectRef.current = null;
    ytProgressRef.current = 0;
    portraitProgressRef.current = 0;
    setIsFloating(false);
    setYtEntering(true);
    applyYoutubeBaseLayout();
    applyYoutubeFrame(0);
    // Briefly reveal the bright-white controls (play/pause, close, seekbar, fullscreen) on video start
    revealControlsBriefly(2600);
    const t = window.setTimeout(() => setYtEntering(false), 240);
    return () => window.clearTimeout(t);
  }, [youtubeMode, youtubeEnterNonce, youtubeMinimized, applyYoutubeBaseLayout, applyYoutubeFrame, revealControlsBriefly]);

  // Sync progress line smoothly on mount / source change using pure GPU scaleX
  useEffect(() => {
    if (useSingleNativeEngine) {
      const ratio = nativeDurMs > 0 ? lastPlayedPosMsRef.current / nativeDurMs : 0;
      updateMiniProgressBarDom(ratio);
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    updateMiniProgressBarDom(dur > 0 ? cur / dur : 0);
  }, [isFloating, controlsVisible, useSingleNativeEngine, nativeDurMs, src, updateMiniProgressBarDom]);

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

  // Refit strict aspect-ratio fullscreen box SYNCHRONOUSLY before paint (eliminates top/bottom enter flash!)
  useLayoutEffect(() => {
    if (isFullscreen) {
      const card = cardRef.current;
      if (card) {
        card.style.left = '';
        card.style.top = '';
        card.style.width = '';
        card.style.height = '';
        card.style.transform = '';
        card.style.transformOrigin = '';
        card.style.borderRadius = '';
        card.style.boxShadow = '';
        card.style.backgroundColor = '';
      }
    }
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
        fullscreenKindRef.current = null;
        setIsFullscreen(false);
        setOrientationMode('auto');
        applyOrientationPreference('auto', { immersive: false });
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
        fullscreenKindRef.current = null;
        setIsFullscreen(false);
        setOrientationMode('auto');
        applyOrientationPreference('auto', { immersive: false });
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

  // Non-YouTube legacy floating PiP geometry sync (YouTube mode is handled purely by GPU transform effect above)
  useLayoutEffect(() => {
    if (youtubeMode) return;
    const el = cardRef.current;
    flipPrevRectRef.current = null;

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
      lastSentDockKeyRef.current = '';
      syncDockedBoundsBurst(240);
      return;
    }

    if (el && typeof el.animate === 'function') {
      try {
        el.animate([{ opacity: 0.9 }, { opacity: 1 }], {
          duration: 130,
          easing: 'ease-out',
        });
      } catch {
        // ignore Web Animations API restrictions
      }
    }
  }, [youtubeMode, isFloating, isFullscreen, useSingleNativeEngine, applyFloatingRect, clearFloatingStyles, getHeaderHeight, syncDockedBoundsBurst]);

  // Keep floating PiP / YouTube docked frame safely inside viewport on window resize / rotation
  useEffect(() => {
    if (!isFloating && !youtubeMode) return;
    const handleViewportResize = () => {
      if (youtubeMode && !isFullscreen) {
        if (isFloating && pipRectRef.current) {
          const clamped = clampPipRect(
            pipRectRef.current,
            getViewportSize(),
            aspectRatioRef.current,
            0
          );
          applyMiniPixelRect(clamped);
          return;
        }
        applyYoutubeBaseLayout();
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
    window.addEventListener('resize', handleViewportResize, { passive: true });
    return () => window.removeEventListener('resize', handleViewportResize);
  }, [isFloating, youtubeMode, isFullscreen, applyYoutubeBaseLayout, applyYoutubeFrame, applyFloatingRect, getHeaderHeight]);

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

    const isHlsJsStream = streamType === 'hls' && Hls.isSupported();
    const isNativeApp = nativeFloatingPipAvailable || isNativeSubtitleTranscribeAvailable();
    const hasCustomBackend = Boolean(getApiBaseUrl());
    const proxyMediaUrl =
      !isHlsJsStream && !isNativeApp && /^https?:\/\//i.test(displayStreamUrl)
        ? apiUrl(
            `/api/media-proxy?url=${encodeURIComponent(displayStreamUrl)}${
              requestHeaders?.referer ? `&referer=${encodeURIComponent(requestHeaders.referer)}` : ''
            }`
          )
        : undefined;

    const controller = startWebVideoSubtitleTap(
      video,
      {
        onCaption: ({ ja, zh, engine }) => {
          setSubtitleJa(ja);
          setSubtitleZh(zh);
          setSubtitleStatus('');
          if (engine) setSubtitleEngine(engine);
          setSubtitleActiveEngine(engine?.includes('本地') ? 'sherpa_local' : 'cloud');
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
        segmentCaptureMode: isHlsJsStream,
        enginePref: subtitleEnginePref,
        cloudProvider: subtitleCloudProvider,
        hasCustomBackend,
        isNativeApp,
        proxyMediaUrl,
        attachShadowMedia: (shadowVideo) => {
          if (isHlsJsStream) {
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
          shadowVideo.src = proxyMediaUrl || src;
          return () => {
            shadowVideo.removeAttribute('src');
            shadowVideo.load();
          };
        },
      }
    );
    webSubtitleTapRef.current = controller;

    // Immediately feed any already-buffered HLS segments covering current/upcoming playback
    if (isHlsJsStream && hlsSegmentCacheRef.current.length > 0) {
      const curSec = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      for (const cachedSeg of hlsSegmentCacheRef.current) {
        if (cachedSeg.startSec + cachedSeg.durationSec >= curSec - 1.5) {
          controller.ingestMediaSegment(cachedSeg);
        }
      }
    }

    const onSeeking = () => {
      controller.reset();
      setSubtitleJa('');
      setSubtitleZh('');
      setWebKaraokeState(null);
      setSubtitleVisible(false);
      if (isHlsJsStream && hlsSegmentCacheRef.current.length > 0) {
        const targetSec = Number.isFinite(video.currentTime) ? video.currentTime : 0;
        for (const cachedSeg of hlsSegmentCacheRef.current) {
          if (cachedSeg.startSec + cachedSeg.durationSec >= targetSec - 1.5) {
            controller.ingestMediaSegment(cachedSeg);
          }
        }
      }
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
    subtitleEnginePref,
    subtitleCloudProvider,
    cloudBackendVersion,
    nativeFloatingPipAvailable,
    displayStreamUrl,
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
    applyOrientationPreference(next, { immersive: isFullscreen && next === 'landscape' });
    window.setTimeout(() => {
      applyAspectRatio();
      if (useSingleNativeEngine) scheduleDockedBoundsSync();
    }, 180);
  }

  const enterPureFullscreen = useCallback(
    (mode: 'landscape_fs' | 'portrait_fs' = 'landscape_fs') => {
      stopMotionLoops();
      setResizeIndicator(null);
      hideControlsNow();
      fullscreenKindRef.current = mode;
      portraitProgressRef.current = mode === 'portrait_fs' ? 1 : 0;
      if (isFloating) {
        setIsFloating(false);
        ytMinimizedChangeRef.current?.(false);
      }
      // Clear any inline docked/mini geometry so fixed inset-0 fills 100vw x 100% cleanly
      const card = cardRef.current;
      if (card) {
        card.style.left = '';
        card.style.top = '';
        card.style.width = '';
        card.style.height = '';
        card.style.transform = '';
        card.style.transformOrigin = '';
        card.style.borderRadius = '';
        card.style.boxShadow = '';
        card.style.backgroundColor = '';
        card.style.willChange = 'auto';
      }
      if (videoWrapRef.current) {
        videoWrapRef.current.style.transform = '';
        videoWrapRef.current.style.transition = '';
      }
      ytBaseRectRef.current = null;
      setIsFullscreen(true);
      const wantsLandscape = mode === 'landscape_fs';
      setOrientationMode(wantsLandscape ? 'landscape' : 'auto');
      applyOrientationPreference(wantsLandscape ? 'landscape' : 'auto', {
        immersive: wantsLandscape,
      });
      onViewModeChangeRef.current?.(mode);
      if (ytModeRef.current) {
        const exp = getYoutubeExpandedRect({
          viewport: getViewportSize(),
          aspectRatio: aspectRatioRef.current || 16 / 9,
          topBarBottom: resolveYoutubeTopOffset(),
          headerHeight: 0,
        });
        ytCinemaBackdropRef.current?.({
          backdropOpacity: 1,
          sheetTranslateY: 56,
          sheetScale: 0.94,
          sheetOpacity: 0,
          sheetPointerEvents: 'none',
          topCurtainOffset: -resolveYoutubeTopOffset(),
          topPx: Math.round(exp.y + exp.videoHeight),
          portraitProgress: 1,
        });
      }

      // Optional non-blocking native browser fullscreen upgrade on desktop / Web
      const el = cardRef.current as
        | (HTMLDivElement & {
            webkitRequestFullscreen?: () => Promise<void> | void;
          })
        | null;
      try {
        if (el?.requestFullscreen) {
          void el
            .requestFullscreen()
            .then(() => {
              nativeFsEnteredRef.current = true;
              if (wantsLandscape) {
                applyOrientationPreference('landscape', { immersive: true });
              }
            })
            .catch(() => {});
        } else if (el?.webkitRequestFullscreen) {
          void el.webkitRequestFullscreen();
          nativeFsEnteredRef.current = true;
        }
      } catch {
        // Pure-DOM viewport fixed fullscreen handles Android WebView & iOS reliably
      }
      window.requestAnimationFrame(() => {
        applyAspectRatio();
        if (useSingleNativeEngine) scheduleDockedBoundsSync();
      });
      if (wantsLandscape) {
        // Re-fit video & native ExoPlayer surface once Android completes the 90°/270° rotation
        for (const delay of [140, 320, 520]) {
          window.setTimeout(() => {
            applyAspectRatio();
            if (useSingleNativeEngine) scheduleDockedBoundsSync();
          }, delay);
        }
      }
    },
    [
      stopMotionLoops,
      hideControlsNow,
      isFloating,
      resolveYoutubeTopOffset,
      applyOrientationPreference,
      applyAspectRatio,
      useSingleNativeEngine,
      scheduleDockedBoundsSync,
    ]
  );

  const exitPureFullscreen = useCallback(
    (options?: {
      springToDocked?: boolean;
      fromRect?: { x: number; y: number; width: number; height: number };
      fromProgress?: number;
    }) => {
      const wasLandscapeFs = fullscreenKindRef.current === 'landscape_fs';
      nativeFsEnteredRef.current = false;
      const doc = document as Document & {
        webkitFullscreenElement?: Element;
        webkitExitFullscreen?: () => Promise<void> | void;
      };
      try {
        if (document.fullscreenElement) {
          void document.exitFullscreen?.().catch(() => {});
        } else if (doc.webkitFullscreenElement) {
          void doc.webkitExitFullscreen?.();
        }
      } catch {
        // ignore
      }
      setOrientationMode('auto');
      applyOrientationPreference('auto', { immersive: false });
      hideControlsNow();

      const wasYoutube = ytModeRef.current;
      let startRect = options?.fromRect || null;
      if (wasYoutube && !wasLandscapeFs && options?.springToDocked && !startRect && videoWrapRef.current) {
        const r = videoWrapRef.current.getBoundingClientRect();
        if (r.width > 20 && r.height > 20) {
          startRect = { x: r.left, y: r.top, width: r.width, height: r.height };
        }
      }

      const card = cardRef.current;
      if (card) {
        card.style.transform = '';
        card.style.transformOrigin = '';
        card.style.backgroundColor = '';
        card.style.willChange = 'auto';
      }
      if (videoWrapRef.current) {
        videoWrapRef.current.style.transform = '';
        videoWrapRef.current.style.transition = '';
      }

      // Portrait pull-down fullscreen uses the smooth vertical spring back to top-docked;
      // Landscape fullscreen rotates back to portrait directly so coordinates never mismatch across orientations.
      if (wasYoutube && !wasLandscapeFs && options?.springToDocked && startRect) {
        const startP = typeof options.fromProgress === 'number' ? clamp01(options.fromProgress) : 1;
        portraitProgressRef.current = startP;
        exitingFsSpringRef.current = {
          fromRect: startRect,
          fromProgress: startP,
        };
        fullscreenKindRef.current = null;
        setIsFullscreen(false);
        return;
      }

      setIsFullscreen(false);
      fullscreenKindRef.current = null;

      if (wasYoutube) {
        portraitProgressRef.current = 0;
        const restoreDockedLayout = () => {
          const base = applyYoutubeBaseLayout();
          applyYoutubeFrame(0);
          ytCinemaBackdropRef.current?.({
            backdropOpacity: 0,
            sheetTranslateY: 0,
            sheetScale: 1,
            sheetOpacity: 1,
            sheetPointerEvents: 'auto',
            topCurtainOffset: 0,
            topPx: base
              ? Math.round(base.y + base.height)
              : Math.round(resolveYoutubeTopOffset() + 240),
            portraitProgress: 0,
          });
          if (useSingleNativeEngine) scheduleDockedBoundsSync();
        };
        window.requestAnimationFrame(() => {
          restoreDockedLayout();
          onViewModeChangeRef.current?.('docked');
        });
        if (wasLandscapeFs) {
          for (const delay of [160, 340, 540]) {
            window.setTimeout(restoreDockedLayout, delay);
          }
        }
      } else {
        onViewModeChangeRef.current?.('docked');
        window.requestAnimationFrame(() => {
          applyAspectRatio();
          if (useSingleNativeEngine) scheduleDockedBoundsSync();
        });
        if (wasLandscapeFs) {
          for (const delay of [160, 340]) {
            window.setTimeout(() => {
              applyAspectRatio();
              if (useSingleNativeEngine) scheduleDockedBoundsSync();
            }, delay);
          }
        }
      }
    },
    [
      applyOrientationPreference,
      hideControlsNow,
      applyYoutubeBaseLayout,
      applyYoutubeFrame,
      resolveYoutubeTopOffset,
      applyAspectRatio,
      useSingleNativeEngine,
      scheduleDockedBoundsSync,
    ]
  );

  function handleToggleFullscreen() {
    if (isFullscreen) {
      exitPureFullscreen({ springToDocked: ytModeRef.current });
    } else {
      enterPureFullscreen('landscape_fs');
    }
  }

  useImperativeHandle(
    ref,
    () => ({
      setPortraitPullProgress(progress: number) {
        if (!ytModeRef.current || isFullscreen || isFloating) return;
        stopMotionLoops();
        applyPortraitFullscreenFrame(progress);
      },
      releasePortraitPull(velocityYPerMs: number) {
        if (!ytModeRef.current || isFullscreen || isFloating) return;
        const shouldEnter = portraitProgressRef.current > 0.22 || velocityYPerMs > 0.4;
        animatePortraitTo(shouldEnter ? 1 : 0);
      },
      enterFullscreen(mode = 'landscape_fs') {
        enterPureFullscreen(mode);
      },
      exitFullscreen() {
        exitPureFullscreen({ springToDocked: ytModeRef.current });
      },
      minimize() {
        if (ytModeRef.current) {
          animateYoutubeTo(1);
        } else if (!isFloating) {
          setIsFloating(true);
          onFloatingChange?.(true, 'user');
        }
      },
      expand() {
        if (isFullscreen) {
          exitPureFullscreen({ springToDocked: ytModeRef.current });
          return;
        }
        if (ytModeRef.current) {
          animateYoutubeTo(0);
        } else if (isFloating) {
          setIsFloating(false);
          onFloatingChange?.(false, 'user');
        }
      },
    }),
    [
      isFullscreen,
      isFloating,
      stopMotionLoops,
      applyPortraitFullscreenFrame,
      animatePortraitTo,
      enterPureFullscreen,
      exitPureFullscreen,
      animateYoutubeTo,
      onFloatingChange,
    ]
  );

  function handleToggleFloatingPip() {
    setResizeIndicator(null);
    if (isFullscreen) {
      nativeFsEnteredRef.current = false;
      fullscreenKindRef.current = null;
      setIsFullscreen(false);
      setOrientationMode('auto');
      applyOrientationPreference('auto', { immersive: false });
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
      fullscreenKindRef.current = null;
      setIsFullscreen(false);
      setOrientationMode('auto');
      applyOrientationPreference('auto', { immersive: false });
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
      // Seamless return: pre-seek & silently pre-roll Web <video> BEFORE stopping FloatingPipService so there is zero pause/black gap!
      const liveStatus = await getNativeOverlayStatus().catch(() => null);
      const localVideo = videoRef.current;
      const targetPosMs =
        liveStatus && typeof liveStatus.positionMs === 'number' && liveStatus.positionMs > 0
          ? liveStatus.positionMs
          : 0;
      const targetMuted =
        liveStatus && typeof liveStatus.muted === 'boolean' ? liveStatus.muted : isMuted;

      if (localVideo) {
        const prevMuted = localVideo.muted;
        localVideo.muted = true; // Keep silent during handoff overlap so there is no double-audio echo
        if (targetPosMs > 0) {
          applyLocalPositionFromOverlay(targetPosMs);
        }
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            localVideo.removeEventListener('playing', finish);
            localVideo.removeEventListener('canplay', finish);
            localVideo.removeEventListener('seeked', finish);
            window.clearTimeout(timer);
            resolve();
          };
          const timer = window.setTimeout(finish, 320);
          localVideo.addEventListener('playing', finish, { once: true });
          localVideo.addEventListener('canplay', finish, { once: true });
          localVideo.addEventListener('seeked', finish, { once: true });
          void localVideo.play().catch(() => finish());
          if (localVideo.readyState >= 3 && !localVideo.seeking && !localVideo.paused) {
            finish();
          }
        });
        localVideo.muted = prevMuted;
      }

      const lastState = await stopNativeFloatingPip();
      isPhoneOverlayActiveRef.current = false;
      setIsPhoneOverlayActive(false);
      const finalMuted =
        typeof lastState.muted === 'boolean' ? lastState.muted : targetMuted;
      applyLocalMuteFromOverlay(finalMuted);
      if (
        typeof lastState.positionMs === 'number' &&
        lastState.positionMs > 0 &&
        localVideo &&
        Math.abs(localVideo.currentTime * 1000 - lastState.positionMs) > 1600
      ) {
        applyLocalPositionFromOverlay(lastState.positionMs);
      }
      if (localVideo && localVideo.paused) {
        void localVideo.play().catch(() => {});
      }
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
    const dockRectNow = computeDockRect();

    // Keep inline <video> playing uninterrupted while FloatingPipService buffers silently & invisibly at exact docked slot!
    const attemptId = ++warmupAttemptIdRef.current;
    setPhoneOverlayStarting(true);
    try {
      // Compensate ~700ms warmup lead when playing so ExoPlayer lands dead-even with live playback (zero seek pause on reveal!)
      const leadCompMs = video && !video.paused ? 700 : 0;
      const res = await startNativeFloatingPip({
        url: displayStreamUrl,
        streamType,
        title: title || '悬浮试播',
        referer: requestHeaders?.referer,
        origin: requestHeaders?.origin,
        userAgent: requestHeaders?.userAgent,
        cookie: requestHeaders?.cookie,
        muted: effectiveMuted,
        startPositionMs: startPositionMs + leadCompMs,
        widthDp,
        dockRect: dockRectNow,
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

      // Poll rapidly (50ms) until native ExoPlayer decodes & renders its first frame (max 12s)
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        await new Promise((r) => window.setTimeout(r, 50));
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

          // Mute inline video at exact handoff millisecond so zero double-audio overlap while overlay morphs out
          if (liveVideo) {
            liveVideo.muted = true;
          }
          await revealNativeFloatingPip({ muted: liveMuted, positionMs: livePosMs });
          if (liveVideo) {
            if (!liveVideo.paused) {
              liveVideo.pause();
            }
            liveVideo.muted = liveMuted;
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

  // Attach window-level drag listeners so fast gestures NEVER drop capture or freeze on Android WebView
  function attachWindowDrag(
    pointerId: number,
    onMove: (e: PointerEvent) => void,
    onEnd: (e: PointerEvent) => void
  ) {
    detachWindowDragRef.current?.();
    let moveRaf: number | null = null;
    let latestMove: PointerEvent | null = null;

    const handleMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      latestMove = ev;
      if (moveRaf === null) {
        moveRaf = window.requestAnimationFrame(() => {
          moveRaf = null;
          if (latestMove) {
            const eventToProcess = latestMove;
            latestMove = null;
            onMove(eventToProcess);
          }
        });
      }
    };

    const preventTouchScroll = (te: TouchEvent) => {
      if (te.cancelable) {
        te.preventDefault();
      }
    };

    const cleanup = () => {
      if (moveRaf !== null) {
        window.cancelAnimationFrame(moveRaf);
        moveRaf = null;
      }
      latestMove = null;
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleEnd);
      window.removeEventListener('pointercancel', handleEnd);
      window.removeEventListener('touchmove', preventTouchScroll);
      detachWindowDragRef.current = null;
    };

    const handleEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      // Flush any final queued move before finishing so release position is exact
      if (moveRaf !== null) {
        window.cancelAnimationFrame(moveRaf);
        moveRaf = null;
      }
      if (latestMove) {
        const last = latestMove;
        latestMove = null;
        onMove(last);
      }
      cleanup();
      onEnd(ev);
    };

    window.addEventListener('pointermove', handleMove, { passive: true });
    window.addEventListener('pointerup', handleEnd, { passive: true });
    window.addEventListener('pointercancel', handleEnd, { passive: true });
    window.addEventListener('touchmove', preventTouchScroll, { passive: false });
    detachWindowDragRef.current = cleanup;
  }

  function handleVideoZoneTap(clientX: number) {
    ytVideoSuppressClickRef.current = true;
    window.setTimeout(() => {
      ytVideoSuppressClickRef.current = false;
    }, 380);

    const wrap = videoWrapRef.current;
    const rect = wrap?.getBoundingClientRect();
    let zone: 'left' | 'center' | 'right' = 'center';
    if (rect && rect.width > 40) {
      const relX = (clientX - rect.left) / rect.width;
      if (relX < 0.36) zone = 'left';
      else if (relX > 0.64) zone = 'right';
    }

    const now = performance.now();
    const activeCombo = seekComboRef.current;

    // Continuous tap accumulation: while a seek combo is active on this side, every tap adds another +-10s immediately
    if (
      activeCombo &&
      activeCombo.commitTimer !== null &&
      (zone === 'left' || zone === 'right') &&
      zone === activeCombo.side
    ) {
      clearPendingTapTimers();
      zoneTapRef.current.lastTime = now;
      zoneTapRef.current.lastZone = zone;
      queueStepSeek(zone === 'right' ? 10 : -10);
      return;
    }

    if (zone === 'left' || zone === 'right') {
      if (
        zoneTapRef.current.lastZone === zone &&
        now - zoneTapRef.current.lastTime < 320
      ) {
        // Double tap on left/right -> start +-10s seek combo without flashing controls
        clearPendingTapTimers();
        zoneTapRef.current.lastTime = 0;
        zoneTapRef.current.lastZone = null;
        queueStepSeek(zone === 'right' ? 10 : -10);
        return;
      }
      // First tap on left/right -> wait briefly for potential 2nd tap before toggling controls
      clearPendingTapTimers();
      zoneTapRef.current.lastTime = now;
      zoneTapRef.current.lastZone = zone;
      zoneTapRef.current.timer = window.setTimeout(() => {
        zoneTapRef.current.timer = null;
        toggleControlsVisibility();
      }, 240);
      return;
    }

    // Center tap -> instant control toggle
    clearPendingTapTimers();
    zoneTapRef.current.lastTime = 0;
    zoneTapRef.current.lastZone = null;
    toggleControlsVisibility();
  }

  // Unified drag-anywhere pointer handler on the pure borderless video frame:
  // - Fullscreen: pull down anywhere -> video follows finger -> release springs UP to docked + reverses card+history
  // - Top-docked YouTube mode: pull down anywhere -> right-edge proportional GPU shrink to mini
  // - Mini floating mode: drag anywhere -> free 1:1 GPU move + soft rubber-band edges + elastic spring bounce
  function handleVideoPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || pinchStateRef.current) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, input, [data-no-yt-drag="true"]')) return;

    stopMotionLoops();
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const startTime = performance.now();

    // 1. FULLSCREEN pull-down exit
    if (isFullscreen) {
      fsExitDragRef.current = {
        pointerId,
        startX,
        startY,
        lastY: startY,
        lastTime: startTime,
        vy: 0,
        dy: 0,
        active: false,
      };
      attachWindowDrag(
        pointerId,
        (ev) => {
          const fsDrag = fsExitDragRef.current;
          if (!fsDrag) return;
          const dx = ev.clientX - fsDrag.startX;
          const dy = ev.clientY - fsDrag.startY;
          if (!fsDrag.active) {
            if (dy > 6 && Math.abs(dy) >= Math.abs(dx) * 0.9) {
              fsDrag.active = true;
              isDraggingRef.current = true;
              ytVideoSuppressClickRef.current = true;
              hideControlsNow();
              if (cardRef.current) {
                cardRef.current.style.willChange = 'transform';
              }
            } else {
              return;
            }
          }
          const now = performance.now();
          const dt = Math.max(4, now - fsDrag.lastTime);
          const instVy = (ev.clientY - fsDrag.lastY) / dt;
          fsDrag.vy = fsDrag.vy * 0.45 + instVy * 0.55;
          fsDrag.lastY = ev.clientY;
          fsDrag.lastTime = now;
          fsDrag.dy = Math.max(0, dy);

          const card = cardRef.current;
          const wrap = videoWrapRef.current;
          if (card) {
            card.style.backgroundColor = 'transparent';
          }
          if (wrap) {
            const shiftY = fsDrag.dy * 0.82;
            wrap.style.willChange = 'transform';
            wrap.style.transform = `translate3d(0, ${shiftY.toFixed(1)}px, 0)`;
          }
          if (ytModeRef.current) {
            const pExit = clamp01(1 - fsDrag.dy / 560);
            const vp = getViewportSize();
            const topBar = resolveYoutubeTopOffset();
            const pf = computePortraitFullscreenFrame({
              progress: pExit,
              viewport: vp,
              aspectRatio: aspectRatioRef.current || 16 / 9,
              topBarBottom: topBar,
            });
            const expRect = ytBaseRectRef.current || {
              x: 0,
              y: topBar,
              width: vp.width,
              height: Math.round(vp.width / (aspectRatioRef.current || 16 / 9)),
            };
            ytCinemaBackdropRef.current?.({
              backdropOpacity: Math.round(Math.pow(pExit, 0.55) * 1000) / 1000,
              sheetTranslateY: pf.sheetTranslateY,
              sheetScale: pf.sheetScale,
              sheetOpacity: pf.sheetOpacity,
              sheetPointerEvents: 'none',
              topCurtainOffset: pf.topCurtainOffset,
              topPx: Math.round(expRect.y + expRect.height),
              portraitProgress: pExit,
            });
          }
        },
        () => {
          const fsDrag = fsExitDragRef.current;
          fsExitDragRef.current = null;
          isDraggingRef.current = false;
          if (!fsDrag) return;
          if (!fsDrag.active) {
            if (performance.now() - startTime < 360) {
              handleVideoZoneTap(startX);
            }
            return;
          }

          if (fsDrag.dy > 58 || fsDrag.vy > 0.32) {
            const liveRect = videoWrapRef.current?.getBoundingClientRect();
            const pExit = clamp01(1 - fsDrag.dy / 560);
            exitPureFullscreen({
              springToDocked: ytModeRef.current,
              fromRect:
                liveRect && liveRect.width > 20 && liveRect.height > 20
                  ? {
                      x: liveRect.left,
                      y: liveRect.top,
                      width: liveRect.width,
                      height: liveRect.height,
                    }
                  : undefined,
              fromProgress: pExit,
            });
          } else {
            const wrap = videoWrapRef.current;
            if (wrap) {
              wrap.style.transition = 'transform 200ms cubic-bezier(0.16, 1, 0.3, 1)';
              wrap.style.transform = 'translate3d(0, 0, 0)';
              window.setTimeout(() => {
                if (videoWrapRef.current) {
                  videoWrapRef.current.style.transition = '';
                  videoWrapRef.current.style.transform = '';
                  videoWrapRef.current.style.willChange = 'auto';
                }
                if (cardRef.current) {
                  cardRef.current.style.backgroundColor = '';
                }
              }, 210);
            } else if (cardRef.current) {
              cardRef.current.style.backgroundColor = '';
            }
            if (ytModeRef.current) {
              const base = ytBaseRectRef.current;
              ytCinemaBackdropRef.current?.({
                backdropOpacity: 1,
                sheetTranslateY: 56,
                sheetScale: 0.94,
                sheetOpacity: 0,
                sheetPointerEvents: 'none',
                topCurtainOffset: -resolveYoutubeTopOffset(),
                topPx: base ? Math.round(base.y + base.height) : resolveYoutubeTopOffset() + 240,
                portraitProgress: 1,
              });
            }
          }
          window.setTimeout(() => {
            ytVideoSuppressClickRef.current = false;
          }, 90);
        }
      );
      return;
    }

    // 2. MINI floating free drag (with soft rubber-band edges + elastic spring bounce)
    if (isFloating) {
      const startRect =
        pipRectRef.current ||
        getDefaultPipRect(
          getViewportSize(),
          aspectRatioRef.current,
          loadPreferredPipWidth(),
          getHeaderHeight()
        );
      dragStateRef.current = {
        pointerId,
        startX,
        startY,
        lastX: startX,
        lastY: startY,
        lastTime: startTime,
        vx: 0,
        vy: 0,
        startTime,
        moved: false,
        source: 'video',
        startRect,
      };
      if (ytModeRef.current && !ytBaseRectRef.current) {
        applyYoutubeBaseLayout();
      }
      if (cardRef.current) {
        cardRef.current.style.willChange = 'transform';
      }
      attachWindowDrag(
        pointerId,
        (ev) => {
          const drag = dragStateRef.current;
          if (!drag) return;
          const now = performance.now();
          const dt = Math.max(4, now - drag.lastTime);
          const vx = ((ev.clientX - drag.lastX) / dt) * 1000;
          const vy = ((ev.clientY - drag.lastY) / dt) * 1000;
          drag.vx = drag.vx * 0.4 + vx * 0.6;
          drag.vy = drag.vy * 0.4 + vy * 0.6;
          drag.lastX = ev.clientX;
          drag.lastY = ev.clientY;
          drag.lastTime = now;
          if (!drag.moved && Math.hypot(ev.clientX - drag.startX, ev.clientY - drag.startY) >= 6) {
            drag.moved = true;
            isDraggingRef.current = true;
            ytVideoSuppressClickRef.current = true;
            hideControlsNow();
          }
          if (!drag.moved) return;
          // Allow free docking near ANY screen edge (top/bottom/left/right) with rubber-band resistance past edges
          const banded = applyRubberBandRect(
            {
              x: drag.startRect.x + (ev.clientX - drag.startX),
              y: drag.startRect.y + (ev.clientY - drag.startY),
              width: drag.startRect.width,
            },
            getViewportSize(),
            aspectRatioRef.current,
            0,
            8
          );
          applyFloatingRect(banded);
          if (ytModeRef.current) {
            ytCustomMiniRectRef.current = banded;
          }
        },
        () => {
          const drag = dragStateRef.current;
          dragStateRef.current = null;
          isDraggingRef.current = false;
          if (!drag) return;
          const elapsed = performance.now() - drag.startTime;
          if (!drag.moved && elapsed < 360) {
            if (cardRef.current) {
              cardRef.current.style.willChange = 'auto';
            }
            const now = performance.now();
            ytVideoSuppressClickRef.current = true;
            window.setTimeout(() => {
              ytVideoSuppressClickRef.current = false;
            }, 380);
            if (youtubeMode && isFloating && now - lastTapTimeRef.current < 300) {
              lastTapTimeRef.current = 0;
              clearPendingTapTimers();
              hideControlsNow();
              animateYoutubeTo(0);
              return;
            }
            lastTapTimeRef.current = now;
            if (youtubeMode && isFloating) {
              // Brief disambiguation so double-tap expand never flashes mini controls on tap 1
              clearPendingTapTimers();
              miniTapTimerRef.current = window.setTimeout(() => {
                miniTapTimerRef.current = null;
                toggleControlsVisibility();
              }, 230);
            } else {
              toggleControlsVisibility();
            }
            return;
          }
          if (pipRectRef.current) {
            launchMiniPipSpring(pipRectRef.current, drag.vx, drag.vy);
          } else if (cardRef.current) {
            cardRef.current.style.willChange = 'auto';
          }
          window.setTimeout(() => {
            ytVideoSuppressClickRef.current = false;
          }, 120);
        }
      );
      return;
    }

    // 3. TOP-DOCKED YouTube mode pull-down -> right-edge proportional GPU shrink to bottom-right mini
    if (!youtubeMode) return;
    ytDragRef.current = {
      pointerId,
      startX,
      startY,
      lastY: startY,
      lastTime: startTime,
      vy: 0,
      active: false,
      source: 'video',
      startProgress: ytProgressRef.current,
    };
    if (!ytBaseRectRef.current) {
      applyYoutubeBaseLayout();
    }
    attachWindowDrag(
      pointerId,
      (ev) => {
        const ytDrag = ytDragRef.current;
        if (!ytDrag) return;
        const dx = ev.clientX - ytDrag.startX;
        const dy = ev.clientY - ytDrag.startY;
        if (!ytDrag.active) {
          if (dy > 6 && Math.abs(dy) >= Math.abs(dx) * 0.95) {
            ytDrag.active = true;
            isDraggingRef.current = true;
            ytVideoSuppressClickRef.current = true;
            hideControlsNow();
            if (cardRef.current) {
              cardRef.current.style.willChange = 'transform';
            }
          } else {
            return;
          }
        }
        const viewport = getViewportSize();
        const topBarBottom = resolveYoutubeTopOffset();
        const ar = aspectRatioRef.current || 16 / 9;
        const expFrame = getYoutubeExpandedRect({
          viewport,
          aspectRatio: ar,
          topBarBottom,
          headerHeight: 0,
        });
        const miniEnd = computeYoutubeTransitionFrame({
          progress: 1,
          viewport,
          aspectRatio: ar,
          topBarBottom,
          expandedHeaderHeight: 0,
          miniHeaderHeight: 0,
          preferredMiniWidth: null,
        });
        const dragRange = Math.max(220, miniEnd.y - expFrame.y);
        const now = performance.now();
        const dt = Math.max(4, now - ytDrag.lastTime);
        const instVy = (ev.clientY - ytDrag.lastY) / dt;
        ytDrag.vy = ytDrag.vy * 0.45 + instVy * 0.55;
        ytDrag.lastY = ev.clientY;
        ytDrag.lastTime = now;
        applyYoutubeFrame(clamp01(ytDrag.startProgress + dy / dragRange));
      },
      () => {
        const ytDrag = ytDragRef.current;
        ytDragRef.current = null;
        isDraggingRef.current = false;
        if (!ytDrag) return;
        if (!ytDrag.active) {
          if (performance.now() - startTime < 360) {
            handleVideoZoneTap(startX);
          }
          return;
        }
        const viewport = getViewportSize();
        const frame = computeYoutubeTransitionFrame({
          progress: ytProgressRef.current,
          viewport,
          aspectRatio: aspectRatioRef.current || 16 / 9,
          topBarBottom: resolveYoutubeTopOffset(),
          expandedHeaderHeight: 0,
          miniHeaderHeight: 0,
          preferredMiniWidth: null,
          customMiniRect: ytCustomMiniRectRef.current,
        });
        const shouldMinimize = hasPlayerCrossedScreenCenter(
          frame.y,
          frame.videoHeight,
          viewport.height
        );
        animateYoutubeTo(shouldMinimize ? 1 : 0);
        window.setTimeout(() => {
          ytVideoSuppressClickRef.current = false;
        }, 120);
      }
    );
  }

  // Two-finger pinch zoom inside floating mini video area (aspect-ratio locked, 1:1 pixel synced)
  function handleVideoTouchStart(e: React.TouchEvent<HTMLDivElement>) {
    if (!isFloating || e.touches.length !== 2) return;
    // Cancel any active single-finger drag so pinch zoom owns the frame exclusively
    detachWindowDragRef.current?.();
    dragStateRef.current = null;
    isDraggingRef.current = false;
    ytVideoSuppressClickRef.current = true;
    stopMotionLoops();
    const curRect =
      pipRectRef.current ||
      ytCustomMiniRectRef.current ||
      getDefaultPipRect(
        getViewportSize(),
        aspectRatioRef.current,
        loadPreferredPipWidth(),
        getHeaderHeight()
      );
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    const dist = Math.hypot(dx, dy);
    if (dist > 10) {
      pinchStateRef.current = { startDist: dist, startRect: curRect };
      applyMiniPixelRect(curRect);
    }
  }

  function handleVideoTouchMove(e: React.TouchEvent<HTMLDivElement>) {
    const pinch = pinchStateRef.current;
    if (!isFloating || !pinch || e.touches.length !== 2) return;
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    const dist = Math.hypot(dx, dy);
    if (dist <= 10) return;
    const ar = aspectRatioRef.current || 16 / 9;
    const scale = dist / pinch.startDist;
    const targetWidth = pinch.startRect.width * scale;
    const startHeight = pinch.startRect.width / ar;
    const centerX = pinch.startRect.x + pinch.startRect.width / 2;
    const centerY = pinch.startRect.y + startHeight / 2;
    const next = clampPipRect(
      {
        x: centerX - targetWidth / 2,
        y: centerY - targetWidth / ar / 2,
        width: targetWidth,
      },
      getViewportSize(),
      ar,
      0
    );
    applyMiniPixelRect(next);
    setResizeIndicator(`${next.width}px${ratioLabel ? ` · ${ratioLabel}` : ''}`);
  }

  function handleVideoTouchEnd(e: React.TouchEvent<HTMLDivElement>) {
    if (!pinchStateRef.current || e.touches.length >= 2) return;
    pinchStateRef.current = null;
    if (pipRectRef.current) {
      savePreferredPipWidth(pipRectRef.current.width);
    }
    setResizeIndicator(null);
    window.setTimeout(() => {
      ytVideoSuppressClickRef.current = false;
    }, 220);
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
            ? `fixed inset-0 z-[90] h-full w-full ${
                youtubeMode ? 'bg-transparent' : 'bg-black'
              } text-white flex flex-col overflow-hidden focus:outline-none border-0 touch-none`
            : youtubeMode
              ? `fixed top-0 left-0 z-50 bg-black text-white overflow-hidden border-0 focus:outline-none touch-none ${
                  isFloating ? 'shadow-[0_12px_32px_rgba(0,0,0,0.45)]' : ''
                } ${ytEntering ? 'animate-sf-yt-dock-enter' : ''}`
              : isFloating
                ? 'fixed z-50 rounded-xl border-0 bg-black text-white overflow-hidden shadow-[0_12px_32px_rgba(0,0,0,0.45)] focus:outline-none touch-none'
                : 'rounded-xl border-0 bg-black text-white overflow-hidden focus:outline-none'
        }
      >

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
          <div
            className={`${
              youtubeMode || isFullscreen ? 'h-full w-full overflow-y-auto' : 'w-full'
            } p-3 sm:p-4 flex items-start gap-2.5 text-xs text-amber-200 bg-slate-900/95`}
          >
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-2 min-w-0 flex-1">
              <div className="flex items-start justify-between gap-2">
                <div className="font-medium leading-snug">{errorMsg}</div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="关闭播放器"
                  title="关闭播放器"
                  className="shrink-0 -mt-1 -mr-1 h-7 w-7 inline-flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 active:bg-white/25 text-slate-200 transition-colors"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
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
                    className="w-full min-w-0 overflow-x-auto overscroll-x-contain whitespace-nowrap rounded border border-white/10 bg-slate-950/70 px-2 py-1 font-mono text-[10.5px] text-slate-300 select-all"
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
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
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
                {onReSniff && (
                  <button
                    type="button"
                    onClick={onReSniff}
                    className="inline-flex items-center gap-1 rounded bg-indigo-600 hover:bg-indigo-700 px-2.5 py-1 text-[11px] font-medium text-white"
                  >
                    <RotateCw className="h-3 w-3" />
                    重新抓流
                  </button>
                )}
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
            onPointerDown={
              isFullscreen
                ? (e) => {
                    if (e.target === e.currentTarget) {
                      handleVideoPointerDown(e);
                    }
                  }
                : undefined
            }
            className={
              isFullscreen
                ? 'relative flex-1 min-h-0 w-full bg-transparent flex items-center justify-center overflow-hidden touch-none'
                : youtubeMode
                  ? 'w-full h-full touch-none'
                  : 'w-full'
            }
          >
            <div
              ref={videoWrapRef}
              onPointerDown={handleVideoPointerDown}
              onTouchStart={handleVideoTouchStart}
              onTouchMove={handleVideoTouchMove}
              onTouchEnd={handleVideoTouchEnd}
              onTouchCancel={handleVideoTouchEnd}
              className={
                isFullscreen
                  ? 'relative bg-black shrink-0 overflow-hidden touch-none select-none'
                  : youtubeMode
                    ? `relative w-full h-full bg-black overflow-hidden select-none touch-none ${
                        isFloating ? 'cursor-grab active:cursor-grabbing' : ''
                      }`
                    : `relative w-full aspect-video bg-black overflow-hidden select-none touch-none ${
                        isFloating ? 'cursor-grab active:cursor-grabbing' : ''
                      }`
              }
              onClick={() => {
                if (ytVideoSuppressClickRef.current) return;
                toggleControlsVisibility();
              }}
            >
            {!useSingleNativeEngine ? (
              <video
                ref={videoRef}
                playsInline
                crossOrigin={src.startsWith('/api/media-proxy') ? 'anonymous' : undefined}
                className="w-full h-full object-contain pointer-events-none"
              />
            ) : (
              <div
                data-testid="native-dock-slot"
                className="w-full h-full bg-black flex items-center justify-center"
              >
                {status === 'loading' && !isPhoneOverlayActive && (
                  <div className="flex flex-col items-center gap-2 text-white/75">
                    <Loader2 className="h-6 w-6 text-white/90 animate-spin" />
                  </div>
                )}
              </div>
            )}

            {/* Loading spinner for Web <video> */}
            {!useSingleNativeEngine && status === 'loading' && !errorMsg && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center z-10">
                <Loader2 className="h-7 w-7 text-white/85 animate-spin drop-shadow-[0_1px_6px_rgba(0,0,0,0.65)]" />
              </div>
            )}

            {/* Persistent bright-white mini floating corner controls (hidden during transition so icons never jump) */}
            {isFloating && !isYtTransitioning && !isFullscreen && !errorMsg && !isPhoneOverlayActive && !isSystemPip && (
              <div
                data-testid="mini-persistent-controls"
                className="pointer-events-none absolute inset-x-0 top-0 z-30 flex items-center justify-between p-1.5"
              >
                <button
                  type="button"
                  data-testid="mini-play-pause-btn"
                  data-no-yt-drag="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleTogglePlayPause();
                  }}
                  aria-label={isPlaying ? '暂停播放' : '继续播放'}
                  title={isPlaying ? '暂停' : '播放'}
                  className="pointer-events-auto h-9 w-9 inline-flex items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/65 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
                >
                  {isPlaying ? (
                    <Pause className="h-5 w-5" />
                  ) : (
                    <Play className="h-5 w-5 ml-0.5" />
                  )}
                </button>
                <button
                  type="button"
                  data-testid="mini-close-btn"
                  data-no-yt-drag="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose();
                  }}
                  aria-label="关闭视频"
                  title="关闭视频"
                  className="pointer-events-auto h-9 w-9 inline-flex items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/65 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            )}

            {/* Left / Right double-tap & button +-10s seek visual feedback */}
            {seekFeedback && !isFloating && !errorMsg && (
              <div
                data-testid="seek-step-feedback"
                className={`pointer-events-none absolute inset-y-0 z-[25] w-[38%] flex items-center justify-center ${
                  seekFeedback.side === 'left'
                    ? 'left-0 rounded-r-full bg-gradient-to-r from-black/45 to-transparent'
                    : 'right-0 rounded-l-full bg-gradient-to-l from-black/45 to-transparent'
                }`}
              >
                <div
                  key={seekFeedback.pulseId}
                  className="animate-sf-seek-pop flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-2xl bg-black/55 text-white drop-shadow-[0_2px_8px_rgba(0,0,0,0.75)]"
                >
                  {seekFeedback.side === 'left' ? (
                    <Rewind className="h-4.5 w-4.5" />
                  ) : (
                    <FastForward className="h-4.5 w-4.5" />
                  )}
                  <span className="text-[15px] font-bold font-mono tabular-nums tracking-tight">
                    {seekFeedback.totalDelta > 0
                      ? `+${seekFeedback.totalDelta}s`
                      : `${seekFeedback.totalDelta}s`}
                  </span>
                </div>
              </div>
            )}

            {/* Auto-hiding bright-white minimalist overlay controls (hidden cleanly with zero transition during resize) */}
            {!errorMsg && !isPhoneOverlayActive && !isSystemPip && (
              <div
                aria-hidden={!controlsVisible || isYtTransitioning}
                data-testid="player-overlay-controls"
                onClick={(e) => {
                  if (ytVideoSuppressClickRef.current) return;
                  if (e.target === e.currentTarget) {
                    toggleControlsVisibility();
                  }
                }}
                className={`absolute inset-0 z-20 flex flex-col justify-between touch-none ${
                  isYtTransitioning
                    ? 'opacity-0 pointer-events-none transition-none'
                    : controlsVisible
                      ? 'transition-opacity duration-200 ease-out opacity-100 pointer-events-auto bg-gradient-to-b from-black/45 via-transparent to-black/55'
                      : 'transition-opacity duration-200 ease-out opacity-0 pointer-events-none'
                }`}
              >
                {/* Top edge minimalist bright-white icons (hidden in mini mode where persistent corners live) */}
                {isFloating ? (
                  <div className="h-10" />
                ) : (
                <div className="flex items-center justify-between gap-2 px-2.5 pt-2">
                  <div className="flex items-center gap-1">
                    {isFullscreen ? (
                      <button
                        type="button"
                        data-testid="preview-fullscreen-exit-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          exitPureFullscreen({ springToDocked: ytModeRef.current });
                        }}
                        aria-label="退出全屏"
                        title="退出全屏"
                        className="h-8 w-8 inline-flex items-center justify-center rounded-full text-white/95 hover:bg-white/15 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
                      >
                        <Minimize2 className="h-4.5 w-4.5" />
                      </button>
                    ) : youtubeMode ? (
                      <button
                        type="button"
                        data-testid="yt-minimize-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          hideControlsNow();
                          animateYoutubeTo(1);
                        }}
                        aria-label="收起为右下角小窗"
                        title="收起为右下角小窗"
                        className="h-8 w-8 inline-flex items-center justify-center rounded-full text-white/95 hover:bg-white/15 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
                      >
                        <ChevronDown className="h-5 w-5" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        data-testid="preview-pip-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          hideControlsNow();
                          handleToggleFloatingPip();
                        }}
                        aria-label="应用内悬浮"
                        title="应用内悬浮"
                        className="h-8 w-8 inline-flex items-center justify-center rounded-full text-white/95 hover:bg-white/15 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
                      >
                        <ChevronDown className="h-5 w-5" />
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      data-testid="preview-subtitle-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        revealControlsBriefly();
                        if (!subtitleEnabled) {
                          setSubtitleEnabled(true);
                          setShowSubtitlePanel(true);
                        } else {
                          setShowSubtitlePanel((v) => !v);
                        }
                      }}
                      aria-label="实时翻译设置"
                      title={subtitleEnabled ? '打开实时翻译设置' : '开启实时翻译'}
                      className={`h-8 w-8 inline-flex items-center justify-center rounded-full active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)] ${
                        subtitleEnabled
                          ? 'text-emerald-300 bg-white/15'
                          : 'text-white/95 hover:bg-white/15'
                      }`}
                    >
                      <Captions className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      data-testid="preview-mute-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        revealControlsBriefly();
                        handleToggleMute();
                      }}
                      aria-label={isMuted ? '取消静音' : '静音'}
                      title={isMuted ? '取消静音' : '静音'}
                      className={`h-8 w-8 inline-flex items-center justify-center rounded-full active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)] ${
                        isMuted
                          ? 'text-amber-200 bg-white/15'
                          : 'text-white/95 hover:bg-white/15'
                      }`}
                    >
                      {isMuted ? (
                        <VolumeX className="h-4 w-4" />
                      ) : (
                        <Volume2 className="h-4 w-4" />
                      )}
                    </button>
                    {!isFullscreen && canLaunchPhoneOverlay && (
                      <button
                        type="button"
                        data-testid="preview-phone-overlay-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleTogglePhoneOverlay();
                        }}
                        aria-label="置顶悬浮"
                        title="置顶悬浮"
                        className="h-8 w-8 inline-flex items-center justify-center rounded-full text-white/95 hover:bg-white/15 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
                      >
                        {phoneOverlayStarting ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Layers className="h-4 w-4" />
                        )}
                      </button>
                    )}
                    {!isFullscreen && !canLaunchPhoneOverlay && systemPipSupported && status === 'ready' && (
                      <button
                        type="button"
                        data-testid="preview-system-pip-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggleSystemPip();
                        }}
                        aria-label="桌面小窗"
                        title="桌面小窗"
                        className="h-8 w-8 inline-flex items-center justify-center rounded-full text-white/95 hover:bg-white/15 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
                      >
                        <AppWindow className="h-4 w-4" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onClose();
                      }}
                      aria-label="关闭视频"
                      title="关闭视频"
                      className="h-8 w-8 inline-flex items-center justify-center rounded-full text-white/95 hover:bg-white/15 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                </div>
                )}

                {/* Center translucent bright-white Rewind (-10s) / Play-Pause / FastForward (+10s), matching style & size */}
                {!isFloating && (
                  <div className="flex items-center justify-center gap-7 sm:gap-9 pointer-events-none">
                    <button
                      type="button"
                      data-testid="preview-rewind-10s-btn"
                      data-no-yt-drag="true"
                      aria-label="快退 10 秒"
                      title="快退 10 秒"
                      onClick={(e) => {
                        e.stopPropagation();
                        queueStepSeek(-10);
                        revealControlsBriefly();
                      }}
                      className="pointer-events-auto h-12 w-12 inline-flex items-center justify-center rounded-full bg-black/45 text-white/95 hover:bg-black/60 active:scale-95 transition-transform"
                    >
                      <Rewind className="h-5.5 w-5.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={isPlaying ? '暂停' : '播放'}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleTogglePlayPause();
                        revealControlsBriefly();
                      }}
                      className="pointer-events-auto h-12 w-12 inline-flex items-center justify-center rounded-full bg-black/45 text-white/95 hover:bg-black/60 active:scale-95 transition-transform"
                    >
                      {isPlaying ? (
                        <Pause className="h-5.5 w-5.5" />
                      ) : (
                        <Play className="h-5.5 w-5.5 ml-0.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      data-testid="preview-forward-10s-btn"
                      data-no-yt-drag="true"
                      aria-label="快进 10 秒"
                      title="快进 10 秒"
                      onClick={(e) => {
                        e.stopPropagation();
                        queueStepSeek(10);
                        revealControlsBriefly();
                      }}
                      className="pointer-events-auto h-12 w-12 inline-flex items-center justify-center rounded-full bg-black/45 text-white/95 hover:bg-black/60 active:scale-95 transition-transform"
                    >
                      <FastForward className="h-5.5 w-5.5" />
                    </button>
                  </div>
                )}

                {/* Bottom edge: scrub bar + time + fullscreen icon in docked/fullscreen; compact Expand + Mute in mini */}
                <div className="px-2.5 pb-2 space-y-1">
                  {isFloating ? (
                    <div className="flex items-center justify-between gap-2" data-no-yt-drag="true">
                      <button
                        type="button"
                        data-testid="yt-expand-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          hideControlsNow();
                          if (youtubeMode) animateYoutubeTo(0);
                          else handleToggleFloatingPip();
                        }}
                        aria-label="展开播放器"
                        title="展开播放器"
                        className="h-8 w-8 inline-flex items-center justify-center rounded-full bg-black/45 text-white hover:bg-black/65 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
                      >
                        <Maximize2 className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        data-testid="preview-mute-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          revealControlsBriefly();
                          handleToggleMute();
                        }}
                        aria-label={isMuted ? '取消静音' : '静音'}
                        title={isMuted ? '取消静音' : '静音'}
                        className={`h-8 w-8 inline-flex items-center justify-center rounded-full bg-black/45 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)] ${
                          isMuted ? 'text-amber-200' : 'text-white hover:bg-black/65'
                        }`}
                      >
                        {isMuted ? (
                          <VolumeX className="h-4 w-4" />
                        ) : (
                          <Volume2 className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  ) : (() => {
                    const curSec = useSingleNativeEngine ? nativePosMs / 1000 : webPosSec;
                    const durSec = useSingleNativeEngine ? nativeDurMs / 1000 : webDurSec;
                    const isLiveStream = !useSingleNativeEngine && webIsLive && durSec <= 0;
                    const safeMax = Math.max(1, durSec);
                    const safeCur = Math.min(safeMax, Math.max(0, curSec));
                    const canScrub = durSec > 0;
                    return (
                      <div className="flex items-center gap-2" data-no-yt-drag="true">
                        <span
                          className={`text-[10.5px] font-mono tabular-nums text-white/95 drop-shadow-[0_1px_3px_rgba(0,0,0,0.9)] shrink-0 ${
                            nativeSeeking ? 'font-semibold' : ''
                          }`}
                        >
                          {formatDurationMs(safeCur * 1000)}
                        </span>
                        <input
                          type="range"
                          min={0}
                          max={Math.round(safeMax * 1000)}
                          value={canScrub ? Math.round(safeCur * 1000) : 0}
                          disabled={!canScrub}
                          aria-label="播放进度"
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            if (!canScrub) return;
                            if (controlsHideTimerRef.current !== null) {
                              window.clearTimeout(controlsHideTimerRef.current);
                              controlsHideTimerRef.current = null;
                            }
                            if (useSingleNativeEngine) {
                              nativeSeekingRef.current = true;
                              setNativeSeeking(true);
                            } else {
                              webSeekingRef.current = true;
                            }
                          }}
                          onTouchStart={(e) => {
                            e.stopPropagation();
                            if (!canScrub) return;
                            if (controlsHideTimerRef.current !== null) {
                              window.clearTimeout(controlsHideTimerRef.current);
                              controlsHideTimerRef.current = null;
                            }
                            if (useSingleNativeEngine) {
                              nativeSeekingRef.current = true;
                              setNativeSeeking(true);
                            } else {
                              webSeekingRef.current = true;
                            }
                          }}
                          onChange={(e) => {
                            e.stopPropagation();
                            if (!canScrub) return;
                            const nextMs = Number(e.target.value);
                            if (useSingleNativeEngine) {
                              setNativePosMs(nextMs);
                              lastPlayedPosMsRef.current = nextMs;
                            } else {
                              const nextSec = nextMs / 1000;
                              setWebPosSec(nextSec);
                              if (videoRef.current && !webSeekingRef.current) {
                                try {
                                  videoRef.current.currentTime = nextSec;
                                } catch {
                                  // ignore
                                }
                              }
                            }
                          }}
                          onPointerUp={(e) => {
                            e.stopPropagation();
                            if (!canScrub) return;
                            const nextMs = Number((e.target as HTMLInputElement).value);
                            if (useSingleNativeEngine) {
                              nativeSeekingRef.current = false;
                              setNativeSeeking(false);
                              lastPlayedPosMsRef.current = nextMs;
                              void controlNativeFloatingPip('seek', nextMs);
                            } else {
                              webSeekingRef.current = false;
                              if (videoRef.current) {
                                try {
                                  videoRef.current.currentTime = nextMs / 1000;
                                } catch {
                                  // ignore
                                }
                              }
                            }
                            revealControlsBriefly();
                          }}
                          onTouchEnd={(e) => {
                            e.stopPropagation();
                            if (!canScrub) return;
                            const nextMs = Number((e.target as HTMLInputElement).value);
                            if (useSingleNativeEngine) {
                              nativeSeekingRef.current = false;
                              setNativeSeeking(false);
                              lastPlayedPosMsRef.current = nextMs;
                              void controlNativeFloatingPip('seek', nextMs);
                            } else {
                              webSeekingRef.current = false;
                              if (videoRef.current) {
                                try {
                                  videoRef.current.currentTime = nextMs / 1000;
                                } catch {
                                  // ignore
                                }
                              }
                            }
                            revealControlsBriefly();
                          }}
                          onPointerCancel={() => {
                            nativeSeekingRef.current = false;
                            webSeekingRef.current = false;
                            setNativeSeeking(false);
                          }}
                          className={`flex-1 h-1 accent-white touch-none ${
                            canScrub ? 'cursor-pointer' : 'cursor-default opacity-50'
                          }`}
                        />
                        <span className="text-[10.5px] font-mono tabular-nums text-white/80 drop-shadow-[0_1px_3px_rgba(0,0,0,0.9)] shrink-0">
                          {durSec > 0 ? formatDurationMs(durSec * 1000) : isLiveStream ? '直播' : '--:--'}
                        </span>

                        {/* Fullscreen icon shown INSIDE bottom-right corner ONLY when top-docked (enters sensor-landscape fullscreen) */}
                        {!isFullscreen && (
                          <button
                            type="button"
                            data-testid="preview-fullscreen-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              enterPureFullscreen('landscape_fs');
                            }}
                            aria-label="进入横屏全屏"
                            title="横屏全屏播放（支持重力感应切换横屏方向）"
                            className="ml-0.5 h-8 w-8 inline-flex items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/25 active:scale-95 transition-all drop-shadow-[0_1px_4px_rgba(0,0,0,0.9)] shrink-0"
                          >
                            <Maximize2 className="h-4.5 w-4.5" />
                          </button>
                        )}

                        {/* Orientation lock toggle shown only in fullscreen */}
                        {isFullscreen && (
                          <button
                            type="button"
                            data-testid="preview-orientation-lock-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              revealControlsBriefly();
                              handleCycleOrientationMode();
                            }}
                            aria-label="切换屏幕方向锁定"
                            title="切换方向：自动 / 横屏 / 竖屏"
                            className="ml-0.5 h-7 px-2 inline-flex items-center gap-1 rounded-full bg-white/15 text-white text-[10px] font-medium hover:bg-white/25 active:scale-95 transition-all shrink-0"
                          >
                            {orientationMode === 'auto' ? (
                              <Unlock className="h-3 w-3" />
                            ) : (
                              <Lock className="h-3 w-3" />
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
                      </div>
                    );
                  })()}
                </div>
              </div>
            )}

            {/* Whisper-thin always-on progress line along bottom edge when overlay controls are hidden */}
            {!controlsVisible && !isFullscreen && !errorMsg && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-white/20 z-10">
                <div
                  ref={miniProgressBarRef}
                  className="h-full w-full bg-white/90 origin-left"
                  style={{ transform: 'scaleX(0)' }}
                />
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
                    isFloating ? 'bottom-3' : controlsVisible ? 'bottom-12' : 'bottom-4'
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

            {/* Warmup stays completely invisible over the borderless video; only the Layers button shows a crisp subtle ring */}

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

            {/* Live width & locked ratio readout during pinch zoom */}
            {resizeIndicator && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center z-30">
                <span className="rounded-md bg-black/75 px-2 py-1 text-[11px] font-mono text-white shadow-lg">
                  {resizeIndicator}
                </span>
              </div>
            )}
            </div>
          </div>
        )}

      </div>

      {/* Floating Real-Time Translation Settings Panel (portaled above player so never clipped by borderless cardRef; closable after setup) */}
      {showSubtitlePanel && !errorMsg && typeof document !== 'undefined' && (() => {
          const isNativeSubtitle =
            useSingleNativeEngine || isPhoneOverlayActive || isNativeSubtitleTranscribeAvailable();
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

          return createPortal(
            <div
              data-testid="live-subtitle-overlay-root"
              className="fixed inset-0 z-[110] flex items-start justify-center px-3 pt-14 sm:pt-16 pb-6"
              onClick={() => setShowSubtitlePanel(false)}
            >
              <div className="absolute inset-0 bg-black/45" />
              <div
                data-testid="live-subtitle-toolbar"
                onClick={(e) => e.stopPropagation()}
                className="relative w-full max-w-lg max-h-[76vh] overflow-y-auto overscroll-contain rounded-2xl bg-slate-900/95 backdrop-blur-md border border-white/15 shadow-2xl px-3 py-2.5 space-y-2 select-none text-white"
              >
                {/* Overlay Header: title + translation ON/OFF switch + close button */}
                <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-white/10">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Captions className="h-4 w-4 text-emerald-300 shrink-0" />
                    <span className="text-xs font-semibold text-white truncate">实时双语翻译</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      data-testid="subtitle-master-toggle-btn"
                      onClick={() => handleToggleSubtitle()}
                      className={`px-2 py-0.5 rounded-md border text-[11px] font-medium transition-colors ${
                        subtitleEnabled
                          ? 'bg-emerald-500/20 border-emerald-400/45 text-emerald-200 hover:bg-emerald-500/30'
                          : 'bg-slate-800 border-white/15 text-slate-300 hover:text-white'
                      }`}
                    >
                      {subtitleEnabled ? '翻译已开启' : '翻译已关闭'}
                    </button>
                    <button
                      type="button"
                      data-testid="subtitle-panel-close-btn"
                      onClick={() => setShowSubtitlePanel(false)}
                      aria-label="关闭翻译设置界面"
                      title="关闭设置界面"
                      className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-md bg-white/10 hover:bg-white/20 text-[11px] font-medium text-white transition-colors"
                    >
                      <X className="h-3.5 w-3.5" />
                      <span>关闭</span>
                    </button>
                  </div>
                </div>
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
            </div>,
            document.body
          );
        })()}
    </>
  );
});

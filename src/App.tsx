import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { TopBar, type WorkspaceTab } from './components/TopBar';
import { RepoSwitcherBar } from './components/RepoSwitcherBar';
import {
  ExtractorWorkbench,
  type WorkbenchSeriesController,
} from './components/ExtractorWorkbench';
import {
  formatEpisodeBadgeLabel,
  normalizeComparableEpisodeUrl,
} from './lib/seriesTemplate';
import type { SeriesCatalog, SeriesEpisodeItem } from './types/cloudstream';
import { SiteMemoryView } from './components/SiteMemoryView';
import { RepoStudio } from './components/RepoStudio';
import { AndroidImportGuide } from './components/AndroidImportGuide';
import { UpdatePromptModal } from './components/UpdatePromptModal';
import { BackupRestoreModal } from './components/BackupRestoreModal';
import { ProxySettingsModal } from './components/ProxySettingsModal';
import { HistoryBottomSheet } from './components/HistoryBottomSheet';
import { VideoTitleInfoCard } from './components/VideoTitleInfoCard';
import {
  WatchHistoryView,
  type WatchHistoryResumeStatus,
} from './components/WatchHistoryView';
import {
  PlaybackPreviewPlayer,
  type PlaybackPreviewPlayerHandle,
  type YoutubeCinemaBackdropStyle,
} from './components/PlaybackPreviewPlayer';
import { getTopBarBottomOffset } from './lib/pipGeometry';
import {
  BUILD_APP_VERSION,
  BUILD_APP_VERSION_CODE,
  checkGitHubAppUpdate,
  getCurrentAppVersion,
  loadAutoUpdateCheckEnabled,
  loadSavedUpdateRepo,
  loadSkippedUpdateTag,
  saveAutoUpdateCheckEnabled,
  saveSkippedUpdateTag,
  saveUpdateRepo,
  type AppUpdateCheckResult,
  type AppVersionInfo,
} from './lib/appUpdater';
import {
  buildPluginsJson,
  buildRepoJson,
  buildSourcesJson,
  validateCloudStreamRepo,
} from './lib/cloudstream';
import { downloadRepositoryZip, downloadTextFile } from './lib/exporter';
import {
  applyFullBackupRestore,
  buildFullBackupFilename,
  buildFullBackupPayload,
  getNonEmptyWorkspaces,
  parseUnifiedBackupFile,
  serializeFullBackup,
  type ParsedUnifiedBackup,
  type UnifiedRestoreMode,
} from './lib/fullBackup';
import { applyCloudSyncPull, type GitHubCloudPullResult } from './lib/githubCloudSync';
import type { RepoImportMode } from './lib/repoImporter';
import {
  clearEphemeralHostSession,
  configureNativeProxy,
  getEphemeralHostSession,
  isNativeAutoChallengeAvailable,
  isNativeBrowserAvailable,
  isNativePlaybackSniffAvailable,
  openNativeBrowser,
  proxyAwareFetch,
  sniffNativePlayback,
  solveNativeChallenge,
} from './lib/nativeBrowser';
import {
  buildWatchHistoryExportFilename,
  buildWatchHistoryKey,
  extractPosterUrlFromHtml,
  formatHistoryTime,
  getResumeTargetPageUrl,
  loadTagColorMap,
  loadWatchHistory,
  mergeWatchHistoryItems,
  parseWatchHistoryImportText,
  removeWatchHistoryItem,
  saveTagColorMap,
  saveWatchHistory,
  serializeWatchHistoryExport,
  shouldAutoResumeViaSniff,
  updateWatchHistoryTags,
  updateWatchProgress,
  upsertWatchHistory,
  WATCH_HISTORY_EXPORT_FORMAT,
  deriveSeriesKey,
  type WatchHistoryItem,
  type WatchHistoryUpsertInput,
} from './lib/watchHistory';
import {
  hydrateSeriesCatalogMaps,
  persistSeriesCatalogEntry,
} from './lib/seriesCatalogCache';
import {
  clearAllCachedPosters,
  deleteCachedPoster,
  prefetchPosterForHistoryItem,
} from './lib/posterCache';
import { getNormalizedHost } from './lib/nativeBrowser';
import { isLikelyAdOrPreviewStreamUrl } from './lib/autoDecrypt';
import {
  collectDirectHostList,
  formatProxyEndpointLabel,
  isSiteProxyEnabled,
  loadProxyConfig,
  setActiveProxyConfig,
  type Socks5ProxyConfig,
} from './lib/proxyConfig';
import {
  findMatchingSiteMemory,
  hydrateSiteProfileFromMemory,
  isSitePlayableVerified,
  loadSiteMemoryRecords,
  normalizeSiteHost,
  removeSiteMemoryRecord,
  saveSiteMemoryRecords,
  syncSiteSearchStatusToMemory,
  syncWorkspaceSitesToMemory,
  upsertSiteMemoryRecord,
} from './lib/siteMemory';
import {
  createWorkspace,
  loadInitialWorkspaces,
  saveWorkspaces,
  transferSiteBetweenWorkspaces,
} from './lib/workspaces';
import type {
  ExtractedSiteProfile,
  GitHubSyncResult,
  HostedRepoResult,
  RepoConfig,
  RepoWorkspace,
  SiteMemoryRecord,
} from './types/cloudstream';

if (typeof globalThis !== 'undefined') {
  (globalThis as { __sfProxyFetch?: typeof fetch }).__sfProxyFetch = (input, init) => {
    const target =
      typeof input === 'string' || input instanceof URL
        ? input
        : input instanceof Request
          ? input.url
          : String(input);
    return proxyAwareFetch(target, init, true);
  };
}

export default function App() {
  const [initialState] = useState(() => loadInitialWorkspaces());
  const [workspaces, setWorkspaces] = useState<RepoWorkspace[]>(initialState.workspaces);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>(initialState.activeId);
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('extractor');
  const [selectedSiteId, setSelectedSiteId] = useState<string | null>(() => {
    const active =
      initialState.workspaces.find((w) => w.id === initialState.activeId) ||
      initialState.workspaces[0];
    if (!active) return null;
    try {
      const raw = localStorage.getItem('sf_selected_site_id_v1');
      if (raw) {
        const map = JSON.parse(raw) as Record<string, string>;
        const savedId = map?.[active.id];
        if (savedId && active.sites.some((s) => s.id === savedId)) {
          return savedId;
        }
      }
    } catch {
      // ignore storage errors
    }
    return active.sites[0]?.id || null;
  });
  const [isExporting, setIsExporting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [siteMemoryRecords, setSiteMemoryRecords] = useState<SiteMemoryRecord[]>(() =>
    loadSiteMemoryRecords()
  );
  const [pendingAutoRun, setPendingAutoRun] = useState<{
    url: string;
    query?: string;
    triggerId: number;
  } | null>(null);
  const [watchHistory, setWatchHistory] = useState<WatchHistoryItem[]>(() => loadWatchHistory());
  const [posterSyncVersionByHost, setPosterSyncVersionByHost] = useState<Record<string, number>>({});
  const [pendingHistoryInspect, setPendingHistoryInspect] = useState<{
    detailUrl?: string;
    siteUrl?: string;
    triggerId: number;
  } | null>(null);
  const [historyResumeStatus, setHistoryResumeStatus] =
    useState<WatchHistoryResumeStatus | null>(null);
  const [historyPlayerState, setHistoryPlayerState] = useState<{
    historyId?: string;
    item?: WatchHistoryItem;
    originTab: WorkspaceTab;
    src: string;
    rawUrl: string;
    streamType: 'hls' | 'mp4' | 'dash';
    title: string;
    requestHeaders?: import('./types/cloudstream').CapturedStreamHeaders;
    embedUrl?: string;
    pageUrl?: string;
    useProxy: boolean;
    initialSeekSeconds: number;
    attemptedFallback: boolean;
    manualExpandedOnOtherTab?: boolean;
    pinnedFloating?: boolean;
    inlineHeightPx?: number;
    youtubeMode?: boolean;
    youtubeMinimized?: boolean;
    youtubeEnterNonce?: number;
    seriesCatalog?: SeriesCatalog;
    activeDetailUrl?: string;
    siteId?: string;
    episodeLabel?: string;
    lineName?: string;
  } | null>(null);
  const [globalPlayerReady, setGlobalPlayerReady] = useState(false);
  useEffect(() => {
    setGlobalPlayerReady(false);
  }, [historyPlayerState?.rawUrl, historyPlayerState?.src]);
  const seriesControllerRef = useRef<WorkbenchSeriesController | null>(null);
  const seriesCatalogByUrlRef = useRef<Map<string, SeriesCatalog>>(new Map());
  const seriesCatalogByKeyRef = useRef<Map<string, SeriesCatalog>>(new Map());
  const catalogMapsHydratedRef = useRef(false);
  const catalogFetchInFlightRef = useRef<Set<string>>(new Set());
  const [, setCatalogCacheRev] = useState(0);
  if (!catalogMapsHydratedRef.current) {
    catalogMapsHydratedRef.current = true;
    hydrateSeriesCatalogMaps(seriesCatalogByUrlRef.current, seriesCatalogByKeyRef.current);
  }
  const [busyEpisodeUrls, setBusyEpisodeUrls] = useState<Set<string>>(() => new Set());
  const busyEpisodeUrlsRef = useRef<Set<string>>(new Set());
  const handleRegisterSeriesController = useCallback(
    (ctrl: WorkbenchSeriesController | null) => {
      seriesControllerRef.current = ctrl;
    },
    []
  );
  const indexSeriesCatalog = useCallback(
    (catalog?: SeriesCatalog, extraDetailUrl?: string, explicitSeriesKey?: string, titleHint?: string) => {
      if (!catalog || !catalog.isSeries) return;
      const map = seriesCatalogByUrlRef.current;
      const keyMap = seriesCatalogByKeyRef.current;
      const extraUrls: string[] = [];
      if (extraDetailUrl) {
        map.set(normalizeComparableEpisodeUrl(extraDetailUrl), catalog);
        extraUrls.push(extraDetailUrl);
      }
      for (const src of catalog.sources) {
        for (const ep of src.episodes) {
          if (ep.url) map.set(normalizeComparableEpisodeUrl(ep.url), catalog);
        }
      }
      const resolvedKey =
        explicitSeriesKey ||
        deriveSeriesKey({
          detailUrl: extraDetailUrl || catalog.activeEpisodeUrl || catalog.sources[0]?.episodes[0]?.url,
          title: titleHint,
          isSeries: true,
        });
      if (resolvedKey) {
        keyMap.set(resolvedKey, catalog);
        persistSeriesCatalogEntry(resolvedKey, catalog, extraUrls);
      }
      setCatalogCacheRev((v) => v + 1);
    },
    []
  );
  const getSeriesCatalogForItem = useCallback((item: WatchHistoryItem): SeriesCatalog | undefined => {
    const map = seriesCatalogByUrlRef.current;
    const keyMap = seriesCatalogByKeyRef.current;
    const sKey = item.seriesKey || deriveSeriesKey(item);
    if (sKey) {
      const hitByKey = keyMap.get(sKey);
      if (hitByKey?.isSeries) return hitByKey;
    }
    const keyCandidates = [item.detailUrl, item.pageUrl].filter(Boolean) as string[];
    for (const raw of keyCandidates) {
      const hit = map.get(normalizeComparableEpisodeUrl(raw));
      if (hit?.isSeries) return hit;
    }
    return undefined;
  }, []);
  const ensureSeriesCatalogForItem = useCallback(
    (item?: WatchHistoryItem | null) => {
      if (!item) return;
      if (getSeriesCatalogForItem(item)?.isSeries) return;
      const targetUrl = item.detailUrl || item.pageUrl;
      if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return;
      const ctrl = seriesControllerRef.current;
      if (!ctrl?.fetchCatalogForUrl) return;
      const inFlightKey = item.seriesKey || normalizeComparableEpisodeUrl(targetUrl);
      if (catalogFetchInFlightRef.current.has(inFlightKey)) return;
      catalogFetchInFlightRef.current.add(inFlightKey);
      void ctrl
        .fetchCatalogForUrl(targetUrl, item.siteId)
        .then((cat) => {
          if (cat?.isSeries) {
            const sKey = item.seriesKey || deriveSeriesKey({ ...item, isSeries: true });
            indexSeriesCatalog(cat, targetUrl, sKey, item.title);
            setHistoryPlayerState((prev) => {
              if (!prev) return prev;
              const matches =
                prev.historyId === item.id ||
                prev.item?.id === item.id ||
                (prev.activeDetailUrl &&
                  normalizeComparableEpisodeUrl(prev.activeDetailUrl) ===
                    normalizeComparableEpisodeUrl(targetUrl));
              if (!matches || prev.seriesCatalog?.isSeries) return prev;
              return { ...prev, seriesCatalog: cat };
            });
          }
        })
        .finally(() => {
          catalogFetchInFlightRef.current.delete(inFlightKey);
        });
    },
    [getSeriesCatalogForItem, indexSeriesCatalog]
  );
  const historyResumeTokenRef = useRef(0);
  const mainContentRef = useRef<HTMLElement | null>(null);
  const companionPanelRef = useRef<HTMLDivElement | null>(null);
  const cinemaBackdropRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<PlaybackPreviewPlayerHandle | null>(null);
  const portraitPullDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    vy: number;
    active: boolean;
  } | null>(null);
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState(false);
  const [historyDrawerOpenRev, setHistoryDrawerOpenRev] = useState(0);
  const [topBarBottom, setTopBarBottom] = useState<number>(() => getTopBarBottomOffset());
  const [companionTopPx, setCompanionTopPx] = useState<number>(() => getTopBarBottomOffset() + 260);
  const historySlotRef = useRef<{ id: string; el: HTMLDivElement | null }>({ id: '', el: null });
  const historySlotObserverRef = useRef<ResizeObserver | null>(null);
  const [historySlotTick, setHistorySlotTick] = useState(0);
  const [historySlotRect, setHistorySlotRect] = useState<{
    left: number;
    top: number;
    width: number;
  } | null>(null);

  const measureTopBarBottom = useCallback(() => {
    const next = getTopBarBottomOffset();
    setTopBarBottom((prev) => (prev === next ? prev : next));
  }, []);

  useLayoutEffect(() => {
    measureTopBarBottom();
    const header = document.querySelector<HTMLElement>('[data-app-topbar="true"]');
    const ro = typeof ResizeObserver !== 'undefined' && header ? new ResizeObserver(measureTopBarBottom) : null;
    if (ro && header) ro.observe(header);
    window.addEventListener('resize', measureTopBarBottom, { passive: true });
    return () => {
      window.removeEventListener('resize', measureTopBarBottom);
      ro?.disconnect();
    };
  }, [measureTopBarBottom, activeTab]);

  const lastCompanionTopRef = useRef<number>(getTopBarBottomOffset() + 260);
  const detachTitlePullRef = useRef<(() => void) | null>(null);

  // Direct GPU DOM update on rAF — ZERO React re-renders and ZERO layout reflows during drag!
  const handleYoutubeCompanionStyle = useCallback(
    (style: {
      translateY: number;
      opacity: number;
      pointerEvents: 'auto' | 'none';
      topPx: number;
      progress: number;
    }) => {
      const nextTop = Math.round(style.topPx);
      if (Number.isFinite(nextTop) && nextTop > 0) {
        lastCompanionTopRef.current = nextTop;
      }
      const panel = companionPanelRef.current;
      if (!panel) {
        if (Number.isFinite(nextTop) && nextTop > 0) {
          setCompanionTopPx((prev) => (Math.abs(prev - nextTop) >= 1 ? nextTop : prev));
        }
        return;
      }
      if (Number.isFinite(nextTop) && nextTop > 0) {
        panel.style.top = `${nextTop}px`;
      }
      panel.style.transform = `translate3d(0, ${style.translateY.toFixed(1)}px, 0) scale(1)`;
      panel.style.opacity = style.opacity.toFixed(3);
      panel.style.pointerEvents = style.pointerEvents;
    },
    []
  );

  const handleYoutubeCinemaBackdrop = useCallback(
    (style: YoutubeCinemaBackdropStyle) => {
      const nextTop = Math.round(style.topPx);
      if (Number.isFinite(nextTop) && nextTop > 0) {
        lastCompanionTopRef.current = nextTop;
      }
      const backdrop = cinemaBackdropRef.current;
      if (backdrop) {
        backdrop.style.opacity = style.backdropOpacity.toFixed(3);
      }
      const panel = companionPanelRef.current;
      if (panel) {
        if (Number.isFinite(nextTop) && nextTop > 0) {
          panel.style.top = `${nextTop}px`;
        }
        panel.style.transform = `translate3d(0, ${style.sheetTranslateY.toFixed(1)}px, 0) scale(${style.sheetScale.toFixed(4)})`;
        panel.style.opacity = style.sheetOpacity.toFixed(3);
        panel.style.pointerEvents = style.sheetPointerEvents;
      }
      const topBarEl = document.querySelector<HTMLElement>('[data-app-topbar="true"]');
      if (topBarEl) {
        if (Math.abs(style.topCurtainOffset) < 0.5) {
          topBarEl.style.transform = '';
          topBarEl.style.opacity = '';
        } else {
          topBarEl.style.transform = `translate3d(0, ${style.topCurtainOffset.toFixed(1)}px, 0)`;
          topBarEl.style.opacity = Math.max(0, 1 - style.portraitProgress * 1.4).toFixed(3);
        }
      }
    },
    []
  );

  // Window-level rAF-batched pull-down gesture on VideoTitleInfoCard -> portrait fullscreen
  const handleTitleCardPullStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button, input, [data-no-pull="true"]')) return;
    const pointerId = e.pointerId;
    const now = performance.now();
    portraitPullDragRef.current = {
      pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastY: e.clientY,
      lastTime: now,
      vy: 0,
      active: false,
    };

    let moveRaf: number | null = null;
    let latestEv: PointerEvent | null = null;

    const applyMove = (ev: PointerEvent) => {
      const drag = portraitPullDragRef.current;
      if (!drag || drag.pointerId !== ev.pointerId) return;
      const dx = ev.clientX - drag.startX;
      const dy = ev.clientY - drag.startY;
      if (!drag.active) {
        // Require a clear deliberate downward pull (> 18px) so normal thumb taps on the title strip always open the detail drawer
        if (dy > 18 && Math.abs(dy) >= Math.abs(dx) * 1.2) {
          drag.active = true;
        } else {
          return;
        }
      }
      const t = performance.now();
      const dt = Math.max(4, t - drag.lastTime);
      const instVy = (ev.clientY - drag.lastY) / dt;
      drag.vy = drag.vy * 0.45 + instVy * 0.55;
      drag.lastY = ev.clientY;
      drag.lastTime = t;
      const range = Math.max(200, window.innerHeight * 0.34);
      playerRef.current?.setPortraitPullProgress(Math.max(0, Math.min(1, dy / range)));
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      latestEv = ev;
      if (moveRaf === null) {
        moveRaf = window.requestAnimationFrame(() => {
          moveRaf = null;
          if (latestEv) {
            const cur = latestEv;
            latestEv = null;
            applyMove(cur);
          }
        });
      }
    };

    const preventTouchScroll = (te: TouchEvent) => {
      if (portraitPullDragRef.current?.active && te.cancelable) {
        te.preventDefault();
      }
    };

    const cleanup = () => {
      if (moveRaf !== null) {
        window.cancelAnimationFrame(moveRaf);
        moveRaf = null;
      }
      latestEv = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      window.removeEventListener('touchmove', preventTouchScroll);
      detachTitlePullRef.current = null;
    };

    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (moveRaf !== null) {
        window.cancelAnimationFrame(moveRaf);
        moveRaf = null;
      }
      if (latestEv) {
        const last = latestEv;
        latestEv = null;
        applyMove(last);
      }
      const drag = portraitPullDragRef.current;
      const wasActive = Boolean(drag?.active);
      const vy = drag?.vy || 0;
      portraitPullDragRef.current = null;
      cleanup();
      if (wasActive) {
        playerRef.current?.releasePortraitPull(vy);
      }
    };

    detachTitlePullRef.current?.();
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onEnd, { passive: true });
    window.addEventListener('pointercancel', onEnd, { passive: true });
    window.addEventListener('touchmove', preventTouchScroll, { passive: false });
    detachTitlePullRef.current = cleanup;
  }, []);

  const handleTitleCardPullMove = useCallback(() => {}, []);
  const handleTitleCardPullEnd = useCallback(() => {}, []);

  useEffect(() => {
    return () => {
      detachTitlePullRef.current?.();
      detachTitlePullRef.current = null;
    };
  }, []);

  // Reset top bar transform cleanly when player closes
  useEffect(() => {
    if (historyPlayerState?.youtubeMode && !historyPlayerState.youtubeMinimized) return;
    const topBarEl = document.querySelector<HTMLElement>('[data-app-topbar="true"]');
    if (topBarEl) {
      topBarEl.style.transform = '';
      topBarEl.style.opacity = '';
    }
    if (cinemaBackdropRef.current) {
      cinemaBackdropRef.current.style.opacity = '0';
    }
  }, [historyPlayerState?.youtubeMode, historyPlayerState?.youtubeMinimized]);

  // Ensure companion panel topPx is immediately aligned on mount even if player layout effect ran first
  useEffect(() => {
    if (!historyPlayerState?.youtubeMode) return;
    const panel = companionPanelRef.current;
    const syncedTop = Math.round(lastCompanionTopRef.current);
    if (panel && Number.isFinite(syncedTop) && syncedTop > 0) {
      panel.style.top = `${syncedTop}px`;
    }
  }, [historyPlayerState?.youtubeMode, historyPlayerState?.youtubeEnterNonce]);

  // Lock body scrolling while top-docked YouTube expanded player + companion sheet is open
  const isYoutubeExpandedActive = Boolean(
    historyPlayerState?.youtubeMode && !historyPlayerState.youtubeMinimized
  );
  useEffect(() => {
    if (!isYoutubeExpandedActive) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [isYoutubeExpandedActive]);

  const measureHistorySlotRect = useCallback(() => {
    const mainEl = mainContentRef.current;
    const slotEl = historySlotRef.current.el;
    if (!mainEl || !slotEl || !slotEl.isConnected) {
      setHistorySlotRect((prev) => (prev === null ? prev : null));
      return;
    }
    const m = mainEl.getBoundingClientRect();
    const s = slotEl.getBoundingClientRect();
    if (s.width <= 10 || s.height <= 10) {
      setHistorySlotRect((prev) => (prev === null ? prev : null));
      return;
    }
    const next = {
      left: Math.round(s.left - m.left),
      top: Math.round(s.top - m.top),
      width: Math.round(s.width),
    };
    setHistorySlotRect((prev) =>
      prev && prev.left === next.left && prev.top === next.top && prev.width === next.width
        ? prev
        : next
    );
  }, []);

  const handleRegisterInlineSlot = useCallback(
    (itemId: string, el: HTMLDivElement | null) => {
      if (el) {
        if (historySlotRef.current.id === itemId && historySlotRef.current.el === el) {
          return;
        }
        historySlotRef.current = { id: itemId, el };
        measureHistorySlotRect();
        setHistorySlotTick((t) => t + 1);
      } else if (historySlotRef.current.id === itemId && historySlotRef.current.el !== null) {
        historySlotRef.current = { id: '', el: null };
        setHistorySlotRect(null);
        setHistorySlotTick((t) => t + 1);
      }
    },
    [measureHistorySlotRect]
  );

  // Track exact history card slot bounds relative to <main> so absolute docking scrolls at native 60/120fps
  useLayoutEffect(() => {
    if (activeTab !== 'history' || !historyPlayerState || historyPlayerState.pinnedFloating) {
      historySlotObserverRef.current?.disconnect();
      historySlotObserverRef.current = null;
      return;
    }
    const slotEl = historySlotRef.current.el;
    const mainEl = mainContentRef.current;
    if (!slotEl || !mainEl) {
      setHistorySlotRect(null);
      return;
    }
    measureHistorySlotRect();
    const onResize = () => measureHistorySlotRect();
    window.addEventListener('resize', onResize, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measureHistorySlotRect) : null;
    if (ro) {
      ro.observe(slotEl);
      ro.observe(mainEl);
    }
    historySlotObserverRef.current = ro;
    const t = window.setTimeout(measureHistorySlotRect, 80);
    return () => {
      window.removeEventListener('resize', onResize);
      window.clearTimeout(t);
      ro?.disconnect();
      historySlotObserverRef.current = null;
    };
  }, [
    activeTab,
    historyPlayerState?.historyId,
    historyPlayerState?.pinnedFloating,
    historyPlayerState?.inlineHeightPx,
    historySlotTick,
    measureHistorySlotRect,
  ]);

  // Preserve scroll position per tab when switching views
  const scrollYByTabRef = useRef<Partial<Record<WorkspaceTab, number>>>({});
  const handleSelectTab = useCallback(
    (nextTab: WorkspaceTab) => {
      if (nextTab === 'history') {
        setHistoryDrawerOpen(true);
        return;
      }
      if (nextTab === activeTab) {
        // Switching back to an active tab while expanded player overlays it should smoothly minimize player
        setHistoryPlayerState((prev) =>
          prev?.youtubeMode && !prev.youtubeMinimized
            ? { ...prev, youtubeMinimized: true, pinnedFloating: true }
            : prev
        );
        return;
      }
      scrollYByTabRef.current[activeTab] = window.scrollY;
      setActiveTab(nextTab);
    },
    [activeTab]
  );

  useLayoutEffect(() => {
    const targetY = scrollYByTabRef.current[activeTab] ?? 0;
    const raf = window.requestAnimationFrame(() => {
      window.scrollTo({ top: targetY, behavior: 'auto' });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeTab]);

  // Whenever the user switches to a different tab, smoothly minimize the persistent top-docked player
  useEffect(() => {
    setHistoryPlayerState((prev) => {
      if (!prev) return prev;
      if (prev.youtubeMode) {
        if (activeTab !== prev.originTab && !prev.youtubeMinimized) {
          return { ...prev, youtubeMinimized: true, pinnedFloating: true };
        }
        return prev;
      }
      if (prev.pinnedFloating) return prev;
      if (activeTab !== prev.originTab && prev.manualExpandedOnOtherTab) {
        return { ...prev, manualExpandedOnOtherTab: false };
      }
      return prev;
    });
  }, [activeTab]);

  // Auto-update check state (GitHub Releases)
  const [currentVersion, setCurrentVersion] = useState<AppVersionInfo>({
    versionName: BUILD_APP_VERSION,
    versionCode: BUILD_APP_VERSION_CODE,
    isNative: false,
    packageName: 'com.streamforge.cloudstream',
  });
  const [updateRepo, setUpdateRepo] = useState<string>(() => loadSavedUpdateRepo());
  const [autoCheckEnabled, setAutoCheckEnabled] = useState<boolean>(() =>
    loadAutoUpdateCheckEnabled()
  );
  const [updateCheckResult, setUpdateCheckResult] = useState<AppUpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);

  // Unified backup & restore state
  const [restoreModalState, setRestoreModalState] = useState<{
    parsed: ParsedUnifiedBackup;
    fileName: string;
  } | null>(null);
  const [isExportingBackup, setIsExportingBackup] = useState(false);
  const [isRestoringBackup, setIsRestoringBackup] = useState(false);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  // Global SOCKS5 proxy & per-site split-routing state
  const [proxyConfig, setProxyConfig] = useState<Socks5ProxyConfig>(() => loadProxyConfig());
  const [proxyModalOpen, setProxyModalOpen] = useState(false);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) || workspaces[0],
    [workspaces, activeWorkspaceId]
  );

  const sites = activeWorkspace.sites;
  const config = activeWorkspace.config;
  const hostedResult = activeWorkspace.hostedResult;
  const githubSyncResult = activeWorkspace.githubSyncResult;

  useEffect(() => {
    saveWorkspaces(workspaces, activeWorkspace.id);
  }, [workspaces, activeWorkspace.id]);

  useEffect(() => {
    saveSiteMemoryRecords(siteMemoryRecords);
  }, [siteMemoryRecords]);

  useEffect(() => {
    saveWatchHistory(watchHistory);
  }, [watchHistory]);

  // One-time backfill for sites that were already decrypted/playable before memory auto-sync fixes
  useEffect(() => {
    const BACKFILL_KEY = 'cloudstream_forge_memory_backfill_v1';
    try {
      if (window.localStorage.getItem(BACKFILL_KEY) === '1') return;
      const allSites = workspaces.flatMap((w) => w.sites);
      setSiteMemoryRecords((prev) => {
        const res = syncWorkspaceSitesToMemory(prev, allSites);
        return res.addedCount > 0 || res.updatedCount > 0 ? res.records : prev;
      });
      window.localStorage.setItem(BACKFILL_KEY, '1');
    } catch {
      // ignore storage errors
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep Android native ProxyRouter & WebView split-routing rules in sync whenever config or sites change
  const directHostsSignature = useMemo(() => {
    const hosts = collectDirectHostList(workspaces);
    return hosts.join(',');
  }, [workspaces]);

  useEffect(() => {
    const directHosts = directHostsSignature ? directHostsSignature.split(',') : [];
    void configureNativeProxy(proxyConfig, directHosts);
  }, [proxyConfig, directHostsSignature]);

  useEffect(() => {
    if (!sites.some((s) => s.id === selectedSiteId)) {
      let restoredId: string | null = null;
      try {
        const raw = localStorage.getItem('sf_selected_site_id_v1');
        if (raw) {
          const map = JSON.parse(raw) as Record<string, string>;
          const candidate = map?.[activeWorkspace.id];
          if (candidate && sites.some((s) => s.id === candidate)) {
            restoredId = candidate;
          }
        }
      } catch {
        // ignore storage errors
      }
      setSelectedSiteId(restoredId || sites[0]?.id || null);
      return;
    }
    if (selectedSiteId) {
      try {
        const raw = localStorage.getItem('sf_selected_site_id_v1');
        const map = raw ? (JSON.parse(raw) as Record<string, string>) : {};
        if (map[activeWorkspace.id] !== selectedSiteId) {
          map[activeWorkspace.id] = selectedSiteId;
          localStorage.setItem('sf_selected_site_id_v1', JSON.stringify(map));
        }
      } catch {
        // ignore storage errors
      }
    }
  }, [activeWorkspace.id, sites, selectedSiteId]);

  useEffect(() => {
    let active = true;
    void getCurrentAppVersion().then((info) => {
      if (active) setCurrentVersion(info);
    });
    return () => {
      active = false;
    };
  }, []);

  async function runAppUpdateCheck(opts?: { repoOverride?: string; silent?: boolean }) {
    const targetRepo = (opts?.repoOverride !== undefined ? opts.repoOverride : updateRepo).trim();
    if (!targetRepo) {
      if (!opts?.silent) {
        showNotice('请先在「GitHub 同步 → 应用版本与自动更新」中填写软件仓库地址');
      }
      return;
    }
    setCheckingUpdate(true);
    try {
      const info = await getCurrentAppVersion();
      setCurrentVersion(info);
      const res = await checkGitHubAppUpdate({ repo: targetRepo, current: info });
      setUpdateCheckResult(res);
      if (res.status === 'update_available' && res.latest) {
        const skipped = loadSkippedUpdateTag();
        if (!opts?.silent || skipped !== res.latest.tagName) {
          setUpdateBannerDismissed(false);
          setUpdateModalOpen(true);
        }
      } else if (!opts?.silent && res.status === 'up_to_date') {
        showNotice(`当前已是最新版本（v${info.versionName}）`);
      } else if (!opts?.silent && res.status === 'error' && res.error) {
        showNotice(res.error);
      }
    } finally {
      setCheckingUpdate(false);
    }
  }

  useEffect(() => {
    if (!autoCheckEnabled || !updateRepo) return;
    const timer = window.setTimeout(() => {
      void runAppUpdateCheck({ silent: true });
    }, 1200);
    return () => window.clearTimeout(timer);
    // Run once on initial startup when auto-check is enabled
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleChangeUpdateRepo(nextRepo: string) {
    setUpdateRepo(nextRepo);
    saveUpdateRepo(nextRepo);
  }

  function handleToggleAutoCheck(enabled: boolean) {
    setAutoCheckEnabled(enabled);
    saveAutoUpdateCheckEnabled(enabled);
  }

  function handleSkipUpdateVersion(tagName: string) {
    saveSkippedUpdateTag(tagName);
    setUpdateModalOpen(false);
    setUpdateBannerDismissed(true);
    showNotice(`已跳过版本 ${tagName}，后续有更高版本时会自动提醒`);
  }

  const repoJson = useMemo(() => buildRepoJson(config), [config]);
  const pluginsJson = useMemo(() => buildPluginsJson(config, sites), [config, sites]);
  const sourcesJson = useMemo(() => buildSourcesJson(config, sites), [config, sites]);
  const validationIssues = useMemo(
    () => validateCloudStreamRepo(config, sites, repoJson, pluginsJson),
    [config, sites, repoJson, pluginsJson]
  );

  function showNotice(message: string, persistent = false) {
    setNotice(message);
    if (!persistent) {
      setTimeout(() => {
        setNotice((prev) => (prev === message ? null : prev));
      }, 6000);
    }
  }

  function updateActiveWorkspace(updater: (ws: RepoWorkspace) => RepoWorkspace) {
    setWorkspaces((prev) =>
      prev.map((ws) => (ws.id === activeWorkspace.id ? updater(ws) : ws))
    );
  }

  function handleSelectWorkspace(id: string) {
    const target = workspaces.find((w) => w.id === id);
    if (!target) return;
    setActiveWorkspaceId(target.id);
    setSelectedSiteId(target.sites[0]?.id || null);
  }

  function handleCreateWorkspace(input: {
    label: string;
    category: string;
    githubRepoName: string;
  }) {
    const created = createWorkspace({
      label: input.label,
      category: input.category,
      githubRepoName: input.githubRepoName,
      author: activeWorkspace.config.author,
      existingWorkspaces: workspaces,
    });
    setWorkspaces((prev) => [...prev, created]);
    setActiveWorkspaceId(created.id);
    setSelectedSiteId(null);
    showNotice(`已新建分类仓库「${created.label}」（对应 GitHub 库 ${created.githubRepoName}）`);
  }

  function handleUpdateWorkspace(
    id: string,
    updates: { label: string; category: string; githubRepoName: string }
  ) {
    setWorkspaces((prev) =>
      prev.map((ws) => {
        if (ws.id !== id) return ws;
        const repoChanged = ws.githubRepoName !== updates.githubRepoName;
        const owner = ws.githubSyncResult?.owner || ws.config.author || 'your-username';
        const ownerSegment = owner === 'StreamForge' ? 'your-username' : owner;
        return {
          ...ws,
          label: updates.label,
          category: updates.category,
          githubRepoName: updates.githubRepoName,
          config: {
            ...ws.config,
            name: updates.label,
            repositoryUrl: repoChanged
              ? `https://github.com/${ownerSegment}/${updates.githubRepoName}`
              : ws.config.repositoryUrl,
            baseRawUrl: repoChanged
              ? `https://raw.githubusercontent.com/${ownerSegment}/${updates.githubRepoName}/builds`
              : ws.config.baseRawUrl,
          },
          githubSyncResult: repoChanged ? null : ws.githubSyncResult,
        };
      })
    );
    showNotice(`已更新仓库「${updates.label}」配置`);
  }

  function handleDeleteWorkspace(id: string) {
    if (workspaces.length <= 1) return;
    const removed = workspaces.find((w) => w.id === id);
    const remaining = workspaces.filter((w) => w.id !== id);
    setWorkspaces(remaining);
    if (activeWorkspaceId === id) {
      const nextActive = remaining[0];
      setActiveWorkspaceId(nextActive.id);
      setSelectedSiteId(nextActive.sites[0]?.id || null);
    }
    if (removed) {
      showNotice(`已删除本地分类仓库「${removed.label}」（不影响 GitHub 远端已有仓库）`);
    }
  }

  function handleTransferSite(siteId: string, targetWorkspaceId: string, mode: 'move' | 'copy') {
    const targetWs = workspaces.find((w) => w.id === targetWorkspaceId);
    const { workspaces: nextWorkspaces, transferredSiteName } = transferSiteBetweenWorkspaces({
      workspaces,
      fromWorkspaceId: activeWorkspace.id,
      toWorkspaceId: targetWorkspaceId,
      siteId,
      mode,
    });
    if (!transferredSiteName || !targetWs) return;
    setWorkspaces(nextWorkspaces);
    showNotice(
      `已将「${transferredSiteName}」${mode === 'move' ? '移动' : '复制'}到仓库「${targetWs.label}」`
    );
  }

  function handleChangeConfig(nextConfig: RepoConfig) {
    updateActiveWorkspace((ws) => ({
      ...ws,
      label: nextConfig.name.trim() || ws.label,
      config: nextConfig,
    }));
  }

  function handleChangeRepoName(nextName: string) {
    updateActiveWorkspace((ws) => ({
      ...ws,
      githubRepoName: nextName,
    }));
  }

  function handleAddSites(newSites: ExtractedSiteProfile[]) {
    if (newSites.length === 0) return;
    updateActiveWorkspace((ws) => {
      const byOrigin = new Map(ws.sites.map((item) => [item.mainUrl, item]));
      for (const item of newSites) {
        byOrigin.set(item.mainUrl, item);
      }
      return {
        ...ws,
        sites: Array.from(byOrigin.values()),
      };
    });
    setSelectedSiteId(newSites[0].id);
    showNotice(
      `成功自动提取 ${newSites.length} 个视频站点，已加入当前仓库「${activeWorkspace.label}」`
    );
  }

  function handleUpdateSite(
    id: string,
    updater: (site: ExtractedSiteProfile) => ExtractedSiteProfile
  ) {
    updateActiveWorkspace((ws) => ({
      ...ws,
      sites: ws.sites.map((item) => (item.id === id ? updater(item) : item)),
    }));
  }

  function handleDeleteSite(id: string) {
    const deletedSite = activeWorkspace.sites.find((item) => item.id === id);
    if (deletedSite?.mainUrl) {
      void clearEphemeralHostSession(deletedSite.mainUrl);
    }
    updateActiveWorkspace((ws) => {
      const next = ws.sites.filter((item) => item.id !== id);
      if (selectedSiteId === id) {
        setSelectedSiteId(next[0]?.id || null);
      }
      return { ...ws, sites: next };
    });
  }

  function handleSaveProxyConfig(next: Socks5ProxyConfig) {
    const saved = setActiveProxyConfig(next);
    setProxyConfig(saved);
    if (saved.enabled) {
      showNotice(`已开启 SOCKS5 代理（${formatProxyEndpointLabel(saved)}），各站点可独立切换代理/直连`);
    } else {
      showNotice('已关闭 SOCKS5 代理，全部请求恢复软件默认网络路由');
    }
  }

  function handleToggleSiteProxy(siteId: string) {
    const target = activeWorkspace.sites.find((s) => s.id === siteId);
    if (!target) return;
    const nextUseProxy = !isSiteProxyEnabled(target);
    updateActiveWorkspace((ws) => ({
      ...ws,
      sites: ws.sites.map((item) =>
        item.id === siteId ? { ...item, useProxy: nextUseProxy } : item
      ),
    }));
    setSiteMemoryRecords((prev) =>
      prev.map((rec) =>
        rec.mainUrl === target.mainUrl ? { ...rec, useProxy: nextUseProxy } : rec
      )
    );
    showNotice(
      `「${target.name}」已切换为${nextUseProxy ? '走 SOCKS5 代理网络' : '走软件默认直连路由'}`
    );
  }

  function handleBulkSetWorkspaceProxy(useProxy: boolean) {
    updateActiveWorkspace((ws) => ({
      ...ws,
      sites: ws.sites.map((item) => ({ ...item, useProxy })),
    }));
    const workspaceOrigins = new Set(activeWorkspace.sites.map((s) => s.mainUrl));
    if (workspaceOrigins.size > 0) {
      setSiteMemoryRecords((prev) =>
        prev.map((rec) =>
          workspaceOrigins.has(rec.mainUrl) ? { ...rec, useProxy } : rec
        )
      );
    }
    showNotice(
      `已将仓库「${activeWorkspace.label}」全部 ${activeWorkspace.sites.length} 个站点设为${
        useProxy ? '走 SOCKS5 代理' : '默认直连路由'
      }`
    );
  }

  function handleMemorizeSite(site: ExtractedSiteProfile) {
    setSiteMemoryRecords((prev) => {
      const { records } = upsertSiteMemoryRecord(prev, site);
      return records;
    });
  }

  function handleSyncSiteMemorySearch(site: ExtractedSiteProfile) {
    setSiteMemoryRecords((prev) => syncSiteSearchStatusToMemory(prev, site));
  }

  const unsyncedVerifiedCount = useMemo(() => {
    const memDomains = new Set(siteMemoryRecords.map((r) => r.domain));
    const seen = new Set<string>();
    for (const w of workspaces) {
      for (const s of w.sites) {
        if (!isSitePlayableVerified(s)) continue;
        const h = normalizeSiteHost(s.mainUrl);
        if (!h || memDomains.has(h.domain) || seen.has(h.domain)) continue;
        seen.add(h.domain);
      }
    }
    return seen.size;
  }, [workspaces, siteMemoryRecords]);

  function handleSyncVerifiedSites() {
    const allSites = workspaces.flatMap((w) => w.sites);
    const result = syncWorkspaceSitesToMemory(siteMemoryRecords, allSites);
    if (result.addedCount > 0 || result.updatedCount > 0) {
      setSiteMemoryRecords(result.records);
      showNotice(
        `已同步 ${result.addedCount} 个可播站点${result.updatedCount > 0 ? `，并更新 ${result.updatedCount} 个搜索状态` : ''}到历史记忆库`
      );
    } else {
      showNotice('所有已验证站点均已在历史记忆库中');
    }
  }

  function handleApplyMemoryToWorkspace(record: SiteMemoryRecord) {
    const existing = activeWorkspace.sites.find((s) => s.mainUrl === record.mainUrl);
    const hydrated = hydrateSiteProfileFromMemory(record);
    const merged: ExtractedSiteProfile = existing
      ? {
          ...existing,
          searchUrlTemplate: record.searchUrlTemplate || existing.searchUrlTemplate,
          searchConfig: hydrated.searchConfig || existing.searchConfig,
          apiEndpoint: hydrated.apiEndpoint || existing.apiEndpoint,
          dynamicPlayer: hydrated.dynamicPlayer || existing.dynamicPlayer,
          requiresWebView:
            hydrated.requiresWebView !== undefined
              ? hydrated.requiresWebView
              : existing.requiresWebView,
          streamHints: {
            ...existing.streamHints,
            ...hydrated.streamHints,
            iframeHosts: Array.from(
              new Set([
                ...(existing.streamHints?.iframeHosts || []),
                ...(hydrated.streamHints?.iframeHosts || []),
              ])
            ),
          },
          fallbackTrace: [
            `已套用历史记忆库方案（${record.solutionSummary}）`,
            ...(existing.fallbackTrace || []),
          ],
        }
      : hydrated;

    updateActiveWorkspace((ws) => {
      const byOrigin = new Map(ws.sites.map((item) => [item.mainUrl, item]));
      byOrigin.set(merged.mainUrl, merged);
      return {
        ...ws,
        sites: Array.from(byOrigin.values()),
      };
    });
    setSelectedSiteId(merged.id);
    setActiveTab('extractor');
    showNotice(`已从历史记忆库调用「${record.name}」的完整方案组合到当前工坊`);
  }

  function handleRunAutoVerifyFromMemory(record: SiteMemoryRecord) {
    setActiveTab('extractor');
    setPendingAutoRun({
      url: record.mainUrl,
      query: record.testedTitle,
      triggerId: Date.now(),
    });
  }

  function handleDeleteMemoryRecord(id: string) {
    const target = siteMemoryRecords.find((r) => r.id === id);
    setSiteMemoryRecords((prev) => removeSiteMemoryRecord(prev, id));
    if (target) {
      showNotice(`已从历史记忆库删除「${target.name}」(${target.domain})`);
    }
  }

  function handleRecordWatchHistory(input: WatchHistoryUpsertInput): string {
    const createdId = input.id || buildWatchHistoryKey(input);
    setWatchHistory((prev) => {
      const res = upsertWatchHistory(prev, { ...input, id: createdId });
      return res.items;
    });
    // Eagerly bind/persist the cover right as playback starts so switching away later never drops it
    void prefetchPosterForHistoryItem({
      id: createdId,
      posterUrl: input.posterUrl,
      siteUrl: input.siteUrl,
      detailUrl: input.detailUrl,
      pageUrl: input.pageUrl,
      useProxy: input.useProxy,
    });
    return createdId;
  }

  function handleUpdateWatchProgress(
    id: string,
    currentTimeSeconds: number,
    durationSeconds?: number,
    extras?: { resolutionLabel?: string }
  ) {
    setWatchHistory((prev) =>
      updateWatchProgress(prev, id, currentTimeSeconds, durationSeconds, extras)
    );
  }

  function handleDeleteWatchHistoryItem(id: string) {
    setWatchHistory((prev) => removeWatchHistoryItem(prev, id));
    // Only remove this video's cached cover image; NEVER clear site cookies so sibling videos stay verified
    void deleteCachedPoster(id);
    if (historyPlayerState?.historyId === id || historyPlayerState?.item?.id === id) {
      setHistoryPlayerState(null);
    }
    showNotice('已删除该条观看历史与封面缓存（已保留同站点 Cookie）');
  }

  function handleClearWatchHistory() {
    setWatchHistory([]);
    void clearAllCachedPosters();
    setHistoryPlayerState(null);
    showNotice('已清空全部观看历史与封面缓存（已保留各站点 Cookie）');
  }

  function handleUpdateWatchHistoryTags(id: string, tags: string[]) {
    setWatchHistory((prev) => updateWatchHistoryTags(prev, id, tags));
  }

  function handleHistoryPosterResolved(id: string, posterUrl: string) {
    setWatchHistory((prev) => {
      const idx = prev.findIndex((i) => i.id === id);
      if (idx < 0 || prev[idx].posterUrl === posterUrl) return prev;
      const copy = prev.slice();
      copy[idx] = { ...copy[idx], posterUrl };
      return copy;
    });
  }

  const handleCatalogPostersResolved = useCallback(
    (
      siteUrl: string,
      entries: Array<{ url?: string; title?: string; posterUrl?: string }>
    ) => {
      const siteHost = getNormalizedHost(siteUrl);
      if (siteHost) {
        setPosterSyncVersionByHost((prev) => ({
          ...prev,
          [siteHost]: (prev[siteHost] || 0) + 1,
        }));
      }
      const valid = entries.filter((e) => e.posterUrl && /^https?:\/\//i.test(e.posterUrl));
      if (valid.length === 0) return;

      const normalizeUrlKey = (u?: string) =>
        (u || '').trim().split('#')[0].replace(/\/+$/, '').toLowerCase();
      const normalizeTitleKey = (t?: string) =>
        (t || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const byUrl = new Map<string, string>();
      const byTitle = new Map<string, string>();
      for (const e of valid) {
        const uk = normalizeUrlKey(e.url);
        if (uk && e.posterUrl) byUrl.set(uk, e.posterUrl);
        const tk = normalizeTitleKey(e.title);
        if (tk && e.posterUrl && !byTitle.has(tk)) byTitle.set(tk, e.posterUrl);
      }

      setWatchHistory((prev) => {
        let changed = false;
        const next = prev.map((item) => {
          const itemHost = getNormalizedHost(item.siteUrl || item.detailUrl || item.pageUrl);
          if (siteHost && itemHost && itemHost !== siteHost) return item;
          const matchedPoster =
            byUrl.get(normalizeUrlKey(item.detailUrl)) ||
            byUrl.get(normalizeUrlKey(item.pageUrl)) ||
            byTitle.get(normalizeTitleKey(item.title));
          if (!matchedPoster || item.posterUrl === matchedPoster) return item;
          changed = true;
          return { ...item, posterUrl: matchedPoster };
        });
        return changed ? next : prev;
      });
    },
    []
  );

  async function handleExportWatchHistory() {
    if (watchHistory.length === 0) {
      showNotice('当前没有观看历史可导出');
      return;
    }
    try {
      const filename = buildWatchHistoryExportFilename();
      const json = serializeWatchHistoryExport(watchHistory);
      const res = await downloadTextFile(filename, json, 'application/json');
      showNotice(
        `已导出 ${watchHistory.length} 条轻量化历史记录（不含封面、视频文件与 Cookie）· ${res.message}`,
        true
      );
    } catch (err) {
      showNotice(err instanceof Error ? `导出历史失败：${err.message}` : '导出历史失败', true);
    }
  }

  function handleOpenGlobalPlayer(session: {
    src: string;
    rawUrl: string;
    streamType: 'hls' | 'mp4' | 'dash';
    title: string;
    requestHeaders?: import('./types/cloudstream').CapturedStreamHeaders;
    embedUrl?: string;
    pageUrl?: string;
    useProxy: boolean;
    initialSeekSeconds?: number;
    historyId?: string;
    historyItem?: WatchHistoryItem;
    seriesCatalog?: SeriesCatalog;
    activeDetailUrl?: string;
    siteId?: string;
    episodeLabel?: string;
    lineName?: string;
    seriesKey?: string;
  }) {
    if (!session.src || !/^(https?:\/\/|\/api\/|blob:)/i.test(session.src)) {
      showNotice('未能获取有效的播放直链，请重试');
      return;
    }
    if (session.seriesCatalog?.isSeries) {
      indexSeriesCatalog(
        session.seriesCatalog,
        session.activeDetailUrl || session.pageUrl,
        session.seriesKey,
        session.title
      );
    }
    const resolvedId = session.historyId || session.historyItem?.id;
    const matchedItem =
      session.historyItem ||
      (resolvedId ? watchHistory.find((h) => h.id === resolvedId) : undefined);
    // Ensure both the outgoing and incoming video covers are bound & persisted in posterCache
    const outgoingId = historyPlayerState?.historyId || historyPlayerState?.item?.id;
    const outgoingItem =
      (outgoingId ? watchHistory.find((h) => h.id === outgoingId) : undefined) ||
      historyPlayerState?.item;
    if (outgoingItem) {
      void prefetchPosterForHistoryItem(outgoingItem);
    }
    if (matchedItem) {
      void prefetchPosterForHistoryItem(matchedItem);
    }
    setHistoryDrawerOpen(false);
    setHistoryPlayerState({
      historyId: resolvedId,
      item: matchedItem,
      originTab: activeTab,
      src: session.src,
      rawUrl: session.rawUrl,
      streamType: session.streamType,
      title: session.title,
      requestHeaders: session.requestHeaders,
      embedUrl: session.embedUrl,
      pageUrl: session.pageUrl,
      useProxy: session.useProxy,
      initialSeekSeconds: Math.max(0, session.initialSeekSeconds || 0),
      attemptedFallback: false,
      manualExpandedOnOtherTab: false,
      pinnedFloating: false,
      youtubeMode: true,
      youtubeMinimized: false,
      youtubeEnterNonce: Date.now(),
      seriesCatalog: session.seriesCatalog,
      activeDetailUrl: session.activeDetailUrl || session.pageUrl,
      siteId: session.siteId || matchedItem?.siteId,
      episodeLabel: session.episodeLabel || matchedItem?.episodeLabel,
      lineName: session.lineName || matchedItem?.lineName,
    });
  }

  const handleSelectSeriesEpisode = useCallback(
    async (
      episode: SeriesEpisodeItem,
      sourceLabel: string,
      opts?: {
        siteId?: string;
        catalog?: SeriesCatalog;
        baseTitle?: string;
        posterUrl?: string;
      }
    ): Promise<boolean> => {
      if (busyEpisodeUrlsRef.current.size > 0) {
        return false;
      }
      const ctrl = seriesControllerRef.current;
      if (!ctrl) {
        showNotice('请稍后再试或前往提取工坊切换剧集');
        return false;
      }
      busyEpisodeUrlsRef.current = new Set([episode.url]);
      setBusyEpisodeUrls(new Set(busyEpisodeUrlsRef.current));
      const epBadge = formatEpisodeBadgeLabel(episode.label);
      showNotice(`正在自动抓流解密 ${epBadge || episode.label}（${sourceLabel}），成功后自动播放...`);
      try {
        const res = await ctrl.playEpisode({
          episode,
          sourceLabel,
          siteId: opts?.siteId,
          catalog: opts?.catalog,
          baseTitle: opts?.baseTitle,
          posterUrl: opts?.posterUrl,
        });
        if (!res.ok) {
          showNotice(res.error || `切换至 ${epBadge || episode.label} 失败`, true);
          return false;
        }
        return true;
      } finally {
        const next = new Set(busyEpisodeUrlsRef.current);
        next.delete(episode.url);
        busyEpisodeUrlsRef.current = next;
        setBusyEpisodeUrls(next);
      }
    },
    []
  );

  function openHistoryStreamInPlayer(params: {
    item: WatchHistoryItem;
    streamUrl: string;
    streamType: 'hls' | 'mp4' | 'dash';
    referer?: string;
    origin?: string;
    userAgent?: string;
    cookie?: string;
    initialSeekSeconds: number;
    attemptedFallback: boolean;
  }) {
    if (!params.streamUrl || !/^(https?:\/\/|\/api\/)/i.test(params.streamUrl)) {
      showNotice('捕获的视频流地址无效，请重试');
      return;
    }
    // Guarantee outgoing video's cover is cached before it re-enters the companion history list
    const outgoingId = historyPlayerState?.historyId || historyPlayerState?.item?.id;
    const outgoingItem =
      (outgoingId ? watchHistory.find((h) => h.id === outgoingId) : undefined) ||
      historyPlayerState?.item;
    if (outgoingItem) {
      void prefetchPosterForHistoryItem(outgoingItem);
    }
    void prefetchPosterForHistoryItem(params.item);
    setHistoryDrawerOpen(false);
    const session = getEphemeralHostSession(params.item.detailUrl || params.item.siteUrl || params.streamUrl);
    setHistoryPlayerState({
      historyId: params.item.id,
      item: params.item,
      originTab: activeTab,
      src: params.streamUrl,
      rawUrl: params.streamUrl,
      streamType: params.streamType,
      title: params.item.episodeLabel
        ? `${params.item.title} · ${formatEpisodeBadgeLabel(params.item.episodeLabel)}`
        : params.item.title,
      requestHeaders: {
        ...(params.referer || params.item.referer
          ? { referer: params.referer || params.item.referer }
          : {}),
        ...(params.origin || params.item.origin
          ? { origin: params.origin || params.item.origin }
          : {}),
        ...(params.userAgent || session?.userAgent || params.item.userAgent
          ? { userAgent: params.userAgent || session?.userAgent || params.item.userAgent }
          : {}),
        ...(params.cookie || session?.cookies
          ? { cookie: params.cookie || session?.cookies }
          : {}),
      },
      embedUrl: params.item.embedUrl,
      pageUrl: getResumeTargetPageUrl(params.item) || undefined,
      useProxy: params.item.useProxy !== false,
      initialSeekSeconds: params.initialSeekSeconds,
      attemptedFallback: params.attemptedFallback,
      manualExpandedOnOtherTab: false,
      pinnedFloating: false,
      youtubeMode: true,
      youtubeMinimized: false,
      youtubeEnterNonce: Date.now(),
      seriesCatalog: getSeriesCatalogForItem(params.item),
      activeDetailUrl: params.item.detailUrl || getResumeTargetPageUrl(params.item) || undefined,
      siteId: params.item.siteId,
      episodeLabel: params.item.episodeLabel,
      lineName: params.item.lineName,
    });
    if (!getSeriesCatalogForItem(params.item)?.isSeries) {
      ensureSeriesCatalogForItem(params.item);
    }
  }

  // Wait for WebView GL surface to resume after closing native BrowserActivity to prevent white screens
  async function waitForVisibleFrames(): Promise<void> {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      await new Promise<void>((resolve) => {
        const onVis = () => {
          if (document.visibilityState === 'visible') {
            document.removeEventListener('visibilitychange', onVis);
            resolve();
          }
        };
        document.addEventListener('visibilitychange', onVis);
        window.setTimeout(() => {
          document.removeEventListener('visibilitychange', onVis);
          resolve();
        }, 1200);
      });
    }
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
    });
  }

  async function handleResumeWatchHistory(
    item: WatchHistoryItem,
    options?: { fromStart?: boolean; forceRefresh?: boolean; skipDirect?: boolean }
  ) {
    const myToken = ++historyResumeTokenRef.current;
    const seekSec = options?.fromStart || item.completed ? 0 : Math.max(0, item.currentTimeSeconds);
    const useProxyFlag = item.useProxy !== undefined ? item.useProxy : true;
    const pageUrl = getResumeTargetPageUrl(item);
    const siteIgnoredHosts =
      findMatchingSiteMemory(siteMemoryRecords, item.siteUrl || pageUrl || '')?.record
        .ignoredStreamHosts;

    // Fast direct play when we have a fresh, non-preview stream URL and caller didn't force refresh
    const shouldTryDirect =
      !options?.forceRefresh &&
      !options?.skipDirect &&
      Boolean(
        item.streamUrl &&
          /^https?:\/\//i.test(item.streamUrl) &&
          !isLikelyAdOrPreviewStreamUrl(item.streamUrl, siteIgnoredHosts)
      ) &&
      !shouldAutoResumeViaSniff(item);

    if (shouldTryDirect && item.streamUrl) {
      setWatchHistory((prev) =>
        upsertWatchHistory(prev, {
          ...item,
          incrementWatchCount: true,
          currentTimeSeconds: seekSec > 0 ? seekSec : item.currentTimeSeconds,
        }).items
      );
      setHistoryResumeStatus(null);
      openHistoryStreamInPlayer({
        item,
        streamUrl: item.streamUrl,
        streamType: item.streamType || 'hls',
        initialSeekSeconds: seekSec,
        attemptedFallback: false,
      });
      if (seekSec >= 2) {
        showNotice(`正在从 ${formatHistoryTime(seekSec)} 继续播放`);
      }
      return;
    }

    if (!pageUrl) {
      showNotice('该条记录缺少原视频播放页链接，无法自动重抓直链');
      return;
    }

    const clearIfStale = () => historyResumeTokenRef.current !== myToken;
    const pickBestStream = <
      T extends { streamUrl: string; streamType?: string; referer?: string; origin?: string; userAgent?: string; cookie?: string }
    >(
      streams: T[]
    ): T | null => {
      const clean = streams.filter(
        (s) => Boolean(s?.streamUrl) && !isLikelyAdOrPreviewStreamUrl(s.streamUrl, siteIgnoredHosts)
      );
      if (clean.length === 0) return null;
      const hlsOrDash = clean.find(
        (s) =>
          s.streamType === 'hls' ||
          s.streamType === 'dash' ||
          /\.m3u8|\.mpd|\/hls\d*\//i.test(s.streamUrl)
      );
      return hlsOrDash || clean[0];
    };

    const canSilentSniff = isNativePlaybackSniffAvailable();
    const canAutoChallenge = isNativeAutoChallengeAvailable();
    const canOpenBrowser = isNativeBrowserAvailable();

    // Non-native web fallback: hand off to ExtractorWorkbench to run server decryption
    if (!canSilentSniff && !canOpenBrowser && !canAutoChallenge) {
      setPendingHistoryInspect({
        detailUrl: pageUrl,
        siteUrl: item.siteUrl,
        triggerId: Date.now(),
      });
      setActiveTab('extractor');
      showNotice('当前环境不支持后台静默抓流，已为你打开提取工坊以便重新解密');
      return;
    }

    try {
      // Phase 1: Try silent background stream capture first (zero popup if no human check needed)
      if (canSilentSniff && !item.requiresChallenge) {
        setHistoryResumeStatus({
          itemId: item.id,
          phase: 'sniffing',
          message: '正在后台静默捕获视频流...',
        });
        const session = getEphemeralHostSession(pageUrl);
        const sniffRes = await sniffNativePlayback(pageUrl, {
          ua: 'mobile',
          cookie: session?.cookies,
          referer: item.siteUrl || pageUrl,
          timeoutMs: 11000,
          useProxy: useProxyFlag,
        });
        if (clearIfStale()) return;

        const best = pickBestStream(sniffRes.streams || []);
        if (best) {
          const stType = (best.streamType === 'mp4' || best.streamType === 'dash'
            ? best.streamType
            : 'hls') as 'hls' | 'mp4' | 'dash';
          const updatedItem: WatchHistoryItem = {
            ...item,
            streamUrl: best.streamUrl,
            streamType: stType,
            referer: best.referer || item.referer,
            origin: best.origin || item.origin,
            userAgent: best.userAgent || item.userAgent,
            captureMethod: 'browser-network-sniff',
            lastSource: 'silent_sniff',
            requiresChallenge: false,
          };
          setWatchHistory((prev) =>
            upsertWatchHistory(prev, {
              ...updatedItem,
              incrementWatchCount: true,
              currentTimeSeconds: seekSec > 0 ? seekSec : item.currentTimeSeconds,
            }).items
          );
          setHistoryResumeStatus(null);
          openHistoryStreamInPlayer({
            item: updatedItem,
            streamUrl: best.streamUrl,
            streamType: stType,
            referer: best.referer,
            origin: best.origin,
            userAgent: best.userAgent,
            cookie: best.cookie,
            initialSeekSeconds: seekSec,
            attemptedFallback: true,
          });
          showNotice(
            seekSec >= 2
              ? `后台抓流成功，正从 ${formatHistoryTime(seekSec)} 继续播放`
              : '后台抓流成功，已开始播放'
          );
          return;
        }
      }

      // Phase 2: Needs human challenge checkbox OR silent sniff didn't find stream —
      // auto-popup built-in browser that auto-closes right after verification/stream capture
      if (canOpenBrowser) {
        setHistoryResumeStatus({
          itemId: item.id,
          phase: 'verifying',
          message: '正在打开内置浏览器过验证并自动返回...',
        });
        const brRes = await openNativeBrowser({
          url: pageUrl,
          ua: 'mobile',
          autoCloseOnPass: true,
          autoCaptureHtml: true,
          verifyOnly: true,
          autoCloseOnStream: true,
          useProxy: useProxyFlag,
        });
        await waitForVisibleFrames();
        if (clearIfStale()) return;

        const recoveredPosterUrl =
          brRes?.html ? extractPosterUrlFromHtml(brRes.html, pageUrl) || undefined : undefined;
        const effectivePosterUrl = item.posterUrl || recoveredPosterUrl;

        const browserStreams = brRes?.capturedStreams || [];
        const bestFromBrowser = pickBestStream(
          browserStreams.map((s) => ({
            streamUrl: s.url,
            streamType: s.streamType,
            referer: s.referer,
            origin: s.origin,
            userAgent: brRes?.userAgent,
            cookie: brRes?.cookies,
          }))
        );
        if (bestFromBrowser) {
          const stType = (bestFromBrowser.streamType === 'mp4' ||
          bestFromBrowser.streamType === 'dash'
            ? bestFromBrowser.streamType
            : 'hls') as 'hls' | 'mp4' | 'dash';
          const updatedItem: WatchHistoryItem = {
            ...item,
            posterUrl: effectivePosterUrl,
            streamUrl: bestFromBrowser.streamUrl,
            streamType: stType,
            referer: bestFromBrowser.referer || item.referer,
            origin: bestFromBrowser.origin || item.origin,
            userAgent: bestFromBrowser.userAgent || item.userAgent,
            captureMethod: 'browser-verify-sniff',
            lastSource: 'browser_verify',
            requiresChallenge: true,
          };
          setWatchHistory((prev) =>
            upsertWatchHistory(prev, {
              ...updatedItem,
              incrementWatchCount: true,
              currentTimeSeconds: seekSec > 0 ? seekSec : item.currentTimeSeconds,
            }).items
          );
          setHistoryResumeStatus(null);
          openHistoryStreamInPlayer({
            item: updatedItem,
            streamUrl: bestFromBrowser.streamUrl,
            streamType: stType,
            referer: bestFromBrowser.referer,
            origin: bestFromBrowser.origin,
            userAgent: bestFromBrowser.userAgent,
            cookie: bestFromBrowser.cookie,
            initialSeekSeconds: seekSec,
            attemptedFallback: true,
          });
          showNotice(
            seekSec >= 2
              ? `验证通过并捕获直链，正从 ${formatHistoryTime(seekSec)} 继续播放`
              : '验证通过并捕获直链，已开始播放'
          );
          return;
        }

        // Browser cleared challenge without returning a stream yet — run one silent sniff with fresh cookies
        if (brRes && canSilentSniff) {
          setHistoryResumeStatus({
            itemId: item.id,
            phase: 'sniffing',
            message: '验证已通过，正在静默捕获最新视频流...',
          });
          const postSniff = await sniffNativePlayback(pageUrl, {
            ua: 'mobile',
            cookie: brRes.cookies,
            referer: item.siteUrl || pageUrl,
            timeoutMs: 11500,
            useProxy: useProxyFlag,
          });
          if (clearIfStale()) return;
          const bestPost = pickBestStream(postSniff.streams || []);
          if (bestPost) {
            const stType = (bestPost.streamType === 'mp4' || bestPost.streamType === 'dash'
              ? bestPost.streamType
              : 'hls') as 'hls' | 'mp4' | 'dash';
            const updatedItem: WatchHistoryItem = {
              ...item,
              posterUrl: effectivePosterUrl,
              streamUrl: bestPost.streamUrl,
              streamType: stType,
              referer: bestPost.referer || item.referer,
              origin: bestPost.origin || item.origin,
              userAgent: bestPost.userAgent || item.userAgent,
              captureMethod: 'browser-verify-sniff',
              lastSource: 'browser_verify',
              requiresChallenge: true,
            };
            setWatchHistory((prev) =>
              upsertWatchHistory(prev, {
                ...updatedItem,
                incrementWatchCount: true,
                currentTimeSeconds: seekSec > 0 ? seekSec : item.currentTimeSeconds,
              }).items
            );
            setHistoryResumeStatus(null);
            openHistoryStreamInPlayer({
              item: updatedItem,
              streamUrl: bestPost.streamUrl,
              streamType: stType,
              referer: bestPost.referer,
              origin: bestPost.origin,
              userAgent: bestPost.userAgent,
              cookie: bestPost.cookie || brRes.cookies,
              initialSeekSeconds: seekSec,
              attemptedFallback: true,
            });
            showNotice(
              seekSec >= 2
                ? `已捕获最新直链，正从 ${formatHistoryTime(seekSec)} 继续播放`
                : '已捕获最新直链，已开始播放'
            );
            return;
          }
        }
      } else if (canAutoChallenge) {
        setHistoryResumeStatus({
          itemId: item.id,
          phase: 'verifying',
          message: '正在自动通过人机验证...',
        });
        await solveNativeChallenge({
          url: pageUrl,
          ua: 'mobile',
          useExactUrl: true,
          useProxy: useProxyFlag,
        });
        if (clearIfStale()) return;
      }

      setHistoryResumeStatus({
        itemId: item.id,
        phase: 'error',
        message: '未能捕获视频流，可点右侧箭头在工坊打开',
      });
      window.setTimeout(() => {
        setHistoryResumeStatus((cur) => (cur?.itemId === item.id ? null : cur));
      }, 3600);
    } catch (err) {
      if (clearIfStale()) return;
      setHistoryResumeStatus({
        itemId: item.id,
        phase: 'error',
        message: err instanceof Error ? err.message : '自动抓流失败，请重试',
      });
      window.setTimeout(() => {
        setHistoryResumeStatus((cur) => (cur?.itemId === item.id ? null : cur));
      }, 3600);
    }
  }

  function handleOpenHistoryInWorkbench(item: WatchHistoryItem) {
    const pageUrl = getResumeTargetPageUrl(item);
    setPendingHistoryInspect({
      detailUrl: pageUrl || undefined,
      siteUrl: item.siteUrl,
      triggerId: Date.now(),
    });
    setActiveTab('extractor');
    showNotice(`已在提取工坊中定位「${item.title}」`);
  }

  async function handleOpenHistoryInBrowser(url: string, useProxy?: boolean) {
    if (isNativeBrowserAvailable()) {
      await openNativeBrowser({
        url,
        ua: 'mobile',
        autoCloseOnPass: false,
        useProxy: useProxy !== false,
      });
    } else {
      showNotice('请在 Android 客户端中使用内置浏览器打开原网页');
    }
  }

  function handleGitHubSynced(res: GitHubSyncResult) {
    const rawBase = res.pluginsJsonUrl.includes('/builds/plugins.json')
      ? `https://raw.githubusercontent.com/${encodeURIComponent(res.owner)}/${encodeURIComponent(
          res.repoName
        )}/builds`
      : `https://raw.githubusercontent.com/${encodeURIComponent(res.owner)}/${encodeURIComponent(
          res.repoName
        )}/${encodeURIComponent(res.branch)}`;

    updateActiveWorkspace((ws) => ({
      ...ws,
      githubRepoName: res.repoName,
      githubSyncResult: res,
      config: {
        ...ws.config,
        author:
          !ws.config.author.trim() || ws.config.author.trim() === 'StreamForge'
            ? res.owner
            : ws.config.author,
        repositoryUrl: res.repoUrl,
        baseRawUrl: rawBase,
      },
    }));

    const changedCount = res.changedModules?.length ?? 0;
    const unchangedCount = res.unchangedModules?.length ?? 0;
    const incrementalNote =
      res.changedModules || res.unchangedModules
        ? changedCount > 0
          ? `（增量编译：${changedCount} 个改动，${unchangedCount} 个未改动跳过）`
          : `（全部 ${unchangedCount} 个站点无改动，将跳过编译复用缓存）`
        : '';

    showNotice(
      `已自动${res.createdNewRepo ? '创建公开库并' : ''}同步到 GitHub (${res.owner}/${res.repoName})${incrementalNote}`,
      true
    );
  }

  function handleHostedCreated(res: HostedRepoResult) {
    updateActiveWorkspace((ws) => ({
      ...ws,
      hostedResult: res,
    }));
    showNotice('临时在线托管 JSON 链接已生成，可直接扫码或复制导入 CloudStream');
  }

  function handleOpenRestorePicker() {
    restoreInputRef.current?.click();
  }

  function handleGlobalRestoreInputChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      void handlePickBackupFile(file);
    }
  }

  async function handleExportFullBackup() {
    const nonEmpty = getNonEmptyWorkspaces(workspaces);
    if (nonEmpty.length === 0 && siteMemoryRecords.length === 0) {
      showNotice('当前没有非空仓库或历史记忆可供备份');
      return;
    }
    setIsExportingBackup(true);
    try {
      const payload = buildFullBackupPayload({
        workspaces,
        activeWorkspaceId: activeWorkspace.id,
        memoryRecords: siteMemoryRecords,
      });
      const filename = buildFullBackupFilename();
      const result = await downloadTextFile(
        filename,
        serializeFullBackup(payload),
        'application/json'
      );
      showNotice(
        `已一键备份 ${payload.summary.repoCount} 个非空仓库（${payload.summary.siteCount} 站）及 ${payload.summary.memoryCount} 条记忆 · ${result.message}`,
        true
      );
    } catch (err) {
      showNotice(err instanceof Error ? `备份失败：${err.message}` : '备份失败，请稍后重试', true);
    } finally {
      setIsExportingBackup(false);
    }
  }

  async function handlePickBackupFile(file: File) {
    setIsRestoringBackup(true);
    try {
      // Directly support restoring exported image-free watch history JSON via the single top-right master 恢复 button
      if (/\.json$/i.test(file.name) || file.type === 'application/json') {
        const rawText = await file.text();
        if (rawText.includes(`"${WATCH_HISTORY_EXPORT_FORMAT}"`)) {
          const histRes = parseWatchHistoryImportText(rawText);
          if (histRes.ok) {
            setWatchHistory((prev) => mergeWatchHistoryItems(prev, histRes.items, 'merge'));
            setHistoryDrawerOpen(true);
            showNotice(
              `已合并恢复 ${histRes.items.length} 条观看历史，封面将在滑动浏览时自动加载并持久化`,
              true
            );
            return;
          }
        }
      }
      const res = await parseUnifiedBackupFile(file);
      if (!res.ok) {
        showNotice(`恢复失败：${res.error}`, true);
        return;
      }
      setRestoreModalState({ parsed: res.data, fileName: file.name });
    } catch (err) {
      showNotice(
        err instanceof Error ? `读取备份文件失败：${err.message}` : '读取备份文件失败，请重试',
        true
      );
    } finally {
      setIsRestoringBackup(false);
    }
  }

  function handleConfirmBackupRestore(opts: {
    mode: UnifiedRestoreMode;
    selectedRepoKeys: string[];
    includeMemory: boolean;
    legacyRepoMode?: RepoImportMode;
    legacyOverrideLabel?: string;
    legacyOverrideRepoName?: string;
  }) {
    if (!restoreModalState) return;
    const applied = applyFullBackupRestore({
      workspaces,
      activeWorkspaceId: activeWorkspace.id,
      memoryRecords: siteMemoryRecords,
      parsed: restoreModalState.parsed,
      mode: opts.mode,
      selectedRepoKeys: opts.selectedRepoKeys,
      includeMemory: opts.includeMemory,
      legacyRepoMode: opts.legacyRepoMode,
      legacyOverrideLabel: opts.legacyOverrideLabel,
      legacyOverrideRepoName: opts.legacyOverrideRepoName,
    });

    setWorkspaces(applied.workspaces);
    setActiveWorkspaceId(applied.activeWorkspaceId);
    setSiteMemoryRecords(applied.memoryRecords);
    const targetWs = applied.workspaces.find((w) => w.id === applied.activeWorkspaceId);
    setSelectedSiteId(targetWs?.sites[0]?.id || null);

    const kind = restoreModalState.parsed.kind;
    setRestoreModalState(null);

    if (kind === 'legacy-repo-zip') {
      const lMode = opts.legacyRepoMode || 'new';
      if (lMode === 'new') {
        showNotice(
          `已导入新仓库「${applied.summary.createdWorkspaceLabel || opts.legacyOverrideLabel}」（${applied.summary.restoredSiteCount} 站）`
        );
      } else if (lMode === 'merge') {
        showNotice(
          `已合并 ${applied.summary.restoredSiteCount} 站到「${activeWorkspace.label}」（更新 ${applied.summary.legacyMergedSiteCount ?? 0} 个重复站）`
        );
      } else {
        showNotice(
          `已用仓库包覆盖「${activeWorkspace.label}」（${applied.summary.restoredSiteCount} 站）`
        );
      }
      return;
    }

    if (kind === 'memory-only') {
      showNotice(
        `已${opts.mode === 'replace' ? '覆盖' : '合并'}恢复 ${applied.summary.restoredMemoryCount} 条历史站点记忆`
      );
      return;
    }

    const parts: string[] = [];
    if (applied.summary.restoredRepoCount > 0) {
      parts.push(
        `${applied.summary.restoredRepoCount} 个非空仓库（${applied.summary.restoredSiteCount} 站）`
      );
    }
    if (applied.summary.restoredMemoryCount > 0) {
      parts.push(`${applied.summary.restoredMemoryCount} 条记忆`);
    }
    showNotice(
      `已${opts.mode === 'replace' ? '覆盖' : '合并'}恢复 ${parts.join(' 与 ') || '所选备份'}`
    );
  }

  async function handleExportZip() {
    if (sites.filter((s) => s.enabled).length === 0) {
      showNotice('请先在“提取工坊”中提取并启用至少一个视频站点');
      return;
    }
    setIsExporting(true);
    try {
      const result = await downloadRepositoryZip({
        config,
        sites,
        repoJson,
        pluginsJson,
        sourcesJson,
        workspaceMeta: {
          label: activeWorkspace.label,
          category: activeWorkspace.category,
          githubRepoName: activeWorkspace.githubRepoName,
        },
      });
      showNotice(result.message, true);
    } catch (err) {
      showNotice(err instanceof Error ? `导出失败：${err.message}` : '导出失败，请稍后重试', true);
    } finally {
      setIsExporting(false);
    }
  }

  const nonEmptyWorkspaces = useMemo(() => getNonEmptyWorkspaces(workspaces), [workspaces]);
  const totalNonEmptySites = useMemo(
    () => nonEmptyWorkspaces.reduce((acc, w) => acc + w.sites.length, 0),
    [nonEmptyWorkspaces]
  );
  const otherWorkspaces = useMemo(
    () =>
      workspaces
        .filter((w) => w.id !== activeWorkspace.id)
        .map((w) => ({ id: w.id, label: w.label, category: w.category })),
    [workspaces, activeWorkspace.id]
  );

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      <input
        ref={restoreInputRef}
        type="file"
        accept=".json,.zip,application/json,application/zip"
        onChange={handleGlobalRestoreInputChange}
        className="hidden"
        aria-label="选择统一备份或旧版仓库包"
      />

      <TopBar
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        nonEmptyRepoCount={nonEmptyWorkspaces.length}
        totalSiteCount={totalNonEmptySites}
        historyCount={watchHistory.length}
        memoryCount={siteMemoryRecords.length}
        hasAppUpdate={updateCheckResult?.status === 'update_available'}
        proxyConfig={proxyConfig}
        onOpenProxySettings={() => setProxyModalOpen(true)}
        onExportBackup={() => void handleExportFullBackup()}
        onOpenRestore={handleOpenRestorePicker}
        isExporting={isExportingBackup}
        isRestoring={isRestoringBackup}
      />

      {notice && (
        <div
          role="status"
          aria-live="polite"
          className="animate-sf-toast-in fixed bottom-4 left-4 right-4 sm:left-auto sm:right-5 sm:bottom-5 z-[65] sm:max-w-md rounded-xl bg-slate-900/95 backdrop-blur-sm text-white text-xs sm:text-sm py-3 px-4 shadow-xl border border-slate-800 flex items-start justify-between gap-3"
        >
          <span className="leading-relaxed break-all">{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="关闭提示"
            className="text-slate-300 hover:text-white text-xs font-medium shrink-0 px-1.5 py-0.5 rounded transition-colors"
          >
            关闭
          </button>
        </div>
      )}

      {/* Full-screen black cinema backdrop in root stacking context above TopBar (z-30) and below player (z-40) */}
      {historyPlayerState?.youtubeMode && (
        <div
          ref={cinemaBackdropRef}
          aria-hidden="true"
          data-testid="yt-cinema-backdrop"
          style={{ opacity: 0, willChange: 'opacity' }}
          className="fixed inset-0 z-[35] bg-black pointer-events-none"
        />
      )}

      <main ref={mainContentRef} className="relative flex-1 w-full max-w-7xl mx-auto px-3 sm:px-6 py-4 sm:py-7">
        {updateCheckResult?.status === 'update_available' &&
          updateCheckResult.latest &&
          !updateModalOpen &&
          !updateBannerDismissed &&
          loadSkippedUpdateTag() !== updateCheckResult.latest.tagName && (
            <div className="animate-sf-banner-in mb-4 rounded-xl border border-blue-200 bg-blue-50/90 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-blue-900 shadow-xs">
              <span className="font-medium">
                发现新版本 {updateCheckResult.latest.tagName}
                {updateCheckResult.latest.buildCode > 0
                  ? ` (build ${updateCheckResult.latest.buildCode})`
                  : ''}
                ，可点击立即下载并安装更新
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setUpdateModalOpen(true)}
                  className="px-2.5 py-1 rounded-md bg-blue-600 text-white font-medium hover:bg-blue-700 active:scale-[0.98] transition-all"
                >
                  去更新
                </button>
                <button
                  type="button"
                  onClick={() => setUpdateBannerDismissed(true)}
                  className="px-2 py-1 rounded-md text-blue-700 hover:bg-blue-100 transition-colors"
                >
                  忽略
                </button>
              </div>
            </div>
          )}

        <RepoSwitcherBar
          workspaces={workspaces}
          activeWorkspaceId={activeWorkspace.id}
          onSelectWorkspace={handleSelectWorkspace}
          onCreateWorkspace={handleCreateWorkspace}
          onUpdateWorkspace={handleUpdateWorkspace}
          onDeleteWorkspace={handleDeleteWorkspace}
          onImportRepoFile={(file) => void handlePickBackupFile(file)}
          isImportingRepo={isRestoringBackup}
        />

        {historyPlayerState && (() => {
          const activeHistoryId =
            historyPlayerState.historyId || historyPlayerState.item?.id;
          const isYoutubeMode = Boolean(historyPlayerState.youtubeMode);
          const wantsHistorySlot =
            !isYoutubeMode &&
            activeTab === 'history' &&
            historyPlayerState.originTab === 'history' &&
            Boolean(activeHistoryId) &&
            !historyPlayerState.pinnedFloating;
          const isHistorySlotVisible =
            wantsHistorySlot &&
            historySlotRect !== null &&
            historySlotRef.current.id === activeHistoryId;
          const isAwayOrPinnedFloat =
            isYoutubeMode
              ? Boolean(historyPlayerState.youtubeMinimized)
              : Boolean(historyPlayerState.pinnedFloating) ||
                (activeTab !== historyPlayerState.originTab &&
                  !historyPlayerState.manualExpandedOnOtherTab) ||
                (wantsHistorySlot && !isHistorySlotVisible);

          const wrapperClass = isYoutubeMode
            ? 'h-0 overflow-visible'
            : isAwayOrPinnedFloat
              ? 'h-0 overflow-visible'
              : isHistorySlotVisible
                ? 'absolute z-20'
                : 'mb-4 scroll-mt-4';

          const wrapperStyle =
            !isYoutubeMode && !isAwayOrPinnedFloat && isHistorySlotVisible && historySlotRect
              ? {
                  left: `${historySlotRect.left}px`,
                  top: `${historySlotRect.top}px`,
                  width: `${historySlotRect.width}px`,
                }
              : undefined;

          return (
            <div className={wrapperClass} style={wrapperStyle}>
              <PlaybackPreviewPlayer
                ref={playerRef}
                src={historyPlayerState.src}
                rawUrl={historyPlayerState.rawUrl}
                streamType={historyPlayerState.streamType}
                title={historyPlayerState.title}
                requestHeaders={historyPlayerState.requestHeaders}
                embedUrl={historyPlayerState.embedUrl}
                pageUrl={historyPlayerState.pageUrl}
                useProxy={historyPlayerState.useProxy}
                globalProxyEnabled={proxyConfig.enabled}
                initialSeekSeconds={historyPlayerState.initialSeekSeconds}
                forceFloating={isAwayOrPinnedFloat}
                pinnedFloating={Boolean(historyPlayerState.pinnedFloating)}
                youtubeMode={isYoutubeMode}
                youtubeMinimized={Boolean(historyPlayerState.youtubeMinimized)}
                youtubeTopOffset={topBarBottom}
                youtubeEnterNonce={historyPlayerState.youtubeEnterNonce}
                onYoutubeCompanionStyle={handleYoutubeCompanionStyle}
                onYoutubeCinemaBackdrop={handleYoutubeCinemaBackdrop}
                onYoutubeMinimizedChange={(minimized) => {
                  setHistoryPlayerState((prev) =>
                    prev
                      ? {
                          ...prev,
                          youtubeMinimized: minimized,
                          pinnedFloating: minimized,
                        }
                      : prev
                  );
                }}
                dockSyncKey={
                  !isYoutubeMode && !isAwayOrPinnedFloat && isHistorySlotVisible && historySlotRect
                    ? `${activeHistoryId || ''}:${historySlotRect.left}:${historySlotRect.top}:${historySlotRect.width}`
                    : undefined
                }
                onFloatingChange={(floating, source) => {
                  if (source !== 'user') return;
                  setHistoryPlayerState((prev) =>
                    prev
                      ? {
                          ...prev,
                          pinnedFloating: floating,
                          ...(prev.youtubeMode ? { youtubeMinimized: floating } : {}),
                          ...(floating ? {} : { manualExpandedOnOtherTab: activeTab !== prev.originTab }),
                        }
                      : prev
                  );
                }}
                onInlineHeightChange={(heightPx) => {
                  setHistoryPlayerState((prev) => {
                    if (!prev || prev.pinnedFloating || prev.youtubeMode) return prev;
                    if (prev.inlineHeightPx === heightPx) return prev;
                    return { ...prev, inlineHeightPx: heightPx };
                  });
                }}
                onExitAutoFloating={() => {
                  setHistoryPlayerState((prev) =>
                    prev
                      ? {
                          ...prev,
                          manualExpandedOnOtherTab: true,
                          pinnedFloating: false,
                          ...(prev.youtubeMode ? { youtubeMinimized: false } : {}),
                        }
                      : prev
                  );
                }}
                onPlaybackReady={({ durationSeconds, videoWidth, videoHeight }) => {
                  setGlobalPlayerReady(true);
                  if (!activeHistoryId) return;
                  handleUpdateWatchProgress(
                    activeHistoryId,
                    historyPlayerState.initialSeekSeconds,
                    durationSeconds,
                    {
                      resolutionLabel:
                        videoWidth && videoHeight ? `${videoWidth}×${videoHeight}` : undefined,
                    }
                  );
                }}
                onPlaybackProgress={({
                  currentTimeSeconds,
                  durationSeconds,
                  videoWidth,
                  videoHeight,
                }) => {
                  if (!activeHistoryId) return;
                  handleUpdateWatchProgress(
                    activeHistoryId,
                    currentTimeSeconds,
                    durationSeconds,
                    {
                      resolutionLabel:
                        videoWidth && videoHeight ? `${videoWidth}×${videoHeight}` : undefined,
                    }
                  );
                }}
                onPlaybackError={() => {
                  setGlobalPlayerReady(false);
                  if (!historyPlayerState.attemptedFallback && historyPlayerState.item) {
                    const targetItem = historyPlayerState.item;
                    const savedSeek = historyPlayerState.initialSeekSeconds;
                    const wasPreview = isLikelyAdOrPreviewStreamUrl(historyPlayerState.rawUrl);
                    setHistoryPlayerState(null);
                    showNotice(
                      wasPreview
                        ? '检测到预告片段地址，正在自动重新抓取正片流...'
                        : '直链已失效或需过验证，正在自动静默抓流/弹框验证...'
                    );
                    void handleResumeWatchHistory(
                      { ...targetItem, currentTimeSeconds: savedSeek },
                      { skipDirect: true, forceRefresh: true }
                    );
                  }
                }}
                onReSniff={
                  historyPlayerState.item
                    ? () => {
                        const targetItem = historyPlayerState.item!;
                        const savedSeek = historyPlayerState.initialSeekSeconds;
                        setHistoryPlayerState(null);
                        showNotice('正在重新抓取最新正片视频流...');
                        void handleResumeWatchHistory(
                          { ...targetItem, currentTimeSeconds: savedSeek },
                          { skipDirect: true, forceRefresh: true }
                        );
                      }
                    : undefined
                }
                onOpenEmbed={() => {
                  const targetUrl =
                    historyPlayerState.pageUrl ||
                    (historyPlayerState.item
                      ? getResumeTargetPageUrl(historyPlayerState.item)
                      : null);
                  if (targetUrl) {
                    void handleOpenHistoryInBrowser(targetUrl, historyPlayerState.useProxy);
                  }
                }}
                onClose={() => setHistoryPlayerState(null)}
              />
            </div>
          );
        })()}

        {/* Keep ExtractorWorkbench mounted continuously so search inputs, results, caches, and scroll state never reset on tab switches */}
        <div className={activeTab === 'extractor' ? '' : 'hidden'} aria-hidden={activeTab !== 'extractor'}>
          <ExtractorWorkbench
            sites={sites}
            selectedSiteId={selectedSiteId}
            onSelectSite={setSelectedSiteId}
            onAddSites={handleAddSites}
            onUpdateSite={handleUpdateSite}
            onDeleteSite={handleDeleteSite}
            onGoToRepo={() => handleSelectTab('repo')}
            otherWorkspaces={otherWorkspaces}
            onTransferSite={handleTransferSite}
            memoryRecords={siteMemoryRecords}
            pendingAutoRun={pendingAutoRun}
            onConsumePendingAutoRun={() => setPendingAutoRun(null)}
            onMemorizeSite={handleMemorizeSite}
            onSyncSiteMemorySearch={handleSyncSiteMemorySearch}
            onGoToMemory={() => handleSelectTab('memory')}
            globalProxyEnabled={proxyConfig.enabled}
            onToggleSiteProxy={handleToggleSiteProxy}
            onOpenProxySettings={() => setProxyModalOpen(true)}
            onRecordWatchHistory={handleRecordWatchHistory}
            onUpdateWatchProgress={handleUpdateWatchProgress}
            onCatalogPostersResolved={handleCatalogPostersResolved}
            pendingHistoryInspect={pendingHistoryInspect}
            onConsumePendingHistoryInspect={() => setPendingHistoryInspect(null)}
            onRegisterSeriesController={handleRegisterSeriesController}
            onOpenGlobalPlayer={handleOpenGlobalPlayer}
            activeGlobalStreamUrl={historyPlayerState?.rawUrl || null}
            activeGlobalStreamReady={globalPlayerReady}
            historyCount={watchHistory.length}
            onOpenHistoryDrawer={() => {
              setHistoryDrawerOpen(true);
              setHistoryDrawerOpenRev((n) => n + 1);
            }}
          />
        </div>

        {/* Unified GPU-composited sheet: attached VideoTitleInfoCard + remaining Watch History */}
        {historyPlayerState?.youtubeMode && (() => {
          const activeId = historyPlayerState.historyId || historyPlayerState.item?.id || null;
          const liveItem = activeId
            ? watchHistory.find((h) => h.id === activeId) || historyPlayerState.item
            : historyPlayerState.item;
          const activeCatalog =
            historyPlayerState.seriesCatalog ||
            (liveItem ? getSeriesCatalogForItem(liveItem) : undefined);
          const activeEpUrl =
            historyPlayerState.activeDetailUrl || liveItem?.detailUrl || historyPlayerState.pageUrl;
          const cachedEpUrls = seriesControllerRef.current?.getCachedEpisodeUrls(
            historyPlayerState.siteId || liveItem?.siteId,
            activeCatalog
          );
          return (
            <div
              ref={companionPanelRef}
              data-testid="yt-companion-history-panel"
              style={{
                top: `${companionTopPx}px`,
                transformOrigin: 'top center',
                opacity: historyPlayerState.youtubeMinimized ? 0 : 1,
                pointerEvents: historyPlayerState.youtubeMinimized ? 'none' : 'auto',
                transform: historyPlayerState.youtubeMinimized
                  ? 'translate3d(0, 52px, 0) scale(1)'
                  : 'translate3d(0, 0px, 0) scale(1)',
                willChange: 'transform, opacity',
              }}
              className="fixed left-0 right-0 bottom-0 z-[36] overflow-y-auto overscroll-contain bg-slate-50"
            >
              <VideoTitleInfoCard
                title={historyPlayerState.title}
                item={liveItem}
                allItems={watchHistory}
                globalProxyEnabled={proxyConfig.enabled}
                isActiveDocked={Boolean(
                  historyPlayerState.youtubeMode && !historyPlayerState.youtubeMinimized
                )}
                seriesCatalog={activeCatalog}
                activeEpisodeUrl={activeEpUrl}
                cachedEpisodeUrls={cachedEpUrls}
                busyEpisodeUrls={busyEpisodeUrls}
                onSelectEpisode={
                  activeCatalog
                    ? (ep, sourceLabel) =>
                        handleSelectSeriesEpisode(ep, sourceLabel, {
                          siteId: historyPlayerState.siteId || liveItem?.siteId,
                          catalog: activeCatalog,
                          baseTitle: liveItem?.title || historyPlayerState.title,
                          posterUrl: liveItem?.posterUrl,
                        })
                    : undefined
                }
                getDrawerTopPx={() => {
                  const panelTop = companionPanelRef.current
                    ? parseFloat(companionPanelRef.current.style.top)
                    : NaN;
                  if (Number.isFinite(panelTop) && panelTop > 0) return Math.round(panelTop);
                  return Math.round(lastCompanionTopRef.current || companionTopPx);
                }}
                onUpdateTags={handleUpdateWatchHistoryTags}
                onOpenInWorkbench={(it) => {
                  setHistoryPlayerState((prev) =>
                    prev ? { ...prev, youtubeMinimized: true, pinnedFloating: true } : prev
                  );
                  handleOpenHistoryInWorkbench(it);
                }}
                onOpenInBrowser={() => {
                  const targetUrl =
                    historyPlayerState.pageUrl ||
                    (liveItem ? getResumeTargetPageUrl(liveItem) : null);
                  if (targetUrl) {
                    void handleOpenHistoryInBrowser(targetUrl, historyPlayerState.useProxy);
                  }
                }}
                onEnterFullscreen={() => playerRef.current?.enterFullscreen('landscape_fs')}
                onMinimize={() => playerRef.current?.minimize()}
                onPullDownStart={handleTitleCardPullStart}
                onPullDownMove={handleTitleCardPullMove}
                onPullDownEnd={handleTitleCardPullEnd}
              />

              <div className="max-w-7xl mx-auto px-3 sm:px-6 pt-3 pb-10 animate-sf-yt-list-enter">
                <WatchHistoryView
                  companionMode
                  excludeItemId={activeId}
                  items={watchHistory}
                  globalProxyEnabled={proxyConfig.enabled}
                  activePlayingId={activeId}
                  resumeStatus={historyResumeStatus}
                  posterSyncVersionByHost={posterSyncVersionByHost}
                  getSeriesCatalogForItem={getSeriesCatalogForItem}
                  onRequestSeriesCatalog={ensureSeriesCatalogForItem}
                  cachedEpisodeUrls={cachedEpUrls}
                  busyEpisodeUrls={busyEpisodeUrls}
                  onSelectSeriesEpisode={(ep, sourceLabel, it, cat) => {
                    void handleSelectSeriesEpisode(ep, sourceLabel, {
                      siteId: it.siteId,
                      catalog: cat,
                      baseTitle: it.title,
                      posterUrl: it.posterUrl,
                    });
                  }}
                  getDetailAnchorTopPx={() => {
                    const panelTop = companionPanelRef.current
                      ? parseFloat(companionPanelRef.current.style.top)
                      : NaN;
                    if (Number.isFinite(panelTop) && panelTop > 0) return Math.round(panelTop);
                    return Math.round(lastCompanionTopRef.current || companionTopPx);
                  }}
                  onResumePlay={(item, opts) => void handleResumeWatchHistory(item, opts)}
                  onOpenInWorkbench={(it) => {
                    setHistoryPlayerState((prev) =>
                      prev ? { ...prev, youtubeMinimized: true, pinnedFloating: true } : prev
                    );
                    handleOpenHistoryInWorkbench(it);
                  }}
                  onOpenInBrowser={(url, useProxy) => void handleOpenHistoryInBrowser(url, useProxy)}
                  onPosterResolved={handleHistoryPosterResolved}
                  onUpdateTags={handleUpdateWatchHistoryTags}
                  onExportHistory={() => void handleExportWatchHistory()}
                  onDeleteItem={handleDeleteWatchHistoryItem}
                  onClearAll={handleClearWatchHistory}
                  onGoToExtractor={() => {
                    setHistoryPlayerState((prev) =>
                      prev ? { ...prev, youtubeMinimized: true, pinnedFloating: true } : prev
                    );
                    setActiveTab('extractor');
                  }}
                />
              </div>
            </div>
          );
        })()}

        {activeTab === 'memory' && (
          <SiteMemoryView
            records={siteMemoryRecords}
            nonEmptyRepoCount={nonEmptyWorkspaces.length}
            totalSiteCount={totalNonEmptySites}
            isExportingBackup={isExportingBackup}
            isRestoringBackup={isRestoringBackup}
            onExportBackup={() => void handleExportFullBackup()}
            onOpenRestore={handleOpenRestorePicker}
            onApplyToWorkspace={handleApplyMemoryToWorkspace}
            onRunAutoVerify={handleRunAutoVerifyFromMemory}
            onDeleteRecord={handleDeleteMemoryRecord}
            onGoToExtractor={() => handleSelectTab('extractor')}
            globalProxyEnabled={proxyConfig.enabled}
            unsyncedVerifiedCount={unsyncedVerifiedCount}
            onSyncVerifiedSites={handleSyncVerifiedSites}
          />
        )}

        {activeTab === 'repo' && (
          <RepoStudio
            config={config}
            onChangeConfig={handleChangeConfig}
            sites={sites}
            repoJson={repoJson}
            pluginsJson={pluginsJson}
            sourcesJson={sourcesJson}
            issues={validationIssues}
            onExportZip={handleExportZip}
            onImportRepoFile={(file) => void handlePickBackupFile(file)}
            isImportingRepo={isRestoringBackup}
            isExporting={isExporting}
            onGoToAndroid={() => handleSelectTab('android')}
            onNotify={(msg) => showNotice(msg, true)}
          />
        )}

        {/* Keep mounted from startup so GitHub auth detection finishes before opening the tab */}
        <div
          className={activeTab === 'android' ? undefined : 'hidden'}
          aria-hidden={activeTab !== 'android'}
        >
          <AndroidImportGuide
            config={config}
            sites={sites}
            repoJson={repoJson}
            pluginsJson={pluginsJson}
            sourcesJson={sourcesJson}
            repoName={activeWorkspace.githubRepoName}
            onRepoNameChange={handleChangeRepoName}
            githubSyncResult={githubSyncResult}
            onGitHubSynced={handleGitHubSynced}
            hostedResult={hostedResult}
            onHostedCreated={handleHostedCreated}
            onExportZip={handleExportZip}
            isExporting={isExporting}
            appUpdate={{
              currentVersion,
              updateRepo,
              onChangeUpdateRepo: handleChangeUpdateRepo,
              autoCheckEnabled,
              onToggleAutoCheck: handleToggleAutoCheck,
              checkResult: updateCheckResult,
              checking: checkingUpdate,
              onCheckNow: (repoOverride) => void runAppUpdateCheck({ repoOverride, silent: false }),
              onOpenUpdateModal: () => setUpdateModalOpen(true),
            }}
            cloudSync={{
              workspaces,
              activeWorkspaceId,
              memoryRecords: siteMemoryRecords,
              watchHistory,
              onApplyPullResult: ({
                pulled,
                mode,
                includeWorkspaces,
                includeMemory,
                includeHistory,
              }: {
                pulled: GitHubCloudPullResult;
                mode: UnifiedRestoreMode;
                includeWorkspaces: boolean;
                includeMemory: boolean;
                includeHistory: boolean;
              }) => {
                const applied = applyCloudSyncPull({
                  localWorkspaces: workspaces,
                  localActiveWorkspaceId: activeWorkspaceId,
                  localMemoryRecords: siteMemoryRecords,
                  localWatchHistory: watchHistory,
                  localTagColorMap: loadTagColorMap(),
                  pulled,
                  mode,
                  includeWorkspaces,
                  includeMemory,
                  includeHistory,
                });
                if (includeWorkspaces) {
                  setWorkspaces(applied.workspaces);
                  setActiveWorkspaceId(applied.activeWorkspaceId);
                  const nextActive =
                    applied.workspaces.find((w) => w.id === applied.activeWorkspaceId) ||
                    applied.workspaces[0];
                  setSelectedSiteId(nextActive?.sites[0]?.id ?? null);
                }
                if (includeMemory) {
                  setSiteMemoryRecords(applied.memoryRecords);
                }
                if (includeHistory) {
                  setWatchHistory(applied.watchHistory);
                  saveTagColorMap(applied.tagColorMap);
                }
                return applied.summary;
              },
              onNotify: (msg) => showNotice(msg, true),
            }}
          />
        </div>
      </main>

      {updateCheckResult?.status === 'update_available' && updateCheckResult.latest && (
        <UpdatePromptModal
          open={updateModalOpen}
          current={currentVersion}
          latest={updateCheckResult.latest}
          onClose={() => setUpdateModalOpen(false)}
          onSkipVersion={handleSkipUpdateVersion}
        />
      )}

      <BackupRestoreModal
        open={Boolean(restoreModalState)}
        parsed={restoreModalState?.parsed || null}
        fileName={restoreModalState?.fileName || ''}
        workspaces={workspaces}
        activeWorkspaceLabel={activeWorkspace.label}
        onClose={() => setRestoreModalState(null)}
        onConfirm={handleConfirmBackupRestore}
      />

      <ProxySettingsModal
        open={proxyModalOpen}
        config={proxyConfig}
        workspaceLabel={activeWorkspace.label}
        proxySiteCount={sites.filter((s) => isSiteProxyEnabled(s)).length}
        directSiteCount={sites.filter((s) => !isSiteProxyEnabled(s)).length}
        onClose={() => setProxyModalOpen(false)}
        onSave={handleSaveProxyConfig}
        onBulkSetWorkspaceProxy={handleBulkSetWorkspaceProxy}
      />

      <HistoryBottomSheet
        open={historyDrawerOpen}
        onClose={() => setHistoryDrawerOpen(false)}
        count={watchHistory.length}
      >
        <WatchHistoryView
          items={watchHistory}
          openRevision={historyDrawerOpenRev}
          globalProxyEnabled={proxyConfig.enabled}
          activePlayingId={historyPlayerState?.historyId || historyPlayerState?.item?.id || null}
          resumeStatus={historyResumeStatus}
          posterSyncVersionByHost={posterSyncVersionByHost}
          getSeriesCatalogForItem={getSeriesCatalogForItem}
          onRequestSeriesCatalog={ensureSeriesCatalogForItem}
          busyEpisodeUrls={busyEpisodeUrls}
          onSelectSeriesEpisode={(ep, sourceLabel, it, cat) => {
            void handleSelectSeriesEpisode(ep, sourceLabel, {
              siteId: it.siteId,
              catalog: cat,
              baseTitle: it.title,
              posterUrl: it.posterUrl,
            });
          }}
          onResumePlay={(item, opts) => void handleResumeWatchHistory(item, opts)}
          onOpenInWorkbench={(it) => {
            setHistoryDrawerOpen(false);
            handleOpenHistoryInWorkbench(it);
          }}
          onOpenInBrowser={(url, useProxy) => void handleOpenHistoryInBrowser(url, useProxy)}
          onPosterResolved={handleHistoryPosterResolved}
          onUpdateTags={handleUpdateWatchHistoryTags}
          onExportHistory={() => void handleExportWatchHistory()}
          onDeleteItem={handleDeleteWatchHistoryItem}
          onClearAll={handleClearWatchHistory}
          onGoToExtractor={() => {
            setHistoryDrawerOpen(false);
            setActiveTab('extractor');
          }}
        />
      </HistoryBottomSheet>
      <footer className="border-t border-slate-200 bg-white">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
          <span>云流源工坊 · 面向 CloudStream v3 的自动化视频源提取与仓库生成工具</span>
          <div className="flex items-center gap-4">
            <a
              href="/api/app-icon?download=1"
              download="cloudstream-forge-icon.png"
              className="hover:text-slate-800 transition-colors"
            >
              下载应用图标
            </a>
            <a
              href="https://cloudstreamrepo.com/download.html"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-slate-800 transition-colors"
            >
              CloudStream 客户端下载
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}


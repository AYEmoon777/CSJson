import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Code2,
  Compass,
  Copy,
  ExternalLink,
  Film,
  Globe,
  History,
  Home,
  Info,
  Loader2,
  Lock,
  MinusCircle,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  Unlock,
  Video,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  ALL_TV_TYPES,
  type CapturedStreamHeaders,
  type ExtractedSiteProfile,
  type ExtractionErrorItem,
  type ExtractionToolStep,
  type PlaybackVerificationSummary,
  type SiteMemoryRecord,
  type TvType,
  type VerifiedStreamRoute,
  type VideoDetailMetadata,
} from '../types/cloudstream';
import { apiUrl } from '../lib/api';
import {
  classifyTvType,
  isNonVideoCardUrl,
  isUiOrAccountNoiseTitle,
  normalizeHomePageUrl,
  parseUrlBatch,
  proofreadCategories,
  resolveSiteHomeUrl,
} from '../lib/extractor';
import { SAMPLE_SITE_FIXTURES } from '../lib/sampleFixtures';
import {
  buildMediaProxyUrl,
  ensureMediaProxySession,
  extractHtmlLocally,
  extractUrlsSmart,
  fastDecryptEpisodeSmart,
  probeStreamLatencySmart,
  sniffSearchDirectoriesSmart,
  testSiteSearchSmart,
  verifySitePlaybackSmart,
} from '../lib/clientExtract';
import {
  buildEncodedSearchUrl,
  isAdOrNoiseTitle,
  matchesSearchQuery,
  parseSearchResponse,
  pickSuggestedKeywords,
  urlMatchesDetailQuery,
  type LiveSearchTestResult,
  type SearchDirectoryProbeAttempt,
  type SniffSearchDirectoriesResult,
} from '../lib/searchEngine';
import {
  isLikelyAdOrPreviewStreamUrl,
  rankAndFilterExtractedStreams,
  resolveBestBrowserStreamHeaders,
} from '../lib/autoDecrypt';
import {
  formatDurationLabel,
  isDisguisedStreamRoute,
  isGenericOrLanguageTitle,
} from '../lib/playbackVerifier';
import { formatVideoSpecDetails } from '../lib/videoSpecs';
import {
  buildProfileFromJsonPayload,
  extractEmbeddedStructuredData,
  isAntiBotChallengeHtml,
  parseCurlCommand,
} from '../lib/fallbackExtract';
import {
  getEphemeralHostSession,
  getHostSessionStatus,
  isMediaResourceUrl,
  isNativeAutoChallengeAvailable,
  isNativeBrowserAvailable,
  isNativePlaybackSniffAvailable,
  launchExternalPlayer,
  listAvailableExternalPlayers,
  openNativeBrowser,
  sniffNativePlayback,
  solveNativeChallenge,
} from '../lib/nativeBrowser';
import {
  clearDefaultExternalPlayer,
  loadDefaultExternalPlayer,
  PRESET_EXTERNAL_PLAYERS,
  saveDefaultExternalPlayer,
  type ExternalPlayerApp,
} from '../lib/externalPlayer';
import { AutoPipelinePanel } from './AutoPipelinePanel';
import { DebugLogConsole } from './DebugLogConsole';
import { InAppBrowser, type InAppBrowserCapture } from './InAppBrowser';
import { PlaybackPreviewPlayer } from './PlaybackPreviewPlayer';
import { SeriesEpisodePanel } from './SeriesEpisodePanel';
import { SiteCheckBadges } from './SiteCheckBadges';
import { SliceLightboxModal } from './SliceLightboxModal';
import { PannableCoverImage, SmartPosterImage } from './SmartPosterImage';
import { VideoPreviewReel } from './VideoPreviewReel';
import { VideoSliceStrip } from './VideoSliceStrip';
import { getNativeHttpClient } from '../lib/hlsNativeBridge';
import {
  generateVideoPreviewReel,
  revokePreviewReel,
  type GeneratedPreviewReel,
  type PreviewGenerationProgress,
  type PreviewMode,
} from '../lib/videoPreview';
import {
  captureVideoFrameSlices,
  revokeSliceItems,
  SLICE_INITIAL_COUNT,
  type SliceCaptureRange,
  type SlicePresetMode,
  type VideoSliceItem,
} from '../lib/videoSlices';
import { matchEpisodeLocation, mergeSeriesCatalogs } from '../lib/seriesTemplate';
import { deriveSeriesKey } from '../lib/watchHistory';
import {
  findMatchingSiteMemory,
  isSitePlayableVerified,
  isSitePlaybackTrailerOnly,
  isSiteSearchVerified,
  normalizeSiteHost,
} from '../lib/siteMemory';
import { buildProxyRequestHeaders, isSiteProxyEnabled } from '../lib/proxyConfig';
import {
  clampSearchPageSize,
  createAsyncVerifyPool,
  DEFAULT_SEARCH_PAGE_SIZE,
  DEFAULT_VERIFY_CONCURRENCY,
  formatLatencyLabel,
  getLatencyTone,
  getRouteTotalLatencyMs,
  MAX_SEARCH_PAGE_SIZE,
  mergeProbedRouteResult,
  QueueCancelledError,
  rankRoutesBySpeedAndQuality,
  runSilentBatchSniff,
  type VerifyQueueSnapshot,
} from '../lib/verifyQueue';
import {
  buildSilentSniffRoutes,
  mergeSilentSniffProbeRoute,
  shouldPreferDirectSilentSniff,
  shouldPromptVisibleChallengeBrowser,
  SILENT_SNIFF_TEMPLATE_DEFAULTS,
  summarizeSilentSniffVerification,
} from '../lib/silentSniffTemplate';
import heroPrismArtwork from '../assets/images/studio_optical_prism_1797802232618.jpg';

const COPY_SOURCE_BOOKMARKLET = `javascript:(function(){var h=document.documentElement.outerHTML;if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(h).then(function(){alert('已复制当前网页完整源码，请切回云流源工坊粘贴');}).catch(function(){prompt('请全选复制网页源码：',h);});}else{prompt('请全选复制网页源码：',h);}})();`;

function withUiTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (val) => {
        window.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export interface WorkbenchSeriesController {
  playEpisode: (params: {
    episode: import('../types/cloudstream').SeriesEpisodeItem;
    sourceLabel: string;
    siteId?: string;
    catalog?: import('../types/cloudstream').SeriesCatalog;
    baseTitle?: string;
    posterUrl?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  getCachedEpisodeUrls: (
    siteId: string | undefined,
    catalog: import('../types/cloudstream').SeriesCatalog | undefined
  ) => Set<string>;
  fetchCatalogForUrl?: (
    detailUrl: string,
    siteId?: string
  ) => Promise<import('../types/cloudstream').SeriesCatalog | undefined>;
}

interface ExtractorWorkbenchProps {
  sites: ExtractedSiteProfile[];
  selectedSiteId: string | null;
  onSelectSite: (id: string) => void;
  onAddSites: (newSites: ExtractedSiteProfile[]) => void;
  onUpdateSite: (id: string, updater: (site: ExtractedSiteProfile) => ExtractedSiteProfile) => void;
  onDeleteSite: (id: string) => void;
  onGoToRepo: () => void;
  otherWorkspaces?: Array<{ id: string; label: string; category: string }>;
  onTransferSite?: (siteId: string, targetWorkspaceId: string, mode: 'move' | 'copy') => void;
  memoryRecords?: SiteMemoryRecord[];
  pendingAutoRun?: { url: string; query?: string; triggerId: number } | null;
  onConsumePendingAutoRun?: () => void;
  onMemorizeSite?: (site: ExtractedSiteProfile) => void;
  onSyncSiteMemorySearch?: (site: ExtractedSiteProfile) => void;
  onGoToMemory?: () => void;
  globalProxyEnabled?: boolean;
  onToggleSiteProxy?: (siteId: string) => void;
  onOpenProxySettings?: () => void;
  onRecordWatchHistory?: (input: import('../lib/watchHistory').WatchHistoryUpsertInput) => string;
  onUpdateWatchProgress?: (
    id: string,
    currentTimeSeconds: number,
    durationSeconds?: number,
    extras?: { resolutionLabel?: string }
  ) => void;
  onCatalogPostersResolved?: (
    siteUrl: string,
    entries: Array<{ url?: string; title?: string; posterUrl?: string }>
  ) => void;
  pendingHistoryInspect?: { detailUrl?: string; siteUrl?: string; triggerId: number } | null;
  onConsumePendingHistoryInspect?: () => void;
  historyCount?: number;
  onOpenHistoryDrawer?: () => void;
  onRegisterSeriesController?: (ctrl: WorkbenchSeriesController | null) => void;
  onOpenGlobalPlayer?: (session: {
    src: string;
    rawUrl: string;
    streamType: 'hls' | 'mp4' | 'dash';
    title: string;
    requestHeaders?: CapturedStreamHeaders;
    embedUrl?: string;
    pageUrl?: string;
    useProxy: boolean;
    initialSeekSeconds?: number;
    historyId?: string;
    historyItem?: import('../lib/watchHistory').WatchHistoryItem;
    seriesCatalog?: import('../types/cloudstream').SeriesCatalog;
    activeDetailUrl?: string;
    siteId?: string;
    episodeLabel?: string;
    lineName?: string;
    seriesKey?: string;
  }) => void;
  activeGlobalStreamUrl?: string | null;
  activeGlobalStreamReady?: boolean;
}

type InputMode = 'auto' | 'url' | 'html';

const SEARCH_PAGE_SIZE_STORAGE_KEY = 'cloudstream_forge_search_page_size_v1';
const SEARCH_PAGE_SIZE_PRESETS = [5, 10, 15, 20];

interface CachedVideoPlayback {
  siteId: string;
  detailUrl: string;
  title: string;
  posterUrl?: string;
  metadata?: VideoDetailMetadata;
  verification: PlaybackVerificationSummary;
  logs: string[];
  mediaProxyToken?: string;
  cachedAt: number;
}

export function ExtractorWorkbench({
  sites,
  selectedSiteId,
  onSelectSite,
  onAddSites,
  onUpdateSite,
  onDeleteSite,
  onGoToRepo,
  otherWorkspaces = [],
  onTransferSite,
  memoryRecords = [],
  pendingAutoRun = null,
  onConsumePendingAutoRun,
  onMemorizeSite,
  onSyncSiteMemorySearch,
  onGoToMemory,
  globalProxyEnabled = false,
  onToggleSiteProxy,
  onRecordWatchHistory,
  onUpdateWatchProgress,
  onCatalogPostersResolved,
  pendingHistoryInspect = null,
  onConsumePendingHistoryInspect,
  historyCount = 0,
  onOpenHistoryDrawer,
  onRegisterSeriesController,
  onOpenGlobalPlayer,
  activeGlobalStreamUrl = null,
  activeGlobalStreamReady = false,
}: ExtractorWorkbenchProps) {
  const [inlinePreviewReadyUrl, setInlinePreviewReadyUrl] = useState<string | null>(null);
  const [newCatName, setNewCatName] = useState('');
  const [newCatPath, setNewCatPath] = useState('');
  const [proofreadNote, setProofreadNote] = useState<string | null>(null);
  const [inputMode, setInputMode] = useState<InputMode>('url');
  const [urlBatchText, setUrlBatchText] = useState('');
  const [includeDetailProbe, setIncludeDetailProbe] = useState(true);

  const [htmlSiteUrl, setHtmlSiteUrl] = useState('');
  const [htmlSource, setHtmlSource] = useState('');
  const [browserUrl, setBrowserUrl] = useState<string | null>(null);
  const [browserVerifyOnly, setBrowserVerifyOnly] = useState(false);
  const pendingAutoBrowserCbRef = useRef<
    | ((capture: {
        url: string;
        title?: string;
        html: string;
        cookies?: string;
        userAgent?: string;
        capturedStreams?: InAppBrowserCapture['capturedStreams'];
      }) => void)
    | null
  >(null);

  useEffect(() => {
    if (pendingAutoRun?.url) {
      setInputMode('auto');
    }
  }, [pendingAutoRun?.triggerId, pendingAutoRun?.url]);

  useEffect(() => {
    if (!pendingHistoryInspect) return;
    if (pendingHistoryInspect.detailUrl) {
      setVerifyDetailUrl(pendingHistoryInspect.detailUrl);
      setSelectedVideoUrl(pendingHistoryInspect.detailUrl);
      focusedVideoUrlRef.current = pendingHistoryInspect.detailUrl;
      const hitSite = sitesRef.current.find(
        (s) =>
          (pendingHistoryInspect.siteUrl && s.mainUrl === pendingHistoryInspect.siteUrl) ||
          (pendingHistoryInspect.detailUrl && pendingHistoryInspect.detailUrl.startsWith(s.mainUrl))
      );
      if (hitSite) {
        onSelectSite(hitSite.id);
      }
    }
    onConsumePendingHistoryInspect?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingHistoryInspect?.triggerId]);

  const sitesRef = useRef(sites);
  sitesRef.current = sites;
  const memoryRecordsRef = useRef(memoryRecords);
  memoryRecordsRef.current = memoryRecords;
  const activeSeriesCatalogRef = useRef<{ siteId: string; catalog: import('../types/cloudstream').SeriesCatalog } | null>(null);

  const selectedSiteProxyFlag = sites.find((s) => s.id === selectedSiteId)?.useProxy;
  useEffect(() => {
    // Invalidate cached media-proxy tokens whenever global or per-site proxy policy changes
    setMediaProxyToken(undefined);
    setVideoPlaybackCache((prev) => {
      let changed = false;
      const next: Record<string, CachedVideoPlayback> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v.mediaProxyToken && (!selectedSiteId || v.siteId === selectedSiteId)) {
          changed = true;
          next[k] = { ...v, mediaProxyToken: undefined };
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
  }, [globalProxyEnabled, selectedSiteProxyFlag, selectedSiteId]);
  const [isFetchingHtml, setIsFetchingHtml] = useState(false);
  const [htmlHint, setHtmlHint] = useState<string | null>(null);
  const [copiedBookmarklet, setCopiedBookmarklet] = useState(false);

  // Ephemeral single-request headers (never saved to localStorage, JSON, or GitHub)
  const [showAdvancedHeaders, setShowAdvancedHeaders] = useState(false);
  const [customCookie, setCustomCookie] = useState('');
  const [customCookieHost, setCustomCookieHost] = useState<string | null>(null);
  const [customReferer, setCustomReferer] = useState('');
  const [customUserAgent, setCustomUserAgent] = useState('');
  const customCookieRef = useRef('');
  const customRefererRef = useRef('');
  const customUserAgentRef = useRef('');
  customCookieRef.current = customCookie;
  customRefererRef.current = customReferer;
  customUserAgentRef.current = customUserAgent;
  const [sessionNowTick, setSessionNowTick] = useState(() => Date.now());
  const [isReverifyingChallenge, setIsReverifyingChallenge] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setSessionNowTick(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const [showTrace, setShowTrace] = useState(false);
  const [showExtractGuide, setShowExtractGuide] = useState(false);
  const [showSiteListMobile, setShowSiteListMobile] = useState(true);
  const [showToolSteps, setShowToolSteps] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [showBasicMeta, setShowBasicMeta] = useState(true);
  const [showSelectors, setShowSelectors] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [showCategories, setShowCategories] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [heroImageError, setHeroImageError] = useState(false);
  const [isExtracting, setIsExtracting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [extractErrors, setExtractErrors] = useState<ExtractionErrorItem[]>([]);
  const [searchFilter, setSearchFilter] = useState('');
  const [searchTestQuery, setSearchTestQuery] = useState('');
  const [keywordBatchIndex, setKeywordBatchIndex] = useState(0);
  const [isTestingSearch, setIsTestingSearch] = useState(false);
  const [searchTestResult, setSearchTestResult] = useState<LiveSearchTestResult | null>(null);
  const [searchTestError, setSearchTestError] = useState<string | null>(null);

  const [isSniffingSearch, setIsSniffingSearch] = useState(false);
  const [sniffResult, setSniffResult] = useState<SniffSearchDirectoriesResult | null>(null);
  const [sniffAutoSwitched, setSniffAutoSwitched] = useState<string | null>(null);
  const [showFailedSniffAttempts, setShowFailedSniffAttempts] = useState(false);

  const [verifyDetailUrl, setVerifyDetailUrl] = useState('');
  const [enableBrowserSniff, setEnableBrowserSniff] = useState(true);
  const [verifyQueueSnap, setVerifyQueueSnap] = useState<VerifyQueueSnapshot>({
    activeKeys: [],
    queuedKeys: [],
    totalActive: 0,
    totalQueued: 0,
  });
  const [verifyErrorsByKey, setVerifyErrorsByKey] = useState<Record<string, string>>({});
  const [playbackVerifyError, setPlaybackVerifyError] = useState<string | null>(null);
  const [playbackVerifyLogs, setPlaybackVerifyLogs] = useState<string[]>([]);
  const [showPlaybackLogs, setShowPlaybackLogs] = useState(false);
  const [showFilteredSamples, setShowFilteredSamples] = useState(false);
  const verifyPoolRef = useRef(
    createAsyncVerifyPool<void>({ concurrency: DEFAULT_VERIFY_CONCURRENCY })
  );
  const focusedVideoUrlRef = useRef<string | null>(null);
  const videoPlaybackCacheRef = useRef<Record<string, CachedVideoPlayback>>({});
  const prefetchInFlightRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    return verifyPoolRef.current.subscribe(setVerifyQueueSnap);
  }, []);
  const [mediaProxyToken, setMediaProxyToken] = useState<string | undefined>(undefined);
  const [appliedPlaybackPatch, setAppliedPlaybackPatch] = useState(false);
  const [copiedRouteIdx, setCopiedRouteIdx] = useState<number | null>(null);
  const [copiedDetailUrl, setCopiedDetailUrl] = useState(false);
  const [selectedRouteTabIdx, setSelectedRouteTabIdx] = useState<number>(0);
  const [unlockedDetailUrls, setUnlockedDetailUrls] = useState<Record<string, boolean>>({});
  const [sortSearchByLatency, setSortSearchByLatency] = useState<boolean>(false);
  const [isBatchSpeedTesting, setIsBatchSpeedTesting] = useState<boolean>(false);
  const [batchSpeedProgress, setBatchSpeedProgress] = useState<{ done: number; total: number } | null>(null);
  const [silentBatchSniffEnabled, setSilentBatchSniffEnabled] = useState<boolean>(true);
  const [silentSniffProgress, setSilentSniffProgress] = useState<{
    done: number;
    total: number;
    captured: number;
  } | null>(null);
  const [silentSniffChallengeUrl, setSilentSniffChallengeUrl] = useState<string | null>(null);
  const [silentSniffSummary, setSilentSniffSummary] = useState<string | null>(null);
  const silentSniffAbortRef = useRef(false);
  const [probingRouteUrls, setProbingRouteUrls] = useState<Record<string, boolean>>({});
  const [defaultExternalPlayer, setDefaultExternalPlayer] = useState<ExternalPlayerApp | null>(() =>
    loadDefaultExternalPlayer()
  );
  const [availableExternalPlayers, setAvailableExternalPlayers] = useState<ExternalPlayerApp[]>(
    PRESET_EXTERNAL_PLAYERS
  );
  const [isLoadingExternalPlayers, setIsLoadingExternalPlayers] = useState(false);
  const [playerPickerRouteIdx, setPlayerPickerRouteIdx] = useState<number | null>(null);
  const [playerActionNotice, setPlayerActionNotice] = useState<{
    routeIdx: number;
    text: string;
  } | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef(false);
  const [previewRoute, setPreviewRoute] = useState<{
    src: string;
    rawUrl: string;
    streamType: 'hls' | 'mp4' | 'dash';
    title: string;
    requestHeaders?: CapturedStreamHeaders;
    embedUrl?: string;
    pageUrl?: string;
    initialSeekSeconds?: number;
    historyId?: string;
  } | null>(null);

  // Silent lossless video frame slices keyed by siteId::detailUrl::streamUrl
  const [sliceStore, setSliceStore] = useState<
    Record<
      string,
      {
        items: VideoSliceItem[];
        durationSeconds?: number;
        error?: string | null;
      }
    >
  >({});
  const [sliceActiveKey, setSliceActiveKey] = useState<string | null>(null);
  const [sliceProgress, setSliceProgress] = useState<{
    done: number;
    total: number;
    timeLabel?: string;
  } | null>(null);
  const [sliceLightbox, setSliceLightbox] = useState<{
    key: string;
    index: number;
    title: string;
    pv: PlaybackVerificationSummary;
    route: VerifiedStreamRoute;
    originalIdx: number;
  } | null>(null);
  const sliceStoreRef = useRef(sliceStore);
  sliceStoreRef.current = sliceStore;
  const sliceAbortRef = useRef<AbortController | null>(null);
  const autoSliceTimerRef = useRef<number | null>(null);
  const autoStartedSliceKeysRef = useRef<Set<string>>(new Set());

  // Smart highlight stitched preview reels keyed by siteId::detailUrl::streamUrl
  const [previewReelStore, setPreviewReelStore] = useState<
    Record<
      string,
      {
        reel: GeneratedPreviewReel | null;
        error?: string | null;
      }
    >
  >({});
  const [previewReelActiveKey, setPreviewReelActiveKey] = useState<string | null>(null);
  const [previewReelProgress, setPreviewReelProgress] =
    useState<PreviewGenerationProgress | null>(null);
  const previewReelStoreRef = useRef(previewReelStore);
  previewReelStoreRef.current = previewReelStore;
  const previewReelAbortRef = useRef<AbortController | null>(null);

  // Ephemeral session cache: remembers clicked videos' posters and verified routes until app exit
  const [videoPlaybackCache, setVideoPlaybackCache] = useState<Record<string, CachedVideoPlayback>>({});
  const [selectedVideoUrl, setSelectedVideoUrl] = useState<string | null>(null);
  const [searchPage, setSearchPage] = useState(1);
  const [searchPageSize, setSearchPageSize] = useState<number>(() => {
    try {
      const raw = typeof window !== 'undefined' ? window.localStorage.getItem(SEARCH_PAGE_SIZE_STORAGE_KEY) : null;
      return raw ? clampSearchPageSize(raw) : DEFAULT_SEARCH_PAGE_SIZE;
    } catch {
      return DEFAULT_SEARCH_PAGE_SIZE;
    }
  });
  const [searchPageSizeDraft, setSearchPageSizeDraft] = useState<string>(() => {
    try {
      const raw = typeof window !== 'undefined' ? window.localStorage.getItem(SEARCH_PAGE_SIZE_STORAGE_KEY) : null;
      return String(raw ? clampSearchPageSize(raw) : DEFAULT_SEARCH_PAGE_SIZE);
    } catch {
      return String(DEFAULT_SEARCH_PAGE_SIZE);
    }
  });
  const [resolvedPosters, setResolvedPosters] = useState<Record<string, string>>({});
  useEffect(() => {
    videoPlaybackCacheRef.current = videoPlaybackCache;
  }, [videoPlaybackCache]);
  useEffect(() => {
    focusedVideoUrlRef.current = selectedVideoUrl;
  }, [selectedVideoUrl]);
  const updateSearchPageSize = (raw: number | string) => {
    const next = clampSearchPageSize(raw);
    setSearchPageSize(next);
    setSearchPageSizeDraft(String(next));
    setSearchPage(1);
    try {
      window.localStorage.setItem(SEARCH_PAGE_SIZE_STORAGE_KEY, String(next));
    } catch {
      // ignore storage quota errors
    }
  };
  const [expandedDescription, setExpandedDescription] = useState(false);
  const [homeEntryDraft, setHomeEntryDraft] = useState('');
  const [isReExtractingHome, setIsReExtractingHome] = useState(false);
  const [reExtractNotice, setReExtractNotice] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  const selectedSite = sites.find((s) => s.id === selectedSiteId) || sites[0] || null;
  useEffect(() => {
    silentSniffAbortRef.current = true;
    setSilentSniffProgress(null);
    setSilentSniffChallengeUrl(null);
    setSilentSniffSummary(null);
  }, [selectedSite?.id]);
  const activeSniffResult = sniffResult ?? selectedSite?.savedSniffResult ?? null;
  const suggestedKeywordPick = useMemo(
    () =>
      selectedSite
        ? pickSuggestedKeywords(selectedSite, {
            count: 3,
            batchIndex: keywordBatchIndex,
          })
        : { keywords: [], totalPool: 0, hasMore: false },
    [selectedSite, keywordBatchIndex]
  );
  const cacheKeyFor = (siteId: string, url: string) => `${siteId}::${url}`;
  const siteCachedVideos = selectedSite
    ? Object.values(videoPlaybackCache)
        .filter((entry) => entry.siteId === selectedSite.id)
        .sort((a, b) => b.cachedAt - a.cachedAt)
    : [];

  useEffect(() => {
    setSearchTestResult(null);
    setSearchTestError(null);
    setSearchPage(1);
    setSniffResult(null);
    setSniffAutoSwitched(null);
    setShowFailedSniffAttempts(false);
    setVerifyDetailUrl('');
    setSelectedVideoUrl(null);
    setPlaybackVerifyError(null);
    setPlaybackVerifyLogs([]);
    setShowPlaybackLogs(false);
    setMediaProxyToken(undefined);
    setAppliedPlaybackPatch(false);
    setPreviewRoute(null);
    setSliceLightbox(null);
    setPlayerPickerRouteIdx(null);
    setPlayerActionNotice(null);
    setResolvedPosters({});
    setExpandedDescription(false);
    setKeywordBatchIndex(0);
    setSearchTestQuery(selectedSite?.savedSniffResult?.query || '');
    setHomeEntryDraft(selectedSite?.homePageUrl || '');
    setReExtractNotice(null);
  }, [selectedSite?.id]);

  useEffect(() => {
    setHomeEntryDraft(selectedSite?.homePageUrl || '');
  }, [selectedSite?.homePageUrl]);

  useEffect(() => {
    setKeywordBatchIndex(0);
  }, [selectedSite?.extractedAt]);

  useEffect(() => {
    if (!onCatalogPostersResolved || !selectedSite?.mainUrl || !searchTestResult?.items?.length) {
      return;
    }
    const entries = searchTestResult.items
      .map((item) => ({
        url: item.url,
        title: item.title,
        posterUrl: resolvedPosters[item.url] || item.posterUrl || undefined,
      }))
      .filter((e) => Boolean(e.posterUrl || e.url));
    if (entries.length > 0) {
      onCatalogPostersResolved(selectedSite.mainUrl, entries);
    }
  }, [searchTestResult, resolvedPosters, selectedSite?.mainUrl, onCatalogPostersResolved]);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
      }
      if (autoSliceTimerRef.current !== null) {
        window.clearTimeout(autoSliceTimerRef.current);
        autoSliceTimerRef.current = null;
      }
      if (sliceAbortRef.current) {
        sliceAbortRef.current.abort();
        sliceAbortRef.current = null;
      }
      if (previewReelAbortRef.current) {
        previewReelAbortRef.current.abort();
        previewReelAbortRef.current = null;
      }
      Object.values(sliceStoreRef.current).forEach((entry) => {
        revokeSliceItems(entry.items);
      });
      Object.values(previewReelStoreRef.current).forEach((entry) => {
        revokePreviewReel(entry.reel);
      });
    };
  }, []);

  function compactSniffResultForStorage(
    res: SniffSearchDirectoriesResult
  ): SniffSearchDirectoriesResult {
    const trimAttempt = (a: SearchDirectoryProbeAttempt): SearchDirectoryProbeAttempt => ({
      ...a,
      sampleItems:
        a.status === 'verified' || a.status === 'partial'
          ? a.sampleItems.slice(0, 3).map((it) => ({
              title: it.title.slice(0, 80),
              url: it.url,
              posterUrl: '',
              badge: it.badge || '',
            }))
          : [],
    });
    return {
      ...res,
      bestAttempt: res.bestAttempt ? trimAttempt(res.bestAttempt) : undefined,
      attempts: res.attempts.slice(0, 20).map(trimAttempt),
      trace: res.trace.slice(0, 12),
    };
  }

  function upsertSearchToolStep(
    steps: ExtractionToolStep[] | undefined,
    status: ExtractionToolStep['status'],
    detail: string
  ): ExtractionToolStep[] {
    const nextStep: ExtractionToolStep = {
      id: 'search-probe',
      tool: '搜索接口自动嗅探与实测',
      status,
      detail,
    };
    const list = steps && steps.length > 0 ? [...steps] : [];
    const idx = list.findIndex((s) => s.id === 'search-probe');
    if (idx >= 0) {
      list[idx] = nextStep;
      return list;
    }
    return [...list, nextStep];
  }

  function buildDisplayToolSteps(site: ExtractedSiteProfile): ExtractionToolStep[] {
    if (site.toolSteps && site.toolSteps.length > 0) return site.toolSteps;
    const steps: ExtractionToolStep[] = [
      {
        id: 'fetch-dom',
        tool: '网页抓取与列表解析',
        status: site.matchedCardCount > 0 ? 'success' : 'failed',
        detail:
          site.matchedCardCount > 0
            ? `已解析 ${site.matchedCardCount} 张影片卡片、${site.categories.length} 个有效分类 · 类型：${site.cmsType}`
            : '首页未匹配到影片卡片，请重新提取或使用源码粘贴模式',
      },
      {
        id: 'auto-decrypt',
        tool: '多路动态播放器自动解密',
        status: site.dynamicPlayer
          ? site.streamHints.hasM3u8 || site.streamHints.hasMp4
            ? 'success'
            : 'partial'
          : 'skipped',
        detail: site.dynamicPlayer
          ? `${site.dynamicPlayer.method} ${site.dynamicPlayer.endpoint}（${site.dynamicPlayer.encryption}）${site.dynamicPlayer.embedHostHint ? ` → ${site.dynamicPlayer.embedHostHint}` : ''} · ${site.streamHints.playerPattern}`
          : `当前解析方式：${site.streamHints.playerPattern || '常规直链/Iframe'}`,
      },
      {
        id: 'search-probe',
        tool: '搜索接口自动嗅探与实测',
        status: site.searchConfig?.verified ? 'success' : 'failed',
        detail: site.searchConfig?.verified
          ? `${site.searchConfig.method} ${site.searchUrlTemplate}${site.searchConfig.paramName ? ` (${site.searchConfig.paramName})` : ''} 实测通过（命中 ${site.searchConfig.verifiedCount ?? 1} 条）`
          : `当前为默认模板 ${site.searchUrlTemplate}（待实测，点击下方「自动嗅探目录」验证）`,
      },
      ...(site.playbackVerification
        ? [
            {
              id: 'playback-verify',
              tool: '视频流解密与分片可播实测',
              status:
                site.playbackVerification.status === 'playable'
                  ? ('success' as const)
                  : site.playbackVerification.status === 'partial'
                    ? ('partial' as const)
                    : ('failed' as const),
              detail: site.playbackVerification.summaryText,
            },
          ]
        : []),
      {
        id: 'cs3-template',
        tool: '扩展端全套多路解密模板',
        status: 'success',
        detail:
          '已内置写入 .cs3：Base64-XOR · Packer 解包 · StreamTape · atob/fromCharCode · AES-CBC · data-api · 多线路故障切换 · WebView 兜底',
      },
    ];
    return steps;
  }

  function applySearchAttemptToSite(
    attempt: SearchDirectoryProbeAttempt,
    queryUsed: string,
    savedSniff?: SniffSearchDirectoriesResult
  ) {
    if (!selectedSite) return;
    if (selectedSite.searchTemplateLocked) {
      if (savedSniff) {
        onUpdateSite(selectedSite.id, (prev) => ({
          ...prev,
          savedSniffResult: savedSniff,
        }));
      }
      return;
    }
    let updatedSnapshot: ExtractedSiteProfile | null = null;
    onUpdateSite(selectedSite.id, (prev) => {
      if (prev.searchTemplateLocked) {
        return savedSniff ? { ...prev, savedSniffResult: savedSniff } : prev;
      }
      const next: ExtractedSiteProfile = {
        ...prev,
        searchUrlTemplate: attempt.template,
        apiEndpoint: attempt.discoveredApiEndpoint || prev.apiEndpoint,
        searchConfig: {
          ...prev.searchConfig,
          ...(attempt.discoveredConfig || {}),
          method: attempt.method,
          paramName: attempt.paramName,
          listItemSelector: attempt.matchedSelector || prev.searchConfig?.listItemSelector,
          responseType: attempt.responseType,
          verified: attempt.status === 'verified',
          verifiedQuery: queryUsed,
          verifiedCount: attempt.directMatchCount,
          detailUrlPattern: attempt.detailUrlPattern || prev.searchConfig?.detailUrlPattern,
        },
        ...(savedSniff ? { savedSniffResult: savedSniff } : {}),
        toolSteps: upsertSearchToolStep(
          prev.toolSteps,
          attempt.status === 'verified' ? 'success' : 'partial',
          `${attempt.method} ${attempt.template}${attempt.paramName ? ` (${attempt.paramName})` : ''} ${attempt.status === 'verified' ? '实测通过' : '部分匹配'} · 关键词「${queryUsed}」命中 ${attempt.directMatchCount}/${attempt.totalCount} 条`
        ),
      };
      updatedSnapshot = next;
      return next;
    });
    if (attempt.status === 'verified') {
      const syncTarget: ExtractedSiteProfile = updatedSnapshot || {
        ...selectedSite,
        searchUrlTemplate: attempt.template,
        searchConfig: {
          ...selectedSite.searchConfig,
          ...(attempt.discoveredConfig || {}),
          method: attempt.method,
          paramName: attempt.paramName,
          responseType: attempt.responseType,
          verified: true,
          verifiedQuery: queryUsed,
          verifiedCount: attempt.directMatchCount,
        },
      };
      onSyncSiteMemorySearch?.(syncTarget);
    }
  }

  function handleToggleSearchTemplateLock() {
    if (!selectedSite) return;
    const nextLocked = !selectedSite.searchTemplateLocked;
    let snapshot: ExtractedSiteProfile | null = null;
    onUpdateSite(selectedSite.id, (prev) => {
      const next: ExtractedSiteProfile = {
        ...prev,
        searchTemplateLocked: nextLocked ? true : undefined,
      };
      snapshot = next;
      return next;
    });
    setSniffAutoSwitched(null);
    if (nextLocked && snapshot && (snapshot as ExtractedSiteProfile).searchConfig?.verified) {
      onSyncSiteMemorySearch?.(snapshot);
    }
  }

  async function handleReExtractFromHomeEntry(overrideEntry?: string) {
    if (!selectedSite) return;
    const raw = overrideEntry !== undefined ? overrideEntry : homeEntryDraft;
    const normalized = normalizeHomePageUrl(raw, selectedSite.mainUrl);
    const targetUrl = normalized || selectedSite.mainUrl;

    setIsReExtractingHome(true);
    setReExtractNotice(null);
    try {
      const data = await withUiTimeout(
        extractUrlsSmart([targetUrl], includeDetailProbe, {
          customCookie,
          customReferer,
          customUserAgent,
          useProxy: isSiteProxyEnabled(selectedSite),
        }),
        42000,
        '按自定义首页入口抓取超时（42秒），请检查网络或改用内置浏览器抓源码'
      );
      const fresh = data.sites?.[0];
      if (!fresh) {
        const errMsg = data.errors?.[0]?.error || '未抓到有效站点数据，请确认该路径可直接访问';
        setReExtractNotice({ ok: false, text: errMsg });
        return;
      }

      let labelPath = '/';
      try {
        const u = new URL(targetUrl);
        labelPath = `${u.pathname || '/'}${u.search}`;
      } catch {
        labelPath = targetUrl;
      }

      onUpdateSite(selectedSite.id, (prev) => {
        const keepSearchLocked = Boolean(prev.searchTemplateLocked);
        return {
          ...prev,
          homePageUrl: normalized || undefined,
          categories: fresh.categories.length > 0 ? fresh.categories : prev.categories,
          selectors: fresh.matchedCardCount > 0 ? fresh.selectors : prev.selectors,
          sampleItems: fresh.sampleItems.length > 0 ? fresh.sampleItems : prev.sampleItems,
          matchedCardCount: fresh.matchedCardCount,
          streamHints: {
            hasM3u8: fresh.streamHints.hasM3u8 || prev.streamHints.hasM3u8,
            hasMp4: fresh.streamHints.hasMp4 || prev.streamHints.hasMp4,
            iframeHosts: Array.from(
              new Set([...fresh.streamHints.iframeHosts, ...prev.streamHints.iframeHosts])
            ).slice(0, 12),
            playerPattern: fresh.streamHints.playerPattern || prev.streamHints.playerPattern,
          },
          cmsType: fresh.cmsType && fresh.cmsType !== 'Custom' ? fresh.cmsType : prev.cmsType,
          apiEndpoint: fresh.apiEndpoint || prev.apiEndpoint,
          extractionStrategy: fresh.extractionStrategy || prev.extractionStrategy,
          warnings: fresh.warnings,
          extractedAt: fresh.extractedAt,
          fallbackTrace: [
            `按自定义首页入口 ${labelPath} 重新抓取完成（命中 ${fresh.matchedCardCount} 条样本、${fresh.categories.length} 个分类）`,
            ...(fresh.fallbackTrace || []),
          ],
          toolSteps: fresh.toolSteps || prev.toolSteps,
          ...(keepSearchLocked
            ? {
                searchUrlTemplate: prev.searchUrlTemplate,
                searchConfig: prev.searchConfig,
                searchTemplateLocked: true,
              }
            : prev.searchConfig?.verified
              ? {
                  searchUrlTemplate: prev.searchUrlTemplate,
                  searchConfig: prev.searchConfig,
                }
              : {}),
        };
      });
      setHomeEntryDraft(normalized);
      setReExtractNotice({
        ok: true,
        text: `已按 ${labelPath} 重新抓取：命中 ${fresh.matchedCardCount} 条样本、${fresh.categories.length} 个分类${selectedSite.searchTemplateLocked ? '（已保留锁定的搜索目录）' : ''}`,
      });
    } catch (err) {
      setReExtractNotice({
        ok: false,
        text: err instanceof Error ? err.message : '按自定义首页入口重新抓取失败',
      });
    } finally {
      setIsReExtractingHome(false);
    }
  }

  async function handleSniffSearchDirectories(overrideQuery?: string) {
    if (!selectedSite) return;
    const query = (overrideQuery ?? searchTestQuery).trim();
    if (overrideQuery !== undefined) {
      setSearchTestQuery(overrideQuery);
    }
    setIsSniffingSearch(true);
    setSearchTestError(null);
    setSniffAutoSwitched(null);
    setShowFailedSniffAttempts(false);
    try {
      const result = await withUiTimeout(
        sniffSearchDirectoriesSmart(selectedSite, query, {
          customCookie,
          customReferer,
          customUserAgent,
          useProxy: isSiteProxyEnabled(selectedSite),
        }),
        30000,
        '自动嗅探搜索目录超时（30秒），已自动停止'
      );
      const persistedSniff = compactSniffResultForStorage(result);
      setSniffResult(result);
      if (!query && result.query) {
        setSearchTestQuery(result.query);
      }
      if (result.bestAttempt && result.bestAttempt.status === 'verified') {
        if (selectedSite.searchTemplateLocked) {
          onUpdateSite(selectedSite.id, (prev) => ({
            ...prev,
            savedSniffResult: persistedSniff,
          }));
          setSniffAutoSwitched(null);
        } else {
          applySearchAttemptToSite(result.bestAttempt, result.query, persistedSniff);
          setSniffAutoSwitched(result.bestAttempt.template);
        }
      } else {
        onUpdateSite(selectedSite.id, (prev) => ({
          ...prev,
          savedSniffResult: persistedSniff,
          toolSteps: upsertSearchToolStep(
            prev.toolSteps,
            'failed',
            `已探测 ${result.testedCount} 个目录，暂未直接命中「${result.query}」`
          ),
        }));
      }
    } catch (err) {
      setSniffResult(null);
      setSearchTestError(
        err instanceof Error ? err.message : '自动嗅探搜索目录失败，请检查网络连接或目标站状态'
      );
    } finally {
      setIsSniffingSearch(false);
    }
  }

  async function handleTestSiteSearch(overrideQuery?: string) {
    if (!selectedSite) return;
    const query = (overrideQuery ?? searchTestQuery).trim();
    if (!query) {
      setSearchTestError('请输入要测试的中文或英文影视名称，例如：流浪地球、Avatar');
      return;
    }
    if (overrideQuery !== undefined) {
      setSearchTestQuery(overrideQuery);
    }
    setIsTestingSearch(true);
    setSearchTestError(null);
    try {
      const result = await withUiTimeout(
        testSiteSearchSmart(selectedSite, query, {
          customCookie,
          customReferer,
          customUserAgent,
          useProxy: isSiteProxyEnabled(selectedSite),
        }),
        34000,
        '搜索接口实测超时（34秒），已自动停止'
      );
      setSearchTestResult(result);
      setSearchPage(1);
      const effectiveMatched = result.directMatchCount > 0 || result.items.length > 0;
      if (effectiveMatched) {
        const isLocked = Boolean(selectedSite.searchTemplateLocked);
        const usedTpl = isLocked
          ? selectedSite.searchUrlTemplate
          : result.usedTemplate || selectedSite.searchUrlTemplate;
        const usedMethod = isLocked
          ? selectedSite.searchConfig?.method || 'GET'
          : result.usedMethod || selectedSite.searchConfig?.method || 'GET';
        const respType = isLocked
          ? selectedSite.searchConfig?.responseType || result.responseType || 'html'
          : result.responseType || selectedSite.searchConfig?.responseType || 'html';
        const hitCount = Math.max(result.directMatchCount, result.items.length);
        const verifiedAttempt: SearchDirectoryProbeAttempt = {
          template: usedTpl,
          method: usedMethod,
          paramName: result.discoveredConfig?.paramName || selectedSite.searchConfig?.paramName,
          kind: respType,
          source: 'current',
          label: isLocked ? '已锁定目录实测通过' : '当前目录实测通过',
          status: result.directMatchCount > 0 ? 'verified' : 'partial',
          directMatchCount: result.directMatchCount,
          totalCount: result.items.length,
          matchedSelector:
            result.discoveredConfig?.listItemSelector || selectedSite.searchConfig?.listItemSelector,
          detailUrlPattern:
            result.detailUrlPattern || selectedSite.searchConfig?.detailUrlPattern,
          responseType: respType,
          sampleItems: result.items.slice(0, 5),
          discoveredConfig: result.discoveredConfig,
          durationMs: 0,
        };
        const syncedSniff: SniffSearchDirectoriesResult | undefined =
          result.directMatchCount > 0
            ? {
                query,
                queryAutoPicked: false,
                sniffedCount: 1,
                testedCount: 1,
                verifiedCount: 1,
                bestAttempt: verifiedAttempt,
                attempts: [verifiedAttempt],
                trace: result.trace || [`实测通过：${usedMethod} ${usedTpl}`],
              }
            : undefined;
        const nextSearchConfig = {
          ...(selectedSite.searchConfig || {}),
          ...(result.discoveredConfig || {}),
          method: usedMethod,
          responseType: respType,
          verified: true,
          verifiedQuery: query,
          verifiedCount: hitCount,
          ...(result.detailUrlPattern ? { detailUrlPattern: result.detailUrlPattern } : {}),
        };
        const verifiedSite: ExtractedSiteProfile = {
          ...selectedSite,
          searchUrlTemplate: usedTpl,
          searchConfig: nextSearchConfig,
          ...(isLocked ? { searchTemplateLocked: true } : {}),
          ...(syncedSniff && !isLocked ? { savedSniffResult: syncedSniff } : {}),
        };
        if (syncedSniff && !isLocked) {
          setSniffResult(syncedSniff);
          setSniffAutoSwitched(usedTpl);
        }
        onUpdateSite(selectedSite.id, (prev) => ({
          ...prev,
          searchUrlTemplate: prev.searchTemplateLocked ? prev.searchUrlTemplate : usedTpl,
          searchConfig: {
            ...(prev.searchConfig || {}),
            ...(result.discoveredConfig || {}),
            method: prev.searchTemplateLocked ? prev.searchConfig?.method || usedMethod : usedMethod,
            responseType: respType,
            verified: true,
            verifiedQuery: query,
            verifiedCount: hitCount,
            ...(result.detailUrlPattern ? { detailUrlPattern: result.detailUrlPattern } : {}),
          },
          ...(syncedSniff && !prev.searchTemplateLocked ? { savedSniffResult: syncedSniff } : {}),
          toolSteps: upsertSearchToolStep(
            prev.toolSteps,
            'success',
            `${usedMethod} ${usedTpl} 实测通过 · 关键词「${query}」命中 ${result.directMatchCount}/${result.items.length} 条`
          ),
        }));
        onSyncSiteMemorySearch?.(verifiedSite);
      }
    } catch (err) {
      setSearchTestResult(null);
      setSearchTestError(
        err instanceof Error ? err.message : '搜索接口实测失败，请检查网络连接或目标站状态'
      );
    } finally {
      setIsTestingSearch(false);
    }
  }

  function upsertPlaybackToolStep(
    steps: ExtractionToolStep[] | undefined,
    pv: PlaybackVerificationSummary
  ): ExtractionToolStep[] {
    const nextStep: ExtractionToolStep = {
      id: 'playback-verify',
      tool: '视频流解密与分片可播实测',
      status:
        pv.status === 'playable' ? 'success' : pv.status === 'partial' ? 'partial' : 'failed',
      detail: pv.summaryText,
    };
    const list = steps && steps.length > 0 ? [...steps] : [];
    const idx = list.findIndex((s) => s.id === 'playback-verify');
    if (idx >= 0) {
      list[idx] = nextStep;
      return list;
    }
    return [...list, nextStep];
  }

  function getTaskKey(siteId: string, detailUrlOrQuery: string): string {
    return cacheKeyFor(siteId, detailUrlOrQuery);
  }

  function getVideoTaskState(siteId: string, detailUrl: string): {
    status: 'idle' | 'running' | 'queued';
    queuePos: number;
  } {
    const key = getTaskKey(siteId, detailUrl);
    if (verifyQueueSnap.activeKeys.includes(key)) {
      return { status: 'running', queuePos: 0 };
    }
    const qIdx = verifyQueueSnap.queuedKeys.indexOf(key);
    if (qIdx >= 0) {
      return { status: 'queued', queuePos: qIdx + 1 };
    }
    return { status: 'idle', queuePos: -1 };
  }

  function handleSelectCachedVideo(entry: CachedVideoPlayback) {
    if (!selectedSite) return;
    focusedVideoUrlRef.current = entry.detailUrl;
    setSelectedVideoUrl(entry.detailUrl);
    setVerifyDetailUrl(entry.detailUrl);
    setPlaybackVerifyLogs(entry.logs);
    setMediaProxyToken(entry.mediaProxyToken);
    setPlaybackVerifyError(null);
    setAppliedPlaybackPatch(false);
    setPreviewRoute(null);
    setExpandedDescription(false);
    setSelectedRouteTabIdx(0);
    onUpdateSite(selectedSite.id, (prev) => ({
      ...prev,
      playbackVerification: entry.verification,
    }));
  }

  async function copyTextSafe(text: string): Promise<boolean> {
    if (!text) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // fall through to legacy textarea copy
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'fixed -left-[9999px] top-0 opacity-0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  async function handleCopyDetailUrl() {
    const val = verifyDetailUrl.trim();
    if (!val) return;
    const ok = await copyTextSafe(val);
    if (ok) {
      setCopiedDetailUrl(true);
      setTimeout(() => setCopiedDetailUrl(false), 1800);
    }
  }

  function getCachedBestLatencyMs(entry?: CachedVideoPlayback): number | undefined {
    if (!entry) return undefined;
    const usable = entry.verification.routes.filter(
      (r) =>
        r.playable &&
        !r.isAdSuspect &&
        !r.isLiveStream &&
        !r.isShortClip &&
        !isLikelyAdOrPreviewStreamUrl(r.streamUrl)
    );
    if (usable.length === 0) return undefined;
    const sorted = rankRoutesBySpeedAndQuality(usable, {
      preferSpeed: true,
      isDisguised: isDisguisedStreamRoute,
    });
    const best = sorted[0];
    return typeof best.responseLatencyMs === 'number'
      ? best.responseLatencyMs
      : getRouteTotalLatencyMs(best);
  }

  async function handleProbeRoutes(
    pv: PlaybackVerificationSummary,
    targetStreamUrl?: string
  ) {
    if (!selectedSite || pv.routes.length === 0) return;
    const siteId = selectedSite.id;
    const detailUrl = pv.testedDetailUrl || '';
    const targets = targetStreamUrl
      ? pv.routes.filter((r) => r.streamUrl === targetStreamUrl)
      : pv.routes;
    if (targets.length === 0) return;

    setProbingRouteUrls((prev) => {
      const next = { ...prev };
      for (const t of targets) next[t.streamUrl] = true;
      return next;
    });

    try {
      const probedList = await Promise.all(
        targets.map(async (route) => {
          const probeCandidate =
            customUserAgent.trim() && !route.capturedHeaders?.userAgent
              ? {
                  ...route,
                  capturedHeaders: {
                    ...(route.capturedHeaders || {}),
                    userAgent: customUserAgent.trim(),
                  },
                }
              : route;
          const probed = await probeStreamLatencySmart(
            probeCandidate,
            isSiteProxyEnabled(selectedSite)
          );
          return mergeProbedRouteResult(route, probed);
        })
      );
      const probedMap = new Map(probedList.map((r) => [r.streamUrl, r]));
      const mergedRoutes = rankRoutesBySpeedAndQuality(
        pv.routes.map((r) => probedMap.get(r.streamUrl) || r),
        { preferSpeed: true, isDisguised: isDisguisedStreamRoute }
      );
      const nonAdRoutes = mergedRoutes.filter(
        (r) =>
          !r.isAdSuspect &&
          !r.isLiveStream &&
          !r.isShortClip &&
          !isLikelyAdOrPreviewStreamUrl(r.streamUrl)
      );
      const hiddenAdCount = mergedRoutes.length - nonAdRoutes.length;
      const fullPlayable = nonAdRoutes.filter((r) => r.playable);
      const verifiedDirectPlayable = fullPlayable.filter(
        (r) => typeof r.playlistStatus === 'number' && r.playlistStatus >= 200 && r.playlistStatus < 400
      );
      const probeBlockedBrowserCount = fullPlayable.filter(
        (r) =>
          r.source === 'browser-sniff' &&
          !(typeof r.playlistStatus === 'number' && r.playlistStatus >= 200 && r.playlistStatus < 400)
      ).length;
      const playableCount = mergedRoutes.filter((r) => r.playable).length;
      const best = verifiedDirectPlayable[0] || fullPlayable[0] || nonAdRoutes[0] || mergedRoutes[0];
      const nextPv: PlaybackVerificationSummary = {
        ...pv,
        verifiedAt: new Date().toISOString(),
        status: fullPlayable.length > 0 ? 'playable' : mergedRoutes.length > 0 ? 'partial' : 'failed',
        playableCount,
        totalRoutesTested: mergedRoutes.length,
        bestStreamUrl: best?.streamUrl,
        bestStreamType: best?.streamType,
        bestHeaders: best?.capturedHeaders,
        routes: mergedRoutes,
        summaryText:
          verifiedDirectPlayable.length > 0
            ? `测速校验完成：${verifiedDirectPlayable.length} 条可用正片 / 共 ${mergedRoutes.length} 条 · 最快直链 ${formatLatencyLabel(verifiedDirectPlayable[0].responseLatencyMs)}`
            : probeBlockedBrowserCount > 0
              ? `已保留 ${probeBlockedBrowserCount} 条内置浏览器捕获正片（直连测速受限，可直接点「预览试播」播放）${
                  hiddenAdCount > 0 ? ` · 已过滤 ${hiddenAdCount} 条广告/短窗` : ''
                }`
              : nonAdRoutes.length === 0 && hiddenAdCount > 0
                ? `仅检测到疑似广告/直播短窗/短片，未发现有效正片流`
                : `${hiddenAdCount > 0 ? `已过滤 ${hiddenAdCount} 条广告/短窗，` : ''}其余 ${nonAdRoutes.length} 条未通过测速（${nonAdRoutes[0]?.errorReason || nonAdRoutes[0]?.statusText || 'HTTP 错误'}）`,
      };

      if (detailUrl) {
        const key = cacheKeyFor(siteId, detailUrl);
        setVideoPlaybackCache((prev) => {
          const existing = prev[key];
          if (!existing) return prev;
          return {
            ...prev,
            [key]: {
              ...existing,
              verification: nextPv,
              cachedAt: Date.now(),
            },
          };
        });
      }

      if (
        !focusedVideoUrlRef.current ||
        !detailUrl ||
        focusedVideoUrlRef.current === detailUrl
      ) {
        setSelectedRouteTabIdx(0);
        onUpdateSite(siteId, (prev) => ({
          ...prev,
          playbackVerification: nextPv,
          toolSteps: upsertPlaybackToolStep(prev.toolSteps, nextPv),
        }));
      }
      if (fullPlayable.length > 0) {
        const latestSite =
          sitesRef.current.find((s) => s.id === siteId) || selectedSite;
        if (latestSite) {
          onMemorizeSite?.({
            ...latestSite,
            playbackVerification: nextPv,
            toolSteps: upsertPlaybackToolStep(latestSite.toolSteps, nextPv),
          });
        }
        setUnlockedDetailUrls((prev) => {
          if (!detailUrl || !(detailUrl in prev)) return prev;
          const next = { ...prev };
          delete next[detailUrl];
          return next;
        });
      }
    } finally {
      setProbingRouteUrls((prev) => {
        const next = { ...prev };
        for (const t of targets) delete next[t.streamUrl];
        return next;
      });
    }
  }

  async function handleBatchSpeedTestPage(
    pageItems: Array<{ title: string; url: string; posterUrl?: string }>
  ) {
    if (!selectedSite || pageItems.length === 0 || isBatchSpeedTesting) return;
    const siteSnapshot = selectedSite;
    const siteId = siteSnapshot.id;
    const usePhase2SilentSniff =
      Boolean(silentBatchSniffEnabled && isNativePlaybackSniffAvailable());
    silentSniffAbortRef.current = false;
    setSilentSniffProgress(null);
    setSilentSniffChallengeUrl(null);
    setSilentSniffSummary(null);
    setIsBatchSpeedTesting(true);
    setSortSearchByLatency(true);
    setBatchSpeedProgress({ done: 0, total: pageItems.length });
    let done = 0;
    const bump = () => {
      done += 1;
      setBatchSpeedProgress({ done, total: pageItems.length });
    };

    const hasFullPlayableCached = (url: string): boolean => {
      const c = videoPlaybackCacheRef.current[cacheKeyFor(siteId, url)];
      if (!c) return false;
      return c.verification.routes.some(
        (r) =>
          r.playable &&
          !r.isAdSuspect &&
          !r.isLiveStream &&
          !r.isShortClip &&
          !isLikelyAdOrPreviewStreamUrl(r.streamUrl)
      );
    };

    try {
      // Phase 1: fast concurrent HTTP decryption & direct-link re-probe (no slow WebViews blocking pool)
      await Promise.all(
        pageItems.map(async (item) => {
          const key = cacheKeyFor(siteId, item.url);
          const cached = videoPlaybackCacheRef.current[key];
          try {
            if (cached && hasFullPlayableCached(item.url)) {
              await handleProbeRoutes(cached.verification);
            } else {
              await handleVerifyPlayback({
                detailUrl: item.url,
                query: item.title,
                posterUrl: resolvedPosters[item.url] || item.posterUrl || undefined,
                focusOnClick: false,
                skipAutoBrowserPrompt: true,
                forceRefresh: Boolean(cached),
                enableBrowserSniffOverride: !usePhase2SilentSniff,
              });
            }
          } finally {
            bump();
          }
        })
      );

      // Phase 2: silent muted background WebView stream capture for items needing real browser playback
      if (usePhase2SilentSniff && !silentSniffAbortRef.current) {
        const pendingSniffItems = pageItems.filter(
          (item) => !isMediaResourceUrl(item.url) && !hasFullPlayableCached(item.url)
        );
        if (pendingSniffItems.length > 0) {
          let capturedCount = 0;
          setSilentSniffProgress({
            done: 0,
            total: pendingSniffItems.length,
            captured: 0,
          });
          const hostSession = getEphemeralHostSession(siteSnapshot.mainUrl);
          const sniffCookie =
            [customCookie.trim(), hostSession?.cookies].filter(Boolean).join('; ') || undefined;
          const sniffUaMode: 'mobile' | 'desktop' =
            (customUserAgent || hostSession?.userAgent || '').includes('Windows NT')
              ? 'desktop'
              : 'mobile';

          const sniffSummary = await runSilentBatchSniff(
            pendingSniffItems,
            async (item) => {
              const sniffStartedAt = Date.now();
              const sniffRes = await sniffNativePlayback(item.url, {
                ua: sniffUaMode,
                cookie: sniffCookie,
                referer: resolveSiteHomeUrl(siteSnapshot),
                timeoutMs: SILENT_SNIFF_TEMPLATE_DEFAULTS.timeoutMs,
                useProxy: isSiteProxyEnabled(siteSnapshot),
              });
              const rawRoutes = buildSilentSniffRoutes(sniffRes, item.url, {
                fallbackUserAgent: customUserAgent.trim() || undefined,
                sniffElapsedMs: Math.max(1, Date.now() - sniffStartedAt),
                labelPrefix: '后台抓流',
              });
              if (rawRoutes.length === 0) {
                return {
                  challengeDetected: Boolean(sniffRes.challengeDetected),
                  captured: false,
                };
              }

              const probedRoutes = await Promise.all(
                rawRoutes.map(async (route) => {
                  const probed = await probeStreamLatencySmart(
                    route,
                    isSiteProxyEnabled(siteSnapshot)
                  );
                  return mergeSilentSniffProbeRoute(route, probed);
                })
              );
              const nextPv = summarizeSilentSniffVerification({
                detailUrl: item.url,
                title: item.title,
                routes: probedRoutes,
                sniffElapsedMs: Math.max(1, Date.now() - sniffStartedAt),
                capturedCookies: sniffRes.cookies,
                challengeDetected: sniffRes.challengeDetected,
                isDisguised: isDisguisedStreamRoute,
                formatLatency: formatLatencyLabel,
              });
              const fullPlayableCount = nextPv.routes.filter(
                (r) =>
                  r.playable &&
                  !r.isAdSuspect &&
                  !r.isLiveStream &&
                  !r.isShortClip &&
                  !isLikelyAdOrPreviewStreamUrl(r.streamUrl)
              ).length;

              const key = cacheKeyFor(siteId, item.url);
              const prevEntry = videoPlaybackCacheRef.current[key];
              const entry: CachedVideoPlayback = {
                siteId,
                detailUrl: item.url,
                title: item.title,
                posterUrl: resolvedPosters[item.url] || item.posterUrl || prevEntry?.posterUrl,
                metadata: prevEntry?.metadata,
                verification: nextPv,
                logs: [...(prevEntry?.logs || []), ...sniffRes.logs],
                mediaProxyToken: prevEntry?.mediaProxyToken,
                cachedAt: Date.now(),
              };
              videoPlaybackCacheRef.current = {
                ...videoPlaybackCacheRef.current,
                [key]: entry,
              };
              setVideoPlaybackCache((prev) => ({
                ...prev,
                [key]: entry,
              }));
              if (fullPlayableCount > 0) {
                onUpdateSite(siteId, (prev) => ({
                  ...prev,
                  requiresWebView: true,
                  ...(focusedVideoUrlRef.current === item.url
                    ? {
                        playbackVerification: nextPv,
                        toolSteps: upsertPlaybackToolStep(prev.toolSteps, nextPv),
                      }
                    : {}),
                }));
                onMemorizeSite?.({
                  ...siteSnapshot,
                  requiresWebView: true,
                  playbackVerification: nextPv,
                  toolSteps: upsertPlaybackToolStep(siteSnapshot.toolSteps, nextPv),
                });
              }
              if (focusedVideoUrlRef.current === item.url) {
                setSelectedRouteTabIdx(0);
                setPlaybackVerifyLogs(entry.logs);
              }
              return {
                challengeDetected: Boolean(sniffRes.challengeDetected && fullPlayableCount === 0),
                captured: fullPlayableCount > 0,
              };
            },
            {
              concurrency: 2,
              shouldAbort: () => silentSniffAbortRef.current,
              isChallengeHit: (r) => r.challengeDetected,
              onItemDone: (_item, res, sDone, sTotal) => {
                if (res.captured) capturedCount += 1;
                setSilentSniffProgress({
                  done: sDone,
                  total: sTotal,
                  captured: capturedCount,
                });
              },
            }
          );

          if (sniffSummary.challengeHit && sniffSummary.challengeItem) {
            setSilentSniffChallengeUrl(sniffSummary.challengeItem.url);
            setSilentSniffSummary(
              `后台捕获 ${capturedCount}/${pendingSniffItems.length} 条，遇人机验证已暂停`
            );
          } else if (sniffSummary.aborted) {
            setSilentSniffSummary(
              `已停止后台抓流（已捕获 ${capturedCount}/${pendingSniffItems.length} 条）`
            );
          } else {
            setSilentSniffSummary(
              `后台免开页抓流完成：捕获 ${capturedCount}/${pendingSniffItems.length} 条`
            );
          }
          setSessionNowTick(Date.now());
        }
      }
    } finally {
      setSilentSniffProgress(null);
      setIsBatchSpeedTesting(false);
    }
  }

  async function handleVerifyPlayback(opts?: {
    query?: string;
    detailUrl?: string;
    posterUrl?: string;
    forceBrowserSniff?: boolean;
    skipAutoBrowserPrompt?: boolean;
    forceRefresh?: boolean;
    focusOnClick?: boolean;
    enableBrowserSniffOverride?: boolean;
    siteOverride?: ExtractedSiteProfile;
    parentCatalogOverride?: import('../types/cloudstream').SeriesCatalog;
    onResolved?: (entry: CachedVideoPlayback) => void;
  }) {
    const siteSnapshot = opts?.siteOverride || selectedSite;
    if (!siteSnapshot) return;
    const siteId = siteSnapshot.id;
    const effectiveDetailUrl = (opts?.detailUrl ?? verifyDetailUrl).trim() || undefined;
    const effectiveQuery = effectiveDetailUrl
      ? undefined
      : (opts?.query ?? searchTestQuery).trim() || undefined;
    const taskKey = effectiveDetailUrl
      ? getTaskKey(siteId, effectiveDetailUrl)
      : getTaskKey(siteId, `__query__:${effectiveQuery || '__auto__'}`);
    const shouldFocus = opts?.focusOnClick !== false;

    if (shouldFocus) {
      if (effectiveDetailUrl) {
        focusedVideoUrlRef.current = effectiveDetailUrl;
        setVerifyDetailUrl(effectiveDetailUrl);
        setSelectedVideoUrl(effectiveDetailUrl);
      } else {
        focusedVideoUrlRef.current = null;
      }
      setPlaybackVerifyError(null);
      setAppliedPlaybackPatch(false);
      setPreviewRoute(null);
    }

    // Instant 0ms cache hit when clicking an already-resolved card without explicit re-test
    if (
      effectiveDetailUrl &&
      !opts?.forceRefresh &&
      !opts?.forceBrowserSniff &&
      videoPlaybackCacheRef.current[taskKey]
    ) {
      const cachedHit = videoPlaybackCacheRef.current[taskKey];
      handleSelectCachedVideo(cachedHit);
      opts?.onResolved?.(cachedHit);
      return;
    }

    // If this exact card is already running or queued, keep user focused on it without duplicating network calls
    if (verifyPoolRef.current.isRunningOrQueued(taskKey)) {
      return;
    }

    setVerifyErrorsByKey((prev) => {
      if (!(taskKey in prev)) return prev;
      const next = { ...prev };
      delete next[taskKey];
      return next;
    });

    const isStillFocused = (resolvedUrl?: string) => {
      const currentFocus = focusedVideoUrlRef.current;
      if (!currentFocus && !effectiveDetailUrl) return true;
      if (effectiveDetailUrl && currentFocus === effectiveDetailUrl) return true;
      if (resolvedUrl && currentFocus === resolvedUrl) return true;
      return false;
    };

    const memHitForVerify = findMatchingSiteMemory(memoryRecords, siteSnapshot);
    const knownSiteMethods = [
      ...(siteSnapshot.playbackVerification?.decryptionMethods || []),
      ...(memHitForVerify?.record.decryptionMethods || []),
    ];
    const hasStaticMethod = knownSiteMethods.some(
      (m) => m && m !== 'browser-network-sniff'
    );
    const preferSavedBrowserTemplate =
      opts?.forceBrowserSniff === undefined &&
      opts?.enableBrowserSniffOverride !== false &&
      !hasStaticMethod &&
      Boolean(
        siteSnapshot.requiresWebView ||
          siteSnapshot.playbackVerification?.usedBrowserSniff ||
          memHitForVerify?.record.usedBrowserSniff ||
          knownSiteMethods.includes('browser-network-sniff')
      );
    const effectiveEnableBrowserSniff =
      opts?.enableBrowserSniffOverride !== undefined
        ? opts.enableBrowserSniffOverride
        : Boolean(
            enableBrowserSniff ||
              opts?.forceBrowserSniff ||
              preferSavedBrowserTemplate
          );
    const effectiveForceBrowserSniff = Boolean(
      opts?.forceBrowserSniff || preferSavedBrowserTemplate
    );

    try {
      await verifyPoolRef.current.enqueue(taskKey, async () => {
        let fastHitResult: {
          verification: PlaybackVerificationSummary;
          searchItems?: undefined;
          mediaProxyToken?: string;
          logs: string[];
        } | null = null;
        let fastBlockedByChallenge = false;
        if (effectiveDetailUrl && !opts?.forceBrowserSniff) {
          const fastRes = await fastDecryptEpisodeSmart(effectiveDetailUrl, {
            site: siteSnapshot,
            title: effectiveQuery || siteSnapshot.name,
            cookie: customCookie.trim() || undefined,
            referer: customReferer.trim() || resolveSiteHomeUrl(siteSnapshot),
            userAgent: customUserAgent.trim() || undefined,
            useProxy: isSiteProxyEnabled(siteSnapshot),
            timeoutMs: 2800,
          });
          fastBlockedByChallenge = fastRes.blockedByChallenge;
          if (fastRes.verification) {
            fastHitResult = {
              verification: fastRes.verification,
              logs: fastRes.logs,
            };
            if (siteSnapshot.requiresWebView && !hasStaticMethod) {
              onUpdateSite(siteId, (prev) => ({
                ...prev,
                requiresWebView: false,
                playbackVerification: {
                  ...fastRes.verification!,
                  seriesCatalog: prev.playbackVerification?.seriesCatalog,
                },
              }));
            }
          }
        }
        const result =
          fastHitResult ||
          (await withUiTimeout(
            verifySitePlaybackSmart(
              siteSnapshot,
              {
                query: effectiveQuery,
                detailUrl: effectiveDetailUrl,
                enableBrowserSniff: effectiveEnableBrowserSniff || fastBlockedByChallenge,
                forceBrowserSniff: effectiveForceBrowserSniff || fastBlockedByChallenge,
              },
              {
                customCookie,
                customReferer,
                customUserAgent,
                useProxy: isSiteProxyEnabled(siteSnapshot),
              }
            ),
            50000,
            '视频解密与分片检验超时（50秒），已自动停止'
          ));

        const resolvedDetailUrl = result.verification.testedDetailUrl || effectiveDetailUrl || '';
        const meta = result.verification.testedMetadata;
        const matchedPoster =
          opts?.posterUrl ||
          searchTestResult?.items.find(
            (it) => it.url === resolvedDetailUrl || it.url === effectiveDetailUrl
          )?.posterUrl ||
          result.searchItems?.find(
            (it) => it.url === resolvedDetailUrl || it.url === effectiveDetailUrl
          )?.posterUrl ||
          meta?.posterUrl ||
          undefined;

        if (meta?.posterUrl) {
          setResolvedPosters((prev) => ({
            ...prev,
            ...(effectiveDetailUrl ? { [effectiveDetailUrl]: meta.posterUrl! } : {}),
            ...(resolvedDetailUrl ? { [resolvedDetailUrl]: meta.posterUrl! } : {}),
          }));
          if (selectedSite?.mainUrl) {
            onCatalogPostersResolved?.(selectedSite.mainUrl, [
              {
                url: resolvedDetailUrl || effectiveDetailUrl,
                title: result.verification.testedTitle || opts?.query,
                posterUrl: meta.posterUrl,
              },
            ]);
          }
        }

        const pickBestDisplayTitle = (
          tested?: string,
          fallbackQuery?: string,
          code?: string
        ): string => {
          if (tested && !isGenericOrLanguageTitle(tested)) return tested.trim();
          if (fallbackQuery && !isGenericOrLanguageTitle(fallbackQuery)) return fallbackQuery.trim();
          if (code?.trim()) return code.trim();
          return tested?.trim() || fallbackQuery?.trim() || '未命名影片';
        };
        const resolvedDisplayTitle = pickBestDisplayTitle(
          result.verification.testedTitle,
          opts?.query,
          meta?.code
        );

        if (resolvedDetailUrl) {
          const entry: CachedVideoPlayback = {
            siteId,
            detailUrl: resolvedDetailUrl,
            title: resolvedDisplayTitle,
            posterUrl: matchedPoster || meta?.posterUrl,
            metadata: meta,
            verification: result.verification,
            logs: result.logs || [],
            mediaProxyToken: result.mediaProxyToken,
            cachedAt: Date.now(),
          };
          const resolvedKey = cacheKeyFor(siteId, resolvedDetailUrl);
          const effectiveKey =
            effectiveDetailUrl && effectiveDetailUrl !== resolvedDetailUrl
              ? cacheKeyFor(siteId, effectiveDetailUrl)
              : null;
          videoPlaybackCacheRef.current = {
            ...videoPlaybackCacheRef.current,
            [resolvedKey]: entry,
            ...(effectiveKey ? { [effectiveKey]: entry } : {}),
          };
          setVideoPlaybackCache((prev) => ({
            ...prev,
            [resolvedKey]: entry,
            ...(effectiveKey ? { [effectiveKey]: entry } : {}),
          }));
        }

        if (result.searchItems && result.searchItems.length > 0) {
          setSearchTestResult((prev) =>
            prev || {
              query: result.searchQueryUsed || effectiveQuery || '',
              items: result.searchItems!,
              usedTemplate: siteSnapshot.searchUrlTemplate,
              usedMethod: siteSnapshot.searchConfig?.method || 'GET',
              responseType: siteSnapshot.searchConfig?.responseType || 'html',
              directMatchCount: result.searchItems!.length,
              trace: ['由播前实测搜片返回'],
            }
          );
        }

        const focusedNow = isStillFocused(resolvedDetailUrl);
        if (focusedNow) {
          setMediaProxyToken(result.mediaProxyToken);
          setPlaybackVerifyLogs(result.logs || []);
          setExpandedDescription(false);
          if (resolvedDetailUrl) {
            focusedVideoUrlRef.current = resolvedDetailUrl;
            setSelectedVideoUrl(resolvedDetailUrl);
          }
          setPlaybackVerifyError(null);
        }

        const candidateParentCatalog =
          opts?.parentCatalogOverride ||
          (activeSeriesCatalogRef.current?.siteId === siteId
            ? activeSeriesCatalogRef.current.catalog
            : undefined);
        const belongsToParent = Boolean(
          candidateParentCatalog &&
            (matchEpisodeLocation(candidateParentCatalog, resolvedDetailUrl) ||
              matchEpisodeLocation(candidateParentCatalog, effectiveDetailUrl))
        );
        const parentCatalog = belongsToParent ? candidateParentCatalog : undefined;
        const mergedSeriesCatalog = mergeSeriesCatalogs(
          parentCatalog,
          result.verification.seriesCatalog,
          resolvedDetailUrl
        );
        let latestResolvedEntry: CachedVideoPlayback | undefined = resolvedDetailUrl
          ? videoPlaybackCacheRef.current[cacheKeyFor(siteId, resolvedDetailUrl)]
          : undefined;
        if (mergedSeriesCatalog) {
          activeSeriesCatalogRef.current = { siteId, catalog: mergedSeriesCatalog };
          result.verification = {
            ...result.verification,
            seriesCatalog: mergedSeriesCatalog,
          };
          if (resolvedDetailUrl) {
            const key = cacheKeyFor(siteId, resolvedDetailUrl);
            const existing = videoPlaybackCacheRef.current[key];
            if (existing) {
              latestResolvedEntry = {
                ...existing,
                verification: result.verification,
              };
              videoPlaybackCacheRef.current = {
                ...videoPlaybackCacheRef.current,
                [key]: latestResolvedEntry,
              };
            }
            setVideoPlaybackCache((prev) => {
              const cur = prev[key];
              if (!cur) return prev;
              return {
                ...prev,
                [key]: {
                  ...cur,
                  verification: result.verification,
                },
              };
            });
          }
        }
        if (opts?.onResolved) {
          opts.onResolved(
            latestResolvedEntry || {
              siteId,
              detailUrl: resolvedDetailUrl || effectiveDetailUrl || '',
              title: resolvedDisplayTitle,
              posterUrl: matchedPoster || meta?.posterUrl,
              metadata: meta,
              verification: result.verification,
              logs: result.logs || [],
              mediaProxyToken: result.mediaProxyToken,
              cachedAt: Date.now(),
            }
          );
        }

        const latestSiteForMemorize =
          sitesRef.current.find((s) => s.id === siteId) || siteSnapshot;
        const updatedSiteSnapshot: ExtractedSiteProfile = {
          ...latestSiteForMemorize,
          playbackVerification: result.verification,
          toolSteps: upsertPlaybackToolStep(latestSiteForMemorize.toolSteps, result.verification),
        };
        if (focusedNow || !latestSiteForMemorize.playbackVerification?.playableCount) {
          onUpdateSite(siteId, (prev) => ({
            ...prev,
            playbackVerification: result.verification,
            toolSteps: upsertPlaybackToolStep(prev.toolSteps, result.verification),
          }));
        }
        if (
          isSitePlayableVerified(updatedSiteSnapshot) ||
          result.verification.status === 'playable'
        ) {
          onMemorizeSite?.(updatedSiteSnapshot);
        }

        // Only auto-open built-in browser for interactive Cloudflare/captcha when silent capture found no full-length stream
        const fullLengthCount = result.verification.routes.filter(
          (r) => r.playable && !r.isAdSuspect && !r.isShortClip
        ).length;
        if (focusedNow && result.verification.usedBrowserSniff && fullLengthCount > 0) {
          setPlaybackVerifyLogs((prev) => [
            ...prev,
            '已通过后台静默模板捕获直链，无需手动弹出播放页。',
          ]);
        }
        if (
          focusedNow &&
          shouldPromptVisibleChallengeBrowser(result.verification, {
            skipAutoBrowserPrompt: opts?.skipAutoBrowserPrompt,
          })
        ) {
          const challengeTarget =
            resolvedDetailUrl && !isMediaResourceUrl(resolvedDetailUrl)
              ? resolvedDetailUrl
              : resolveSiteHomeUrl(siteSnapshot);
          if (challengeTarget && !isMediaResourceUrl(challengeTarget)) {
            setPlaybackVerifyLogs((prev) => [
              ...prev,
              `检测到交互式人机验证，正在打开内置浏览器（仅需过一次勾选，后续继续后台静默捕流）：${challengeTarget}`,
            ]);
            void handleOpenInAppBrowser(challengeTarget, {
              verifyOnly: true,
              autoCloseOnStream: true,
            });
          }
        }
        setSessionNowTick(Date.now());
      });
    } catch (err) {
      if (err instanceof QueueCancelledError) {
        return;
      }
      const msg =
        err instanceof Error ? err.message : '视频解密与可播性实测失败，请检查网络连接或目标网址';
      setVerifyErrorsByKey((prev) => ({ ...prev, [taskKey]: msg }));
      if (isStillFocused()) {
        setPlaybackVerifyError(msg);
      }
      setSessionNowTick(Date.now());
    }
  }

  async function handleReverifyChallenge(detailUrlOverride?: string) {
    if (!selectedSite) return;
    const candidateDetail =
      detailUrlOverride && !isMediaResourceUrl(detailUrlOverride)
        ? detailUrlOverride
        : undefined;
    const targetUrl = candidateDetail || resolveSiteHomeUrl(selectedSite);
    if (!isNativeBrowserAvailable()) {
      setBrowserVerifyOnly(true);
      setBrowserUrl(targetUrl);
      return;
    }
    setIsReverifyingChallenge(true);
    setPlaybackVerifyError(null);
    try {
      let ok = false;
      if (isNativeAutoChallengeAvailable()) {
        const solved = await solveNativeChallenge({
          url: targetUrl,
          ua: 'mobile',
          useExactUrl: Boolean(candidateDetail),
          forceFresh: true,
          useProxy: isSiteProxyEnabled(selectedSite),
        });
        ok = Boolean(solved.solved);
      } else {
        const res = await openNativeBrowser({
          url: targetUrl,
          ua: 'mobile',
          forceFresh: true,
          verifyOnly: true,
          useProxy: isSiteProxyEnabled(selectedSite),
        });
        ok = Boolean(res);
      }
      setSessionNowTick(Date.now());
      if (ok) {
        const retryUrl =
          candidateDetail ||
          selectedSite.playbackVerification?.testedDetailUrl ||
          verifyDetailUrl.trim() ||
          undefined;
        await handleVerifyPlayback({
          ...(retryUrl ? { detailUrl: retryUrl } : {}),
          skipAutoBrowserPrompt: true,
        });
      } else {
        setPlaybackVerifyError('未能自动完成人机验证，请点击「打开详情页过验证」在内置浏览器手动勾选');
      }
    } catch (err) {
      setPlaybackVerifyError(
        err instanceof Error ? err.message : '重新打开人机验证失败，请稍后重试'
      );
    } finally {
      setIsReverifyingChallenge(false);
      setSessionNowTick(Date.now());
    }
  }

  function handleApplyPlaybackPatch() {
    if (!selectedSite?.playbackVerification?.suggestedSitePatch) return;
    const patch = selectedSite.playbackVerification.suggestedSitePatch;
    // Only write reusable site-level extraction/decryption rules into JSON (never temporary cookies or single video URLs)
    onUpdateSite(selectedSite.id, (prev) => ({
      ...prev,
      dynamicPlayer: patch.dynamicPlayer || prev.dynamicPlayer,
      requiresWebView:
        patch.requiresWebView !== undefined ? patch.requiresWebView : prev.requiresWebView,
      streamHints: {
        ...prev.streamHints,
        ...(patch.streamHints || {}),
      },
    }));
    setAppliedPlaybackPatch(true);
  }

  const buildSliceKey = (siteId: string, detailUrl: string, streamUrl: string) =>
    `${siteId}::${detailUrl}::${streamUrl}`;

  const handleStopSlices = () => {
    if (autoSliceTimerRef.current !== null) {
      window.clearTimeout(autoSliceTimerRef.current);
      autoSliceTimerRef.current = null;
    }
    if (sliceAbortRef.current) {
      sliceAbortRef.current.abort();
      sliceAbortRef.current = null;
    }
    setSliceActiveKey(null);
    setSliceProgress(null);
  };

  const handleClearSlices = (key: string) => {
    if (sliceActiveKey === key) {
      handleStopSlices();
    }
    setSliceStore((prev) => {
      const target = prev[key];
      if (!target) return prev;
      revokeSliceItems(target.items);
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setSliceLightbox((cur) => (cur?.key === key ? null : cur));
  };

  const handleStopPreviewReel = () => {
    if (previewReelAbortRef.current) {
      previewReelAbortRef.current.abort();
      previewReelAbortRef.current = null;
    }
    setPreviewReelActiveKey(null);
    setPreviewReelProgress(null);
  };

  const handleClearPreviewReel = (key: string) => {
    if (previewReelActiveKey === key) {
      handleStopPreviewReel();
    }
    setPreviewReelStore((prev) => {
      const target = prev[key];
      if (!target) return prev;
      revokePreviewReel(target.reel);
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const startPreviewReelGeneration = async (
    site: ExtractedSiteProfile,
    pv: PlaybackVerificationSummary,
    route: VerifiedStreamRoute,
    originalRouteIdx: number,
    mode: PreviewMode,
    targetTotalSeconds: number
  ) => {
    if (route.streamType !== 'hls' && route.streamType !== 'mp4') return;
    const key = buildSliceKey(site.id, pv.testedDetailUrl || '', route.streamUrl);

    if (previewReelAbortRef.current) {
      previewReelAbortRef.current.abort();
      previewReelAbortRef.current = null;
    }
    // Pause background slicing while stitching preview to avoid mobile heat/CPU contention
    if (sliceAbortRef.current) {
      sliceAbortRef.current.abort();
      sliceAbortRef.current = null;
      setSliceActiveKey(null);
      setSliceProgress(null);
    }

    const controller = new AbortController();
    previewReelAbortRef.current = controller;
    setPreviewReelActiveKey(key);
    setPreviewReelProgress({
      stage: 'analyzing',
      percent: 3,
      text: '正在准备视频流...',
    });
    setPreviewReelStore((prev) => {
      if (prev[key]?.reel) revokePreviewReel(prev[key].reel);
      return { ...prev, [key]: { reel: null, error: null } };
    });

    const pageUrl = pv.testedDetailUrl || route.embedUrl || site.mainUrl || undefined;
    const normalizedHeaders: CapturedStreamHeaders | undefined = pageUrl
      ? {
          ...(route.capturedHeaders || {}),
          ...resolveBestBrowserStreamHeaders(
            {
              url: route.streamUrl,
              referer: route.capturedHeaders?.referer,
              origin: route.capturedHeaders?.origin,
            },
            pageUrl,
            route.capturedHeaders?.userAgent
          ),
        }
      : route.capturedHeaders;

    const useNativeDirect = Boolean(getNativeHttpClient()) && route.streamType === 'hls';
    let captureSrc = route.streamUrl;

    if (!useNativeDirect) {
      let activeToken = mediaProxyToken;
      if (!activeToken) {
        activeToken = await ensureMediaProxySession(
          pv.routes.map((r) => r.capturedHeaders || {}),
          isSiteProxyEnabled(site)
        );
        if (controller.signal.aborted) return;
        if (activeToken) {
          setMediaProxyToken(activeToken);
        }
      }
      captureSrc = buildMediaProxyUrl(route.streamUrl, activeToken, originalRouteIdx);
    }

    const result = await generateVideoPreviewReel({
      src: captureSrc,
      streamType: route.streamType,
      mode,
      targetTotalSeconds,
      durationHintSeconds: sliceStoreRef.current[key]?.durationSeconds ?? route.durationSeconds,
      requestHeaders: normalizedHeaders,
      useProxy: isSiteProxyEnabled(site),
      signal: controller.signal,
      onProgress: (prog) => {
        if (!controller.signal.aborted) setPreviewReelProgress(prog);
      },
    });

    if (previewReelAbortRef.current === controller) {
      previewReelAbortRef.current = null;
      setPreviewReelActiveKey((cur) => (cur === key ? null : cur));
      setPreviewReelProgress(null);
    }

    if ('aborted' in result) return;
    if ('error' in result) {
      setPreviewReelStore((prev) => ({
        ...prev,
        [key]: { reel: null, error: result.error },
      }));
      return;
    }

    setPreviewReelStore((prev) => {
      if (prev[key]?.reel) revokePreviewReel(prev[key].reel);
      return { ...prev, [key]: { reel: result, error: null } };
    });
  };

  const startSliceCapture = async (
    site: ExtractedSiteProfile,
    pv: PlaybackVerificationSummary,
    route: VerifiedStreamRoute,
    originalRouteIdx: number,
    count: number,
    range?: SliceCaptureRange,
    presetMode?: SlicePresetMode
  ) => {
    if (route.streamType !== 'hls' && route.streamType !== 'mp4') return;
    const key = buildSliceKey(site.id, pv.testedDetailUrl || '', route.streamUrl);

    if (autoSliceTimerRef.current !== null) {
      window.clearTimeout(autoSliceTimerRef.current);
      autoSliceTimerRef.current = null;
    }
    if (sliceAbortRef.current) {
      sliceAbortRef.current.abort();
      sliceAbortRef.current = null;
    }

    const controller = new AbortController();
    sliceAbortRef.current = controller;
    setSliceActiveKey(key);
    setSliceProgress({ done: 0, total: count });
    setSliceStore((prev) => ({
      ...prev,
      [key]: {
        items: prev[key]?.items || [],
        durationSeconds: prev[key]?.durationSeconds ?? route.durationSeconds,
        error: null,
      },
    }));

    const pageUrl = pv.testedDetailUrl || route.embedUrl || site.mainUrl || undefined;
    const normalizedHeaders: CapturedStreamHeaders | undefined = pageUrl
      ? {
          ...(route.capturedHeaders || {}),
          ...resolveBestBrowserStreamHeaders(
            {
              url: route.streamUrl,
              referer: route.capturedHeaders?.referer,
              origin: route.capturedHeaders?.origin,
            },
            pageUrl,
            route.capturedHeaders?.userAgent
          ),
        }
      : route.capturedHeaders;

    const useNativeDirect = Boolean(getNativeHttpClient()) && route.streamType === 'hls';
    let captureSrc = route.streamUrl;

    if (!useNativeDirect) {
      let activeToken = mediaProxyToken;
      if (!activeToken) {
        activeToken = await ensureMediaProxySession(
          pv.routes.map((r) => r.capturedHeaders || {}),
          isSiteProxyEnabled(site)
        );
        if (controller.signal.aborted) return;
        if (activeToken) {
          setMediaProxyToken(activeToken);
          if (pv.testedDetailUrl) {
            const cKey = cacheKeyFor(site.id, pv.testedDetailUrl);
            setVideoPlaybackCache((prev) =>
              prev[cKey] ? { ...prev, [cKey]: { ...prev[cKey], mediaProxyToken: activeToken } } : prev
            );
          }
        }
      }
      captureSrc = buildMediaProxyUrl(route.streamUrl, activeToken, originalRouteIdx);
    }

    const existingEntry = sliceStoreRef.current[key];
    const existingItems = existingEntry?.items || [];

    const result = await captureVideoFrameSlices({
      src: captureSrc,
      streamType: route.streamType,
      count,
      durationHintSeconds: existingEntry?.durationSeconds ?? route.durationSeconds,
      startIndex: existingItems.length,
      range,
      presetMode,
      existingTimes: existingItems.map((it) => it.timeSeconds),
      requestHeaders: normalizedHeaders,
      useProxy: isSiteProxyEnabled(site),
      signal: controller.signal,
      onDurationResolved: (dur) => {
        if (controller.signal.aborted) return;
        setSliceStore((prev) => ({
          ...prev,
          [key]: {
            items: prev[key]?.items || [],
            durationSeconds: dur,
            error: prev[key]?.error ?? null,
          },
        }));
      },
      onProgress: (done, total, timeLabel) => {
        if (controller.signal.aborted) return;
        setSliceProgress({ done, total, timeLabel });
      },
      onSlice: (slice, done, total) => {
        if (controller.signal.aborted) {
          revokeSliceItems([slice]);
          return;
        }
        setSliceProgress({ done, total, timeLabel: slice.timeLabel });
        setSliceStore((prev) => {
          const cur = prev[key];
          return {
            ...prev,
            [key]: {
              items: [...(cur?.items || []), slice],
              durationSeconds: cur?.durationSeconds ?? route.durationSeconds,
              error: null,
            },
          };
        });
      },
    });

    if (sliceAbortRef.current === controller) {
      sliceAbortRef.current = null;
      setSliceActiveKey((cur) => (cur === key ? null : cur));
      setSliceProgress(null);
    }

    if (!result.aborted && (result.error || result.durationSeconds)) {
      setSliceStore((prev) => {
        const cur = prev[key];
        return {
          ...prev,
          [key]: {
            items: cur?.items || [],
            durationSeconds: result.durationSeconds ?? cur?.durationSeconds,
            error: result.error || null,
          },
        };
      });
    }
  };

  // Auto-trigger silent initial 5 random frame slices whenever a playable direct stream appears
  const activePvForSlice = selectedSite?.playbackVerification;
  const activeSliceTarget = (() => {
    if (!selectedSite || !activePvForSlice) return null;
    const rawVisible = activePvForSlice.routes
      .map((route, originalIdx) => ({ route, originalIdx }))
      .filter(
        ({ route }) =>
          !route.isAdSuspect &&
          !route.isLiveStream &&
          !route.isShortClip &&
          !isLikelyAdOrPreviewStreamUrl(route.streamUrl)
      );
    const ranked = rankRoutesBySpeedAndQuality(
      rawVisible.map((item) => item.route),
      { preferSpeed: true, isDisguised: isDisguisedStreamRoute }
    ).map((sortedRoute) => {
      const orig = rawVisible.find((x) => x.route === sortedRoute);
      return orig || { route: sortedRoute, originalIdx: 0 };
    });
    if (ranked.length === 0) return null;
    const safeIdx = Math.min(Math.max(0, selectedRouteTabIdx), ranked.length - 1);
    const picked = ranked[safeIdx];
    if (
      !picked?.route.playable ||
      (picked.route.streamType !== 'hls' && picked.route.streamType !== 'mp4')
    ) {
      return null;
    }
    return {
      key: buildSliceKey(selectedSite.id, activePvForSlice.testedDetailUrl || '', picked.route.streamUrl),
      site: selectedSite,
      pv: activePvForSlice,
      route: picked.route,
      originalIdx: picked.originalIdx,
    };
  })();

  useEffect(() => {
    if (!activeSliceTarget) return;
    const { key, site, pv, route, originalIdx } = activeSliceTarget;
    if (autoStartedSliceKeysRef.current.has(key)) return;
    if ((sliceStoreRef.current[key]?.items.length || 0) > 0) {
      autoStartedSliceKeysRef.current.add(key);
      return;
    }
    if (autoSliceTimerRef.current !== null) {
      window.clearTimeout(autoSliceTimerRef.current);
    }
    autoSliceTimerRef.current = window.setTimeout(() => {
      autoSliceTimerRef.current = null;
      if (autoStartedSliceKeysRef.current.has(key)) return;
      autoStartedSliceKeysRef.current.add(key);
      void startSliceCapture(site, pv, route, originalIdx, SLICE_INITIAL_COUNT);
    }, 550);
    return () => {
      if (autoSliceTimerRef.current !== null) {
        window.clearTimeout(autoSliceTimerRef.current);
        autoSliceTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSliceTarget?.key]);

  async function handleOpenPreview(
    pv: PlaybackVerificationSummary,
    route: VerifiedStreamRoute,
    originalRouteIdx: number,
    initialSeekSeconds?: number,
    overrides?: {
      site?: ExtractedSiteProfile;
      mediaProxyToken?: string;
      seriesCatalog?: import('../types/cloudstream').SeriesCatalog;
      episodeLabel?: string;
      lineName?: string;
      posterUrl?: string;
    }
  ) {
    const targetSite = overrides?.site || selectedSite;
    let activeToken = overrides?.mediaProxyToken || mediaProxyToken;
    if (!activeToken) {
      activeToken = await ensureMediaProxySession(
        pv.routes.map((r) => r.capturedHeaders || {}),
        isSiteProxyEnabled(targetSite)
      );
      if (activeToken) {
        setMediaProxyToken(activeToken);
        if (targetSite && pv.testedDetailUrl) {
          const key = cacheKeyFor(targetSite.id, pv.testedDetailUrl);
          setVideoPlaybackCache((prev) =>
            prev[key] ? { ...prev, [key]: { ...prev[key], mediaProxyToken: activeToken } } : prev
          );
        }
      }
    }
    const pageUrl = pv.testedDetailUrl || route.embedUrl || targetSite?.mainUrl || undefined;
    const normalizedHeaders: CapturedStreamHeaders | undefined = pageUrl
      ? {
          ...(route.capturedHeaders || {}),
          ...resolveBestBrowserStreamHeaders(
            {
              url: route.streamUrl,
              referer: route.capturedHeaders?.referer,
              origin: route.capturedHeaders?.origin,
            },
            pageUrl,
            route.capturedHeaders?.userAgent
          ),
        }
      : route.capturedHeaders;
    const detailKey = pv.testedDetailUrl ? cacheKeyFor(targetSite?.id || '', pv.testedDetailUrl) : '';
    const cachedVideo = detailKey ? videoPlaybackCacheRef.current[detailKey] : undefined;
    const posterUrl =
      overrides?.posterUrl ||
      cachedVideo?.posterUrl ||
      (pv.testedDetailUrl ? resolvedPosters[pv.testedDetailUrl] : undefined) ||
      undefined;
    const seriesCtx =
      overrides?.seriesCatalog ||
      pv.seriesCatalog ||
      (targetSite && activeSeriesCatalogRef.current?.siteId === targetSite.id
        ? activeSeriesCatalogRef.current.catalog
        : null);
    const isSeries = Boolean(seriesCtx && seriesCtx.isSeries && seriesCtx.totalEpisodes > 1);
    const matchedSeriesLoc =
      pv.testedDetailUrl && seriesCtx ? matchEpisodeLocation(seriesCtx, pv.testedDetailUrl) : null;
    const activeSourceGroup = matchedSeriesLoc
      ? seriesCtx!.sources[matchedSeriesLoc.sourceIdx]
      : pv.testedDetailUrl && seriesCtx
        ? seriesCtx.sources.find((srcGroup) =>
            srcGroup.episodes.some((ep) => ep.url === pv.testedDetailUrl)
          )
        : undefined;
    const activeEpLabel =
      overrides?.episodeLabel ||
      (matchedSeriesLoc
        ? seriesCtx!.sources[matchedSeriesLoc.sourceIdx]?.episodes[matchedSeriesLoc.episodeIdx]?.label
        : activeSourceGroup?.episodes.find((ep) => ep.url === pv.testedDetailUrl)?.label);
    const effectiveLineName = overrides?.lineName || activeSourceGroup?.label;
    const primaryMethod =
      route.source === 'browser-sniff'
        ? 'browser-network-sniff'
        : pv.decryptionMethods?.[0] || route.source;
    const specLabel = route.videoSpec
      ? [
          route.videoSpec.width && route.videoSpec.height
            ? `${route.videoSpec.width}×${route.videoSpec.height}`
            : route.videoSpec.qualityLabel || undefined,
          route.videoSpec.codecLabel,
        ]
          .filter(Boolean)
          .join(' · ') || undefined
      : undefined;
    const computedSeriesKey = isSeries
      ? deriveSeriesKey({
          detailUrl: pv.testedDetailUrl,
          pageUrl,
          siteUrl: targetSite?.mainUrl,
          title: pv.testedTitle || targetSite?.name,
          isSeries,
          episodeLabel: activeEpLabel,
        })
      : undefined;
    const historyId = onRecordWatchHistory?.({
      title: pv.testedTitle || targetSite?.name || '未命名影片',
      siteId: targetSite?.id,
      siteName: targetSite?.name,
      siteUrl: targetSite?.mainUrl,
      detailUrl: pv.testedDetailUrl,
      pageUrl,
      embedUrl: route.embedUrl,
      posterUrl: posterUrl || pv.testedMetadata?.posterUrl,
      streamUrl: route.streamUrl,
      streamType: route.streamType,
      serverLabel: route.serverLabel,
      referer: normalizedHeaders?.referer,
      origin: normalizedHeaders?.origin,
      userAgent: normalizedHeaders?.userAgent,
      resolutionLabel: specLabel,
      captureMethod: primaryMethod,
      episodeLabel: activeEpLabel,
      lineName: effectiveLineName,
      isSeries,
      seriesKey: computedSeriesKey,
      useProxy: isSiteProxyEnabled(targetSite),
      requiresChallenge: Boolean(pv.challengeExpired),
      lastSource:
        route.source === 'browser-sniff' || pv.usedBrowserSniff ? 'silent_sniff' : 'direct',
      currentTimeSeconds:
        typeof initialSeekSeconds === 'number' && initialSeekSeconds > 0
          ? initialSeekSeconds
          : undefined,
      durationSeconds:
        typeof route.durationSeconds === 'number' && route.durationSeconds > 0
          ? route.durationSeconds
          : undefined,
      incrementWatchCount: true,
    });
    const streamSrc = buildMediaProxyUrl(route.streamUrl, activeToken, originalRouteIdx);
    const playerTitle = `${pv.testedTitle || targetSite?.name || '影片'} · ${route.serverLabel}`;
    const useProxyFlag = isSiteProxyEnabled(targetSite);
    if (onOpenGlobalPlayer) {
      setPreviewRoute(null);
      onOpenGlobalPlayer({
        src: streamSrc,
        rawUrl: route.streamUrl,
        streamType: route.streamType,
        title: playerTitle,
        requestHeaders: normalizedHeaders,
        embedUrl: route.embedUrl,
        pageUrl,
        useProxy: useProxyFlag,
        initialSeekSeconds,
        historyId,
        seriesCatalog: isSeries && seriesCtx ? seriesCtx : undefined,
        activeDetailUrl: pv.testedDetailUrl,
        siteId: targetSite?.id,
        episodeLabel: activeEpLabel,
        lineName: effectiveLineName,
        seriesKey: computedSeriesKey,
      });
      return;
    }
    setInlinePreviewReadyUrl(null);
    setPreviewRoute({
      src: streamSrc,
      rawUrl: route.streamUrl,
      streamType: route.streamType,
      title: playerTitle,
      requestHeaders: normalizedHeaders,
      embedUrl: route.embedUrl,
      pageUrl,
      initialSeekSeconds,
      historyId,
    });
  }

  const handleOpenPreviewRef = useRef(handleOpenPreview);
  handleOpenPreviewRef.current = handleOpenPreview;
  const handleVerifyPlaybackRef = useRef(handleVerifyPlayback);
  handleVerifyPlaybackRef.current = handleVerifyPlayback;
  const selectedSiteRef = useRef(selectedSite);
  selectedSiteRef.current = selectedSite;

  useEffect(() => {
    if (!onRegisterSeriesController) return;
    const ctrl: WorkbenchSeriesController = {
      getCachedEpisodeUrls: (siteId, catalog) => {
        const out = new Set<string>();
        const effectiveSiteId = siteId || selectedSiteRef.current?.id;
        if (!effectiveSiteId || !catalog) return out;
        for (const src of catalog.sources) {
          for (const ep of src.episodes) {
            const cEntry = videoPlaybackCacheRef.current[cacheKeyFor(effectiveSiteId, ep.url)];
            if (
              cEntry?.verification?.routes?.some((r) => r.playable && !r.isAdSuspect && !r.isShortClip)
            ) {
              out.add(ep.url);
            }
          }
        }
        return out;
      },
      fetchCatalogForUrl: async (detailUrl, siteId) => {
        if (!detailUrl) return undefined;
        const site =
          (siteId ? sitesRef.current.find((s) => s.id === siteId) : undefined) ||
          sitesRef.current.find((s) => detailUrl.startsWith(s.mainUrl)) ||
          selectedSiteRef.current;
        if (!site) return undefined;
        const cacheKey = cacheKeyFor(site.id, detailUrl);
        const cachedCat = videoPlaybackCacheRef.current[cacheKey]?.verification?.seriesCatalog;
        if (cachedCat?.isSeries) return cachedCat;
        try {
          const res = await withUiTimeout(
            verifySitePlaybackSmart(
              site,
              {
                detailUrl,
                enableBrowserSniff: false,
                forceBrowserSniff: false,
              },
              {
                customCookie: customCookieRef.current,
                customReferer: customRefererRef.current,
                customUserAgent: customUserAgentRef.current,
                useProxy: isSiteProxyEnabled(site),
              }
            ),
            18000,
            '加载剧集目录超时'
          );
          if (res.verification?.seriesCatalog?.isSeries) {
            const cat = res.verification.seriesCatalog;
            activeSeriesCatalogRef.current = { siteId: site.id, catalog: cat };
            const entry: CachedVideoPlayback = {
              siteId: site.id,
              detailUrl: res.verification.testedDetailUrl || detailUrl,
              title: res.verification.testedTitle || site.name,
              posterUrl: res.verification.testedMetadata?.posterUrl,
              metadata: res.verification.testedMetadata,
              verification: res.verification,
              logs: res.logs || [],
              mediaProxyToken: res.mediaProxyToken,
              cachedAt: Date.now(),
            };
            videoPlaybackCacheRef.current = {
              ...videoPlaybackCacheRef.current,
              [cacheKey]: entry,
            };
            setVideoPlaybackCache((prev) => ({
              ...prev,
              [cacheKey]: entry,
            }));
            return cat;
          }
        } catch {
          // ignore background catalog restore errors
        }
        return undefined;
      },
      playEpisode: async ({ episode, sourceLabel, siteId, catalog, baseTitle, posterUrl }) => {
        const site =
          (siteId ? sitesRef.current.find((s) => s.id === siteId) : undefined) ||
          selectedSiteRef.current ||
          sitesRef.current.find((s) => episode.url.startsWith(s.mainUrl));
        if (!site) {
          return { ok: false, error: '未找到对应站点配置，请在提取工坊打开' };
        }

        const pickBestPlayableRoute = (pv: PlaybackVerificationSummary) => {
          const playableRoutes = pv.routes
            .map((route, originalIdx) => ({ route, originalIdx }))
            .filter(({ route }) => route.playable && !route.isAdSuspect && !route.isShortClip);
          if (playableRoutes.length > 0) return playableRoutes[0];
          const fallbackRoutes = pv.routes
            .map((route, originalIdx) => ({ route, originalIdx }))
            .filter(({ route }) => route.playable && !route.isAdSuspect);
          return fallbackRoutes[0] || null;
        };

        const prefetchNextEpisode = (
          currentEpisodeUrl: string,
          mergedCat: import('../types/cloudstream').SeriesCatalog | undefined
        ) => {
          const sources = mergedCat?.sources || [];
          if (sources.length === 0) return;
          let nextEp: { url: string; label: string } | null = null;
          for (const src of sources) {
            const idx = src.episodes.findIndex((e) => e.url === currentEpisodeUrl);
            if (idx >= 0 && idx + 1 < src.episodes.length) {
              nextEp = src.episodes[idx + 1];
              break;
            }
          }
          if (!nextEp?.url) return;
          const nextKey = cacheKeyFor(site.id, nextEp.url);
          if (
            videoPlaybackCacheRef.current[nextKey]?.verification?.routes?.some(
              (r) => r.playable && !r.isAdSuspect
            ) ||
            prefetchInFlightRef.current.has(nextKey)
          ) {
            return;
          }
          prefetchInFlightRef.current.add(nextKey);
          const hostSession = getEphemeralHostSession(site.mainUrl);
          const pfCookie =
            [customCookieRef.current.trim(), hostSession?.cookies].filter(Boolean).join('; ') ||
            undefined;
          void fastDecryptEpisodeSmart(nextEp.url, {
            site,
            title: baseTitle || site.name,
            cookie: pfCookie,
            referer: resolveSiteHomeUrl(site),
            userAgent: customUserAgentRef.current.trim() || hostSession?.userAgent || undefined,
            useProxy: isSiteProxyEnabled(site),
            timeoutMs: 2800,
          })
            .then((pfRes) => {
              if (!pfRes.verification || !pickBestPlayableRoute(pfRes.verification)) return;
              const pfEntry: CachedVideoPlayback = {
                siteId: site.id,
                detailUrl: nextEp!.url,
                title: baseTitle || site.name,
                posterUrl: posterUrl || undefined,
                verification: {
                  ...pfRes.verification,
                  seriesCatalog: mergedCat,
                },
                logs: pfRes.logs,
                cachedAt: Date.now(),
              };
              videoPlaybackCacheRef.current = {
                ...videoPlaybackCacheRef.current,
                [nextKey]: pfEntry,
              };
              setVideoPlaybackCache((prev) => ({ ...prev, [nextKey]: pfEntry }));
            })
            .catch(() => {
              // silent background prefetch
            })
            .finally(() => {
              prefetchInFlightRef.current.delete(nextKey);
            });
        };

        const launchEntry = async (entry: CachedVideoPlayback) => {
          const picked = pickBestPlayableRoute(entry.verification);
          if (!picked) {
            return { ok: false, error: `第 ${episode.label} 集暂未捕获到可播直链，请在工坊查看` };
          }
          const mergedCatalog =
            mergeSeriesCatalogs(catalog, entry.verification.seriesCatalog, episode.url) || catalog;
          await handleOpenPreviewRef.current(
            entry.verification,
            picked.route,
            picked.originalIdx,
            0,
            {
              site,
              mediaProxyToken: entry.mediaProxyToken,
              seriesCatalog: mergedCatalog,
              episodeLabel: episode.label,
              lineName: sourceLabel,
              posterUrl: posterUrl || entry.posterUrl,
            }
          );
          prefetchNextEpisode(episode.url, mergedCatalog);
          return { ok: true };
        };

        const cacheKey = cacheKeyFor(site.id, episode.url);
        const cached = videoPlaybackCacheRef.current[cacheKey];
        if (cached && pickBestPlayableRoute(cached.verification)) {
          return launchEntry(cached);
        }

        const memHitForEpisode = findMatchingSiteMemory(memoryRecordsRef.current, site);
        const epSiteMethods = [
          ...(site.playbackVerification?.decryptionMethods || []),
          ...(memHitForEpisode?.record.decryptionMethods || []),
        ];
        const epHasStaticMethod = epSiteMethods.some(
          (m) => m && m !== 'browser-network-sniff'
        );
        const preferDirectSilentSniff =
          isNativePlaybackSniffAvailable() &&
          !epHasStaticMethod &&
          Boolean(
            shouldPreferDirectSilentSniff(site) ||
              site.playbackVerification?.usedBrowserSniff ||
              memHitForEpisode?.record.usedBrowserSniff
          );

        let resolvedFromVerify: CachedVideoPlayback | null = null;
        let challengeHit = false;
        let alreadyRanSilentSniff = false;
        let fastBlockedByChallenge = false;

        // Step 1 (ultra-fast HTTP direct decrypt): ALWAYS try first (even if site was latched requiresWebView)
        // Decodes MacCMS player_aaaa enc 0/1/2, MacPlayer, iframe params & parallel embed peek in ~200-800ms.
        if (!cached) {
          try {
            const hostSession = getEphemeralHostSession(site.mainUrl);
            const fastCookie =
              [customCookieRef.current.trim(), hostSession?.cookies].filter(Boolean).join('; ') ||
              undefined;
            const fastRes = await fastDecryptEpisodeSmart(episode.url, {
              site,
              title: baseTitle || site.name,
              cookie: fastCookie,
              referer: resolveSiteHomeUrl(site),
              userAgent: customUserAgentRef.current.trim() || hostSession?.userAgent || undefined,
              useProxy: isSiteProxyEnabled(site),
              timeoutMs: 2800,
            });
            fastBlockedByChallenge = fastRes.blockedByChallenge;
            if (fastRes.verification && pickBestPlayableRoute(fastRes.verification)) {
              const mergedPv: PlaybackVerificationSummary = {
                ...fastRes.verification,
                seriesCatalog:
                  mergeSeriesCatalogs(catalog, fastRes.verification.seriesCatalog, episode.url) ||
                  catalog,
              };
              const entry: CachedVideoPlayback = {
                siteId: site.id,
                detailUrl: episode.url,
                title: baseTitle || site.name,
                posterUrl: posterUrl || undefined,
                verification: mergedPv,
                logs: fastRes.logs,
                cachedAt: Date.now(),
              };
              videoPlaybackCacheRef.current = {
                ...videoPlaybackCacheRef.current,
                [cacheKey]: entry,
              };
              setVideoPlaybackCache((prev) => ({ ...prev, [cacheKey]: entry }));
              if (site.requiresWebView && !epHasStaticMethod) {
                onUpdateSite(site.id, (prev) => ({
                  ...prev,
                  requiresWebView: false,
                  playbackVerification: {
                    ...mergedPv,
                    seriesCatalog: prev.playbackVerification?.seriesCatalog || mergedPv.seriesCatalog,
                  },
                }));
              }
              return launchEntry(entry);
            }
          } catch {
            // fall through cleanly to Step 2
          }
        }

        // Step 2A: For non-WebView-only sites (unless blocked by challenge), run full HTTP decryption + silent sniff
        if (!preferDirectSilentSniff && !fastBlockedByChallenge) {
          try {
            await handleVerifyPlaybackRef.current({
              detailUrl: episode.url,
              query: baseTitle || undefined,
              posterUrl: posterUrl || undefined,
              focusOnClick: true,
              siteOverride: site,
              parentCatalogOverride: catalog,
              skipAutoBrowserPrompt: true,
              enableBrowserSniffOverride: true,
              ...(cached ? { forceRefresh: true } : {}),
              onResolved: (entry) => {
                resolvedFromVerify = entry;
              },
            });
          } catch {
            // fall through to silent sniff / browser capture
          }
          const resolvedEntry = resolvedFromVerify as CachedVideoPlayback | null;
          if (resolvedEntry && pickBestPlayableRoute(resolvedEntry.verification)) {
            return launchEntry(resolvedEntry);
          }
          challengeHit = Boolean(resolvedEntry?.verification?.challengeExpired);
          alreadyRanSilentSniff = Boolean(resolvedEntry?.verification?.usedBrowserSniff);
        }

        // Step 2: Run a single direct silent background WebView sniff when not already attempted in Step 1
        if (!challengeHit && !alreadyRanSilentSniff && isNativePlaybackSniffAvailable()) {
          try {
            const hostSession = getEphemeralHostSession(site.mainUrl);
            const sniffCookie =
              [customCookieRef.current.trim(), hostSession?.cookies].filter(Boolean).join('; ') ||
              undefined;
            const sniffUaMode: 'mobile' | 'desktop' =
              (customUserAgentRef.current || hostSession?.userAgent || '').includes('Windows NT')
                ? 'desktop'
                : 'mobile';
            const sniffStartedAt = Date.now();
            const sniffRes = await sniffNativePlayback(episode.url, {
              ua: sniffUaMode,
              cookie: sniffCookie,
              referer: resolveSiteHomeUrl(site),
              timeoutMs: SILENT_SNIFF_TEMPLATE_DEFAULTS.timeoutMs,
              useProxy: isSiteProxyEnabled(site),
            });
            if (sniffRes.challengeDetected) challengeHit = true;
            const rawRoutes = buildSilentSniffRoutes(sniffRes, episode.url, {
              fallbackUserAgent: customUserAgentRef.current.trim() || undefined,
              sniffElapsedMs: Math.max(1, Date.now() - sniffStartedAt),
              labelPrefix: '后台抓流',
            });
            if (rawRoutes.length > 0) {
              const probedRoutes = await Promise.all(
                rawRoutes.map(async (route) => {
                  const probed = await probeStreamLatencySmart(
                    route,
                    isSiteProxyEnabled(site)
                  );
                  return mergeSilentSniffProbeRoute(route, probed);
                })
              );
              const nextPv = summarizeSilentSniffVerification({
                detailUrl: episode.url,
                title: baseTitle || site.name,
                routes: probedRoutes,
                sniffElapsedMs: Math.max(1, Date.now() - sniffStartedAt),
                capturedCookies: sniffRes.cookies,
                challengeDetected: sniffRes.challengeDetected,
                isDisguised: isDisguisedStreamRoute,
                formatLatency: formatLatencyLabel,
              });
              const mergedPv: PlaybackVerificationSummary = {
                ...nextPv,
                seriesCatalog:
                  mergeSeriesCatalogs(catalog, nextPv.seriesCatalog, episode.url) || catalog,
              };
              const entry: CachedVideoPlayback = {
                siteId: site.id,
                detailUrl: episode.url,
                title: baseTitle || site.name,
                posterUrl: posterUrl || cached?.posterUrl,
                metadata: cached?.metadata,
                verification: mergedPv,
                logs: [...(cached?.logs || []), ...sniffRes.logs],
                mediaProxyToken: cached?.mediaProxyToken,
                cachedAt: Date.now(),
              };
              videoPlaybackCacheRef.current = {
                ...videoPlaybackCacheRef.current,
                [cacheKey]: entry,
              };
              setVideoPlaybackCache((prev) => ({ ...prev, [cacheKey]: entry }));
              if (pickBestPlayableRoute(mergedPv)) {
                return launchEntry(entry);
              }
            }
          } catch {
            // fall through to visible browser fallback if available
          }
        }

        // Step 3: Last-resort visible built-in browser with autoCloseOnStream that IMMEDIATELY plays upon exit
        if (isNativeBrowserAvailable()) {
          let capturedEntry: CachedVideoPlayback | null = null;
          try {
            await handleOpenInAppBrowser(episode.url, {
              verifyOnly: true,
              autoCloseOnStream: true,
              onStreamCaptured: (entry) => {
                capturedEntry = entry;
              },
            });
          } catch {
            // ignore
          }
          if (capturedEntry && pickBestPlayableRoute((capturedEntry as CachedVideoPlayback).verification)) {
            return launchEntry(capturedEntry as CachedVideoPlayback);
          }
          return {
            ok: false,
            error: challengeHit
              ? `需要完成人机验证后重试 ${episode.label}`
              : `未能从播放页捕获 ${episode.label} 的视频流`,
          };
        }

        return {
          ok: false,
          error: challengeHit
            ? `检测到人机验证，请在工坊完成验证后播放 ${episode.label}`
            : `未获取到 ${episode.label} 的播放流，请重试或前往工坊`,
        };
      },
    };
    onRegisterSeriesController(ctrl);
    return () => onRegisterSeriesController(null);
  }, [onRegisterSeriesController]);

  async function handleCopyRouteInfo(route: VerifiedStreamRoute, rIdx: number) {
    const ok = await copyTextSafe(route.streamUrl);
    if (ok) {
      setCopiedRouteIdx(rIdx);
      setTimeout(() => setCopiedRouteIdx((cur) => (cur === rIdx ? null : cur)), 2000);
    }
  }

  function clearLongPressTimer() {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressOriginRef.current = null;
  }

  function openExternalPlayerPicker(rIdx: number) {
    setPlayerPickerRouteIdx(rIdx);
    setIsLoadingExternalPlayers(true);
    void listAvailableExternalPlayers()
      .then((players) => {
        setAvailableExternalPlayers(players);
      })
      .finally(() => {
        setIsLoadingExternalPlayers(false);
      });
  }

  function makeLongPressHandlers(onLongPress: () => void) {
    return {
      onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        clearLongPressTimer();
        longPressTriggeredRef.current = false;
        longPressOriginRef.current = { x: e.clientX, y: e.clientY };
        longPressTimerRef.current = window.setTimeout(() => {
          longPressTriggeredRef.current = true;
          clearLongPressTimer();
          onLongPress();
        }, 450);
      },
      onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
        const origin = longPressOriginRef.current;
        if (!origin) return;
        if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 10) {
          clearLongPressTimer();
        }
      },
      onPointerUp: () => clearLongPressTimer(),
      onPointerLeave: () => clearLongPressTimer(),
      onPointerCancel: () => clearLongPressTimer(),
      onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
        e.preventDefault();
        e.stopPropagation();
        if (longPressTriggeredRef.current) {
          return;
        }
        clearLongPressTimer();
        onLongPress();
      },
    };
  }

  async function handleLaunchExternalPlayer(
    pv: PlaybackVerificationSummary,
    route: VerifiedStreamRoute,
    rIdx: number,
    player: ExternalPlayerApp
  ) {
    setPlayerPickerRouteIdx(null);
    const title = `${pv.testedTitle || selectedSite?.name || '影片'} · ${route.serverLabel}`;
    const res = await launchExternalPlayer({
      url: route.streamUrl,
      packageName: player.packageName,
      title,
      referer: route.capturedHeaders?.referer,
      origin: route.capturedHeaders?.origin,
      userAgent: route.capturedHeaders?.userAgent,
    });
    const text = res.launched
      ? `已跳转「${player.label}」播放`
      : res.fallbackCopied
        ? `网页预览暂不支持直拉「${player.label}」，已复制纯 HTTP 直链（请在 Android APK 内使用）`
        : `未能调起「${player.label}」，请检查本机是否已安装该播放器`;
    setPlayerActionNotice({ routeIdx: rIdx, text });
    setTimeout(() => {
      setPlayerActionNotice((cur) => (cur?.routeIdx === rIdx ? null : cur));
    }, 3000);
  }

  function handleSetDefaultExternalPlayer(player: ExternalPlayerApp, rIdx: number) {
    const saved = saveDefaultExternalPlayer(player);
    setDefaultExternalPlayer(saved);
    setPlayerPickerRouteIdx(null);
    setPlayerActionNotice({
      routeIdx: rIdx,
      text: `已将「${saved.label}」设为默认播放器，点击芯片即可直接跳转`,
    });
    setTimeout(() => {
      setPlayerActionNotice((cur) => (cur?.routeIdx === rIdx ? null : cur));
    }, 2800);
  }

  function handleClearDefaultExternalPlayer(rIdx: number) {
    clearDefaultExternalPlayer();
    setDefaultExternalPlayer(null);
    setPlayerActionNotice({
      routeIdx: rIdx,
      text: '已取消默认第三方播放器',
    });
    setTimeout(() => {
      setPlayerActionNotice((cur) => (cur?.routeIdx === rIdx ? null : cur));
    }, 2200);
  }

  const filteredSites = sites.filter((site) => {
    const q = searchFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      site.name.toLowerCase().includes(q) ||
      site.mainUrl.toLowerCase().includes(q) ||
      site.cmsType.toLowerCase().includes(q)
    );
  });

  function handleLoadSampleUrls() {
    setInputMode('url');
    setFormError(null);
    setExtractErrors([]);
    setUrlBatchText(SAMPLE_SITE_FIXTURES.map((f) => f.url).join('\n'));
  }

  function handleLoadSampleHtml() {
    setInputMode('html');
    setFormError(null);
    setExtractErrors([]);
    setHtmlSiteUrl(SAMPLE_SITE_FIXTURES[0].url);
    setHtmlSource(SAMPLE_SITE_FIXTURES[0].html);
  }

  async function handleExtractUrls(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    setExtractErrors([]);

    if (!urlBatchText.trim()) {
      setFormError('请先输入至少一个视频网站地址，或点击“载入示例网站”体验自动提取。');
      return;
    }

    const { validUrls, invalidLines } = parseUrlBatch(urlBatchText);
    if (validUrls.length === 0) {
      setFormError(`未识别到有效域名：${invalidLines.slice(0, 3).join('、')}`);
      return;
    }

    setIsExtracting(true);
    try {
      const singleMatchedSite =
        validUrls.length === 1 ? findExistingSiteByRootDomain(validUrls[0]) : null;
      const data = await withUiTimeout(
        extractUrlsSmart(validUrls, includeDetailProbe, {
          customCookie,
          customReferer,
          customUserAgent,
          useProxy: singleMatchedSite ? isSiteProxyEnabled(singleMatchedSite) : true,
        }),
        42000,
        '自动提取耗时过长已超时（42秒），请检查站点网络或改用源码提取'
      );

      const combinedErrors: ExtractionErrorItem[] = [
        ...invalidLines.map((line) => ({ url: line, error: '网址格式不正确，已跳过' })),
        ...(data.errors || []),
      ];
      setExtractErrors(combinedErrors);

      if (data.sites && data.sites.length > 0) {
        onAddSites(data.sites);
      } else if (combinedErrors.length === 0) {
        setFormError('未提取到任何站点数据，请检查目标网址是否可访问。');
      }
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : '自动提取失败，可改用“源码粘贴提取”直接解析网页 HTML / JSON / cURL。'
      );
    } finally {
      setIsExtracting(false);
    }
  }

  function parseHtmlWithFallback(targetUrl: string, rawHtml: string): ExtractedSiteProfile {
    const base = extractHtmlLocally(targetUrl, rawHtml);
    const trace: string[] = ['本地源码解析完成'];
    if (isAntiBotChallengeHtml(rawHtml)) {
      trace.push('检测到反爬人机验证特征（Cloudflare / F5 TSPD）');
    }

    if (base.matchedCardCount === 0) {
      const embedded = extractEmbeddedStructuredData(rawHtml, base.mainUrl);
      if (embedded && embedded.sampleItems.length > 0) {
        trace.push(`HTML 卡片为 0，已通过「${embedded.strategy}」恢复 ${embedded.sampleItems.length} 条`);
        return {
          ...base,
          cmsType: embedded.cmsHint || base.cmsType,
          apiEndpoint: embedded.apiEndpoint || base.apiEndpoint,
          extractionStrategy: embedded.strategy,
          sampleItems: embedded.sampleItems,
          matchedCardCount: embedded.sampleItems.length,
          streamHints: {
            ...base.streamHints,
            hasM3u8: base.streamHints.hasM3u8 || Boolean(embedded.hasM3u8),
            hasMp4: base.streamHints.hasMp4 || Boolean(embedded.hasMp4),
          },
          requiresWebView: !embedded.hasM3u8 && !embedded.hasMp4,
          status: 1,
          fallbackTrace: trace,
        };
      }
      if (embedded?.apiEndpoint) {
        trace.push(`在脚本中嗅探到潜在接口：${embedded.apiEndpoint}`);
        return {
          ...base,
          cmsType: embedded.cmsHint || base.cmsType,
          apiEndpoint: embedded.apiEndpoint,
          extractionStrategy: embedded.strategy,
          requiresWebView: true,
          warnings: [
            ...base.warnings,
            `检测到站点内置接口 ${embedded.apiEndpoint}，可在浏览器访问该接口复制 JSON 粘贴到这里进一步精准解析。`,
          ],
          fallbackTrace: trace,
        };
      }
      trace.push('未发现静态卡片，已自动启用 WebViewResolver 嗅探备用链');
      return {
        ...base,
        extractionStrategy: 'HTML 源码 + WebViewResolver 嗅探兜底',
        requiresWebView: true,
        fallbackTrace: trace,
      };
    }

    return {
      ...base,
      extractionStrategy: 'HTML 源码 DOM 选择器提取',
      fallbackTrace: trace,
    };
  }

  async function handleExtractHtml(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    setExtractErrors([]);
    setHtmlHint(null);

    const trimmedSource = htmlSource.trim();
    if (!trimmedSource) {
      setFormError('请粘贴网页 HTML 源码、JSON API 响应，或 DevTools 复制的 cURL 命令。');
      return;
    }

    // 1. Handle pasted DevTools "Copy as cURL" commands automatically
    const parsedCurl = parseCurlCommand(trimmedSource);
    if (parsedCurl) {
      setHtmlSiteUrl(parsedCurl.url);
      if (parsedCurl.referer) setCustomReferer(parsedCurl.referer);
      if (parsedCurl.userAgent) setCustomUserAgent(parsedCurl.userAgent);
      if (parsedCurl.cookie) setCustomCookie(parsedCurl.cookie);
      if (parsedCurl.referer || parsedCurl.userAgent || parsedCurl.cookie) {
        setShowAdvancedHeaders(true);
      }

      setIsExtracting(true);
      try {
        const curlMatchedSite = findExistingSiteByRootDomain(parsedCurl.url);
        const resp = await fetch(apiUrl('/api/fetch-html'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...buildProxyRequestHeaders(
              curlMatchedSite ? isSiteProxyEnabled(curlMatchedSite) : true
            ),
          },
          body: JSON.stringify({
            url: parsedCurl.url,
            customCookie: parsedCurl.cookie || customCookie || undefined,
            customReferer: parsedCurl.referer || customReferer || undefined,
            customUserAgent: parsedCurl.userAgent || customUserAgent || undefined,
          }),
        });
        const data = (await resp.json().catch(() => ({}))) as {
          finalUrl?: string;
          html?: string;
          isAntiBotChallenge?: boolean;
          error?: string;
        };
        if (!resp.ok || !data.html) {
          setFormError(data.error || '使用 cURL 参数拉取目标接口失败，请直接粘贴浏览器返回的 HTML 或 JSON 响应。');
          return;
        }

        const effectiveUrl = data.finalUrl || parsedCurl.url;
        const bodyTrimmed = data.html.trim();
        setHtmlSource(data.html);
        if (bodyTrimmed.startsWith('{') || bodyTrimmed.startsWith('[')) {
          const jsonProfile = buildProfileFromJsonPayload(effectiveUrl, bodyTrimmed);
          jsonProfile.fallbackTrace = ['已解析 cURL 命令并自动携带请求头抓取 JSON 接口'];
          onAddSites([jsonProfile]);
          setHtmlHint(`已通过 cURL 自动抓取并解析 JSON 响应（识别 ${jsonProfile.matchedCardCount} 条影片）。`);
        } else {
          const htmlProfile = parseHtmlWithFallback(effectiveUrl, data.html);
          htmlProfile.fallbackTrace = [
            '已解析 cURL 命令并携带请求头抓取目标页',
            ...(htmlProfile.fallbackTrace || []),
          ];
          onAddSites([htmlProfile]);
          setHtmlHint(
            data.isAntiBotChallenge
              ? '目标仍返回了反爬验证页，已保留源码供检查；建议在浏览器直接复制完整渲染 HTML 或 API JSON。'
              : `已通过 cURL 自动抓取并完成解析（匹配 ${htmlProfile.matchedCardCount} 条卡片）。`
          );
        }
      } catch {
        setFormError('请求解析服务失败，请稍后重试或直接粘贴响应内容。');
      } finally {
        setIsExtracting(false);
      }
      return;
    }

    if (!htmlSiteUrl.trim()) {
      setFormError('请输入对应的网站地址（例如 https://example.com）。');
      return;
    }

    setIsExtracting(true);
    try {
      // 2. Handle pasted raw JSON API responses (MacCMS / WordPress / custom REST APIs)
      if (trimmedSource.startsWith('{') || trimmedSource.startsWith('[')) {
        const jsonProfile = buildProfileFromJsonPayload(htmlSiteUrl.trim(), trimmedSource);
        jsonProfile.fallbackTrace = ['直接粘贴 JSON API 响应并完成字段自动映射'];
        onAddSites([jsonProfile]);
        setHtmlHint(`已通过 JSON API 自动提取 ${jsonProfile.matchedCardCount} 条影片记录。`);
        return;
      }

      // 3. Handle HTML source with embedded JSON-LD / __NEXT_DATA__ fallback
      const site = parseHtmlWithFallback(htmlSiteUrl.trim(), htmlSource);
      onAddSites([site]);
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : '内容解析失败，请确认粘贴的是完整的 HTML、JSON 或 cURL 命令。'
      );
    } finally {
      setIsExtracting(false);
    }
  }

  function getNormalizedPreviewUrl(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.toString();
      }
      return null;
    } catch {
      return null;
    }
  }

  async function handleFetchRawHtmlToEditor() {
    setFormError(null);
    setHtmlHint(null);
    const target = getNormalizedPreviewUrl(htmlSiteUrl);
    if (!target) {
      setFormError('请先输入有效的视频网站地址（例如 https://example.com）。');
      return;
    }

    setIsFetchingHtml(true);
    try {
      const targetMatchedSite = findExistingSiteByRootDomain(target);
      const resp = await fetch(apiUrl('/api/fetch-html'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildProxyRequestHeaders(
            targetMatchedSite ? isSiteProxyEnabled(targetMatchedSite) : true
          ),
        },
        body: JSON.stringify({
          url: target,
          customCookie: customCookie.trim() || undefined,
          customReferer: customReferer.trim() || undefined,
          customUserAgent: customUserAgent.trim() || undefined,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        finalUrl?: string;
        html?: string;
        isAntiBotChallenge?: boolean;
        error?: string;
      };
      if (!resp.ok || !data.html) {
        setFormError(data.error || '未能获取网页源码，可点“复制取源码脚本”在浏览器里一键复制。');
        return;
      }
      setHtmlSiteUrl(data.finalUrl || target);
      setHtmlSource(data.html);
      if (data.isAntiBotChallenge) {
        setHtmlHint(
          '已拉取到源码，但检测到网站返回了反爬人机验证页（Cloudflare / F5 TSPD）。建议在浏览器打开通过验证后，使用“一键取源码脚本”或 DevTools 的 Copy as cURL 粘贴到这里。'
        );
      } else {
        setHtmlHint(`已成功拉取内容（共 ${data.html.length.toLocaleString()} 字符），点击“智能解析内容”即可提取。`);
      }
    } catch {
      setFormError('无法连接抓取服务，请改用“在浏览器打开该站”并复制网页源码后粘贴。');
    } finally {
      setIsFetchingHtml(false);
    }
  }

  async function handlePasteFromClipboard() {
    setFormError(null);
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        setFormError('剪贴板为空，请先复制网页源码、JSON 响应或 cURL 命令。');
        return;
      }
      setHtmlSource(text);
      const parsedCurl = parseCurlCommand(text);
      if (parsedCurl) {
        setHtmlSiteUrl(parsedCurl.url);
        if (parsedCurl.referer) setCustomReferer(parsedCurl.referer);
        if (parsedCurl.userAgent) setCustomUserAgent(parsedCurl.userAgent);
        if (parsedCurl.cookie) setCustomCookie(parsedCurl.cookie);
        if (parsedCurl.referer || parsedCurl.userAgent || parsedCurl.cookie) {
          setShowAdvancedHeaders(true);
        }
        setHtmlHint('已识别到 DevTools cURL 命令并自动填入网址与请求头，点击“智能解析内容”即可执行抓取。');
      } else if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
        setHtmlHint(`已粘贴 JSON 响应（${text.length.toLocaleString()} 字符），确认网址后点击“智能解析内容”即可提取。`);
      } else {
        setHtmlHint(`已从剪贴板粘贴 ${text.length.toLocaleString()} 字符，可直接点击“智能解析内容”。`);
      }
    } catch {
      setFormError('当前浏览器不允许网页自动读取剪贴板，请点击输入框后按 Ctrl+V / 长按粘贴。');
    }
  }

  async function handleCopyBookmarklet() {
    try {
      await navigator.clipboard.writeText(COPY_SOURCE_BOOKMARKLET);
      setCopiedBookmarklet(true);
      setHtmlHint(
        '已复制「一键取源码」书签脚本！用法：在浏览器打开目标视频站后，将脚本保存为书签点一下（或在 F12 控制台回车运行），即可自动复制完整渲染后的 HTML。'
      );
      setTimeout(() => setCopiedBookmarklet(false), 2000);
    } catch {
      setFormError('复制脚本失败，请手动允许剪贴板权限。');
    }
  }

  function syncBrowserSessionEphemeral(capture: InAppBrowserCapture): string[] {
    const notes: string[] = [];
    if (capture.cookies?.trim()) {
      // Security: Keep user browser session cookies strictly in ephemeral React state, never persisted to localStorage/JSON/GitHub.
      setCustomCookie(capture.cookies.trim());
      try {
        setCustomCookieHost(new URL(capture.url).hostname.toLowerCase());
      } catch {
        setCustomCookieHost(null);
      }
      setShowAdvancedHeaders(true);
      notes.push('已临时同步会话 Cookie（仅当前页面有效，不写入导出 JSON/GitHub）');
    }
    if (capture.userAgent?.trim()) {
      setCustomUserAgent(capture.userAgent.trim());
      setShowAdvancedHeaders(true);
      notes.push('已同步浏览器 UA');
    }
    if (capture.capturedStreams && capture.capturedStreams.length > 0) {
      notes.push(`已捕获 ${capture.capturedStreams.length} 条播放流`);
    }
    return notes;
  }

  function applyCapturedStreamsToSite(
    site: ExtractedSiteProfile,
    capture: InAppBrowserCapture
  ): ExtractedSiteProfile {
    const rawStreams = capture.capturedStreams || [];
    if (rawStreams.length === 0) return site;
    const byUrl = new Map<string, (typeof rawStreams)[number]>();
    for (const s of rawStreams) {
      if (s?.url && /^https?:\/\//i.test(s.url) && !byUrl.has(s.url)) {
        byUrl.set(s.url, s);
      }
    }
    const orderedUrls = rankAndFilterExtractedStreams(Array.from(byUrl.keys()), capture.url);
    const hasNonAd = orderedUrls.some((u) => !isLikelyAdOrPreviewStreamUrl(u));
    const routes = orderedUrls
      .filter((u) => !hasNonAd || !isLikelyAdOrPreviewStreamUrl(u))
      .slice(0, 8)
      .map((u, idx) => {
        const s = byUrl.get(u)!;
        const adSuspect = isLikelyAdOrPreviewStreamUrl(u);
        const headers = resolveBestBrowserStreamHeaders(s, capture.url, capture.userAgent);
        return {
          serverLabel: `浏览器抓流 ${idx + 1}`,
          streamUrl: s.url,
          streamType: s.streamType || ('hls' as const),
          decryptionChain: ['内置浏览器实时抓流'],
          capturedHeaders: headers,
          playable: !adSuspect,
          isAdSuspect: adSuspect || undefined,
          statusText: adSuspect
            ? '疑似广告/直播窗流（已自动过滤）'
            : '内置浏览器捕获（正在校验可播性与延迟...）',
          source: 'browser-sniff' as const,
        };
      });
    if (routes.length === 0) return site;
    const nonAdRoutes = routes.filter((r) => !r.isAdSuspect);
    const best = nonAdRoutes[0] || routes[0];
    return {
      ...site,
      playbackVerification: {
        verifiedAt: new Date().toISOString(),
        status: nonAdRoutes.length > 0 ? 'playable' : 'partial',
        testedTitle: capture.title || site.name,
        testedDetailUrl: capture.url,
        playableCount: nonAdRoutes.length,
        totalRoutesTested: routes.length,
        bestStreamUrl: best.streamUrl,
        bestStreamType: best.streamType,
        bestHeaders: best.capturedHeaders,
        decryptionMethods: ['browser-network-sniff'],
        usedBrowserSniff: true,
        summaryText:
          nonAdRoutes.length > 0
            ? `内置浏览器实时捕获 ${nonAdRoutes.length} 条候选流（正在校验真实可播性与延迟）`
            : '仅捕获到疑似广告/直播窗流，请继续在内置浏览器播放正片后再回填',
        routes,
      },
    };
  }

  function handleApplyBrowserFill(capture: InAppBrowserCapture) {
    setInputMode('html');
    setHtmlSiteUrl(capture.url);
    setHtmlSource(capture.html);
    const notes = syncBrowserSessionEphemeral(capture);
    const extraHint = notes.length > 0 ? `；${notes.join('，')}` : '';
    setHtmlHint(
      `已从内置浏览器捕获源码（${capture.html.length.toLocaleString()} 字符 · ${
        capture.source === 'dom' ? '实时渲染 DOM' : '服务端抓取'
      }${extraHint}），点击“智能解析内容”即可生成规则。`
    );
  }

  function findExistingSiteByRootDomain(rawUrl: string): ExtractedSiteProfile | undefined {
    const targetHost = normalizeSiteHost(rawUrl);
    if (!targetHost) return undefined;
    const pool = selectedSite ? [selectedSite, ...sites] : sites;
    return pool.find((s) => {
      const sh = normalizeSiteHost(s.mainUrl);
      if (sh && sh.rootDomain === targetHost.rootDomain) return true;
      if (s.homePageUrl) {
        const hh = normalizeSiteHost(s.homePageUrl);
        if (hh && hh.rootDomain === targetHost.rootDomain) return true;
      }
      return false;
    });
  }

  function looksLikeVideoDetailUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length === 0) return false;
      if (segments.length === 1 && /^[a-z]{2}(?:-[a-z]{2})?$/i.test(segments[0])) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function handleApplyBrowserExtract(capture: InAppBrowserCapture) {
    setFormError(null);
    setExtractErrors([]);
    setHtmlSiteUrl(capture.url);
    setHtmlSource(capture.html);
    const notes = syncBrowserSessionEphemeral(capture);
    let site = parseHtmlWithFallback(capture.url, capture.html);
    const existing = findExistingSiteByRootDomain(capture.url);
    if (existing) {
      if (existing.homePageUrl) {
        site = { ...site, homePageUrl: existing.homePageUrl };
      }
      if (existing.searchTemplateLocked) {
        site = {
          ...site,
          searchTemplateLocked: true,
          searchUrlTemplate: existing.searchUrlTemplate,
          searchConfig: existing.searchConfig,
          savedSniffResult: existing.savedSniffResult,
        };
      }
    }
    site = applyCapturedStreamsToSite(site, capture);
    site.fallbackTrace = [
      capture.source === 'dom'
        ? '内置浏览器实时渲染 DOM 一键提取'
        : '内置浏览器当前页面源码抓取提取',
      ...notes,
      ...(site.fallbackTrace || []),
    ];
    onAddSites([site]);
    if (
      site.playbackVerification &&
      (site.playbackVerification.status === 'playable' ||
        site.playbackVerification.playableCount > 0)
    ) {
      onMemorizeSite?.(site);
    }
    const extraHint = notes.length > 0 ? `（${notes.join(' · ')}）` : '';
    setHtmlHint(
      `已从内置浏览器一键提取「${site.name}」（匹配 ${site.matchedCardCount} 条影片卡片）${extraHint}。`
    );
  }

  async function handleOpenInAppBrowser(
    rawCandidate?: string,
    opts?: {
      verifyOnly?: boolean;
      autoCloseOnStream?: boolean;
      onStreamCaptured?: (entry: CachedVideoPlayback) => void;
    }
  ) {
    setFormError(null);
    const firstUrlLine = (urlBatchText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    const targetRaw = rawCandidate ?? (inputMode === 'url' ? firstUrlLine || htmlSiteUrl : htmlSiteUrl);
    const target = getNormalizedPreviewUrl(targetRaw || '');
    if (!target) {
      setFormError('请先输入一个有效的视频网站地址（例如 https://example.com）再打开内置浏览器。');
      return;
    }

    const existingForTarget = findExistingSiteByRootDomain(target);
    const effectiveVerifyOnly = Boolean(opts?.verifyOnly || existingForTarget);
    const effectiveAutoCloseOnStream = Boolean(
      opts?.autoCloseOnStream ??
        (effectiveVerifyOnly && !isMediaResourceUrl(target) && looksLikeVideoDetailUrl(target))
    );

    // In standalone Android APK, open the real native Chromium WebView browser directly
    if (isNativeBrowserAvailable()) {
      const savedScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
      try {
        sessionStorage.setItem('sf_workbench_restore_scroll_v1', String(Math.round(savedScrollY)));
      } catch {
        // ignore storage errors
      }
      try {
        const res = await openNativeBrowser({
          url: target,
          ua: 'mobile',
          verifyOnly: effectiveVerifyOnly,
          autoCloseOnStream: effectiveAutoCloseOnStream,
          useProxy: existingForTarget
            ? isSiteProxyEnabled(existingForTarget)
            : isSiteProxyEnabled(selectedSite),
        });
        if (savedScrollY > 120 && typeof window !== 'undefined') {
          window.requestAnimationFrame(() => {
            if (window.scrollY < 40) {
              window.scrollTo({ top: savedScrollY, behavior: 'auto' });
            }
          });
        }
        if (res) {
          const capture: InAppBrowserCapture = {
            url: res.url || target,
            html: res.html || '',
            title: res.title,
            source: 'dom',
            cookies: res.cookies,
            userAgent: res.userAgent,
            capturedStreams: res.capturedStreams,
          };
          const syncNotes = syncBrowserSessionEphemeral(capture);
          if (res.action === 'fill' && capture.html && !effectiveVerifyOnly) {
            handleApplyBrowserFill(capture);
          } else if (res.action === 'extract' && capture.html && !effectiveVerifyOnly) {
            handleApplyBrowserExtract(capture);
          } else if (capture.capturedStreams && capture.capturedStreams.length > 0) {
            const matchedSite = findExistingSiteByRootDomain(capture.url || target) || selectedSite;
            if (matchedSite) {
              const withStreams = applyCapturedStreamsToSite(matchedSite, capture);
              onUpdateSite(matchedSite.id, (prev) =>
                applyCapturedStreamsToSite(prev, capture)
              );
              if (withStreams.playbackVerification) {
                const capturedUrl = withStreams.playbackVerification.testedDetailUrl || target;
                const key = cacheKeyFor(matchedSite.id, capturedUrl);
                const existing = videoPlaybackCacheRef.current[key];
                const capturedEntry: CachedVideoPlayback = {
                  siteId: matchedSite.id,
                  detailUrl: capturedUrl,
                  title:
                    (!isGenericOrLanguageTitle(existing?.title) ? existing?.title : undefined) ||
                    (!isGenericOrLanguageTitle(capture.title) ? capture.title : undefined) ||
                    existing?.metadata?.code ||
                    existing?.title ||
                    capture.title ||
                    '未命名影片',
                  posterUrl: existing?.posterUrl,
                  metadata: existing?.metadata,
                  verification: withStreams.playbackVerification,
                  logs: [
                    ...(existing?.logs || []),
                    ...syncNotes,
                    `已从内置浏览器自动捕获并回填 ${withStreams.playbackVerification.playableCount} 条播放流`,
                  ],
                  mediaProxyToken: existing?.mediaProxyToken,
                  cachedAt: Date.now(),
                };
                videoPlaybackCacheRef.current = {
                  ...videoPlaybackCacheRef.current,
                  [key]: capturedEntry,
                };
                setVideoPlaybackCache((prev) => ({
                  ...prev,
                  [key]: capturedEntry,
                }));
                if (isSitePlayableVerified(withStreams)) {
                  onMemorizeSite?.(withStreams);
                }
                setPlaybackVerifyLogs((prev) => [
                  ...prev,
                  ...syncNotes,
                  `已从内置浏览器捕获 ${withStreams.playbackVerification!.totalRoutesTested} 条候选流，正在并发校验真实可播性、直播广告窗与响应延迟...`,
                ]);
                setSelectedRouteTabIdx(0);
                if (opts?.onStreamCaptured) {
                  opts.onStreamCaptured(capturedEntry);
                } else {
                  void handleProbeRoutes(withStreams.playbackVerification);
                }
              }
            }
          } else if (syncNotes.length > 0) {
            setPlaybackVerifyLogs((prev) => [...prev, ...syncNotes]);
          }
          setSessionNowTick(Date.now());
        }
        return;
      } catch {
        // Fallback smoothly to full-screen web browser modal if native call throws
      }
    }

    setHtmlSiteUrl(target);
    setBrowserVerifyOnly(effectiveVerifyOnly);
    setBrowserUrl(target);
  }

  async function handleOpenSearchInBrowser(
    targetUrl: string,
    query: string,
    options?: { allowManualLogin?: boolean }
  ) {
    if (!selectedSite) return;
    setSearchTestError(null);
    if (isNativeBrowserAvailable()) {
      try {
        const res = await openNativeBrowser({
          url: targetUrl,
          ua: 'mobile',
          // When a site requires manual account login (e.g. uaa002.com), do NOT auto-close right after Cloudflare clears
          autoCloseOnPass: !options?.allowManualLogin,
          autoCaptureHtml: !options?.allowManualLogin,
          verifyOnly: true,
          useProxy: isSiteProxyEnabled(selectedSite),
        });
        if (!res) return;
        const notes = syncBrowserSessionEphemeral({
          url: res.url || targetUrl,
          html: res.html || '',
          title: res.title,
          source: 'dom',
          cookies: res.cookies,
          userAgent: res.userAgent,
          capturedStreams: res.capturedStreams,
        });
        if (res.html && res.html.trim().length > 0) {
          const parsed = parseSearchResponse(
            res.html,
            res.url || targetUrl,
            selectedSite.mainUrl,
            query,
            selectedSite.selectors,
            selectedSite.searchConfig?.detailUrlPattern
          );
          if (parsed.items.length > 0) {
            const usedTpl = selectedSite.searchUrlTemplate || '/?s={query}';
            const usedMethod = selectedSite.searchConfig?.method || 'GET';
            setSearchTestResult({
              query,
              items: parsed.items,
              usedTemplate: usedTpl,
              usedMethod,
              usedSelector: parsed.matchedSelector,
              responseType: parsed.responseType,
              detailUrlPattern: parsed.detailUrlPattern || selectedSite.searchConfig?.detailUrlPattern,
              directMatchCount: parsed.directMatchCount,
              trace: [
                `已从内置浏览器直接抓回搜索结果：${parsed.items.length} 条（直接匹配 ${parsed.directMatchCount} 条）`,
                ...notes,
              ],
            });
            setSearchPage(1);
            if (parsed.directMatchCount > 0) {
              const verifiedAttempt: SearchDirectoryProbeAttempt = {
                template: usedTpl,
                method: usedMethod,
                paramName: selectedSite.searchConfig?.paramName,
                kind: parsed.responseType,
                source: 'current',
                label: '内置浏览器抓回实测通过',
                status: 'verified',
                directMatchCount: parsed.directMatchCount,
                totalCount: parsed.items.length,
                matchedSelector: parsed.matchedSelector || selectedSite.searchConfig?.listItemSelector,
                detailUrlPattern: parsed.detailUrlPattern || selectedSite.searchConfig?.detailUrlPattern,
                responseType: parsed.responseType,
                sampleItems: parsed.items.slice(0, 5),
                discoveredConfig: {
                  ...selectedSite.searchConfig,
                  method: usedMethod,
                  responseType: parsed.responseType,
                  verified: true,
                  verifiedQuery: query,
                  verifiedCount: parsed.directMatchCount,
                  ...(parsed.matchedSelector ? { listItemSelector: parsed.matchedSelector } : {}),
                  ...(parsed.detailUrlPattern ? { detailUrlPattern: parsed.detailUrlPattern } : {}),
                },
                durationMs: 0,
              };
              applySearchAttemptToSite(verifiedAttempt, query);
            }
            return;
          }
        }
        // If browser only passed the challenge or returned empty/partial HTML with cookies, retry automatically
        if (res.action === 'challenge_solved' || res.cookies) {
          void handleTestSiteSearch(query);
          return;
        }
        setSearchTestError('已自动抓回并退出内置浏览器，但未解析出匹配影片，可点击「自动嗅探目录」或切换关键词再试');
        return;
      } catch {
        // Fall through to web browser modal if native call throws
      }
    }
    setHtmlSiteUrl(targetUrl);
    setBrowserVerifyOnly(true);
    setBrowserUrl(targetUrl);
  }

  function toggleTvType(site: ExtractedSiteProfile, tvType: TvType) {
    const exists = site.tvTypes.includes(tvType);
    const next = exists
      ? site.tvTypes.filter((t) => t !== tvType)
      : [...site.tvTypes, tvType];
    onUpdateSite(site.id, (prev) => ({
      ...prev,
      tvTypes: next.length > 0 ? next : [tvType],
    }));
  }

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Opening Studio Hero (compact welcome when empty, sleek header strip once sites exist) */}
      {sites.length === 0 ? (
        <section
          aria-label="云流源工坊开屏引导"
          className="bg-white border border-slate-200 rounded-2xl overflow-hidden"
        >
          <div className="grid grid-cols-1 lg:grid-cols-12 items-stretch">
            <div className="lg:col-span-7 p-5 sm:p-7 flex flex-col justify-between gap-5">
              <div className="space-y-3 max-w-xl">
                <div className="text-xs font-medium text-slate-500">
                  <span className="text-slate-900 font-semibold">云流源工坊</span>
                  <span className="mx-1.5 text-slate-300">/</span>
                  <span>CloudStream v3 规则提取</span>
                </div>

                <h1 className="text-[clamp(1.5rem,2.8vw,2.15rem)] font-bold tracking-tight text-slate-950 [text-wrap:balance] leading-[1.2]">
                  输入网址，直达可搜可播的 .cs3 扩展
                </h1>

                <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                  自动提取分类与选择器，实测搜索目录并解密播放直链，一键同步 GitHub 编译插件。
                </p>

                <div className="pt-1 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setInputMode('url');
                      const el = document.getElementById('url-batch-input');
                      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                      el?.focus();
                    }}
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2 min-h-[40px] text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
                  >
                    <span>开始提取</span>
                    <ArrowRight className="w-4 h-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenInAppBrowser()}
                    className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 min-h-[40px] text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Compass className="w-4 h-4 text-blue-600" aria-hidden="true" />
                    <span>内置浏览器</span>
                  </button>
                  {onOpenHistoryDrawer && (
                    <button
                      type="button"
                      onClick={onOpenHistoryDrawer}
                      className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 min-h-[40px] text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
                    >
                      <History className="w-4 h-4 text-slate-600" aria-hidden="true" />
                      <span>历史{historyCount > 0 ? ` (${historyCount})` : ''}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleLoadSampleUrls}
                    className="px-3 py-2 min-h-[40px] text-xs sm:text-sm font-medium text-slate-600 hover:text-slate-950 transition-colors whitespace-nowrap shrink-0 rounded-lg"
                  >
                    载入示例
                  </button>
                </div>
              </div>

              <div className="border-t border-slate-100 pt-3.5 grid grid-cols-3 gap-3 text-xs">
                <div>
                  <span className="font-mono text-slate-400 tabular-nums mr-1">01</span>
                  <span className="font-medium text-slate-900">抓取结构</span>
                </div>
                <div>
                  <span className="font-mono text-slate-400 tabular-nums mr-1">02</span>
                  <span className="font-medium text-slate-900">目录与播测</span>
                </div>
                <div>
                  <span className="font-mono text-slate-400 tabular-nums mr-1">03</span>
                  <span className="font-medium text-slate-900">同步编译</span>
                </div>
              </div>
            </div>

            <div className="lg:col-span-5 relative min-h-[160px] sm:min-h-[200px] lg:min-h-full bg-slate-100 border-t lg:border-t-0 lg:border-l border-slate-200 overflow-hidden">
              {!heroImageError ? (
                <img
                  src={heroPrismArtwork}
                  alt="精密金属电影镜头与光学棱镜折射深蓝光束"
                  referrerPolicy="no-referrer"
                  onError={() => setHeroImageError(true)}
                  className="w-full h-full object-cover object-center"
                />
              ) : (
                <div className="w-full h-full min-h-[160px] bg-gradient-to-br from-slate-100 via-slate-200 to-blue-100 flex items-center justify-center p-6">
                  <Film className="w-8 h-8 text-blue-700" aria-hidden="true" />
                </div>
              )}
              <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/75 via-slate-950/25 to-transparent px-4 py-3 text-white">
                <div className="text-xs font-medium tracking-wide">
                  MacCMS · DooPlay · SPA 接口 · 过盾抓流
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : (
        <section
          aria-label="提取工作台概览"
          className="bg-white border border-slate-200 rounded-xl px-3.5 py-3 sm:px-5 sm:py-3.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-lg border border-slate-200 overflow-hidden bg-slate-100 shrink-0 hidden sm:block">
              {!heroImageError ? (
                <img
                  src={heroPrismArtwork}
                  alt=""
                  referrerPolicy="no-referrer"
                  onError={() => setHeroImageError(true)}
                  className="w-full h-full object-cover object-center"
                />
              ) : (
                <div className="w-full h-full bg-gradient-to-br from-slate-100 to-blue-100" />
              )}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <h1 className="text-base sm:text-lg font-bold tracking-tight text-slate-950 truncate">
                  规则提取工坊
                </h1>
                <span className="px-2 py-0.5 text-[11px] font-mono tabular-nums rounded-md bg-slate-100 text-slate-700 border border-slate-200 shrink-0">
                  {sites.filter((s) => s.enabled).length}/{sites.length} 启用
                </span>
              </div>
              <p className="text-[11px] sm:text-xs text-slate-500 truncate">
                所有规则修改实时同步至仓库 JSON
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
            {onOpenHistoryDrawer && (
              <button
                type="button"
                data-testid="workbench-history-btn"
                onClick={onOpenHistoryDrawer}
                title="打开观看历史抽屉"
                className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 min-h-[36px] text-xs font-medium text-slate-700 border border-slate-300 bg-white hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap"
              >
                <History className="w-3.5 h-3.5 text-slate-600" aria-hidden="true" />
                <span>历史</span>
                {historyCount > 0 && (
                  <span className="px-1.5 py-0.5 text-[10px] font-mono tabular-nums rounded bg-slate-100 text-slate-600 leading-none">
                    {historyCount > 99 ? '99+' : historyCount}
                  </span>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => handleOpenInAppBrowser()}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 min-h-[36px] text-xs font-medium text-slate-700 border border-slate-300 bg-white hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap"
            >
              <Compass className="w-3.5 h-3.5 text-blue-600" aria-hidden="true" />
              <span>内置浏览器</span>
            </button>
            <button
              type="button"
              onClick={onGoToRepo}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 min-h-[36px] text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
            >
              <span>仓库 JSON</span>
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        </section>
      )}

      {/* Extraction Principle Callout */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <button
          type="button"
          onClick={() => setShowExtractGuide((v) => !v)}
          aria-expanded={showExtractGuide}
          data-testid="toggle-extract-guide-btn"
          className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50 transition-colors"
        >
          <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 min-w-0 truncate">
            <Info className="w-3.5 h-3.5 text-blue-600 shrink-0" aria-hidden="true" />
            <span className="truncate">仅需提取首页 1 次（自动识别分类、搜索与播放器）</span>
          </span>
          <span className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 whitespace-nowrap shrink-0">
            <span>{showExtractGuide ? '收起' : '说明'}</span>
            {showExtractGuide ? (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </span>
        </button>

        {showExtractGuide && (
          <div className="px-4 pb-4 pt-2 border-t border-slate-100 grid grid-cols-1 md:grid-cols-2 gap-4 text-xs text-slate-600 leading-relaxed">
            <div className="space-y-1.5">
              <div className="font-semibold text-slate-900">1. 是提取主页一次，还是点每个分类？</div>
              <p>
                只需提交<strong>网站首页 1 次</strong>。工具提取的是网站的<strong>结构模板</strong>（片单卡片选择器、导航分类链接、搜索 URL 模板、详情页选集规则与播放器解析链）。编译成 <span className="font-mono">.cs3</span> 插件后，CloudStream 会在手机上自动翻页、切换分类、搜索和播放。
              </p>
            </div>
            <div className="space-y-1.5">
              <div className="font-semibold text-slate-900">2. 为什么部分网站提取失败？</div>
              <ul className="list-disc list-inside space-y-1">
                <li><strong>纯前端渲染（JS/SPA）</strong>：原始 HTML 是空壳，需用浏览器“一键取源码脚本”复制渲染后 HTML，或抓接口 JSON 粘贴。</li>
                <li><strong>反爬/人机验证</strong>：Cloudflare 等拦截自动请求，请先在浏览器过验证后粘贴源码或 <span className="font-mono">Copy as cURL</span>。</li>
                <li><strong>需登录/强加密播放器</strong>：列表规则提取后，可在“规则微调”里核对选择器，播放阶段已内置 5 级嗅探兜底（含 WebViewResolver）。</li>
              </ul>
            </div>
          </div>
        )}
      </div>

      {/* Extraction Input Panel */}
      <section
        aria-label="站点输入与提取"
        className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-6 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
      >
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-2.5 sm:gap-3 pb-3.5 sm:pb-4 border-b border-slate-100">
          <div
            role="tablist"
            aria-label="提取方式"
            className="w-full sm:w-auto grid grid-cols-3 sm:inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg"
          >
            <button
              type="button"
              role="tab"
              aria-selected={inputMode === 'url'}
              onClick={() => {
                setInputMode('url');
                setFormError(null);
              }}
              className={`inline-flex items-center justify-center gap-1.5 px-1.5 sm:px-3 py-1.5 text-[11px] sm:text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                inputMode === 'url'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Globe className="hidden sm:block w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="sm:hidden">网址提取</span>
              <span className="hidden sm:inline">网址批量提取</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inputMode === 'auto'}
              onClick={() => {
                setInputMode('auto');
                setFormError(null);
              }}
              className={`inline-flex items-center justify-center gap-1.5 px-1.5 sm:px-3 py-1.5 text-[11px] sm:text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                inputMode === 'auto'
                  ? 'bg-white text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Zap className="hidden sm:block w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="sm:hidden">全自动</span>
              <span className="hidden sm:inline">全自动一键解析</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inputMode === 'html'}
              onClick={() => {
                setInputMode('html');
                setFormError(null);
              }}
              className={`inline-flex items-center justify-center gap-1.5 px-1.5 sm:px-3 py-1.5 text-[11px] sm:text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                inputMode === 'html'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Code2 className="hidden sm:block w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="sm:hidden">源码粘贴</span>
              <span className="hidden sm:inline">源码粘贴提取</span>
            </button>
          </div>

          <div className="flex items-center justify-end gap-2">
            {inputMode === 'url' ? (
              <button
                type="button"
                onClick={handleLoadSampleUrls}
                className="px-2.5 sm:px-3 py-1.5 text-xs sm:text-sm font-medium text-slate-700 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                载入示例网站
              </button>
            ) : inputMode === 'html' ? (
              <button
                type="button"
                onClick={handleLoadSampleHtml}
                className="px-2.5 sm:px-3 py-1.5 text-xs sm:text-sm font-medium text-slate-700 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                载入示例源码
              </button>
            ) : onGoToMemory ? (
              <button
                type="button"
                onClick={onGoToMemory}
                className="px-2.5 sm:px-3 py-1.5 text-xs sm:text-sm font-medium text-slate-700 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                历史记忆库 ({memoryRecords.length})
              </button>
            ) : null}
          </div>
        </div>

        {inputMode === 'auto' ? (
          <AutoPipelinePanel
            memoryRecords={memoryRecords}
            requestHeaders={{
              customCookie: customCookie.trim() || undefined,
              customReferer: customReferer.trim() || undefined,
              customUserAgent: customUserAgent.trim() || undefined,
            }}
            pendingAutoRun={pendingAutoRun}
            onConsumePendingAutoRun={onConsumePendingAutoRun}
            onSiteUpserted={(site) => {
              const existing = sites.find((s) => s.mainUrl === site.mainUrl);
              if (existing) {
                onUpdateSite(existing.id, () => ({ ...site, id: existing.id }));
                onSelectSite(existing.id);
              } else {
                onAddSites([site]);
              }
            }}
            onMemorizeSite={(site) => {
              onMemorizeSite?.(site);
            }}
            onRequestWebBrowser={(url, onCaptured) => {
              pendingAutoBrowserCbRef.current = onCaptured;
              setBrowserVerifyOnly(Boolean(findExistingSiteByRootDomain(url)));
              setBrowserUrl(url);
            }}
            onGoToMemory={onGoToMemory}
          />
        ) : inputMode === 'url' ? (
          <form onSubmit={handleExtractUrls} className="mt-4 space-y-4">
            <div>
              <label
                htmlFor="url-batch-input"
                className="block text-sm font-medium text-slate-800 mb-1.5"
              >
                视频网站地址（支持一次输入多个，每行一个）
              </label>
              <textarea
                id="url-batch-input"
                rows={4}
                value={urlBatchText}
                onChange={(e) => setUrlBatchText(e.target.value)}
                placeholder={`https://cinehub-demo.example.org\nhttps://anipulse-demo.example.org\nhttps://nordicfilm-demo.example.org`}
                className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
              />
            </div>

            <div className="border-t border-slate-100 pt-3">
              <button
                type="button"
                onClick={() => setShowAdvancedHeaders((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                {showAdvancedHeaders ? (
                  <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>高级请求头（仅本次抓取使用，不会保存或同步到 GitHub）</span>
              </button>
              {showAdvancedHeaders && (
                <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label htmlFor="adv-cookie-url" className="block text-xs text-slate-600 mb-1">
                      Cookie（登录态站点可选）
                    </label>
                    <input
                      id="adv-cookie-url"
                      type="text"
                      value={customCookie}
                      onChange={(e) => {
                        setCustomCookie(e.target.value);
                        setCustomCookieHost(null);
                      }}
                      placeholder="session=..."
                      autoComplete="off"
                      className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="adv-referer-url" className="block text-xs text-slate-600 mb-1">
                      Referer（防盗链可选）
                    </label>
                    <input
                      id="adv-referer-url"
                      type="text"
                      value={customReferer}
                      onChange={(e) => setCustomReferer(e.target.value)}
                      placeholder="https://target-site.com/"
                      className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="adv-ua-url" className="block text-xs text-slate-600 mb-1">
                      User-Agent（可选）
                    </label>
                    <input
                      id="adv-ua-url"
                      type="text"
                      value={customUserAgent}
                      onChange={(e) => setCustomUserAgent(e.target.value)}
                      placeholder="留空则自动切换手机/桌面 UA"
                      className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeDetailProbe}
                  onChange={(e) => setIncludeDetailProbe(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>同时探测详情页结构（自动识别选集列表与播放器规则）</span>
              </label>

              <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
                {urlBatchText.trim() && (
                  <button
                    type="button"
                    onClick={() => {
                      setUrlBatchText('');
                      setFormError(null);
                      setExtractErrors([]);
                    }}
                    className="px-3.5 py-2 text-sm font-medium text-slate-600 hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
                  >
                    清空
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleOpenInAppBrowser()}
                  data-testid="open-inapp-browser-url-tab"
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 min-h-[44px]"
                >
                  <Compass className="w-4 h-4 text-blue-600" aria-hidden="true" />
                  <span>内置浏览器打开</span>
                </button>
                <button
                  type="submit"
                  disabled={isExtracting}
                  className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-blue-400 transition-colors whitespace-nowrap shrink-0 min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
                >
                  {isExtracting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                      <span>正在自动解析...</span>
                    </>
                  ) : (
                    <>
                      <Plus className="w-4 h-4" aria-hidden="true" />
                      <span>开始自动提取</span>
                    </>
                  )}
                </button>
              </div>
              {isExtracting && (
                <div className="rounded-lg border border-blue-200 bg-blue-50/80 px-3.5 py-2.5 text-xs text-blue-900 flex items-start gap-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="space-y-0.5">
                    <div className="font-medium">正在执行自动化多路提取与解密工具...</div>
                    <div className="text-[11px] text-blue-800/90">
                      依次运行：网页多路抓取 → 分类去噪 → 详情页动态播放器解密（Base64-XOR / Packer / StreamTape / data-api）→ JS/HTML 搜索接口自动嗅探实测
                    </div>
                  </div>
                </div>
              )}
            </div>
          </form>
        ) : (
          <form onSubmit={handleExtractHtml} className="mt-4 space-y-4">
            <div className="space-y-3">
              <div>
                <label
                  htmlFor="html-site-url"
                  className="block text-sm font-medium text-slate-800 mb-1.5"
                >
                  对应网站首页地址
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    id="html-site-url"
                    type="text"
                    value={htmlSiteUrl}
                    onChange={(e) => setHtmlSiteUrl(e.target.value)}
                    placeholder="https://example-video.com"
                    className="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
                  />
                  <div className="grid grid-cols-2 sm:flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={handleFetchRawHtmlToEditor}
                      disabled={isFetchingHtml}
                      className="inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap"
                    >
                      {isFetchingHtml ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                          <span>拉取中...</span>
                        </>
                      ) : (
                        <>
                          <Globe className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>拉取源码</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleOpenInAppBrowser(htmlSiteUrl)}
                      data-testid="open-inapp-browser-html-tab"
                      className="inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 text-xs font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 whitespace-nowrap"
                    >
                      <Compass className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>内置浏览器打开</span>
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <button
                  type="button"
                  onClick={handleCopyBookmarklet}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium rounded-md bg-slate-100 text-slate-800 hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
                >
                  {copiedBookmarklet ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                      <span>已复制取源码脚本</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>复制一键取源码脚本</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={handlePasteFromClipboard}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium rounded-md bg-slate-100 text-slate-800 hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
                >
                  <ClipboardPaste className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>从剪贴板粘贴</span>
                </button>
                {getNormalizedPreviewUrl(htmlSiteUrl) && (
                  <a
                    href={getNormalizedPreviewUrl(htmlSiteUrl)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-3 py-1.5 font-medium rounded-md border border-slate-200 text-blue-600 hover:bg-blue-50 transition-colors whitespace-nowrap shrink-0"
                  >
                    <span>在浏览器打开该站</span>
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                  </a>
                )}
              </div>

              <div className="border-t border-slate-100 pt-2.5">
                <button
                  type="button"
                  onClick={() => setShowAdvancedHeaders((v) => !v)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
                >
                  {showAdvancedHeaders ? (
                    <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>高级请求头（仅本次抓取使用，不会保存或同步到 GitHub）</span>
                </button>
                {showAdvancedHeaders && (
                  <div className="mt-2.5 grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label htmlFor="adv-cookie-html" className="block text-xs text-slate-600 mb-1">
                        Cookie（可选，仅用于单次抓取）
                      </label>
                      <input
                        id="adv-cookie-html"
                        type="text"
                        value={customCookie}
                        onChange={(e) => {
                          setCustomCookie(e.target.value);
                          setCustomCookieHost(null);
                        }}
                        placeholder="session=..."
                        autoComplete="off"
                        className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label htmlFor="adv-referer-html" className="block text-xs text-slate-600 mb-1">
                        Referer（可选）
                      </label>
                      <input
                        id="adv-referer-html"
                        type="text"
                        value={customReferer}
                        onChange={(e) => setCustomReferer(e.target.value)}
                        placeholder="https://target-site.com/"
                        className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label htmlFor="adv-ua-html" className="block text-xs text-slate-600 mb-1">
                        User-Agent（可选）
                      </label>
                      <input
                        id="adv-ua-html"
                        type="text"
                        value={customUserAgent}
                        onChange={(e) => setCustomUserAgent(e.target.value)}
                        placeholder="留空则使用默认桌面浏览器 UA"
                        className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </div>
                  </div>
                )}
              </div>

              {htmlHint && (
                <div className="rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2 text-xs text-blue-900 leading-relaxed">
                  {htmlHint}
                </div>
              )}
            </div>

            <div>
              <label
                htmlFor="html-source-input"
                className="block text-sm font-medium text-slate-800 mb-1.5"
              >
                网页 HTML 源码 / API JSON 响应 / DevTools cURL 命令
              </label>
              <textarea
                id="html-source-input"
                rows={5}
                value={htmlSource}
                onChange={(e) => setHtmlSource(e.target.value)}
                placeholder={'支持粘贴 3 种内容：\n1) <!doctype html>... 网页源代码\n2) {"list":[{"vod_name":"..."}]} API JSON 响应\n3) curl \'https://...\' -H \'Cookie: ...\'（DevTools → Network → Copy as cURL）'}
                className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
              />
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={isExtracting}
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:bg-blue-400 transition-colors whitespace-nowrap shrink-0 min-h-[42px]"
              >
                {isExtracting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    <span>正在智能解析...</span>
                  </>
                ) : (
                  <span>智能解析内容</span>
                )}
              </button>
            </div>
          </form>
        )}

        {formError && (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" aria-hidden="true" />
            <span>{formError}</span>
          </div>
        )}

        {extractErrors.length > 0 && (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3.5 space-y-1.5"
          >
            <div className="flex items-center gap-2 text-sm font-medium text-amber-900">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" aria-hidden="true" />
              <span>部分网址未能直接抓取（可改用“源码粘贴提取”）</span>
            </div>
            <ul className="text-xs text-amber-800 space-y-1 pl-6 list-disc">
              {extractErrors.map((err, idx) => (
                <li key={`${err.url}-${idx}`}>
                  <span className="font-mono">{err.url}</span>：{err.error}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* Main Split Workspace: Queue + Rule Inspector */}
      {isExtracting && sites.length === 0 ? (
        <section
          aria-label="加载中"
          className="bg-white border border-slate-200 rounded-xl p-6 space-y-4"
        >
          <div className="h-5 w-48 bg-slate-200 rounded animate-pulse" />
          <div className="space-y-3">
            <div className="h-12 bg-slate-100 rounded-lg animate-pulse" />
            <div className="h-12 bg-slate-100 rounded-lg animate-pulse" />
            <div className="h-12 bg-slate-100 rounded-lg animate-pulse" />
          </div>
        </section>
      ) : sites.length === 0 ? (
        <section
          aria-label="核心能力概览"
          className="bg-white border border-slate-200 rounded-2xl grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-slate-200 overflow-hidden"
        >
          <div className="p-6 space-y-2">
            <div className="text-xs font-mono text-slate-400 tabular-nums">01</div>
            <h2 className="text-sm font-semibold text-slate-950">五层纯净分类与自动除错</h2>
            <p className="text-xs text-slate-600 leading-relaxed">
              多维度识别导航栏、筛选栏、分区入口与聚合接口分类，自动剔除「观看历史」「下载」「APP」及网站品牌名等无效标签。
            </p>
          </div>
          <div className="p-6 space-y-2">
            <div className="text-xs font-mono text-slate-400 tabular-nums">02</div>
            <h2 className="text-sm font-semibold text-slate-950">中英文搜片实测与目录嗅探</h2>
            <p className="text-xs text-slate-600 leading-relaxed">
              一键批量嗅探可用搜索接口并自动适配算力验证、算术验证码与拼音直达兜底，确保导入 CloudStream 后中英文片名均可搜可播。
            </p>
          </div>
          <div className="p-6 space-y-2 flex flex-col justify-between">
            <div className="space-y-2">
              <div className="text-xs font-mono text-slate-400 tabular-nums">03</div>
              <h2 className="text-sm font-semibold text-slate-950">多形态抓源与源码兜底</h2>
              <p className="text-xs text-slate-600 leading-relaxed">
                遇到反爬拦截或动态渲染站，可随时切换「源码粘贴提取」或用内置浏览器直接抓取完整 HTML、API JSON 与 cURL。
              </p>
            </div>
            <div className="pt-2">
              <button
                type="button"
                onClick={handleLoadSampleHtml}
                className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-700 transition-colors"
              >
                <span>试试示例源码解析</span>
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        </section>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 lg:gap-6 items-start">
          {/* Left Queue Column */}
          <section
            aria-label="已提取站点列表"
            className="lg:col-span-5 min-w-0 w-full bg-white border border-slate-200 rounded-xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
          >
            {(() => {
              const siteCheckMap = new Map<
                string,
                {
                  searchVerified: boolean;
                  playbackVerified: boolean;
                  playbackTrailerOnly: boolean;
                  fromMemory: boolean;
                }
              >();
              let searchOkTotal = 0;
              let playbackOkTotal = 0;
              for (const s of sites) {
                const memHit = findMatchingSiteMemory(memoryRecords, s);
                const exactMem = memHit?.matchType === 'exact' ? memHit.record : null;
                const liveSearchOk = isSiteSearchVerified(s);
                const livePlayOk = isSitePlayableVerified(s);
                const searchOk = liveSearchOk || Boolean(exactMem?.searchVerified || exactMem?.searchConfig?.verified);
                const playOk = livePlayOk || Boolean(exactMem && exactMem.playbackVerified !== false);
                const trailerOnly = !playOk && isSitePlaybackTrailerOnly(s);
                if (searchOk) searchOkTotal++;
                if (playOk) playbackOkTotal++;
                siteCheckMap.set(s.id, {
                  searchVerified: searchOk,
                  playbackVerified: playOk,
                  playbackTrailerOnly: trailerOnly,
                  fromMemory: Boolean(exactMem && (!livePlayOk || !liveSearchOk)),
                });
              }

              return (
                <>
                  <div className="px-3.5 py-3 sm:px-4 sm:py-3.5 border-b border-slate-200 bg-slate-50/50 space-y-2.5 lg:space-y-0 lg:flex lg:items-center lg:justify-between lg:gap-3">
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-slate-900 tabular-nums">
                          已提取站点 ({sites.filter((s) => s.enabled).length}/{sites.length})
                        </div>
                        {(searchOkTotal > 0 || playbackOkTotal > 0) && (
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums">
                            <span className="text-sky-700 font-medium">目录✓ {searchOkTotal}</span>
                            <span className="text-slate-300" aria-hidden="true">·</span>
                            <span className="text-emerald-700 font-medium">播放✓ {playbackOkTotal}</span>
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowSiteListMobile((v) => !v)}
                        aria-expanded={showSiteListMobile}
                        className="lg:hidden inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border border-slate-200 bg-white text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0"
                      >
                        <span>{showSiteListMobile ? '收起列表' : '展开列表'}</span>
                        {showSiteListMobile ? (
                          <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                    <div
                      className={`relative w-full lg:w-44 shrink-0 ${
                        showSiteListMobile ? 'block' : 'hidden lg:block'
                      }`}
                    >
                      <Search
                        className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                        aria-hidden="true"
                      />
                      <input
                        type="text"
                        value={searchFilter}
                        onChange={(e) => setSearchFilter(e.target.value)}
                        aria-label="筛选已提取站点"
                        placeholder="筛选站名、域名或 CMS..."
                        className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md focus:border-blue-600 focus:outline-none"
                      />
                    </div>
                  </div>

                  <ul
                    className={`divide-y divide-slate-100 ${
                      showSiteListMobile ? 'block' : 'hidden lg:block'
                    }`}
                    data-testid="extracted-site-list"
                  >
                    {filteredSites.map((site) => {
                      const isSelected = selectedSite?.id === site.id;
                      const checks = siteCheckMap.get(site.id) || {
                        searchVerified: false,
                        playbackVerified: false,
                        playbackTrailerOnly: false,
                        fromMemory: false,
                      };
                      return (
                        <li
                          key={site.id}
                          className={`px-3.5 py-2.5 sm:px-4 sm:py-3 flex items-center gap-2.5 sm:gap-3 border-l-2 transition-colors ${
                            isSelected
                              ? 'bg-blue-50/60 border-l-blue-600'
                              : 'border-l-transparent hover:bg-slate-50/80'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={site.enabled}
                            aria-label={`启用 ${site.name}`}
                            onChange={() =>
                              onUpdateSite(site.id, (prev) => ({ ...prev, enabled: !prev.enabled }))
                            }
                            className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600 shrink-0"
                          />
                          <div
                            role="button"
                            tabIndex={0}
                            onClick={() => onSelectSite(site.id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                onSelectSite(site.id);
                              }
                            }}
                            className="flex-1 min-w-0 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className={`text-sm font-semibold truncate ${
                                  isSelected ? 'text-blue-950' : 'text-slate-900'
                                }`}
                              >
                                {site.name}
                              </span>
                              <span className="text-[11px] font-mono text-slate-500 tabular-nums shrink-0 px-1.5 py-0.5 rounded bg-slate-100/80">
                                {site.matchedCardCount} 项
                              </span>
                            </div>
                            <div className="mt-0.5 text-[11px] sm:text-xs text-slate-500 truncate">
                              <span>{site.cmsType}</span>
                              <span aria-hidden="true"> · </span>
                              <span className="font-mono">{site.language}</span>
                              <span aria-hidden="true"> · </span>
                              <span>
                                {site.sourceMode === 'sample'
                                  ? '示例解析'
                                  : site.sourceMode === 'html'
                                    ? '源码解析'
                                    : '在线抓取'}
                              </span>
                            </div>
                            <div className="mt-1.5">
                              <SiteCheckBadges
                                searchVerified={checks.searchVerified}
                                playbackVerified={checks.playbackVerified}
                                playbackTrailerOnly={checks.playbackTrailerOnly}
                                fromMemory={checks.fromMemory}
                                size="sm"
                                searchHint={site.searchUrlTemplate || undefined}
                                playbackHint={
                                  site.playbackVerification?.bestStreamType
                                    ? site.playbackVerification.bestStreamType.toUpperCase()
                                    : undefined
                                }
                                globalProxyEnabled={globalProxyEnabled}
                                useProxy={isSiteProxyEnabled(site)}
                                onToggleProxy={
                                  onToggleSiteProxy
                                    ? () => onToggleSiteProxy(site.id)
                                    : undefined
                                }
                              />
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              try {
                                const siteHost = new URL(site.mainUrl).hostname.toLowerCase();
                                if (
                                  customCookieHost &&
                                  (siteHost === customCookieHost ||
                                    siteHost.endsWith(`.${customCookieHost}`) ||
                                    customCookieHost.endsWith(`.${siteHost}`))
                                ) {
                                  setCustomCookie('');
                                  setCustomCookieHost(null);
                                }
                              } catch {
                                // ignore invalid URL
                              }
                              onDeleteSite(site.id);
                            }}
                            aria-label={`删除 ${site.name}`}
                            className="p-2 -mr-1 text-slate-400 hover:text-red-600 hover:bg-red-50/70 rounded-md transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              );
            })()}
          </section>

          {/* Right Detail Rule Inspector */}
          {selectedSite && (
            <section
              aria-label="站点规则编辑器"
              className="lg:col-span-7 min-w-0 w-full bg-white border border-slate-200 rounded-xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
            >
              <div className="px-3.5 py-3.5 sm:px-6 sm:py-4 bg-slate-50/70 border-b border-slate-200 flex flex-col sm:flex-row sm:flex-wrap sm:items-start justify-between gap-2.5 sm:gap-3">
                <div className="min-w-0 space-y-1">
                  <h2 className="text-base sm:text-lg font-bold text-slate-900 truncate">
                    {selectedSite.name}
                  </h2>
                  <p className="text-xs font-mono text-slate-500 truncate">
                    {selectedSite.mainUrl}
                  </p>
                  {(() => {
                    const memHit = findMatchingSiteMemory(memoryRecords, selectedSite);
                    const exactMem = memHit?.matchType === 'exact' ? memHit.record : null;
                    const liveSearchOk = isSiteSearchVerified(selectedSite);
                    const livePlayOk = isSitePlayableVerified(selectedSite);
                    const searchOk =
                      liveSearchOk || Boolean(exactMem?.searchVerified || exactMem?.searchConfig?.verified);
                    const playOk = livePlayOk || Boolean(exactMem && exactMem.playbackVerified !== false);
                    return (
                      <SiteCheckBadges
                        searchVerified={searchOk}
                        playbackVerified={playOk}
                        playbackTrailerOnly={!playOk && isSitePlaybackTrailerOnly(selectedSite)}
                        fromMemory={Boolean(exactMem && (!livePlayOk || !liveSearchOk))}
                        size="md"
                        searchHint={selectedSite.searchUrlTemplate || undefined}
                        playbackHint={
                          selectedSite.playbackVerification?.bestStreamType
                            ? selectedSite.playbackVerification.bestStreamType.toUpperCase()
                            : undefined
                        }
                        globalProxyEnabled={globalProxyEnabled}
                        useProxy={isSiteProxyEnabled(selectedSite)}
                        onToggleProxy={
                          onToggleSiteProxy
                            ? () => onToggleSiteProxy(selectedSite.id)
                            : undefined
                        }
                      />
                    );
                  })()}
                </div>
                <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 text-xs text-slate-600 tabular-nums">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span>{selectedSite.cmsType}</span>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="truncate max-w-[200px] sm:max-w-none">{selectedSite.streamHints.playerPattern}</span>
                  </div>
                  {onTransferSite && otherWorkspaces.length > 0 && (
                    <select
                      aria-label={`将 ${selectedSite.name} 移动到其他分类仓库`}
                      defaultValue=""
                      onChange={(e) => {
                        const targetId = e.target.value;
                        if (!targetId) return;
                        onTransferSite(selectedSite.id, targetId, 'move');
                        e.target.value = '';
                      }}
                      className="w-full sm:w-auto sm:ml-1 px-2.5 py-1.5 sm:py-1 text-xs rounded-md border border-slate-200 bg-white text-slate-700 hover:border-blue-300 focus:outline-none focus:border-blue-600"
                    >
                      <option value="">移动到其他仓库...</option>
                      {otherWorkspaces.map((ws) => (
                        <option key={ws.id} value={ws.id}>
                          移至「{ws.label}」({ws.category})
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              <div className="p-3.5 sm:p-6 space-y-4 sm:space-y-5 overflow-x-hidden">
              {/* Collapsible Multi-Tool Extraction & Decryption Execution Report */}
              {(() => {
                const steps = buildDisplayToolSteps(selectedSite);
                const okCount = steps.filter((s) => s.status === 'success').length;
                const failCount = steps.filter((s) => s.status === 'failed').length;
                return (
                  <div className="rounded-xl border border-slate-200 bg-slate-50/80 overflow-hidden text-xs">
                    <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setShowToolSteps((v) => !v)}
                        aria-expanded={showToolSteps}
                        className="flex-1 min-w-0 flex flex-wrap items-center gap-1.5 sm:gap-2 text-left text-slate-800"
                      >
                        {showToolSteps ? (
                          <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true" />
                        )}
                        <Wrench className="w-3.5 h-3.5 text-blue-600 shrink-0" aria-hidden="true" />
                        <span className="font-semibold text-slate-900">解密工具状态</span>
                        <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-medium text-[11px] tabular-nums">
                          {okCount} 成功
                        </span>
                        {failCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 font-medium text-[11px] tabular-nums">
                            {failCount} 待处理
                          </span>
                        )}
                      </button>
                      {showToolSteps && selectedSite.fallbackTrace && selectedSite.fallbackTrace.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowTrace((v) => !v)}
                          className="inline-flex items-center gap-1 text-[11px] text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0"
                        >
                          {showTrace ? (
                            <ChevronDown className="w-3 h-3" aria-hidden="true" />
                          ) : (
                            <ChevronRight className="w-3 h-3" aria-hidden="true" />
                          )}
                          <span>日志 ({selectedSite.fallbackTrace.length})</span>
                        </button>
                      )}
                    </div>

                    {showToolSteps && (
                      <div className="px-3 pb-3 pt-1 border-t border-slate-200/70 space-y-1.5">
                        {steps.map((step) => {
                          const isOk = step.status === 'success';
                          const isFail = step.status === 'failed';
                          const isPartial = step.status === 'partial';
                          return (
                            <div
                              key={step.id}
                              className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 ${
                                isOk
                                  ? 'border-emerald-200/80 bg-white'
                                  : isFail
                                    ? 'border-red-200 bg-red-50/70'
                                    : isPartial
                                      ? 'border-amber-200 bg-amber-50/60'
                                      : 'border-slate-200/80 bg-white/70'
                              }`}
                            >
                              {isOk ? (
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" aria-hidden="true" />
                              ) : isFail ? (
                                <XCircle className="w-3.5 h-3.5 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                              ) : isPartial ? (
                                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
                              ) : (
                                <MinusCircle className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" aria-hidden="true" />
                              )}
                              <div className="min-w-0 flex-1 leading-relaxed">
                                <span className="font-medium text-slate-900 mr-1.5">{step.tool}</span>
                                <span
                                  className={`inline-block px-1 py-0 rounded text-[10px] font-medium mr-1.5 ${
                                    isOk
                                      ? 'bg-emerald-50 text-emerald-700'
                                      : isFail
                                        ? 'bg-red-100 text-red-700'
                                        : isPartial
                                          ? 'bg-amber-100 text-amber-800'
                                          : 'bg-slate-100 text-slate-600'
                                  }`}
                                >
                                  {isOk ? '成功' : isFail ? '失败' : isPartial ? '部分' : '跳过'}
                                </span>
                                <span className="text-slate-600 break-words">{step.detail}</span>
                              </div>
                            </div>
                          );
                        })}

                        {showTrace && selectedSite.fallbackTrace && selectedSite.fallbackTrace.length > 0 && (
                          <div className="pt-1.5 border-t border-slate-200/80">
                            <DebugLogConsole
                              logs={selectedSite.fallbackTrace}
                              title="提取与修复轨迹日志"
                              compactMaxHeightClass="max-h-52"
                              exportMeta={{
                                siteName: selectedSite.name,
                                siteUrl: selectedSite.homePageUrl || selectedSite.mainUrl,
                                extraNotes: [
                                  `CMS 类型: ${selectedSite.cmsType || '未知'}`,
                                  `搜索模板: ${selectedSite.searchUrlTemplate || '未配置'}${selectedSite.searchTemplateLocked ? ' (已锁定)' : ''}`,
                                ],
                              }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}

              {selectedSite.warnings.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 space-y-1">
                  {selectedSite.warnings.map((w, i) => (
                    <div key={i} className="flex items-start gap-2 text-xs text-amber-900">
                      <AlertTriangle
                        className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5"
                        aria-hidden="true"
                      />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* Collapsible Basic Plugin Metadata & TvTypes */}
              <div className="rounded-xl border border-slate-200/90 bg-white overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowBasicMeta((v) => !v)}
                  aria-expanded={showBasicMeta}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50/70 transition-colors"
                >
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                    {showBasicMeta ? (
                      <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                    )}
                    <span>基础信息与内容分类</span>
                  </span>
                  <span className="text-[11px] text-slate-500 font-mono truncate">
                    {selectedSite.language} · {selectedSite.tvTypes.length} 类
                  </span>
                </button>

                {showBasicMeta && (
                  <div className="px-3.5 pb-3.5 pt-2.5 border-t border-slate-100 space-y-3.5">
                    <div className="grid grid-cols-2 gap-3 sm:gap-4">
                      <div className="col-span-2 sm:col-span-1">
                        <label
                          htmlFor="site-name-input"
                          className="block text-xs font-medium text-slate-700 mb-1"
                        >
                          扩展显示名称 (name)
                        </label>
                        <input
                          id="site-name-input"
                          type="text"
                          value={selectedSite.name}
                          onChange={(e) =>
                            onUpdateSite(selectedSite.id, (prev) => ({ ...prev, name: e.target.value }))
                          }
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                        />
                      </div>
                      <div className="col-span-2 sm:col-span-1">
                        <label
                          htmlFor="site-internal-input"
                          className="block text-xs font-medium text-slate-700 mb-1"
                        >
                          插件内部标识 (internalName)
                        </label>
                        <input
                          id="site-internal-input"
                          type="text"
                          value={selectedSite.internalName}
                          onChange={(e) =>
                            onUpdateSite(selectedSite.id, (prev) => ({
                              ...prev,
                              internalName: e.target.value,
                            }))
                          }
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="site-lang-input"
                          className="block text-xs font-medium text-slate-700 mb-1"
                        >
                          语言代码
                        </label>
                        <select
                          id="site-lang-input"
                          value={selectedSite.language}
                          onChange={(e) =>
                            onUpdateSite(selectedSite.id, (prev) => ({
                              ...prev,
                              language: e.target.value,
                            }))
                          }
                          className="w-full rounded-lg border border-slate-300 bg-white px-2.5 sm:px-3 py-2 text-xs sm:text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                        >
                          <option value="zh">zh (中文)</option>
                          <option value="en">en (English)</option>
                          <option value="ja">ja (日本語)</option>
                          <option value="ko">ko (한국어)</option>
                          <option value="multi">multi (多语言)</option>
                        </select>
                      </div>
                      <div>
                        <label
                          htmlFor="site-status-input"
                          className="block text-xs font-medium text-slate-700 mb-1"
                        >
                          扩展状态
                        </label>
                        <select
                          id="site-status-input"
                          value={selectedSite.status}
                          onChange={(e) =>
                            onUpdateSite(selectedSite.id, (prev) => ({
                              ...prev,
                              status: Number(e.target.value) as 0 | 1 | 2 | 3,
                            }))
                          }
                          className="w-full rounded-lg border border-slate-300 bg-white px-2.5 sm:px-3 py-2 text-xs sm:text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                        >
                          <option value={1}>1 - 正常可用 (Ok)</option>
                          <option value={3}>3 - 测试版 (Beta)</option>
                          <option value={2}>2 - 较慢 (Slow)</option>
                          <option value={0}>0 - 维护中 (Down)</option>
                        </select>
                      </div>

                      <div className="col-span-2 rounded-lg border border-slate-200/80 bg-slate-50/70 p-2.5 sm:p-3 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <label
                            htmlFor="site-home-entry-input"
                            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-800"
                          >
                            <Home className="h-3.5 w-3.5 text-blue-600 shrink-0" aria-hidden="true" />
                            <span>自定义首页入口（非根目录）</span>
                          </label>
                          {selectedSite.homePageUrl && (
                            <span className="rounded bg-blue-50 border border-blue-200 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                              已启用非根目录
                            </span>
                          )}
                        </div>
                        <div className="flex flex-col sm:flex-row gap-2">
                          <input
                            id="site-home-entry-input"
                            type="text"
                            data-testid="site-home-entry-input"
                            value={homeEntryDraft}
                            onChange={(e) => setHomeEntryDraft(e.target.value)}
                            onBlur={() => {
                              const normalized = normalizeHomePageUrl(
                                homeEntryDraft,
                                selectedSite.mainUrl
                              );
                              if ((normalized || '') !== (selectedSite.homePageUrl || '')) {
                                onUpdateSite(selectedSite.id, (prev) => ({
                                  ...prev,
                                  homePageUrl: normalized || undefined,
                                }));
                              }
                            }}
                            placeholder="留空默认根目录 /，可填 /cn/、/vod/ 或完整网址"
                            className="flex-1 min-w-0 rounded-md border border-slate-300 bg-white px-2.5 py-2 sm:py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                          />
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              data-testid="reextract-home-entry-btn"
                              disabled={isReExtractingHome}
                              onClick={() => void handleReExtractFromHomeEntry()}
                              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 rounded-md bg-slate-900 px-3 py-2 sm:py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
                            >
                              {isReExtractingHome ? (
                                <>
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  <span>抓取中...</span>
                                </>
                              ) : (
                                <>
                                  <RefreshCw className="h-3.5 w-3.5" />
                                  <span>按此入口抓取</span>
                                </>
                              )}
                            </button>
                            {(homeEntryDraft.trim() || selectedSite.homePageUrl) && (
                              <button
                                type="button"
                                disabled={isReExtractingHome}
                                onClick={() => {
                                  setHomeEntryDraft('');
                                  setReExtractNotice(null);
                                  onUpdateSite(selectedSite.id, (prev) => ({
                                    ...prev,
                                    homePageUrl: undefined,
                                  }));
                                }}
                                title="恢复为站点根目录"
                                className="inline-flex items-center justify-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-2 sm:py-1.5 text-xs text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 whitespace-nowrap"
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                                <span>根目录</span>
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="text-[11px] text-slate-500 break-all">
                          当前抓取入口：
                          <code className="font-mono text-slate-700 ml-1">
                            {normalizeHomePageUrl(homeEntryDraft, selectedSite.mainUrl) ||
                              selectedSite.mainUrl}
                          </code>
                          （仅影响主页抓取、分类提取与 CloudStream 首页列表，不改变站点主域名）
                        </p>
                        {reExtractNotice && (
                          <div
                            className={`rounded-md border px-2.5 py-1.5 text-[11px] flex items-start gap-1.5 ${
                              reExtractNotice.ok
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                : 'bg-red-50 border-red-200 text-red-700'
                            }`}
                          >
                            {reExtractNotice.ok ? (
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                            ) : (
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                            )}
                            <span>{reExtractNotice.text}</span>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* TvTypes Interactive Selector */}
                    <div>
                      <span className="block text-xs font-medium text-slate-700 mb-1.5">
                        内容分类 (tvTypes)
                      </span>
                      <div className="flex flex-wrap gap-1.5 sm:gap-2">
                        {ALL_TV_TYPES.map((typeItem) => {
                          const active = selectedSite.tvTypes.includes(typeItem.value);
                          return (
                            <button
                              key={typeItem.value}
                              type="button"
                              aria-pressed={active}
                              onClick={() => toggleTvType(selectedSite, typeItem.value)}
                              className={`px-2.5 sm:px-3 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                                active
                                  ? 'bg-blue-600 text-white border-blue-600'
                                  : 'bg-white text-slate-700 border-slate-200 hover:border-slate-300'
                              }`}
                            >
                              {typeItem.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* CSS Selector Rules (Collapsible, auto-collapsed on mobile) */}
              <div className="rounded-xl border border-slate-200/90 bg-white overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowSelectors((v) => !v)}
                  aria-expanded={showSelectors}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50/70 transition-colors"
                >
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                    {showSelectors ? (
                      <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                    )}
                    <span>页面提取规则 (CSS 选择器)</span>
                  </span>
                  <span className="text-[11px] text-slate-500">6 项规则</span>
                </button>
                {showSelectors && (
                  <div className="px-3.5 pb-3.5 pt-2.5 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-2 gap-2.5 sm:gap-3">
                    {(
                      [
                        ['listItem', '片单卡片容器 (listItem)'],
                        ['title', '标题选择器 (title)'],
                        ['link', '详情页链接 (link)'],
                        ['poster', '封面图节点 (poster)'],
                        ['posterAttr', '封面图属性 (posterAttr)'],
                        ['episodeItem', '选集列表节点 (episodeItem)'],
                      ] as const
                    ).map(([key, label]) => (
                      <div key={key}>
                        <label
                          htmlFor={`sel-${key}`}
                          className="block text-xs text-slate-600 mb-1"
                        >
                          {label}
                        </label>
                        <input
                          id={`sel-${key}`}
                          type="text"
                          value={selectedSite.selectors[key]}
                          onChange={(e) =>
                            onUpdateSite(selectedSite.id, (prev) => ({
                              ...prev,
                              selectors: { ...prev.selectors, [key]: e.target.value },
                            }))
                          }
                          className="w-full rounded-md border border-slate-300 px-2.5 py-2 sm:py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Search Directory & Live Verification */}
              <div className="pt-1 space-y-3">
                <h3 className="text-sm font-semibold text-slate-900">搜索目录与播前实测</h3>

                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="site-search-template"
                      className="block text-xs text-slate-600"
                    >
                      搜索接口路径模板 (使用 {'{query}'} 作为关键词占位符)
                    </label>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {selectedSite.searchTemplateLocked && (
                        <span
                          data-testid="search-template-locked-badge"
                          className="inline-flex items-center gap-1 rounded bg-amber-50 border border-amber-300 px-2 py-0.5 text-[11px] font-medium text-amber-800"
                        >
                          <Lock className="h-3 w-3" />
                          已锁定 · 换词不跳转
                        </span>
                      )}
                      {selectedSite.searchConfig?.verified ? (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                          <Check className="h-3 w-3" />
                          已实测并写入 JSON · {selectedSite.searchConfig.method} ·{' '}
                          {selectedSite.searchConfig.responseType.toUpperCase()}
                          {selectedSite.searchConfig.listItemSelector
                            ? ` · ${selectedSite.searchConfig.listItemSelector}`
                            : ''}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded bg-amber-50 border border-amber-200 px-2 py-0.5 text-[11px] text-amber-700">
                          待搜索实测（下方可输入中英文片名验证）
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      id="site-search-template"
                      type="text"
                      readOnly={Boolean(selectedSite.searchTemplateLocked)}
                      value={selectedSite.searchUrlTemplate}
                      onChange={(e) => {
                        if (selectedSite.searchTemplateLocked) return;
                        onUpdateSite(selectedSite.id, (prev) => ({
                          ...prev,
                          searchUrlTemplate: e.target.value,
                          searchConfig: prev.searchConfig
                            ? { ...prev.searchConfig, verified: false }
                            : undefined,
                        }));
                      }}
                      className={`flex-1 min-w-0 rounded-md border px-2.5 py-2 sm:py-1.5 text-xs font-mono text-slate-900 focus:outline-none transition-colors ${
                        selectedSite.searchTemplateLocked
                          ? 'border-amber-300 bg-amber-50/40 text-slate-800 cursor-not-allowed'
                          : 'border-slate-300 bg-white focus:border-blue-600'
                      }`}
                    />
                    <button
                      type="button"
                      data-testid="toggle-search-lock-btn"
                      aria-pressed={Boolean(selectedSite.searchTemplateLocked)}
                      onClick={handleToggleSearchTemplateLock}
                      title={
                        selectedSite.searchTemplateLocked
                          ? '已锁定当前搜索目录，点击手动解除锁定'
                          : '锁定当前搜索目录，防止换关键词搜索或自动嗅探时跳回默认目录'
                      }
                      className={`inline-flex items-center justify-center gap-1.5 rounded-md border px-3 py-2 sm:py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                        selectedSite.searchTemplateLocked
                          ? 'border-amber-400 bg-amber-100 text-amber-900 hover:bg-amber-200/80'
                          : 'border-slate-300 bg-white text-slate-700 hover:border-slate-400 hover:bg-slate-50'
                      }`}
                    >
                      {selectedSite.searchTemplateLocked ? (
                        <>
                          <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>已锁定 · 解锁</span>
                        </>
                      ) : (
                        <>
                          <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>锁定当前目录</span>
                        </>
                      )}
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    {selectedSite.searchTemplateLocked ? (
                      <>
                        当前已锁定此搜索目录：更换关键词实测、自动嗅探、重新抓取主页或重启软件均不会改回默认目录，直至你手动点击「已锁定 · 解锁」。
                      </>
                    ) : (
                      <>
                        改法说明：把目标站搜索页网址中的片名换成 <code className="font-mono text-slate-700">{'{query}'}</code>（如 <code className="font-mono text-slate-700">/vodsearch/{'{query}'}-------------.html</code>）；填入可用目录后可点右侧「锁定当前目录」固定使用。
                      </>
                    )}
                  </p>

                  {/* Live Chinese / English Search Verification & Auto-Sniff Tool */}
                  <div className="rounded-md border border-slate-200 bg-slate-50/80 p-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-700 flex flex-wrap items-center gap-1.5">
                        <Search className="h-3.5 w-3.5 text-blue-600" />
                        搜索目录自动嗅探与中英文片名实测
                        <span className="rounded bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                          必写入 JSON（搜索接口规则）
                        </span>
                      </span>
                      {(() => {
                        const memHit = findMatchingSiteMemory(memoryRecords, selectedSite);
                        const exactMem = memHit?.matchType === 'exact' ? memHit.record : null;
                        const searchOk =
                          isSiteSearchVerified(selectedSite) ||
                          Boolean(exactMem?.searchVerified || exactMem?.searchConfig?.verified);
                        const playOk =
                          isSitePlayableVerified(selectedSite) ||
                          Boolean(exactMem && exactMem.playbackVerified !== false);
                        return (
                          <SiteCheckBadges
                            searchVerified={searchOk}
                            playbackVerified={playOk}
                            playbackTrailerOnly={!playOk && isSitePlaybackTrailerOnly(selectedSite)}
                            fromMemory={Boolean(exactMem && (!isSitePlayableVerified(selectedSite) || !isSiteSearchVerified(selectedSite)))}
                            size="sm"
                            searchHint={selectedSite.searchUrlTemplate || undefined}
                            globalProxyEnabled={globalProxyEnabled}
                            useProxy={isSiteProxyEnabled(selectedSite)}
                            onToggleProxy={
                              onToggleSiteProxy
                                ? () => onToggleSiteProxy(selectedSite.id)
                                : undefined
                            }
                          />
                        );
                      })()}
                    </div>
                    {suggestedKeywordPick.keywords.length > 0 && (
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className="text-[11px] text-slate-500 shrink-0">推荐词</span>
                          {suggestedKeywordPick.keywords.map((kw) => {
                            const isActive =
                              searchTestQuery.trim().toLowerCase() === kw.trim().toLowerCase();
                            return (
                              <button
                                key={kw}
                                type="button"
                                data-testid="suggested-keyword-chip"
                                title={`点击填入「${kw}」（再次点击其他词可替换）`}
                                onClick={() => {
                                  setSearchTestQuery(kw);
                                  setSearchTestError(null);
                                }}
                                disabled={isTestingSearch || isSniffingSearch}
                                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] leading-snug transition-colors max-w-[148px] truncate disabled:opacity-50 ${
                                  isActive
                                    ? 'border-blue-500 bg-blue-50 text-blue-700 font-medium ring-1 ring-blue-100'
                                    : 'border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:bg-blue-50/40 hover:text-blue-700'
                                }`}
                              >
                                {isActive && <Check className="h-3 w-3 shrink-0" />}
                                <span className="truncate">{kw}</span>
                              </button>
                            );
                          })}
                        </div>
                        {suggestedKeywordPick.hasMore && (
                          <button
                            type="button"
                            onClick={() => setKeywordBatchIndex((i) => i + 1)}
                            disabled={isTestingSearch || isSniffingSearch}
                            title={`换一批本站推荐关键词（共 ${suggestedKeywordPick.totalPool} 个候选）`}
                            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 transition-colors shrink-0 disabled:opacity-50"
                          >
                            <RefreshCw className="h-3 w-3" />
                            <span>换一批</span>
                          </button>
                        )}
                      </div>
                    )}

                    {customCookie.trim() && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded bg-emerald-50/90 border border-emerald-200/80 px-2 py-1 text-[10px] text-emerald-800">
                        <span className="truncate">
                          已加载当前会话临时登录 Cookie{customCookieHost ? `（${customCookieHost}）` : ''} · 仅内存有效
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setCustomCookie('');
                            setCustomCookieHost(null);
                          }}
                          className="shrink-0 font-medium text-emerald-700 hover:text-rose-600 hover:underline"
                        >
                          清除
                        </button>
                      </div>
                    )}

                    <div className="flex flex-col sm:flex-row gap-2">
                      <div className="relative flex-1 min-w-0">
                        <input
                          type="text"
                          value={searchTestQuery}
                          onChange={(e) => setSearchTestQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleTestSiteSearch();
                            }
                          }}
                          placeholder="按片名搜多条影片（返回列表与封面）"
                          className={`w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none ${
                            searchTestQuery ? 'pr-7' : ''
                          }`}
                        />
                        {searchTestQuery && (
                          <button
                            type="button"
                            aria-label="清空搜索词"
                            onClick={() => setSearchTestQuery('')}
                            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-2 sm:flex sm:items-center gap-2 shrink-0">
                        <button
                          type="button"
                          data-testid="sniff-search-dirs-btn"
                          onClick={() => void handleSniffSearchDirectories()}
                          disabled={isSniffingSearch || isTestingSearch}
                          className="inline-flex items-center justify-center gap-1.5 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
                        >
                          {isSniffingSearch ? (
                            <>
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              嗅探验证中...
                            </>
                          ) : (
                            <>
                              <Compass className="h-3.5 w-3.5" />
                              自动嗅探目录
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleTestSiteSearch()}
                          disabled={isTestingSearch || isSniffingSearch}
                          className="inline-flex items-center justify-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                        >
                          {isTestingSearch ? (
                            <>
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              实测中...
                            </>
                          ) : (
                            <>
                              <Search className="h-3.5 w-3.5" />
                              实测当前目录
                            </>
                          )}
                        </button>
                      </div>
                    </div>

                    {isSniffingSearch && (
                      <div className="rounded border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-[11px] text-blue-800 flex items-center gap-1.5">
                        <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                        <span>正在并发探测页面表单、外链 JS 搜索脚本（POST /ajax/search）与通用搜索目录...</span>
                      </div>
                    )}

                    {searchTestError && (
                      <div className="rounded border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700">
                        {searchTestError}
                      </div>
                    )}

                    {/* Auto-Sniffed Candidate Directories & One-Click Switch List (Persisted per Site) */}
                    {activeSniffResult && (
                      <div className="rounded border border-slate-200 bg-white p-2.5 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={
                                activeSniffResult.verifiedCount > 0 || selectedSite.searchConfig?.verified
                                  ? 'font-semibold text-emerald-700'
                                  : 'font-semibold text-amber-700'
                              }
                            >
                              {activeSniffResult.verifiedCount > 0
                                ? `嗅探结果已保存：逐个验证 ${activeSniffResult.testedCount} 个目录，找到 ${activeSniffResult.verifiedCount} 个可用（验证片名：${activeSniffResult.query}）`
                                : selectedSite.searchConfig?.verified
                                  ? `当前目录 ${selectedSite.searchUrlTemplate} 已实测可用（可直接使用）`
                                  : `已逐个验证 ${activeSniffResult.testedCount} 个目录，暂未直接命中「${activeSniffResult.query}」，可换一部本站片名重试`}
                            </span>
                          </div>
                          {activeSniffResult.attempts.some((a) => a.status === 'empty' || a.status === 'failed') && (
                            <button
                              type="button"
                              onClick={() => setShowFailedSniffAttempts((v) => !v)}
                              className="text-[11px] text-slate-500 hover:text-slate-800 underline"
                            >
                              {showFailedSniffAttempts
                                ? '收起不可用目录'
                                : `查看未命中目录 (${activeSniffResult.attempts.filter((a) => a.status === 'empty' || a.status === 'failed').length})`}
                            </button>
                          )}
                        </div>

                        {activeSniffResult.captchaDetected && (
                          <div
                            className={`rounded border px-2.5 py-1.5 text-[11px] flex items-start gap-1.5 ${
                              activeSniffResult.verifiedCount > 0
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                : 'bg-amber-50 border-amber-200 text-amber-800'
                            }`}
                          >
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                            <span>
                              {activeSniffResult.verifiedCount > 0
                                ? activeSniffResult.slugBypassUsed
                                  ? '检测到该站网页搜索开启了验证码，已自动切换为「免验证码拼音/英文直达详情页」模式（同时内置 RSS 检索与自动免密 Cookie），在 CloudStream 中可直接搜中英文片名并播放，重新同步 GitHub 后即可生效。'
                                  : '检测到该站网页搜索开启了验证码，已自动切换为免验证码接口（联想/JSON/RSS/直搜目录），无需手动输验证码。'
                                : '检测到该站网页搜索强制开启了验证码；请换一部本站存在的完整片名（如「流浪地球2」「奥本海默」）再点「自动嗅探目录」验证免验证码拼音直达模式。'}
                            </span>
                          </div>
                        )}

                        {selectedSite.searchTemplateLocked && (
                          <div className="rounded bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[11px] text-amber-900 flex items-center gap-1.5">
                            <Lock className="h-3.5 w-3.5 shrink-0" />
                            <span>
                              当前搜索目录 <code className="font-mono font-semibold">{selectedSite.searchUrlTemplate}</code> 已锁定，嗅探结果仅供对比参考，不会自动覆盖；如需切换请先点击上方「已锁定 · 解锁」。
                            </span>
                          </div>
                        )}

                        {!selectedSite.searchTemplateLocked &&
                          (sniffAutoSwitched ||
                            (selectedSite.searchConfig?.verified && activeSniffResult.verifiedCount > 0)) && (
                          <div className="rounded bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 text-[11px] text-emerald-800 flex items-center gap-1.5">
                            <Check className="h-3.5 w-3.5 shrink-0" />
                            <span>
                              当前使用目录 <code className="font-mono font-semibold">{selectedSite.searchUrlTemplate}</code>（{selectedSite.searchConfig?.method || 'GET'} · {(selectedSite.searchConfig?.responseType || 'html').toUpperCase()}）已永久保存并写入站点 JSON，重新打开软件无需再次嗅探（下方也可随时切换其他可用目录）
                            </span>
                          </div>
                        )}

                        <div className="divide-y divide-slate-100 max-h-60 overflow-y-auto">
                          {activeSniffResult.attempts
                            .filter(
                              (attempt) =>
                                showFailedSniffAttempts ||
                                attempt.status === 'verified' ||
                                attempt.status === 'partial'
                            )
                            .map((attempt, idx) => {
                              const isActive =
                                selectedSite.searchUrlTemplate.trim() === attempt.template.trim() &&
                                (selectedSite.searchConfig?.method || 'GET') === attempt.method;
                              return (
                                <div
                                  key={`${attempt.method}-${attempt.template}-${idx}`}
                                  className="py-2 space-y-1 text-xs"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="min-w-0 flex flex-wrap items-center gap-1.5">
                                      <span
                                        className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                          attempt.status === 'verified'
                                            ? 'bg-emerald-100 text-emerald-800'
                                            : attempt.status === 'partial'
                                              ? 'bg-amber-100 text-amber-800'
                                              : attempt.captchaBlocked
                                                ? 'bg-rose-100 text-rose-800'
                                                : 'bg-slate-100 text-slate-600'
                                        }`}
                                      >
                                        {attempt.status === 'verified'
                                          ? `可用 · 命中 ${attempt.directMatchCount}/${attempt.totalCount}`
                                          : attempt.status === 'partial'
                                            ? `候选 · 返回 ${attempt.totalCount} 条`
                                            : attempt.captchaBlocked
                                              ? '触发验证码'
                                              : attempt.status === 'empty'
                                                ? '无结果'
                                                : '不可用'}
                                      </span>
                                      <code className="font-mono text-[11px] text-slate-900 break-all">
                                        {attempt.template}
                                      </code>
                                      <span className="text-[10px] text-slate-400">
                                        {attempt.method} · {attempt.responseType.toUpperCase()} · {attempt.label}
                                      </span>
                                    </div>

                                    {(attempt.status === 'verified' || attempt.status === 'partial') && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (selectedSite.searchTemplateLocked) return;
                                          applySearchAttemptToSite(attempt, activeSniffResult.query);
                                          setSniffAutoSwitched(attempt.template);
                                        }}
                                        disabled={isActive || Boolean(selectedSite.searchTemplateLocked)}
                                        title={
                                          !isActive && selectedSite.searchTemplateLocked
                                            ? '当前搜索目录已锁定，请先解锁后再切换'
                                            : undefined
                                        }
                                        className={`shrink-0 inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                                          isActive
                                            ? 'bg-emerald-50 border border-emerald-200 text-emerald-700 cursor-default'
                                            : selectedSite.searchTemplateLocked
                                              ? 'bg-slate-100 border border-slate-200 text-slate-400 cursor-not-allowed'
                                              : 'bg-slate-900 text-white hover:bg-slate-800'
                                        }`}
                                      >
                                        {selectedSite.searchTemplateLocked && !isActive ? (
                                          <Lock className="h-3 w-3" />
                                        ) : (
                                          <Check className="h-3 w-3" />
                                        )}
                                        {isActive
                                          ? '当前使用（已保存）'
                                          : selectedSite.searchTemplateLocked
                                            ? '需先解锁'
                                            : '切换并保存'}
                                      </button>
                                    )}
                                  </div>

                                  {attempt.sampleItems.length > 0 ? (
                                    <div className="text-[11px] text-slate-600 truncate pl-1">
                                      搜到影片：{attempt.sampleItems.map((it) => it.title).join(' / ')}
                                    </div>
                                  ) : attempt.reason ? (
                                    <div className="text-[11px] text-slate-400 pl-1">
                                      原因：{attempt.reason}
                                    </div>
                                  ) : null}
                                </div>
                              );
                            })}
                        </div>
                      </div>
                    )}

                    {searchTestResult && (
                      <div className="rounded border border-slate-200 bg-white p-2.5 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                            <span
                              className={
                                searchTestResult.directMatchCount > 0
                                  ? 'font-semibold text-emerald-700'
                                  : searchTestResult.items.length > 0
                                    ? 'font-semibold text-amber-700'
                                    : 'font-semibold text-red-700'
                              }
                            >
                              {searchTestResult.catalogMode
                                ? searchTestResult.directMatchCount > 0
                                  ? `目录筛选命中 ${searchTestResult.directMatchCount} 条（当前页共 ${searchTestResult.catalogTotalParsed ?? searchTestResult.items.length} 条）`
                                  : `当前页共 ${searchTestResult.catalogTotalParsed ?? searchTestResult.items.length} 条目录条目，未含「${searchTestResult.query}」，已列出供浏览`
                                : searchTestResult.directMatchCount > 0
                                  ? `实测通过：命中 ${searchTestResult.directMatchCount} 条匹配结果（共 ${searchTestResult.items.length} 条）`
                                  : searchTestResult.items.length > 0
                                    ? `返回 ${searchTestResult.items.length} 条候选，但未包含关键词「${searchTestResult.query}」`
                                    : searchTestResult.loginRequired
                                      ? `该站点搜索需先登录账号${searchTestResult.captchaDetected ? '（且开启了 Cloudflare 验证）' : ''}，请登录捕获会话后自动重试`
                                      : searchTestResult.captchaDetected
                                        ? `搜索「${searchTestResult.query}」暂未通过 Cloudflare 自动检测（可能无需勾选），点下方用内置浏览器直接查看并抓回`
                                        : `未搜到「${searchTestResult.query}」相关影片，可点“自动嗅探目录”或用内置浏览器直接查看`}
                            </span>
                            <span className="font-mono text-[11px] text-slate-500 break-all max-w-full">
                              {searchTestResult.usedMethod} · {searchTestResult.responseType.toUpperCase()} ·{' '}
                              {searchTestResult.usedTemplate}
                            </span>
                          </div>

                          {searchTestResult.items.length > 0 && (
                            <span className="text-[10px] text-slate-400">
                              {searchTestResult.catalogMode
                                ? '通用前端目录模式 · 支持关键词筛选或输入「全部」'
                                : '已自动沿用上方选定的搜索规则（无需重复写入 JSON）'}
                            </span>
                          )}
                        </div>

                        {searchTestResult.catalogMode && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-sky-200/80 bg-sky-50/70 px-2.5 py-1.5 text-[11px] text-sky-900">
                            <span className="leading-snug">
                              {searchTestResult.catalogTotalCount &&
                              searchTestResult.catalogTotalParsed &&
                              searchTestResult.catalogTotalCount > searchTestResult.catalogTotalParsed
                                ? `原目录共约 ${searchTestResult.catalogTotalCount} 条，当前页已索引前 ${searchTestResult.catalogTotalParsed} 条`
                                : `已从当前页面解析出 ${searchTestResult.catalogTotalParsed ?? searchTestResult.items.length} 条目录条目`}
                              {searchTestResult.previewLimitSeconds
                                ? ` · 原页标注未登录试看上限约 ${searchTestResult.previewLimitSeconds} 秒（无需登录可直接浏览）`
                                : ''}
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => void handleTestSiteSearch('全部')}
                                className="rounded border border-sky-300 bg-white hover:bg-sky-100 px-2 py-0.5 text-[10px] font-medium text-sky-800 transition-colors"
                              >
                                展开本页全部
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const pageUrl = selectedSite.homePageUrl || selectedSite.mainUrl;
                                  void handleOpenSearchInBrowser(pageUrl, searchTestResult.query, {
                                    allowManualLogin: true,
                                  });
                                }}
                                className="rounded border border-sky-300 bg-white hover:bg-sky-100 px-2 py-0.5 text-[10px] font-medium text-sky-800 transition-colors"
                              >
                                打开原目录页
                              </button>
                            </div>
                          </div>
                        )}

                        {searchTestResult.items.length === 0 && (
                          <div className="space-y-2 pt-1 border-t border-slate-100">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {searchTestResult.loginRequired ? (
                                <>
                                  <button
                                    type="button"
                                    data-testid="search-login-browser-btn"
                                    onClick={() => {
                                      const targetUrl =
                                        searchTestResult.loginUrl ||
                                        buildEncodedSearchUrl(
                                          selectedSite.searchUrlTemplate || '/?s={query}',
                                          searchTestResult.query,
                                          selectedSite.mainUrl
                                        );
                                      void handleOpenSearchInBrowser(
                                        targetUrl,
                                        searchTestResult.query,
                                        { allowManualLogin: true }
                                      );
                                    }}
                                    className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 hover:bg-indigo-700 px-2.5 py-1.5 text-[11px] font-medium text-white"
                                  >
                                    <Lock className="h-3.5 w-3.5" />
                                    <span>内置浏览器登录并重试搜索</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setShowAdvancedHeaders(true)}
                                    className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white hover:bg-slate-50 px-2.5 py-1.5 text-[11px] font-medium text-slate-700"
                                  >
                                    <span>手动粘贴登录 Cookie</span>
                                  </button>
                                </>
                              ) : (
                                <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const targetUrl = buildEncodedSearchUrl(
                                      selectedSite.searchUrlTemplate || '/?s={query}',
                                      searchTestResult.query,
                                      selectedSite.mainUrl
                                    );
                                    void handleOpenSearchInBrowser(targetUrl, searchTestResult.query);
                                  }}
                                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-medium text-white ${
                                    searchTestResult.captchaDetected
                                      ? 'bg-amber-600 hover:bg-amber-700'
                                      : 'bg-slate-800 hover:bg-slate-900'
                                  }`}
                                >
                                  <Compass className="h-3.5 w-3.5" />
                                  <span>
                                    {searchTestResult.captchaDetected
                                      ? '一键打开内置浏览器自动抓回并退出'
                                      : '内置浏览器自动抓回搜索结果'}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const targetUrl = buildEncodedSearchUrl(
                                      selectedSite.searchUrlTemplate || '/?s={query}',
                                      searchTestResult.query,
                                      selectedSite.mainUrl
                                    );
                                    void handleOpenSearchInBrowser(targetUrl, searchTestResult.query, {
                                      allowManualLogin: true,
                                    });
                                  }}
                                  className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white hover:bg-slate-50 px-2.5 py-1.5 text-[11px] font-medium text-slate-700"
                                >
                                  <Lock className="h-3 w-3 text-slate-500" />
                                  <span>需登录？保持打开去登录</span>
                                </button>
                                </>
                              )}
                            </div>
                            {searchTestResult.loginRequired && (
                              <p className="text-[10px] text-slate-500">
                                提示：如站内同时有 Cloudflare 检测，通过后页面会保持打开供你正常登录；完成后返回会自动带入临时会话 Cookie 重试搜索（不写入 JSON / GitHub）。
                              </p>
                            )}
                            {searchTestResult.trace.length > 0 && (
                              <div className="rounded bg-slate-50 border border-slate-200 px-2.5 py-1.5 text-[11px] text-slate-600 space-y-0.5 max-h-28 overflow-y-auto">
                                {searchTestResult.trace.slice(0, 4).map((line, i) => (
                                  <div key={i} className="leading-snug break-all">
                                    · {line}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}

                        {searchTestResult.items.length > 0 && (() => {
                          const totalItems = searchTestResult.items.length;
                          const totalPages = Math.max(1, Math.ceil(totalItems / searchPageSize));
                          const safePage = Math.min(Math.max(1, searchPage), totalPages);
                          const startIdx = (safePage - 1) * searchPageSize;
                          const rawPageItems = searchTestResult.items.slice(startIdx, startIdx + searchPageSize);
                          const pageItems = sortSearchByLatency && selectedSite
                            ? [...rawPageItems].sort((a, b) => {
                                const cA = videoPlaybackCache[cacheKeyFor(selectedSite.id, a.url)];
                                const cB = videoPlaybackCache[cacheKeyFor(selectedSite.id, b.url)];
                                const lA = getCachedBestLatencyMs(cA);
                                const lB = getCachedBestLatencyMs(cB);
                                const okA = lA !== undefined ? 0 : cA ? 1 : 2;
                                const okB = lB !== undefined ? 0 : cB ? 1 : 2;
                                if (okA !== okB) return okA - okB;
                                return (lA ?? Number.POSITIVE_INFINITY) - (lB ?? Number.POSITIVE_INFINITY);
                              })
                            : rawPageItems;

                          return (
                            <div className="space-y-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-slate-50/70 px-2.5 py-1.5 text-[11px] text-slate-700">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={isBatchSpeedTesting}
                                    data-testid="batch-speed-test-btn"
                                    onClick={() => void handleBatchSpeedTestPage(rawPageItems)}
                                    className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-white px-2.5 py-1 text-[11px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-60 transition-colors"
                                  >
                                    {isBatchSpeedTesting ? (
                                      <>
                                        <Loader2 className="h-3 w-3 animate-spin text-blue-600 shrink-0" />
                                        <span>
                                          测速中 {batchSpeedProgress?.done ?? 0}/{batchSpeedProgress?.total ?? rawPageItems.length}
                                        </span>
                                      </>
                                    ) : (
                                      <>
                                        <Zap className="h-3 w-3 text-blue-600 shrink-0" />
                                        <span>批量测速本页 ({rawPageItems.length})</span>
                                      </>
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    data-testid="toggle-latency-sort-btn"
                                    onClick={() => setSortSearchByLatency((v) => !v)}
                                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                                      sortSearchByLatency
                                        ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                                    }`}
                                  >
                                    <span>{sortSearchByLatency ? '已按延迟排序' : '按延迟排序'}</span>
                                  </button>
                                  {isNativePlaybackSniffAvailable() && (
                                    <button
                                      type="button"
                                      data-testid="toggle-silent-batch-sniff-btn"
                                      onClick={() => setSilentBatchSniffEnabled((v) => !v)}
                                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                                        silentBatchSniffEnabled
                                          ? 'border-blue-200 bg-blue-50/80 text-blue-700'
                                          : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                                      }`}
                                      title="直连解密失败时，在后台静音并发捕获直链，无需逐个打开播放页"
                                    >
                                      <span>{silentBatchSniffEnabled ? '免开页抓流:开' : '免开页抓流:关'}</span>
                                    </button>
                                  )}
                                  {silentSniffProgress && (
                                    <div
                                      role="status"
                                      data-testid="silent-sniff-progress"
                                      className="inline-flex items-center gap-1.5 rounded-md border border-indigo-200 bg-indigo-50/80 px-2 py-1 text-[10px] font-medium text-indigo-800"
                                    >
                                      <Loader2 className="h-3 w-3 animate-spin text-indigo-600 shrink-0" />
                                      <span>
                                        后台抓流 {silentSniffProgress.done}/{silentSniffProgress.total} · 捕获 {silentSniffProgress.captured}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          silentSniffAbortRef.current = true;
                                        }}
                                        className="rounded border border-indigo-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 hover:bg-indigo-100"
                                      >
                                        停止
                                      </button>
                                    </div>
                                  )}
                                  {!silentSniffProgress && silentSniffSummary && (
                                    <span className="text-[10px] text-slate-500">
                                      {silentSniffSummary}
                                    </span>
                                  )}
                                </div>
                                {(verifyQueueSnap.totalActive > 0 || verifyQueueSnap.totalQueued > 0) && (
                                  <div
                                    role="status"
                                    data-testid="verify-queue-status"
                                    className="inline-flex flex-wrap items-center gap-2 text-[11px] text-blue-800"
                                  >
                                    <span className="inline-flex items-center gap-1">
                                      <Loader2 className="h-3 w-3 animate-spin text-blue-600 shrink-0" />
                                      <span>
                                        并行 {verifyQueueSnap.totalActive}/{DEFAULT_VERIFY_CONCURRENCY}
                                        {verifyQueueSnap.totalQueued > 0 && ` · 排队 ${verifyQueueSnap.totalQueued}`}
                                      </span>
                                    </span>
                                    {verifyQueueSnap.totalQueued > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => verifyPoolRef.current.cancelQueued()}
                                        className="rounded border border-blue-200 bg-white px-2 py-0.5 text-[10px] font-medium text-blue-700 hover:bg-blue-50"
                                      >
                                        取消排队
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                              {silentSniffChallengeUrl && (
                                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/90 px-2.5 py-1.5 text-[11px] text-amber-900">
                                  <span>
                                    检测到人机验证，只需过一次验证，回来后即可继续免开页后台批量抓流
                                  </span>
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const u = silentSniffChallengeUrl;
                                        setSilentSniffChallengeUrl(null);
                                        void handleOpenInAppBrowser(u, {
                                          verifyOnly: true,
                                          autoCloseOnStream: true,
                                        });
                                      }}
                                      className="rounded border border-amber-300 bg-amber-600 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-amber-700"
                                    >
                                      过一次验证
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setSilentSniffChallengeUrl(null)}
                                      className="rounded border border-amber-200 bg-white px-2 py-0.5 text-[10px] text-amber-800 hover:bg-amber-100"
                                    >
                                      关闭
                                    </button>
                                  </div>
                                </div>
                              )}

                              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 items-stretch gap-2.5">
                                {pageItems.map((item, idx) => {
                                  const isDirect =
                                    matchesSearchQuery(item.title, searchTestResult.query) ||
                                    urlMatchesDetailQuery(item.url, searchTestResult.query);
                                  const itemKey = selectedSite
                                    ? cacheKeyFor(selectedSite.id, item.url)
                                    : '';
                                  const cacheEntry = itemKey
                                    ? videoPlaybackCache[itemKey]
                                    : undefined;
                                  const itemError = itemKey ? verifyErrorsByKey[itemKey] : undefined;
                                  const taskState = selectedSite
                                    ? getVideoTaskState(selectedSite.id, item.url)
                                    : { status: 'idle' as const, queuePos: -1 };
                                  const isItemRunning = taskState.status === 'running';
                                  const isItemQueued = taskState.status === 'queued';
                                  const isItemBusy = isItemRunning || isItemQueued;
                                  const isSelectedCard = selectedVideoUrl === item.url;
                                  const displayPoster =
                                    resolvedPosters[item.url] ||
                                    cacheEntry?.posterUrl ||
                                    cacheEntry?.metadata?.posterUrl ||
                                    item.posterUrl ||
                                    '';
                                  const cachedFullCount = cacheEntry
                                    ? cacheEntry.verification.routes.filter(
                                        (r) =>
                                          r.playable &&
                                          !r.isAdSuspect &&
                                          !r.isLiveStream &&
                                          !r.isShortClip &&
                                          !isLikelyAdOrPreviewStreamUrl(r.streamUrl)
                                      ).length
                                    : 0;
                                  const bestLatencyMs = getCachedBestLatencyMs(cacheEntry);
                                  const latencyTone = getLatencyTone(bestLatencyMs);
                                  const cardCode =
                                    cacheEntry?.metadata?.code ||
                                    item.title.match(/\b([A-Z]{2,6}-\d{2,6})\b/)?.[1] ||
                                    '';
                                  const cardDuration = cacheEntry?.metadata?.duration || '';
                                  const cardBadge = (item.badge || '').trim();

                                  const triggerCardAction = () => {
                                    if (cacheEntry) {
                                      handleSelectCachedVideo(cacheEntry);
                                    } else {
                                      void handleVerifyPlayback({
                                        detailUrl: item.url,
                                        query: item.title,
                                        posterUrl: displayPoster || undefined,
                                      });
                                    }
                                  };

                                  return (
                                    <div
                                      key={`${item.url}-${startIdx + idx}`}
                                      className={`flex h-full min-w-0 flex-col rounded-xl border bg-white overflow-hidden transition-all duration-150 ${
                                        isSelectedCard
                                          ? 'border-blue-600 ring-2 ring-blue-100/90 shadow-sm'
                                          : 'border-slate-200/90 shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:border-slate-300 hover:shadow-sm'
                                      }`}
                                    >
                                      <PannableCoverImage
                                        src={displayPoster}
                                        fallbackSrcs={[
                                          cacheEntry?.metadata?.posterUrl,
                                          ...(cacheEntry?.metadata?.posterFallbacks || []),
                                          item.posterUrl,
                                        ].filter((u): u is string => Boolean(u && u !== displayPoster))}
                                        detailUrl={item.url}
                                        alt={item.title}
                                        siteUrl={selectedSite?.mainUrl}
                                        useProxy={isSiteProxyEnabled(selectedSite)}
                                        onUrlResolved={(workingUrl) => {
                                          if (workingUrl && resolvedPosters[item.url] !== workingUrl) {
                                            setResolvedPosters((prev) =>
                                              prev[item.url] === workingUrl
                                                ? prev
                                                : { ...prev, [item.url]: workingUrl }
                                            );
                                          }
                                        }}
                                        onTap={triggerCardAction}
                                        overlay={
                                          <>
                                            {isDirect && (
                                              <span className="rounded-md bg-emerald-600/95 px-1.5 py-0.5 text-[10px] font-semibold leading-tight text-white shadow-xs backdrop-blur-[2px]">
                                                命中
                                              </span>
                                            )}
                                            {cacheEntry ? (
                                              <span
                                                className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold leading-tight text-white shadow-xs backdrop-blur-[2px] ${
                                                  cachedFullCount > 0 ? 'bg-blue-600/95' : 'bg-amber-600/95'
                                                }`}
                                              >
                                                {cachedFullCount > 0 ? `${cachedFullCount}条正片` : '已查看'}
                                              </span>
                                            ) : itemError ? (
                                              <span className="rounded-md bg-rose-600/95 px-1.5 py-0.5 text-[10px] font-semibold leading-tight text-white shadow-xs backdrop-blur-[2px]">
                                                失败
                                              </span>
                                            ) : null}
                                          </>
                                        }
                                        topRightOverlay={
                                          bestLatencyMs !== undefined ? (
                                            <span
                                              className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-tight tabular-nums shadow-xs backdrop-blur-[2px] ${
                                                latencyTone === 'fast'
                                                  ? 'bg-emerald-50/95 text-emerald-800 border border-emerald-200/90'
                                                  : latencyTone === 'medium'
                                                    ? 'bg-amber-50/95 text-amber-800 border border-amber-200/90'
                                                    : 'bg-rose-50/95 text-rose-800 border border-rose-200/90'
                                              }`}
                                            >
                                              {formatLatencyLabel(bestLatencyMs)}
                                            </span>
                                          ) : cardBadge ? (
                                            <span className="max-w-[72px] truncate rounded-md bg-slate-900/75 px-1.5 py-0.5 text-[10px] font-medium leading-tight text-white shadow-xs backdrop-blur-[2px]">
                                              {cardBadge}
                                            </span>
                                          ) : undefined
                                        }
                                      />

                                      <div className="flex min-w-0 flex-1 flex-col gap-1.5 p-2.5">
                                        <button
                                          type="button"
                                          disabled={isItemBusy && !cacheEntry}
                                          onClick={triggerCardAction}
                                          title={item.title}
                                          className="text-left text-[12px] font-semibold text-slate-900 hover:text-blue-700 leading-[1.35] line-clamp-2 min-h-[2.05rem] break-words transition-colors disabled:cursor-wait"
                                        >
                                          {item.title}
                                        </button>

                                        {(cardCode || cardDuration || itemError) && (
                                          <div className="flex items-center gap-1.5 min-w-0 text-[10.5px] leading-tight">
                                            {cardCode && (
                                              <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-600">
                                                {cardCode}
                                              </span>
                                            )}
                                            {cardDuration && (
                                              <span className="truncate text-slate-500 tabular-nums">
                                                {cardDuration}
                                              </span>
                                            )}
                                            {!cardCode && !cardDuration && itemError && (
                                              <span className="truncate text-rose-600">
                                                未获取到线路，可重试
                                              </span>
                                            )}
                                          </div>
                                        )}

                                        <div className="mt-auto pt-1.5 border-t border-slate-100 flex items-center gap-1.5">
                                          <button
                                            type="button"
                                            disabled={isItemBusy && !cacheEntry}
                                            onClick={triggerCardAction}
                                            data-testid={`search-card-action-${startIdx + idx}`}
                                            className={`h-[30px] flex-1 min-w-0 inline-flex items-center justify-center gap-1 rounded-lg px-2 text-[11px] font-semibold text-white transition-colors whitespace-nowrap ${
                                              isItemRunning && !cacheEntry
                                                ? 'bg-emerald-500 cursor-wait'
                                                : isItemQueued && !cacheEntry
                                                  ? 'bg-slate-500 cursor-wait'
                                                  : cacheEntry
                                                    ? 'bg-blue-600 hover:bg-blue-700'
                                                    : itemError
                                                      ? 'bg-rose-600 hover:bg-rose-700'
                                                      : 'bg-emerald-600 hover:bg-emerald-700'
                                            }`}
                                          >
                                            {isItemRunning && !cacheEntry ? (
                                              <>
                                                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                                                <span>解析中</span>
                                              </>
                                            ) : isItemQueued && !cacheEntry ? (
                                              <span>排队 #{taskState.queuePos}</span>
                                            ) : cacheEntry ? (
                                              <>
                                                <Play className="h-3 w-3 shrink-0" />
                                                <span>查看线路</span>
                                              </>
                                            ) : itemError ? (
                                              <>
                                                <RotateCcw className="h-3 w-3 shrink-0" />
                                                <span>重试</span>
                                              </>
                                            ) : (
                                              <>
                                                <Play className="h-3 w-3 shrink-0" />
                                                <span>测播取线</span>
                                              </>
                                            )}
                                          </button>
                                          {cacheEntry && (
                                            <button
                                              type="button"
                                              disabled={isItemBusy}
                                              title="重新抓取并测播"
                                              onClick={() =>
                                                void handleVerifyPlayback({
                                                  detailUrl: item.url,
                                                  query: item.title,
                                                  posterUrl: displayPoster || undefined,
                                                  forceRefresh: true,
                                                })
                                              }
                                              className="h-[30px] shrink-0 inline-flex items-center justify-center rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 px-2 text-[11px] font-medium text-slate-700 transition-colors disabled:opacity-60"
                                            >
                                              {isItemRunning ? (
                                                <Loader2 className="h-3 w-3 animate-spin" />
                                              ) : isItemQueued ? (
                                                `#${taskState.queuePos}`
                                              ) : (
                                                '重测'
                                              )}
                                            </button>
                                          )}
                                        </div>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>

                              <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-100 text-[11px] text-slate-600">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span>
                                    第 <strong className="text-slate-900">{safePage}</strong> / {totalPages} 页 · 共{' '}
                                    <strong className="text-slate-900">{totalItems}</strong> 条
                                  </span>
                                  <div className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5">
                                    <span className="text-slate-500">每页</span>
                                    <div className="hidden sm:inline-flex items-center gap-0.5">
                                      {SEARCH_PAGE_SIZE_PRESETS.map((n) => (
                                        <button
                                          key={n}
                                          type="button"
                                          onClick={() => updateSearchPageSize(n)}
                                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                                            searchPageSize === n
                                              ? 'bg-blue-600 text-white'
                                              : 'text-slate-600 hover:bg-white'
                                          }`}
                                        >
                                          {n}
                                        </button>
                                      ))}
                                    </div>
                                    <input
                                      type="number"
                                      min={1}
                                      max={MAX_SEARCH_PAGE_SIZE}
                                      value={searchPageSizeDraft}
                                      aria-label="每页显示视频封面数量"
                                      data-testid="search-page-size-input"
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setSearchPageSizeDraft(val);
                                        const parsed = Number.parseInt(val, 10);
                                        if (Number.isFinite(parsed) && parsed >= 1) {
                                          const clamped = clampSearchPageSize(parsed);
                                          setSearchPageSize(clamped);
                                          setSearchPage(1);
                                          try {
                                            window.localStorage.setItem(SEARCH_PAGE_SIZE_STORAGE_KEY, String(clamped));
                                          } catch {
                                            // ignore
                                          }
                                        }
                                      }}
                                      onBlur={() => updateSearchPageSize(searchPageSizeDraft)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.currentTarget.blur();
                                        }
                                      }}
                                      className="w-10 rounded border border-slate-300 bg-white px-1 py-0.5 text-center font-mono text-[11px] text-slate-900 focus:border-blue-600 focus:outline-none"
                                    />
                                    <span className="text-slate-400 text-[10px]">/{MAX_SEARCH_PAGE_SIZE}</span>
                                  </div>
                                </div>

                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={safePage <= 1}
                                    onClick={() => setSearchPage((p) => Math.max(1, p - 1))}
                                    className="inline-flex items-center gap-0.5 rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                                  >
                                    <ChevronLeft className="h-3 w-3" />
                                    上一页
                                  </button>
                                  <button
                                    type="button"
                                    disabled={safePage >= totalPages}
                                    onClick={() => setSearchPage((p) => Math.min(totalPages, p + 1))}
                                    className="inline-flex items-center gap-0.5 rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                                  >
                                    下一页
                                    <ChevronRight className="h-3 w-3" />
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>

                  {/* In-App Search -> Decrypt -> Key/Cookie Capture -> Segment Verify -> HLS Preview Module */}
                  <div
                    className="rounded-md border border-slate-200 bg-slate-50/80 p-3 space-y-2.5 min-w-0 overflow-hidden"
                    data-testid="playback-verifier-panel"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-800 flex items-center gap-1.5">
                        <Video className="h-3.5 w-3.5 text-emerald-600" />
                        视频流解密与可播性实测（含密钥 / Cookie 捕获与真机抓流兜底）
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {selectedSite.playbackVerification && (() => {
                          const pv = selectedSite.playbackVerification;
                          const hasFullPlayable = isSitePlayableVerified(selectedSite);
                          const trailerOnly = !hasFullPlayable && isSitePlaybackTrailerOnly(selectedSite);
                          return (
                            <span
                              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${
                                hasFullPlayable
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : trailerOnly || pv.status === 'partial'
                                    ? 'bg-amber-100 text-amber-800'
                                    : 'bg-red-100 text-red-700'
                              }`}
                            >
                              {hasFullPlayable
                                ? `实测可播 · ${pv.playableCount}/${pv.totalRoutesTested} 条`
                                : trailerOnly
                                  ? `仅捕获样片/短片 · ${pv.playableCount}/${pv.totalRoutesTested} 条`
                                  : pv.status === 'partial'
                                    ? '候选未通过分片校验'
                                    : '暂未捕获有效流'}
                            </span>
                          );
                        })()}
                        {(() => {
                          const memHit = findMatchingSiteMemory(memoryRecords, selectedSite);
                          const exactMem = memHit?.matchType === 'exact' ? memHit.record : null;
                          const searchOk =
                            isSiteSearchVerified(selectedSite) ||
                            Boolean(exactMem?.searchVerified || exactMem?.searchConfig?.verified);
                          const playOk =
                            isSitePlayableVerified(selectedSite) ||
                            Boolean(exactMem && exactMem.playbackVerified !== false);
                          return (
                            <SiteCheckBadges
                              searchVerified={searchOk}
                              playbackVerified={playOk}
                              playbackTrailerOnly={!playOk && isSitePlaybackTrailerOnly(selectedSite)}
                              size="sm"
                              globalProxyEnabled={globalProxyEnabled}
                              useProxy={isSiteProxyEnabled(selectedSite)}
                              onToggleProxy={
                                onToggleSiteProxy
                                  ? () => onToggleSiteProxy(selectedSite.id)
                                  : undefined
                              }
                            />
                          );
                        })()}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div className="relative min-w-0">
                          <input
                            type="text"
                            value={searchTestQuery}
                            onChange={(e) => setSearchTestQuery(e.target.value)}
                            placeholder="联动片名：测单部正片与线路（留空测样本）"
                            className={`w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none ${
                              searchTestQuery ? 'pr-7' : ''
                            }`}
                          />
                          {searchTestQuery && (
                            <button
                              type="button"
                              aria-label="清空联动片名"
                              onClick={() => setSearchTestQuery('')}
                              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 min-w-0">
                          <input
                            type="url"
                            value={verifyDetailUrl}
                            onChange={(e) => setVerifyDetailUrl(e.target.value)}
                            placeholder="可选：指定单部详情页 URL（会覆盖片名）"
                            className="flex-1 min-w-0 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                          />
                          {verifyDetailUrl.trim() && (
                            <>
                              <button
                                type="button"
                                data-testid="copy-detail-url-btn"
                                onClick={() => void handleCopyDetailUrl()}
                                className={`shrink-0 rounded-md border px-2 py-1.5 text-[11px] font-medium transition-colors ${
                                  copiedDetailUrl
                                    ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                                    : 'border-slate-200 bg-slate-100 text-slate-700 hover:bg-slate-200'
                                }`}
                              >
                                {copiedDetailUrl ? '已复制' : '复制'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setVerifyDetailUrl('')}
                                className="shrink-0 rounded-md border border-slate-200 bg-slate-100 px-2 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-200"
                              >
                                清空
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      {verifyDetailUrl.trim() && searchTestQuery.trim() && (
                        <p className="text-[11px] text-amber-700 leading-snug">
                          已指定单部详情页 URL，此处仅测该影片的播放线路（忽略片名「{searchTestQuery.trim()}」）；清空右侧 URL 可改按片名搜片。
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={enableBrowserSniff}
                          onChange={(e) => setEnableBrowserSniff(e.target.checked)}
                          className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                        />
                        <span>静态/API 解密失败时启用后台静默抓流模板（免手动开播放页）</span>
                        {shouldPreferDirectSilentSniff(selectedSite) && (
                          <span className="ml-1 rounded bg-blue-50 border border-blue-200 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                            已记忆静默模板
                          </span>
                        )}
                      </label>

                      {(() => {
                        const focusedTarget = verifyDetailUrl.trim() || selectedVideoUrl || '';
                        const focusedKey = focusedTarget
                          ? getTaskKey(selectedSite.id, focusedTarget)
                          : getTaskKey(selectedSite.id, `__query__:${searchTestQuery.trim() || '__auto__'}`);
                        const isFocusedBusy =
                          verifyQueueSnap.activeKeys.includes(focusedKey) ||
                          verifyQueueSnap.queuedKeys.includes(focusedKey);
                        const focusedPv =
                          focusedTarget && videoPlaybackCache[cacheKeyFor(selectedSite.id, focusedTarget)]?.verification
                            ? videoPlaybackCache[cacheKeyFor(selectedSite.id, focusedTarget)].verification
                            : selectedSite.playbackVerification &&
                                (!focusedTarget || selectedSite.playbackVerification.testedDetailUrl === focusedTarget)
                              ? selectedSite.playbackVerification
                              : undefined;
                        const hasUsableRoute = Boolean(
                          focusedPv?.routes.some(
                            (r) =>
                              r.playable &&
                              !r.isAdSuspect &&
                              !r.isLiveStream &&
                              !r.isShortClip &&
                              !isLikelyAdOrPreviewStreamUrl(r.streamUrl)
                          )
                        );
                        const isLockedByResult = Boolean(
                          hasUsableRoute && !unlockedDetailUrls[focusedTarget || '__current__']
                        );

                        return (
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              data-testid="force-browser-sniff-btn"
                              disabled={isFocusedBusy}
                              onClick={() =>
                                void handleVerifyPlayback({
                                  forceBrowserSniff: true,
                                  forceRefresh: true,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                            >
                              <Compass className="h-3.5 w-3.5 text-blue-600" />
                              <span>真机抓流强制重测</span>
                            </button>
                            {isLockedByResult ? (
                              <>
                                <button
                                  type="button"
                                  data-testid="verify-playback-btn"
                                  disabled
                                  className="inline-flex items-center gap-1.5 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-800 cursor-not-allowed"
                                >
                                  <Lock className="h-3.5 w-3.5 text-emerald-600" />
                                  已出可用线路 · 已锁定
                                </button>
                                <button
                                  type="button"
                                  data-testid="unlock-verify-btn"
                                  onClick={() =>
                                    setUnlockedDetailUrls((prev) => ({
                                      ...prev,
                                      [focusedTarget || '__current__']: true,
                                    }))
                                  }
                                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                                >
                                  <Unlock className="h-3.5 w-3.5 text-slate-500" />
                                  解锁重搜
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                data-testid="verify-playback-btn"
                                disabled={isFocusedBusy}
                                onClick={() =>
                                  void handleVerifyPlayback({ forceRefresh: true })
                                }
                                className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                              >
                                {isFocusedBusy ? (
                                  <>
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    解密与分片检验中...
                                  </>
                                ) : (
                                  <>
                                    <Play className="h-3.5 w-3.5" />
                                    搜片并验证可播性
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                        );
                      })()}
                    </div>

                    {playbackVerifyError && (
                      <div className="rounded border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700">
                        {playbackVerifyError}
                      </div>
                    )}

                    {siteCachedVideos.length > 1 && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium text-slate-600">
                          本次会话已点击影片（退出软件前保留封面与线路列表）：
                        </div>
                        <div className="flex gap-2 overflow-x-auto pb-1">
                          {siteCachedVideos.map((entry) => {
                            const active =
                              selectedSite.playbackVerification?.testedDetailUrl === entry.detailUrl;
                            const thumbSrc =
                              resolvedPosters[entry.detailUrl] ||
                              entry.posterUrl ||
                              entry.metadata?.posterUrl ||
                              '';
                            return (
                              <button
                                key={entry.detailUrl}
                                type="button"
                                onClick={() => handleSelectCachedVideo(entry)}
                                className={`shrink-0 flex items-center gap-2 rounded border px-2 py-1 text-left transition-colors max-w-[200px] ${
                                  active
                                    ? 'border-blue-600 bg-blue-50 text-blue-900'
                                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                                }`}
                              >
                                <div className="h-10 w-7.5 rounded overflow-hidden shrink-0 bg-slate-100 border border-slate-200">
                                  <SmartPosterImage
                                    src={thumbSrc}
                                    fallbackSrcs={[
                                      entry.metadata?.posterUrl,
                                      ...(entry.metadata?.posterFallbacks || []),
                                    ].filter((u): u is string => Boolean(u && u !== thumbSrc))}
                                    detailUrl={entry.detailUrl}
                                    alt={entry.title}
                                    siteUrl={selectedSite.mainUrl}
                                    useProxy={isSiteProxyEnabled(selectedSite)}
                                    showLabel={false}
                                    className="h-full w-full object-cover"
                                    fallbackClassName="flex h-full w-full items-center justify-center bg-slate-100 text-slate-400"
                                  />
                                </div>
                                <span className="text-[11px] font-medium line-clamp-2 break-words min-w-0">
                                  {(!isGenericOrLanguageTitle(entry.title)
                                    ? entry.title
                                    : undefined) ||
                                    (!isGenericOrLanguageTitle(entry.verification.testedTitle)
                                      ? entry.verification.testedTitle
                                      : undefined) ||
                                    entry.metadata?.code ||
                                    entry.title}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {selectedSite.playbackVerification && (() => {
                      const pv = selectedSite.playbackVerification;
                      const pvDetailUrl = pv.testedDetailUrl || '';
                      const activeCacheEntry = selectedSite && pvDetailUrl
                        ? videoPlaybackCache[cacheKeyFor(selectedSite.id, pvDetailUrl)]
                        : undefined;
                      const activeMeta = pv.testedMetadata || activeCacheEntry?.metadata;
                      const activePoster =
                        resolvedPosters[pvDetailUrl] ||
                        activeCacheEntry?.posterUrl ||
                        activeMeta?.posterUrl ||
                        searchTestResult?.items.find((it) => it.url === pvDetailUrl)
                          ?.posterUrl ||
                        '';
                      const visibleRoutesRaw = pv.routes
                        .map((route, originalIdx) => ({ route, originalIdx }))
                        .filter(
                          ({ route }) =>
                            !route.isAdSuspect &&
                            !route.isLiveStream &&
                            !route.isShortClip &&
                            !isLikelyAdOrPreviewStreamUrl(route.streamUrl)
                        );
                      const visibleRoutesWithIdx = rankRoutesBySpeedAndQuality(
                        visibleRoutesRaw.map((item) => item.route),
                        { preferSpeed: true, isDisguised: isDisguisedStreamRoute }
                      ).map((sortedRoute) => {
                        const orig = visibleRoutesRaw.find((x) => x.route === sortedRoute);
                        return orig || { route: sortedRoute, originalIdx: 0 };
                      });
                      const hiddenAdRouteCount = pv.routes.length - visibleRoutesWithIdx.length;
                      const visiblePlayableCount = visibleRoutesWithIdx.filter(
                        ({ route }) => route.playable
                      ).length;

                      const metaFacts: Array<{ label: string; value: string }> = [
                        activeMeta?.code ? { label: '编号', value: activeMeta.code } : null,
                        activeMeta?.releaseDate ? { label: '发行', value: activeMeta.releaseDate } : null,
                        activeMeta?.duration ? { label: '时长', value: activeMeta.duration } : null,
                        activeMeta?.rating ? { label: '评分', value: activeMeta.rating } : null,
                        activeMeta?.director ? { label: '导演', value: activeMeta.director } : null,
                        activeMeta?.studio ? { label: '厂商', value: activeMeta.studio } : null,
                        activeMeta?.label && activeMeta.label !== activeMeta.studio
                          ? { label: '厂牌', value: activeMeta.label }
                          : null,
                        activeMeta?.series ? { label: '系列', value: activeMeta.series } : null,
                      ].filter(Boolean) as Array<{ label: string; value: string }>;
                      const actors = activeMeta?.actors || [];
                      const genres = activeMeta?.genres || [];
                      const description = (activeMeta?.description || '').trim();
                      const isLongDescription = description.length > 140;

                      return (
                        <div className="rounded-lg border-y sm:border border-slate-200 bg-white px-1.5 py-2.5 sm:p-3 space-y-2.5 text-xs min-w-0 overflow-hidden">
                          {/* Video Detail Card: adaptive wide poster + full-width readable title & metadata (never squished on mobile) */}
                          <div className="space-y-3">
                            <div className="flex flex-row items-start gap-3">
                              <div className="w-28 sm:w-44 rounded-md overflow-hidden shrink-0 border border-slate-200 bg-slate-50 shadow-sm">
                                <SmartPosterImage
                                  src={activePoster}
                                  fallbackSrcs={[
                                    activeMeta?.posterUrl,
                                    ...(activeMeta?.posterFallbacks || []),
                                    searchTestResult?.items.find((it) => it.url === pvDetailUrl)
                                      ?.posterUrl,
                                  ].filter((u): u is string => Boolean(u && u !== activePoster))}
                                  detailUrl={pvDetailUrl || undefined}
                                  alt={pv.testedTitle || '影片封面'}
                                  siteUrl={selectedSite.mainUrl}
                                  useProxy={isSiteProxyEnabled(selectedSite)}
                                  onUrlResolved={(workingUrl) => {
                                    if (pvDetailUrl && workingUrl && resolvedPosters[pvDetailUrl] !== workingUrl) {
                                      setResolvedPosters((prev) =>
                                        prev[pvDetailUrl] === workingUrl
                                          ? prev
                                          : { ...prev, [pvDetailUrl]: workingUrl }
                                      );
                                    }
                                  }}
                                  className="block w-full h-auto object-contain"
                                />
                              </div>
                              <div className="flex-1 min-w-0 space-y-1.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                      visiblePlayableCount > 0
                                        ? 'bg-emerald-100 text-emerald-800'
                                        : 'bg-amber-100 text-amber-800'
                                    }`}
                                  >
                                    {visibleRoutesWithIdx.length === 0 && hiddenAdRouteCount > 0
                                      ? `已剔除 ${hiddenAdRouteCount} 条疑似广告/短片`
                                      : visiblePlayableCount > 0
                                        ? `可用正片 ${visiblePlayableCount}/${visibleRoutesWithIdx.length} 条${hiddenAdRouteCount > 0 ? ` · 已剔除 ${hiddenAdRouteCount} 条广告` : ''}`
                                        : '暂未捕获正片'}
                                  </span>
                                  {activeMeta?.code && (
                                    <span className="inline-flex items-center rounded bg-slate-100 border border-slate-200 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                                      {activeMeta.code}
                                    </span>
                                  )}
                                  {activeMeta?.duration && (
                                    <span className="inline-flex items-center rounded bg-blue-50 border border-blue-200 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                                      {activeMeta.duration}
                                    </span>
                                  )}
                                </div>

                                <h4 className="text-[13px] sm:text-sm font-semibold leading-snug text-slate-900 break-words">
                                  {(!isGenericOrLanguageTitle(activeCacheEntry?.title)
                                    ? activeCacheEntry?.title
                                    : undefined) ||
                                    (!isGenericOrLanguageTitle(pv.testedTitle)
                                      ? pv.testedTitle
                                      : undefined) ||
                                    activeMeta?.code ||
                                    activeCacheEntry?.title ||
                                    pv.testedTitle ||
                                    '未命名样本'}
                                </h4>

                                {visiblePlayableCount === 0 && (
                                  <p className="text-[11px] leading-relaxed text-slate-600 break-words">
                                    {pv.summaryText}
                                  </p>
                                )}

                                <div className="text-[10px] font-mono text-slate-400 break-all line-clamp-1">
                                  {pv.testedDetailUrl}
                                </div>

                                {/* Compact facts shown beside poster on wider screens when metadata is present */}
                                {metaFacts.length > 0 && (
                                  <div className="hidden sm:grid sm:grid-cols-2 gap-x-4 gap-y-1 pt-1 border-t border-slate-100 text-[11px]">
                                    {metaFacts.map((fact) => (
                                      <div key={fact.label} className="flex items-baseline gap-1.5 min-w-0">
                                        <span className="text-slate-400 shrink-0">{fact.label}:</span>
                                        <span className="text-slate-800 break-words min-w-0">{fact.value}</span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </div>

                            {/* Full-width facts on mobile + actors / genres / adaptive synopsis */}
                            {(metaFacts.length > 0 || actors.length > 0 || genres.length > 0 || description) && (
                              <div className="space-y-2 rounded-md border border-slate-100 bg-slate-50/70 p-2.5 text-[11px]">
                                {metaFacts.length > 0 && (
                                  <div className="grid grid-cols-1 gap-1 sm:hidden">
                                    {metaFacts.map((fact) => (
                                      <div key={fact.label} className="flex items-baseline gap-1.5 min-w-0">
                                        <span className="text-slate-500 font-medium shrink-0 w-9">{fact.label}</span>
                                        <span className="text-slate-800 break-words min-w-0 flex-1">{fact.value}</span>
                                      </div>
                                    ))}
                                  </div>
                                )}

                                {actors.length > 0 && (
                                  <div className="flex flex-wrap items-center gap-1">
                                    <span className="text-slate-500 font-medium mr-0.5 shrink-0">演员</span>
                                    {actors.map((actor) => (
                                      <span
                                        key={actor}
                                        className="rounded bg-white border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-700"
                                      >
                                        {actor}
                                      </span>
                                    ))}
                                  </div>
                                )}

                                {genres.length > 0 && (
                                  <div className="flex flex-wrap items-center gap-1">
                                    <span className="text-slate-500 font-medium mr-0.5 shrink-0">类型</span>
                                    {genres.map((genre) => (
                                      <span
                                        key={genre}
                                        className="rounded bg-blue-50/80 border border-blue-100 px-1.5 py-0.5 text-[10px] text-blue-700"
                                      >
                                        {genre}
                                      </span>
                                    ))}
                                  </div>
                                )}

                                {description && (
                                  <div className="space-y-1">
                                    <p
                                      className={`leading-relaxed text-slate-700 break-words ${
                                        isLongDescription && !expandedDescription ? 'line-clamp-3' : ''
                                      }`}
                                    >
                                      {description}
                                    </p>
                                    {isLongDescription && (
                                      <button
                                        type="button"
                                        onClick={() => setExpandedDescription((prev) => !prev)}
                                        className="text-[11px] font-medium text-blue-700 hover:underline"
                                      >
                                        {expandedDescription ? '收起简介' : '展开完整简介'}
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}

                            {/* Live human-verification session validity countdown & 403 one-tap browser verify */}
                            {(() => {
                              const hs = getHostSessionStatus(selectedSite.mainUrl, sessionNowTick);
                              const hasCdnWaf403 = pv.routes.some(
                                (r) =>
                                  !r.playable &&
                                  !r.isAdSuspect &&
                                  !r.isShortClip &&
                                  r.playlistStatus === 403 &&
                                  /cloudflare|防盗链|blocked|challenge|拦截/i.test(
                                    `${r.statusText} ${r.errorReason || ''}`
                                  )
                              );
                              const needsReverify =
                                Boolean(pv.challengeExpired) ||
                                Boolean(hs?.expired) ||
                                (hasCdnWaf403 && visiblePlayableCount === 0);
                              if (!hs && !needsReverify) return null;
                              const elapsedMin = hs ? Math.floor(hs.elapsedMs / 60_000) : 0;
                              const remainMin = hs ? Math.ceil(hs.remainingMs / 60_000) : 0;
                              const isExpiringSoon = Boolean(hs && !hs.expired && remainMin <= 5);
                              return (
                                <div
                                  className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-[11px] ${
                                    needsReverify
                                      ? 'border-red-200 bg-red-50/90 text-red-800'
                                      : isExpiringSoon
                                        ? 'border-amber-200 bg-amber-50 text-amber-800'
                                        : 'border-emerald-200/80 bg-emerald-50/70 text-emerald-800'
                                  }`}
                                >
                                  <span className="leading-snug">
                                    {needsReverify ? (
                                      <>
                                        {hasCdnWaf403 && visiblePlayableCount === 0
                                          ? '播放源被 Cloudflare / CDN 拦截 (HTTP 403)：当前站点 Cookie 无法解锁该流，请在内置浏览器打开视频页完成验证并直接捕流'
                                          : pv.challengeExpired
                                            ? '动态接口返回 HTTP 403：人机验证或会话 Cookie 已过期（非脚本问题）'
                                            : `人机验证会话已过期（距上次验证已过 ${elapsedMin} 分钟）`}
                                      </>
                                    ) : hs ? (
                                      <>
                                        验证会话有效 · 已过 {elapsedMin} 分 ·{' '}
                                        {hs.isExactExpiry
                                          ? `剩余 ${remainMin} 分`
                                          : `预计约剩 ${remainMin} 分`}
                                        {!hs.isExactExpiry && (
                                          <span className="text-[10px] opacity-80">
                                            （Cloudflare 常见有效期约 15–30 分估算）
                                          </span>
                                        )}
                                      </>
                                    ) : null}
                                  </span>
                                  {needsReverify && (
                                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void handleOpenInAppBrowser(
                                            pvDetailUrl || selectedSite.mainUrl,
                                            { verifyOnly: true, autoCloseOnStream: true }
                                          )
                                        }
                                        className="inline-flex shrink-0 items-center gap-1 rounded-md bg-red-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-red-700"
                                      >
                                        打开详情页过验证
                                      </button>
                                      <button
                                        type="button"
                                        disabled={isReverifyingChallenge}
                                        onClick={() => void handleReverifyChallenge(pvDetailUrl || undefined)}
                                        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-red-200 bg-white px-2.5 py-1 text-[11px] font-medium text-red-700 hover:bg-red-50 disabled:opacity-60"
                                      >
                                        {isReverifyingChallenge ? '正在重验...' : '自动重验'}
                                      </button>
                                    </div>
                                  )}
                                </div>
                              );
                            })()}

                            {pv.adblockBlocked && !pv.challengeExpired && (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900">
                                <span className="leading-snug">
                                  动态接口返回 <span className="font-mono font-semibold">E_ADBLOCK</span>：站点反广告拦截检查未放行（非资源过期或脚本问题）
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleOpenInAppBrowser(
                                      pvDetailUrl || selectedSite.mainUrl,
                                      { verifyOnly: true, autoCloseOnStream: true }
                                    )
                                  }
                                  className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
                                >
                                  内置浏览器打开播测
                                </button>
                              </div>
                            )}

                            {/* Universal fallback actions whenever no playable main-feature stream was captured */}
                            {(() => {
                              if (visiblePlayableCount > 0) return null;
                              if (pv.adblockBlocked && !pv.challengeExpired) return null;
                              const hs = getHostSessionStatus(selectedSite.mainUrl, sessionNowTick);
                              const hasCdnWaf403 = pv.routes.some(
                                (r) =>
                                  !r.playable &&
                                  !r.isAdSuspect &&
                                  !r.isShortClip &&
                                  r.playlistStatus === 403 &&
                                  /cloudflare|防盗链|blocked|challenge|拦截/i.test(
                                    `${r.statusText} ${r.errorReason || ''}`
                                  )
                              );
                              const alreadyShowsReverify =
                                Boolean(pv.challengeExpired) ||
                                Boolean(hs?.expired) ||
                                (hasCdnWaf403 && visiblePlayableCount === 0);
                              if (alreadyShowsReverify) return null;
                              const openTarget = pvDetailUrl || selectedSite.mainUrl;
                              const retryKey = pvDetailUrl
                                ? getTaskKey(selectedSite.id, pvDetailUrl)
                                : getTaskKey(selectedSite.id, `__query__:${searchTestQuery.trim() || '__auto__'}`);
                              const isRetryBusy =
                                verifyQueueSnap.activeKeys.includes(retryKey) ||
                                verifyQueueSnap.queuedKeys.includes(retryKey);
                              return (
                                <div className="rounded-lg border border-blue-200/80 bg-blue-50/70 px-2.5 py-2 space-y-2 text-[11px] text-slate-700">
                                  <p className="leading-snug text-slate-700">
                                    部分站点需点击播放器或等待动态脚本后才请求直链。可直接打开内置浏览器轻点一下播放，捕获正片后自动返回并记住本站抓流模板。
                                  </p>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleOpenInAppBrowser(openTarget, {
                                          verifyOnly: true,
                                          autoCloseOnStream: true,
                                        })
                                      }
                                      className="inline-flex shrink-0 items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1.5 text-[11px] font-medium text-white shadow-xs hover:bg-blue-700 transition-colors"
                                    >
                                      <Globe className="w-3.5 h-3.5" aria-hidden="true" />
                                      内置浏览器打开并自动抓流
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isRetryBusy}
                                      onClick={() =>
                                        void handleVerifyPlayback({
                                          detailUrl: pvDetailUrl || undefined,
                                          forceBrowserSniff: true,
                                          enableBrowserSniffOverride: true,
                                          skipAutoBrowserPrompt: true,
                                          forceRefresh: true,
                                        })
                                      }
                                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-blue-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-60 transition-colors"
                                    >
                                      <Compass className="w-3.5 h-3.5" aria-hidden="true" />
                                      {isRetryBusy ? '正在后台模拟点击抓流...' : '后台模拟点击重抓'}
                                    </button>
                                  </div>
                                </div>
                              );
                            })()}

                            {/* Per-site adaptive script memory hint */}
                            {pv.scriptCacheStatus && (
                              <div className="flex flex-wrap items-center gap-1.5 text-[11px] pt-1">
                                {pv.scriptCacheStatus === 'memory-hit' && (
                                  <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-2 py-0.5 font-medium text-emerald-700 border border-emerald-200/70">
                                    ⚡ 极速记忆命中
                                    {pv.learnedScripts?.length
                                      ? ` · ${pv.learnedScripts.join(', ')}`
                                      : ' · 免宽扫直连'}
                                  </span>
                                )}
                                {pv.scriptCacheStatus === 'inline-hit' && (
                                  <span className="inline-flex items-center gap-1 rounded bg-sky-50 px-2 py-0.5 font-medium text-sky-700 border border-sky-200/70">
                                    ⚡ 内联配置命中 · 0 外链脚本请求
                                  </span>
                                )}
                                {pv.scriptCacheStatus === 'learned-new' && (
                                  <span className="inline-flex items-center gap-1 rounded bg-blue-50 px-2 py-0.5 font-medium text-blue-700 border border-blue-200/70">
                                    已记忆解密脚本
                                    {pv.learnedScripts?.length
                                      ? ` · ${pv.learnedScripts.join(', ')}`
                                      : ''}
                                    （下次自动提速）
                                  </span>
                                )}
                                {pv.scriptCacheStatus === 'fallback-relearned' && (
                                  <span className="inline-flex items-center gap-1 rounded bg-amber-50 px-2 py-0.5 font-medium text-amber-800 border border-amber-200/70">
                                    原记忆失效已重新宽扫并记忆
                                    {pv.learnedScripts?.length
                                      ? ` · ${pv.learnedScripts.join(', ')}`
                                      : ''}
                                  </span>
                                )}
                              </div>
                            )}

                            {/* Full-width JSON rule action strip — never squeezes cover or title */}
                            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2">
                              {(() => {
                                const patch = pv.suggestedSitePatch;
                                if (!patch) {
                                  return (
                                    <span className="text-[10px] text-slate-400">
                                      单部视频直链与临时 Cookie 不会写入 JSON
                                    </span>
                                  );
                                }
                                const dynChanged =
                                  Boolean(patch.dynamicPlayer) &&
                                  JSON.stringify(patch.dynamicPlayer) !==
                                    JSON.stringify(selectedSite.dynamicPlayer);
                                const webViewChanged =
                                  patch.requiresWebView !== undefined &&
                                  Boolean(patch.requiresWebView) !== Boolean(selectedSite.requiresWebView);
                                const hintsChanged =
                                  Boolean(patch.streamHints) &&
                                  ((patch.streamHints?.hasM3u8 !== undefined &&
                                    patch.streamHints.hasM3u8 !== selectedSite.streamHints.hasM3u8) ||
                                    (patch.streamHints?.hasMp4 !== undefined &&
                                      patch.streamHints.hasMp4 !== selectedSite.streamHints.hasMp4));
                                const hasMeaningfulRulePatch = dynChanged || webViewChanged || hintsChanged;

                                if (!hasMeaningfulRulePatch && !appliedPlaybackPatch) {
                                  return (
                                    <span className="text-[10px] text-slate-400">
                                      站点解密规则已一致（单部视频直链与临时 Cookie 不写入 JSON）
                                    </span>
                                  );
                                }

                                const patchLabels = [
                                  dynChanged ? '动态播放器解密规则' : '',
                                  webViewChanged ? 'WebView 标志' : '',
                                  hintsChanged ? '流格式提示' : '',
                                ].filter(Boolean);

                                return (
                                  <>
                                    <span className="text-[10px] text-slate-500">
                                      {patchLabels.length > 0
                                        ? `仅更新：${patchLabels.join('、')}（不保存视频链接或 Cookie）`
                                        : '不保存单部视频链接或临时 Cookie'}
                                    </span>
                                    <button
                                      type="button"
                                      data-testid="apply-playback-patch-btn"
                                      onClick={handleApplyPlaybackPatch}
                                      className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium transition-colors shrink-0 ${
                                        appliedPlaybackPatch
                                          ? 'bg-emerald-50 border border-emerald-200 text-emerald-700'
                                          : 'bg-slate-900 text-white hover:bg-slate-800'
                                      }`}
                                    >
                                      <Check className="h-3 w-3" />
                                      {appliedPlaybackPatch ? '已写入站点解密规则' : '写入站点解密规则到 JSON'}
                                    </button>
                                  </>
                                );
                              })()}
                            </div>
                          </div>

                          {(pv.decryptionMethods.length > 0 || pv.capturedCookies || pv.bestHeaders?.referer) && (
                            <div className="rounded bg-slate-50 border border-slate-200/80 px-2.5 py-1.5 space-y-1 text-[11px] text-slate-600 min-w-0 overflow-hidden">
                              {pv.decryptionMethods.length > 0 && (
                                <div className="min-w-0 break-words">
                                  <span className="font-medium text-slate-800">解密方式：</span>
                                  <span>{pv.decryptionMethods.join(' + ')}</span>
                                  {pv.usedBrowserSniff && (
                                    <span className="ml-1.5 rounded bg-blue-100 px-1.5 py-0.5 text-[10px] text-blue-800">
                                      后台静默抓流模板
                                    </span>
                                  )}
                                </div>
                              )}
                              {pv.bestHeaders?.referer && (() => {
                                const firstStreamUrl = visibleRoutesWithIdx[0]?.route.streamUrl || pv.routes[0]?.streamUrl || '';
                                const displayRef =
                                  firstStreamUrl && (pv.testedDetailUrl || selectedSite?.mainUrl)
                                    ? resolveBestBrowserStreamHeaders(
                                        { url: firstStreamUrl, referer: pv.bestHeaders.referer, origin: pv.bestHeaders.origin },
                                        pv.testedDetailUrl || selectedSite?.mainUrl || ''
                                      ).referer || pv.bestHeaders.referer
                                    : pv.bestHeaders.referer;
                                return (
                                  <div className="min-w-0 max-w-full truncate">
                                    <span className="font-medium text-slate-800">所需 Referer：</span>
                                    <span className="font-mono">{displayRef}</span>
                                  </div>
                                );
                              })()}
                              {pv.capturedCookies && (
                                <div className="min-w-0 max-w-full truncate">
                                  <span className="font-medium text-slate-800">捕获 Cookie：</span>
                                  <span className="font-mono">{pv.capturedCookies}</span>
                                </div>
                              )}
                            </div>
                          )}

                          {(() => {
                            const fallbackRefCat =
                              activeSeriesCatalogRef.current?.siteId === selectedSite.id
                                ? activeSeriesCatalogRef.current.catalog
                                : undefined;
                            const fallbackMatchesCurrent = Boolean(
                              fallbackRefCat &&
                                matchEpisodeLocation(fallbackRefCat, pvDetailUrl || pv.testedDetailUrl)
                            );
                            const activeCatalog =
                              pv.seriesCatalog || (fallbackMatchesCurrent ? fallbackRefCat : undefined);
                            if (!activeCatalog || !activeCatalog.isSeries) return null;
                            const cachedEpUrls = new Set<string>();
                            const busyEpUrls = new Set<string>();
                            for (const src of activeCatalog.sources) {
                              for (const ep of src.episodes) {
                                const cEntry = videoPlaybackCache[cacheKeyFor(selectedSite.id, ep.url)];
                                if (cEntry?.verification?.routes?.some((r) => r.playable && !r.isAdSuspect && !r.isShortClip)) {
                                  cachedEpUrls.add(ep.url);
                                }
                                const tk = getTaskKey(selectedSite.id, ep.url);
                                if (
                                  verifyQueueSnap.activeKeys.includes(tk) ||
                                  verifyQueueSnap.queuedKeys.includes(tk)
                                ) {
                                  busyEpUrls.add(ep.url);
                                }
                              }
                            }
                            return (
                              <SeriesEpisodePanel
                                catalog={activeCatalog}
                                activeEpisodeUrl={pvDetailUrl || pv.testedDetailUrl}
                                cachedUrls={cachedEpUrls}
                                busyUrls={busyEpUrls}
                                onSelectEpisode={(ep) => {
                                  const cachedEp = videoPlaybackCacheRef.current[cacheKeyFor(selectedSite.id, ep.url)];
                                  const hasPlayableEp = Boolean(
                                    cachedEp?.verification?.routes?.some(
                                      (r) => r.playable && !r.isAdSuspect && !r.isShortClip
                                    )
                                  );
                                  void handleVerifyPlayback({
                                    detailUrl: ep.url,
                                    query:
                                      (!isGenericOrLanguageTitle(pv.testedTitle)
                                        ? pv.testedTitle
                                        : undefined) ||
                                      activeMeta?.code ||
                                      undefined,
                                    posterUrl: activePoster || undefined,
                                    focusOnClick: true,
                                    ...(cachedEp && !hasPlayableEp
                                      ? { forceRefresh: true, enableBrowserSniffOverride: true }
                                      : {}),
                                  });
                                }}
                              />
                            );
                          })()}

                          {visibleRoutesWithIdx.length > 0 ? (() => {
                            const safeTabIdx = Math.min(
                              Math.max(0, selectedRouteTabIdx),
                              visibleRoutesWithIdx.length - 1
                            );
                            const { route, originalIdx } = visibleRoutesWithIdx[safeTabIdx];
                            const isActiveGlobalPlaying =
                              Boolean(activeGlobalStreamUrl) &&
                              activeGlobalStreamUrl === route.streamUrl &&
                              Boolean(activeGlobalStreamReady);
                            const isActiveInlinePlaying =
                              Boolean(previewRoute?.rawUrl) &&
                              previewRoute?.rawUrl === route.streamUrl &&
                              inlinePreviewReadyUrl === route.streamUrl;
                            const isActivePlaying = isActiveGlobalPlaying || isActiveInlinePlaying;
                            const isDisguised = isDisguisedStreamRoute(route);
                            const isRouteProbing = Boolean(probingRouteUrls[route.streamUrl]);
                            const isAnyProbing = visibleRoutesWithIdx.some(
                              (item) => probingRouteUrls[item.route.streamUrl]
                            );
                            const routeRespMs = route.responseLatencyMs;
                            const routeDecMs = route.decryptLatencyMs ?? pv.totalDecryptMs;
                            const routeTone = getLatencyTone(routeRespMs);
                            const fastestMs = visibleRoutesWithIdx
                              .map((x) => x.route.responseLatencyMs)
                              .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
                              .sort((a, b) => a - b)[0];

                            return (
                              <div className="border-t border-slate-200/80 pt-2.5 space-y-2 min-w-0 overflow-hidden">
                                {/* Light timing summary header + batch re-probe */}
                                <div className="flex items-center justify-between gap-1.5 text-[11px] text-slate-600 min-w-0">
                                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                                    <span className="font-semibold text-slate-800 whitespace-nowrap">
                                      线路列表 ({visibleRoutesWithIdx.length})
                                    </span>
                                    {typeof pv.totalDecryptMs === 'number' && (
                                      <span className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-600 whitespace-nowrap">
                                        解密 {formatLatencyLabel(pv.totalDecryptMs)}
                                      </span>
                                    )}
                                    {typeof fastestMs === 'number' && (
                                      <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-700 whitespace-nowrap">
                                        最快 {formatLatencyLabel(fastestMs)}
                                      </span>
                                    )}
                                    <span className="hidden sm:inline text-[10px] text-slate-400">
                                      按速度与质量自动排序
                                    </span>
                                  </div>
                                  <button
                                    type="button"
                                    disabled={isAnyProbing}
                                    data-testid="probe-all-routes-btn"
                                    onClick={() => void handleProbeRoutes(pv)}
                                    className="shrink-0 inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-blue-50 hover:border-blue-200 hover:text-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap"
                                  >
                                    {isAnyProbing ? (
                                      <Loader2 className="h-2.5 w-2.5 animate-spin text-blue-600" />
                                    ) : (
                                      <Zap className="h-2.5 w-2.5 text-blue-600" />
                                    )}
                                    <span>{isAnyProbing ? '测速中...' : '重测并排序'}</span>
                                  </button>
                                </div>

                                {/* Horizontal numbered route tab row */}
                                <div
                                  role="tablist"
                                  aria-label="线路编号切换"
                                  className="flex items-center gap-1.5 overflow-x-auto pb-1 min-w-0"
                                >
                                  {visibleRoutesWithIdx.map(({ route: r, originalIdx: oIdx }, listIdx) => {
                                    const active = listIdx === safeTabIdx;
                                    const probingThis = Boolean(probingRouteUrls[r.streamUrl]);
                                    const rMs = r.responseLatencyMs;
                                    const dotClass = probingThis
                                      ? 'bg-blue-500 animate-pulse'
                                      : r.playable
                                        ? 'bg-emerald-500'
                                        : 'bg-rose-500';
                                    return (
                                      <button
                                        key={`${r.streamUrl}-${oIdx}`}
                                        type="button"
                                        role="tab"
                                        aria-selected={active}
                                        data-testid={`route-tab-${listIdx + 1}`}
                                        onClick={() => setSelectedRouteTabIdx(listIdx)}
                                        className={`shrink-0 inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition-colors whitespace-nowrap ${
                                          active
                                            ? 'border-blue-500 bg-white text-blue-700 shadow-xs ring-1 ring-blue-100'
                                            : 'border-slate-200/90 bg-white/70 text-slate-600 hover:bg-white hover:border-slate-300'
                                        }`}
                                      >
                                        <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass}`} />
                                        <span className="font-mono font-semibold">#{listIdx + 1}</span>
                                        {r.videoSpec?.qualityLabel && (
                                          <span className="text-[10px] text-slate-500">
                                            {r.videoSpec.qualityLabel}
                                          </span>
                                        )}
                                        {typeof rMs === 'number' ? (
                                          <span
                                            className={`font-mono text-[10px] ${
                                              getLatencyTone(rMs) === 'fast'
                                                ? 'text-emerald-600'
                                                : getLatencyTone(rMs) === 'medium'
                                                  ? 'text-amber-600'
                                                  : 'text-rose-600'
                                            }`}
                                          >
                                            {formatLatencyLabel(rMs)}
                                          </span>
                                        ) : !r.playable ? (
                                          <span className="text-[10px] text-rose-500">FAIL</span>
                                        ) : null}
                                      </button>
                                    );
                                  })}
                                </div>

                                {/* Active route section — flat divider instead of nested box */}
                                <div
                                  data-testid={`active-route-card-${safeTabIdx + 1}`}
                                  className={`border-t pt-2 space-y-2 transition-colors min-w-0 overflow-hidden ${
                                    isActivePlaying
                                      ? 'border-blue-400'
                                      : 'border-slate-200/70'
                                  }`}
                                >
                                  <div className="min-w-0 flex flex-wrap items-center gap-1.5">
                                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                                      #{safeTabIdx + 1}
                                    </span>
                                    <span
                                      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                        route.playable
                                          ? 'bg-emerald-50 border border-emerald-200/80 text-emerald-700'
                                          : 'bg-rose-50 border border-rose-200/80 text-rose-700'
                                      }`}
                                    >
                                      {route.playable ? '可播 PASS' : '失败 FAIL'}
                                    </span>
                                    <span className="font-semibold text-slate-900 break-words">
                                      {route.serverLabel}
                                    </span>
                                    <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 uppercase">
                                      {route.streamType}
                                    </span>
                                    {isDisguised && (
                                      <span
                                        title="该直链后缀为 .txt 或分片带伪装头部，优先建议切换纯净 .m3u8 线路或使用内置预览/CloudStream 插件"
                                        className="shrink-0 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800"
                                      >
                                        伪装直链
                                      </span>
                                    )}
                                    {route.videoSpec?.qualityLabel && (
                                      <span
                                        data-testid="route-quality-badge"
                                        className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                                          route.videoSpec.qualityLabel === '4K' ||
                                          route.videoSpec.qualityLabel === '1440p'
                                            ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                            : route.videoSpec.qualityLabel === '1080p'
                                              ? 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                                              : route.videoSpec.qualityLabel === '720p'
                                                ? 'bg-sky-50 text-sky-700 border border-sky-200'
                                                : 'bg-slate-50 text-slate-700 border border-slate-200'
                                        }`}
                                      >
                                        {route.videoSpec.qualityLabel}
                                      </span>
                                    )}
                                    {route.durationSeconds !== undefined && (
                                      <span className="shrink-0 rounded bg-emerald-50 border border-emerald-200/70 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-700">
                                        {formatDurationLabel(route.durationSeconds)}
                                      </span>
                                    )}
                                    {typeof routeDecMs === 'number' && (
                                      <span className="shrink-0 rounded bg-slate-50 border border-slate-200 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                                        解密 {formatLatencyLabel(routeDecMs)}
                                      </span>
                                    )}
                                    {typeof routeRespMs === 'number' && (
                                      <span
                                        className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                                          routeTone === 'fast'
                                            ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                            : routeTone === 'medium'
                                              ? 'border-amber-200 bg-amber-50 text-amber-700'
                                              : 'border-rose-200 bg-rose-50 text-rose-700'
                                        }`}
                                      >
                                        直链 {formatLatencyLabel(routeRespMs)}
                                      </span>
                                    )}
                                  </div>

                                  <div className="text-[11px] text-slate-500 break-words">
                                    {route.statusText}
                                  </div>

                                  {(() => {
                                    const specDetails = formatVideoSpecDetails(route.videoSpec);
                                    const altLabels =
                                      route.videoSpec?.variants && route.videoSpec.variants.length > 1
                                        ? Array.from(new Set(route.videoSpec.variants.map((v) => v.label))).join(' / ')
                                        : '';
                                    if (!specDetails && !altLabels) return null;
                                    return (
                                      <div className="w-full min-w-0 break-words text-[10px] font-mono text-slate-500">
                                        {specDetails && <span>规格：{specDetails}</span>}
                                        {altLabels && (
                                          <span className={specDetails ? 'ml-2 text-slate-400' : 'text-slate-400'}>
                                            可选档位：{altLabels}
                                          </span>
                                        )}
                                      </div>
                                    );
                                  })()}

                                  {/* Single-line horizontally scrollable direct stream URL */}
                                  <div
                                    data-testid="active-route-url-scroll"
                                    title="左右滑动查看完整直链"
                                    className="w-full min-w-0 overflow-x-auto whitespace-nowrap rounded border border-slate-200/90 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-700 select-all"
                                  >
                                    {route.streamUrl}
                                  </div>

                                  <div className="w-full min-w-0 flex flex-wrap items-center gap-1 sm:gap-1.5">
                                    {(route.playable || route.source === 'browser-sniff') && (
                                      <button
                                        type="button"
                                        disabled={isActivePlaying}
                                        aria-disabled={isActivePlaying}
                                        title={
                                          isActivePlaying
                                            ? '当前线路正在播放中，切换其他线路或关闭播放器后可重新试播'
                                            : '预览试播当前线路'
                                        }
                                        onClick={() => {
                                          if (isActivePlaying) return;
                                          void handleOpenPreview(pv, route, originalIdx);
                                        }}
                                        className={`inline-flex items-center gap-0.5 sm:gap-1 rounded px-1.5 sm:px-2.5 py-1 text-[10px] sm:text-[11px] font-medium transition-colors whitespace-nowrap ${
                                          isActivePlaying
                                            ? 'border border-emerald-200 bg-emerald-50 text-emerald-700 cursor-not-allowed'
                                            : 'bg-blue-600 text-white hover:bg-blue-700'
                                        }`}
                                      >
                                        {isActivePlaying ? (
                                          <Check className="h-2.5 w-2.5 sm:h-3 sm:w-3 shrink-0" />
                                        ) : (
                                          <Play className="h-2.5 w-2.5 sm:h-3 sm:w-3 shrink-0" />
                                        )}
                                        <span>{isActivePlaying ? '正在播放' : '预览试播'}</span>
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleOpenInAppBrowser(
                                          route.embedUrl || pv.testedDetailUrl || route.streamUrl,
                                          { verifyOnly: true, autoCloseOnStream: true }
                                        )
                                      }
                                      className="inline-flex items-center gap-0.5 sm:gap-1 rounded border border-slate-200 bg-white px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
                                    >
                                      <ExternalLink className="h-2.5 w-2.5 sm:h-3 sm:w-3 shrink-0" />
                                      <span>直开播放页</span>
                                    </button>
                                    <button
                                      type="button"
                                      title="点击复制纯 HTTP 直链；长按选择第三方播放器跳转"
                                      {...makeLongPressHandlers(() =>
                                        openExternalPlayerPicker(originalIdx)
                                      )}
                                      onClick={(e) => {
                                        if (longPressTriggeredRef.current) {
                                          longPressTriggeredRef.current = false;
                                          e.preventDefault();
                                          e.stopPropagation();
                                          return;
                                        }
                                        void handleCopyRouteInfo(route, originalIdx);
                                      }}
                                      className="inline-flex items-center gap-0.5 sm:gap-1 rounded border border-slate-200 bg-white px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium text-slate-700 hover:bg-slate-50 transition-colors select-none [-webkit-touch-callout:none] whitespace-nowrap"
                                    >
                                      {copiedRouteIdx === originalIdx ? (
                                        <Check className="h-2.5 w-2.5 sm:h-3 sm:w-3 shrink-0 text-emerald-600" />
                                      ) : (
                                        <Copy className="h-2.5 w-2.5 sm:h-3 sm:w-3 shrink-0" />
                                      )}
                                      <span>{copiedRouteIdx === originalIdx ? '已复制' : '复制直链'}</span>
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isRouteProbing}
                                      onClick={() => void handleProbeRoutes(pv, route.streamUrl)}
                                      className="inline-flex items-center gap-0.5 sm:gap-1 rounded border border-slate-200 bg-white px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium text-slate-700 hover:bg-blue-50 hover:border-blue-200 hover:text-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap"
                                    >
                                      {isRouteProbing ? (
                                        <Loader2 className="h-2.5 w-2.5 sm:h-3 sm:w-3 animate-spin text-blue-600 shrink-0" />
                                      ) : (
                                        <Zap className="h-2.5 w-2.5 sm:h-3 sm:w-3 text-blue-600 shrink-0" />
                                      )}
                                      <span>测速</span>
                                    </button>
                                    {route.playable && defaultExternalPlayer && (
                                      <button
                                        type="button"
                                        data-testid={`default-external-player-chip-${originalIdx}`}
                                        title="点击直接跳转播放；长按更换默认第三方播放器"
                                        {...makeLongPressHandlers(() =>
                                          openExternalPlayerPicker(originalIdx)
                                        )}
                                        onClick={(e) => {
                                          if (longPressTriggeredRef.current) {
                                            longPressTriggeredRef.current = false;
                                            e.preventDefault();
                                            e.stopPropagation();
                                            return;
                                          }
                                          void handleLaunchExternalPlayer(
                                            pv,
                                            route,
                                            originalIdx,
                                            defaultExternalPlayer
                                          );
                                        }}
                                        className="inline-flex min-w-0 max-w-full items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100 select-none [-webkit-touch-callout:none]"
                                      >
                                        <Play className="h-3 w-3 shrink-0 fill-current" />
                                        <span className="max-w-[116px] truncate">
                                          {defaultExternalPlayer.label}
                                        </span>
                                        <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
                                      </button>
                                    )}
                                  </div>

                                  {route.playable && playerPickerRouteIdx === originalIdx && (
                                    <div
                                      data-testid={`external-player-dropdown-${originalIdx}`}
                                      className="rounded-md border border-blue-200 bg-slate-50/95 p-2 space-y-1.5"
                                    >
                                      <div className="flex items-center justify-between gap-2">
                                        <div className="text-[11px] font-medium text-slate-800">
                                          选择第三方播放器跳转
                                          <span className="ml-1.5 font-normal text-[10px] text-slate-500">
                                            点击立即播放 · 设为默认后可一键直跳
                                          </span>
                                        </div>
                                        <button
                                          type="button"
                                          aria-label="关闭播放器选择"
                                          onClick={() => setPlayerPickerRouteIdx(null)}
                                          className="rounded p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
                                        >
                                          <X className="h-3.5 w-3.5" />
                                        </button>
                                      </div>
                                      {isLoadingExternalPlayers ? (
                                        <div className="flex items-center gap-1.5 py-1 text-[11px] text-slate-500">
                                          <Loader2 className="h-3 w-3 animate-spin" />
                                          正在读取本机播放器应用...
                                        </div>
                                      ) : (
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
                                          {availableExternalPlayers.map((player) => {
                                            const isDefault =
                                              defaultExternalPlayer?.packageName ===
                                              player.packageName;
                                            return (
                                              <div
                                                key={player.packageName}
                                                className={`flex items-center justify-between gap-1.5 rounded border px-2 py-1 text-[11px] ${
                                                  isDefault
                                                    ? 'border-emerald-300 bg-emerald-50/80'
                                                    : 'border-slate-200 bg-white hover:border-blue-300'
                                                }`}
                                              >
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    void handleLaunchExternalPlayer(
                                                      pv,
                                                      route,
                                                      originalIdx,
                                                      player
                                                    )
                                                  }
                                                  className="min-w-0 flex-1 flex items-center gap-1.5 text-left font-medium text-slate-800 hover:text-blue-700"
                                                >
                                                  <Play className="h-3 w-3 shrink-0 text-blue-600" />
                                                  <span className="truncate">{player.label}</span>
                                                  {player.installed && !player.isChooser && (
                                                    <span className="shrink-0 rounded bg-slate-100 px-1 py-0.2 text-[9px] text-slate-500">
                                                      已装
                                                    </span>
                                                  )}
                                                </button>
                                                {isDefault ? (
                                                  <button
                                                    type="button"
                                                    onClick={() =>
                                                      handleClearDefaultExternalPlayer(originalIdx)
                                                    }
                                                    className="shrink-0 rounded border border-emerald-300 bg-white px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-100"
                                                  >
                                                    默认中·取消
                                                  </button>
                                                ) : (
                                                  <button
                                                    type="button"
                                                    onClick={() =>
                                                      handleSetDefaultExternalPlayer(
                                                        player,
                                                        originalIdx
                                                      )
                                                    }
                                                    className="shrink-0 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] text-slate-600 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
                                                  >
                                                    设为默认
                                                  </button>
                                                )}
                                              </div>
                                            );
                                          })}
                                        </div>
                                      )}
                                    </div>
                                  )}

                                  {playerActionNotice?.routeIdx === originalIdx && (
                                    <div className="text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200/80 rounded px-2 py-1">
                                      {playerActionNotice.text}
                                    </div>
                                  )}

                                  <div className="min-w-0 flex flex-wrap items-center gap-2 text-[10px] text-slate-400 break-all">
                                    <span>链路：{route.decryptionChain.join(' → ')}</span>
                                    {route.capturedKeys?.pt && (
                                      <span>pt={route.capturedKeys.pt.slice(0, 10)}…</span>
                                    )}
                                    {route.capturedKeys?.pk && (
                                      <span>pk={route.capturedKeys.pk.slice(0, 10)}…</span>
                                    )}
                                    {route.capturedKeys?.hlsKeyMethod && (
                                      <span>KEY={route.capturedKeys.hlsKeyMethod}</span>
                                    )}
                                  </div>

                                  {selectedSite &&
                                    route.playable &&
                                    (route.streamType === 'hls' || route.streamType === 'mp4') && (() => {
                                      const sKey = buildSliceKey(
                                        selectedSite.id,
                                        pv.testedDetailUrl || '',
                                        route.streamUrl
                                      );
                                      const sEntry = sliceStore[sKey];
                                      const sActive = sliceActiveKey === sKey;
                                      const rEntry = previewReelStore[sKey];
                                      const rActive = previewReelActiveKey === sKey;
                                      const sbSrc =
                                        Boolean(getNativeHttpClient()) && route.streamType === 'hls'
                                          ? route.streamUrl
                                          : buildMediaProxyUrl(route.streamUrl, mediaProxyToken, originalIdx);
                                      const routeHeaders = {
                                        ...(route.capturedHeaders || {}),
                                        ...resolveBestBrowserStreamHeaders(
                                          {
                                            url: route.streamUrl,
                                            referer: route.capturedHeaders?.referer,
                                            origin: route.capturedHeaders?.origin,
                                          },
                                          pv.testedDetailUrl || route.embedUrl || selectedSite.mainUrl || '',
                                          route.capturedHeaders?.userAgent
                                        ),
                                      };
                                      return (
                                        <>
                                          <VideoSliceStrip
                                            slices={sEntry?.items || []}
                                            isCapturing={sActive}
                                            progress={sActive ? sliceProgress : null}
                                            error={sEntry?.error}
                                            durationSeconds={sEntry?.durationSeconds ?? route.durationSeconds}
                                            onCaptureMore={(count, range, mode) => {
                                              autoStartedSliceKeysRef.current.add(sKey);
                                              void startSliceCapture(
                                                selectedSite,
                                                pv,
                                                route,
                                                originalIdx,
                                                count,
                                                range,
                                                mode
                                              );
                                            }}
                                            onStop={handleStopSlices}
                                            onClear={() => handleClearSlices(sKey)}
                                            onOpenLightbox={(idx) =>
                                              setSliceLightbox({
                                                key: sKey,
                                                index: idx,
                                                title: `${pv.testedTitle || selectedSite.name || '影片'} · ${route.serverLabel}`,
                                                pv,
                                                route,
                                                originalIdx,
                                              })
                                            }
                                          />
                                          <VideoPreviewReel
                                            streamSrc={sbSrc}
                                            streamType={route.streamType}
                                            requestHeaders={routeHeaders}
                                            useProxy={isSiteProxyEnabled(selectedSite)}
                                            reel={rEntry?.reel || null}
                                            isGenerating={rActive}
                                            progress={rActive ? previewReelProgress : null}
                                            error={rEntry?.error}
                                            title={`${pv.testedTitle || selectedSite.name || '影片'} · ${route.serverLabel}`}
                                            onGenerate={(mode, targetSec) => {
                                              void startPreviewReelGeneration(
                                                selectedSite,
                                                pv,
                                                route,
                                                originalIdx,
                                                mode,
                                                targetSec
                                              );
                                            }}
                                            onStop={handleStopPreviewReel}
                                            onClear={() => handleClearPreviewReel(sKey)}
                                            onJumpToTime={(sec) => {
                                              void handleOpenPreview(pv, route, originalIdx, sec);
                                            }}
                                          />
                                        </>
                                      );
                                    })()}
                                </div>

                                {hiddenAdRouteCount > 0 && (
                                  <div className="text-[10px] text-amber-700 bg-amber-50/80 border border-amber-200/80 rounded px-2 py-1">
                                    已自动过滤 {hiddenAdRouteCount} 条疑似广告/直播短窗/短片线路
                                  </div>
                                )}
                              </div>
                            );
                          })() : hiddenAdRouteCount > 0 ? (
                            <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
                              已自动剔除 {hiddenAdRouteCount} 条疑似广告/直播短窗/短片/预览线路。可直接点击上方「内置浏览器打开并自动抓流」播放正片后自动回填，或尝试「后台模拟点击重抓」。
                            </div>
                          ) : null}

                          {playbackVerifyLogs.length > 0 && (
                            <div className="pt-2 border-t border-slate-100 space-y-2">
                              <button
                                type="button"
                                onClick={() => setShowPlaybackLogs((v) => !v)}
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 transition-colors"
                              >
                                {showPlaybackLogs ? (
                                  <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                                ) : (
                                  <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                                )}
                                <span>
                                  {showPlaybackLogs
                                    ? '收起实测解密与抓流日志'
                                    : `查看实测解密与抓流日志 (${playbackVerifyLogs.length})`}
                                </span>
                              </button>
                              {showPlaybackLogs && (
                                <DebugLogConsole
                                  logs={playbackVerifyLogs}
                                  title="实测解密与抓流日志"
                                  compactMaxHeightClass="max-h-56"
                                  autoScroll
                                  exportMeta={{
                                    siteName: selectedSite.name,
                                    siteUrl:
                                      selectedSite.playbackVerification?.testedDetailUrl ||
                                      selectedSite.homePageUrl ||
                                      selectedSite.mainUrl,
                                    extraNotes: [
                                      `实测状态: ${selectedSite.playbackVerification?.status || 'unknown'}`,
                                      `可播线路: ${selectedSite.playbackVerification?.playableCount ?? 0} / ${selectedSite.playbackVerification?.totalRoutesTested ?? 0}`,
                                    ],
                                  }}
                                />
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {previewRoute && (
                      <PlaybackPreviewPlayer
                        src={previewRoute.src}
                        rawUrl={previewRoute.rawUrl}
                        streamType={previewRoute.streamType}
                        title={previewRoute.title}
                        requestHeaders={previewRoute.requestHeaders}
                        embedUrl={previewRoute.embedUrl}
                        pageUrl={previewRoute.pageUrl}
                        useProxy={isSiteProxyEnabled(selectedSite)}
                        globalProxyEnabled={globalProxyEnabled}
                        initialSeekSeconds={previewRoute.initialSeekSeconds}
                        onPlaybackReady={({ durationSeconds, videoWidth, videoHeight }) => {
                          setInlinePreviewReadyUrl(previewRoute.rawUrl);
                          if (!previewRoute.historyId || !onUpdateWatchProgress) return;
                          onUpdateWatchProgress(previewRoute.historyId, 0, durationSeconds, {
                            resolutionLabel:
                              videoWidth && videoHeight ? `${videoWidth}×${videoHeight}` : undefined,
                          });
                        }}
                        onPlaybackError={() => {
                          setInlinePreviewReadyUrl((prev) =>
                            prev === previewRoute.rawUrl ? null : prev
                          );
                        }}
                        onPlaybackProgress={({
                          currentTimeSeconds,
                          durationSeconds,
                          videoWidth,
                          videoHeight,
                        }) => {
                          if (!previewRoute.historyId || !onUpdateWatchProgress) return;
                          onUpdateWatchProgress(
                            previewRoute.historyId,
                            currentTimeSeconds,
                            durationSeconds,
                            {
                              resolutionLabel:
                                videoWidth && videoHeight
                                  ? `${videoWidth}×${videoHeight}`
                                  : undefined,
                            }
                          );
                        }}
                        onOpenEmbed={() => {
                          const targetPage =
                            previewRoute.embedUrl &&
                            !/\.(?:m3u8|mp4|mpd)(?:[?#]|$)/i.test(previewRoute.embedUrl)
                              ? previewRoute.embedUrl
                              : previewRoute.pageUrl || previewRoute.rawUrl;
                          void handleOpenInAppBrowser(targetPage, {
                            verifyOnly: true,
                            autoCloseOnStream: false,
                          });
                        }}
                        onClose={() => {
                          setInlinePreviewReadyUrl(null);
                          setPreviewRoute(null);
                        }}
                      />
                    )}
                  </div>
                </div>
              </div>

              {/* Auto-detected Categories Section (Collapsible on mobile) */}
              <div className="rounded-xl border border-slate-200/90 bg-white overflow-hidden">
                <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setShowCategories((v) => !v)}
                    aria-expanded={showCategories}
                    className="flex-1 min-w-0 flex items-center gap-1.5 text-left"
                  >
                    {showCategories ? (
                      <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
                    )}
                    <h3 className="text-sm font-semibold text-slate-900 truncate">
                      分类栏目 ({selectedSite.categories.length})
                    </h3>
                  </button>
                  <button
                    type="button"
                    data-testid="proofread-categories-btn"
                    onClick={() => {
                      const result = proofreadCategories(selectedSite.categories, {
                        name: selectedSite.name,
                        mainUrl: selectedSite.mainUrl,
                      });
                      const nextTvTypes = Array.from(
                        new Set(
                          result.categories
                            .map((c) => c.tvType)
                            .filter((t) => t !== 'Others')
                        )
                      );
                      onUpdateSite(selectedSite.id, (s) => ({
                        ...s,
                        categories: result.categories,
                        tvTypes: nextTvTypes.length > 0 ? nextTvTypes : s.tvTypes,
                      }));
                      setShowCategories(true);
                      setProofreadNote(
                        result.removedCount > 0
                          ? `已除错校对：自动剔除 ${result.removedCount} 个非分类/重复项（如观看历史、下载、网站名等），保留 ${result.categories.length} 个有效分类。`
                          : `校对完成：当前 ${result.categories.length} 个分类均为有效栏目，未发现明显干扰项。`
                      );
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>除错校对</span>
                  </button>
                </div>

                {showCategories && (
                  <div className="px-3.5 pb-3.5 pt-2.5 border-t border-slate-100 space-y-2.5">
                    <p className="text-[11px] text-slate-500 leading-relaxed">
                      五层扫描主导航、子菜单、分区标题与内嵌 JSON（最多 40 个），自动过滤干扰词与站名
                    </p>
                    {proofreadNote && (
                      <p className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md px-2.5 py-1.5">
                        {proofreadNote}
                      </p>
                    )}

                    <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 overflow-hidden bg-white max-h-60 overflow-y-auto">
                      {selectedSite.categories.map((cat, idx) => (
                        <div
                          key={`${cat.path}-${idx}`}
                          className="flex items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-slate-50/70"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium text-slate-900 truncate">{cat.name}</span>
                              <span className="text-slate-300 shrink-0">·</span>
                              <span className="text-slate-500 shrink-0 text-[11px]">{cat.tvType}</span>
                            </div>
                            <div className="font-mono text-[11px] text-slate-400 truncate mt-0.5">
                              {cat.path}
                            </div>
                          </div>
                          <button
                            type="button"
                            aria-label={`移除分类 ${cat.name}`}
                            onClick={() =>
                              onUpdateSite(selectedSite.id, (s) => ({
                                ...s,
                                categories: s.categories.filter((_, i) => i !== idx),
                              }))
                            }
                            className="text-slate-400 hover:text-red-600 p-1 rounded shrink-0"
                          >
                            <X className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>

                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={newCatName}
                        onChange={(e) => setNewCatName(e.target.value)}
                        placeholder="分类名（如 国产剧、美剧）"
                        aria-label="新增分类名称"
                        className="sm:w-48 rounded-md border border-slate-300 px-2.5 py-2 sm:py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                      <input
                        type="text"
                        value={newCatPath}
                        onChange={(e) => setNewCatPath(e.target.value)}
                        placeholder="路径（如 /vodtype/13.html）"
                        aria-label="新增分类路径"
                        className="flex-1 min-w-0 rounded-md border border-slate-300 px-2.5 py-2 sm:py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={!newCatName.trim() || !newCatPath.trim()}
                        onClick={() => {
                          const name = newCatName.trim();
                          const rawPath = newCatPath.trim();
                          if (!name || !rawPath) return;
                          const path = rawPath.startsWith('http') || rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
                          const tvType = classifyTvType(name, path);
                          onUpdateSite(selectedSite.id, (s) => ({
                            ...s,
                            categories: [...s.categories, { name, path, tvType }],
                            tvTypes:
                              tvType !== 'Others' && !s.tvTypes.includes(tvType)
                                ? [...s.tvTypes, tvType]
                                : s.tvTypes,
                          }));
                          setNewCatName('');
                          setNewCatPath('');
                        }}
                        className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:py-1.5 rounded-md border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0"
                      >
                        <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>添加分类</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Sample Extracted Items Verification (Cards on mobile, Table on desktop) */}
              {(() => {
                const cleanSampleItems: typeof selectedSite.sampleItems = [];
                const filteredSampleItems: typeof selectedSite.sampleItems = [];
                for (const item of selectedSite.sampleItems) {
                  const title = (item.title || '').trim();
                  const isNoise =
                    !title ||
                    isUiOrAccountNoiseTitle(title) ||
                    isAdOrNoiseTitle(title) ||
                    isNonVideoCardUrl(item.url || '');
                  if (isNoise) {
                    filteredSampleItems.push(item);
                  } else {
                    cleanSampleItems.push(item);
                  }
                }
                const filteredNoiseCount = filteredSampleItems.length;
                const detailPrefixes = new Set<string>();
                for (const item of cleanSampleItems) {
                  try {
                    const segs = new URL(item.url).pathname.split('/').filter(Boolean);
                    if (segs.length >= 2) {
                      detailPrefixes.add(`/${segs.slice(0, -1).join('/')}`);
                    } else if (segs.length === 1) {
                      detailPrefixes.add('/');
                    }
                  } catch {
                    // ignore malformed URL
                  }
                }
                const hasMixedDetailPrefixes = detailPrefixes.size > 1;

                return (
                  <div className="pt-2 border-t border-slate-100 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">
                          实时抓取样本校验 ({cleanSampleItems.length} 条)
                        </h3>
                        {filteredNoiseCount > 0 && (
                          <button
                            type="button"
                            onClick={() => setShowFilteredSamples((v) => !v)}
                            className="inline-flex items-center gap-1 text-[11px] text-slate-600 bg-slate-100 hover:bg-slate-200/80 border border-slate-200/80 px-2 py-0.5 rounded-md transition-colors"
                          >
                            <span>已过滤 {filteredNoiseCount} 条无关项</span>
                            <ChevronDown
                              className={`w-3 h-3 transition-transform ${showFilteredSamples ? 'rotate-180' : ''}`}
                              aria-hidden="true"
                            />
                          </button>
                        )}
                      </div>
                      {hasMixedDetailPrefixes && (
                        <span className="text-[11px] text-sky-700 bg-sky-50 border border-sky-200/80 px-2 py-0.5 rounded-md">
                          检测到多级动态路径，将保留每条真实链接
                        </span>
                      )}
                    </div>

                    {showFilteredSamples && filteredNoiseCount > 0 && (
                      <div className="rounded-lg border border-slate-200/80 bg-slate-50/80 px-3 py-2 text-[11px] text-slate-600 space-y-1.5">
                        <div className="font-medium text-slate-500">
                          以下条目已被自动黑名单过滤（不参与测播与关键词提取）：
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {filteredSampleItems.map((item, idx) => (
                            <span
                              key={`filtered-${item.url}-${idx}`}
                              title={item.url}
                              className="inline-flex items-center max-w-[220px] truncate rounded bg-white border border-slate-200 px-1.5 py-0.5 text-[11px] text-slate-500 line-through decoration-slate-300"
                            >
                              {item.title || item.url}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {cleanSampleItems.length === 0 ? (
                      <p className="text-xs text-slate-500 py-3">
                        暂无有效视频样本条目，建议检查站点是否需要手动调整 listItem 选择器。
                      </p>
                    ) : (
                      <>
                        {/* Mobile stacked cards */}
                        <div className="sm:hidden border border-slate-200 rounded-xl divide-y divide-slate-100 bg-white overflow-hidden">
                          {cleanSampleItems.map((item, idx) => (
                            <div key={`${item.url}-${idx}`} className="p-3 flex items-center justify-between gap-2.5">
                              <div className="min-w-0 flex-1">
                                <div className="text-xs font-semibold text-slate-900 line-clamp-2 leading-snug">
                                  {item.title}
                                </div>
                                <div className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-500 min-w-0">
                                  {item.badge && (
                                    <span className="shrink-0 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                                      {item.badge}
                                    </span>
                                  )}
                                  <a
                                    href={item.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-0.5 font-mono truncate hover:text-blue-600"
                                  >
                                    <span className="truncate">
                                      {item.url.replace(selectedSite.mainUrl, '') || '/'}
                                    </span>
                                    <ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
                                  </a>
                                </div>
                              </div>
                              <button
                                type="button"
                                disabled={
                                  selectedSite
                                    ? getVideoTaskState(selectedSite.id, item.url).status !== 'idle'
                                    : false
                                }
                                onClick={() =>
                                  void handleVerifyPlayback({
                                    detailUrl: item.url,
                                    query: item.title,
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-md bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100 disabled:opacity-60 shrink-0"
                              >
                                {selectedSite &&
                                getVideoTaskState(selectedSite.id, item.url).status === 'running' ? (
                                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                                ) : (
                                  <Play className="w-3 h-3" aria-hidden="true" />
                                )}
                                <span>
                                  {selectedSite &&
                                  getVideoTaskState(selectedSite.id, item.url).status === 'running'
                                    ? '解析中'
                                    : selectedSite &&
                                        getVideoTaskState(selectedSite.id, item.url).status === 'queued'
                                      ? `排队`
                                      : '测播'}
                                </span>
                              </button>
                            </div>
                          ))}
                        </div>

                        {/* Desktop table */}
                        <div className="hidden sm:block border border-slate-200 rounded-lg overflow-hidden">
                          <table className="w-full text-left border-collapse">
                            <thead>
                              <tr className="bg-slate-50 border-b border-slate-200 text-xs text-slate-600">
                                <th className="py-2 px-3 font-medium">片名</th>
                                <th className="py-2 px-3 font-medium">标注</th>
                                <th className="py-2 px-3 font-medium text-right">详情路径</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 text-xs">
                              {cleanSampleItems.map((item, idx) => (
                                <tr key={`${item.url}-${idx}`} className="hover:bg-slate-50/70">
                                  <td className="py-2 px-3 font-medium text-slate-900">{item.title}</td>
                                  <td className="py-2 px-3 text-slate-500">{item.badge || '—'}</td>
                                  <td className="py-2 px-3 text-right font-mono text-slate-500">
                                    <div className="inline-flex items-center justify-end gap-2">
                                      <button
                                        type="button"
                                        disabled={
                                          selectedSite
                                            ? getVideoTaskState(selectedSite.id, item.url).status !== 'idle'
                                            : false
                                        }
                                        onClick={() =>
                                          void handleVerifyPlayback({
                                            detailUrl: item.url,
                                            query: item.title,
                                          })
                                        }
                                        className="inline-flex items-center gap-1 rounded bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 font-sans text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 disabled:opacity-60"
                                      >
                                        {selectedSite &&
                                        getVideoTaskState(selectedSite.id, item.url).status === 'running' ? (
                                          <Loader2 className="w-2.5 h-2.5 animate-spin" aria-hidden="true" />
                                        ) : (
                                          <Play className="w-2.5 h-2.5" aria-hidden="true" />
                                        )}
                                        {selectedSite &&
                                        getVideoTaskState(selectedSite.id, item.url).status === 'running'
                                          ? '解析中'
                                          : '测播'}
                                      </button>
                                      <a
                                        href={item.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-1 hover:text-blue-600 max-w-[200px] truncate align-bottom"
                                      >
                                        <span className="truncate">
                                          {item.url.replace(selectedSite.mainUrl, '') || '/'}
                                        </span>
                                        <ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
                                      </a>
                                    </div>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </>
                    )}
                  </div>
                );
              })()}
              </div>
            </section>
          )}
        </div>
      )}

      {browserUrl && (
        <InAppBrowser
          initialUrl={browserUrl}
          customCookie={customCookie}
          customReferer={customReferer}
          customUserAgent={customUserAgent}
          useProxy={(() => {
            const matched = findExistingSiteByRootDomain(browserUrl);
            return matched ? isSiteProxyEnabled(matched) : isSiteProxyEnabled(selectedSite);
          })()}
          verifyOnly={browserVerifyOnly}
          onClose={() => {
            pendingAutoBrowserCbRef.current = null;
            setBrowserUrl(null);
            setBrowserVerifyOnly(false);
          }}
          onVerifyDone={() => {
            pendingAutoBrowserCbRef.current = null;
            setBrowserUrl(null);
            setBrowserVerifyOnly(false);
            setSessionNowTick(Date.now());
          }}
          onFillSource={(capture) => {
            const cb = pendingAutoBrowserCbRef.current;
            if (cb) {
              pendingAutoBrowserCbRef.current = null;
              setBrowserUrl(null);
              setBrowserVerifyOnly(false);
              cb(capture);
              return;
            }
            if (browserVerifyOnly) return;
            handleApplyBrowserFill(capture);
          }}
          onExtractNow={(capture) => {
            const cb = pendingAutoBrowserCbRef.current;
            if (cb) {
              pendingAutoBrowserCbRef.current = null;
              setBrowserUrl(null);
              setBrowserVerifyOnly(false);
              cb(capture);
              return;
            }
            if (browserVerifyOnly) return;
            handleApplyBrowserExtract(capture);
          }}
        />
      )}
      {sliceLightbox && (sliceStore[sliceLightbox.key]?.items.length || 0) > 0 && (
        <SliceLightboxModal
          slices={sliceStore[sliceLightbox.key].items}
          initialIndex={sliceLightbox.index}
          title={sliceLightbox.title}
          onClose={() => setSliceLightbox(null)}
          onJumpToTime={(sec) => {
            const { pv, route, originalIdx } = sliceLightbox;
            setSliceLightbox(null);
            void handleOpenPreview(pv, route, originalIdx, sec);
          }}
        />
      )}
    </div>
  );
}

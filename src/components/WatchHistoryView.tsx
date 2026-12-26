import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Film,
  Grid2x2,
  History,
  LayoutList,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import {
  collectHistorySites,
  collectHistoryTags,
  DEFAULT_HISTORY_PRESET_TAGS,
  extractPosterUrlFromHtml,
  filterWatchHistory,
  formatHistoryTime,
  formatRelativeWatchTime,
  getResumeTargetPageUrl,
  getTagColorToken,
  loadTagColorMap,
  loadWatchHistoryLayout,
  normalizeTagKey,
  normalizeTagName,
  resolveTagColorIndex,
  saveTagColorMap,
  saveWatchHistoryLayout,
  type WatchHistoryFilter,
  type WatchHistoryItem,
  type WatchHistoryLayout,
  type WatchHistoryTagMatchMode,
} from '../lib/watchHistory';
import {
  bindCachedPosterFromUrlSync,
  deleteCachedPoster,
  fetchPosterDataUrl,
  getCachedPoster,
  getCachedPosterSync,
  setCachedPoster,
  subscribePosterCache,
} from '../lib/posterCache';
import {
  fetchNativePageHtml,
  getEphemeralHostSession,
  getHostSessionRevision,
  getNormalizedHost,
  isNativePageHtmlAvailable,
  proxyAwareFetch,
  subscribeHostSessionChange,
} from '../lib/nativeBrowser';
import { SmartPosterImage } from './SmartPosterImage';

export interface WatchHistoryResumeStatus {
  itemId: string;
  phase: 'sniffing' | 'verifying' | 'opening' | 'error';
  message: string;
}

interface WatchHistoryViewProps {
  items: WatchHistoryItem[];
  globalProxyEnabled?: boolean;
  activePlayingId?: string | null;
  activeInlineSlotId?: string | null;
  activeInlineSlotHeight?: number | null;
  onRegisterInlineSlot?: (itemId: string, el: HTMLDivElement | null) => void;
  resumeStatus?: WatchHistoryResumeStatus | null;
  posterSyncVersionByHost?: Record<string, number>;
  onResumePlay: (
    item: WatchHistoryItem,
    options?: { fromStart?: boolean; forceRefresh?: boolean }
  ) => void;
  onOpenInWorkbench: (item: WatchHistoryItem) => void;
  onOpenInBrowser: (url: string, useProxy?: boolean) => void;
  onPosterResolved?: (id: string, posterUrl: string) => void;
  onUpdateTags?: (id: string, tags: string[]) => void;
  onExportHistory?: () => void;
  onDeleteItem: (id: string) => void;
  onClearAll: () => void;
  onGoToExtractor: () => void;
  companionMode?: boolean;
  excludeItemId?: string | null;
}

const FILTER_OPTIONS: { id: WatchHistoryFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'in_progress', label: '未看完' },
  { id: 'completed', label: '已看完' },
];

// Track in-flight poster fetch promises & last failed sync stamp so scrolling never spams requests,
// while unmount/remount or new cookie/verification/search-catalog events never strand a cover.
const inFlightPosterPromises = new Map<string, Promise<void>>();
const lastFailedSyncKeyById = new Map<string, string>();

interface HistoryLazyPosterProps {
  item: WatchHistoryItem;
  syncToken: string;
  className?: string;
  fallbackClassName?: string;
  showLabel?: boolean;
  onPosterResolved?: (id: string, posterUrl: string) => void;
  onResolvedSrc?: (src: string | undefined) => void;
}

/**
 * Streams, validates & persists cover images lazily on viewport entry and auto-heals
 * broken/missing covers whenever matching search catalog entries, site cookies, or
 * background prefetch results arrive.
 */
function HistoryLazyPoster({
  item,
  syncToken,
  className,
  fallbackClassName,
  showLabel = true,
  onPosterResolved,
  onResolvedSrc,
}: HistoryLazyPosterProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [cachedSrc, setCachedSrc] = useState<string | undefined>(() =>
    bindCachedPosterFromUrlSync(item.id, item.posterUrl)
  );
  const [remoteUrl, setRemoteUrl] = useState<string | undefined>(item.posterUrl);
  const [inView, setInView] = useState(false);
  const [isLoadingMeta, setIsLoadingMeta] = useState(false);
  const [smartGiveUp, setSmartGiveUp] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const prevSyncTokenRef = useRef(syncToken);
  const forceHtmlRefreshRef = useRef(false);
  const htmlAutoTriedRef = useRef(false);

  // Subscribe to global posterCache updates so background prefetches or another mounted view
  // immediately hydrate this card without waiting for a remount or re-fetch.
  useEffect(() => {
    return subscribePosterCache((cachedId, dataUrl) => {
      if (cachedId === item.id) {
        setCachedSrc(dataUrl);
        setIsLoadingMeta(false);
        setSmartGiveUp(false);
      }
    });
  }, [item.id]);

  // When host cookies / verification / search catalog update, clear stale failures and retry automatically
  useEffect(() => {
    if (prevSyncTokenRef.current === syncToken) return;
    prevSyncTokenRef.current = syncToken;
    lastFailedSyncKeyById.delete(item.id);
    htmlAutoTriedRef.current = false;
    setSmartGiveUp(false);
    if (!cachedSrc) {
      setRetryNonce((n) => n + 1);
    }
  }, [syncToken, item.id, cachedSrc]);

  useEffect(() => {
    const syncHit = bindCachedPosterFromUrlSync(item.id, item.posterUrl);
    if (syncHit) {
      setCachedSrc(syncHit);
      onResolvedSrc?.(syncHit);
      return;
    }
    let active = true;
    void getCachedPoster(item.id).then((persisted) => {
      if (active && persisted) {
        setCachedSrc(persisted);
        onResolvedSrc?.(persisted);
      }
    });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, item.posterUrl]);

  useEffect(() => {
    if (item.posterUrl && item.posterUrl !== remoteUrl) {
      setRemoteUrl(item.posterUrl);
      setSmartGiveUp(false);
      lastFailedSyncKeyById.delete(item.id);
      const syncHit = bindCachedPosterFromUrlSync(item.id, item.posterUrl);
      if (syncHit) {
        setCachedSrc(syncHit);
      } else {
        setRetryNonce((n) => n + 1);
      }
    }
  }, [item.posterUrl, item.id, remoteUrl]);

  useEffect(() => {
    if (cachedSrc) {
      onResolvedSrc?.(cachedSrc);
    } else if (remoteUrl && item.useProxy === false) {
      onResolvedSrc?.(remoteUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cachedSrc, remoteUrl, item.useProxy]);

  useEffect(() => {
    if (cachedSrc) return;
    const node = containerRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true);
          obs.disconnect();
        }
      },
      { rootMargin: '240px 0px' }
    );
    obs.observe(node);
    return () => obs.disconnect();
  }, [cachedSrc]);

  useEffect(() => {
    if (!inView || cachedSrc) return;
    const syncHit = bindCachedPosterFromUrlSync(item.id, remoteUrl || item.posterUrl);
    if (syncHit) {
      setCachedSrc(syncHit);
      return;
    }

    const attemptKey = `${syncToken}::${remoteUrl || ''}::${retryNonce}`;
    if (lastFailedSyncKeyById.get(item.id) === attemptKey) return;

    let cancelled = false;
    const existingTask = inFlightPosterPromises.get(item.id);
    if (existingTask) {
      setIsLoadingMeta(true);
      void existingTask.finally(() => {
        if (cancelled) return;
        setIsLoadingMeta(false);
        const ready = getCachedPosterSync(item.id);
        if (ready) {
          setCachedSrc(ready);
          setSmartGiveUp(false);
        }
      });
      return () => {
        cancelled = true;
      };
    }

    const siteBase = item.siteUrl || item.detailUrl || item.pageUrl;
    const forceHtmlRefresh = forceHtmlRefreshRef.current;
    forceHtmlRefreshRef.current = false;

    const task = (async () => {
      try {
        // Path 1: Have remote posterUrl — fetch validated image bytes (with Referer + Cookie + Proxy) & persist
        if (!forceHtmlRefresh && remoteUrl && /^https?:\/\//i.test(remoteUrl)) {
          const dataUrl = await fetchPosterDataUrl(remoteUrl, {
            siteUrl: siteBase,
            useProxy: item.useProxy,
          });
          if (dataUrl) {
            await setCachedPoster(item.id, dataUrl, remoteUrl);
            lastFailedSyncKeyById.delete(item.id);
            if (!cancelled) {
              setCachedSrc(dataUrl);
              setSmartGiveUp(false);
            }
            return;
          }
          // Fall through to refresh detail page HTML when remote posterUrl failed or expired
        }

        // Path 2: Missing or expired poster — fetch detail HTML reusing ephemeral site cookies to recover cover
        htmlAutoTriedRef.current = true;
        const targetPage = getResumeTargetPageUrl(item);
        if (!targetPage) {
          lastFailedSyncKeyById.set(item.id, attemptKey);
          return;
        }
        if (!cancelled) setIsLoadingMeta(true);

        let html = '';
        const session = getEphemeralHostSession(targetPage);
        if (isNativePageHtmlAvailable()) {
          const res = await fetchNativePageHtml({
            url: targetPage,
            ua: 'mobile',
            cookie: session?.cookies,
            useProxy: item.useProxy !== false,
            timeoutMs: 9500,
          });
          if (res?.html) html = res.html;
        } else {
          const res = await proxyAwareFetch(
            targetPage,
            {
              method: 'GET',
              headers: {
                Accept: 'text/html,application/xhtml+xml',
                ...(session?.cookies ? { Cookie: session.cookies } : {}),
              },
            },
            item.useProxy !== false
          );
          if (res.ok) html = await res.text();
        }

        if (!html) {
          // If forced HTML refresh failed to load HTML, fall back once to retrying remoteUrl directly
          if (forceHtmlRefresh && remoteUrl && /^https?:\/\//i.test(remoteUrl)) {
            const retryDirect = await fetchPosterDataUrl(remoteUrl, {
              siteUrl: siteBase,
              useProxy: item.useProxy,
            });
            if (retryDirect) {
              await setCachedPoster(item.id, retryDirect, remoteUrl);
              lastFailedSyncKeyById.delete(item.id);
              if (!cancelled) {
                setCachedSrc(retryDirect);
                setSmartGiveUp(false);
              }
              return;
            }
          }
          lastFailedSyncKeyById.set(item.id, attemptKey);
          return;
        }
        const extracted = extractPosterUrlFromHtml(html, targetPage);
        if (!extracted) {
          lastFailedSyncKeyById.set(item.id, attemptKey);
          return;
        }

        if (!cancelled) setRemoteUrl(extracted);
        onPosterResolved?.(item.id, extracted);
        const persisted = await fetchPosterDataUrl(extracted, {
          siteUrl: siteBase || targetPage,
          useProxy: item.useProxy,
        });
        if (persisted) {
          await setCachedPoster(item.id, persisted, extracted);
          lastFailedSyncKeyById.delete(item.id);
          if (!cancelled) {
            setCachedSrc(persisted);
            setSmartGiveUp(false);
          }
        } else {
          lastFailedSyncKeyById.set(item.id, attemptKey);
        }
      } catch {
        lastFailedSyncKeyById.set(item.id, attemptKey);
      } finally {
        inFlightPosterPromises.delete(item.id);
        if (!cancelled) setIsLoadingMeta(false);
      }
    })();

    inFlightPosterPromises.set(item.id, task);
    void task;
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inView, cachedSrc, remoteUrl, item.id, syncToken, retryNonce]);

  function handleManualRetryPoster(e: React.MouseEvent | React.TouchEvent) {
    e.stopPropagation();
    lastFailedSyncKeyById.delete(item.id);
    forceHtmlRefreshRef.current = Boolean(remoteUrl || smartGiveUp);
    htmlAutoTriedRef.current = false;
    setSmartGiveUp(false);
    setInView(true);
    setRetryNonce((n) => n + 1);
  }

  return (
    <div ref={containerRef} className="w-full h-full flex items-center justify-center">
      {cachedSrc ? (
        <img
          src={cachedSrc}
          alt={item.title}
          draggable={false}
          onError={() => {
            // Self-heal immediately if cached bytes ever fail browser decoding
            void deleteCachedPoster(item.id);
            lastFailedSyncKeyById.delete(item.id);
            setCachedSrc(undefined);
            onResolvedSrc?.(undefined);
            setRetryNonce((n) => n + 1);
          }}
          className={className}
        />
      ) : inView && remoteUrl && !smartGiveUp ? (
        <SmartPosterImage
          key={`${remoteUrl}::${syncToken}::${retryNonce}`}
          src={remoteUrl}
          alt={item.title}
          siteUrl={item.siteUrl || item.detailUrl}
          useProxy={item.useProxy}
          className={className}
          fallbackClassName={fallbackClassName}
          showLabel={showLabel}
          onDataUrlResolved={(dataUrl) => {
            void setCachedPoster(item.id, dataUrl, remoteUrl);
            setCachedSrc(dataUrl);
            setSmartGiveUp(false);
          }}
          onGiveUp={() => {
            setSmartGiveUp(true);
            if (!htmlAutoTriedRef.current && getResumeTargetPageUrl(item)) {
              forceHtmlRefreshRef.current = true;
              lastFailedSyncKeyById.delete(item.id);
              setRetryNonce((n) => n + 1);
            }
          }}
        />
      ) : (
        <div className={fallbackClassName}>
          {isLoadingMeta ? (
            <>
              <Loader2 className="h-5 w-5 animate-spin opacity-65" />
              {showLabel && <span className="text-[10px] text-slate-300/80">加载封面中</span>}
            </>
          ) : (
            <>
              <Film className="h-5 w-5 opacity-55" />
              {showLabel && (
                <span className="text-[10px] text-slate-400">
                  {inView ? '封面暂不可用' : '滑入加载'}
                </span>
              )}
              {inView && (
                <button
                  type="button"
                  onClick={handleManualRetryPoster}
                  onTouchStart={(e) => e.stopPropagation()}
                  onTouchEnd={(e) => e.stopPropagation()}
                  className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-white/10 hover:bg-white/20 active:bg-white/25 border border-white/15 px-2.5 py-0.5 text-[10px] font-medium text-slate-200 transition-colors"
                >
                  <RefreshCw className="w-2.5 h-2.5" />
                  <span>重新加载封面</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

function formatDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '-';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatCaptureMethodLabel(method?: string): string {
  if (!method) return '自动捕获';
  if (/browser|sniff/i.test(method)) return '后台静默抓流';
  if (/verify/i.test(method)) return '人机验证捕获';
  if (/static|direct/i.test(method)) return '直链解析';
  return method;
}

function formatHostLabel(url?: string, fallbackName?: string): string {
  if (fallbackName && fallbackName.trim()) return fallbackName.trim();
  if (!url) return '未知站点';
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return url;
  }
}

export function WatchHistoryView({
  items,
  globalProxyEnabled = false,
  activePlayingId = null,
  activeInlineSlotId = null,
  activeInlineSlotHeight = null,
  onRegisterInlineSlot,
  resumeStatus = null,
  posterSyncVersionByHost = {},
  onResumePlay,
  onOpenInWorkbench,
  onOpenInBrowser,
  onPosterResolved,
  onUpdateTags,
  onExportHistory,
  onDeleteItem,
  onClearAll,
  onGoToExtractor,
  companionMode = false,
  excludeItemId = null,
}: WatchHistoryViewProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<WatchHistoryFilter>('all');
  const [siteFilter, setSiteFilter] = useState<string>('all');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [tagMatchMode, setTagMatchMode] = useState<WatchHistoryTagMatchMode>('all');
  const [tagColorMap, setTagColorMap] = useState<Record<string, number>>(() => loadTagColorMap());
  const [customTagDraft, setCustomTagDraft] = useState('');
  const [layout, setLayout] = useState<WatchHistoryLayout>(() => loadWatchHistoryLayout());
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [sheetMounted, setSheetMounted] = useState(false);
  const [sheetVisible, setSheetVisible] = useState(false);
  const [sheetItemSnapshot, setSheetItemSnapshot] = useState<WatchHistoryItem | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [pulseId, setPulseId] = useState<string | null>(null);
  const [hintId, setHintId] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [resolvedBgById, setResolvedBgById] = useState<Record<string, string>>({});
  const [failedBgById, setFailedBgById] = useState<Record<string, string>>({});
  const [sessionRevByHost, setSessionRevByHost] = useState<Record<string, number>>({});

  const lastTapRef = useRef<{ id: string; time: number; x: number; y: number } | null>(null);
  const touchMoveRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const singleTapHintTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);

  // Subscribe to live host cookie / verification events so broken covers heal instantly
  useEffect(() => {
    return subscribeHostSessionChange((host, rev) => {
      setSessionRevByHost((prev) => (prev[host] === rev ? prev : { ...prev, [host]: rev }));
      setFailedBgById((prev) => {
        if (Object.keys(prev).length === 0) return prev;
        return {};
      });
    });
  }, []);

  const getSyncTokenForItem = (item: WatchHistoryItem): string => {
    const siteHost = getNormalizedHost(item.siteUrl || item.detailUrl || item.pageUrl);
    const liveCookieRev = Math.max(
      siteHost ? sessionRevByHost[siteHost] || 0 : 0,
      getHostSessionRevision(siteHost)
    );
    const catalogRev = siteHost ? posterSyncVersionByHost[siteHost] || 0 : 0;
    return `${liveCookieRev}:${catalogRev}`;
  };

  const siteOptions = useMemo(() => collectHistorySites(items), [items]);
  const allTagOptions = useMemo(() => collectHistoryTags(items), [items]);

  // Ensure every existing tag has a persistent deterministic color slot
  useEffect(() => {
    let curMap = tagColorMap;
    let anyChanged = false;
    for (const entry of allTagOptions) {
      const res = resolveTagColorIndex(entry.tag, curMap);
      if (res.changed) {
        curMap = res.updatedMap;
        anyChanged = true;
      }
    }
    if (anyChanged) {
      setTagColorMap(curMap);
      saveTagColorMap(curMap);
    }
  }, [allTagOptions, tagColorMap]);

  // Drop selected tags/site filters gracefully if deleted
  useEffect(() => {
    if (siteFilter !== 'all' && !siteOptions.some((s) => s.key === siteFilter)) {
      setSiteFilter('all');
    }
  }, [siteFilter, siteOptions]);

  useEffect(() => {
    const liveKeys = new Set(allTagOptions.map((t) => t.key));
    setSelectedTags((prev) => {
      const next = prev.filter((k) => liveKeys.has(normalizeTagKey(k)));
      return next.length === prev.length ? prev : next;
    });
  }, [allTagOptions]);

  const filteredItems = useMemo(() => {
    const base = filterWatchHistory(items, query, filter, {
      siteKey: siteFilter,
      selectedTags,
      tagMatchMode,
    });
    if (companionMode && excludeItemId) {
      return base.filter((i) => i.id !== excludeItemId);
    }
    return base;
  }, [items, query, filter, siteFilter, selectedTags, tagMatchMode, companionMode, excludeItemId]);

  const counts = useMemo(
    () => ({
      all: items.length,
      in_progress: items.filter((i) => !i.completed).length,
      completed: items.filter((i) => i.completed).length,
    }),
    [items]
  );

  const quickTagCandidates = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const existing of allTagOptions) {
      if (!seen.has(existing.key)) {
        seen.add(existing.key);
        list.push(existing.tag);
      }
    }
    for (const preset of DEFAULT_HISTORY_PRESET_TAGS) {
      const key = normalizeTagKey(preset);
      if (!seen.has(key)) {
        seen.add(key);
        list.push(preset);
      }
    }
    return list;
  }, [allTagOptions]);

  function ensureTagColor(tagName: string) {
    setTagColorMap((prev) => {
      const res = resolveTagColorIndex(tagName, prev);
      if (res.changed) {
        saveTagColorMap(res.updatedMap);
        return res.updatedMap;
      }
      return prev;
    });
  }

  function handleToggleTagOnItem(item: WatchHistoryItem, rawTag: string) {
    if (!onUpdateTags) return;
    const clean = normalizeTagName(rawTag);
    if (!clean) return;
    const key = normalizeTagKey(clean);
    const current = item.tags || [];
    const exists = current.some((t) => normalizeTagKey(t) === key);
    if (exists) {
      onUpdateTags(
        item.id,
        current.filter((t) => normalizeTagKey(t) !== key)
      );
      return;
    }
    ensureTagColor(clean);
    onUpdateTags(item.id, [...current, clean]);
  }

  function handleAddCustomTag(item: WatchHistoryItem) {
    const clean = normalizeTagName(customTagDraft);
    if (!clean || !onUpdateTags) return;
    const key = normalizeTagKey(clean);
    const current = item.tags || [];
    ensureTagColor(clean);
    if (!current.some((t) => normalizeTagKey(t) === key)) {
      onUpdateTags(item.id, [...current, clean]);
    }
    setCustomTagDraft('');
  }

  function handleToggleFilterTag(tag: string) {
    const key = normalizeTagKey(tag);
    setSelectedTags((prev) =>
      prev.some((t) => normalizeTagKey(t) === key)
        ? prev.filter((t) => normalizeTagKey(t) !== key)
        : [...prev, tag]
    );
  }

  const hasActiveFilters =
    Boolean(query.trim()) || filter !== 'all' || siteFilter !== 'all' || selectedTags.length > 0;

  const expandedItem = useMemo(() => {
    if (!expandedId) return sheetItemSnapshot;
    return items.find((i) => i.id === expandedId) || sheetItemSnapshot;
  }, [expandedId, items, sheetItemSnapshot]);

  useEffect(() => {
    if (expandedId) {
      const found = items.find((i) => i.id === expandedId);
      if (found) setSheetItemSnapshot(found);
      setSheetMounted(true);
      setConfirmDeleteId(null);
      let raf1 = 0;
      let raf2 = 0;
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setSheetVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }

    setSheetVisible(false);
    const timer = window.setTimeout(() => {
      setSheetMounted(false);
      setSheetItemSnapshot(null);
    }, 220);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandedId]);

  useEffect(() => {
    if (!expandedId) return;
    if (!items.some((i) => i.id === expandedId)) {
      setExpandedId(null);
    }
  }, [items, expandedId]);

  useEffect(() => {
    if (!expandedId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setExpandedId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expandedId]);

  useEffect(() => {
    return () => {
      if (singleTapHintTimerRef.current !== null) window.clearTimeout(singleTapHintTimerRef.current);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, []);

  function handleChangeLayout(next: WatchHistoryLayout) {
    setLayout(next);
    saveWatchHistoryLayout(next);
  }

  function triggerResumeWithFeedback(item: WatchHistoryItem) {
    if (singleTapHintTimerRef.current !== null) {
      window.clearTimeout(singleTapHintTimerRef.current);
      singleTapHintTimerRef.current = null;
    }
    setHintId(null);
    setPulseId(item.id);
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(() => {
      setPulseId((cur) => (cur === item.id ? null : cur));
    }, 620);
    onResumePlay(item, { fromStart: item.completed });
  }

  function showSingleTapHint(id: string) {
    setHintId(id);
    if (singleTapHintTimerRef.current !== null) window.clearTimeout(singleTapHintTimerRef.current);
    singleTapHintTimerRef.current = window.setTimeout(() => {
      setHintId((cur) => (cur === id ? null : cur));
    }, 1400);
  }

  function handleCoverTouchStart(e: React.TouchEvent) {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    touchMoveRef.current = { x: t.clientX, y: t.clientY, moved: false };
  }

  function handleCoverTouchMove(e: React.TouchEvent) {
    const start = touchMoveRef.current;
    if (!start || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (Math.abs(t.clientX - start.x) > 12 || Math.abs(t.clientY - start.y) > 12) {
      start.moved = true;
    }
  }

  function handleCoverTouchEnd(item: WatchHistoryItem, e: React.TouchEvent) {
    const start = touchMoveRef.current;
    touchMoveRef.current = null;
    if (!start || start.moved) return;
    const now = Date.now();
    const touch = e.changedTouches[0];
    const x = touch ? touch.clientX : start.x;
    const y = touch ? touch.clientY : start.y;
    const prev = lastTapRef.current;
    if (
      prev &&
      prev.id === item.id &&
      now - prev.time <= 320 &&
      Math.hypot(x - prev.x, y - prev.y) <= 28
    ) {
      lastTapRef.current = null;
      e.preventDefault();
      triggerResumeWithFeedback(item);
      return;
    }
    lastTapRef.current = { id: item.id, time: now, x, y };
    showSingleTapHint(item.id);
  }

  async function handleCopy(field: string, value?: string) {
    if (!value) return;
    const ok = await copyTextSafe(value);
    if (ok) {
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((cur) => (cur === field ? null : cur));
      }, 1800);
    }
  }

  return (
    <section aria-label={companionMode ? '其余历史记录' : '自动观看历史'} className="space-y-3">
      {companionMode ? (
        <div className="flex items-center justify-between gap-2 px-1 pt-0.5">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs sm:text-sm font-semibold text-slate-900 truncate">
              其余观看历史
            </span>
            <span className="px-1.5 py-0.5 text-[10px] font-mono tabular-nums rounded-md bg-slate-200/80 text-slate-600 shrink-0">
              {filteredItems.length} 条
            </span>
          </div>
          <div
            role="group"
            aria-label="封面布局切换"
            className="inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5 shrink-0"
          >
            <button
              type="button"
              onClick={() => handleChangeLayout('large')}
              aria-pressed={layout === 'large'}
              title="大图显示"
              className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-md transition-all ${
                layout === 'large'
                  ? 'bg-slate-900 text-white shadow-xs'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <LayoutList className="w-3 h-3" aria-hidden="true" />
              <span>大图</span>
            </button>
            <button
              type="button"
              onClick={() => handleChangeLayout('grid')}
              aria-pressed={layout === 'grid'}
              title="双列显示"
              className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-md transition-all ${
                layout === 'grid'
                  ? 'bg-slate-900 text-white shadow-xs'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <Grid2x2 className="w-3 h-3" aria-hidden="true" />
              <span>双列</span>
            </button>
          </div>
        </div>
      ) : (
      /* Compact Header & Controls */
      <div className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-base sm:text-lg font-bold text-slate-900 tracking-tight">
                观看历史
              </h1>
              <span className="px-1.5 py-0.5 text-[11px] font-mono tabular-nums rounded-md bg-slate-100 text-slate-600">
                {items.length} 条
              </span>
              {counts.in_progress > 0 && (
                <span className="px-1.5 py-0.5 text-[11px] font-medium rounded-md bg-blue-50 text-blue-700">
                  待续播 {counts.in_progress}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-slate-500">
              双击封面续播 · 删记录保留站点 Cookie · 拿到搜索目录或过验证后自动修复封面
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <div
              role="group"
              aria-label="封面布局切换"
              className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5"
            >
              <button
                type="button"
                onClick={() => handleChangeLayout('large')}
                aria-pressed={layout === 'large'}
                title="大图显示"
                className={`inline-flex items-center gap-1 px-2 py-1 text-xs font-medium rounded-md transition-all ${
                  layout === 'large'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <LayoutList className="w-3.5 h-3.5" aria-hidden="true" />
                <span>大图</span>
              </button>
              <button
                type="button"
                onClick={() => handleChangeLayout('grid')}
                aria-pressed={layout === 'grid'}
                title="双列显示"
                className={`inline-flex items-center gap-1 px-2 py-1 text-xs font-medium rounded-md transition-all ${
                  layout === 'grid'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <Grid2x2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>双列</span>
              </button>
            </div>

            {items.length > 0 && onExportHistory && (
              <button
                type="button"
                onClick={onExportHistory}
                title="导出轻量化历史记录 JSON（不含封面图片、视频文件与 Cookie）"
                className="inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>导出</span>
              </button>
            )}

            {items.length > 0 &&
              (confirmClearAll ? (
                <div className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-1.5 py-1">
                  <button
                    type="button"
                    onClick={() => {
                      onClearAll();
                      setConfirmClearAll(false);
                      setExpandedId(null);
                    }}
                    className="px-2 py-0.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded transition-colors"
                  >
                    确认清空
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearAll(false)}
                    className="px-1.5 py-0.5 text-xs text-slate-600 hover:text-slate-900 rounded"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(true)}
                  title="清空全部观看记录与封面缓存（保留各站点 Cookie）"
                  className="inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-600 hover:text-red-600 hover:border-red-200 hover:bg-red-50 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>清空</span>
                </button>
              ))}
          </div>
        </div>

        {/* Search, Progress, Site Source & Multi-Select Tag Filters */}
        {items.length > 0 && (
          <div className="mt-2.5 pt-2.5 border-t border-slate-100 space-y-2">
            <div className="flex flex-col sm:flex-row sm:items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <Search
                  className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索标题、站点、标签或链接..."
                  className="w-full h-8 pl-8 pr-8 rounded-lg border border-slate-200 bg-slate-50/70 focus:bg-white text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/25 focus:border-blue-500 transition-colors"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    aria-label="清空搜索词"
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 sm:pb-0">
                {FILTER_OPTIONS.map((opt) => {
                  const active = filter === opt.id;
                  const count = counts[opt.id];
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setFilter(opt.id)}
                      className={`inline-flex items-center gap-1 h-8 px-2.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 border transition-colors ${
                        active
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      <span>{opt.label}</span>
                      <span
                        className={`font-mono tabular-nums text-[10px] ${
                          active ? 'text-blue-100' : 'text-slate-400'
                        }`}
                      >
                        {count}
                      </span>
                    </button>
                  );
                })}
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={() => {
                      setQuery('');
                      setFilter('all');
                      setSiteFilter('all');
                      setSelectedTags([]);
                    }}
                    className="h-8 px-2 rounded-lg text-[11px] font-medium text-slate-500 hover:text-slate-900 hover:bg-slate-100 whitespace-nowrap shrink-0 transition-colors"
                  >
                    重置
                  </button>
                )}
              </div>
            </div>

            {/* Site Source Quick Tabs */}
            {siteOptions.length > 0 && (
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                <span className="text-[10px] font-medium text-slate-400 shrink-0 mr-0.5">来源</span>
                <button
                  type="button"
                  onClick={() => setSiteFilter('all')}
                  className={`inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium whitespace-nowrap shrink-0 border transition-colors ${
                    siteFilter === 'all'
                      ? 'border-slate-800 bg-slate-800 text-white'
                      : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  全部站点
                </button>
                {siteOptions.map((site) => {
                  const active = siteFilter === site.key;
                  return (
                    <button
                      key={site.key}
                      type="button"
                      onClick={() => setSiteFilter(active ? 'all' : site.key)}
                      className={`inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium whitespace-nowrap shrink-0 border transition-colors ${
                        active
                          ? 'border-slate-800 bg-slate-800 text-white'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <span className="max-w-[120px] truncate">{site.label}</span>
                      <span
                        className={`font-mono tabular-nums text-[9.5px] ${
                          active ? 'text-slate-300' : 'text-slate-400'
                        }`}
                      >
                        {site.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Multi-select Custom Colored Tag Filters */}
            {allTagOptions.length > 0 && (
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-slate-400 shrink-0 mr-0.5">
                  <Tag className="w-2.5 h-2.5" aria-hidden="true" />
                  标签
                </span>
                {selectedTags.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => setTagMatchMode((m) => (m === 'all' ? 'any' : 'all'))}
                    title="切换多标签筛选规则"
                    className="h-6 px-1.5 rounded-md border border-slate-200 bg-slate-100 text-[10px] font-medium text-slate-700 hover:bg-slate-200 whitespace-nowrap shrink-0 transition-colors"
                  >
                    {tagMatchMode === 'all' ? '全部匹配' : '任一匹配'}
                  </button>
                )}
                {allTagOptions.map((entry) => {
                  const active = selectedTags.some((t) => normalizeTagKey(t) === entry.key);
                  const token = getTagColorToken(entry.tag, tagColorMap);
                  return (
                    <button
                      key={entry.key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => handleToggleFilterTag(entry.tag)}
                      className={`inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium whitespace-nowrap shrink-0 border transition-all ${
                        active ? token.pillActive : token.pill
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          active ? 'bg-white/90' : token.dot
                        }`}
                      />
                      <span>{entry.tag}</span>
                      <span className={`font-mono tabular-nums text-[9.5px] ${active ? 'text-white/80' : 'opacity-60'}`}>
                        {entry.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
      )}

      {/* Empty State */}
      {items.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl py-16 px-4 text-center">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-slate-100 text-slate-400 flex items-center justify-center mb-3">
            <History className="w-6 h-6" aria-hidden="true" />
          </div>
          <h2 className="text-sm font-semibold text-slate-900">还没有自动观看记录</h2>
          <p className="mt-1 text-xs text-slate-500 max-w-sm mx-auto">
            在提取工坊点击任意影片的「预览试播」开始观看后，封面、观看进度与线路信息会自动保存在这里。
          </p>
          <button
            type="button"
            onClick={onGoToExtractor}
            className="mt-4 inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-700 active:scale-[0.98] transition-all"
          >
            <Play className="w-3.5 h-3.5" aria-hidden="true" />
            <span>前往提取工坊</span>
          </button>
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl py-12 px-4 text-center">
          <Film className="w-7 h-7 mx-auto text-slate-300 mb-2" aria-hidden="true" />
          <p className="text-sm font-medium text-slate-700">没有匹配的观看记录</p>
          <button
            type="button"
            onClick={() => {
              setQuery('');
              setFilter('all');
              setSiteFilter('all');
              setSelectedTags([]);
            }}
            className="mt-3 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            重置筛选
          </button>
        </div>
      ) : (
        <div
          className={
            layout === 'large'
              ? 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5'
              : 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3'
          }
        >
          {filteredItems.map((item) => {
            const isExpanded = expandedId === item.id;
            const isNowPlaying = activePlayingId === item.id;
            const isBusy = resumeStatus?.itemId === item.id && resumeStatus.phase !== 'error';
            const isResumeErr = resumeStatus?.itemId === item.id && resumeStatus.phase === 'error';
            const pct = Math.round(item.progressRatio * 100);
            const hasDuration = item.durationSeconds > 0;
            const progressLabel = item.completed
              ? '已看完'
              : hasDuration
                ? `${formatHistoryTime(item.currentTimeSeconds)} / ${formatHistoryTime(
                    item.durationSeconds
                  )}`
                : item.currentTimeSeconds > 0
                  ? `已看 ${formatHistoryTime(item.currentTimeSeconds)}`
                  : '待观看';
            const hostLabel = formatHostLabel(item.siteUrl || item.detailUrl, item.siteName);
            const showPulse = pulseId === item.id;
            const showHint = hintId === item.id && !isBusy && !showPulse;
            const syncToken = getSyncTokenForItem(item);
            const candidateAmbient =
              resolvedBgById[item.id] ||
              bindCachedPosterFromUrlSync(item.id, item.posterUrl) ||
              (item.useProxy === false ? item.posterUrl : undefined);
            const ambientPoster =
              candidateAmbient && failedBgById[item.id] !== candidateAmbient
                ? candidateAmbient
                : undefined;

            return (
              <article
                key={item.id}
                className={`group bg-white border rounded-xl overflow-hidden transition-shadow flex flex-col ${
                  isExpanded
                    ? 'border-blue-400 ring-2 ring-blue-500/20 shadow-md'
                    : isNowPlaying
                      ? 'border-sky-400 ring-1 ring-sky-400/40 shadow-sm'
                      : 'border-slate-200 hover:shadow-sm'
                }`}
              >
                {/* Play directly inside this card's cover slot when active inline; otherwise show large poster cover */}
                {activeInlineSlotId === item.id ? (
                  <div
                    ref={(el) => onRegisterInlineSlot?.(item.id, el)}
                    data-history-inline-slot={item.id}
                    className={`relative w-full bg-slate-950 ${
                      activeInlineSlotHeight
                        ? ''
                        : layout === 'large'
                          ? 'aspect-[16/10]'
                          : 'aspect-[4/3]'
                    }`}
                    style={activeInlineSlotHeight ? { height: `${activeInlineSlotHeight}px` } : undefined}
                  />
                ) : (
                <div
                  role="button"
                  tabIndex={0}
                  aria-label={`${item.title}，双击继续观看`}
                  onTouchStart={handleCoverTouchStart}
                  onTouchMove={handleCoverTouchMove}
                  onTouchEnd={(e) => handleCoverTouchEnd(item, e)}
                  onDoubleClick={() => triggerResumeWithFeedback(item)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      triggerResumeWithFeedback(item);
                    }
                  }}
                  className={`relative w-full overflow-hidden bg-gradient-to-br from-slate-900 via-slate-950 to-slate-900 select-none cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${
                    layout === 'large' ? 'aspect-[16/10]' : 'aspect-[4/3]'
                  }`}
                >
                  {ambientPoster && (
                    <img
                      src={ambientPoster}
                      alt=""
                      aria-hidden="true"
                      referrerPolicy="no-referrer"
                      onError={() => {
                        setFailedBgById((prev) =>
                          prev[item.id] === ambientPoster
                            ? prev
                            : { ...prev, [item.id]: ambientPoster }
                        );
                      }}
                      className="pointer-events-none absolute inset-0 w-full h-full object-cover scale-110 blur-xl opacity-40"
                    />
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-black/15 pointer-events-none" />

                  <div className="relative z-[1] w-full h-full">
                    <HistoryLazyPoster
                      item={item}
                      syncToken={syncToken}
                      className="block max-w-full max-h-full w-auto h-full object-contain pointer-events-none select-none"
                      fallbackClassName="flex w-full h-full flex-col items-center justify-center gap-1.5 px-3 text-slate-400"
                      onPosterResolved={onPosterResolved}
                      onResolvedSrc={(src) => {
                        setResolvedBgById((prev) => {
                          if (!src) {
                            if (!(item.id in prev)) return prev;
                            const next = { ...prev };
                            delete next[item.id];
                            return next;
                          }
                          return prev[item.id] === src ? prev : { ...prev, [item.id]: src };
                        });
                      }}
                    />
                  </div>

                  {/* Subtle top-left meta & manual colored category badges */}
                  <div className="pointer-events-none absolute top-2 left-2 right-2 z-[2] flex items-center gap-1 flex-wrap">
                    {isNowPlaying && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-500 text-[10px] font-semibold text-white leading-none shadow-xs">
                        <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                        播放中
                      </span>
                    )}
                    {item.episodeLabel && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-900/80 backdrop-blur-xs text-[10px] font-medium text-white leading-none">
                        {item.episodeLabel}
                      </span>
                    )}
                    {globalProxyEnabled && item.useProxy !== false && (
                      <span className="px-1.5 py-0.5 rounded bg-violet-600/85 backdrop-blur-xs text-[10px] font-semibold text-white leading-none">
                        代理
                      </span>
                    )}
                    {item.requiresChallenge && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-400/95 text-[10px] font-semibold text-slate-950 leading-none">
                        需验证
                      </span>
                    )}
                    {(item.tags || []).map((tag) => {
                      const token = getTagColorToken(tag, tagColorMap);
                      return (
                        <span
                          key={normalizeTagKey(tag)}
                          className={`px-1.5 py-0.5 rounded text-[10px] font-semibold leading-none shadow-xs ${token.badge}`}
                        >
                          {tag}
                        </span>
                      );
                    })}
                  </div>

                  {/* Micro watched-time badge tucked cleanly above bottom-right edge */}
                  <div className="pointer-events-none absolute bottom-2 right-2 z-[2] flex items-center gap-1">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums leading-none backdrop-blur-xs ${
                        item.completed
                          ? 'bg-emerald-600/90 text-white font-semibold'
                          : 'bg-black/70 text-white/95'
                      }`}
                    >
                      {progressLabel}
                    </span>
                  </div>

                  {/* Double-tap play ripple feedback */}
                  {showPulse && (
                    <div className="pointer-events-none absolute inset-0 z-[3] flex flex-col items-center justify-center gap-1.5 bg-black/45">
                      <span className="w-12 h-12 rounded-full bg-blue-600/95 text-white shadow-lg flex items-center justify-center">
                        <Play className="w-5 h-5 fill-current ml-0.5" />
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-black/75 text-[11px] font-medium text-white tabular-nums">
                        {item.completed
                          ? '从头重播'
                          : item.currentTimeSeconds > 2
                            ? `从 ${formatHistoryTime(item.currentTimeSeconds)} 继续`
                            : '开始播放'}
                      </span>
                    </div>
                  )}

                  {/* Single-tap non-intrusive double-tap guide */}
                  {showHint && (
                    <div className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 z-[3] flex justify-center">
                      <span className="px-2.5 py-1 rounded-full bg-black/75 text-[11px] font-medium text-white backdrop-blur-xs">
                        双击封面继续观看
                      </span>
                    </div>
                  )}

                  {/* Live auto-verify / silent background sniff status overlay */}
                  {isBusy && resumeStatus && (
                    <div className="absolute inset-0 z-[4] flex flex-col items-center justify-center gap-2 px-3 bg-slate-950/75 backdrop-blur-[2px] text-center">
                      <Loader2 className="w-6 h-6 text-blue-400 animate-spin" />
                      <span className="text-xs font-medium text-white leading-snug">
                        {resumeStatus.message}
                      </span>
                    </div>
                  )}

                  {isResumeErr && resumeStatus && (
                    <div className="absolute inset-x-2 bottom-3 z-[4] px-2 py-1 rounded-md bg-red-600/90 text-[11px] text-white text-center leading-tight">
                      {resumeStatus.message}
                    </div>
                  )}

                  {/* Slim watched-progress bar flush against the bottom edge of the cover */}
                  <div
                    aria-label={`观看进度 ${pct}%`}
                    className="pointer-events-none absolute inset-x-0 bottom-0 z-[5] h-[3.5px] bg-white/25"
                  >
                    <div
                      className={`h-full transition-[width] duration-300 ${
                        item.completed ? 'bg-emerald-400' : 'bg-blue-500'
                      }`}
                      style={{
                        width: `${Math.max(
                          item.currentTimeSeconds > 0 ? 3 : 0,
                          Math.min(100, item.progressRatio * 100)
                        )}%`,
                      }}
                    />
                  </div>
                </div>
                )}

                {/* Simple title row below cover + inline collapse/expand chevron on the right */}
                <div className="px-3 py-2 flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <h2
                      title={item.title}
                      className={`font-semibold text-slate-900 leading-snug truncate ${
                        layout === 'large' ? 'text-sm' : 'text-xs'
                      }`}
                    >
                      {item.title}
                    </h2>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500 min-w-0">
                      <span className="truncate">{hostLabel}</span>
                      <span className="text-slate-300 shrink-0">·</span>
                      <span className="tabular-nums whitespace-nowrap shrink-0">
                        {formatRelativeWatchTime(item.lastWatchedAt)}
                      </span>
                      {pct > 0 && !item.completed && layout === 'large' && (
                        <>
                          <span className="text-slate-300 shrink-0">·</span>
                          <span className="font-mono tabular-nums text-blue-600 font-medium shrink-0">
                            {pct}%
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    aria-label={isExpanded ? '折叠详情卡片' : '展开全部视频信息'}
                    aria-expanded={isExpanded}
                    onClick={() => setExpandedId((cur) => (cur === item.id ? null : item.id))}
                    className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 border transition-all active:scale-95 ${
                      isExpanded
                        ? 'border-blue-300 bg-blue-50 text-blue-700'
                        : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    }`}
                  >
                    <ChevronUp
                      className={`w-4 h-4 transition-transform duration-200 ${
                        isExpanded ? 'rotate-180' : 'rotate-0'
                      }`}
                      aria-hidden="true"
                    />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Redesigned Crisp, Compact, Clean Pull-up Detail Sheet */}
      {sheetMounted && expandedItem && (() => {
        const pct = Math.round(expandedItem.progressRatio * 100);
        const remaining =
          expandedItem.durationSeconds > expandedItem.currentTimeSeconds && !expandedItem.completed
            ? expandedItem.durationSeconds - expandedItem.currentTimeSeconds
            : 0;
        const pageUrl = getResumeTargetPageUrl(expandedItem);
        const siteLabel = formatHostLabel(
          expandedItem.siteUrl || expandedItem.detailUrl,
          expandedItem.siteName
        );
        const lineSummary = [expandedItem.lineName, expandedItem.serverLabel, expandedItem.episodeLabel]
          .filter(Boolean)
          .join(' · ');
        const links: Array<{
          key: string;
          label: string;
          value: string;
          canOpenBrowser?: boolean;
        }> = [];
        if (pageUrl) links.push({ key: 'pageUrl', label: '原页面', value: pageUrl, canOpenBrowser: true });
        if (expandedItem.streamUrl)
          links.push({ key: 'streamUrl', label: '直链', value: expandedItem.streamUrl });
        if (expandedItem.referer)
          links.push({ key: 'referer', label: 'Referer', value: expandedItem.referer });

        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`${expandedItem.title} 详细信息`}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setExpandedId(null);
            }}
            className={`fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 transition-opacity duration-200 ease-out bg-slate-950/50 backdrop-blur-[2px] ${
              sheetVisible ? 'opacity-100' : 'opacity-0'
            }`}
          >
            <div
              className={`w-full sm:max-w-[440px] max-h-[84dvh] flex flex-col bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl shadow-slate-950/25 overflow-hidden will-change-transform transition-[transform,opacity] duration-220 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                sheetVisible
                  ? 'translate-y-0 opacity-100 sm:scale-100'
                  : 'translate-y-full opacity-95 sm:translate-y-4 sm:scale-[0.98]'
              }`}
            >
              {/* Mobile sheet grab handle */}
              <div className="sm:hidden flex justify-center pt-2 pb-0.5 shrink-0" aria-hidden="true">
                <span className="w-9 h-1 rounded-full bg-slate-200" />
              </div>

              {/* 1. Unified Hero Header: Poster + Title + Crisp Meta Tags + Collapse Chevron */}
              <div className="px-4 pt-3 pb-3 flex items-start gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setExpandedId(null);
                    onResumePlay(expandedItem, { fromStart: expandedItem.completed });
                  }}
                  aria-label="继续播放"
                  className="group relative w-[92px] aspect-[16/10] shrink-0 rounded-xl overflow-hidden bg-slate-950 ring-1 ring-slate-200/80 shadow-xs"
                >
                  <HistoryLazyPoster
                    item={expandedItem}
                    syncToken={getSyncTokenForItem(expandedItem)}
                    className="block w-full h-full object-contain"
                    fallbackClassName="flex w-full h-full items-center justify-center text-slate-500 bg-slate-950"
                    showLabel={false}
                    onPosterResolved={onPosterResolved}
                  />
                  <span className="absolute inset-0 flex items-center justify-center bg-black/25 group-hover:bg-black/40 transition-colors">
                    <span className="w-7 h-7 rounded-full bg-white/90 text-slate-900 shadow flex items-center justify-center">
                      <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                    </span>
                  </span>
                  <div className="absolute inset-x-0 bottom-0 h-[2.5px] bg-white/25">
                    <div
                      className={expandedItem.completed ? 'h-full bg-emerald-400' : 'h-full bg-blue-500'}
                      style={{
                        width: `${Math.max(
                          expandedItem.currentTimeSeconds > 0 ? 4 : 0,
                          Math.min(100, expandedItem.progressRatio * 100)
                        )}%`,
                      }}
                    />
                  </div>
                </button>

                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="text-[14px] font-bold text-slate-900 leading-snug line-clamp-2">
                      {expandedItem.title}
                    </h3>
                    <button
                      type="button"
                      aria-label="折叠视频详情卡片"
                      onClick={() => setExpandedId(null)}
                      className="w-7 h-7 -mr-1 -mt-0.5 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center shrink-0 transition-colors"
                    >
                      <ChevronDown className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>

                  <div className="mt-1.5 flex items-center flex-wrap gap-1">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-semibold leading-none ${
                        expandedItem.completed
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-blue-50 text-blue-700'
                      }`}
                    >
                      {expandedItem.completed ? '已看完' : `进度 ${pct}%`}
                    </span>
                    {expandedItem.resolutionLabel && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-mono leading-none">
                        {expandedItem.resolutionLabel}
                      </span>
                    )}
                    {expandedItem.streamType && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-mono uppercase leading-none">
                        {expandedItem.streamType}
                      </span>
                    )}
                    {globalProxyEnabled && expandedItem.useProxy !== false && (
                      <span className="px-1.5 py-0.5 rounded bg-violet-50 text-violet-700 text-[10px] font-semibold leading-none">
                        代理
                      </span>
                    )}
                    {expandedItem.requiresChallenge && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 text-[10px] font-semibold leading-none">
                        需验证
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Scrollable Middle Details */}
              <div className="px-4 pb-3 overflow-y-auto space-y-2.5">
                {/* 2. Slim Unified Progress Track */}
                <div className="space-y-1">
                  <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-[width] duration-300 ${
                        expandedItem.completed ? 'bg-emerald-500' : 'bg-blue-600'
                      }`}
                      style={{
                        width: `${Math.max(
                          expandedItem.currentTimeSeconds > 0 ? 3 : 0,
                          Math.min(100, expandedItem.progressRatio * 100)
                        )}%`,
                      }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500">
                    <span className="text-slate-800 font-semibold">
                      {formatHistoryTime(expandedItem.currentTimeSeconds)}
                    </span>
                    {remaining > 0 && (
                      <span className="font-sans text-[10px] text-slate-400">
                        剩余 {formatHistoryTime(remaining)}
                      </span>
                    )}
                    <span>
                      {expandedItem.durationSeconds > 0
                        ? formatHistoryTime(expandedItem.durationSeconds)
                        : '--:--'}
                    </span>
                  </div>
                </div>

                {/* 3. Manual Colored Category Tag Editor */}
                <div className="rounded-xl bg-slate-50/75 border border-slate-100 px-3 py-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-slate-500">
                      <Tag className="w-3 h-3 text-slate-400" aria-hidden="true" />
                      分类标签
                    </span>
                    <span className="text-[10px] text-slate-400">同名称自动同色 · 显示在封面左上角</span>
                  </div>

                  {/* Attached tags on this item */}
                  {(expandedItem.tags || []).length > 0 && (
                    <div className="flex items-center flex-wrap gap-1.5">
                      {(expandedItem.tags || []).map((tag) => {
                        const token = getTagColorToken(tag, tagColorMap);
                        return (
                          <span
                            key={normalizeTagKey(tag)}
                            className={`inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md text-[11px] font-semibold border ${token.pillActive}`}
                          >
                            <span>{tag}</span>
                            <button
                              type="button"
                              aria-label={`移除标签 ${tag}`}
                              onClick={() => handleToggleTagOnItem(expandedItem, tag)}
                              className="w-3.5 h-3.5 rounded-full inline-flex items-center justify-center hover:bg-black/15 transition-colors"
                            >
                              <X className="w-2.5 h-2.5" />
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  )}

                  {/* Quick-pick presets & previously used custom tags */}
                  <div className="flex items-center flex-wrap gap-1">
                    {quickTagCandidates.map((tag) => {
                      const key = normalizeTagKey(tag);
                      const attached = (expandedItem.tags || []).some(
                        (t) => normalizeTagKey(t) === key
                      );
                      if (attached) return null;
                      const token = getTagColorToken(tag, tagColorMap);
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => handleToggleTagOnItem(expandedItem, tag)}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10.5px] font-medium border transition-colors ${token.pill}`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${token.dot}`} />
                          <span>{tag}</span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Custom tag input */}
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleAddCustomTag(expandedItem);
                    }}
                    className="flex items-center gap-1.5 pt-0.5"
                  >
                    <input
                      type="text"
                      value={customTagDraft}
                      onChange={(e) => setCustomTagDraft(e.target.value)}
                      maxLength={16}
                      placeholder="输入自定义标签名..."
                      className="flex-1 min-w-0 h-7 px-2.5 rounded-lg border border-slate-200 bg-white text-[11px] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/25 focus:border-blue-500"
                    />
                    <button
                      type="submit"
                      disabled={!customTagDraft.trim()}
                      className="inline-flex items-center gap-0.5 h-7 px-2.5 rounded-lg bg-slate-800 text-white text-[11px] font-medium hover:bg-slate-900 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0"
                    >
                      <Plus className="w-3 h-3" aria-hidden="true" />
                      <span>添加</span>
                    </button>
                  </form>
                </div>

                {/* 4. Single Borderless Tonal Meta Panel (no nested box clutter) */}
                <div className="rounded-xl bg-slate-50/90 border border-slate-100 px-3 py-2 grid grid-cols-2 gap-x-4 gap-y-2 text-[11px]">
                  <div className="min-w-0">
                    <div className="text-[10px] text-slate-400">来源站点</div>
                    <div className="font-medium text-slate-800 truncate">{siteLabel}</div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] text-slate-400">解密方式</div>
                    <div className="font-medium text-slate-800 truncate">
                      {formatCaptureMethodLabel(expandedItem.captureMethod)}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] text-slate-400">最近观看</div>
                    <div className="font-mono text-slate-800 tabular-nums truncate">
                      {formatDateTime(expandedItem.lastWatchedAt)}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] text-slate-400">次数 · 网络</div>
                    <div className="font-medium text-slate-800 tabular-nums truncate">
                      {expandedItem.watchCount} 次 ·{' '}
                      {globalProxyEnabled && expandedItem.useProxy !== false ? '代理' : '直连'}
                    </div>
                  </div>
                  {lineSummary && (
                    <div className="col-span-2 pt-1.5 border-t border-slate-200/70 min-w-0 flex items-center justify-between gap-2">
                      <span className="text-[10px] text-slate-400 shrink-0">线路与集数</span>
                      <span className="font-medium text-slate-800 truncate">{lineSummary}</span>
                    </div>
                  )}
                </div>

                {/* 5. Grouped Single-Row Links (compact horizontal scroll + crisp actions) */}
                {links.length > 0 && (
                  <div className="rounded-xl border border-slate-200/80 divide-y divide-slate-100 bg-white overflow-hidden">
                    {links.map((lk) => (
                      <div key={lk.key} className="flex items-center gap-2 px-3 py-2 text-[11px]">
                        <span className="w-11 shrink-0 text-[10px] font-medium text-slate-400">
                          {lk.label}
                        </span>
                        <div className="flex-1 min-w-0 overflow-x-auto whitespace-nowrap font-mono text-slate-700">
                          {lk.value}
                        </div>
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => void handleCopy(lk.key, lk.value)}
                            aria-label={`复制${lk.label}`}
                            title={`复制${lk.label}`}
                            className={`h-6 px-1.5 inline-flex items-center gap-0.5 rounded-md text-[10px] font-medium transition-colors ${
                              copiedField === lk.key
                                ? 'bg-emerald-50 text-emerald-700'
                                : 'text-blue-600 hover:bg-blue-50'
                            }`}
                          >
                            {copiedField === lk.key ? (
                              <Check className="w-3 h-3" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                          </button>
                          {lk.canOpenBrowser && (
                            <button
                              type="button"
                              onClick={() => onOpenInBrowser(lk.value, expandedItem.useProxy)}
                              aria-label="在内置浏览器中打开"
                              title="在内置浏览器中打开"
                              className="h-6 w-6 inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors"
                            >
                              <ExternalLink className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {expandedItem.notes && expandedItem.notes.length > 0 && (
                  <div className="rounded-lg bg-amber-50/80 border border-amber-200/70 px-3 py-1.5 text-[11px] text-amber-900 space-y-0.5">
                    {expandedItem.notes.map((n, idx) => (
                      <div key={idx}>{n}</div>
                    ))}
                  </div>
                )}
              </div>

              {/* 5. Clean Sticky Action Footer */}
              <div className="px-4 pt-2.5 pb-3 border-t border-slate-100 bg-slate-50/50 space-y-2 shrink-0">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setExpandedId(null);
                      onResumePlay(expandedItem, { fromStart: expandedItem.completed });
                    }}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-xl bg-blue-600 text-white text-xs sm:text-sm font-semibold hover:bg-blue-700 active:scale-[0.99] transition-all shadow-xs"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                    <span className="truncate">
                      {expandedItem.completed
                        ? '从头重播'
                        : expandedItem.currentTimeSeconds > 2
                          ? `续播 ${formatHistoryTime(expandedItem.currentTimeSeconds)}`
                          : '立即播放'}
                    </span>
                  </button>

                  {expandedItem.currentTimeSeconds > 2 && !expandedItem.completed && (
                    <button
                      type="button"
                      onClick={() => {
                        setExpandedId(null);
                        onResumePlay(expandedItem, { fromStart: true });
                      }}
                      title="从头播放"
                      className="inline-flex items-center justify-center gap-1 h-9 px-2.5 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs font-medium hover:bg-slate-100 transition-colors shrink-0"
                    >
                      <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>重头</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setExpandedId(null);
                      onResumePlay(expandedItem, { forceRefresh: true });
                    }}
                    title="强制过人机验证并重抓直链"
                    className="inline-flex items-center justify-center gap-1 h-9 px-2.5 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs font-medium hover:bg-slate-100 transition-colors shrink-0"
                  >
                    {expandedItem.requiresChallenge ? (
                      <ShieldCheck className="w-3.5 h-3.5 text-amber-600" aria-hidden="true" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5 text-blue-600" aria-hidden="true" />
                    )}
                    <span>重抓</span>
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <button
                    type="button"
                    onClick={() => {
                      setExpandedId(null);
                      onOpenInWorkbench(expandedItem);
                    }}
                    className="inline-flex items-center gap-1 px-1.5 py-1 font-medium text-slate-600 hover:text-blue-600 rounded-md hover:bg-slate-100 transition-colors"
                  >
                    <ExternalLink className="w-3 h-3" aria-hidden="true" />
                    <span>提取工坊打开</span>
                  </button>

                  {confirmDeleteId === expandedItem.id ? (
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          onDeleteItem(expandedItem.id);
                          setConfirmDeleteId(null);
                          setExpandedId(null);
                        }}
                        className="px-2 py-0.5 text-[11px] font-semibold rounded-md bg-red-600 text-white hover:bg-red-700"
                      >
                        确认删除（留 Cookie）
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="px-1.5 py-0.5 text-[11px] text-slate-500 hover:text-slate-900"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(expandedItem.id)}
                      title="仅删除本条记录与封面缓存，保留同站点 Cookie"
                      className="inline-flex items-center gap-1 px-1.5 py-1 font-medium text-slate-500 hover:text-red-600 rounded-md hover:bg-red-50 transition-colors"
                    >
                      <Trash2 className="w-3 h-3" aria-hidden="true" />
                      <span>删除此条</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </section>
  );
}

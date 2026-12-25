import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronUp,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Film,
  Grid2x2,
  History,
  LayoutList,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  extractPosterUrlFromHtml,
  filterWatchHistory,
  formatHistoryTime,
  formatRelativeWatchTime,
  getResumeTargetPageUrl,
  loadWatchHistoryLayout,
  saveWatchHistoryLayout,
  type WatchHistoryFilter,
  type WatchHistoryItem,
  type WatchHistoryLayout,
} from '../lib/watchHistory';
import {
  blobToDataUrl,
  getCachedPoster,
  getCachedPosterSync,
  setCachedPoster,
} from '../lib/posterCache';
import {
  fetchNativePageHtml,
  getEphemeralHostSession,
  isNativePageHtmlAvailable,
  proxyAwareFetch,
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
  resumeStatus?: WatchHistoryResumeStatus | null;
  onResumePlay: (
    item: WatchHistoryItem,
    options?: { fromStart?: boolean; forceRefresh?: boolean }
  ) => void;
  onOpenInWorkbench: (item: WatchHistoryItem) => void;
  onOpenInBrowser: (url: string, useProxy?: boolean) => void;
  onPosterResolved?: (id: string, posterUrl: string) => void;
  onExportHistory?: () => void;
  onDeleteItem: (id: string) => void;
  onClearAll: () => void;
  onGoToExtractor: () => void;
}

const FILTER_OPTIONS: { id: WatchHistoryFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'in_progress', label: '未看完' },
  { id: 'completed', label: '已看完' },
  { id: 'series', label: '剧集' },
];

// Track in-flight poster fetches across renders so scrolling back/forth never duplicates requests
const inFlightPosterResolutions = new Set<string>();

async function tryPersistPosterBytes(
  id: string,
  posterUrl: string,
  useProxy?: boolean
): Promise<string | null> {
  try {
    const res = await proxyAwareFetch(
      posterUrl,
      { method: 'GET', headers: { Accept: 'image/*,*/*;q=0.8' } },
      useProxy !== false
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    const dataUrl = await blobToDataUrl(blob);
    if (dataUrl) {
      await setCachedPoster(id, dataUrl, posterUrl);
      return dataUrl;
    }
    return null;
  } catch {
    return null;
  }
}

interface HistoryLazyPosterProps {
  item: WatchHistoryItem;
  className?: string;
  fallbackClassName?: string;
  showLabel?: boolean;
  onPosterResolved?: (id: string, posterUrl: string) => void;
  onResolvedSrc?: (src: string | undefined) => void;
}

/**
 * Streams & persists cover images strictly when the card enters the viewport.
 * - Already cached in memory/IndexedDB => instant render, ZERO repeat network fetch.
 * - Missing posterUrl (e.g., restored from image-free export) => silently fetches detail HTML
 *   reusing ephemeral site cookies, extracts og:image/poster, saves URL & persists image bytes.
 */
function HistoryLazyPoster({
  item,
  className,
  fallbackClassName,
  showLabel = true,
  onPosterResolved,
  onResolvedSrc,
}: HistoryLazyPosterProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [cachedSrc, setCachedSrc] = useState<string | undefined>(() =>
    getCachedPosterSync(item.id)
  );
  const [remoteUrl, setRemoteUrl] = useState<string | undefined>(item.posterUrl);
  const [inView, setInView] = useState(false);
  const [isLoadingMeta, setIsLoadingMeta] = useState(false);

  useEffect(() => {
    const syncHit = getCachedPosterSync(item.id);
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
  }, [item.id]);

  useEffect(() => {
    if (item.posterUrl && item.posterUrl !== remoteUrl) {
      setRemoteUrl(item.posterUrl);
    }
  }, [item.posterUrl, remoteUrl]);

  useEffect(() => {
    if (cachedSrc) {
      onResolvedSrc?.(cachedSrc);
      return;
    }
    if (remoteUrl) {
      onResolvedSrc?.(remoteUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cachedSrc, remoteUrl]);

  useEffect(() => {
    // Already persisted — no observer or repeat fetch needed at all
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
      { rootMargin: '180px 0px' }
    );
    obs.observe(node);
    return () => obs.disconnect();
  }, [cachedSrc]);

  useEffect(() => {
    if (!inView || cachedSrc) return;
    if (inFlightPosterResolutions.has(item.id)) return;
    let cancelled = false;

    const run = async () => {
      inFlightPosterResolutions.add(item.id);
      try {
        // Case 1: Already have remote poster URL — persist bytes once into IndexedDB
        if (remoteUrl && /^https?:\/\//i.test(remoteUrl)) {
          const persisted = await tryPersistPosterBytes(item.id, remoteUrl, item.useProxy);
          if (!cancelled && persisted) {
            setCachedSrc(persisted);
          }
          return;
        }

        // Case 2: Exported/restored record without cover image — fetch detail page lazily on scroll
        const targetPage = getResumeTargetPageUrl(item);
        if (!targetPage) return;
        if (!cancelled) setIsLoadingMeta(true);

        let html = '';
        const session = getEphemeralHostSession(targetPage);
        if (isNativePageHtmlAvailable()) {
          const res = await fetchNativePageHtml({
            url: targetPage,
            ua: 'mobile',
            cookie: session?.cookies,
            useProxy: item.useProxy !== false,
            timeoutMs: 9000,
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

        if (cancelled || !html) return;
        const extracted = extractPosterUrlFromHtml(html, targetPage);
        if (!extracted) return;

        setRemoteUrl(extracted);
        onPosterResolved?.(item.id, extracted);
        const persisted = await tryPersistPosterBytes(item.id, extracted, item.useProxy);
        if (!cancelled && persisted) {
          setCachedSrc(persisted);
        }
      } catch {
        // Silent lazy-load failure falls back gracefully to clean placeholder
      } finally {
        inFlightPosterResolutions.delete(item.id);
        if (!cancelled) setIsLoadingMeta(false);
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inView, cachedSrc, remoteUrl, item.id]);

  return (
    <div ref={containerRef} className="w-full h-full flex items-center justify-center">
      {cachedSrc ? (
        <img
          src={cachedSrc}
          alt={item.title}
          draggable={false}
          className={className}
        />
      ) : inView && remoteUrl ? (
        <SmartPosterImage
          src={remoteUrl}
          alt={item.title}
          siteUrl={item.siteUrl || item.detailUrl}
          useProxy={item.useProxy}
          className={className}
          fallbackClassName={fallbackClassName}
          showLabel={showLabel}
        />
      ) : (
        <div className={fallbackClassName}>
          {isLoadingMeta ? (
            <>
              <Loader2 className="h-5 w-5 animate-spin opacity-60" />
              {showLabel && <span className="text-[10px]">加载封面中</span>}
            </>
          ) : (
            <>
              <Film className="h-5 w-5 opacity-60" />
              {showLabel && <span className="text-[10px]">{inView ? '暂无封面' : '滑入加载'}</span>}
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
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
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
  resumeStatus = null,
  onResumePlay,
  onOpenInWorkbench,
  onOpenInBrowser,
  onPosterResolved,
  onExportHistory,
  onDeleteItem,
  onClearAll,
  onGoToExtractor,
}: WatchHistoryViewProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<WatchHistoryFilter>('all');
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

  const lastTapRef = useRef<{ id: string; time: number; x: number; y: number } | null>(null);
  const touchMoveRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const singleTapHintTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);

  const filteredItems = useMemo(
    () => filterWatchHistory(items, query, filter),
    [items, query, filter]
  );

  const counts = useMemo(
    () => ({
      all: items.length,
      in_progress: items.filter((i) => !i.completed).length,
      completed: items.filter((i) => i.completed).length,
      series: items.filter((i) => Boolean(i.isSeries || i.episodeLabel)).length,
    }),
    [items]
  );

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
    <section aria-label="自动观看历史" className="space-y-3.5">
      {/* Header & controls */}
      <div className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-lg sm:text-xl font-bold text-slate-900 tracking-tight">
                观看历史
              </h1>
              <span className="px-2 py-0.5 text-[11px] font-mono tabular-nums rounded-md bg-slate-100 text-slate-700 border border-slate-200">
                {items.length} 条
              </span>
              {counts.in_progress > 0 && (
                <span className="px-2 py-0.5 text-[11px] font-medium rounded-md bg-blue-50 text-blue-700 border border-blue-200">
                  待续播 {counts.in_progress}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              双击封面继续观看；删除记录仅清理该视频与封面缓存，不会清除同站点 Cookie（短时间免重复验证）。导出不含封面与视频文件，通过右上角「恢复」导入后滑动自动流式补全封面并持久化。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {/* Layout switch */}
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
                title="仅导出轻量化历史记录 JSON（不含封面图片、视频文件与 Cookie）"
                className="inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>导出历史</span>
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
                  title="清空全部观看记录与封面缓存（保留各站点临时 Cookie）"
                  className="inline-flex items-center gap-1 h-8 px-2.5 text-xs font-medium rounded-lg border border-slate-200 bg-white text-slate-600 hover:text-red-600 hover:border-red-200 hover:bg-red-50 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>清空</span>
                </button>
              ))}
          </div>
        </div>

        {/* Search & Filter Row */}
        {items.length > 0 && (
          <div className="mt-3 pt-3 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center gap-2.5">
            <div className="relative flex-1 min-w-0">
              <Search
                className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索影片标题、站点、集数或链接..."
                className="w-full h-9 pl-9 pr-8 rounded-lg border border-slate-200 bg-slate-50/70 focus:bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition-colors"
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
            </div>
          </div>
        )}
      </div>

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
              ? 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4'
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
            const ambientPoster = resolvedBgById[item.id] || getCachedPosterSync(item.id) || item.posterUrl;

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
                {/* Large Poster Cover with slim bottom-edge progress bar & double-tap resume */}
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
                  className={`relative w-full overflow-hidden bg-slate-900 select-none cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${
                    layout === 'large' ? 'aspect-[16/10]' : 'aspect-[4/3]'
                  }`}
                >
                  {ambientPoster && (
                    <img
                      src={ambientPoster}
                      alt=""
                      aria-hidden="true"
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        e.currentTarget.classList.add('hidden');
                      }}
                      className="pointer-events-none absolute inset-0 w-full h-full object-cover scale-110 blur-xl opacity-45"
                    />
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/65 via-transparent to-black/15 pointer-events-none" />

                  <div className="relative z-[1] w-full h-full">
                    <HistoryLazyPoster
                      item={item}
                      className="block max-w-full max-h-full w-auto h-full object-contain pointer-events-none select-none"
                      fallbackClassName="flex w-full h-full flex-col items-center justify-center gap-1.5 px-3 text-slate-400 bg-slate-900"
                      onPosterResolved={onPosterResolved}
                      onResolvedSrc={(src) => {
                        if (!src) return;
                        setResolvedBgById((prev) =>
                          prev[item.id] === src ? prev : { ...prev, [item.id]: src }
                        );
                      }}
                    />
                  </div>

                  {/* Subtle top-left meta badges */}
                  <div className="pointer-events-none absolute top-2 left-2 z-[2] flex items-center gap-1 flex-wrap">
                    {isNowPlaying && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-500 text-[10px] font-semibold text-white leading-none shadow-xs">
                        <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                        播放中
                      </span>
                    )}
                    {item.episodeLabel && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-900/80 backdrop-blur-xs text-[10px] font-medium text-white">
                        {item.episodeLabel}
                      </span>
                    )}
                    {globalProxyEnabled && item.useProxy !== false && (
                      <span className="px-1.5 py-0.5 rounded bg-violet-600/85 backdrop-blur-xs text-[10px] font-semibold text-white leading-none">
                        代理
                      </span>
                    )}
                    {item.requiresChallenge && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-500/90 text-[10px] font-semibold text-slate-950 leading-none">
                        需验证
                      </span>
                    )}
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

                {/* Simple title row below cover + inline collapse/expand chevron on the right */}
                <div className="px-3 py-2.5 flex items-center gap-2">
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
                          <span className="font-mono tabular-nums text-blue-600 shrink-0">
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

      {/* Pull-up Floating Card showing ALL video details */}
      {sheetMounted && expandedItem && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`${expandedItem.title} 详细信息`}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setExpandedId(null);
          }}
          className={`fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 transition-opacity duration-200 ease-out bg-slate-950/45 backdrop-blur-[2px] ${
            sheetVisible ? 'opacity-100' : 'opacity-0'
          }`}
        >
          <div
            className={`w-full sm:max-w-lg max-h-[86vh] flex flex-col bg-white rounded-t-2xl sm:rounded-2xl border border-slate-200 shadow-2xl overflow-hidden will-change-transform transition-[transform,opacity] duration-220 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              sheetVisible
                ? 'translate-y-0 opacity-100 sm:scale-100'
                : 'translate-y-full opacity-95 sm:translate-y-4 sm:scale-[0.98]'
            }`}
          >
            <div className="sm:hidden flex justify-center pt-2 pb-1 shrink-0" aria-hidden="true">
              <span className="w-10 h-1 rounded-full bg-slate-200" />
            </div>

            <div className="px-4 py-2.5 border-b border-slate-100 flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0 flex-1">
                <h3 className="text-sm sm:text-base font-bold text-slate-900 leading-snug line-clamp-2">
                  {expandedItem.title}
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-500 truncate">
                  {formatHostLabel(
                    expandedItem.siteUrl || expandedItem.detailUrl,
                    expandedItem.siteName
                  )}
                  {expandedItem.lineName ? ` · ${expandedItem.lineName}` : ''}
                  {expandedItem.episodeLabel ? ` · ${expandedItem.episodeLabel}` : ''}
                </p>
              </div>
              <button
                type="button"
                aria-label="折叠视频详情卡片"
                onClick={() => setExpandedId(null)}
                className="w-8 h-8 rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 flex items-center justify-center shrink-0 transition-colors"
              >
                <ChevronUp className="w-4 h-4 rotate-180" aria-hidden="true" />
              </button>
            </div>

            <div className="p-4 overflow-y-auto space-y-4">
              <div className="flex gap-3">
                <div className="relative w-28 sm:w-32 aspect-[16/10] shrink-0 rounded-lg overflow-hidden bg-slate-900">
                  <HistoryLazyPoster
                    item={expandedItem}
                    className="block w-full h-full object-contain"
                    fallbackClassName="flex w-full h-full items-center justify-center text-slate-500 bg-slate-900"
                    showLabel={false}
                    onPosterResolved={onPosterResolved}
                  />
                  <div className="absolute inset-x-0 bottom-0 h-[3px] bg-white/25">
                    <div
                      className={`h-full ${
                        expandedItem.completed ? 'bg-emerald-400' : 'bg-blue-500'
                      }`}
                      style={{
                        width: `${Math.max(
                          expandedItem.currentTimeSeconds > 0 ? 3 : 0,
                          Math.min(100, expandedItem.progressRatio * 100)
                        )}%`,
                      }}
                    />
                  </div>
                </div>

                <div className="min-w-0 flex-1 flex flex-col justify-between gap-1.5 text-xs">
                  <div className="flex items-center flex-wrap gap-1.5">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                        expandedItem.completed
                          ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          : 'bg-blue-50 text-blue-700 border border-blue-200'
                      }`}
                    >
                      {expandedItem.completed
                        ? '已看完'
                        : `已观看 ${Math.round(expandedItem.progressRatio * 100)}%`}
                    </span>
                    {expandedItem.resolutionLabel && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 text-[10px] font-mono">
                        {expandedItem.resolutionLabel}
                      </span>
                    )}
                    {expandedItem.streamType && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 text-[10px] font-mono uppercase">
                        {expandedItem.streamType}
                      </span>
                    )}
                  </div>

                  <div className="space-y-0.5 text-[11px] text-slate-600 tabular-nums">
                    <div className="flex items-center gap-1">
                      <Clock className="w-3 h-3 text-slate-400 shrink-0" />
                      <span>
                        进度：{formatHistoryTime(expandedItem.currentTimeSeconds)}
                        {expandedItem.durationSeconds > 0
                          ? ` / ${formatHistoryTime(expandedItem.durationSeconds)}`
                          : ''}
                      </span>
                    </div>
                    {expandedItem.durationSeconds > expandedItem.currentTimeSeconds &&
                      !expandedItem.completed && (
                        <div className="text-slate-500">
                          剩余约{' '}
                          {formatHistoryTime(
                            expandedItem.durationSeconds - expandedItem.currentTimeSeconds
                          )}
                        </div>
                      )}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-lg bg-slate-50 border border-slate-200/80 px-2.5 py-2">
                  <div className="text-[10px] text-slate-400">来源站点</div>
                  <div className="mt-0.5 font-medium text-slate-800 truncate">
                    {formatHostLabel(
                      expandedItem.siteUrl || expandedItem.detailUrl,
                      expandedItem.siteName
                    )}
                  </div>
                </div>
                <div className="rounded-lg bg-slate-50 border border-slate-200/80 px-2.5 py-2">
                  <div className="text-[10px] text-slate-400">解密方式</div>
                  <div className="mt-0.5 font-medium text-slate-800 truncate">
                    {formatCaptureMethodLabel(expandedItem.captureMethod)}
                  </div>
                </div>
                <div className="rounded-lg bg-slate-50 border border-slate-200/80 px-2.5 py-2">
                  <div className="text-[10px] text-slate-400">最近观看</div>
                  <div className="mt-0.5 font-mono text-[11px] text-slate-800 tabular-nums">
                    {formatDateTime(expandedItem.lastWatchedAt)}
                  </div>
                </div>
                <div className="rounded-lg bg-slate-50 border border-slate-200/80 px-2.5 py-2">
                  <div className="text-[10px] text-slate-400">观看次数 / 网络</div>
                  <div className="mt-0.5 font-medium text-slate-800 tabular-nums">
                    {expandedItem.watchCount} 次 ·{' '}
                    {globalProxyEnabled && expandedItem.useProxy !== false ? 'SOCKS5 代理' : '默认直连'}
                  </div>
                </div>
                {(expandedItem.serverLabel || expandedItem.lineName) && (
                  <div className="col-span-2 rounded-lg bg-slate-50 border border-slate-200/80 px-2.5 py-2">
                    <div className="text-[10px] text-slate-400">线路与剧集</div>
                    <div className="mt-0.5 font-medium text-slate-800 truncate">
                      {[expandedItem.lineName, expandedItem.serverLabel, expandedItem.episodeLabel]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-2">
                {getResumeTargetPageUrl(expandedItem) && (
                  <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2">
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-[10px] font-medium text-slate-500">
                        原视频播放/详情页
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy('pageUrl', getResumeTargetPageUrl(expandedItem) || '')
                          }
                          className="inline-flex items-center gap-0.5 text-[10px] text-blue-600 hover:text-blue-700 font-medium"
                        >
                          {copiedField === 'pageUrl' ? (
                            <>
                              <Check className="w-3 h-3" />
                              已复制
                            </>
                          ) : (
                            <>
                              <Copy className="w-3 h-3" />
                              复制
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const url = getResumeTargetPageUrl(expandedItem);
                            if (url) onOpenInBrowser(url, expandedItem.useProxy);
                          }}
                          className="inline-flex items-center gap-0.5 text-[10px] text-slate-600 hover:text-slate-900 font-medium"
                        >
                          <ExternalLink className="w-3 h-3" />
                          浏览器打开
                        </button>
                      </div>
                    </div>
                    <div className="overflow-x-auto whitespace-nowrap text-[11px] font-mono text-slate-700 pb-0.5">
                      {getResumeTargetPageUrl(expandedItem)}
                    </div>
                  </div>
                )}

                {expandedItem.streamUrl && (
                  <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2">
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-[10px] font-medium text-slate-500">
                        最近播放直链（临时）
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopy('streamUrl', expandedItem.streamUrl)}
                        className="inline-flex items-center gap-0.5 text-[10px] text-blue-600 hover:text-blue-700 font-medium"
                      >
                        {copiedField === 'streamUrl' ? (
                          <>
                            <Check className="w-3 h-3" />
                            已复制
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            复制直链
                          </>
                        )}
                      </button>
                    </div>
                    <div className="overflow-x-auto whitespace-nowrap text-[11px] font-mono text-slate-700 pb-0.5">
                      {expandedItem.streamUrl}
                    </div>
                  </div>
                )}

                {expandedItem.referer && (
                  <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2">
                    <div className="text-[10px] font-medium text-slate-500 mb-1">所需 Referer</div>
                    <div className="overflow-x-auto whitespace-nowrap text-[11px] font-mono text-slate-600 pb-0.5">
                      {expandedItem.referer}
                    </div>
                  </div>
                )}

                {expandedItem.notes && expandedItem.notes.length > 0 && (
                  <div className="rounded-lg bg-amber-50/70 border border-amber-200/80 px-2.5 py-2 text-[11px] text-amber-900 space-y-0.5">
                    {expandedItem.notes.map((n, idx) => (
                      <div key={idx}>{n}</div>
                    ))}
                  </div>
                )}
              </div>

              <div className="pt-1 space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setExpandedId(null);
                      onResumePlay(expandedItem, { fromStart: expandedItem.completed });
                    }}
                    className="col-span-2 inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 active:scale-[0.99] transition-all"
                  >
                    <Play className="w-4 h-4 fill-current" aria-hidden="true" />
                    <span>
                      {expandedItem.completed
                        ? '从头重新播放'
                        : expandedItem.currentTimeSeconds > 2
                          ? `从 ${formatHistoryTime(expandedItem.currentTimeSeconds)} 继续观看`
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
                      className="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-slate-200 bg-white text-slate-700 text-xs font-medium hover:bg-slate-50"
                    >
                      <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>从头播放</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      setExpandedId(null);
                      onResumePlay(expandedItem, { forceRefresh: true });
                    }}
                    className={`inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-slate-200 bg-white text-slate-700 text-xs font-medium hover:bg-slate-50 ${
                      expandedItem.currentTimeSeconds > 2 && !expandedItem.completed
                        ? ''
                        : 'col-span-2'
                    }`}
                  >
                    {expandedItem.requiresChallenge ? (
                      <ShieldCheck className="w-3.5 h-3.5 text-amber-600" aria-hidden="true" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5 text-blue-600" aria-hidden="true" />
                    )}
                    <span>过验证 / 重抓流</span>
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => {
                      setExpandedId(null);
                      onOpenInWorkbench(expandedItem);
                    }}
                    className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium text-slate-600 hover:text-blue-600 rounded-md hover:bg-slate-50 transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>在提取工坊中打开</span>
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
                        className="px-2.5 py-1 text-xs font-semibold rounded-md bg-red-600 text-white hover:bg-red-700"
                      >
                        确认删除（保留站点 Cookie）
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="px-2 py-1 text-xs text-slate-600 hover:text-slate-900"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(expandedItem.id)}
                      title="清除此条视频记录与本地封面缓存（不会清除同站点 Cookie）"
                      className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium text-slate-500 hover:text-red-600 rounded-md hover:bg-red-50 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>删除此条</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

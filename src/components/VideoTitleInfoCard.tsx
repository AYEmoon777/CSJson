import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { WatchHistoryItem } from '../lib/watchHistory';
import { formatEpisodeBadgeLabel, matchEpisodeLocation } from '../lib/seriesTemplate';
import type { SeriesCatalog, SeriesEpisodeItem } from '../types/cloudstream';
import { VideoDetailDrawer } from './VideoDetailDrawer';

interface VideoTitleInfoCardProps {
  title: string;
  item?: WatchHistoryItem;
  allItems: WatchHistoryItem[];
  globalProxyEnabled?: boolean;
  isActiveDocked?: boolean;
  seriesCatalog?: SeriesCatalog;
  activeEpisodeUrl?: string;
  cachedEpisodeUrls?: Set<string>;
  busyEpisodeUrls?: Set<string>;
  onSelectEpisode?: (
    episode: SeriesEpisodeItem,
    sourceLabel: string
  ) => void | Promise<boolean>;
  getDrawerTopPx?: () => number;
  onUpdateTags?: (id: string, tags: string[]) => void;
  onOpenInWorkbench?: (item: WatchHistoryItem) => void;
  onOpenInBrowser?: () => void;
  onEnterFullscreen?: () => void;
  onMinimize?: () => void;
  onPullDownStart?: (e: React.PointerEvent<HTMLDivElement>) => void;
  onPullDownMove?: (e: React.PointerEvent<HTMLDivElement>) => void;
  onPullDownEnd?: (e: React.PointerEvent<HTMLDivElement>) => void;
}

/**
 * YouTube-style compact 2-line video title strip flush beneath the top-docked player:
 * - Default view shows a crisp 2-line clamped title with a clear expand indicator.
 * - Tapping anywhere on the title strip (including the chevron) reliably opens the unified
 *   VideoDetailDrawer (portaled to document.body, identical layout & gestures to history list cards).
 * - Deliberate downward dragging (> 18px vertical pull) enters centered portrait fullscreen
 *   without stealing normal thumb taps.
 */
export function VideoTitleInfoCard({
  title,
  item,
  allItems,
  globalProxyEnabled = false,
  isActiveDocked = true,
  seriesCatalog,
  activeEpisodeUrl,
  cachedEpisodeUrls,
  busyEpisodeUrls,
  onSelectEpisode,
  getDrawerTopPx,
  onUpdateTags,
  onOpenInWorkbench,
  onOpenInBrowser,
  onMinimize,
  onPullDownStart,
  onPullDownMove,
  onPullDownEnd,
}: VideoTitleInfoCardProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);

  const stripRef = useRef<HTMLDivElement | null>(null);
  const tapTrackRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    startedAt: number;
    pulledDown: boolean;
  } | null>(null);
  const lastRealPullAtRef = useRef(0);
  const lastToggleAtRef = useRef(0);

  const displayTitle = item?.title || title;
  const matchedLoc = seriesCatalog
    ? matchEpisodeLocation(seriesCatalog, activeEpisodeUrl || seriesCatalog.activeEpisodeUrl)
    : null;
  const matchedEpLabel = matchedLoc
    ? seriesCatalog!.sources[matchedLoc.sourceIdx]?.episodes[matchedLoc.episodeIdx]?.label
    : undefined;
  const episodeBadge = formatEpisodeBadgeLabel(matchedEpLabel || item?.episodeLabel);

  const resolveAnchorTop = useCallback(() => {
    const providedTop = getDrawerTopPx?.();
    if (typeof providedTop === 'number' && Number.isFinite(providedTop) && providedTop > 40) {
      return Math.round(providedTop);
    }
    const stripTop = stripRef.current?.getBoundingClientRect().top;
    if (typeof stripTop === 'number' && Number.isFinite(stripTop) && stripTop > 40) {
      return Math.round(stripTop);
    }
    return 280;
  }, [getDrawerTopPx]);

  const openDetailsDrawer = useCallback(() => {
    const now = performance.now();
    if (now - lastToggleAtRef.current < 260) return;
    lastToggleAtRef.current = now;
    setDrawerOpen(true);
  }, []);

  // Auto-close cleanly if player minimizes/closes
  useEffect(() => {
    if (!isActiveDocked && drawerOpen) {
      setDrawerOpen(false);
    }
  }, [isActiveDocked, drawerOpen]);

  function handleStripPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button === 0) {
      tapTrackRef.current = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        startedAt: performance.now(),
        pulledDown: false,
      };
    }
    onPullDownStart?.(e);
  }

  function handleStripPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const track = tapTrackRef.current;
    if (track && track.pointerId === e.pointerId && !track.pulledDown) {
      const dx = e.clientX - track.x;
      const dy = e.clientY - track.y;
      // Only suppress tap when the user clearly initiated a vertical downward pull (> 18px)
      if (dy > 18 && Math.abs(dy) >= Math.abs(dx) * 1.15) {
        track.pulledDown = true;
      }
    }
    onPullDownMove?.(e);
  }

  function handleStripPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const track = tapTrackRef.current;
    tapTrackRef.current = null;
    onPullDownEnd?.(e);
    if (track && track.pointerId === e.pointerId) {
      if (track.pulledDown) {
        lastRealPullAtRef.current = performance.now();
      } else if (performance.now() - track.startedAt < 750) {
        openDetailsDrawer();
      }
    }
  }

  function handleStripPointerCancel(e: React.PointerEvent<HTMLDivElement>) {
    if (tapTrackRef.current?.pulledDown) {
      lastRealPullAtRef.current = performance.now();
    }
    tapTrackRef.current = null;
    onPullDownEnd?.(e);
  }

  function handleStripClick() {
    if (performance.now() - lastRealPullAtRef.current < 320) return;
    openDetailsDrawer();
  }

  return (
    <>
      <div
        ref={stripRef}
        data-testid="yt-title-info-card"
        role="button"
        tabIndex={0}
        aria-expanded={drawerOpen}
        aria-label="点击展开视频完整详情，下拉进入竖屏全屏"
        onClick={handleStripClick}
        onPointerDown={handleStripPointerDown}
        onPointerMove={handleStripPointerMove}
        onPointerUp={handleStripPointerUp}
        onPointerCancel={handleStripPointerCancel}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openDetailsDrawer();
          }
        }}
        className="relative z-10 min-h-[54px] bg-white border-b border-slate-200/90 px-3.5 sm:px-6 py-2.5 select-none touch-pan-x cursor-pointer hover:bg-slate-50/75 active:bg-slate-100/85 transition-colors"
      >
        <div className="max-w-7xl mx-auto flex items-start justify-between gap-2.5">
          <h2 className="min-w-0 flex-1 text-[14.5px] sm:text-[15.5px] font-bold text-slate-900 leading-[1.35] line-clamp-2 break-words">
            {episodeBadge && (
              <span className="inline-flex items-center align-middle mr-1.5 rounded bg-indigo-600 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white leading-none">
                {episodeBadge}
              </span>
            )}
            {displayTitle}
          </h2>
          <span
            aria-hidden="true"
            className="h-7 w-7 inline-flex items-center justify-center rounded-full bg-slate-100 text-slate-600 shrink-0 mt-0.5 transition-transform duration-300"
            style={{ transform: drawerOpen ? 'rotate(180deg)' : 'rotate(0deg)' }}
          >
            <ChevronDown className="w-4 h-4" />
          </span>
        </div>
      </div>

      <VideoDetailDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={displayTitle}
        item={item}
        allItems={allItems}
        globalProxyEnabled={globalProxyEnabled}
        seriesCatalog={seriesCatalog}
        activeEpisodeUrl={activeEpisodeUrl}
        cachedEpisodeUrls={cachedEpisodeUrls}
        busyEpisodeUrls={busyEpisodeUrls}
        onSelectEpisode={
          onSelectEpisode
            ? async (ep, sourceLabel) => {
                const res = await onSelectEpisode(ep, sourceLabel);
                if (res === true) {
                  setDrawerOpen(false);
                }
                return res === true;
              }
            : undefined
        }
        getAnchorTopPx={resolveAnchorTop}
        onUpdateTags={onUpdateTags}
        onOpenInWorkbench={onOpenInWorkbench}
        onOpenInBrowser={onOpenInBrowser ? () => onOpenInBrowser() : undefined}
        onMinimize={onMinimize}
      />
    </>
  );
}

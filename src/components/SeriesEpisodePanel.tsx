import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownUp,
  ChevronLeft,
  ChevronRight,
  Layers,
  ListVideo,
  Loader2,
  Search,
  X,
} from 'lucide-react';
import type { SeriesCatalog, SeriesEpisodeItem } from '../types/cloudstream';
import { formatEpisodeBadgeLabel, matchEpisodeLocation } from '../lib/seriesTemplate';

interface SeriesEpisodePanelProps {
  catalog: SeriesCatalog;
  activeEpisodeUrl?: string;
  cachedUrls: Set<string>;
  busyUrls: Set<string>;
  onSelectEpisode: (episode: SeriesEpisodeItem, sourceLabel: string) => void;
}

const PAGE_SIZE = 24;

export function SeriesEpisodePanel({
  catalog,
  activeEpisodeUrl,
  cachedUrls,
  busyUrls,
  onSelectEpisode,
}: SeriesEpisodePanelProps) {
  const matched = useMemo(
    () => matchEpisodeLocation(catalog, activeEpisodeUrl || catalog.activeEpisodeUrl),
    [catalog, activeEpisodeUrl]
  );

  const [selectedSourceIdx, setSelectedSourceIdx] = useState<number>(matched?.sourceIdx ?? 0);
  const [reverseOrder, setReverseOrder] = useState(false);
  const [rangePage, setRangePage] = useState(0);
  const [filterText, setFilterText] = useState('');

  useEffect(() => {
    if (matched) {
      setSelectedSourceIdx(matched.sourceIdx);
    } else if (selectedSourceIdx >= catalog.sources.length) {
      setSelectedSourceIdx(0);
    }
  }, [matched, catalog.sources.length, selectedSourceIdx]);

  const safeSourceIdx = Math.min(Math.max(0, selectedSourceIdx), catalog.sources.length - 1);
  const currentSource = catalog.sources[safeSourceIdx];

  const orderedEpisodes = useMemo(() => {
    const base = currentSource ? [...currentSource.episodes] : [];
    const normalizedFilter = filterText.trim().toLowerCase();
    const filtered = normalizedFilter
      ? base.filter((ep) => {
          const hay = `${ep.label} ${ep.rawLabel || ''} ${ep.episodeNumber ?? ''}`.toLowerCase();
          return hay.includes(normalizedFilter);
        })
      : base;
    return reverseOrder ? filtered.reverse() : filtered;
  }, [currentSource, reverseOrder, filterText]);

  const showRangeTabs = orderedEpisodes.length > PAGE_SIZE && !filterText.trim();
  const totalPages = showRangeTabs ? Math.ceil(orderedEpisodes.length / PAGE_SIZE) : 1;
  const safeRangePage = Math.min(Math.max(0, rangePage), totalPages - 1);

  useEffect(() => {
    setRangePage(0);
  }, [safeSourceIdx, reverseOrder, filterText]);

  useEffect(() => {
    if (!showRangeTabs || !matched || matched.sourceIdx !== safeSourceIdx) return;
    const rawIdx = matched.episodeIdx;
    const total = currentSource?.episodes.length || 0;
    const displayIdx = reverseOrder ? Math.max(0, total - 1 - rawIdx) : rawIdx;
    const pageForActive = Math.floor(displayIdx / PAGE_SIZE);
    setRangePage(pageForActive);
  }, [showRangeTabs, matched, safeSourceIdx, reverseOrder, currentSource?.episodes.length]);

  const visibleEpisodes = showRangeTabs
    ? orderedEpisodes.slice(safeRangePage * PAGE_SIZE, (safeRangePage + 1) * PAGE_SIZE)
    : orderedEpisodes;

  if (!currentSource || catalog.sources.length === 0) return null;

  const activeEpIdxInSource = matched && matched.sourceIdx === safeSourceIdx ? matched.episodeIdx : -1;
  const activeEpisode =
    activeEpIdxInSource >= 0 ? currentSource.episodes[activeEpIdxInSource] : undefined;
  const prevEpisode =
    activeEpIdxInSource > 0 ? currentSource.episodes[activeEpIdxInSource - 1] : undefined;
  const nextEpisode =
    activeEpIdxInSource >= 0 && activeEpIdxInSource < currentSource.episodes.length - 1
      ? currentSource.episodes[activeEpIdxInSource + 1]
      : undefined;

  const anyBusy = busyUrls.size > 0;
  const busyEpisode = anyBusy
    ? currentSource.episodes.find((e) => busyUrls.has(e.url))
    : undefined;

  const templateLabel =
    catalog.template === 'maccms'
      ? 'CMS 剧集'
      : catalog.template === 'dooplay'
        ? '多季剧集'
        : catalog.template === 'json-api'
          ? 'API 剧集'
          : '通用剧集';

  return (
    <div
      data-testid="series-episode-panel"
      className="rounded-lg border border-indigo-200/90 bg-gradient-to-b from-indigo-50/60 to-white p-2.5 space-y-2.5 min-w-0 overflow-hidden"
    >
      {/* Compact Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className="inline-flex items-center gap-1 rounded bg-indigo-600 px-1.5 py-0.5 text-[10px] font-semibold text-white shrink-0">
            <ListVideo className="w-3 h-3" aria-hidden="true" />
            {templateLabel}
          </span>
          <span className="text-[11px] font-semibold text-slate-800 whitespace-nowrap">
            {catalog.sourceCount} 条线路 · {currentSource.episodes.length} 集
          </span>
          {activeEpisode && (
            <span className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 whitespace-nowrap">
              当前 {formatEpisodeBadgeLabel(activeEpisode.label)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {prevEpisode && (
            <button
              type="button"
              disabled={anyBusy}
              onClick={() => {
                if (anyBusy) return;
                onSelectEpisode(prevEpisode, currentSource.label);
              }}
              title={`上一集：${prevEpisode.rawLabel || prevEpisode.label}`}
              className="inline-flex items-center gap-0.5 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronLeft className="w-3 h-3" aria-hidden="true" />
              <span>上一集</span>
            </button>
          )}
          {nextEpisode && (
            <button
              type="button"
              disabled={anyBusy}
              onClick={() => {
                if (anyBusy) return;
                onSelectEpisode(nextEpisode, currentSource.label);
              }}
              title={`下一集：${nextEpisode.rawLabel || nextEpisode.label}`}
              className="inline-flex items-center gap-0.5 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <span>下一集</span>
              <ChevronRight className="w-3 h-3" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setReverseOrder((v) => !v)}
            className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
              reverseOrder
                ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            <ArrowDownUp className="w-2.5 h-2.5" aria-hidden="true" />
            <span>{reverseOrder ? '倒序' : '正序'}</span>
          </button>
        </div>
      </div>

      {/* Separated Section 1: 线路 (Source / Line) */}
      <div className="space-y-1">
        <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
          <Layers className="w-3 h-3 text-indigo-500" aria-hidden="true" />
          <span>片源线路</span>
        </div>
        <div
          role="tablist"
          aria-label="剧集片源线路切换"
          data-no-drawer-drag="true"
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5 min-w-0"
        >
          {catalog.sources.map((src, idx) => {
            const isSelected = idx === safeSourceIdx;
            const hasCachedInSrc = src.episodes.some((e) => cachedUrls.has(e.url));
            return (
              <button
                key={src.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => setSelectedSourceIdx(idx)}
                className={`shrink-0 inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
                  isSelected
                    ? 'border-indigo-600 bg-indigo-600 text-white shadow-xs'
                    : 'border-slate-200 bg-white text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/50'
                }`}
              >
                {hasCachedInSrc && (
                  <span
                    className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                      isSelected ? 'bg-emerald-300' : 'bg-emerald-500'
                    }`}
                  />
                )}
                <span>{src.label}</span>
                <span
                  className={`rounded px-1 py-px font-mono text-[9px] tabular-nums ${
                    isSelected
                      ? 'bg-white/20 text-white'
                      : 'bg-slate-100 text-slate-500'
                  }`}
                >
                  {src.episodes.length}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Separated Section 2: 集数 (Episodes) */}
      <div className="space-y-1.5 pt-1.5 border-t border-indigo-100">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[10px] font-semibold text-slate-500">
            <span>选集列表</span>
            <span className="font-normal text-slate-400">
              {currentSource.label}
            </span>
          </div>

          {currentSource.episodes.length > 30 && (
            <div className="relative w-28 sm:w-32">
              <Search
                className="w-3 h-3 text-slate-400 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="跳至集数..."
                className="w-full h-6 rounded border border-slate-200 bg-white pl-6 pr-5 text-[10px] text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none"
              />
              {filterText && (
                <button
                  type="button"
                  onClick={() => setFilterText('')}
                  aria-label="清空集数筛选"
                  className="absolute right-1 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              )}
            </div>
          )}
        </div>

        {showRangeTabs && (
          <div
            data-no-drawer-drag="true"
            className="flex items-center gap-1 overflow-x-auto pb-0.5"
          >
            {Array.from({ length: totalPages }).map((_, pIdx) => {
              const start = pIdx * PAGE_SIZE + 1;
              const end = Math.min(orderedEpisodes.length, (pIdx + 1) * PAGE_SIZE);
              const activePage = pIdx === safeRangePage;
              return (
                <button
                  key={pIdx}
                  type="button"
                  onClick={() => setRangePage(pIdx)}
                  className={`shrink-0 rounded border px-2 py-0.5 font-mono text-[10px] tabular-nums transition-colors ${
                    activePage
                      ? 'border-indigo-300 bg-indigo-50 font-semibold text-indigo-700'
                      : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                  }`}
                >
                  {start}–{end}
                </button>
              );
            })}
          </div>
        )}

        {anyBusy && (
          <div className="flex items-center gap-1.5 rounded-md border border-blue-200 bg-blue-50/90 px-2.5 py-1.5 text-[11px] font-medium text-blue-700">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-blue-600" aria-hidden="true" />
            <span className="truncate">
              正在自动抓流解密{busyEpisode ? ` ${formatEpisodeBadgeLabel(busyEpisode.label)}` : '剧集'}，成功后将自动开始播放…
            </span>
          </div>
        )}

        <div className="grid grid-cols-5 sm:grid-cols-8 md:grid-cols-10 gap-1.5">
          {visibleEpisodes.map((ep) => {
            const isActive =
              Boolean(activeEpisodeUrl && ep.url === activeEpisodeUrl) ||
              Boolean(!activeEpisodeUrl && catalog.activeEpisodeUrl === ep.url);
            const isBusy = busyUrls.has(ep.url);
            const isCached = cachedUrls.has(ep.url);
            const isLocked = isBusy || anyBusy;
            return (
              <button
                key={ep.url}
                type="button"
                disabled={isLocked}
                aria-busy={isBusy}
                title={
                  isBusy
                    ? '正在抓流解密中，请稍候…'
                    : ep.rawLabel || ep.label
                }
                onClick={() => {
                  if (isLocked) return;
                  onSelectEpisode(ep, currentSource.label);
                }}
                className={`relative flex items-center justify-center gap-0.5 h-8 px-1 rounded-md border text-[11px] font-mono font-medium transition-all truncate ${
                  isBusy
                    ? 'border-blue-500 bg-blue-50 text-blue-700 ring-2 ring-blue-200 cursor-wait'
                    : isActive
                      ? 'border-blue-600 bg-blue-600 text-white shadow-xs ring-1 ring-blue-200'
                      : isCached
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:border-emerald-400 hover:bg-emerald-100/80 disabled:opacity-60'
                        : ep.isPreview
                          ? 'border-dashed border-amber-300 bg-amber-50/60 text-amber-800 hover:border-amber-400 disabled:opacity-60'
                          : ep.isSpecial
                            ? 'border-violet-200 bg-violet-50/70 text-violet-800 hover:border-violet-300 disabled:opacity-60'
                            : 'border-slate-200 bg-white text-slate-800 hover:border-indigo-400 hover:bg-indigo-50/50 hover:text-indigo-700 disabled:opacity-60'
                } ${anyBusy && !isBusy ? 'cursor-not-allowed' : ''}`}
              >
                {isBusy ? (
                  <span className="inline-flex items-center gap-0.5">
                    <Loader2 className="w-3 h-3 animate-spin shrink-0 text-blue-600" aria-hidden="true" />
                    <span className="text-[10px] font-sans">解密</span>
                  </span>
                ) : (
                  <span className="truncate">{ep.label}</span>
                )}
                {isCached && !isActive && !isBusy && (
                  <span
                    className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-emerald-500"
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })}
        </div>

        {visibleEpisodes.length === 0 && (
          <div className="py-2 text-center text-[11px] text-slate-500">
            未找到匹配的集数
          </div>
        )}
      </div>
    </div>
  );
}

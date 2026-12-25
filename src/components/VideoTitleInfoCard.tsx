import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ExternalLink,
  Maximize2,
  Plus,
  Tag,
  Wrench,
  X,
} from 'lucide-react';
import {
  collectHistoryTags,
  DEFAULT_HISTORY_PRESET_TAGS,
  formatHistoryTime,
  formatRelativeWatchTime,
  getHistoryItemSiteLabel,
  getTagColorToken,
  loadTagColorMap,
  normalizeTagKey,
  normalizeTagName,
  resolveTagColorIndex,
  saveTagColorMap,
  type WatchHistoryItem,
} from '../lib/watchHistory';

interface VideoTitleInfoCardProps {
  title: string;
  item?: WatchHistoryItem;
  allItems: WatchHistoryItem[];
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
 * Attached dropdown info card flush beneath the borderless top-docked player:
 * - Shows title, metadata, editable colored tags, and compact actions.
 * - Dragging downward on the card smoothly transitions into portrait fullscreen
 *   while scaling & fading this card together with the remaining history list as one unit.
 */
export function VideoTitleInfoCard({
  title,
  item,
  allItems,
  onUpdateTags,
  onOpenInWorkbench,
  onOpenInBrowser,
  onEnterFullscreen,
  onMinimize,
  onPullDownStart,
  onPullDownMove,
  onPullDownEnd,
}: VideoTitleInfoCardProps) {
  const [showTagEditor, setShowTagEditor] = useState(false);
  const [customTag, setCustomTag] = useState('');
  const [tagColorMap, setTagColorMap] = useState<Record<string, number>>(() => loadTagColorMap());
  const inputRef = useRef<HTMLInputElement | null>(null);

  const allTagOptions = useMemo(() => collectHistoryTags(allItems), [allItems]);

  useEffect(() => {
    let cur = tagColorMap;
    let changed = false;
    for (const entry of allTagOptions) {
      const res = resolveTagColorIndex(entry.tag, cur);
      if (res.changed) {
        cur = res.updatedMap;
        changed = true;
      }
    }
    if (changed) {
      setTagColorMap(cur);
      saveTagColorMap(cur);
    }
  }, [allTagOptions, tagColorMap]);

  const quickTagCandidates = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of allTagOptions) {
      if (!seen.has(entry.key)) {
        seen.add(entry.key);
        out.push(entry.tag);
      }
    }
    for (const preset of DEFAULT_HISTORY_PRESET_TAGS) {
      const k = normalizeTagKey(preset);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(preset);
      }
    }
    return out;
  }, [allTagOptions]);

  const currentTags = item?.tags || [];
  const siteLabel = item ? getHistoryItemSiteLabel(item) : '';
  const hasDur = Boolean(item && item.durationSeconds > 0);
  const progressText = item
    ? item.completed
      ? '已看完'
      : hasDur
        ? `${formatHistoryTime(item.currentTimeSeconds)} / ${formatHistoryTime(item.durationSeconds)}`
        : item.currentTimeSeconds > 0
          ? `已看 ${formatHistoryTime(item.currentTimeSeconds)}`
          : ''
    : '';

  function ensureTagColor(tagName: string) {
    const res = resolveTagColorIndex(tagName, tagColorMap);
    if (res.changed) {
      setTagColorMap(res.updatedMap);
      saveTagColorMap(res.updatedMap);
    }
  }

  function handleToggleTag(tagName: string) {
    if (!item || !onUpdateTags) return;
    const clean = normalizeTagName(tagName);
    if (!clean) return;
    const key = normalizeTagKey(clean);
    const exists = currentTags.some((t) => normalizeTagKey(t) === key);
    if (exists) {
      onUpdateTags(
        item.id,
        currentTags.filter((t) => normalizeTagKey(t) !== key)
      );
      return;
    }
    ensureTagColor(clean);
    onUpdateTags(item.id, [...currentTags, clean]);
  }

  function handleAddCustomTag() {
    if (!item || !onUpdateTags) return;
    const clean = normalizeTagName(customTag);
    if (!clean) return;
    const key = normalizeTagKey(clean);
    if (!currentTags.some((t) => normalizeTagKey(t) === key)) {
      ensureTagColor(clean);
      onUpdateTags(item.id, [...currentTags, clean]);
    }
    setCustomTag('');
  }

  return (
    <div
      data-testid="yt-title-info-card"
      onPointerDown={onPullDownStart}
      onPointerMove={onPullDownMove}
      onPointerUp={onPullDownEnd}
      onPointerCancel={onPullDownEnd}
      className="relative bg-white border-b border-slate-200 px-3.5 sm:px-6 pt-2 pb-2.5 select-none touch-pan-y cursor-grab active:cursor-grabbing"
    >
      {/* Subtle pull-down affordance pill: pull down to enter portrait fullscreen */}
      <span
        aria-hidden="true"
        title="按住下拉进入竖屏全屏"
        className="mx-auto mb-1.5 block h-1 w-9 rounded-full bg-slate-300/90"
      />

      <div className="max-w-7xl mx-auto space-y-2">
        <div className="flex items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1">
            <h2 className="text-[13.5px] sm:text-sm font-bold text-slate-900 leading-snug line-clamp-2">
              {item?.title || title}
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
              {siteLabel && <span className="truncate max-w-[140px]">{siteLabel}</span>}
              {item?.episodeLabel && (
                <span className="text-slate-700 font-medium">{item.episodeLabel}</span>
              )}
              {progressText && (
                <span className="font-mono tabular-nums text-slate-600">{progressText}</span>
              )}
              {item?.resolutionLabel && (
                <span className="font-mono tabular-nums text-slate-500">
                  {item.resolutionLabel}
                </span>
              )}
              {item?.lastWatchedAt && (
                <span>{formatRelativeWatchTime(item.lastWatchedAt)}</span>
              )}
              <span className="text-[10px] text-slate-400">下拉此卡片进入竖屏全屏</span>
            </div>
          </div>

          {/* Ultra-compact quick actions */}
          <div className="flex items-center gap-1 shrink-0" data-no-pull="true">
            {onMinimize && (
              <button
                type="button"
                onClick={onMinimize}
                aria-label="收起为右下角小窗"
                title="收起为小窗"
                className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            )}
            {onEnterFullscreen && (
              <button
                type="button"
                onClick={onEnterFullscreen}
                aria-label="进入全屏"
                title="全屏播放"
                className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors"
              >
                <Maximize2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Attached colored tags + compact secondary actions row */}
        <div className="flex flex-wrap items-center justify-between gap-2" data-no-pull="true">
          <div className="flex flex-wrap items-center gap-1 min-w-0">
            {currentTags.map((tag) => {
              const token = getTagColorToken(tag, tagColorMap);
              return (
                <button
                  key={normalizeTagKey(tag)}
                  type="button"
                  onClick={() => handleToggleTag(tag)}
                  title="点击移除该标签"
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium ${token.badge} transition-opacity hover:opacity-85`}
                >
                  <span>{tag}</span>
                  <X className="w-2.5 h-2.5 opacity-80" />
                </button>
              );
            })}
            {item && onUpdateTags && (
              <button
                type="button"
                onClick={() => {
                  setShowTagEditor((v) => !v);
                  window.setTimeout(() => inputRef.current?.focus(), 60);
                }}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-dashed border-slate-300 bg-slate-50 text-[10.5px] font-medium text-slate-600 hover:border-blue-400 hover:text-blue-600 transition-colors"
              >
                <Tag className="w-2.5 h-2.5" />
                <span>{showTagEditor ? '收起标签' : '标签'}</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {item && onOpenInWorkbench && (
              <button
                type="button"
                onClick={() => onOpenInWorkbench(item)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-medium text-slate-600 transition-colors"
              >
                <Wrench className="w-3 h-3" />
                <span>工坊</span>
              </button>
            )}
            {onOpenInBrowser && (
              <button
                type="button"
                onClick={onOpenInBrowser}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-medium text-slate-600 transition-colors"
              >
                <ExternalLink className="w-3 h-3" />
                <span>原页</span>
              </button>
            )}
          </div>
        </div>

        {/* Inline compact tag editor */}
        {showTagEditor && item && onUpdateTags && (
          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-2.5 space-y-2" data-no-pull="true">
            <div className="flex flex-wrap gap-1.5">
              {quickTagCandidates.slice(0, 12).map((cand) => {
                const key = normalizeTagKey(cand);
                const active = currentTags.some((t) => normalizeTagKey(t) === key);
                const token = getTagColorToken(cand, tagColorMap);
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => handleToggleTag(cand)}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-medium transition-colors ${
                      active ? token.pillActive : token.pill
                    }`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${active ? 'bg-white' : token.dot}`} />
                    <span>{cand}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1.5">
              <input
                ref={inputRef}
                type="text"
                value={customTag}
                onChange={(e) => setCustomTag(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddCustomTag();
                  }
                }}
                maxLength={16}
                placeholder="输入自定义标签名..."
                className="flex-1 min-w-0 h-7 px-2.5 rounded-lg border border-slate-200 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/25 focus:border-blue-500"
              />
              <button
                type="button"
                onClick={handleAddCustomTag}
                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium transition-colors shrink-0"
              >
                <Plus className="w-3 h-3" />
                <span>添加</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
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

function formatDateTimeShort(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function extractHostname(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function formatSourceLabel(source?: WatchHistoryItem['lastSource']): string {
  if (source === 'direct') return '直链提取';
  if (source === 'silent_sniff') return '静默嗅探';
  if (source === 'browser_verify') return '内置浏览器验证';
  return '';
}

/**
 * Rich dropdown info card flush beneath the borderless top-docked player:
 * - Displays full title, detailed source/stream/progress/notes metadata, editable colored tags, and actions.
 * - Fullscreen button lives inside the borderless player's bottom-right corner.
 * - Dragging downward on this card smoothly transitions into centered portrait fullscreen
 *   while scaling & fading this card together with the remaining history list as one unit.
 */
export function VideoTitleInfoCard({
  title,
  item,
  allItems,
  onUpdateTags,
  onOpenInWorkbench,
  onOpenInBrowser,
  onMinimize,
  onPullDownStart,
  onPullDownMove,
  onPullDownEnd,
}: VideoTitleInfoCardProps) {
  const [showTagEditor, setShowTagEditor] = useState(false);
  const [customTag, setCustomTag] = useState('');
  const [copiedUrl, setCopiedUrl] = useState(false);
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
  const hostLabel = extractHostname(item?.pageUrl || item?.detailUrl || item?.siteUrl || item?.embedUrl);
  const hasDur = Boolean(item && item.durationSeconds > 0);
  const progressPct = hasDur && item
    ? Math.min(100, Math.max(0, Math.round((item.progressRatio || item.currentTimeSeconds / item.durationSeconds) * 100)))
    : 0;
  const progressText = item
    ? item.completed
      ? '已看完 (100%)'
      : hasDur
        ? `${formatHistoryTime(item.currentTimeSeconds)} / ${formatHistoryTime(item.durationSeconds)} (${progressPct}%)`
        : item.currentTimeSeconds > 0
          ? `已播放 ${formatHistoryTime(item.currentTimeSeconds)}`
          : '刚开始播放'
    : '';

  const specSummary = useMemo(() => {
    if (!item) return '';
    const parts: string[] = [];
    if (item.resolutionLabel) parts.push(item.resolutionLabel);
    if (item.streamType) parts.push(item.streamType.toUpperCase());
    if (item.useProxy === true) parts.push('代理通道');
    else if (item.useProxy === false) parts.push('直连通道');
    if (item.requiresChallenge) parts.push('需人机验证');
    return parts.join(' · ');
  }, [item]);

  const lineSummary = useMemo(() => {
    if (!item) return '';
    const parts: string[] = [];
    if (item.episodeLabel) parts.push(item.episodeLabel);
    if (item.lineName) parts.push(item.lineName);
    if (item.serverLabel && item.serverLabel !== item.lineName) parts.push(item.serverLabel);
    return parts.join(' · ');
  }, [item]);

  const captureSummary = useMemo(() => {
    if (!item) return '';
    const parts: string[] = [];
    const srcText = formatSourceLabel(item.lastSource);
    if (srcText) parts.push(srcText);
    if (item.captureMethod && item.captureMethod !== srcText) parts.push(item.captureMethod);
    return parts.join(' · ');
  }, [item]);

  const notesText = useMemo(() => {
    if (!item?.notes || item.notes.length === 0) return [];
    return item.notes.map((n) => n.trim()).filter(Boolean);
  }, [item]);

  const shareUrl = item?.pageUrl || item?.detailUrl || item?.embedUrl || item?.streamUrl || '';
  const lastWatchedFull = formatDateTimeShort(item?.lastWatchedAt);
  const firstWatchedFull = formatDateTimeShort(item?.firstWatchedAt);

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

  async function handleCopyUrl() {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // ignore restricted clipboard errors
    }
  }

  return (
    <div
      data-testid="yt-title-info-card"
      onPointerDown={onPullDownStart}
      onPointerMove={onPullDownMove}
      onPointerUp={onPullDownEnd}
      onPointerCancel={onPullDownEnd}
      className="relative bg-white border-b border-slate-200 px-3.5 sm:px-6 pt-2 pb-3 select-none touch-none cursor-grab active:cursor-grabbing"
    >
      {/* Pull-down affordance pill: drag downward to enter centered portrait fullscreen */}
      <div className="flex items-center justify-center gap-2 mb-1.5">
        <span
          aria-hidden="true"
          className="block h-1 w-10 rounded-full bg-slate-300/90"
        />
      </div>

      <div className="max-w-7xl mx-auto space-y-2.5">
        {/* Title + minimize mini-window action */}
        <div className="flex items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] sm:text-[15px] font-bold text-slate-900 leading-snug break-words">
              {item?.title || title}
            </h2>
            <p className="mt-1 text-[11.5px] text-slate-600 leading-relaxed">
              {[
                siteLabel ? `来源：${siteLabel}${hostLabel && hostLabel !== siteLabel ? ` (${hostLabel})` : ''}` : hostLabel ? `域名：${hostLabel}` : '',
                item?.lastWatchedAt ? `${formatRelativeWatchTime(item.lastWatchedAt)}观看` : '',
                typeof item?.watchCount === 'number' && item.watchCount > 0 ? `累计 ${item.watchCount} 次` : '',
              ]
                .filter(Boolean)
                .join(' · ') || '正在顶格播放，轻触画面显示控制图标与右下角全屏按钮，按住本卡片下拉进入竖屏全屏。'}
            </p>
          </div>

          {onMinimize && (
            <button
              type="button"
              data-no-pull="true"
              onClick={onMinimize}
              aria-label="收起为右下角小窗"
              title="收起为小窗"
              className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors shrink-0"
            >
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Detailed text information panel (clean structured metadata, no pill clutter) */}
        <div className="rounded-xl border border-slate-200/80 bg-slate-50/75 px-3 py-2 text-[11.5px] text-slate-700 leading-relaxed space-y-1">
          {progressText && (
            <div className="flex items-start justify-between gap-2">
              <span className="text-slate-500 shrink-0">观看进度</span>
              <span className="font-mono tabular-nums text-slate-800 text-right">{progressText}</span>
            </div>
          )}
          {lineSummary && (
            <div className="flex items-start justify-between gap-2">
              <span className="text-slate-500 shrink-0">剧集 / 线路</span>
              <span className="text-slate-800 text-right break-words">{lineSummary}</span>
            </div>
          )}
          {specSummary && (
            <div className="flex items-start justify-between gap-2">
              <span className="text-slate-500 shrink-0">画质与传输</span>
              <span className="text-slate-800 text-right">{specSummary}</span>
            </div>
          )}
          {captureSummary && (
            <div className="flex items-start justify-between gap-2">
              <span className="text-slate-500 shrink-0">解析方式</span>
              <span className="text-slate-800 text-right">{captureSummary}</span>
            </div>
          )}
          {(lastWatchedFull || firstWatchedFull) && (
            <div className="flex items-start justify-between gap-2">
              <span className="text-slate-500 shrink-0">观看记录</span>
              <span className="text-slate-600 text-right font-mono text-[10.5px] tabular-nums">
                {lastWatchedFull ? `最近 ${lastWatchedFull}` : ''}
                {firstWatchedFull && firstWatchedFull !== lastWatchedFull ? ` · 首次 ${firstWatchedFull}` : ''}
              </span>
            </div>
          )}
          {notesText.length > 0 && (
            <div className="pt-1 mt-1 border-t border-slate-200/70 space-y-0.5">
              <div className="text-[11px] font-medium text-slate-500">视频简介与备注</div>
              {notesText.map((line, idx) => (
                <p key={idx} className="text-[11.5px] text-slate-700 leading-relaxed break-words">
                  {line}
                </p>
              ))}
            </div>
          )}
          {shareUrl && (
            <div className="pt-1 mt-1 border-t border-slate-200/70 flex items-center justify-between gap-2" data-no-pull="true">
              <div className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-slate-500">
                {shareUrl}
              </div>
              <button
                type="button"
                onClick={() => void handleCopyUrl()}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-slate-200 bg-white hover:bg-slate-100 text-[10.5px] font-medium text-slate-600 shrink-0 transition-colors"
              >
                {copiedUrl ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                <span>{copiedUrl ? '已复制' : '复制'}</span>
              </button>
            </div>
          )}
          <div className="pt-0.5 text-[10.5px] text-slate-400">
            提示：按住此信息卡空白处下拉可进入居中竖屏全屏；点击播放画面可随时呼出控制图标与右下角全屏入口。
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

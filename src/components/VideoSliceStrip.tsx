import { useState } from 'react';
import {
  Camera,
  Clock,
  Loader2,
  Plus,
  Square,
  Trash2,
} from 'lucide-react';
import {
  clampSliceBatchCount,
  formatSliceTime,
  parseSliceTimeInput,
  resolvePresetRange,
  SLICE_INITIAL_COUNT,
  SLICE_MAX_BATCH,
  type SliceCaptureRange,
  type SlicePresetMode,
  type VideoSliceItem,
} from '../lib/videoSlices';

interface VideoSliceStripProps {
  slices: VideoSliceItem[];
  isCapturing: boolean;
  progress: { done: number; total: number; timeLabel?: string } | null;
  error?: string | null;
  durationSeconds?: number;
  onCaptureMore: (
    count: number,
    range?: SliceCaptureRange,
    presetMode?: SlicePresetMode
  ) => void;
  onStop: () => void;
  onClear: () => void;
  onOpenLightbox: (index: number) => void;
}

const MODE_PRESETS: Array<{ id: SlicePresetMode; label: string; hint: string }> = [
  { id: 'intro_highlight', label: '片头精彩', hint: '开场前 18% 随机抓取' },
  { id: 'random_full', label: '随机全剧', hint: '全片均匀随机抽帧' },
  { id: 'climax_even', label: '高潮均匀', hint: '核心段（18%–92%）等距抽样' },
];

export function VideoSliceStrip({
  slices,
  isCapturing,
  progress,
  error,
  durationSeconds,
  onCaptureMore,
  onStop,
  onClear,
  onOpenLightbox,
}: VideoSliceStripProps) {
  const [batchCountText, setBatchCountText] = useState(String(SLICE_INITIAL_COUNT));
  const [showRangePanel, setShowRangePanel] = useState(false);
  const [presetMode, setPresetMode] = useState<SlicePresetMode>('random_full');
  const [startInput, setStartInput] = useState('');
  const [endInput, setEndInput] = useState('');
  const [rangeHint, setRangeHint] = useState<string | null>(null);

  const parsedRange = (): SliceCaptureRange | undefined => {
    const startVal = parseSliceTimeInput(startInput);
    const endVal = parseSliceTimeInput(endInput);
    if (startInput.trim() && startVal === null) {
      setRangeHint('起始时间格式示例：05:30 或 01:12:00');
      return undefined;
    }
    if (endInput.trim() && endVal === null) {
      setRangeHint('结束时间格式示例：25:00 或 01:30:00');
      return undefined;
    }
    if (startVal !== null && endVal !== null && endVal <= startVal) {
      setRangeHint('结束时间必须大于起始时间');
      return undefined;
    }
    setRangeHint(null);
    if (startVal === null && endVal === null) return undefined;
    return {
      ...(startVal !== null ? { startSeconds: startVal } : {}),
      ...(endVal !== null ? { endSeconds: endVal } : {}),
    };
  };

  const applyModePreset = (mode: SlicePresetMode) => {
    setPresetMode(mode);
    setRangeHint(null);
    if (mode === 'random_full') {
      setStartInput('');
      setEndInput('');
      return;
    }
    if (!durationSeconds || durationSeconds <= 2) {
      setStartInput('');
      setEndInput('');
      return;
    }
    const r = resolvePresetRange(durationSeconds, mode);
    setStartInput(formatSliceTime(r.startSeconds));
    setEndInput(formatSliceTime(r.endSeconds));
  };

  const applyRatioPreset = (ratioStart: number, ratioEnd: number) => {
    if (!durationSeconds || durationSeconds <= 2) {
      setRangeHint('暂未获取视频总时长，可直接输入 mm:ss');
      return;
    }
    setPresetMode('custom');
    setRangeHint(null);
    setStartInput(formatSliceTime(durationSeconds * ratioStart));
    setEndInput(formatSliceTime(durationSeconds * ratioEnd));
  };

  const triggerCapture = () => {
    const range = parsedRange();
    if (
      (startInput.trim() && parseSliceTimeInput(startInput) === null) ||
      (endInput.trim() && parseSliceTimeInput(endInput) === null)
    ) {
      return;
    }
    const startVal = parseSliceTimeInput(startInput);
    const endVal = parseSliceTimeInput(endInput);
    if (startVal !== null && endVal !== null && endVal <= startVal) {
      return;
    }
    const count = clampSliceBatchCount(Number(batchCountText));
    setBatchCountText(String(count));
    onCaptureMore(count, range, presetMode);
  };

  const latestRes =
    slices.length > 0 ? `${slices[slices.length - 1].width}×${slices[slices.length - 1].height}` : null;
  const activeModeLabel = MODE_PRESETS.find((m) => m.id === presetMode)?.label;

  return (
    <div
      data-testid="video-slice-strip"
      className="border-t border-slate-200/80 pt-2.5 space-y-2 min-w-0"
    >
      {/* Header Row — flat, zero horizontal box padding for maximum mobile width */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className="inline-flex items-center gap-1 rounded bg-slate-900 px-1.5 py-0.5 text-[10px] font-semibold text-white shrink-0">
            <Camera className="w-3 h-3" aria-hidden="true" />
            切片
          </span>
          <span className="text-[11px] font-semibold text-slate-800 tabular-nums whitespace-nowrap">
            {slices.length} 张
          </span>
          {latestRes && (
            <span className="font-mono text-[10px] font-medium text-emerald-700 whitespace-nowrap">
              {latestRes} 无损
            </span>
          )}
          {isCapturing && progress && (
            <span className="inline-flex items-center gap-1 rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 whitespace-nowrap">
              <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" aria-hidden="true" />
              {Math.min(progress.done + 1, progress.total)}/{progress.total}
              {progress.timeLabel ? ` · ${progress.timeLabel}` : ''}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setShowRangePanel((v) => !v)}
            className={`inline-flex items-center gap-1 rounded border px-1.5 py-1 text-[10px] font-medium transition-colors whitespace-nowrap ${
              showRangePanel || startInput || endInput || presetMode !== 'random_full'
                ? 'border-blue-300 bg-blue-50 text-blue-700'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Clock className="w-2.5 h-2.5" aria-hidden="true" />
            <span>{activeModeLabel && presetMode !== 'random_full' ? activeModeLabel : startInput || endInput ? '已设区间' : '配置区间'}</span>
          </button>

          <div className="inline-flex items-center rounded border border-slate-200 bg-white overflow-hidden">
            <input
              type="number"
              min={1}
              max={SLICE_MAX_BATCH}
              value={batchCountText}
              onChange={(e) => setBatchCountText(e.target.value)}
              onBlur={() =>
                setBatchCountText(String(clampSliceBatchCount(Number(batchCountText))))
              }
              aria-label="本次切片数量（1-20）"
              className="w-9 h-6 px-1 text-center font-mono text-[11px] text-slate-800 focus:outline-none"
            />
            <span className="pr-1 text-[10px] text-slate-400">张</span>
          </div>

          {isCapturing ? (
            <button
              type="button"
              onClick={onStop}
              className="inline-flex items-center gap-1 rounded bg-rose-600 hover:bg-rose-700 px-2 py-1 text-[10px] font-medium text-white transition-colors whitespace-nowrap"
            >
              <Square className="w-2.5 h-2.5 fill-current" aria-hidden="true" />
              <span>停止</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={triggerCapture}
              className="inline-flex items-center gap-1 rounded bg-blue-600 hover:bg-blue-700 px-2 py-1 text-[10px] font-medium text-white transition-colors whitespace-nowrap"
            >
              <Plus className="w-3 h-3" aria-hidden="true" />
              <span>{slices.length > 0 ? '继续切片' : '开始切片'}</span>
            </button>
          )}

          {slices.length > 0 && !isCapturing && (
            <button
              type="button"
              onClick={onClear}
              title="清空当前切片"
              className="inline-flex items-center justify-center w-6 h-6 rounded border border-slate-200 bg-white text-slate-400 hover:text-rose-600 hover:border-rose-200 hover:bg-rose-50 transition-colors"
            >
              <Trash2 className="w-3 h-3" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Time Range & Smart Preset Controls — flat tinted band */}
      {showRangePanel && (
        <div className="bg-slate-50/90 border-y border-slate-200/70 px-1.5 py-2 space-y-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            {MODE_PRESETS.map((m) => {
              const active = presetMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  title={m.hint}
                  onClick={() => applyModePreset(m.id)}
                  className={`rounded-md border px-2 py-1 text-[10px] font-semibold transition-colors whitespace-nowrap ${
                    active
                      ? 'border-blue-600 bg-blue-600 text-white shadow-xs'
                      : 'border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:text-blue-700'
                  }`}
                >
                  {m.label}
                </button>
              );
            })}
            <span className="h-3.5 w-px bg-slate-200 mx-0.5 hidden sm:inline-block" />
            {[
              { label: '前 25%', a: 0, b: 0.25 },
              { label: '中段', a: 0.25, b: 0.75 },
              { label: '后 25%', a: 0.75, b: 1 },
            ].map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => applyRatioPreset(p.a, p.b)}
                className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-600 hover:border-blue-300 hover:text-blue-700 transition-colors whitespace-nowrap"
              >
                {p.label}
              </button>
            ))}
            {durationSeconds && durationSeconds > 1 && (
              <span className="ml-auto font-mono text-[10px] text-slate-400">
                总长 {formatSliceTime(durationSeconds)}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1 text-[10px] text-slate-600">
              <span>起始</span>
              <input
                type="text"
                value={startInput}
                onChange={(e) => {
                  setStartInput(e.target.value);
                  setPresetMode('custom');
                }}
                placeholder="00:00"
                className="w-19 h-6 rounded border border-slate-200 bg-white px-1.5 font-mono text-[11px] text-slate-800 focus:border-blue-500 focus:outline-none"
              />
            </label>
            <label className="inline-flex items-center gap-1 text-[10px] text-slate-600">
              <span>结束</span>
              <input
                type="text"
                value={endInput}
                onChange={(e) => {
                  setEndInput(e.target.value);
                  setPresetMode('custom');
                }}
                placeholder={durationSeconds ? formatSliceTime(durationSeconds) : 'mm:ss'}
                className="w-19 h-6 rounded border border-slate-200 bg-white px-1.5 font-mono text-[11px] text-slate-800 focus:border-blue-500 focus:outline-none"
              />
            </label>
            <span className="text-[10px] text-slate-400">最多 20 张/次 · 顺序解码省电无损</span>
          </div>
          {rangeHint && <p className="text-[10px] text-rose-600">{rangeHint}</p>}
        </div>
      )}

      {/* Horizontal Thumbnail Strip — full edge-to-edge width */}
      {slices.length > 0 && (
        <div
          aria-label="左右滑动查看切片缩略图"
          className="flex items-stretch gap-1.5 overflow-x-auto pb-1 touch-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {slices.map((slice, idx) => (
            <button
              key={slice.id}
              type="button"
              onClick={() => onOpenLightbox(idx)}
              title={`点击查看原图 · #${slice.index} · ${slice.timeLabel} · ${slice.width}×${slice.height}`}
              className="group relative shrink-0 w-36 sm:w-40 aspect-video overflow-hidden rounded-md border border-slate-200/90 bg-black hover:border-blue-500 hover:ring-2 hover:ring-blue-200/70 transition-all active:scale-[0.98]"
            >
              <img
                src={slice.blobUrl}
                alt={`切片 #${slice.index} ${slice.timeLabel}`}
                draggable={false}
                className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-200"
              />
              <span className="pointer-events-none absolute top-1 left-1 rounded bg-black/60 px-1 py-px font-mono text-[9px] font-medium text-white/95 backdrop-blur-[2px]">
                #{slice.index}
              </span>
              <span className="pointer-events-none absolute bottom-1 right-1 rounded bg-black/70 px-1 py-px font-mono text-[9px] font-semibold text-white backdrop-blur-[2px]">
                {slice.timeLabel}
              </span>
            </button>
          ))}
        </div>
      )}

      {slices.length === 0 && !isCapturing && !error && (
        <div className="text-[11px] text-slate-500 py-0.5">
          解密出直链后自动后台随机抓取 5 张原始分辨率无损截图，可展开「配置区间」使用「片头精彩」「随机全剧」「高潮均匀」一键抽帧。
        </div>
      )}

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded bg-amber-50/90 px-2 py-1 text-[10px] text-amber-800">
          <span>{error}</span>
          {!isCapturing && (
            <button
              type="button"
              onClick={triggerCapture}
              className="shrink-0 font-medium text-blue-700 hover:underline"
            >
              重试切片
            </button>
          )}
        </div>
      )}
    </div>
  );
}

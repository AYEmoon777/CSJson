import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Maximize2,
  Minimize2,
  Play,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { formatBlobSize, type VideoSliceItem } from '../lib/videoSlices';

interface SliceLightboxModalProps {
  slices: VideoSliceItem[];
  initialIndex: number;
  title?: string;
  onClose: () => void;
  onJumpToTime?: (seconds: number) => void;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 5;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function SliceLightboxModal({
  slices,
  initialIndex,
  title,
  onClose,
  onJumpToTime,
}: SliceLightboxModalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [currentIdx, setCurrentIdx] = useState(() =>
    clamp(initialIndex, 0, Math.max(0, slices.length - 1))
  );
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [forceLandscape, setForceLandscape] = useState(false);
  const [viewportSize, setViewportSize] = useState({ w: 1, h: 1 });
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [isGestureActive, setIsGestureActive] = useState(false);
  const [slideAnim, setSlideAnim] = useState<'none' | 'from-right' | 'from-left'>('none');
  const slideAnimTimerRef = useRef<number | null>(null);

  const gestureRef = useRef<{
    swipeStartX: number;
    swipeStartY: number;
    panStartX: number;
    panStartY: number;
    initialPanX: number;
    initialPanY: number;
    pinchStartDist: number;
    pinchStartZoom: number;
    lastTapAt: number;
    activeMode: 'none' | 'swipe' | 'pan' | 'pinch';
  }>({
    swipeStartX: 0,
    swipeStartY: 0,
    panStartX: 0,
    panStartY: 0,
    initialPanX: 0,
    initialPanY: 0,
    pinchStartDist: 0,
    pinchStartZoom: 1,
    lastTapAt: 0,
    activeMode: 'none',
  });

  const safeIdx = clamp(currentIdx, 0, Math.max(0, slices.length - 1));
  const current = slices[safeIdx];

  const resetZoom = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const triggerSlideAnim = useCallback((dir: 'from-right' | 'from-left') => {
    if (slideAnimTimerRef.current !== null) {
      window.clearTimeout(slideAnimTimerRef.current);
    }
    setSlideAnim(dir);
    slideAnimTimerRef.current = window.setTimeout(() => {
      slideAnimTimerRef.current = null;
      setSlideAnim('none');
    }, 280);
  }, []);

  const goPrev = useCallback(() => {
    if (slices.length <= 1) return;
    resetZoom();
    setDragOffsetX(0);
    setCurrentIdx((i) => (i > 0 ? i - 1 : slices.length - 1));
    triggerSlideAnim('from-left');
  }, [slices.length, resetZoom, triggerSlideAnim]);

  const goNext = useCallback(() => {
    if (slices.length <= 1) return;
    resetZoom();
    setDragOffsetX(0);
    setCurrentIdx((i) => (i < slices.length - 1 ? i + 1 : 0));
    triggerSlideAnim('from-right');
  }, [slices.length, resetZoom, triggerSlideAnim]);

  useEffect(() => {
    const updateSize = () => {
      setViewportSize({ w: window.innerWidth || 1, h: window.innerHeight || 1 });
    };
    updateSize();
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, []);

  useEffect(() => {
    const onFsChange = () => {
      const fsActive = Boolean(document.fullscreenElement);
      setIsFullscreen(fsActive);
      if (!fsActive) {
        const ori = screen.orientation as ScreenOrientation & { unlock?: () => void };
        try {
          ori?.unlock?.();
        } catch {
          // ignore
        }
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowLeft') {
        goPrev();
      } else if (e.key === 'ArrowRight') {
        goNext();
      } else if (e.key === '+' || e.key === '=') {
        setZoom((z) => clamp(Number((z + 0.5).toFixed(2)), MIN_ZOOM, MAX_ZOOM));
      } else if (e.key === '-') {
        setZoom((z) => {
          const next = clamp(Number((z - 0.5).toFixed(2)), MIN_ZOOM, MAX_ZOOM);
          if (next <= 1) setPan({ x: 0, y: 0 });
          return next;
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [goNext, goPrev, onClose]);

  useEffect(() => {
    return () => {
      if (slideAnimTimerRef.current !== null) {
        window.clearTimeout(slideAnimTimerRef.current);
      }
      const ori = screen.orientation as ScreenOrientation & { unlock?: () => void };
      try {
        ori?.unlock?.();
      } catch {
        // ignore
      }
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, []);

  const toggleLandscapeFullscreen = async () => {
    const el = containerRef.current;
    if (!el) return;
    if (!isFullscreen && !forceLandscape) {
      let locked = false;
      try {
        if (typeof el.requestFullscreen === 'function') {
          await el.requestFullscreen();
        }
        const ori = screen.orientation as ScreenOrientation & {
          lock?: (o: string) => Promise<void>;
        };
        if (typeof ori?.lock === 'function') {
          await ori.lock('landscape');
          locked = true;
        }
      } catch {
        locked = false;
      }
      if (!locked && window.innerHeight > window.innerWidth) {
        setForceLandscape(true);
      }
      resetZoom();
    } else {
      setForceLandscape(false);
      const ori = screen.orientation as ScreenOrientation & { unlock?: () => void };
      try {
        ori?.unlock?.();
      } catch {
        // ignore
      }
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      }
      resetZoom();
    }
  };

  const handleSetNativeScale = () => {
    if (!current) return;
    const fitW = Math.min(viewportSize.w / current.width, 1);
    const fitH = Math.min((viewportSize.h - 110) / current.height, 1);
    const fitScale = Math.min(fitW, fitH);
    const targetZoom = fitScale > 0 ? clamp(1 / fitScale, 1, MAX_ZOOM) : 2;
    setZoom(Number(targetZoom.toFixed(2)));
    setPan({ x: 0, y: 0 });
  };

  const handleDownload = () => {
    if (!current) return;
    const safeTitle = (title || 'video-slice')
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .slice(0, 40);
    const safeTime = current.timeLabel.replace(/:/g, '-');
    const a = document.createElement('a');
    a.href = current.blobUrl;
    a.download = `${safeTitle}_${safeTime}_${current.width}x${current.height}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  if (!current) return null;

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label="原图切片浏览"
      className={`fixed inset-0 z-50 bg-black/95 text-white flex flex-col select-none ${
        forceLandscape ? 'overflow-hidden' : ''
      }`}
    >
      <style>{`
        @keyframes sfSliceInRight {
          from { opacity: 0.4; transform: translate3d(38px, 0, 0) scale(0.985); }
          to { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
        }
        @keyframes sfSliceInLeft {
          from { opacity: 0.4; transform: translate3d(-38px, 0, 0) scale(0.985); }
          to { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
        }
      `}</style>
      {/* Top Bar */}
      <div className="relative z-20 flex items-center justify-between gap-2 px-3 py-2.5 bg-gradient-to-b from-black/80 to-transparent">
        <div className="min-w-0 flex items-center gap-2 text-xs">
          <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono font-semibold tabular-nums shrink-0">
            {safeIdx + 1} / {slices.length}
          </span>
          <span className="rounded bg-blue-600/90 px-1.5 py-0.5 font-mono font-semibold tabular-nums shrink-0">
            {current.timeLabel}
          </span>
          <span className="font-mono text-[11px] text-white/80 truncate">
            {current.width}×{current.height} · {formatBlobSize(current.blobSizeBytes)}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {onJumpToTime && (
            <button
              type="button"
              onClick={() => {
                onJumpToTime(current.timeSeconds);
                onClose();
              }}
              className="hidden sm:inline-flex items-center gap-1 rounded-md bg-emerald-600/90 hover:bg-emerald-500 px-2 py-1 text-[11px] font-medium text-white transition-colors"
            >
              <Play className="w-3 h-3 fill-current" aria-hidden="true" />
              <span>从此播放</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleDownload}
            title="下载无损 PNG 原图"
            className="inline-flex items-center justify-center w-8 h-8 rounded-md bg-white/10 hover:bg-white/20 text-white transition-colors"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => void toggleLandscapeFullscreen()}
            title={isFullscreen || forceLandscape ? '退出横屏全屏' : '横屏全屏查看'}
            className="inline-flex items-center justify-center gap-1 h-8 px-2 rounded-md bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium transition-colors"
          >
            {isFullscreen || forceLandscape ? (
              <Minimize2 className="w-4 h-4" aria-hidden="true" />
            ) : (
              <>
                <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
                <RotateCw className="w-3 h-3" aria-hidden="true" />
              </>
            )}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭大图"
            className="inline-flex items-center justify-center w-8 h-8 rounded-md bg-white/10 hover:bg-white/25 text-white transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Main Image Stage */}
      <div
        className="relative flex-1 min-h-0 flex items-center justify-center overflow-hidden touch-none"
        onTouchStart={(e) => {
          const g = gestureRef.current;
          if (e.touches.length === 2) {
            const dx = e.touches[0].clientX - e.touches[1].clientX;
            const dy = e.touches[0].clientY - e.touches[1].clientY;
            g.pinchStartDist = Math.hypot(dx, dy);
            g.pinchStartZoom = zoom;
            g.activeMode = 'pinch';
            setIsGestureActive(true);
            setDragOffsetX(0);
            return;
          }
          if (e.touches.length === 1) {
            const t = e.touches[0];
            const now = Date.now();
            if (now - g.lastTapAt < 280) {
              g.lastTapAt = 0;
              setIsGestureActive(false);
              setDragOffsetX(0);
              if (zoom > 1.05) {
                resetZoom();
              } else {
                setZoom(2.5);
                setPan({ x: 0, y: 0 });
              }
              return;
            }
            g.lastTapAt = now;
            if (zoom > 1.05) {
              g.activeMode = 'pan';
              g.panStartX = t.clientX;
              g.panStartY = t.clientY;
              g.initialPanX = pan.x;
              g.initialPanY = pan.y;
              setIsGestureActive(true);
            } else {
              g.activeMode = 'swipe';
              g.swipeStartX = t.clientX;
              g.swipeStartY = t.clientY;
              setIsGestureActive(true);
            }
          }
        }}
        onTouchMove={(e) => {
          const g = gestureRef.current;
          if (g.activeMode === 'pinch' && e.touches.length === 2 && g.pinchStartDist > 0) {
            const dx = e.touches[0].clientX - e.touches[1].clientX;
            const dy = e.touches[0].clientY - e.touches[1].clientY;
            const dist = Math.hypot(dx, dy);
            const nextZoom = clamp(g.pinchStartZoom * (dist / g.pinchStartDist), MIN_ZOOM, MAX_ZOOM);
            setZoom(Number(nextZoom.toFixed(2)));
            if (nextZoom <= 1.02) setPan({ x: 0, y: 0 });
          } else if (g.activeMode === 'pan' && e.touches.length === 1) {
            const t = e.touches[0];
            setPan({
              x: g.initialPanX + (t.clientX - g.panStartX),
              y: g.initialPanY + (t.clientY - g.panStartY),
            });
          } else if (g.activeMode === 'swipe' && e.touches.length === 1 && slices.length > 1) {
            const t = e.touches[0];
            const dx = t.clientX - g.swipeStartX;
            const dy = t.clientY - g.swipeStartY;
            if (Math.abs(dx) > Math.abs(dy) * 0.8) {
              setDragOffsetX(clamp(dx * 0.72, -160, 160));
            }
          }
        }}
        onTouchEnd={(e) => {
          const g = gestureRef.current;
          setIsGestureActive(false);
          if (g.activeMode === 'swipe' && e.changedTouches.length === 1) {
            const t = e.changedTouches[0];
            const dx = t.clientX - g.swipeStartX;
            const dy = t.clientY - g.swipeStartY;
            setDragOffsetX(0);
            if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.15) {
              if (dx < 0) goNext();
              else goPrev();
            }
          }
          g.activeMode = 'none';
        }}
        onTouchCancel={() => {
          gestureRef.current.activeMode = 'none';
          setIsGestureActive(false);
          setDragOffsetX(0);
        }}
        onPointerDown={(e) => {
          if (e.pointerType !== 'mouse' || e.button !== 0 || zoom <= 1.05) return;
          const g = gestureRef.current;
          g.activeMode = 'pan';
          g.panStartX = e.clientX;
          g.panStartY = e.clientY;
          g.initialPanX = pan.x;
          g.initialPanY = pan.y;
          setIsGestureActive(true);
        }}
        onPointerMove={(e) => {
          if (e.pointerType !== 'mouse') return;
          const g = gestureRef.current;
          if (g.activeMode !== 'pan') return;
          setPan({
            x: g.initialPanX + (e.clientX - g.panStartX),
            y: g.initialPanY + (e.clientY - g.panStartY),
          });
        }}
        onPointerUp={(e) => {
          if (e.pointerType === 'mouse') {
            gestureRef.current.activeMode = 'none';
            setIsGestureActive(false);
          }
        }}
        onWheel={(e) => {
          if (e.ctrlKey || zoom > 1) {
            e.preventDefault();
            const delta = e.deltaY < 0 ? 0.25 : -0.25;
            setZoom((z) => {
              const next = clamp(Number((z + delta).toFixed(2)), MIN_ZOOM, MAX_ZOOM);
              if (next <= 1.02) setPan({ x: 0, y: 0 });
              return next;
            });
          }
        }}
      >
        <div
          key={current.id}
          className={`flex items-center justify-center w-full h-full will-change-transform ${
            isGestureActive
              ? 'transition-none'
              : 'transition-[transform,opacity] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]'
          }`}
          style={{
            opacity: dragOffsetX !== 0 ? Math.max(0.55, 1 - Math.abs(dragOffsetX) / 260) : 1,
            transform: forceLandscape
              ? `rotate(90deg) scale(${zoom}) translate3d(${pan.x}px, ${pan.y + dragOffsetX}px, 0)`
              : `translate3d(${pan.x + dragOffsetX}px, ${pan.y}px, 0) scale(${zoom})`,
            animation:
              slideAnim === 'from-right'
                ? 'sfSliceInRight 260ms cubic-bezier(0.22, 1, 0.36, 1)'
                : slideAnim === 'from-left'
                  ? 'sfSliceInLeft 260ms cubic-bezier(0.22, 1, 0.36, 1)'
                  : undefined,
          }}
        >
          <img
            src={current.blobUrl}
            alt={`切片 #${current.index} · ${current.timeLabel}`}
            draggable={false}
            className={`${
              forceLandscape
                ? 'max-h-[96vw] max-w-[82vh]'
                : 'max-h-full max-w-full'
            } object-contain select-none`}
          />
        </div>

        {/* Left / Right Nav Buttons */}
        {slices.length > 1 && (
          <>
            <button
              type="button"
              onClick={goPrev}
              aria-label="上一张切片"
              className="absolute left-2 sm:left-4 top-1/2 -translate-y-1/2 z-20 inline-flex items-center justify-center w-9 h-9 rounded-full bg-black/45 hover:bg-black/75 border border-white/15 text-white transition-colors"
            >
              <ChevronLeft className="w-5 h-5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={goNext}
              aria-label="下一张切片"
              className="absolute right-2 sm:right-4 top-1/2 -translate-y-1/2 z-20 inline-flex items-center justify-center w-9 h-9 rounded-full bg-black/45 hover:bg-black/75 border border-white/15 text-white transition-colors"
            >
              <ChevronRight className="w-5 h-5" aria-hidden="true" />
            </button>
          </>
        )}
      </div>

      {/* Bottom Zoom & Strip Controls */}
      <div className="relative z-20 flex flex-wrap items-center justify-center gap-1.5 px-3 py-2.5 bg-gradient-to-t from-black/80 to-transparent text-[11px]">
        <button
          type="button"
          onClick={() =>
            setZoom((z) => {
              const next = clamp(Number((z - 0.5).toFixed(2)), MIN_ZOOM, MAX_ZOOM);
              if (next <= 1.02) setPan({ x: 0, y: 0 });
              return next;
            })
          }
          aria-label="缩小"
          className="inline-flex items-center justify-center w-7 h-7 rounded bg-white/10 hover:bg-white/20 text-white"
        >
          <ZoomOut className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
        <span className="font-mono tabular-nums text-white/90 min-w-[44px] text-center">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={() => setZoom((z) => clamp(Number((z + 0.5).toFixed(2)), MIN_ZOOM, MAX_ZOOM))}
          aria-label="放大"
          className="inline-flex items-center justify-center w-7 h-7 rounded bg-white/10 hover:bg-white/20 text-white"
        >
          <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={resetZoom}
          className="rounded bg-white/10 hover:bg-white/20 px-2 py-1 text-[11px] font-medium text-white"
        >
          适应屏幕
        </button>
        <button
          type="button"
          onClick={handleSetNativeScale}
          className="rounded bg-white/10 hover:bg-white/20 px-2 py-1 text-[11px] font-medium text-white"
        >
          1:1 原图
        </button>
        {onJumpToTime && (
          <button
            type="button"
            onClick={() => {
              onJumpToTime(current.timeSeconds);
              onClose();
            }}
            className="sm:hidden inline-flex items-center gap-1 rounded bg-emerald-600/90 hover:bg-emerald-500 px-2 py-1 text-[11px] font-medium text-white"
          >
            <Play className="w-3 h-3 fill-current" aria-hidden="true" />
            <span>从此播放</span>
          </button>
        )}
      </div>
    </div>
  );
}

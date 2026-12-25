import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';

interface HistoryBottomSheetProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  count?: number;
  children: ReactNode;
}

const OPEN_SHEET_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)';
const CLOSE_SHEET_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
const OPEN_DURATION_MS = 380;
const CLOSE_DURATION_MS = 250;

/**
 * Ultra-smooth GPU-composited bottom sheet drawer for Watch History:
 * - Glides seamlessly upward from the bottom edge while fading smoothly from transparent.
 * - Uses transform: translate3d(...) scale(...) + opacity ONLY (zero layout reflows).
 * - Keeps children mounted once opened so repeat opens have zero mount/image-decode jitter.
 * - Top edge grip supports fluid 1:1 swipe-down dismiss with gradual opacity fade and spring-back.
 */
export function HistoryBottomSheet({
  open,
  onClose,
  title = '观看历史',
  count,
  children,
}: HistoryBottomSheetProps) {
  const [hasEverOpened, setHasEverOpened] = useState(open);
  const [childrenReady, setChildrenReady] = useState(open);
  const [isRendered, setIsRendered] = useState(open);
  const [isEntered, setIsEntered] = useState(false);

  const sheetRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    lastY: number;
    lastTime: number;
    vy: number;
    dy: number;
  } | null>(null);

  const clearTimers = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
  }, []);

  // Synchronize open / close lifecycle smoothly with guaranteed first-frame offscreen paint
  useEffect(() => {
    clearTimers();
    if (open) {
      closingRef.current = false;
      setHasEverOpened(true);
      setIsRendered(true);
      setIsEntered(false);

      // Ensure inline styles from any prior drag are reset cleanly before animating in
      const sheet = sheetRef.current;
      const backdrop = backdropRef.current;
      if (sheet) {
        sheet.style.transition = 'none';
        sheet.style.transform = 'translate3d(0, 100%, 0) scale(0.985)';
        sheet.style.opacity = '0';
        sheet.style.willChange = 'transform, opacity';
      }
      if (backdrop) {
        backdrop.style.transition = 'none';
        backdrop.style.opacity = '0';
        backdrop.style.willChange = 'opacity';
      }

      let raf1 = 0;
      let raf2 = 0;
      raf1 = window.requestAnimationFrame(() => {
        // Double rAF guarantees the browser paints the transparent offscreen frame first
        raf2 = window.requestAnimationFrame(() => {
          const s = sheetRef.current;
          const b = backdropRef.current;
          if (s) {
            s.style.transition = `transform ${OPEN_DURATION_MS}ms ${OPEN_SHEET_EASING}, opacity ${Math.round(OPEN_DURATION_MS * 0.78)}ms ease-out`;
            s.style.transform = 'translate3d(0, 0, 0) scale(1)';
            s.style.opacity = '1';
          }
          if (b) {
            b.style.transition = `opacity ${Math.round(OPEN_DURATION_MS * 0.85)}ms ease-out`;
            b.style.opacity = '1';
          }
          setIsEntered(true);
          // Mount heavy list on frame 2 on very first open so initial slide stays locked at 60/120fps
          if (!childrenReady) {
            window.setTimeout(() => setChildrenReady(true), 40);
          }
          settleTimerRef.current = window.setTimeout(() => {
            settleTimerRef.current = null;
            if (sheetRef.current) {
              sheetRef.current.style.willChange = 'auto';
              sheetRef.current.style.transition = '';
            }
            if (backdropRef.current) {
              backdropRef.current.style.willChange = 'auto';
              backdropRef.current.style.transition = '';
            }
          }, OPEN_DURATION_MS + 40);
        });
      });

      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }

    // Animate out smoothly
    setIsEntered(false);
    const sheet = sheetRef.current;
    const backdrop = backdropRef.current;
    if (sheet) {
      sheet.style.willChange = 'transform, opacity';
      sheet.style.transition = `transform ${CLOSE_DURATION_MS}ms ${CLOSE_SHEET_EASING}, opacity ${Math.round(CLOSE_DURATION_MS * 0.85)}ms ease-out`;
      sheet.style.transform = 'translate3d(0, 100%, 0) scale(0.985)';
      sheet.style.opacity = '0';
    }
    if (backdrop) {
      backdrop.style.willChange = 'opacity';
      backdrop.style.transition = `opacity ${Math.round(CLOSE_DURATION_MS * 0.88)}ms ease-out`;
      backdrop.style.opacity = '0';
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setIsRendered(false);
      if (sheetRef.current) {
        sheetRef.current.style.willChange = 'auto';
        sheetRef.current.style.transition = '';
      }
      if (backdropRef.current) {
        backdropRef.current.style.willChange = 'auto';
        backdropRef.current.style.transition = '';
      }
    }, CLOSE_DURATION_MS + 20);
  }, [open, childrenReady, clearTimers]);

  useEffect(() => clearTimers, [clearTimers]);

  // Body scroll lock + Escape key close only while open
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const applyDragVisuals = useCallback((dy: number) => {
    const sheet = sheetRef.current;
    const backdrop = backdropRef.current;
    const sheetH = Math.max(320, sheet?.offsetHeight || window.innerHeight * 0.84);
    const ratio = Math.max(0, Math.min(1, dy / (sheetH * 0.72)));

    if (sheet) {
      const scale = dy > 0 ? 1 - ratio * 0.025 : 1;
      const sheetOpacity = dy > 0 ? Math.max(0, 1 - ratio * 0.72) : 1;
      sheet.style.transform = `translate3d(0, ${dy.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
      sheet.style.opacity = sheetOpacity.toFixed(3);
    }
    if (backdrop) {
      backdrop.style.opacity = Math.max(0, 1 - ratio).toFixed(3);
    }
  }, []);

  const finishDrag = useCallback((shouldClose: boolean) => {
    if (dragRafRef.current !== null) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    const sheet = sheetRef.current;
    const backdrop = backdropRef.current;

    if (shouldClose) {
      closingRef.current = true;
      if (sheet) {
        sheet.style.transition = `transform 220ms ${CLOSE_SHEET_EASING}, opacity 200ms ease-out`;
        sheet.style.transform = 'translate3d(0, 100%, 0) scale(0.985)';
        sheet.style.opacity = '0';
      }
      if (backdrop) {
        backdrop.style.transition = 'opacity 200ms ease-out';
        backdrop.style.opacity = '0';
      }
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        onCloseRef.current();
      }, 210);
      return;
    }

    // Smooth elastic settle back to open position
    if (sheet) {
      sheet.style.transition = `transform 280ms ${OPEN_SHEET_EASING}, opacity 220ms ease-out`;
      sheet.style.transform = 'translate3d(0, 0, 0) scale(1)';
      sheet.style.opacity = '1';
    }
    if (backdrop) {
      backdrop.style.transition = 'opacity 240ms ease-out';
      backdrop.style.opacity = '1';
    }
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null;
      if (sheetRef.current) {
        sheetRef.current.style.willChange = 'auto';
        sheetRef.current.style.transition = '';
      }
      if (backdropRef.current) {
        backdropRef.current.style.willChange = 'auto';
        backdropRef.current.style.transition = '';
      }
    }, 300);
  }, []);

  // Window-level pointer listeners while dragging so fast downward swipes never lose tracking
  const detachDragListenersRef = useRef<(() => void) | null>(null);

  const handleGripPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || closingRef.current) return;
      if ((e.target as HTMLElement).closest('button')) return;
      clearTimers();

      const now = performance.now();
      dragRef.current = {
        pointerId: e.pointerId,
        startY: e.clientY,
        lastY: e.clientY,
        lastTime: now,
        vy: 0,
        dy: 0,
      };
      if (sheetRef.current) {
        sheetRef.current.style.transition = 'none';
        sheetRef.current.style.willChange = 'transform, opacity';
      }
      if (backdropRef.current) {
        backdropRef.current.style.transition = 'none';
        backdropRef.current.style.willChange = 'opacity';
      }

      const onMove = (ev: PointerEvent) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== ev.pointerId) return;
        const rawDy = ev.clientY - drag.startY;
        const dy = rawDy >= 0 ? rawDy : rawDy * 0.14;
        const t = performance.now();
        const dt = Math.max(4, t - drag.lastTime);
        const instVy = (ev.clientY - drag.lastY) / dt;
        drag.vy = drag.vy * 0.45 + instVy * 0.55;
        drag.lastY = ev.clientY;
        drag.lastTime = t;
        drag.dy = dy;

        if (dragRafRef.current === null) {
          dragRafRef.current = window.requestAnimationFrame(() => {
            dragRafRef.current = null;
            if (dragRef.current) {
              applyDragVisuals(dragRef.current.dy);
            }
          });
        }
      };

      const onEnd = (ev: PointerEvent) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== ev.pointerId) return;
        const shouldClose = drag.dy > 84 || drag.vy > 0.38;
        dragRef.current = null;
        detachDragListenersRef.current?.();
        detachDragListenersRef.current = null;
        finishDrag(shouldClose);
      };

      detachDragListenersRef.current?.();
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onEnd, { passive: true });
      window.addEventListener('pointercancel', onEnd, { passive: true });
      detachDragListenersRef.current = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
      };
    },
    [clearTimers, applyDragVisuals, finishDrag]
  );

  useEffect(() => {
    return () => {
      detachDragListenersRef.current?.();
      detachDragListenersRef.current = null;
    };
  }, []);

  if (!hasEverOpened) return null;

  return (
    <div
      role="dialog"
      aria-modal={open ? 'true' : undefined}
      aria-hidden={!isRendered}
      aria-label={title}
      data-testid="history-bottom-sheet"
      data-state={open && isEntered ? 'open' : 'closed'}
      className={`fixed inset-0 z-50 flex items-end justify-center ${
        isRendered ? 'pointer-events-auto visible' : 'pointer-events-none invisible'
      }`}
    >
      {/* Dimmed backdrop — pure opacity fade, no expensive blur */}
      <div
        ref={backdropRef}
        onClick={onClose}
        className="absolute inset-0 bg-slate-950/42"
        style={{ opacity: 0 }}
      />

      {/* Bottom-docked smooth rounded sheet */}
      <div
        ref={sheetRef}
        style={{
          opacity: 0,
          transform: 'translate3d(0, 100%, 0) scale(0.985)',
          transformOrigin: 'bottom center',
        }}
        className="relative z-10 w-full max-w-5xl max-h-[87dvh] bg-slate-50 rounded-t-[20px] shadow-[0_-12px_40px_rgba(15,23,42,0.18)] border-t border-x border-slate-200/80 flex flex-col overflow-hidden"
      >
        {/* Top draggable grip header */}
        <div
          onPointerDown={handleGripPointerDown}
          className="relative shrink-0 pt-3 pb-2.5 px-4 bg-white border-b border-slate-100 flex items-center justify-between select-none touch-none cursor-grab active:cursor-grabbing"
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-2 left-1/2 -translate-x-1/2 h-1 w-10 rounded-full bg-slate-300/90"
          />
          <div className="flex items-center gap-2 min-w-0 pt-1">
            <span className="text-sm font-bold text-slate-900 tracking-tight">{title}</span>
            {typeof count === 'number' && (
              <span className="px-1.5 py-0.5 text-[10px] font-mono tabular-nums rounded-md bg-slate-100 text-slate-600">
                {count} 条
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 pt-1">
            <span className="text-[10.5px] text-slate-400 hidden sm:inline">
              下滑顶部可收起
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭观看历史"
              className="h-7 w-7 inline-flex items-center justify-center rounded-full text-slate-500 hover:text-slate-900 hover:bg-slate-100 active:scale-95 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable watch history content */}
        <div
          ref={scrollAreaRef}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 sm:px-5 pt-3 pb-[max(2rem,env(safe-area-inset-bottom))]"
        >
          {childrenReady ? (
            children
          ) : (
            <div className="py-12 flex items-center justify-center text-xs text-slate-400">
              正在载入历史记录...
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

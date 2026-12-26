import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { hasDrawerCrossedRegionCenter } from '../lib/pipGeometry';

interface HistoryBottomSheetProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  count?: number;
  children: ReactNode;
}

/**
 * Ultra-smooth GPU-composited bottom sheet drawer for Watch History:
 * - Matches VideoTitleInfoCard's gentle near-top emergence animation: starts just below its upper
 *   resting edge, softly floats upward while fading in and gently expanding (0.986 -> 1) over 420ms.
 * - Uses rAF-driven transform: translate3d(...) scale(...) + opacity ONLY (zero layout reflows).
 * - Keeps children mounted once opened so repeat opens have zero mount/image-decode jitter.
 * - Dragging downward from the header or top of the scroll area tracks 1:1 on GPU; releasing once
 *   the card's top edge crosses the horizontal midpoint smoothly dismisses the drawer.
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

  const offsetYRef = useRef(0);
  const opacityRef = useRef(0);
  const scaleRef = useRef(0.986);
  const backdropOpacityRef = useRef(0);
  const animRafRef = useRef<number | null>(null);
  const closingRef = useRef(false);
  const closedByGestureRef = useRef(false);
  const childrenReadyRef = useRef(open);
  const detachDragListenersRef = useRef<(() => void) | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const stopAnim = useCallback(() => {
    if (animRafRef.current !== null) {
      window.cancelAnimationFrame(animRafRef.current);
      animRafRef.current = null;
    }
  }, []);

  const getSheetHeight = useCallback(() => {
    const measured = sheetRef.current?.offsetHeight || 0;
    if (measured >= 200) return measured;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 760;
    return Math.max(280, Math.round(vh * 0.87));
  }, []);

  // Gentle near-top travel distance — emerges softly from just beneath the drawer's resting top edge
  const getNearTopStartY = useCallback(() => {
    const sheetH = getSheetHeight();
    return Math.min(132, Math.max(76, Math.round(sheetH * 0.22)));
  }, [getSheetHeight]);

  const applySheetVisual = useCallback(
    (
      offsetY: number,
      sheetOpacityOverride?: number,
      scaleOverride?: number,
      backdropOpacityOverride?: number
    ) => {
      const sheetH = getSheetHeight();
      const clampedY = Math.max(0, Math.min(sheetH, offsetY));
      offsetYRef.current = clampedY;

      const dragProgress = Math.max(0, Math.min(1, clampedY / sheetH));
      const sheetOpacity =
        typeof sheetOpacityOverride === 'number'
          ? Math.max(0, Math.min(1, sheetOpacityOverride))
          : dragProgress > 0.42
            ? Math.max(0.15, 1 - ((dragProgress - 0.42) / 0.58) * 0.85)
            : 1;
      const scale =
        typeof scaleOverride === 'number'
          ? scaleOverride
          : 1 - dragProgress * 0.014;
      const backdropOpacity =
        typeof backdropOpacityOverride === 'number'
          ? Math.max(0, Math.min(1, backdropOpacityOverride))
          : Math.max(0, Math.min(1, 1 - dragProgress * 1.15));

      opacityRef.current = sheetOpacity;
      scaleRef.current = scale;
      backdropOpacityRef.current = backdropOpacity;

      const sheet = sheetRef.current;
      if (sheet) {
        sheet.style.transform = `translate3d(0, ${clampedY.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
        sheet.style.opacity = sheetOpacity.toFixed(3);
      }
      const backdrop = backdropRef.current;
      if (backdrop) {
        backdrop.style.opacity = backdropOpacity.toFixed(3);
      }
    },
    [getSheetHeight]
  );

  const animateSheetTo = useCallback(
    (
      targetY: number,
      opts?: {
        closeOnDone?: boolean;
        notifyParentOnDone?: boolean;
        durationMs?: number;
        targetOpacity?: number;
        targetScale?: number;
        targetBackdropOpacity?: number;
        gentleEnter?: boolean;
      }
    ) => {
      stopAnim();
      const startY = offsetYRef.current;
      const startOpacity = opacityRef.current;
      const startScale = scaleRef.current;
      const startBackdrop = backdropOpacityRef.current;
      const targetOpacity = opts?.targetOpacity ?? (opts?.closeOnDone ? 0 : 1);
      const targetScale = opts?.targetScale ?? (opts?.closeOnDone ? 0.985 : 1);
      const targetBackdrop = opts?.targetBackdropOpacity ?? (opts?.closeOnDone ? 0 : 1);

      const sheetH = getSheetHeight();
      const distance = Math.abs(targetY - startY);
      const durationMs =
        opts?.durationMs ??
        Math.max(280, Math.min(400, Math.round((distance / Math.max(1, sheetH)) * 240 + 210)));

      const finish = () => {
        if (sheetRef.current) {
          sheetRef.current.style.willChange = 'auto';
        }
        if (backdropRef.current) {
          backdropRef.current.style.willChange = 'auto';
        }
        if (opts?.closeOnDone) {
          closingRef.current = false;
          setIsEntered(false);
          setIsRendered(false);
          if (opts.notifyParentOnDone) {
            closedByGestureRef.current = true;
            onCloseRef.current();
          }
        }
      };

      if (distance < 0.5 && Math.abs(targetOpacity - startOpacity) < 0.01) {
        applySheetVisual(targetY, targetOpacity, targetScale, targetBackdrop);
        finish();
        return;
      }

      closingRef.current = Boolean(opts?.closeOnDone);
      if (sheetRef.current) {
        sheetRef.current.style.willChange = 'transform, opacity';
      }
      if (backdropRef.current) {
        backdropRef.current.style.willChange = 'opacity';
      }
      const startedAt = performance.now();

      const step = (now: number) => {
        const rawT = Math.min(1, (now - startedAt) / durationMs);
        // Velvety unhurried ease-out curve (identical to VideoTitleInfoCard drawer)
        const eased = 1 - Math.pow(1 - rawT, opts?.gentleEnter ? 2.65 : 2.5);
        const curY = startY + (targetY - startY) * eased;
        const curScale = startScale + (targetScale - startScale) * eased;
        const opacityT = opts?.gentleEnter
          ? Math.min(1, Math.pow(rawT, 0.72) * 1.16)
          : opts?.closeOnDone
            ? Math.min(1, Math.pow(rawT, 0.85))
            : eased;
        const curOpacity = startOpacity + (targetOpacity - startOpacity) * opacityT;
        const curBackdrop = startBackdrop + (targetBackdrop - startBackdrop) * eased;
        applySheetVisual(curY, curOpacity, curScale, curBackdrop);
        if (rawT < 1) {
          animRafRef.current = window.requestAnimationFrame(step);
        } else {
          animRafRef.current = null;
          finish();
        }
      };
      animRafRef.current = window.requestAnimationFrame(step);
    },
    [stopAnim, getSheetHeight, applySheetVisual]
  );

  // Trigger mount synchronously when open flips true
  useEffect(() => {
    if (open) {
      closedByGestureRef.current = false;
      closingRef.current = false;
      setHasEverOpened(true);
      setIsRendered(true);
    }
  }, [open]);

  // Synchronous placement just beneath the upper resting edge BEFORE first paint -> silky upward emergence!
  useLayoutEffect(() => {
    if (!open || !hasEverOpened || !isRendered) return;
    stopAnim();
    detachDragListenersRef.current?.();
    closingRef.current = false;

    const startY = getNearTopStartY();
    applySheetVisual(startY, 0, 0.986, 0);
    setIsEntered(false);

    let childTimer: number | null = null;
    const raf = window.requestAnimationFrame(() => {
      setIsEntered(true);
      animateSheetTo(0, {
        durationMs: 420,
        targetOpacity: 1,
        targetScale: 1,
        targetBackdropOpacity: 1,
        gentleEnter: true,
      });
      if (!childrenReadyRef.current) {
        childTimer = window.setTimeout(() => {
          childrenReadyRef.current = true;
          setChildrenReady(true);
        }, 40);
      }
    });

    return () => {
      window.cancelAnimationFrame(raf);
      if (childTimer !== null) window.clearTimeout(childTimer);
    };
  }, [open, hasEverOpened, isRendered, stopAnim, getNearTopStartY, applySheetVisual, animateSheetTo]);

  // Animate out softly when parent flips open -> false (Close button / backdrop / Escape)
  useEffect(() => {
    if (open || !isRendered) return;
    if (closedByGestureRef.current) {
      closedByGestureRef.current = false;
      setIsEntered(false);
      setIsRendered(false);
      return;
    }
    detachDragListenersRef.current?.();
    setIsEntered(false);
    const gentleExitY = Math.min(168, Math.max(96, Math.round(getSheetHeight() * 0.28)));
    animateSheetTo(gentleExitY, {
      closeOnDone: true,
      durationMs: 340,
      targetOpacity: 0,
      targetScale: 0.984,
      targetBackdropOpacity: 0,
    });
  }, [open, isRendered, getSheetHeight, animateSheetTo]);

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

  // Drag-anywhere downward on the history drawer -> dismisses once top edge crosses sheet horizontal midpoint
  const handleSheetPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || closingRef.current) return;
      const target = e.target as HTMLElement;
      if (target.closest('button, input, textarea, select, a, [data-no-drawer-drag="true"]')) {
        return;
      }

      stopAnim();
      const pointerId = e.pointerId;
      const scrollEl = scrollAreaRef.current;
      const startedInScroll = Boolean(scrollEl && scrollEl.contains(target));

      const drag = {
        pointerId,
        startX: e.clientX,
        startY: e.clientY,
        effectiveStartY: e.clientY,
        baseOffsetY: offsetYRef.current,
        active: false,
      };

      let moveRaf: number | null = null;
      let latestEv: PointerEvent | null = null;

      const processMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const dx = ev.clientX - drag.startX;
        const dy = ev.clientY - drag.startY;

        if (!drag.active) {
          // Inside scrolled list, let normal vertical scroll run until scrollTop reaches 0
          if (startedInScroll && scrollEl && scrollEl.scrollTop > 1) {
            drag.effectiveStartY = ev.clientY;
            return;
          }
          const effDy = ev.clientY - drag.effectiveStartY;
          if (effDy > 5 && Math.abs(effDy) >= Math.abs(dx) * 0.85) {
            drag.active = true;
            drag.effectiveStartY = ev.clientY;
            drag.baseOffsetY = offsetYRef.current;
            if (sheetRef.current) {
              sheetRef.current.style.willChange = 'transform, opacity';
            }
            if (backdropRef.current) {
              backdropRef.current.style.willChange = 'opacity';
            }
          } else if (dy < -8) {
            // Upward gesture belongs to content scrolling
            return;
          } else {
            return;
          }
        }

        const nextOffsetY = Math.max(0, drag.baseOffsetY + (ev.clientY - drag.effectiveStartY));
        applySheetVisual(nextOffsetY);
      };

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        latestEv = ev;
        if (moveRaf === null) {
          moveRaf = window.requestAnimationFrame(() => {
            moveRaf = null;
            if (latestEv) {
              const cur = latestEv;
              latestEv = null;
              processMove(cur);
            }
          });
        }
      };

      const preventTouchScroll = (te: TouchEvent) => {
        if (!te.cancelable) return;
        if (drag.active) {
          te.preventDefault();
          return;
        }
        if (te.touches.length === 1) {
          const touch = te.touches[0];
          const tdy = touch.clientY - drag.effectiveStartY;
          const tdx = touch.clientX - drag.startX;
          const atTop = !startedInScroll || !scrollEl || scrollEl.scrollTop <= 1;
          if (atTop && tdy > 2 && Math.abs(tdy) >= Math.abs(tdx) * 0.75) {
            te.preventDefault();
          }
        }
      };

      const cleanup = () => {
        if (moveRaf !== null) {
          window.cancelAnimationFrame(moveRaf);
          moveRaf = null;
        }
        latestEv = null;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
        window.removeEventListener('touchmove', preventTouchScroll);
        detachDragListenersRef.current = null;
      };

      const onEnd = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (moveRaf !== null) {
          window.cancelAnimationFrame(moveRaf);
          moveRaf = null;
        }
        if (latestEv) {
          const last = latestEv;
          latestEv = null;
          processMove(last);
        }
        cleanup();
        if (!drag.active) return;

        const sheetH = getSheetHeight();
        const shouldClose = hasDrawerCrossedRegionCenter(offsetYRef.current, sheetH);
        if (shouldClose) {
          animateSheetTo(sheetH, {
            closeOnDone: true,
            notifyParentOnDone: true,
            durationMs: 340,
            targetOpacity: 0,
            targetScale: 0.985,
            targetBackdropOpacity: 0,
          });
        } else {
          animateSheetTo(0, {
            durationMs: 320,
            targetOpacity: 1,
            targetScale: 1,
            targetBackdropOpacity: 1,
          });
        }
      };

      detachDragListenersRef.current?.();
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onEnd, { passive: true });
      window.addEventListener('pointercancel', onEnd, { passive: true });
      window.addEventListener('touchmove', preventTouchScroll, { passive: false });
      detachDragListenersRef.current = cleanup;
    },
    [stopAnim, applySheetVisual, getSheetHeight, animateSheetTo]
  );

  useEffect(() => {
    return () => {
      stopAnim();
      detachDragListenersRef.current?.();
      detachDragListenersRef.current = null;
    };
  }, [stopAnim]);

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

      {/* Bottom-docked smooth rounded sheet — matches VideoTitleInfoCard emergence & drag-halfway dismiss */}
      <div
        ref={sheetRef}
        onPointerDown={handleSheetPointerDown}
        style={{
          opacity: 0,
          transform: 'translate3d(0, 96px, 0) scale(0.986)',
          transformOrigin: 'top center',
        }}
        className="relative z-10 w-full max-w-5xl max-h-[87dvh] bg-slate-50 rounded-t-[20px] shadow-[0_-12px_40px_rgba(15,23,42,0.18)] border-t border-x border-slate-200/80 ring-1 ring-slate-900/5 flex flex-col overflow-hidden"
      >
        {/* Top draggable grip header */}
        <div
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
              向下滑动过半可收起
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

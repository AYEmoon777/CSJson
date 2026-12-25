import { useEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';

interface HistoryBottomSheetProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  count?: number;
  children: ReactNode;
}

/**
 * GPU-composited bottom sheet drawer for Watch History:
 * - Slides smoothly up from the bottom edge.
 * - Dragging downward from the top grabber edge follows the finger and
 *   swiftly dismisses with fade-out once pulled past threshold (or snaps back).
 */
export function HistoryBottomSheet({
  open,
  onClose,
  title = '观看历史',
  count,
  children,
}: HistoryBottomSheetProps) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    lastY: number;
    lastTime: number;
    vy: number;
    dy: number;
  } | null>(null);

  useEffect(() => {
    if (open) {
      setMounted(true);
      let raf1 = 0;
      let raf2 = 0;
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
          if (sheetRef.current) {
            sheetRef.current.style.transition = '';
            sheetRef.current.style.transform = '';
          }
          if (backdropRef.current) {
            backdropRef.current.style.transition = '';
            backdropRef.current.style.opacity = '';
          }
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }

    setVisible(false);
    const timer = window.setTimeout(() => {
      setMounted(false);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!mounted) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [mounted, onClose]);

  function handleGripPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;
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
    }
    if (backdropRef.current) {
      backdropRef.current.style.transition = 'none';
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }
  }

  function handleGripPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const rawDy = e.clientY - drag.startY;
    const dy = rawDy >= 0 ? rawDy : rawDy * 0.14;
    const now = performance.now();
    const dt = Math.max(4, now - drag.lastTime);
    const instVy = (e.clientY - drag.lastY) / dt;
    drag.vy = drag.vy * 0.4 + instVy * 0.6;
    drag.lastY = e.clientY;
    drag.lastTime = now;
    drag.dy = dy;

    const sheet = sheetRef.current;
    if (sheet) {
      sheet.style.transform = `translate3d(0, ${Math.round(dy)}px, 0)`;
    }
    const backdrop = backdropRef.current;
    if (backdrop) {
      const h = Math.max(300, sheet?.offsetHeight || window.innerHeight * 0.8);
      const fade = Math.max(0, Math.min(1, 1 - Math.max(0, dy) / (h * 0.72)));
      backdrop.style.opacity = String(fade);
    }
  }

  function handleGripPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const shouldClose = drag.dy > 90 || drag.vy > 0.42;
    const sheet = sheetRef.current;
    const backdrop = backdropRef.current;

    if (shouldClose) {
      if (sheet) {
        sheet.style.transition = 'transform 190ms cubic-bezier(0.32, 0.72, 0, 1), opacity 180ms ease-out';
        sheet.style.transform = 'translate3d(0, 100%, 0)';
        sheet.style.opacity = '0';
      }
      if (backdrop) {
        backdrop.style.transition = 'opacity 180ms ease-out';
        backdrop.style.opacity = '0';
      }
      window.setTimeout(() => {
        onClose();
        if (sheet) {
          sheet.style.opacity = '';
          sheet.style.transition = '';
          sheet.style.transform = '';
        }
        if (backdrop) {
          backdrop.style.transition = '';
          backdrop.style.opacity = '';
        }
      }, 185);
      return;
    }

    // Spring swiftly back to open position
    if (sheet) {
      sheet.style.transition = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
      sheet.style.transform = 'translate3d(0, 0, 0)';
    }
    if (backdrop) {
      backdrop.style.transition = 'opacity 200ms ease-out';
      backdrop.style.opacity = '1';
    }
  }

  if (!mounted) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="history-bottom-sheet"
      className="fixed inset-0 z-50 flex items-end justify-center"
    >
      {/* Dimmed backdrop */}
      <div
        ref={backdropRef}
        onClick={onClose}
        style={{ willChange: 'opacity' }}
        className={`absolute inset-0 bg-slate-950/45 transition-opacity duration-200 ease-out ${
          visible ? 'opacity-100' : 'opacity-0'
        }`}
      />

      {/* Bottom-docked rounded sheet */}
      <div
        ref={sheetRef}
        style={{ willChange: 'transform, opacity' }}
        className={`relative z-10 w-full max-w-5xl max-h-[86dvh] bg-slate-50 rounded-t-2xl shadow-2xl border-t border-x border-slate-200/80 flex flex-col overflow-hidden transition-transform duration-240 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          visible ? 'translate-y-0' : 'translate-y-full'
        }`}
      >
        {/* Top draggable grip header */}
        <div
          onPointerDown={handleGripPointerDown}
          onPointerMove={handleGripPointerMove}
          onPointerUp={handleGripPointerUp}
          onPointerCancel={handleGripPointerUp}
          className="relative shrink-0 pt-2.5 pb-2 px-4 bg-white border-b border-slate-100 flex items-center justify-between select-none touch-none cursor-grab active:cursor-grabbing"
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1.5 left-1/2 -translate-x-1/2 h-1 w-10 rounded-full bg-slate-300"
          />
          <div className="flex items-center gap-2 min-w-0 pt-1">
            <span className="text-sm font-bold text-slate-900">{title}</span>
            {typeof count === 'number' && (
              <span className="px-1.5 py-0.5 text-[10px] font-mono tabular-nums rounded-md bg-slate-100 text-slate-600">
                {count} 条
              </span>
            )}
            <span className="text-[10.5px] text-slate-400 hidden sm:inline">
              按住顶部向下拖动可关闭
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭观看历史"
            className="mt-1 h-7 w-7 inline-flex items-center justify-center rounded-full text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable watch history content */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 sm:px-5 pt-3 pb-8">
          {children}
        </div>
      </div>
    </div>
  );
}

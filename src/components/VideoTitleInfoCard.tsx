import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
import { hasDrawerCrossedRegionCenter } from '../lib/pipGeometry';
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
  isActiveDocked?: boolean;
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
 * YouTube-style compact 2-line video title strip flush beneath the top-docked player:
 * - Default view shows ONLY a crisp 2-line clamped title (dragging downward still enters centered portrait fullscreen).
 * - Tapping the title smoothly slides a full-detail drawer up from the bottom of the screen to the player's bottom edge.
 * - Dragging downward from anywhere on the drawer tracks 1:1 on GPU; once the drawer's top edge crosses the horizontal
 *   midpoint between the docked player and the screen bottom, releasing smoothly dismisses the drawer.
 */
export function VideoTitleInfoCard({
  title,
  item,
  allItems,
  isActiveDocked = true,
  getDrawerTopPx,
  onUpdateTags,
  onOpenInWorkbench,
  onOpenInBrowser,
  onMinimize,
  onPullDownStart,
  onPullDownMove,
  onPullDownEnd,
}: VideoTitleInfoCardProps) {
  const [drawerMounted, setDrawerMounted] = useState(false);
  const [drawerTopPx, setDrawerTopPx] = useState(280);
  const [showTagEditor, setShowTagEditor] = useState(false);
  const [customTag, setCustomTag] = useState('');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [tagColorMap, setTagColorMap] = useState<Record<string, number>>(() => loadTagColorMap());

  const stripRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const tapTrackRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    startedAt: number;
    moved: boolean;
  } | null>(null);
  const lastPullEndAtRef = useRef(0);
  const lastOpenedAtRef = useRef(0);

  // Drawer GPU animation & drag refs (zero React re-renders during drag/animation!)
  const drawerSheetRef = useRef<HTMLDivElement | null>(null);
  const drawerBackdropRef = useRef<HTMLDivElement | null>(null);
  const drawerScrollRef = useRef<HTMLDivElement | null>(null);
  const drawerOffsetYRef = useRef(0);
  const drawerOpacityRef = useRef(0);
  const drawerScaleRef = useRef(0.986);
  const drawerTopPxRef = useRef(280);
  const drawerRafRef = useRef<number | null>(null);
  const drawerClosingRef = useRef(false);
  const detachDrawerDragRef = useRef<(() => void) | null>(null);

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

  const displayTitle = item?.title || title;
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

  const stopDrawerAnim = useCallback(() => {
    if (drawerRafRef.current !== null) {
      window.cancelAnimationFrame(drawerRafRef.current);
      drawerRafRef.current = null;
    }
  }, []);

  const getRegionHeight = useCallback(() => {
    const vh = typeof window !== 'undefined' ? window.innerHeight : 760;
    return Math.max(200, vh - drawerTopPxRef.current);
  }, []);

  // Gentle near-title travel distance (starts just below the 2-line video title strip rather than the far screen bottom)
  const getNearTitleStartY = useCallback(() => {
    const regionH = getRegionHeight();
    return Math.min(132, Math.max(76, Math.round(regionH * 0.22)));
  }, [getRegionHeight]);

  const applyDrawerVisual = useCallback(
    (offsetY: number, sheetOpacityOverride?: number, scaleOverride?: number, backdropOpacityOverride?: number) => {
      const regionH = getRegionHeight();
      const clampedY = Math.max(0, Math.min(regionH, offsetY));
      drawerOffsetYRef.current = clampedY;

      const dragProgress = Math.max(0, Math.min(1, clampedY / regionH));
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

      drawerOpacityRef.current = sheetOpacity;
      drawerScaleRef.current = scale;

      const sheet = drawerSheetRef.current;
      if (sheet) {
        sheet.style.transform = `translate3d(0, ${clampedY.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
        sheet.style.opacity = sheetOpacity.toFixed(3);
      }
      const backdrop = drawerBackdropRef.current;
      if (backdrop) {
        backdrop.style.opacity = backdropOpacity.toFixed(3);
      }
    },
    [getRegionHeight]
  );

  const animateDrawerTo = useCallback(
    (
      targetY: number,
      opts?: {
        closeOnDone?: boolean;
        durationMs?: number;
        targetOpacity?: number;
        targetScale?: number;
        targetBackdropOpacity?: number;
        gentleEnter?: boolean;
      }
    ) => {
      stopDrawerAnim();
      const startY = drawerOffsetYRef.current;
      const startOpacity = drawerOpacityRef.current;
      const startScale = drawerScaleRef.current;
      const startBackdrop = drawerBackdropRef.current
        ? parseFloat(drawerBackdropRef.current.style.opacity || '0') || 0
        : 0;
      const targetOpacity = opts?.targetOpacity ?? (opts?.closeOnDone ? 0 : 1);
      const targetScale = opts?.targetScale ?? (opts?.closeOnDone ? 0.985 : 1);
      const targetBackdrop = opts?.targetBackdropOpacity ?? (opts?.closeOnDone ? 0 : 1);

      const regionH = getRegionHeight();
      const distance = Math.abs(targetY - startY);
      const durationMs =
        opts?.durationMs ??
        Math.max(280, Math.min(400, Math.round((distance / Math.max(1, regionH)) * 240 + 210)));

      if (distance < 0.5 && Math.abs(targetOpacity - startOpacity) < 0.01) {
        applyDrawerVisual(targetY, targetOpacity, targetScale, targetBackdrop);
        if (opts?.closeOnDone) {
          drawerClosingRef.current = false;
          setDrawerMounted(false);
        }
        return;
      }

      drawerClosingRef.current = Boolean(opts?.closeOnDone);
      const sheet = drawerSheetRef.current;
      if (sheet) {
        sheet.style.willChange = 'transform, opacity';
      }
      const startedAt = performance.now();

      const step = (now: number) => {
        const rawT = Math.min(1, (now - startedAt) / durationMs);
        // Velvety unhurried ease-out curve (soft launch, silky settle, zero abrupt snap)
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
        applyDrawerVisual(curY, curOpacity, curScale, curBackdrop);
        if (rawT < 1) {
          drawerRafRef.current = window.requestAnimationFrame(step);
        } else {
          drawerRafRef.current = null;
          if (drawerSheetRef.current) {
            drawerSheetRef.current.style.willChange = 'auto';
          }
          if (opts?.closeOnDone) {
            drawerClosingRef.current = false;
            setDrawerMounted(false);
          }
        }
      };
      drawerRafRef.current = window.requestAnimationFrame(step);
    },
    [stopDrawerAnim, getRegionHeight, applyDrawerVisual]
  );

  const openDetailsDrawer = useCallback(() => {
    const now = performance.now();
    if (now - lastOpenedAtRef.current < 220) return;
    lastOpenedAtRef.current = now;

    const stripTop = stripRef.current?.getBoundingClientRect().top;
    const providedTop = getDrawerTopPx?.();
    const measuredTop =
      typeof providedTop === 'number' && Number.isFinite(providedTop) && providedTop > 40
        ? providedTop
        : typeof stripTop === 'number' && Number.isFinite(stripTop) && stripTop > 40
          ? Math.round(stripTop)
          : 280;
    const safeTop = Math.max(56, Math.min(window.innerHeight - 200, measuredTop));
    drawerTopPxRef.current = safeTop;
    setDrawerTopPx(safeTop);
    drawerClosingRef.current = false;
    if (drawerMounted) {
      animateDrawerTo(0, {
        durationMs: 360,
        targetOpacity: 1,
        targetScale: 1,
        targetBackdropOpacity: 1,
        gentleEnter: true,
      });
      return;
    }
    setDrawerMounted(true);
  }, [getDrawerTopPx, drawerMounted, animateDrawerTo]);

  const closeDetailsDrawer = useCallback(() => {
    if (!drawerMounted) return;
    detachDrawerDragRef.current?.();
    const gentleExitY = Math.min(168, Math.max(96, Math.round(getRegionHeight() * 0.28)));
    animateDrawerTo(gentleExitY, {
      closeOnDone: true,
      durationMs: 340,
      targetOpacity: 0,
      targetScale: 0.984,
      targetBackdropOpacity: 0,
    });
  }, [drawerMounted, animateDrawerTo, getRegionHeight]);

  // Synchronous placement just beneath the video title strip BEFORE first paint -> soft, unhurried upward emergence!
  useLayoutEffect(() => {
    if (!drawerMounted) return;
    const startY = getNearTitleStartY();
    applyDrawerVisual(startY, 0, 0.986, 0);
    const raf = window.requestAnimationFrame(() => {
      animateDrawerTo(0, {
        durationMs: 420,
        targetOpacity: 1,
        targetScale: 1,
        targetBackdropOpacity: 1,
        gentleEnter: true,
      });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [drawerMounted, getNearTitleStartY, applyDrawerVisual, animateDrawerTo]);

  // Close cleanly on Escape key
  useEffect(() => {
    if (!drawerMounted) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeDetailsDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerMounted, closeDetailsDrawer]);

  // Keep drawer aligned if viewport resizes while open
  useEffect(() => {
    if (!drawerMounted) return;
    const onResize = () => {
      const measuredTop = getDrawerTopPx?.();
      if (typeof measuredTop === 'number' && measuredTop > 0) {
        const safeTop = Math.max(56, Math.min(window.innerHeight - 180, measuredTop));
        drawerTopPxRef.current = safeTop;
        setDrawerTopPx(safeTop);
      }
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, [drawerMounted, getDrawerTopPx]);

  // Auto-close cleanly if player minimizes/closes
  useEffect(() => {
    if (!isActiveDocked && drawerMounted) {
      stopDrawerAnim();
      detachDrawerDragRef.current?.();
      drawerClosingRef.current = false;
      setDrawerMounted(false);
    }
  }, [isActiveDocked, drawerMounted, stopDrawerAnim]);

  // Cleanup any running drag / rAF on unmount
  useEffect(() => {
    return () => {
      stopDrawerAnim();
      detachDrawerDragRef.current?.();
    };
  }, [stopDrawerAnim]);

  // Drag-anywhere downward on the detail drawer card -> dismisses once top edge crosses region midpoint
  const handleDrawerPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || drawerClosingRef.current) return;
      const target = e.target as HTMLElement;
      if (target.closest('button, input, textarea, a, [data-no-drawer-drag="true"]')) return;

      stopDrawerAnim();
      const pointerId = e.pointerId;
      const scrollEl = drawerScrollRef.current;
      const startedInScroll = Boolean(scrollEl && scrollEl.contains(target));

      const drag = {
        pointerId,
        startX: e.clientX,
        startY: e.clientY,
        effectiveStartY: e.clientY,
        baseOffsetY: drawerOffsetYRef.current,
        active: false,
      };

      let moveRaf: number | null = null;
      let latestEv: PointerEvent | null = null;

      const processMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const dx = ev.clientX - drag.startX;
        const dy = ev.clientY - drag.startY;

        if (!drag.active) {
          // If inside scrolled content, let normal scrolling run until scrollTop reaches 0
          if (startedInScroll && scrollEl && scrollEl.scrollTop > 1) {
            drag.effectiveStartY = ev.clientY;
            return;
          }
          const effDy = ev.clientY - drag.effectiveStartY;
          if (effDy > 5 && Math.abs(effDy) >= Math.abs(dx) * 0.85) {
            drag.active = true;
            drag.effectiveStartY = ev.clientY;
            drag.baseOffsetY = drawerOffsetYRef.current;
            if (drawerSheetRef.current) {
              drawerSheetRef.current.style.willChange = 'transform';
            }
          } else if (dy < -8) {
            // Upward gesture is content scrolling, not drawer dismissal
            return;
          } else {
            return;
          }
        }

        const nextOffsetY = Math.max(0, drag.baseOffsetY + (ev.clientY - drag.effectiveStartY));
        applyDrawerVisual(nextOffsetY);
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
        detachDrawerDragRef.current = null;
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

        const regionH = getRegionHeight();
        const shouldClose = hasDrawerCrossedRegionCenter(drawerOffsetYRef.current, regionH);
        if (shouldClose) {
          animateDrawerTo(regionH, {
            closeOnDone: true,
            durationMs: 340,
            targetOpacity: 0,
            targetScale: 0.985,
            targetBackdropOpacity: 0,
          });
        } else {
          animateDrawerTo(0, {
            durationMs: 320,
            targetOpacity: 1,
            targetScale: 1,
            targetBackdropOpacity: 1,
          });
        }
      };

      detachDrawerDragRef.current?.();
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onEnd, { passive: true });
      window.addEventListener('pointercancel', onEnd, { passive: true });
      window.addEventListener('touchmove', preventTouchScroll, { passive: false });
      detachDrawerDragRef.current = cleanup;
    },
    [stopDrawerAnim, applyDrawerVisual, getRegionHeight, animateDrawerTo]
  );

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

  function handleStripPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button === 0) {
      tapTrackRef.current = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        startedAt: performance.now(),
        moved: false,
      };
    }
    onPullDownStart?.(e);
  }

  function handleStripPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const track = tapTrackRef.current;
    if (track && track.pointerId === e.pointerId && !track.moved) {
      // Generous 14px touch slop so normal thumb taps on Android 11 never misfire as drags
      if (Math.hypot(e.clientX - track.x, e.clientY - track.y) > 14) {
        track.moved = true;
      }
    }
    onPullDownMove?.(e);
  }

  function handleStripPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const track = tapTrackRef.current;
    tapTrackRef.current = null;
    onPullDownEnd?.(e);
    if (track && track.pointerId === e.pointerId) {
      if (track.moved) {
        lastPullEndAtRef.current = performance.now();
      } else if (performance.now() - track.startedAt < 500) {
        const target = e.target as HTMLElement;
        if (!target.closest('button, input, a')) {
          openDetailsDrawer();
        }
      }
    }
  }

  function handleStripPointerCancel(e: React.PointerEvent<HTMLDivElement>) {
    if (tapTrackRef.current?.moved) {
      lastPullEndAtRef.current = performance.now();
    }
    tapTrackRef.current = null;
    onPullDownEnd?.(e);
  }

  function handleStripClick(e: React.MouseEvent<HTMLDivElement>) {
    if (performance.now() - lastPullEndAtRef.current < 280) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, input, a')) return;
    openDetailsDrawer();
  }

  const detailDrawer =
    drawerMounted && typeof document !== 'undefined'
      ? createPortal(
          <div
            data-testid="yt-video-detail-drawer-root"
            style={{ top: `${drawerTopPx}px` }}
            className="fixed left-0 right-0 bottom-0 z-[46] overflow-hidden"
          >
            {/* Soft scrim over history region below docked player */}
            <div
              ref={drawerBackdropRef}
              onClick={closeDetailsDrawer}
              className="absolute inset-0 bg-slate-950/32"
              style={{ opacity: 0 }}
            />

            {/* Smoothly emerging detail sheet anchored flush beneath the docked video player */}
            <div
              ref={drawerSheetRef}
              data-testid="yt-video-detail-drawer"
              onPointerDown={handleDrawerPointerDown}
              className="relative h-full w-full bg-white rounded-t-2xl border-t border-slate-200/75 shadow-[0_-10px_34px_rgba(15,23,42,0.14)] flex flex-col overflow-hidden select-none origin-top"
              style={{ transform: 'translate3d(0, 96px, 0) scale(0.986)', opacity: 0 }}
            >
              {/* Top grab handle & header */}
              <div className="shrink-0 px-4 sm:px-6 pt-2.5 pb-2.5 border-b border-slate-100 touch-none cursor-grab active:cursor-grabbing">
                <div className="flex justify-center mb-2">
                  <span
                    aria-hidden="true"
                    className="block h-1 w-10 rounded-full bg-slate-300"
                  />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[15px] font-bold text-slate-900">视频详情</h3>
                  <button
                    type="button"
                    data-testid="yt-detail-drawer-close-btn"
                    onClick={closeDetailsDrawer}
                    aria-label="关闭视频详情"
                    className="h-8 w-8 inline-flex items-center justify-center rounded-full text-slate-500 hover:bg-slate-100 hover:text-slate-900 transition-colors"
                  >
                    <X className="w-4.5 h-4.5" />
                  </button>
                </div>
              </div>

              {/* Scrollable full details content */}
              <div
                ref={drawerScrollRef}
                className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-4 space-y-4 select-text"
              >
                {/* Full untruncated video title */}
                <div>
                  <h2 className="text-[16px] sm:text-[17px] font-bold text-slate-900 leading-snug break-words">
                    {displayTitle}
                  </h2>
                  {(siteLabel || hostLabel || item?.lastWatchedAt) && (
                    <p className="mt-1.5 text-xs text-slate-500 leading-relaxed">
                      {[
                        siteLabel
                          ? `${siteLabel}${hostLabel && hostLabel !== siteLabel ? ` (${hostLabel})` : ''}`
                          : hostLabel,
                        item?.lastWatchedAt ? `${formatRelativeWatchTime(item.lastWatchedAt)}观看` : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}
                </div>

                {/* Key metrics strip */}
                {item && (
                  <div className="grid grid-cols-3 gap-2">
                    <div className="rounded-xl bg-slate-50 border border-slate-200/70 px-3 py-2 text-center">
                      <div className="text-[14px] font-bold font-mono tabular-nums text-slate-900">
                        {item.completed ? '100%' : hasDur ? `${progressPct}%` : '--'}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-0.5">观看进度</div>
                    </div>
                    <div className="rounded-xl bg-slate-50 border border-slate-200/70 px-3 py-2 text-center">
                      <div className="text-[14px] font-bold font-mono tabular-nums text-slate-900">
                        {typeof item.watchCount === 'number' && item.watchCount > 0 ? item.watchCount : 1}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-0.5">累计观看</div>
                    </div>
                    <div className="rounded-xl bg-slate-50 border border-slate-200/70 px-3 py-2 text-center">
                      <div className="text-[13px] font-bold text-slate-900 truncate">
                        {item.resolutionLabel || item.streamType?.toUpperCase() || '视频流'}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-0.5">视频规格</div>
                    </div>
                  </div>
                )}

                {/* Structured metadata card */}
                <div className="rounded-xl border border-slate-200/80 bg-slate-50/75 px-3.5 py-3 text-xs text-slate-700 leading-relaxed space-y-2">
                  {progressText && (
                    <div className="space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-slate-500 shrink-0">观看进度</span>
                        <span className="font-mono tabular-nums text-slate-800 text-right">{progressText}</span>
                      </div>
                      {hasDur && (
                        <div className="h-1.5 w-full rounded-full bg-slate-200/80 overflow-hidden">
                          <div
                            className="h-full rounded-full bg-blue-600"
                            style={{ width: `${item?.completed ? 100 : progressPct}%` }}
                          />
                        </div>
                      )}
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
                      <span className="text-slate-600 text-right font-mono text-[11px] tabular-nums">
                        {lastWatchedFull ? `最近 ${lastWatchedFull}` : ''}
                        {firstWatchedFull && firstWatchedFull !== lastWatchedFull ? ` · 首次 ${firstWatchedFull}` : ''}
                      </span>
                    </div>
                  )}
                  {notesText.length > 0 && (
                    <div className="pt-2 mt-1 border-t border-slate-200/70 space-y-1">
                      <div className="text-[11px] font-semibold text-slate-500">视频简介与备注</div>
                      {notesText.map((line, idx) => (
                        <p key={idx} className="text-xs text-slate-700 leading-relaxed break-words">
                          {line}
                        </p>
                      ))}
                    </div>
                  )}
                  {shareUrl && (
                    <div className="pt-2 mt-1 border-t border-slate-200/70 flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-500">
                        {shareUrl}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleCopyUrl()}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-100 text-[11px] font-medium text-slate-700 shrink-0 transition-colors"
                      >
                        {copiedUrl ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                        <span>{copiedUrl ? '已复制' : '复制'}</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* Custom colored tags section */}
                {item && onUpdateTags && (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-700">分类标签</span>
                      <button
                        type="button"
                        onClick={() => {
                          setShowTagEditor((v) => !v);
                          window.setTimeout(() => inputRef.current?.focus(), 60);
                        }}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-600 hover:border-blue-400 hover:text-blue-600 transition-colors"
                      >
                        <Tag className="w-3 h-3" />
                        <span>{showTagEditor ? '收起编辑' : '编辑标签'}</span>
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {currentTags.length === 0 ? (
                        <span className="text-xs text-slate-400">暂无分类标签</span>
                      ) : (
                        currentTags.map((tag) => {
                          const token = getTagColorToken(tag, tagColorMap);
                          return (
                            <button
                              key={normalizeTagKey(tag)}
                              type="button"
                              onClick={() => handleToggleTag(tag)}
                              title="点击移除该标签"
                              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium ${token.badge} transition-opacity hover:opacity-85`}
                            >
                              <span>{tag}</span>
                              <X className="w-3 h-3 opacity-80" />
                            </button>
                          );
                        })
                      )}
                    </div>

                    {showTagEditor && (
                      <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3 space-y-2.5">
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
                                className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-[11px] font-medium transition-colors ${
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
                            className="flex-1 min-w-0 h-8 px-2.5 rounded-lg border border-slate-200 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/25 focus:border-blue-500"
                          />
                          <button
                            type="button"
                            onClick={handleAddCustomTag}
                            className="inline-flex items-center gap-1 h-8 px-3 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium transition-colors shrink-0"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>添加</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Secondary quick actions */}
                <div className="flex flex-wrap items-center gap-2 pt-1 pb-4">
                  {item && onOpenInWorkbench && (
                    <button
                      type="button"
                      onClick={() => {
                        closeDetailsDrawer();
                        onOpenInWorkbench(item);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 transition-colors"
                    >
                      <Wrench className="w-3.5 h-3.5" />
                      <span>在工坊中查看</span>
                    </button>
                  )}
                  {onOpenInBrowser && (
                    <button
                      type="button"
                      onClick={() => {
                        closeDetailsDrawer();
                        onOpenInBrowser();
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 transition-colors"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>打开原网页</span>
                    </button>
                  )}
                  {onMinimize && (
                    <button
                      type="button"
                      onClick={() => {
                        closeDetailsDrawer();
                        onMinimize();
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 transition-colors"
                    >
                      <ChevronDown className="w-3.5 h-3.5" />
                      <span>收起为小窗</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <div
        ref={stripRef}
        data-testid="yt-title-info-card"
        role="button"
        tabIndex={0}
        aria-expanded={drawerMounted}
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
        className="relative z-10 bg-white border-b border-slate-200/90 px-3.5 sm:px-6 py-2.5 select-none touch-none cursor-pointer hover:bg-slate-50/70 active:bg-slate-100/80 transition-colors"
      >
        <div className="max-w-7xl mx-auto flex items-start justify-between gap-2.5">
          <h2 className="min-w-0 flex-1 text-[14.5px] sm:text-[15.5px] font-bold text-slate-900 leading-[1.35] line-clamp-2 break-words">
            {displayTitle}
          </h2>
          <span
            aria-hidden="true"
            className="h-6 w-6 inline-flex items-center justify-center rounded-full bg-slate-100/80 text-slate-500 shrink-0 mt-0.5 transition-transform duration-300"
            style={{ transform: drawerMounted ? 'rotate(180deg)' : 'rotate(0deg)' }}
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </span>
        </div>
      </div>

      {detailDrawer}
    </>
  );
}

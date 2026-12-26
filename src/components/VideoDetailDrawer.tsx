import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Tag,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { hasDrawerCrossedRegionCenter } from '../lib/pipGeometry';
import { formatEpisodeBadgeLabel, matchEpisodeLocation } from '../lib/seriesTemplate';
import type { SeriesCatalog, SeriesEpisodeItem } from '../types/cloudstream';
import { SeriesEpisodePanel } from './SeriesEpisodePanel';
import {
  collectHistoryTags,
  DEFAULT_HISTORY_PRESET_TAGS,
  formatHistoryTime,
  formatRelativeWatchTime,
  getHistoryItemSiteLabel,
  getResumeTargetPageUrl,
  getTagColorToken,
  loadTagColorMap,
  normalizeTagKey,
  normalizeTagName,
  resolveTagColorIndex,
  saveTagColorMap,
  type WatchHistoryItem,
} from '../lib/watchHistory';

export interface VideoDetailDrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  item?: WatchHistoryItem | null;
  allItems: WatchHistoryItem[];
  globalProxyEnabled?: boolean;
  /** Optional top offset in px (e.g. docked player bottom edge). Omit for standard bottom-sheet height. */
  getAnchorTopPx?: () => number | undefined;
  onUpdateTags?: (id: string, tags: string[]) => void;
  onResumePlay?: (
    item: WatchHistoryItem,
    options?: { fromStart?: boolean; forceRefresh?: boolean }
  ) => void;
  onOpenInWorkbench?: (item: WatchHistoryItem) => void;
  onOpenInBrowser?: (url: string, useProxy?: boolean) => void;
  onMinimize?: () => void;
  onDeleteItem?: (id: string) => void;
  /** Optional custom poster preview element rendered next to the full title (used for list cards). */
  posterPreview?: React.ReactNode;
  /** Optional series catalog (source lines + episodes) rendered inline inside the drawer for direct switching. */
  seriesCatalog?: SeriesCatalog;
  activeEpisodeUrl?: string;
  cachedEpisodeUrls?: Set<string>;
  busyEpisodeUrls?: Set<string>;
  onSelectEpisode?: (
    episode: SeriesEpisodeItem,
    sourceLabel: string
  ) => void | Promise<boolean>;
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

function formatCaptureMethodLabel(method?: string): string {
  if (!method) return '';
  if (/browser|sniff/i.test(method)) return '后台静默抓流';
  if (/verify/i.test(method)) return '人机验证捕获';
  if (/static|direct/i.test(method)) return '直链解析';
  return method;
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

/**
 * Unified portal-rendered Video Detail Drawer shared between:
 * 1) Top-docked player's YouTube-style VideoTitleInfoCard
 * 2) Watch History list cards (both in HistoryBottomSheet and companion docked list)
 *
 * Always portals to document.body at z-[70] so CSS transforms on parent sheets/panels never trap
 * `position: fixed` positioning or hijack pointer gestures. Uses identical near-top silky GPU
 * emergence animation (420ms ease-out) and drag-anywhere-downward-past-midpoint dismiss physics.
 */
export function VideoDetailDrawer({
  open,
  onClose,
  title,
  item,
  allItems,
  globalProxyEnabled = false,
  getAnchorTopPx,
  onUpdateTags,
  onResumePlay,
  onOpenInWorkbench,
  onOpenInBrowser,
  onMinimize,
  onDeleteItem,
  posterPreview,
  seriesCatalog,
  activeEpisodeUrl,
  cachedEpisodeUrls,
  busyEpisodeUrls,
  onSelectEpisode,
}: VideoDetailDrawerProps) {
  const [mounted, setMounted] = useState(open);
  const [anchorTopPx, setAnchorTopPx] = useState<number>(() => {
    const vh = typeof window !== 'undefined' ? window.innerHeight : 760;
    return Math.max(64, Math.round(vh * 0.14));
  });
  const [customTag, setCustomTag] = useState('');
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tagColorMap, setTagColorMap] = useState<Record<string, number>>(() => loadTagColorMap());
  const [snapshotItem, setSnapshotItem] = useState<WatchHistoryItem | null>(item || null);
  const [snapshotTitle, setSnapshotTitle] = useState<string>(title);

  // GPU animation & drag refs (zero React re-renders during drag/animation)
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const offsetYRef = useRef(0);
  const opacityRef = useRef(0);
  const scaleRef = useRef(0.986);
  const backdropOpacityRef = useRef(0);
  const anchorTopPxRef = useRef(anchorTopPx);
  const rafRef = useRef<number | null>(null);
  const closingRef = useRef(false);
  const closedByGestureRef = useRef(false);
  const detachDragRef = useRef<(() => void) | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const getAnchorTopPxRef = useRef(getAnchorTopPx);
  getAnchorTopPxRef.current = getAnchorTopPx;

  // Keep live snapshot while open so exit animation never flashes empty
  useEffect(() => {
    if (open) {
      if (item !== undefined) setSnapshotItem(item || null);
      if (title) setSnapshotTitle(title);
      setConfirmDelete(false);
    }
  }, [open, item, title]);

  const activeItem = open ? item ?? snapshotItem : snapshotItem;
  const displayTitle = activeItem?.title || (open ? title : snapshotTitle) || '视频详情';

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

  const computeAnchorTop = useCallback(() => {
    const vh = typeof window !== 'undefined' ? window.innerHeight : 760;
    const provided = getAnchorTopPxRef.current?.();
    if (typeof provided === 'number' && Number.isFinite(provided) && provided > 40) {
      return Math.max(56, Math.min(vh - 200, Math.round(provided)));
    }
    return Math.max(64, Math.min(vh - 260, Math.round(vh * 0.14)));
  }, []);

  const stopAnim = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const getRegionHeight = useCallback(() => {
    const vh = typeof window !== 'undefined' ? window.innerHeight : 760;
    return Math.max(220, vh - anchorTopPxRef.current);
  }, []);

  const getNearTopStartY = useCallback(() => {
    const regionH = getRegionHeight();
    return Math.min(132, Math.max(76, Math.round(regionH * 0.22)));
  }, [getRegionHeight]);

  const applyVisual = useCallback(
    (
      offsetY: number,
      sheetOpacityOverride?: number,
      scaleOverride?: number,
      backdropOpacityOverride?: number
    ) => {
      const regionH = getRegionHeight();
      const clampedY = Math.max(0, Math.min(regionH, offsetY));
      offsetYRef.current = clampedY;

      const dragProgress = Math.max(0, Math.min(1, clampedY / regionH));
      const sheetOpacity =
        typeof sheetOpacityOverride === 'number'
          ? Math.max(0, Math.min(1, sheetOpacityOverride))
          : dragProgress > 0.42
            ? Math.max(0.15, 1 - ((dragProgress - 0.42) / 0.58) * 0.85)
            : 1;
      const scale =
        typeof scaleOverride === 'number' ? scaleOverride : 1 - dragProgress * 0.014;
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
    [getRegionHeight]
  );

  const animateTo = useCallback(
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

      const regionH = getRegionHeight();
      const distance = Math.abs(targetY - startY);
      const durationMs =
        opts?.durationMs ??
        Math.max(280, Math.min(400, Math.round((distance / Math.max(1, regionH)) * 240 + 210)));

      const finish = () => {
        if (sheetRef.current) sheetRef.current.style.willChange = 'auto';
        if (backdropRef.current) backdropRef.current.style.willChange = 'auto';
        if (opts?.closeOnDone) {
          closingRef.current = false;
          setMounted(false);
          if (opts.notifyParentOnDone) {
            closedByGestureRef.current = true;
            onCloseRef.current();
          }
        }
      };

      if (distance < 0.5 && Math.abs(targetOpacity - startOpacity) < 0.01) {
        applyVisual(targetY, targetOpacity, targetScale, targetBackdrop);
        finish();
        return;
      }

      closingRef.current = Boolean(opts?.closeOnDone);
      if (sheetRef.current) sheetRef.current.style.willChange = 'transform, opacity';
      if (backdropRef.current) backdropRef.current.style.willChange = 'opacity';
      const startedAt = performance.now();

      const step = (now: number) => {
        const rawT = Math.min(1, (now - startedAt) / durationMs);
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
        applyVisual(curY, curOpacity, curScale, curBackdrop);
        if (rawT < 1) {
          rafRef.current = window.requestAnimationFrame(step);
        } else {
          rafRef.current = null;
          finish();
        }
      };
      rafRef.current = window.requestAnimationFrame(step);
    },
    [stopAnim, getRegionHeight, applyVisual]
  );

  // Mount when open turns true
  useEffect(() => {
    if (open) {
      closedByGestureRef.current = false;
      closingRef.current = false;
      const nextTop = computeAnchorTop();
      anchorTopPxRef.current = nextTop;
      setAnchorTopPx(nextTop);
      setMounted(true);
    }
  }, [open, computeAnchorTop]);

  // Synchronous pre-paint placement -> silky near-top upward emergence
  useLayoutEffect(() => {
    if (!open || !mounted) return;
    stopAnim();
    detachDragRef.current?.();
    closingRef.current = false;

    const nextTop = computeAnchorTop();
    anchorTopPxRef.current = nextTop;
    setAnchorTopPx(nextTop);

    const startY = getNearTopStartY();
    applyVisual(startY, 0, 0.986, 0);
    const raf = window.requestAnimationFrame(() => {
      animateTo(0, {
        durationMs: 420,
        targetOpacity: 1,
        targetScale: 1,
        targetBackdropOpacity: 1,
        gentleEnter: true,
      });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, mounted, stopAnim, computeAnchorTop, getNearTopStartY, applyVisual, animateTo]);

  // Animate out softly when parent sets open -> false
  useEffect(() => {
    if (open || !mounted) return;
    if (closedByGestureRef.current) {
      closedByGestureRef.current = false;
      setMounted(false);
      return;
    }
    detachDragRef.current?.();
    const gentleExitY = Math.min(168, Math.max(96, Math.round(getRegionHeight() * 0.28)));
    animateTo(gentleExitY, {
      closeOnDone: true,
      durationMs: 340,
      targetOpacity: 0,
      targetScale: 0.984,
      targetBackdropOpacity: 0,
    });
  }, [open, mounted, getRegionHeight, animateTo]);

  // Escape key close
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  // Keep aligned on viewport resize
  useEffect(() => {
    if (!mounted) return;
    const onResize = () => {
      const nextTop = computeAnchorTop();
      anchorTopPxRef.current = nextTop;
      setAnchorTopPx(nextTop);
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, [mounted, computeAnchorTop]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopAnim();
      detachDragRef.current?.();
    };
  }, [stopAnim]);

  // Drag-anywhere downward -> dismisses once top edge crosses region midpoint
  const handleDrawerPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || closingRef.current) return;
      const target = e.target as HTMLElement;
      if (target.closest('button, input, textarea, select, a, [data-no-drawer-drag="true"]')) {
        return;
      }

      stopAnim();
      const pointerId = e.pointerId;
      const scrollEl = scrollRef.current;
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
          if (startedInScroll && scrollEl && scrollEl.scrollTop > 1) {
            drag.effectiveStartY = ev.clientY;
            return;
          }
          const effDy = ev.clientY - drag.effectiveStartY;
          if (effDy > 5 && Math.abs(effDy) >= Math.abs(dx) * 0.85) {
            drag.active = true;
            drag.effectiveStartY = ev.clientY;
            drag.baseOffsetY = offsetYRef.current;
            if (sheetRef.current) sheetRef.current.style.willChange = 'transform, opacity';
            if (backdropRef.current) backdropRef.current.style.willChange = 'opacity';
          } else if (dy < -8) {
            return;
          } else {
            return;
          }
        }

        const nextOffsetY = Math.max(0, drag.baseOffsetY + (ev.clientY - drag.effectiveStartY));
        applyVisual(nextOffsetY);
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
        detachDragRef.current = null;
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
        const shouldClose = hasDrawerCrossedRegionCenter(offsetYRef.current, regionH);
        if (shouldClose) {
          animateTo(regionH, {
            closeOnDone: true,
            notifyParentOnDone: true,
            durationMs: 340,
            targetOpacity: 0,
            targetScale: 0.985,
            targetBackdropOpacity: 0,
          });
        } else {
          animateTo(0, {
            durationMs: 320,
            targetOpacity: 1,
            targetScale: 1,
            targetBackdropOpacity: 1,
          });
        }
      };

      detachDragRef.current?.();
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onEnd, { passive: true });
      window.addEventListener('pointercancel', onEnd, { passive: true });
      window.addEventListener('touchmove', preventTouchScroll, { passive: false });
      detachDragRef.current = cleanup;
    },
    [stopAnim, applyVisual, getRegionHeight, animateTo]
  );

  function ensureTagColor(tagName: string) {
    const res = resolveTagColorIndex(tagName, tagColorMap);
    if (res.changed) {
      setTagColorMap(res.updatedMap);
      saveTagColorMap(res.updatedMap);
    }
  }

  function handleToggleTag(tagName: string) {
    if (!activeItem || !onUpdateTags) return;
    const clean = normalizeTagName(tagName);
    if (!clean) return;
    const key = normalizeTagKey(clean);
    const current = activeItem.tags || [];
    if (current.some((t) => normalizeTagKey(t) === key)) {
      onUpdateTags(
        activeItem.id,
        current.filter((t) => normalizeTagKey(t) !== key)
      );
      return;
    }
    ensureTagColor(clean);
    onUpdateTags(activeItem.id, [...current, clean]);
  }

  function handleAddCustomTag() {
    if (!activeItem || !onUpdateTags) return;
    const clean = normalizeTagName(customTag);
    if (!clean) return;
    const key = normalizeTagKey(clean);
    const current = activeItem.tags || [];
    if (!current.some((t) => normalizeTagKey(t) === key)) {
      ensureTagColor(clean);
      onUpdateTags(activeItem.id, [...current, clean]);
    }
    setCustomTag('');
  }

  async function handleCopy(field: string, value?: string) {
    if (!value) return;
    const ok = await copyTextSafe(value);
    if (ok) {
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((cur) => (cur === field ? null : cur));
      }, 1800);
    }
  }

  const activeEpisodeBadge = useMemo(() => {
    const matchedLoc = seriesCatalog
      ? matchEpisodeLocation(seriesCatalog, activeEpisodeUrl || seriesCatalog.activeEpisodeUrl)
      : null;
    const matchedEpLabel = matchedLoc
      ? seriesCatalog!.sources[matchedLoc.sourceIdx]?.episodes[matchedLoc.episodeIdx]?.label
      : undefined;
    return formatEpisodeBadgeLabel(matchedEpLabel || activeItem?.episodeLabel);
  }, [seriesCatalog, activeEpisodeUrl, activeItem?.episodeLabel]);

  if (!mounted || typeof document === 'undefined') return null;

  const currentTags = activeItem?.tags || [];
  const siteLabel = activeItem ? getHistoryItemSiteLabel(activeItem) : '';
  const hostLabel = extractHostname(
    activeItem?.pageUrl || activeItem?.detailUrl || activeItem?.siteUrl || activeItem?.embedUrl
  );
  const hasDur = Boolean(activeItem && activeItem.durationSeconds > 0);
  const progressPct =
    hasDur && activeItem
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round(
              (activeItem.progressRatio || activeItem.currentTimeSeconds / activeItem.durationSeconds) *
                100
            )
          )
        )
      : 0;
  const remainingSec =
    activeItem && hasDur && !activeItem.completed && activeItem.durationSeconds > activeItem.currentTimeSeconds
      ? activeItem.durationSeconds - activeItem.currentTimeSeconds
      : 0;

  const specSummary = (() => {
    if (!activeItem) return '';
    const parts: string[] = [];
    if (activeItem.resolutionLabel) parts.push(activeItem.resolutionLabel);
    if (activeItem.streamType) parts.push(activeItem.streamType.toUpperCase());
    if (globalProxyEnabled && activeItem.useProxy !== false) parts.push('代理通道');
    else if (activeItem.useProxy === true) parts.push('代理通道');
    else if (activeItem.useProxy === false) parts.push('直连通道');
    if (activeItem.requiresChallenge) parts.push('需人机验证');
    return parts.join(' · ');
  })();

  const lineSummary = (() => {
    if (!activeItem) return '';
    const parts: string[] = [];
    const epBadge = formatEpisodeBadgeLabel(activeItem.episodeLabel) || activeEpisodeBadge;
    if (epBadge) parts.push(epBadge);
    if (activeItem.lineName) parts.push(activeItem.lineName);
    if (activeItem.serverLabel && activeItem.serverLabel !== activeItem.lineName) {
      parts.push(activeItem.serverLabel);
    }
    return parts.join(' · ');
  })();

  const captureSummary = (() => {
    if (!activeItem) return '';
    const parts: string[] = [];
    const srcText = formatSourceLabel(activeItem.lastSource);
    if (srcText) parts.push(srcText);
    const methodText = formatCaptureMethodLabel(activeItem.captureMethod);
    if (methodText && methodText !== srcText) parts.push(methodText);
    return parts.join(' · ');
  })();

  const notesText = (activeItem?.notes || []).map((n) => n.trim()).filter(Boolean);
  const pageUrl = activeItem ? getResumeTargetPageUrl(activeItem) : '';
  const links: Array<{
    key: string;
    label: string;
    value: string;
    canOpenBrowser?: boolean;
  }> = [];
  if (pageUrl) links.push({ key: 'pageUrl', label: '原页面', value: pageUrl, canOpenBrowser: true });
  if (activeItem?.streamUrl) links.push({ key: 'streamUrl', label: '直链', value: activeItem.streamUrl });
  if (activeItem?.referer) links.push({ key: 'referer', label: 'Referer', value: activeItem.referer });

  const lastWatchedFull = formatDateTimeShort(activeItem?.lastWatchedAt);
  const firstWatchedFull = formatDateTimeShort(activeItem?.firstWatchedAt);
  const isDockedAnchor = Boolean(getAnchorTopPx);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${displayTitle} 视频详情`}
      data-testid="yt-video-detail-drawer-root"
      style={{ top: `${anchorTopPx}px` }}
      className="fixed left-0 right-0 bottom-0 z-[70] overflow-hidden flex justify-center"
    >
      {/* Soft dim backdrop */}
      <div
        ref={backdropRef}
        onClick={() => onCloseRef.current()}
        className="absolute inset-0 bg-slate-950/38"
        style={{ opacity: 0 }}
      />

      {/* Unified smoothly emerging detail drawer */}
      <div
        ref={sheetRef}
        data-testid="yt-video-detail-drawer"
        onPointerDown={handleDrawerPointerDown}
        className={`relative h-full w-full ${
          isDockedAnchor ? '' : 'max-w-2xl'
        } bg-white rounded-t-2xl border-t border-slate-200/75 shadow-[0_-10px_34px_rgba(15,23,42,0.18)] flex flex-col overflow-hidden select-none origin-top`}
        style={{ transform: 'translate3d(0, 96px, 0) scale(0.986)', opacity: 0 }}
      >
        {/* Top grab handle & header */}
        <div className="shrink-0 px-4 sm:px-6 pt-2.5 pb-2.5 border-b border-slate-100 touch-none cursor-grab active:cursor-grabbing">
          <div className="flex justify-center mb-2">
            <span aria-hidden="true" className="block h-1 w-10 rounded-full bg-slate-300" />
          </div>
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[15px] font-bold text-slate-900">视频详情</h3>
            <button
              type="button"
              data-testid="yt-detail-drawer-close-btn"
              onClick={() => onCloseRef.current()}
              aria-label="关闭视频详情"
              className="h-8 w-8 inline-flex items-center justify-center rounded-full text-slate-500 hover:bg-slate-100 hover:text-slate-900 transition-colors"
            >
              <X className="w-4.5 h-4.5" />
            </button>
          </div>
        </div>

        {/* Scrollable unified detail content */}
        <div
          ref={scrollRef}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-4 space-y-4 select-text"
        >
          {/* Title hero (with optional compact cover preview for list cards) */}
          <div className="flex items-start gap-3">
            {posterPreview && <div className="shrink-0">{posterPreview}</div>}
            <div className="min-w-0 flex-1">
              <h2 className="text-[15.5px] sm:text-[17px] font-bold text-slate-900 leading-snug break-words">
                {displayTitle}
              </h2>
              {(siteLabel || hostLabel || activeItem?.lastWatchedAt) && (
                <p className="mt-1.5 text-xs text-slate-500 leading-relaxed">
                  {[
                    siteLabel
                      ? `${siteLabel}${hostLabel && hostLabel !== siteLabel ? ` (${hostLabel})` : ''}`
                      : hostLabel,
                    activeItem?.lastWatchedAt
                      ? `${formatRelativeWatchTime(activeItem.lastWatchedAt)}观看`
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              )}
              {activeItem && (
                <div className="mt-2 flex items-center flex-wrap gap-1">
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-semibold leading-none ${
                      activeItem.completed
                        ? 'bg-emerald-50 text-emerald-700'
                        : 'bg-blue-50 text-blue-700'
                    }`}
                  >
                    {activeItem.completed ? '已看完' : hasDur ? `进度 ${progressPct}%` : '待观看'}
                  </span>
                  {activeEpisodeBadge && (
                    <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-semibold font-mono leading-none">
                      {activeEpisodeBadge}
                    </span>
                  )}
                  {activeItem.resolutionLabel && (
                    <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-mono leading-none">
                      {activeItem.resolutionLabel}
                    </span>
                  )}
                  {activeItem.streamType && (
                    <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-mono uppercase leading-none">
                      {activeItem.streamType}
                    </span>
                  )}
                  {globalProxyEnabled && activeItem.useProxy !== false && (
                    <span className="px-1.5 py-0.5 rounded bg-violet-50 text-violet-700 text-[10px] font-semibold leading-none">
                      代理
                    </span>
                  )}
                  {activeItem.requiresChallenge && (
                    <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 text-[10px] font-semibold leading-none">
                      需验证
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Key 3-column metrics strip */}
          {activeItem && (
            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-xl bg-slate-50 border border-slate-200/70 px-3 py-2 text-center">
                <div className="text-[14px] font-bold font-mono tabular-nums text-slate-900">
                  {activeItem.completed ? '100%' : hasDur ? `${progressPct}%` : '--'}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">观看进度</div>
              </div>
              <div className="rounded-xl bg-slate-50 border border-slate-200/70 px-3 py-2 text-center">
                <div className="text-[14px] font-bold font-mono tabular-nums text-slate-900">
                  {typeof activeItem.watchCount === 'number' && activeItem.watchCount > 0
                    ? activeItem.watchCount
                    : 1}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">累计观看</div>
              </div>
              <div className="rounded-xl bg-slate-50 border border-slate-200/70 px-3 py-2 text-center">
                <div className="text-[13px] font-bold text-slate-900 truncate">
                  {activeItem.resolutionLabel || activeItem.streamType?.toUpperCase() || '视频流'}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">视频规格</div>
              </div>
            </div>
          )}

          {/* Slim progress bar + time markers */}
          {activeItem && (
            <div className="space-y-1">
              <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-[width] duration-300 ${
                    activeItem.completed ? 'bg-emerald-500' : 'bg-blue-600'
                  }`}
                  style={{
                    width: `${Math.max(
                      activeItem.currentTimeSeconds > 0 ? 3 : 0,
                      Math.min(100, activeItem.completed ? 100 : progressPct)
                    )}%`,
                  }}
                />
              </div>
              <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500">
                <span className="text-slate-800 font-semibold">
                  {formatHistoryTime(activeItem.currentTimeSeconds)}
                </span>
                {remainingSec > 0 && (
                  <span className="font-sans text-[10.5px] text-slate-400">
                    剩余 {formatHistoryTime(remainingSec)}
                  </span>
                )}
                <span>{hasDur ? formatHistoryTime(activeItem.durationSeconds) : '--:--'}</span>
              </div>
            </div>
          )}

          {/* Embedded series line & episode switcher (when playing/inspecting a series) */}
          {seriesCatalog?.isSeries && onSelectEpisode && (
            <div className="space-y-1">
              <SeriesEpisodePanel
                catalog={seriesCatalog}
                activeEpisodeUrl={activeEpisodeUrl || activeItem?.detailUrl}
                cachedUrls={cachedEpisodeUrls || new Set<string>()}
                busyUrls={busyEpisodeUrls || new Set<string>()}
                onSelectEpisode={onSelectEpisode}
              />
            </div>
          )}

          {/* Unified inline colored category tags */}
          {activeItem && onUpdateTags && (
            <div className="rounded-xl bg-slate-50/80 border border-slate-200/70 px-3.5 py-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-700">
                  <Tag className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                  分类标签
                </span>
                <span className="text-[10.5px] text-slate-400">同名称自动同色 · 封面左上角展示</span>
              </div>

              {currentTags.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {currentTags.map((tag) => {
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
                        <X className="w-3 h-3 opacity-85" />
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap gap-1.5">
                {quickTagCandidates.slice(0, 12).map((cand) => {
                  const key = normalizeTagKey(cand);
                  const active = currentTags.some((t) => normalizeTagKey(t) === key);
                  if (active) return null;
                  const token = getTagColorToken(cand, tagColorMap);
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => handleToggleTag(cand)}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-medium transition-colors ${token.pill}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${token.dot}`} />
                      <span>{cand}</span>
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-1.5 pt-0.5">
                <input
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
                  className="flex-1 min-w-0 h-8 px-2.5 rounded-lg border border-slate-200 bg-white text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/25 focus:border-blue-500"
                />
                <button
                  type="button"
                  onClick={handleAddCustomTag}
                  disabled={!customTag.trim()}
                  className="inline-flex items-center gap-1 h-8 px-3 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-medium transition-colors shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>添加</span>
                </button>
              </div>
            </div>
          )}

          {/* Structured metadata panel */}
          <div className="rounded-xl border border-slate-200/80 bg-slate-50/75 px-3.5 py-3 text-xs text-slate-700 leading-relaxed space-y-2">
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
                  {firstWatchedFull && firstWatchedFull !== lastWatchedFull
                    ? ` · 首次 ${firstWatchedFull}`
                    : ''}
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
          </div>

          {/* Grouped Links */}
          {links.length > 0 && (
            <div className="rounded-xl border border-slate-200/80 divide-y divide-slate-100 bg-white overflow-hidden">
              {links.map((lk) => (
                <div key={lk.key} className="flex items-center gap-2 px-3 py-2 text-[11px]">
                  <span className="w-11 shrink-0 text-[10px] font-medium text-slate-400">
                    {lk.label}
                  </span>
                  <div className="flex-1 min-w-0 overflow-x-auto whitespace-nowrap font-mono text-slate-700">
                    {lk.value}
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleCopy(lk.key, lk.value)}
                      aria-label={`复制${lk.label}`}
                      title={`复制${lk.label}`}
                      className={`h-6 px-1.5 inline-flex items-center gap-0.5 rounded-md text-[10px] font-medium transition-colors ${
                        copiedField === lk.key
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'text-blue-600 hover:bg-blue-50'
                      }`}
                    >
                      {copiedField === lk.key ? (
                        <Check className="w-3 h-3" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                    </button>
                    {lk.canOpenBrowser && onOpenInBrowser && (
                      <button
                        type="button"
                        onClick={() => {
                          onCloseRef.current();
                          onOpenInBrowser(lk.value, activeItem?.useProxy);
                        }}
                        aria-label="在内置浏览器中打开"
                        title="在内置浏览器中打开"
                        className="h-6 w-6 inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors"
                      >
                        <ExternalLink className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Sticky Contextual Footer */}
        <div className="shrink-0 px-4 sm:px-6 pt-2.5 pb-[max(0.85rem,env(safe-area-inset-bottom))] border-t border-slate-100 bg-slate-50/70 space-y-2">
          {activeItem && onResumePlay ? (
            <>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    onCloseRef.current();
                    onResumePlay(activeItem, { fromStart: activeItem.completed });
                  }}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-xl bg-blue-600 text-white text-xs sm:text-sm font-semibold hover:bg-blue-700 active:scale-[0.99] transition-all shadow-xs"
                >
                  <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                  <span className="truncate">
                    {activeItem.completed
                      ? '从头重播'
                      : activeItem.currentTimeSeconds > 2
                        ? `续播 ${formatHistoryTime(activeItem.currentTimeSeconds)}`
                        : '立即播放'}
                  </span>
                </button>

                {activeItem.currentTimeSeconds > 2 && !activeItem.completed && (
                  <button
                    type="button"
                    onClick={() => {
                      onCloseRef.current();
                      onResumePlay(activeItem, { fromStart: true });
                    }}
                    title="从头播放"
                    className="inline-flex items-center justify-center gap-1 h-9 px-2.5 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs font-medium hover:bg-slate-100 transition-colors shrink-0"
                  >
                    <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>重头</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    onCloseRef.current();
                    onResumePlay(activeItem, { forceRefresh: true });
                  }}
                  title="强制过人机验证并重抓直链"
                  className="inline-flex items-center justify-center gap-1 h-9 px-2.5 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs font-medium hover:bg-slate-100 transition-colors shrink-0"
                >
                  {activeItem.requiresChallenge ? (
                    <ShieldCheck className="w-3.5 h-3.5 text-amber-600" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5 text-blue-600" aria-hidden="true" />
                  )}
                  <span>重抓</span>
                </button>
              </div>

              <div className="flex items-center justify-between gap-2 text-[11px]">
                {onOpenInWorkbench ? (
                  <button
                    type="button"
                    onClick={() => {
                      onCloseRef.current();
                      onOpenInWorkbench(activeItem);
                    }}
                    className="inline-flex items-center gap-1 px-1.5 py-1 font-medium text-slate-600 hover:text-blue-600 rounded-md hover:bg-slate-100 transition-colors"
                  >
                    <Wrench className="w-3 h-3" aria-hidden="true" />
                    <span>提取工坊打开</span>
                  </button>
                ) : (
                  <span />
                )}

                {onDeleteItem &&
                  (confirmDelete ? (
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          onDeleteItem(activeItem.id);
                          setConfirmDelete(false);
                          onCloseRef.current();
                        }}
                        className="px-2 py-0.5 text-[11px] font-semibold rounded-md bg-red-600 text-white hover:bg-red-700"
                      >
                        确认删除（留 Cookie）
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(false)}
                        className="px-1.5 py-0.5 text-[11px] text-slate-500 hover:text-slate-900"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(true)}
                      title="仅删除本条记录与封面缓存，保留同站点 Cookie"
                      className="inline-flex items-center gap-1 px-1.5 py-1 font-medium text-slate-500 hover:text-red-600 rounded-md hover:bg-red-50 transition-colors"
                    >
                      <Trash2 className="w-3 h-3" aria-hidden="true" />
                      <span>删除此条</span>
                    </button>
                  ))}
              </div>
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {activeItem && onOpenInWorkbench && (
                <button
                  type="button"
                  onClick={() => {
                    onCloseRef.current();
                    onOpenInWorkbench(activeItem);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 transition-colors"
                >
                  <Wrench className="w-3.5 h-3.5" />
                  <span>在工坊中查看</span>
                </button>
              )}
              {pageUrl && onOpenInBrowser && (
                <button
                  type="button"
                  onClick={() => {
                    onCloseRef.current();
                    onOpenInBrowser(pageUrl, activeItem?.useProxy);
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
                    onCloseRef.current();
                    onMinimize();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 transition-colors"
                >
                  <ChevronDown className="w-3.5 h-3.5" />
                  <span>收起为小窗</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

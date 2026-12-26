import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Film, Loader2 } from 'lucide-react';
import {
  getEphemeralHostSession,
  isNativeProxyHttpAvailable,
} from '../lib/nativeBrowser';
import {
  fetchPosterDataUrl,
  getCachedPosterByUrlSync,
  setCachedPosterByUrl,
} from '../lib/posterCache';
import { recoverPosterFromDetailPage } from '../lib/posterResolver';
import { shouldUseProxyForRequest } from '../lib/proxyConfig';

interface CapacitorPosterBridge {
  isNativePlatform?: () => boolean;
  Plugins?: {
    CapacitorHttp?: {
      get?: (opts: unknown) => Promise<unknown>;
    };
  };
}

function isNativePosterHttpReady(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as Window & { Capacitor?: CapacitorPosterBridge }).Capacitor;
  if (!cap?.isNativePlatform?.()) return false;
  return Boolean(cap.Plugins?.CapacitorHttp?.get || isNativeProxyHttpAvailable());
}

function shouldPreferNativeStage(
  cleanSrc: string,
  siteUrl?: string,
  useProxy?: boolean
): boolean {
  if (!cleanSrc || !isNativePosterHttpReady()) return false;
  if (getCachedPosterByUrlSync(cleanSrc)) return true;
  // When global SOCKS5 proxy is enabled for this site on Android, WebView <img> bypasses or stalls
  // on hotlink/proxy-only CDNs; route immediately through native SOCKS5 HTTP + Referer + Cookie.
  if (shouldUseProxyForRequest(useProxy) && isNativeProxyHttpAvailable()) {
    return true;
  }
  const hasSessionCookie = Boolean(
    getEphemeralHostSession(cleanSrc)?.cookies ||
      (siteUrl ? getEphemeralHostSession(siteUrl)?.cookies : false)
  );
  return hasSessionCookie;
}

interface SmartPosterImageProps {
  src?: string;
  fallbackSrcs?: string[];
  /** Optional video detail page URL for universal zero-config cover auto-recovery when src is missing or fails. */
  detailUrl?: string;
  alt: string;
  siteUrl?: string;
  useProxy?: boolean;
  className?: string;
  fallbackClassName?: string;
  showLabel?: boolean;
  onGiveUp?: () => void;
  onImageLoad?: (naturalWidth: number, naturalHeight: number) => void;
  onDataUrlResolved?: (dataUrl: string) => void;
  onUrlResolved?: (workingUrl: string) => void;
}

/**
 * Renders a remote video poster image with automatic proxy / hotlink / anti-bot handling,
 * multi-candidate URL fallback, and optional detail-page HTML auto-recovery:
 * 1) Instant L1 memory cache hit shared with watch history posterCache.
 * 2) On Android APK for proxy-routed or cookie-verified sites, fetches directly via native
 *    SOCKS5/HTTP with site Referer + ephemeral Cookie + no-Referer retry (never hangs blank!).
 * 3) Otherwise tries direct `no-referrer` load first, falling back to native HTTP or standard referrer.
 * 4) If a candidate URL fails (e.g. stale 403 og:image CDN), seamlessly advances to fallbackSrcs.
 * 5) If all known URLs fail or src is empty and `detailUrl` is provided, automatically invokes the
 *    shared `recoverPosterFromDetailPage` engine once in view to fetch the live cover from the detail page.
 */
export function SmartPosterImage({
  src,
  fallbackSrcs,
  detailUrl,
  alt,
  siteUrl,
  useProxy,
  className = 'block w-full h-auto object-contain',
  fallbackClassName = 'flex aspect-[4/3] w-full flex-col items-center justify-center gap-1 px-2 text-slate-400 bg-slate-100',
  showLabel = true,
  onGiveUp,
  onImageLoad,
  onDataUrlResolved,
  onUrlResolved,
}: SmartPosterImageProps) {
  const cleanDetailUrl = (detailUrl || '').trim();
  const [recoveredState, setRecoveredState] = useState<{
    detailUrl: string;
    urls: string[];
    attempted: boolean;
    loading: boolean;
  }>({
    detailUrl: cleanDetailUrl,
    urls: [],
    attempted: false,
    loading: false,
  });

  const activeRecoveredUrls =
    recoveredState.detailUrl === cleanDetailUrl ? recoveredState.urls : [];
  const recoveryAttempted =
    recoveredState.detailUrl === cleanDetailUrl && recoveredState.attempted;
  const recoveryLoading =
    recoveredState.detailUrl === cleanDetailUrl && recoveredState.loading;

  const propCandidates: string[] = [];
  for (const raw of [src, ...(fallbackSrcs || [])]) {
    const trimmed = (raw || '').trim();
    if (trimmed && !propCandidates.includes(trimmed)) {
      propCandidates.push(trimmed);
    }
  }
  const candidates: string[] = [...propCandidates];
  for (const url of activeRecoveredUrls) {
    if (url && !candidates.includes(url)) {
      candidates.push(url);
    }
  }
  const candidatesKey = candidates.join('\n');

  const [candidateState, setCandidateState] = useState<{ key: string; idx: number }>({
    key: candidatesKey,
    idx: 0,
  });
  const candidateIdx = candidateState.key === candidatesKey ? candidateState.idx : 0;
  const cleanSrc = candidates[candidateIdx] || '';

  const onGiveUpRef = useRef(onGiveUp);
  const onImageLoadRef = useRef(onImageLoad);
  const onDataUrlResolvedRef = useRef(onDataUrlResolved);
  const onUrlResolvedRef = useRef(onUrlResolved);
  onGiveUpRef.current = onGiveUp;
  onImageLoadRef.current = onImageLoad;
  onDataUrlResolvedRef.current = onDataUrlResolved;
  onUrlResolvedRef.current = onUrlResolved;

  const [stage, setStage] = useState<'direct' | 'alt-ref' | 'native' | 'failed'>(() => {
    if (!cleanSrc) return 'failed';
    if (getCachedPosterByUrlSync(cleanSrc)) return 'native';
    return shouldPreferNativeStage(cleanSrc, siteUrl, useProxy) ? 'native' : 'direct';
  });
  const [dataUrl, setDataUrl] = useState<string | undefined>(() =>
    cleanSrc ? getCachedPosterByUrlSync(cleanSrc) : undefined
  );
  const [imgLoaded, setImgLoaded] = useState<boolean>(() =>
    Boolean(cleanSrc && getCachedPosterByUrlSync(cleanSrc))
  );
  const imgRef = useRef<HTMLImageElement | null>(null);
  const fallbackBoxRef = useRef<HTMLDivElement | null>(null);
  const [fallbackInView, setFallbackInView] = useState(false);

  const canAutoRecover = Boolean(
    cleanDetailUrl && /^https?:\/\//i.test(cleanDetailUrl) && !recoveryAttempted
  );

  const advanceOrFail = useCallback(() => {
    if (candidateIdx + 1 < candidates.length) {
      setCandidateState({ key: candidatesKey, idx: candidateIdx + 1 });
      setDataUrl(undefined);
      setImgLoaded(false);
    } else {
      setStage('failed');
      if (!canAutoRecover) {
        onGiveUpRef.current?.();
      }
    }
  }, [candidateIdx, candidates.length, candidatesKey, canAutoRecover]);

  useEffect(() => {
    if (!cleanSrc) {
      setStage('failed');
      setDataUrl(undefined);
      setImgLoaded(false);
      return;
    }
    const cached = getCachedPosterByUrlSync(cleanSrc);
    if (cached) {
      setDataUrl(cached);
      setStage('native');
      setImgLoaded(true);
      onDataUrlResolvedRef.current?.(cached);
      onUrlResolvedRef.current?.(cleanSrc);
    } else {
      setDataUrl(undefined);
      setImgLoaded(false);
      setStage(shouldPreferNativeStage(cleanSrc, siteUrl, useProxy) ? 'native' : 'direct');
    }
  }, [cleanSrc, siteUrl, useProxy]);

  // Native HTTP/SOCKS5 fetch stage (stable deps — parent re-renders NEVER cancel in-flight fetch!)
  useEffect(() => {
    if (stage !== 'native' || !cleanSrc || dataUrl) return;
    let cancelled = false;
    if (!isNativePosterHttpReady()) {
      setStage('alt-ref');
      return;
    }

    const timeoutId = window.setTimeout(() => {
      if (!cancelled) {
        cancelled = true;
        setStage('alt-ref');
      }
    }, 11500);

    void fetchPosterDataUrl(cleanSrc, { siteUrl, useProxy })
      .then((resolved) => {
        if (cancelled) return;
        window.clearTimeout(timeoutId);
        if (resolved) {
          setCachedPosterByUrl(cleanSrc, resolved);
          setDataUrl(resolved);
          onDataUrlResolvedRef.current?.(resolved);
          onUrlResolvedRef.current?.(cleanSrc);
        } else {
          // Fall back once to WebView <img> load (uses Chromium TLS + WebView CookieManager)
          setStage('alt-ref');
        }
      })
      .catch(() => {
        if (cancelled) return;
        window.clearTimeout(timeoutId);
        setStage('alt-ref');
      });

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [stage, cleanSrc, dataUrl, siteUrl, useProxy]);

  // Watchdog for WebView <img> stages (direct / alt-ref) so stalled image requests never spin forever
  useEffect(() => {
    if ((stage !== 'direct' && stage !== 'alt-ref') || imgLoaded || !cleanSrc) return;
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setImgLoaded(true);
      onImageLoadRef.current?.(el.naturalWidth, el.naturalHeight);
      onUrlResolvedRef.current?.(cleanSrc);
      return;
    }
    const timer = window.setTimeout(() => {
      if (stage === 'direct' && isNativePosterHttpReady()) {
        setStage('native');
      } else if (stage === 'direct') {
        setStage('alt-ref');
      } else {
        advanceOrFail();
      }
    }, 10500);
    return () => window.clearTimeout(timer);
  }, [stage, imgLoaded, cleanSrc, advanceOrFail]);

  // Observe visibility of missing/failed cover slot before triggering polite detail-page cover recovery
  const needsRecovery = (!cleanSrc || stage === 'failed') && canAutoRecover;
  useEffect(() => {
    if (!needsRecovery) {
      setFallbackInView(false);
      return;
    }
    const el = fallbackBoxRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setFallbackInView(true);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setFallbackInView(true);
          obs.disconnect();
        }
      },
      { rootMargin: '200px 0px' }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [needsRecovery, cleanDetailUrl]);

  // Universal automatic detail-page HTML cover recovery (bounded concurrency + deduplicated + cached)
  useEffect(() => {
    if (!needsRecovery || !fallbackInView || !cleanDetailUrl) return;
    let cancelled = false;
    setRecoveredState({
      detailUrl: cleanDetailUrl,
      urls: [],
      attempted: false,
      loading: true,
    });

    void recoverPosterFromDetailPage({
      detailUrl: cleanDetailUrl,
      siteUrl,
      useProxy,
      failedUrls: propCandidates,
    })
      .then((res) => {
        if (cancelled) return;
        const freshUrls = res ? [res.posterUrl, ...res.fallbackUrls] : [];
        setRecoveredState({
          detailUrl: cleanDetailUrl,
          urls: freshUrls,
          attempted: true,
          loading: false,
        });
        if (freshUrls.length > 0) {
          const nextCandidates = [...propCandidates];
          for (const u of freshUrls) {
            if (!nextCandidates.includes(u)) nextCandidates.push(u);
          }
          const firstFreshIdx = nextCandidates.indexOf(freshUrls[0]);
          if (firstFreshIdx >= 0) {
            setCandidateState({ key: nextCandidates.join('\n'), idx: firstFreshIdx });
          }
        } else {
          onGiveUpRef.current?.();
        }
      })
      .catch(() => {
        if (cancelled) return;
        setRecoveredState({
          detailUrl: cleanDetailUrl,
          urls: [],
          attempted: true,
          loading: false,
        });
        onGiveUpRef.current?.();
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsRecovery, fallbackInView, cleanDetailUrl, siteUrl, useProxy]);

  if (!cleanSrc || stage === 'failed') {
    return (
      <div ref={fallbackBoxRef} className={fallbackClassName}>
        {recoveryLoading ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin opacity-55" />
            {showLabel && <span className="text-[10px] opacity-75">补抓封面中</span>}
          </>
        ) : (
          <>
            <Film className="h-5 w-5 opacity-55" />
            {showLabel && <span className="text-[10px]">暂无封面</span>}
          </>
        )}
      </div>
    );
  }

  const effectiveSrc = stage === 'native' ? dataUrl : cleanSrc;
  if (!effectiveSrc) {
    return (
      <div className={fallbackClassName}>
        <Loader2 className="h-4 w-4 animate-spin opacity-55" />
        {showLabel && <span className="text-[10px] opacity-70">加载封面中</span>}
      </div>
    );
  }

  return (
    <div className="relative inline-flex min-w-full h-full items-center justify-center">
      {!imgLoaded && (
        <div className={`absolute inset-0 pointer-events-none ${fallbackClassName}`}>
          <Loader2 className="h-4 w-4 animate-spin opacity-50" />
        </div>
      )}
      <img
        ref={imgRef}
        src={effectiveSrc}
        alt={alt}
        draggable={false}
        referrerPolicy={stage === 'alt-ref' ? 'strict-origin-when-cross-origin' : 'no-referrer'}
        onLoad={(e) => {
          const img = e.currentTarget;
          setImgLoaded(true);
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            onImageLoadRef.current?.(img.naturalWidth, img.naturalHeight);
          }
          onUrlResolvedRef.current?.(cleanSrc);
        }}
        onError={() => {
          setImgLoaded(false);
          if (stage === 'direct') {
            if (isNativePosterHttpReady()) {
              setStage('native');
            } else {
              setStage('alt-ref');
            }
          } else {
            advanceOrFail();
          }
        }}
        className={`${className} transition-opacity duration-200 ${imgLoaded ? 'opacity-100' : 'opacity-0'}`}
      />
    </div>
  );
}

interface PannableCoverImageProps {
  src?: string;
  fallbackSrcs?: string[];
  detailUrl?: string;
  alt: string;
  siteUrl?: string;
  useProxy?: boolean;
  disabled?: boolean;
  onTap?: () => void;
  onUrlResolved?: (workingUrl: string) => void;
  overlay?: ReactNode;
  topRightOverlay?: ReactNode;
}

/**
 * 2-column friendly cover viewport: keeps full image height without cropping wide landscape covers,
 * allowing smooth horizontal touch-panning that locks cleanly at the left and right edges.
 * Distinguishes clean taps from horizontal drags so panning never triggers accidental selection.
 */
export function PannableCoverImage({
  src,
  fallbackSrcs,
  detailUrl,
  alt,
  siteUrl,
  useProxy,
  disabled,
  onTap,
  onUrlResolved,
  overlay,
  topRightOverlay,
}: PannableCoverImageProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const offsetXRef = useRef(0);
  const maxOffsetRef = useRef(0);
  const touchStateRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    startOffset: number;
    moved: boolean;
  }>({ active: false, startX: 0, startY: 0, startOffset: 0, moved: false });
  const mouseDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startOffset: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  const [canPan, setCanPan] = useState(false);
  const [hasPanned, setHasPanned] = useState(false);
  const [offsetX, setOffsetX] = useState(0);
  const [thumbMetrics, setThumbMetrics] = useState<{ ratio: number; leftPct: number }>({
    ratio: 1,
    leftPct: 0,
  });

  const syncThumb = useCallback((nextOffset: number, maxOff: number, viewW: number, contentW: number) => {
    const overflow = maxOff > 6;
    setCanPan(overflow);
    if (overflow && contentW > 0) {
      const ratio = Math.max(0.2, Math.min(1, viewW / contentW));
      const progress = maxOff > 0 ? Math.max(0, Math.min(1, nextOffset / maxOff)) : 0;
      setThumbMetrics({ ratio, leftPct: progress * (1 - ratio) * 100 });
    } else {
      setThumbMetrics({ ratio: 1, leftPct: 0 });
    }
  }, []);

  const applyOffset = useCallback(
    (rawNext: number) => {
      const vp = viewportRef.current;
      const tr = trackRef.current;
      const maxOff = maxOffsetRef.current;
      const clamped = Math.max(0, Math.min(maxOff, rawNext));
      offsetXRef.current = clamped;
      setOffsetX(clamped);
      if (clamped > 4) setHasPanned(true);
      if (vp && tr) {
        syncThumb(clamped, maxOff, vp.clientWidth, tr.scrollWidth);
      }
    },
    [syncThumb]
  );

  const measurePanState = useCallback(() => {
    const vp = viewportRef.current;
    const tr = trackRef.current;
    if (!vp || !tr) return;
    const viewW = vp.clientWidth;
    const contentW = tr.scrollWidth;
    const maxOff = Math.max(0, contentW - viewW);
    maxOffsetRef.current = maxOff;
    const clamped = Math.max(0, Math.min(maxOff, offsetXRef.current));
    offsetXRef.current = clamped;
    setOffsetX(clamped);
    syncThumb(clamped, maxOff, viewW, contentW);
  }, [syncThumb]);

  useEffect(() => {
    offsetXRef.current = 0;
    setOffsetX(0);
    setHasPanned(false);
    measurePanState();
    const timer = setTimeout(measurePanState, 80);
    return () => clearTimeout(timer);
  }, [src, measurePanState]);

  useEffect(() => {
    const onResize = () => measurePanState();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [measurePanState]);

  return (
    <div
      className={`relative aspect-[3/4] w-full shrink-0 overflow-hidden bg-slate-100 select-none ${
        disabled ? 'opacity-70' : ''
      }`}
    >
      <div
        ref={viewportRef}
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-label={`查看 ${alt}`}
        onTouchStart={(e) => {
          if (e.touches.length !== 1) {
            touchStateRef.current.active = false;
            return;
          }
          const t = e.touches[0];
          measurePanState();
          touchStateRef.current = {
            active: true,
            startX: t.clientX,
            startY: t.clientY,
            startOffset: offsetXRef.current,
            moved: false,
          };
          suppressClickRef.current = false;
        }}
        onTouchMove={(e) => {
          const st = touchStateRef.current;
          if (!st.active || e.touches.length !== 1) return;
          const t = e.touches[0];
          const dx = t.clientX - st.startX;
          const dy = t.clientY - st.startY;
          if (Math.abs(dx) > 6 || Math.abs(dy) > 8) {
            st.moved = true;
            suppressClickRef.current = true;
          }
          // Apply horizontal delta directly without calling preventDefault so native vertical page scroll runs simultaneously
          if (maxOffsetRef.current > 6 && Math.abs(dx) > 2) {
            applyOffset(st.startOffset - dx);
          }
        }}
        onTouchEnd={() => {
          if (touchStateRef.current.moved) {
            suppressClickRef.current = true;
          }
          touchStateRef.current.active = false;
        }}
        onTouchCancel={() => {
          touchStateRef.current.active = false;
          suppressClickRef.current = true;
        }}
        onPointerDown={(e) => {
          if (e.pointerType !== 'mouse' || e.button !== 0) return;
          measurePanState();
          mouseDragRef.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            startOffset: offsetXRef.current,
            moved: false,
          };
          suppressClickRef.current = false;
        }}
        onPointerMove={(e) => {
          const md = mouseDragRef.current;
          if (!md || e.pointerId !== md.pointerId) return;
          const dx = e.clientX - md.startX;
          const dy = e.clientY - md.startY;
          if (Math.abs(dx) > 6 || Math.abs(dy) > 8) {
            md.moved = true;
            suppressClickRef.current = true;
          }
          if (maxOffsetRef.current > 6) {
            applyOffset(md.startOffset - dx);
          }
        }}
        onPointerUp={(e) => {
          if (mouseDragRef.current && e.pointerId === mouseDragRef.current.pointerId) {
            if (mouseDragRef.current.moved) suppressClickRef.current = true;
            mouseDragRef.current = null;
          }
        }}
        onPointerCancel={() => {
          mouseDragRef.current = null;
        }}
        onKeyDown={(e) => {
          if (disabled) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onTap?.();
          } else if (e.key === 'ArrowRight' && maxOffsetRef.current > 6) {
            e.preventDefault();
            applyOffset(offsetXRef.current + 48);
          } else if (e.key === 'ArrowLeft' && maxOffsetRef.current > 6) {
            e.preventDefault();
            applyOffset(offsetXRef.current - 48);
          }
        }}
        onClick={() => {
          if (disabled) return;
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
          }
          onTap?.();
        }}
        className="flex h-full w-full items-center overflow-hidden touch-pan-y cursor-pointer"
      >
        <div
          ref={trackRef}
          className="flex h-full min-w-full w-max items-center justify-center will-change-transform"
          style={{ transform: `translate3d(${-offsetX}px, 0, 0)` }}
        >
          <SmartPosterImage
            src={src}
            fallbackSrcs={fallbackSrcs}
            detailUrl={detailUrl}
            alt={alt}
            siteUrl={siteUrl}
            useProxy={useProxy}
            className="block h-full w-auto max-w-none pointer-events-none select-none"
            fallbackClassName="flex h-full w-full flex-col items-center justify-center gap-1 px-2 text-slate-400 bg-slate-100"
            onUrlResolved={onUrlResolved}
            onImageLoad={() => {
              requestAnimationFrame(measurePanState);
            }}
          />
        </div>
      </div>

      {/* Pinned badges remain stationary while the wide cover pans underneath */}
      {overlay && (
        <div className="pointer-events-none absolute top-1.5 left-1.5 z-10 flex max-w-[70%] flex-wrap items-center gap-1">
          {overlay}
        </div>
      )}
      {topRightOverlay && (
        <div className="pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-1">
          {topRightOverlay}
        </div>
      )}

      {/* Boundary-locked pan indicator (only shown when image is wider than card viewport) */}
      {canPan && (
        <div className="pointer-events-none absolute inset-x-0 bottom-1.5 z-10 flex flex-col items-center gap-1">
          {!hasPanned && (
            <span className="rounded bg-black/55 px-1.5 py-0.5 text-[9px] font-medium leading-none text-white backdrop-blur-[2px]">
              ← 左右滑看 →
            </span>
          )}
          <div className="h-1 w-14 overflow-hidden rounded-full bg-black/30 backdrop-blur-[1px]">
            <div
              className="h-full rounded-full bg-white/95"
              style={{
                width: `${thumbMetrics.ratio * 100}%`,
                marginLeft: `${thumbMetrics.leftPct}%`,
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}

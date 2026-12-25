import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Film } from 'lucide-react';
import {
  getEphemeralHostSession,
  isNativeProxyHttpAvailable,
  nativeProxyHttpRequest,
} from '../lib/nativeBrowser';
import { shouldUseProxyForRequest } from '../lib/proxyConfig';

interface CapacitorHttpPosterResponse {
  status: number;
  headers?: Record<string, string>;
  data?: unknown;
}

interface CapacitorPosterBridge {
  isNativePlatform?: () => boolean;
  Plugins?: {
    CapacitorHttp?: {
      get?: (opts: {
        url: string;
        headers?: Record<string, string>;
        connectTimeout?: number;
        readTimeout?: number;
        responseType?: 'arraybuffer' | 'blob' | 'text';
      }) => Promise<CapacitorHttpPosterResponse>;
    };
  };
}

const MOBILE_POSTER_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

// In-memory data URL cache for fetched hotlink/CF-protected posters (cleared on app exit)
const fetchedPosterCache = new Map<string, string>();

interface SmartPosterImageProps {
  src?: string;
  alt: string;
  siteUrl?: string;
  useProxy?: boolean;
  className?: string;
  fallbackClassName?: string;
  showLabel?: boolean;
  onGiveUp?: () => void;
  onImageLoad?: (naturalWidth: number, naturalHeight: number) => void;
}

/**
 * Renders a remote video poster image with automatic hotlink / anti-bot fallback:
 * 1) Direct load with `no-referrer`.
 * 2) On Android APK failure, fetches bytes via native `CapacitorHttp` with site `Referer` +
 *    ephemeral `Cookie`/`UA` and renders as an in-memory data URL.
 * 3) On Web failure, retries with default referrer policy before showing the placeholder.
 */
export function SmartPosterImage({
  src,
  alt,
  siteUrl,
  useProxy,
  className = 'block w-full h-auto object-contain',
  fallbackClassName = 'flex aspect-[4/3] w-full flex-col items-center justify-center gap-1 px-2 text-slate-400 bg-slate-100',
  showLabel = true,
  onGiveUp,
  onImageLoad,
}: SmartPosterImageProps) {
  const cleanSrc = (src || '').trim();
  const [stage, setStage] = useState<'direct' | 'alt-ref' | 'native' | 'failed'>(() => {
    if (!cleanSrc) return 'failed';
    return fetchedPosterCache.has(cleanSrc) ? 'native' : 'direct';
  });
  const [dataUrl, setDataUrl] = useState<string | undefined>(() =>
    cleanSrc ? fetchedPosterCache.get(cleanSrc) : undefined
  );

  useEffect(() => {
    if (!cleanSrc) {
      setStage('failed');
      setDataUrl(undefined);
      return;
    }
    const cached = fetchedPosterCache.get(cleanSrc);
    if (cached) {
      setDataUrl(cached);
      setStage('native');
    } else {
      setDataUrl(undefined);
      setStage('direct');
    }
  }, [cleanSrc]);

  useEffect(() => {
    if (stage !== 'native' || !cleanSrc || dataUrl) return;
    let cancelled = false;
    const cap =
      typeof window !== 'undefined'
        ? (window as Window & { Capacitor?: CapacitorPosterBridge }).Capacitor
        : undefined;
    const nativeHttp = cap?.Plugins?.CapacitorHttp;
    if (!cap?.isNativePlatform?.() || !nativeHttp?.get) {
      setStage('failed');
      onGiveUp?.();
      return;
    }

    const origin = (() => {
      try {
        return siteUrl ? new URL(siteUrl).origin : new URL(cleanSrc).origin;
      } catch {
        return '';
      }
    })();
    const session =
      getEphemeralHostSession(cleanSrc) ||
      (siteUrl ? getEphemeralHostSession(siteUrl) : null);
    const headers: Record<string, string> = {
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      'User-Agent': session?.userAgent || MOBILE_POSTER_UA,
      ...(origin ? { Referer: `${origin}/` } : {}),
      ...(session?.cookies ? { Cookie: session.cookies } : {}),
    };

    const useSocks5 = shouldUseProxyForRequest(useProxy);
    const requestPromise =
      useSocks5 && isNativeProxyHttpAvailable()
        ? nativeProxyHttpRequest({
            url: cleanSrc,
            method: 'GET',
            headers,
            connectTimeout: 5000,
            readTimeout: 5000,
            responseType: 'arraybuffer',
            useProxy: true,
          })
        : nativeHttp.get({
            url: cleanSrc,
            headers,
            connectTimeout: 5000,
            readTimeout: 5000,
            responseType: 'arraybuffer',
          });

    requestPromise
      .then((res) => {
        if (cancelled) return;
        if (!res || res.status < 200 || res.status >= 400 || typeof res.data !== 'string' || !res.data) {
          setStage('failed');
          onGiveUp?.();
          return;
        }
        const rawCt = String(res.headers?.['Content-Type'] || res.headers?.['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (rawCt && !rawCt.startsWith('image/')) {
          setStage('failed');
          onGiveUp?.();
          return;
        }
        const mime = rawCt.startsWith('image/') ? rawCt : 'image/jpeg';
        const url = `data:${mime};base64,${res.data.replace(/\s+/g, '')}`;
        if (fetchedPosterCache.size > 120) {
          const oldest = fetchedPosterCache.keys().next().value;
          if (oldest) fetchedPosterCache.delete(oldest);
        }
        fetchedPosterCache.set(cleanSrc, url);
        setDataUrl(url);
      })
      .catch(() => {
        if (cancelled) return;
        setStage('failed');
        onGiveUp?.();
      });

    return () => {
      cancelled = true;
    };
  }, [stage, cleanSrc, dataUrl, siteUrl, useProxy, onGiveUp]);

  if (!cleanSrc || stage === 'failed') {
    return (
      <div className={fallbackClassName}>
        <Film className="h-5 w-5 opacity-60" />
        {showLabel && <span className="text-[10px]">暂无封面</span>}
      </div>
    );
  }

  const effectiveSrc = stage === 'native' ? dataUrl : cleanSrc;
  if (!effectiveSrc) {
    return <div className={fallbackClassName} />;
  }

  return (
    <img
      src={effectiveSrc}
      alt={alt}
      draggable={false}
      referrerPolicy={stage === 'alt-ref' ? 'strict-origin-when-cross-origin' : 'no-referrer'}
      onLoad={(e) => {
        const img = e.currentTarget;
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          onImageLoad?.(img.naturalWidth, img.naturalHeight);
        }
      }}
      onError={() => {
        if (stage === 'direct') {
          const cap =
            typeof window !== 'undefined'
              ? (window as Window & { Capacitor?: CapacitorPosterBridge }).Capacitor
              : undefined;
          if (cap?.isNativePlatform?.() && cap.Plugins?.CapacitorHttp?.get) {
            setStage('native');
          } else {
            setStage('alt-ref');
          }
        } else {
          setStage('failed');
          onGiveUp?.();
        }
      }}
      className={className}
    />
  );
}

interface PannableCoverImageProps {
  src?: string;
  alt: string;
  siteUrl?: string;
  useProxy?: boolean;
  disabled?: boolean;
  onTap?: () => void;
  overlay?: ReactNode;
}

/**
 * 2-column friendly cover viewport: keeps full image height without cropping wide landscape covers,
 * allowing smooth horizontal touch-panning that locks cleanly at the left and right edges.
 * Distinguishes clean taps from horizontal drags so panning never triggers accidental selection.
 */
export function PannableCoverImage({
  src,
  alt,
  siteUrl,
  useProxy,
  disabled,
  onTap,
  overlay,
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
            alt={alt}
            siteUrl={siteUrl}
            useProxy={useProxy}
            className="block h-full w-auto max-w-none pointer-events-none select-none"
            fallbackClassName="flex h-full w-full flex-col items-center justify-center gap-1 px-2 text-slate-400 bg-slate-100"
            onImageLoad={() => {
              requestAnimationFrame(measurePanState);
            }}
          />
        </div>
      </div>

      {/* Pinned badges remain stationary while the wide cover pans underneath */}
      {overlay && (
        <div className="pointer-events-none absolute top-1 left-1 z-10 flex flex-wrap gap-1">
          {overlay}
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

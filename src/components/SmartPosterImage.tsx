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
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pointerDownRef = useRef<{ x: number; y: number; scrollLeft: number } | null>(null);
  const draggedRef = useRef(false);
  const [canPan, setCanPan] = useState(false);
  const [hasPanned, setHasPanned] = useState(false);
  const [thumbMetrics, setThumbMetrics] = useState<{ ratio: number; leftPct: number }>({
    ratio: 1,
    leftPct: 0,
  });

  const measurePanState = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const overflow = maxScroll > 6;
    setCanPan(overflow);
    if (overflow && el.scrollWidth > 0) {
      const ratio = Math.max(0.2, Math.min(1, el.clientWidth / el.scrollWidth));
      const progress = maxScroll > 0 ? Math.max(0, Math.min(1, el.scrollLeft / maxScroll)) : 0;
      setThumbMetrics({ ratio, leftPct: progress * (1 - ratio) * 100 });
    } else {
      setThumbMetrics({ ratio: 1, leftPct: 0 });
    }
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollLeft = 0;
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
        ref={scrollRef}
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-label={`查看 ${alt}`}
        onScroll={() => {
          const el = scrollRef.current;
          if (el && pointerDownRef.current && Math.abs(el.scrollLeft - pointerDownRef.current.scrollLeft) > 4) {
            draggedRef.current = true;
            setHasPanned(true);
          } else if (el && el.scrollLeft > 4) {
            setHasPanned(true);
          }
          measurePanState();
        }}
        onPointerDown={(e) => {
          const el = scrollRef.current;
          pointerDownRef.current = {
            x: e.clientX,
            y: e.clientY,
            scrollLeft: el?.scrollLeft || 0,
          };
          draggedRef.current = false;
        }}
        onPointerMove={(e) => {
          if (!pointerDownRef.current) return;
          const dx = Math.abs(e.clientX - pointerDownRef.current.x);
          const dy = Math.abs(e.clientY - pointerDownRef.current.y);
          if (dx > 8 || dy > 10) {
            draggedRef.current = true;
          }
        }}
        onPointerUp={() => {
          pointerDownRef.current = null;
        }}
        onPointerCancel={() => {
          pointerDownRef.current = null;
          draggedRef.current = true;
        }}
        onKeyDown={(e) => {
          if (disabled) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onTap?.();
          }
        }}
        onClick={() => {
          if (disabled) return;
          if (draggedRef.current) {
            draggedRef.current = false;
            return;
          }
          onTap?.();
        }}
        className="flex h-full w-full items-center overflow-x-auto overflow-y-hidden overscroll-x-contain touch-pan-x cursor-pointer [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <div className="flex h-full min-w-full w-max items-center justify-center">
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
              ← 左右拖看 →
            </span>
          )}
          <div className="h-1 w-14 overflow-hidden rounded-full bg-black/30 backdrop-blur-[1px]">
            <div
              className="h-full rounded-full bg-white/95 transition-[margin-left] duration-75"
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

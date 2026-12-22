import { useEffect, useState } from 'react';
import { Film } from 'lucide-react';
import { getEphemeralHostSession } from '../lib/nativeBrowser';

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
  className?: string;
  fallbackClassName?: string;
  showLabel?: boolean;
  onGiveUp?: () => void;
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
  className = 'block w-full h-auto object-contain',
  fallbackClassName = 'flex aspect-[4/3] w-full flex-col items-center justify-center gap-1 px-2 text-slate-400 bg-slate-100',
  showLabel = true,
  onGiveUp,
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

    nativeHttp
      .get({
        url: cleanSrc,
        headers,
        connectTimeout: 5000,
        readTimeout: 5000,
        responseType: 'arraybuffer',
      })
      .then((res) => {
        if (cancelled) return;
        if (res.status < 200 || res.status >= 400 || typeof res.data !== 'string' || !res.data) {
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
  }, [stage, cleanSrc, dataUrl, siteUrl, onGiveUp]);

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
      referrerPolicy={stage === 'alt-ref' ? 'strict-origin-when-cross-origin' : 'no-referrer'}
      loading="lazy"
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

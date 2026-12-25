import {
  getEphemeralHostSession,
  isNativeProxyHttpAvailable,
  nativeProxyHttpRequest,
  proxyAwareFetch,
} from './nativeBrowser';
import { shouldUseProxyForRequest } from './proxyConfig';

const DB_NAME = 'cloudstream_forge_poster_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'posters';

const MOBILE_POSTER_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

interface StoredPosterEntry {
  id: string;
  sourceUrl?: string;
  dataUrl: string;
  savedAt: number;
}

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

// L1 in-memory cache so already-loaded posters return synchronously with zero re-fetch
const memoryCache = new Map<string, string>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openPosterDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

/**
 * Validates that a base64 data URL genuinely represents real image bytes
 * (rejecting Cloudflare HTML challenge pages, JSON errors, or empty payloads
 * that would otherwise render as a broken image icon forever).
 */
export function isValidImageDataUrl(dataUrl?: string | null): boolean {
  if (!dataUrl || typeof dataUrl !== 'string') return false;
  if (!dataUrl.startsWith('data:image/')) return false;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return false;
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  const payload = dataUrl.slice(commaIdx + 1).replace(/\s+/g, '');
  if (!header.includes(';base64') || payload.length < 32) return false;

  // Reject obvious HTML/JSON/text bodies disguised with an image mime type
  if (
    payload.startsWith('PCFET') || // <!D
    payload.startsWith('PGh0b') || // <htm
    payload.startsWith('PGhlY') || // <hea
    payload.startsWith('PGRpd') || // <div
    payload.startsWith('eyJ') || // {"
    payload.startsWith('Ww') // [
  ) {
    return false;
  }

  // Known binary image magic-byte prefixes in base64
  if (
    payload.startsWith('/9j/') || // JPEG
    payload.startsWith('iVBOR') || // PNG
    payload.startsWith('R0lGOD') || // GIF
    payload.startsWith('UklGR') || // WebP (RIFF)
    payload.startsWith('Qk') || // BMP
    payload.startsWith('PHN2Z') || // <svg
    payload.startsWith('PD94b') // <?xml (svg)
  ) {
    return true;
  }

  // AVIF / HEIC ftyp box starts with 4-byte size + "ftyp" (bytes 4..7)
  if (header.includes('avif') || header.includes('heic') || header.includes('heif')) {
    return payload.length >= 64 && payload.slice(4, 14).includes('ZnR5c');
  }

  return false;
}

export function getCachedPosterSync(id: string): string | undefined {
  const cached = memoryCache.get(id);
  if (!cached) return undefined;
  if (!isValidImageDataUrl(cached)) {
    memoryCache.delete(id);
    void deleteCachedPoster(id);
    return undefined;
  }
  return cached;
}

export async function getCachedPoster(id: string): Promise<string | null> {
  const mem = getCachedPosterSync(id);
  if (mem) return mem;
  const db = await openPosterDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => {
        const entry = req.result as StoredPosterEntry | undefined;
        if (entry?.dataUrl && isValidImageDataUrl(entry.dataUrl)) {
          memoryCache.set(id, entry.dataUrl);
          resolve(entry.dataUrl);
        } else {
          // Self-heal: purge corrupted/non-image entries saved by older builds
          if (entry) {
            void deleteCachedPoster(id);
          }
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function setCachedPoster(
  id: string,
  dataUrl: string,
  sourceUrl?: string
): Promise<boolean> {
  if (!id || !isValidImageDataUrl(dataUrl)) return false;
  // Cap individual cached poster size to ~2.5 MB to keep storage healthy
  if (dataUrl.length > 3_500_000) return false;
  memoryCache.set(id, dataUrl);
  const db = await openPosterDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const entry: StoredPosterEntry = {
        id,
        sourceUrl,
        dataUrl,
        savedAt: Date.now(),
      };
      tx.objectStore(STORE_NAME).put(entry);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/**
 * Deletes only the cached poster image for a single video history item.
 * Never clears any site cookies or anti-bot sessions.
 */
export async function deleteCachedPoster(id: string): Promise<void> {
  memoryCache.delete(id);
  const db = await openPosterDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Clears all cached history poster images without touching any site cookies.
 */
export async function clearAllCachedPosters(): Promise<void> {
  memoryCache.clear();
  const db = await openPosterDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Best-effort converts a remote image Blob into a validated persistent base64 data URL.
 * Rejects non-image responses (e.g., HTML error pages or Cloudflare challenges).
 */
export function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      if (blob.size < 64) {
        resolve(null);
        return;
      }
      if (blob.type && !blob.type.toLowerCase().startsWith('image/') && blob.type !== 'application/octet-stream') {
        resolve(null);
        return;
      }
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        if (result.startsWith('data:image/')) {
          resolve(isValidImageDataUrl(result) ? result : null);
          return;
        }
        if (result.startsWith('data:') && result.includes(';base64,')) {
          const b64 = (result.split(';base64,')[1] || '').replace(/\s+/g, '');
          if (!b64) {
            resolve(null);
            return;
          }
          const mime = b64.startsWith('iVBOR')
            ? 'image/png'
            : b64.startsWith('UklGR')
              ? 'image/webp'
              : b64.startsWith('R0lGOD')
                ? 'image/gif'
                : 'image/jpeg';
          const candidate = `data:${mime};base64,${b64}`;
          resolve(isValidImageDataUrl(candidate) ? candidate : null);
          return;
        }
        resolve(null);
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Fetches a poster URL using the site's Referer, User-Agent, ephemeral Cookies, and proxy setting,
 * returning a validated base64 image data URL ready to persist in IndexedDB.
 */
export async function fetchPosterDataUrl(
  posterUrl: string,
  options?: { siteUrl?: string; useProxy?: boolean }
): Promise<string | null> {
  const cleanSrc = (posterUrl || '').trim();
  if (!cleanSrc || !/^https?:\/\//i.test(cleanSrc)) return null;

  const origin = (() => {
    try {
      return options?.siteUrl ? new URL(options.siteUrl).origin : new URL(cleanSrc).origin;
    } catch {
      return '';
    }
  })();

  const session =
    getEphemeralHostSession(cleanSrc) ||
    (options?.siteUrl ? getEphemeralHostSession(options.siteUrl) : null);

  const headers: Record<string, string> = {
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'User-Agent': session?.userAgent || MOBILE_POSTER_UA,
    ...(origin ? { Referer: `${origin}/` } : {}),
    ...(session?.cookies ? { Cookie: session.cookies } : {}),
  };

  // Android APK path: native HTTP / SOCKS5 proxy bypasses CORS & attaches Referer + Cookie reliably
  const cap =
    typeof window !== 'undefined'
      ? (window as Window & { Capacitor?: CapacitorPosterBridge }).Capacitor
      : undefined;
  const nativeHttp = cap?.Plugins?.CapacitorHttp;
  if (cap?.isNativePlatform?.() && nativeHttp?.get) {
    try {
      const useSocks5 = shouldUseProxyForRequest(options?.useProxy);
      const res =
        useSocks5 && isNativeProxyHttpAvailable()
          ? await nativeProxyHttpRequest({
              url: cleanSrc,
              method: 'GET',
              headers,
              connectTimeout: 7000,
              readTimeout: 7000,
              responseType: 'arraybuffer',
              useProxy: true,
            })
          : await nativeHttp.get({
              url: cleanSrc,
              headers,
              connectTimeout: 7000,
              readTimeout: 7000,
              responseType: 'arraybuffer',
            });
      if (!res || res.status < 200 || res.status >= 400 || typeof res.data !== 'string' || !res.data) {
        return null;
      }
      const rawCt = String(res.headers?.['Content-Type'] || res.headers?.['content-type'] || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (rawCt && !rawCt.startsWith('image/') && rawCt !== 'application/octet-stream') {
        return null;
      }
      const b64 = res.data.replace(/\s+/g, '');
      const mime = rawCt.startsWith('image/')
        ? rawCt
        : b64.startsWith('iVBOR')
          ? 'image/png'
          : b64.startsWith('UklGR')
            ? 'image/webp'
            : b64.startsWith('R0lGOD')
              ? 'image/gif'
              : 'image/jpeg';
      const candidate = `data:${mime};base64,${b64}`;
      return isValidImageDataUrl(candidate) ? candidate : null;
    } catch {
      return null;
    }
  }

  // Web path: fetch through proxyAwareFetch and strictly verify real image magic bytes
  try {
    const res = await proxyAwareFetch(
      cleanSrc,
      {
        method: 'GET',
        headers: { Accept: 'image/*,*/*;q=0.8' },
      },
      options?.useProxy !== false
    );
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) {
      return null;
    }
    const blob = await res.blob();
    return await blobToDataUrl(blob);
  } catch {
    return null;
  }
}

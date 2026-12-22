import type {
  Loader,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderContext,
  LoaderStats,
} from 'hls.js';
import type { CapturedStreamHeaders } from '../types/cloudstream';

export interface NativeHttpGetOptions {
  url: string;
  headers?: Record<string, string>;
  connectTimeout?: number;
  readTimeout?: number;
  responseType?: string;
}

export interface NativeHttpResponse {
  status: number;
  url?: string;
  data: unknown;
  headers?: Record<string, string>;
}

export interface NativeHttpClient {
  get: (options: NativeHttpGetOptions) => Promise<NativeHttpResponse>;
}

const DEFAULT_NATIVE_HLS_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

export function getNativeHttpClient(): NativeHttpClient | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    Capacitor?: {
      isNativePlatform?: () => boolean;
      getPlatform?: () => string;
      Plugins?: {
        CapacitorHttp?: NativeHttpClient;
      };
    };
  };
  const cap = win.Capacitor;
  if (!cap) return null;
  const isNative =
    typeof cap.isNativePlatform === 'function'
      ? cap.isNativePlatform()
      : cap.getPlatform?.() === 'android' || cap.getPlatform?.() === 'ios';
  if (!isNative) return null;
  return cap.Plugins?.CapacitorHttp || null;
}

/**
 * Decodes CapacitorHttp base64 strings (or URL-safe base64 / raw binary views) into Uint8Array.
 */
export function decodeCapacitorBinaryData(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data !== 'string') {
    return new Uint8Array(0);
  }

  const trimmed = data.trim();
  if (!trimmed) return new Uint8Array(0);

  const normalizedB64 = trimmed
    .replace(/\s+/g, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');

  if (/^[A-Za-z0-9+/=]+$/.test(normalizedB64)) {
    try {
      if (typeof atob === 'function') {
        const bin = atob(normalizedB64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) {
          bytes[i] = bin.charCodeAt(i);
        }
        return bytes;
      }
      if (typeof Buffer !== 'undefined') {
        return new Uint8Array(Buffer.from(normalizedB64, 'base64'));
      }
    } catch {
      // Fall back to UTF-8 encoding if data was plain text rather than base64
    }
  }

  return new TextEncoder().encode(data);
}

/**
 * Strips BMP ("BM") disguised header padding from MPEG-TS segments so HTML5 MSE / hls.js
 * sees clean 0x47 sync bytes at offset 0.
 */
export function unwrapBmpDisguisedTs(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength > 32 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const limit = Math.min(bytes.byteLength - 1, 4096);
    for (let i = 14; i < limit; i++) {
      if (
        bytes[i] === 0x47 &&
        (i + 188 >= bytes.byteLength || bytes[i + 188] === 0x47)
      ) {
        return bytes.subarray(i);
      }
    }
  }
  return bytes;
}

export function isHtmlErrorSnippet(textOrBytes: string | Uint8Array): boolean {
  const sample =
    typeof textOrBytes === 'string'
      ? textOrBytes.slice(0, 256).trimStart().toLowerCase()
      : new TextDecoder('utf-8', { fatal: false })
          .decode(textOrBytes.subarray(0, 256))
          .trimStart()
          .toLowerCase();
  return (
    sample.startsWith('<!doctype') ||
    sample.startsWith('<html') ||
    sample.startsWith('<head')
  );
}

export function buildHlsNativeHeaders(params: {
  captured?: CapturedStreamHeaders;
  contextHeaders?: Record<string, string>;
  rangeStart?: number;
  rangeEnd?: number;
  includeReferer?: boolean;
}): Record<string, string> {
  const includeReferer = params.includeReferer !== false;
  const headers: Record<string, string> = {
    Accept: '*/*',
    'User-Agent': params.captured?.userAgent?.trim() || DEFAULT_NATIVE_HLS_UA,
  };

  if (includeReferer && params.captured?.referer?.trim()) {
    const cleanRef = params.captured.referer.trim();
    headers['Referer'] = cleanRef;
    if (!params.captured.origin?.trim()) {
      try {
        headers['Origin'] = new URL(cleanRef).origin;
      } catch {
        // ignore invalid referer URL
      }
    }
  }
  if (includeReferer && params.captured?.origin?.trim()) {
    headers['Origin'] = params.captured.origin.trim();
  }
  if (params.captured?.cookie?.trim()) {
    headers['Cookie'] = params.captured.cookie.trim();
  }
  if (params.contextHeaders) {
    for (const [k, v] of Object.entries(params.contextHeaders)) {
      if (!v) continue;
      if (!includeReferer && (k.toLowerCase() === 'referer' || k.toLowerCase() === 'origin')) {
        continue;
      }
      headers[k] = v;
    }
  }
  if (params.rangeStart !== undefined && params.rangeStart >= 0) {
    const endPart =
      params.rangeEnd !== undefined && params.rangeEnd > params.rangeStart
        ? String(params.rangeEnd - 1)
        : '';
    headers['Range'] = `bytes=${params.rangeStart}-${endPart}`;
  }
  return headers;
}

function createEmptyStats(): LoaderStats {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    aborted: false,
    loaded: 0,
    retry: 0,
    total: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start: now, first: now, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

/**
 * Custom hls.js Loader backed by Android CapacitorHttp.
 * Executes requests natively via OkHttp/HttpURLConnection using the phone's own IP,
 * injecting exact Referer/Origin/Cookie headers without Android WebView CORS restrictions.
 */
export function createCapacitorHlsLoaderClass(
  capturedHeaders?: CapturedStreamHeaders,
  clientOverride?: NativeHttpClient
): new (config: unknown) => Loader<LoaderContext> {
  return class CapacitorHlsLoader implements Loader<LoaderContext> {
    context: LoaderContext | null = null;
    stats: LoaderStats = createEmptyStats();
    private aborted = false;
    private destroyed = false;
    private responseHeaders: Record<string, string> = {};

    constructor(_config: unknown) {
      // hls.js constructs `new LoaderConfig(hls.config)`
    }

    destroy(): void {
      this.destroyed = true;
      this.aborted = true;
      this.context = null;
    }

    abort(): void {
      this.aborted = true;
      this.stats.aborted = true;
    }

    getCacheAge(): number | null {
      return null;
    }

    getResponseHeader(name: string): string | null {
      const target = name.toLowerCase();
      for (const [k, v] of Object.entries(this.responseHeaders)) {
        if (k.toLowerCase() === target) return v;
      }
      return null;
    }

    load(
      context: LoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>
    ): void {
      const nativeHttp = clientOverride || getNativeHttpClient();
      if (!nativeHttp) {
        callbacks.onError(
          { code: 0, text: '未检测到原生 CapacitorHttp 插件' },
          context,
          null,
          this.stats
        );
        return;
      }

      this.context = context;
      this.aborted = false;
      this.responseHeaders = {};
      const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
      this.stats = createEmptyStats();
      this.stats.loading.start = startTime;

      const wantBinary = context.responseType === 'arraybuffer';
      const timeoutMs =
        config?.loadPolicy?.maxTimeToFirstByteMs || config?.timeout || 15000;

      const run = async () => {
        try {
          const initialHeaders = buildHlsNativeHeaders({
            captured: capturedHeaders,
            contextHeaders: context.headers,
            rangeStart: context.rangeStart,
            rangeEnd: context.rangeEnd,
            includeReferer: true,
          });

          let res = await nativeHttp.get({
            url: context.url,
            headers: initialHeaders,
            connectTimeout: timeoutMs,
            readTimeout: timeoutMs,
            responseType: wantBinary ? 'arraybuffer' : 'text',
          });

          if (this.aborted || this.destroyed) return;

          // Retry without Referer/Origin on cross-host CDN 400/403 (matches video interceptor behavior)
          if (
            (res.status === 400 || res.status === 403) &&
            (initialHeaders['Referer'] || initialHeaders['Origin'])
          ) {
            const strippedHeaders = buildHlsNativeHeaders({
              captured: capturedHeaders,
              contextHeaders: context.headers,
              rangeStart: context.rangeStart,
              rangeEnd: context.rangeEnd,
              includeReferer: false,
            });
            res = await nativeHttp.get({
              url: context.url,
              headers: strippedHeaders,
              connectTimeout: timeoutMs,
              readTimeout: timeoutMs,
              responseType: wantBinary ? 'arraybuffer' : 'text',
            });
            if (this.aborted || this.destroyed) return;
          }

          this.responseHeaders = res.headers || {};

          if (res.status < 200 || res.status >= 400) {
            callbacks.onError(
              {
                code: res.status,
                text: `CDN 返回 HTTP ${res.status}（可能防盗链拒绝或链接已过期）`,
              },
              context,
              null,
              this.stats
            );
            return;
          }

          const ct = String(
            this.getResponseHeader('content-type') || ''
          ).toLowerCase();
          if (ct.includes('text/html') || ct.includes('application/xhtml')) {
            callbacks.onError(
              { code: 502, text: '上游返回了 HTML 页面，非视频流数据' },
              context,
              null,
              this.stats
            );
            return;
          }

          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          this.stats.loading.first = now;
          this.stats.loading.end = now;

          if (wantBinary) {
            const decoded = decodeCapacitorBinaryData(res.data);
            if (isHtmlErrorSnippet(decoded)) {
              callbacks.onError(
                { code: 502, text: '分片返回 HTML 报错页面，非视频数据' },
                context,
                null,
                this.stats
              );
              return;
            }
            const cleanBytes = unwrapBmpDisguisedTs(decoded);
            const buffer: ArrayBuffer = new Uint8Array(cleanBytes).buffer;
            this.stats.loaded = buffer.byteLength;
            this.stats.total = buffer.byteLength;
            callbacks.onSuccess(
              {
                url: res.url || context.url,
                data: buffer,
                code: res.status,
              },
              this.stats,
              context,
              null
            );
            return;
          }

          const text =
            typeof res.data === 'string'
              ? res.data
              : JSON.stringify(res.data ?? '');
          if (isHtmlErrorSnippet(text)) {
            callbacks.onError(
              { code: 502, text: '播放列表返回 HTML 页面，非 M3U8 清单' },
              context,
              null,
              this.stats
            );
            return;
          }
          const byteLen = new TextEncoder().encode(text).byteLength;
          this.stats.loaded = byteLen;
          this.stats.total = byteLen;
          callbacks.onSuccess(
            {
              url: res.url || context.url,
              data: text,
              text,
              code: res.status,
            },
            this.stats,
            context,
            null
          );
        } catch (err) {
          if (this.aborted || this.destroyed) return;
          const msg = err instanceof Error ? err.message : '原生网络请求失败';
          callbacks.onError({ code: 0, text: msg }, context, null, this.stats);
        }
      };

      void run();
    }
  };
}

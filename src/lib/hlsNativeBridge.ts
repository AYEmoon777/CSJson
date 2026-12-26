import type {
  Loader,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderContext,
  LoaderStats,
} from 'hls.js';
import type { CapturedStreamHeaders } from '../types/cloudstream';
import {
  isNativeProxyHttpAvailable,
  isNativeWebViewFetchAvailable,
  nativeProxyHttpRequest,
  nativeWebViewFetch,
  type NativeWebViewFetchResult,
} from './nativeBrowser.ts';
import { shouldUseProxyForRequest } from './proxyConfig.ts';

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

export type WebViewRelayFetchFn = (options: {
  url: string;
  baseUrl?: string;
  userAgent?: string;
  range?: string;
  responseType?: 'text' | 'arraybuffer';
  timeoutMs?: number;
}) => Promise<NativeWebViewFetchResult | null>;

const DEFAULT_NATIVE_HLS_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

export function getNativeHttpClient(useProxy: boolean = true): NativeHttpClient | null {
  if (typeof window === 'undefined') return null;
  if (shouldUseProxyForRequest(useProxy) && isNativeProxyHttpAvailable()) {
    return {
      get: async (options: NativeHttpGetOptions): Promise<NativeHttpResponse> => {
        const res = await nativeProxyHttpRequest({
          url: options.url,
          method: 'GET',
          headers: options.headers,
          connectTimeout: options.connectTimeout ?? 10000,
          readTimeout: options.readTimeout ?? 15000,
          responseType: options.responseType === 'arraybuffer' ? 'arraybuffer' : 'text',
          useProxy: true,
        });
        if (!res) {
          throw new Error('原生 SOCKS5 代理请求失败');
        }
        return {
          status: res.status,
          url: res.url,
          data: res.data,
          headers: res.headers,
        };
      },
    };
  }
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
 * Strips BMP/PNG/JPEG/GIF disguised image-header padding from MPEG-TS segments so
 * HTML5 MSE / hls.js sees clean 0x47 sync bytes at offset 0.
 */
export function unwrapBmpDisguisedTs(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength <= 32 || bytes[0] === 0x47) {
    return bytes;
  }
  const isBmp = bytes[0] === 0x42 && bytes[1] === 0x4d;
  const isPng =
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isGif = bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
  if (!isBmp && !isPng && !isJpeg && !isGif) {
    return bytes;
  }
  const limit = Math.min(bytes.byteLength - 1, 16384);
  for (let i = 14; i < limit; i++) {
    if (
      bytes[i] === 0x47 &&
      (i + 188 >= bytes.byteLength || bytes[i + 188] === 0x47)
    ) {
      return bytes.subarray(i);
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

function extractHostKey(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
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
 * Custom hls.js Loader backed by Android CapacitorHttp with automatic Chromium
 * WebView fetch relay escalation on Cloudflare/CDN TLS-fingerprint HTTP 403/503 blocks.
 */
export function createCapacitorHlsLoaderClass(
  capturedHeaders?: CapturedStreamHeaders,
  clientOverride?: NativeHttpClient,
  options?: {
    webViewFetchOverride?: WebViewRelayFetchFn;
    onRelayActivated?: () => void;
    useProxy?: boolean;
  }
): new (config: unknown) => Loader<LoaderContext> {
  // Remember hosts that require Chromium WebView relay across playlists & segments for this player session
  const webViewRelayHosts = new Set<string>();
  const siteUseProxy = options?.useProxy !== false;

  const resolveWebViewFetch = (): WebViewRelayFetchFn | null => {
    if (options?.webViewFetchOverride) return options.webViewFetchOverride;
    return isNativeWebViewFetchAvailable() ? nativeWebViewFetch : null;
  };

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
      const nativeHttp = clientOverride || getNativeHttpClient(siteUseProxy);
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
          const hostKey = extractHostKey(context.url);
          const initialHeaders = buildHlsNativeHeaders({
            captured: capturedHeaders,
            contextHeaders: context.headers,
            rangeStart: context.rangeStart,
            rangeEnd: context.rangeEnd,
            includeReferer: true,
          });
          const wvFetch = resolveWebViewFetch();
          const baseOrigin =
            capturedHeaders?.referer?.trim() ||
            capturedHeaders?.origin?.trim() ||
            context.url;

          const tryWebViewRelay = async (): Promise<NativeHttpResponse | null> => {
            if (!wvFetch) return null;
            const wvRes = await wvFetch({
              url: context.url,
              baseUrl: baseOrigin,
              userAgent: capturedHeaders?.userAgent?.trim() || DEFAULT_NATIVE_HLS_UA,
              ...(initialHeaders['Range'] ? { range: initialHeaders['Range'] } : {}),
              responseType: wantBinary ? 'arraybuffer' : 'text',
              timeoutMs,
            });
            if (!wvRes || wvRes.status < 200 || wvRes.status >= 400) {
              return null;
            }
            const hdrs: Record<string, string> = {};
            if (wvRes.contentType) hdrs['content-type'] = wvRes.contentType;
            if (wvRes.contentRange) hdrs['content-range'] = wvRes.contentRange;
            if (wvRes.acceptRanges) hdrs['accept-ranges'] = wvRes.acceptRanges;
            if (hostKey) webViewRelayHosts.add(hostKey);
            options?.onRelayActivated?.();
            return {
              status: wvRes.status,
              url: wvRes.url || context.url,
              data: wvRes.data,
              headers: hdrs,
            };
          };

          const looksExplicitlyHls =
            /(?:\.m3u8|\/hls\d*\/|\/v\/eyj|(?:playlist|master|index|chunklist)[^/?#]*\.txt)(?:[/?#]|$)/i.test(
              context.url
            );
          const manifestProbeHeaders =
            !wantBinary && !looksExplicitlyHls && !initialHeaders['Range']
              ? { ...initialHeaders, Range: 'bytes=0-65535' }
              : initialHeaders;

          let res: NativeHttpResponse | null = null;

          // Fast path: host already learned to need Chromium WebView relay
          if (hostKey && webViewRelayHosts.has(hostKey)) {
            res = await tryWebViewRelay();
            if (this.aborted || this.destroyed) return;
          }

          if (!res) {
            res = await nativeHttp.get({
              url: context.url,
              headers: manifestProbeHeaders,
              connectTimeout: timeoutMs,
              readTimeout: timeoutMs,
              responseType: wantBinary ? 'arraybuffer' : 'text',
            });

            if (this.aborted || this.destroyed) return;

            if (!wantBinary && !looksExplicitlyHls && res.status >= 200 && res.status < 400) {
              const probeCt = String(
                res.headers?.['content-type'] || res.headers?.['Content-Type'] || ''
              ).toLowerCase();
              const probeHead =
                typeof res.data === 'string' ? res.data.replace(/^\uFEFF/, '').trimStart() : '';
              const looksLikeM3u8 =
                probeCt.includes('mpegurl') || probeHead.startsWith('#EXTM3U');
              const looksLikeBinaryVideo =
                probeCt.startsWith('video/') ||
                probeCt.includes('octet-stream') ||
                (res.status === 206 && !looksLikeM3u8);
              if (looksLikeBinaryVideo && !looksLikeM3u8) {
                callbacks.onError(
                  { code: 415, text: 'NON_HLS_PROGRESSIVE_STREAM' },
                  context,
                  null,
                  this.stats
                );
                return;
              }
            }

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

            // Escalate Cloudflare/CDN TLS-fingerprint 403/503 blocks to Chromium WebView fetch relay
            if ((res.status === 403 || res.status === 503) && wvFetch) {
              const relayRes = await tryWebViewRelay();
              if (this.aborted || this.destroyed) return;
              if (relayRes) {
                res = relayRes;
              }
            }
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

import { analyzeHtmlDocument } from './extractor';
import { SAMPLE_SITE_FIXTURES } from './sampleFixtures';
import { apiUrl } from './api';
import type {
  BatchExtractResponse,
  ExtractedSiteProfile,
  ExtractionErrorItem,
} from '../types/cloudstream';

interface CapacitorHttpResponse {
  status: number;
  url?: string;
  data: unknown;
  headers?: Record<string, string>;
}

interface CapacitorBridge {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: {
    CapacitorHttp?: {
      get: (options: {
        url: string;
        headers?: Record<string, string>;
        connectTimeout?: number;
        readTimeout?: number;
        responseType?: string;
      }) => Promise<CapacitorHttpResponse>;
    };
  };
}

function getCapacitorBridge(): CapacitorBridge | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as { Capacitor?: CapacitorBridge };
  return win.Capacitor || null;
}

export function isNativeAndroidApp(): boolean {
  const cap = getCapacitorBridge();
  if (!cap) return false;
  if (typeof cap.isNativePlatform === 'function') {
    return cap.isNativePlatform();
  }
  const platform = typeof cap.getPlatform === 'function' ? cap.getPlatform() : '';
  return platform === 'android' || platform === 'ios';
}

export function validateClientHttpUrl(rawUrl: string): { ok: boolean; url?: URL; error?: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: '网址不能为空' };
  }
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: `不支持的协议 ${parsed.protocol}` };
    }
    if (!parsed.hostname.includes('.')) {
      return { ok: false, error: '请输入完整的公网域名（例如 https://example.com）' };
    }
    return { ok: true, url: parsed };
  } catch {
    return { ok: false, error: '网址格式不正确，请以 http:// 或 https:// 开头' };
  }
}

const MOBILE_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

async function fetchHtmlDirectly(targetUrl: string, timeoutMs = 12000): Promise<{
  finalUrl: string;
  html: string;
}> {
  const cap = getCapacitorBridge();
  const nativeHttp = cap?.Plugins?.CapacitorHttp;

  // Prefer Capacitor's native Android HTTP plugin when running inside the APK (no CORS restrictions)
  if (isNativeAndroidApp() && nativeHttp?.get) {
    const res = await nativeHttp.get({
      url: targetUrl,
      headers: MOBILE_HEADERS,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
      responseType: 'text',
    });

    if (res.status < 200 || res.status >= 400) {
      throw new Error(`目标网站返回状态码 HTTP ${res.status}`);
    }

    const html = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
    return { finalUrl: res.url || targetUrl, html: html.slice(0, 2 * 1024 * 1024) };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(targetUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: isNativeAndroidApp() ? MOBILE_HEADERS : undefined,
    });
    if (!res.ok) {
      throw new Error(`目标网站返回状态码 HTTP ${res.status}`);
    }
    const html = await res.text();
    return { finalUrl: res.url || targetUrl, html: html.slice(0, 2 * 1024 * 1024) };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('请求目标网站超时，可尝试“源码粘贴提取”模式');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function extractUrlsLocally(
  urls: string[],
  includeDetailProbe: boolean
): Promise<BatchExtractResponse> {
  const sites: ExtractedSiteProfile[] = [];
  const errors: ExtractionErrorItem[] = [];
  const native = isNativeAndroidApp();

  for (const rawTarget of urls) {
    const normalized = /^https?:\/\//i.test(rawTarget) ? rawTarget : `https://${rawTarget}`;

    const sampleMatch = SAMPLE_SITE_FIXTURES.find(
      (fixture) => fixture.url.replace(/\/+$/, '') === normalized.replace(/\/+$/, '')
    );
    if (sampleMatch) {
      sites.push(
        analyzeHtmlDocument(sampleMatch.html, sampleMatch.url, {
          sourceMode: 'sample',
          detailHtml: includeDetailProbe ? sampleMatch.detailHtml : undefined,
        })
      );
      continue;
    }

    const check = validateClientHttpUrl(normalized);
    if (!check.ok || !check.url) {
      errors.push({ url: rawTarget, error: check.error || '网址格式不正确' });
      continue;
    }

    try {
      const { finalUrl, html } = await fetchHtmlDirectly(check.url.toString(), 12000);
      const initialProfile = analyzeHtmlDocument(html, finalUrl, { sourceMode: 'live' });

      let detailHtml: string | undefined;
      if (includeDetailProbe && initialProfile.sampleItems.length > 0) {
        const firstItemUrl = initialProfile.sampleItems[0].url;
        try {
          if (new URL(firstItemUrl).origin === new URL(finalUrl).origin) {
            const detailRes = await fetchHtmlDirectly(firstItemUrl, 7000);
            detailHtml = detailRes.html;
          }
        } catch {
          // Best-effort detail probe; ignore failures
        }
      }

      const finalProfile = detailHtml
        ? analyzeHtmlDocument(html, finalUrl, { sourceMode: 'live', detailHtml })
        : initialProfile;

      sites.push(finalProfile);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '抓取目标网页失败';
      const friendly =
        !native && /failed to fetch|networkerror|load failed|cors/i.test(msg)
          ? '当前环境未连接后端代理且目标站不允许浏览器跨域抓取，请改用“源码粘贴提取”或使用安卓 APK 直接抓取。'
          : msg;
      errors.push({ url: rawTarget, error: friendly });
    }
  }

  return { sites, errors };
}

export interface OptionalExtractHeaders {
  customCookie?: string;
  customReferer?: string;
  customUserAgent?: string;
}

/**
 * Smart multi-environment extractor:
 * - Inside native Android APK (without custom API server): fetches & parses directly on-device via CapacitorHttp + Cheerio.
 * - On web (or when backend is reachable): uses `/api/extract` first, with automatic fallback to on-device extraction.
 */
export async function extractUrlsSmart(
  urls: string[],
  includeDetailProbe: boolean,
  requestHeaders?: OptionalExtractHeaders
): Promise<BatchExtractResponse> {
  const endpoint = apiUrl('/api/extract');
  const hasExplicitBackend = /^https?:\/\//i.test(endpoint);

  // In standalone Android APK without an explicit remote API backend, run directly on-device
  if (isNativeAndroidApp() && !hasExplicitBackend) {
    return extractUrlsLocally(urls, includeDetailProbe);
  }

  try {
    const payload: Record<string, unknown> = { urls, includeDetailProbe };
    if (requestHeaders?.customCookie?.trim()) {
      payload['customCookie'] = requestHeaders.customCookie.trim();
    }
    if (requestHeaders?.customReferer?.trim()) {
      payload['customReferer'] = requestHeaders.customReferer.trim();
    }
    if (requestHeaders?.customUserAgent?.trim()) {
      payload['customUserAgent'] = requestHeaders.customUserAgent.trim();
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      // Static hosting or APK WebView returned HTML/404 instead of backend JSON -> fall back locally
      return extractUrlsLocally(urls, includeDetailProbe);
    }

    const data = (await response.json()) as BatchExtractResponse & { error?: string };
    if (!response.ok) {
      throw new Error(data.error || `提取请求失败 (HTTP ${response.status})`);
    }
    return {
      sites: data.sites || [],
      errors: data.errors || [],
    };
  } catch (err) {
    // If backend threw a structured validation error, rethrow it
    if (err instanceof Error && !/failed to fetch|networkerror|load failed|json/i.test(err.message)) {
      throw err;
    }
    // Otherwise backend is unavailable (e.g. standalone APK / static deployment) -> run locally
    return extractUrlsLocally(urls, includeDetailProbe);
  }
}

/**
 * Parses pasted HTML directly on-device (works 100% offline in both Android APK and Web).
 */
export function extractHtmlLocally(url: string, html: string): ExtractedSiteProfile {
  const check = validateClientHttpUrl(url);
  if (!check.ok || !check.url) {
    throw new Error(check.error || '网站地址格式不正确');
  }
  if (!html.trim()) {
    throw new Error('请粘贴网页完整 HTML 源码后再点击解析');
  }
  if (html.length > 2 * 1024 * 1024) {
    throw new Error('HTML 内容超过 2MB 大小限制');
  }
  return analyzeHtmlDocument(html, check.url.toString(), { sourceMode: 'html' });
}

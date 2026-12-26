import { analyzeHtmlDocument } from './extractor';
import {
  enrichHtmlProfile,
  runUnifiedSiteExtraction,
  wrapFetcherWithCookieGate,
  type PipelineFetchOptions,
  type PipelineFetcher,
} from './extractPipeline';
import {
  liveSearchSite,
  matchesSearchQuery,
  sniffAndVerifySearchDirectories,
  type GenericSearchFetcher,
  type LiveSearchTestResult,
  type SniffSearchDirectoriesResult,
} from './searchEngine';
import {
  DEFAULT_VERIFIER_UA,
  verifySitePlaybackWorkflow,
  verifyStreamPlayability,
  type VerifierFetcher,
  type VerifyPlaybackResult,
} from './playbackVerifier';
import {
  shouldPreferDirectSilentSniff,
  SILENT_SNIFF_TEMPLATE_DEFAULTS,
} from './silentSniffTemplate';
import {
  buildFastEpisodeVerification,
  extractFastEpisodeStreamFromHtml,
} from './fastEpisodeDecrypt';
import { SAMPLE_SITE_FIXTURES } from './sampleFixtures';
import { isAntiBotChallengeHtml } from './fallbackExtract';
import {
  fetchNativePageHtml,
  getEphemeralHostSession,
  isMediaResourceUrl,
  isNativeAutoChallengeAvailable,
  isNativePageHtmlAvailable,
  isNativePlaybackSniffAvailable,
  isNativeProxyHttpAvailable,
  markEphemeralHostSessionExpired,
  nativeProxyHttpRequest,
  sniffNativePlayback,
  solveNativeChallenge,
  stripEphemeralAntiBotCookies,
  updateHostSessionExpiryFromHeaders,
  warmNativeAdblockSession,
} from './nativeBrowser';
import {
  buildProxyRequestHeaders,
  shouldUseProxyForRequest,
} from './proxyConfig';
import { apiUrl } from './api';
import type {
  BatchExtractResponse,
  CapturedStreamHeaders,
  ExtractedSiteProfile,
  ExtractionErrorItem,
  PlaybackVerificationSummary,
  VerifiedStreamRoute,
} from '../types/cloudstream';

interface CapacitorHttpRequestOptions {
  url: string;
  headers?: Record<string, string>;
  data?: unknown;
  connectTimeout?: number;
  readTimeout?: number;
  responseType?: string;
}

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
      get: (options: CapacitorHttpRequestOptions) => Promise<CapacitorHttpResponse>;
      post?: (options: CapacitorHttpRequestOptions) => Promise<CapacitorHttpResponse>;
      request?: (
        options: CapacitorHttpRequestOptions & { method: string }
      ) => Promise<CapacitorHttpResponse>;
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

function withClientTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  timeoutMessage: string,
  useProxy: boolean = true
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const proxyHeaders = buildProxyRequestHeaders(useProxy);
  let mergedHeaders = init.headers;
  if (Object.keys(proxyHeaders).length > 0) {
    const h = new Headers(init.headers);
    for (const [k, v] of Object.entries(proxyHeaders)) {
      h.set(k, v);
    }
    mergedHeaders = h;
  }
  try {
    return await fetch(url, { ...init, headers: mergedHeaders, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(timeoutMessage);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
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

export interface OptionalExtractHeaders {
  customCookie?: string;
  customReferer?: string;
  customUserAgent?: string;
  useProxy?: boolean;
}

const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function dedupeCookieHeader(...parts: Array<string | undefined>): string {
  const map = new Map<string, string>();
  for (const part of parts) {
    if (!part) continue;
    for (const seg of part.split(';')) {
      const trimmed = seg.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();
      if (key) {
        map.set(key, `${key}=${val}`);
      }
    }
  }
  return Array.from(map.values()).join('; ');
}

function hasCfMitigatedHeader(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'cf-mitigated' && String(v).toLowerCase().includes('challenge')) {
      return true;
    }
  }
  return false;
}

function isPermanentWafBlockHtml(html: string): boolean {
  if (!html) return false;
  const hasHardBlock =
    /sorry,\s*you have been blocked|you are unable to access|attention required!\s*\|\s*cloudflare|cf-error-details/i.test(
      html
    );
  if (!hasHardBlock) return false;
  const hasSolvableChallenge =
    /__?cf_chl_opt|cf-turnstile|just a moment|checking (?:your )?browser|cf-browser-verification/i.test(
      html
    );
  return !hasSolvableChallenge;
}

function isCrossOriginMediaBlock(
  targetUrl: string,
  headers: Record<string, string>,
  body: string
): boolean {
  if (isMediaResourceUrl(targetUrl)) return true;
  const ref = headers['Referer'] || '';
  if (!ref || !isPermanentWafBlockHtml(body)) return false;
  try {
    return new URL(ref).origin !== new URL(targetUrl).origin;
  } catch {
    return false;
  }
}

function buildClientHeaders(
  targetUrl: string,
  opts?: PipelineFetchOptions,
  extra?: OptionalExtractHeaders
): Record<string, string> {
  const hostSession = getEphemeralHostSession(targetUrl);
  const isAjax = Boolean(opts?.acceptJson || opts?.acceptJsonOrXml || opts?.method === 'POST');
  const headers: Record<string, string> = {
    'User-Agent':
      extra?.customUserAgent?.trim() ||
      hostSession?.userAgent ||
      (opts?.profile === 'desktop' ? DESKTOP_UA : MOBILE_UA),
    Accept:
      opts?.acceptJson || opts?.acceptJsonOrXml
        ? 'application/json, text/javascript, */*; q=0.01'
        : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  };
  const referer = opts?.referer || extra?.customReferer?.trim();
  if (referer) headers['Referer'] = referer;
  const mergedCookie = dedupeCookieHeader(
    extra?.customCookie?.trim(),
    opts?.cookie?.trim(),
    hostSession?.cookies
  );
  if (mergedCookie) headers['Cookie'] = mergedCookie;
  if (isAjax) headers['X-Requested-With'] = 'XMLHttpRequest';
  if (opts?.method === 'POST' || isAjax) {
    try {
      headers['Origin'] = new URL(targetUrl).origin;
    } catch {
      // ignore invalid URL
    }
  }
  return headers;
}

async function fetchDirectly(
  targetUrl: string,
  opts?: PipelineFetchOptions,
  extraHeaders?: OptionalExtractHeaders,
  retryCount = 0
): Promise<{ finalUrl: string; body: string; status: number }> {
  const timeoutMs = opts?.timeoutMs ?? 12000;
  const method = opts?.method || 'GET';
  const headers = buildClientHeaders(targetUrl, opts, extraHeaders);
  const hasFormBody = Boolean(method === 'POST' && opts?.body && Object.keys(opts.body).length > 0);
  const encodedBody = hasFormBody && opts?.body ? new URLSearchParams(opts.body).toString() : undefined;

  const cap = getCapacitorBridge();
  const nativeHttp = cap?.Plugins?.CapacitorHttp;
  const siteUseProxy = extraHeaders?.useProxy !== false;
  const routeViaNativeSocks = shouldUseProxyForRequest(siteUseProxy) && isNativeProxyHttpAvailable();

  // Prefer native Android HTTP when running inside the APK (no CORS restrictions)
  if (isNativeAndroidApp() && (nativeHttp || routeViaNativeSocks)) {
    if (hasFormBody) {
      // Capacitor 6 Android CapacitorHttp expects a plain JS object when Content-Type is application/x-www-form-urlencoded
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    const reqOpts: CapacitorHttpRequestOptions = {
      url: targetUrl,
      headers,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
      responseType: 'text',
      ...(hasFormBody && opts?.body ? { data: opts.body } : {}),
    };

    let res: CapacitorHttpResponse;
    try {
      if (routeViaNativeSocks) {
        const proxied = await nativeProxyHttpRequest({
          url: targetUrl,
          method,
          headers,
          ...(encodedBody !== undefined ? { data: encodedBody } : {}),
          connectTimeout: timeoutMs,
          readTimeout: timeoutMs,
          responseType: 'text',
          useProxy: true,
        });
        if (!proxied) throw new Error('原生 SOCKS5 代理请求不可用');
        res = {
          status: proxied.status,
          url: proxied.url,
          data: proxied.data,
          headers: proxied.headers,
        };
      } else if (nativeHttp) {
        res =
          method === 'POST' && nativeHttp.post
            ? await nativeHttp.post(reqOpts)
            : method === 'POST' && nativeHttp.request
              ? await nativeHttp.request({ ...reqOpts, method: 'POST' })
              : await nativeHttp.get(reqOpts);
      } else {
        throw new Error('原生网络通道不可用');
      }
    } catch (nativeErr) {
      const errMsg = nativeErr instanceof Error ? nativeErr.message : String(nativeErr || '');
      const isTlsOrTransportErr =
        /tls|ssl|handshake|packet header|reset|eof|socket|protocol|cert|closed|timeout|network/i.test(
          errMsg
        );
      if (
        isTlsOrTransportErr &&
        method === 'GET' &&
        !opts?.acceptJson &&
        !opts?.acceptJsonOrXml &&
        isNativePageHtmlAvailable()
      ) {
        const hl = await fetchNativePageHtml({
          url: targetUrl,
          ua: opts?.profile === 'desktop' ? 'desktop' : 'mobile',
          cookie: headers['Cookie'],
          referer: headers['Referer'],
          timeoutMs: Math.max(timeoutMs, 13000),
          useProxy: siteUseProxy,
        });
        if (hl?.ok && hl.html) {
          return {
            finalUrl: hl.url || targetUrl,
            body: hl.html.slice(0, 2 * 1024 * 1024),
            status: hl.status || 200,
          };
        }
        if (hl?.interactiveChallenge) {
          throw new Error(
            '检测到 Cloudflare 交互式人机验证，请点击“打开内置浏览器协助验证”完成勾选后自动继续'
          );
        }
      }
      throw nativeErr;
    }

    const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
    const skipChallengeForMedia = isCrossOriginMediaBlock(targetUrl, headers, body);
    const isChallenge =
      !skipChallengeForMedia &&
      (hasCfMitigatedHeader(res.headers) || isAntiBotChallengeHtml(body));

    if (
      !skipChallengeForMedia &&
      (isChallenge || res.status === 403 || res.status === 503) &&
      method === 'GET' &&
      !opts?.acceptJson &&
      !opts?.acceptJsonOrXml &&
      isNativePageHtmlAvailable()
    ) {
      const hl = await fetchNativePageHtml({
        url: targetUrl,
        ua: opts?.profile === 'desktop' ? 'desktop' : 'mobile',
        cookie: headers['Cookie'],
        referer: headers['Referer'],
        timeoutMs: Math.max(timeoutMs, 12000),
        useProxy: siteUseProxy,
      });
      if (hl?.ok && hl.html && !isAntiBotChallengeHtml(hl.html)) {
        return {
          finalUrl: hl.url || targetUrl,
          body: hl.html.slice(0, 2 * 1024 * 1024),
          status: hl.status || 200,
        };
      }
      if (hl?.interactiveChallenge) {
        throw new Error(
          '检测到 Cloudflare 交互式人机验证，请点击“内置浏览器打开/验证搜索页”完成勾选'
        );
      }
    }

    if (isChallenge && !skipChallengeForMedia && retryCount < 1 && isNativeAutoChallengeAvailable()) {
      const hostSession = getEphemeralHostSession(targetUrl);
      const hadCookie = Boolean(
        hostSession?.cookies || /cf_clearance=/i.test(headers['Cookie'] || '')
      );
      const solved = await solveNativeChallenge({
        url: targetUrl,
        ua: 'mobile',
        forceFresh: hadCookie,
        useProxy: siteUseProxy,
      });
      if (solved.solved) {
        return fetchDirectly(targetUrl, opts, extraHeaders, retryCount + 1);
      }
    }

    if (res.status < 200 || res.status >= 400) {
      if (isChallenge) {
        throw new Error(
          `检测到反爬人机验证 (HTTP ${res.status})，请点击“内置浏览器抓源码”完成验证后自动同步会话 Cookie 与 UA`
        );
      }
      throw new Error(`目标网站返回状态码 HTTP ${res.status}`);
    }

    return {
      finalUrl: res.url || targetUrl,
      body: body.slice(0, 2 * 1024 * 1024),
      status: res.status,
    };
  }

  if (encodedBody) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(targetUrl, {
      method,
      signal: controller.signal,
      headers: isNativeAndroidApp() || encodedBody ? headers : undefined,
      ...(encodedBody ? { body: encodedBody } : {}),
    });
    const body = await res.text();
    if (!res.ok) {
      if ((res.status === 403 || res.status === 503) && isAntiBotChallengeHtml(body)) {
        throw new Error(
          `检测到反爬人机验证 (HTTP ${res.status})，请点击“内置浏览器抓源码”完成验证后自动同步会话 Cookie 与 UA`
        );
      }
      throw new Error(`目标网站返回状态码 HTTP ${res.status}`);
    }
    return {
      finalUrl: res.url || targetUrl,
      body: body.slice(0, 2 * 1024 * 1024),
      status: res.status,
    };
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
  includeDetailProbe: boolean,
  requestHeaders?: OptionalExtractHeaders
): Promise<BatchExtractResponse> {
  const sites: ExtractedSiteProfile[] = [];
  const errors: ExtractionErrorItem[] = [];
  const native = isNativeAndroidApp();

  const fetcher: PipelineFetcher = (url, opts) => fetchDirectly(url, opts, requestHeaders);

  for (const rawTarget of urls) {
    const normalized = /^https?:\/\//i.test(rawTarget) ? rawTarget : `https://${rawTarget}`;

    const sampleMatch = SAMPLE_SITE_FIXTURES.find(
      (fixture) => fixture.url.replace(/\/+$/, '') === normalized.replace(/\/+$/, '')
    );
    if (sampleMatch) {
      sites.push(
        enrichHtmlProfile(sampleMatch.html, sampleMatch.url, {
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
      const finalProfile = await runUnifiedSiteExtraction(check.url.toString(), fetcher, {
        includeDetailProbe,
        includeSearchProbe: true,
      });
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

/**
 * Smart multi-environment extractor:
 * - Inside native Android APK (without custom API server): runs the full 5-stage pipeline directly on-device via CapacitorHttp.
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
    return withClientTimeout(
      extractUrlsLocally(urls, includeDetailProbe, requestHeaders),
      40000,
      '提取站点规则超时（40秒），请检查网络或改用源码粘贴'
    );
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

    const response = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      38000,
      '自动提取服务响应超时（38秒），已自动停止',
      requestHeaders?.useProxy !== false
    );

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return extractUrlsLocally(urls, includeDetailProbe, requestHeaders);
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
    if (err instanceof Error && !/failed to fetch|networkerror|load failed|json/i.test(err.message)) {
      throw err;
    }
    return extractUrlsLocally(urls, includeDetailProbe, requestHeaders);
  }
}

/**
 * Live-tests a Chinese or English search query against an extracted site profile.
 * Works via `/api/test-search` on Web and directly on-device via CapacitorHttp inside the Android APK.
 */
export async function testSiteSearchSmart(
  site: ExtractedSiteProfile,
  query: string,
  requestHeaders?: OptionalExtractHeaders
): Promise<LiveSearchTestResult> {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new Error('请输入要测试搜索的中文或英文影片名称');
  }

  // Handle sample sites offline immediately
  const sampleMatch = SAMPLE_SITE_FIXTURES.find(
    (f) => f.url.replace(/\/+$/, '') === site.mainUrl.replace(/\/+$/, '')
  );
  if (sampleMatch) {
    const parsed = analyzeHtmlDocument(sampleMatch.html, sampleMatch.url, { sourceMode: 'sample' });
    const hits = parsed.sampleItems.filter((item) =>
      item.title.toLowerCase().includes(trimmed.toLowerCase())
    );
    return {
      query: trimmed,
      items: hits.length > 0 ? hits : parsed.sampleItems,
      usedTemplate: site.searchUrlTemplate,
      usedMethod: site.searchConfig?.method || 'GET',
      responseType: 'html',
      directMatchCount: hits.length,
      trace: ['示例站点本地匹配测试完成'],
    };
  }

  const endpoint = apiUrl('/api/test-search');
  const hasExplicitBackend = /^https?:\/\//i.test(endpoint);

  const effectiveUseProxy = requestHeaders?.useProxy ?? (site.useProxy !== false);
  const effectiveRequestHeaders: OptionalExtractHeaders = {
    ...requestHeaders,
    useProxy: effectiveUseProxy,
  };

  const runOnDevice = async (): Promise<LiveSearchTestResult> => {
    const initialCookies: Record<string, string> = {};
    try {
      const persistedCookie = stripEphemeralAntiBotCookies(site.searchConfig?.autoCookie);
      if (persistedCookie) {
        initialCookies[new URL(site.mainUrl).origin] = persistedCookie;
      }
    } catch {
      // ignore invalid mainUrl
    }
    const { fetcher: gatedFetch } = wrapFetcherWithCookieGate(
      (url: string, opts?: PipelineFetchOptions) => fetchDirectly(url, opts, effectiveRequestHeaders),
      initialCookies
    );
    const searchFetcher: GenericSearchFetcher = async (url, opts) => {
      const res = await gatedFetch(url, {
        method: opts?.method || 'GET',
        body: opts?.body,
        timeoutMs: opts?.timeoutMs ?? 6000,
        profile: 'mobile',
        acceptJson: opts?.acceptJson,
        referer: opts?.referer || `${site.mainUrl}/`,
        cookie: opts?.cookie,
      });
      return { finalUrl: res.finalUrl, body: res.body, status: res.status };
    };
    return liveSearchSite(site, trimmed, searchFetcher, {
      maxCandidates: 9,
      timeoutMs: 9000,
      primaryTimeoutMs: 15000,
      totalTimeoutMs: 26000,
    });
  };

  if (isNativeAndroidApp() && !hasExplicitBackend) {
    return withClientTimeout(
      runOnDevice(),
      30000,
      '搜索测试超时（30秒），已自动停止'
    );
  }

  try {
    const payload: Record<string, unknown> = { site, query: trimmed };
    if (requestHeaders?.customCookie?.trim()) payload['customCookie'] = requestHeaders.customCookie.trim();
    if (requestHeaders?.customReferer?.trim()) payload['customReferer'] = requestHeaders.customReferer.trim();
    if (requestHeaders?.customUserAgent?.trim()) payload['customUserAgent'] = requestHeaders.customUserAgent.trim();

    const resp = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      32000,
      '搜索实测请求超时（32秒），已自动停止',
      effectiveUseProxy
    );
    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return withClientTimeout(runOnDevice(), 30000, '搜索测试超时（30秒），已自动停止');
    }
    const data = (await resp.json()) as LiveSearchTestResult & { error?: string };
    if (!resp.ok) {
      throw new Error(data.error || `搜索实测失败 (HTTP ${resp.status})`);
    }
    return data;
  } catch (err) {
    if (err instanceof Error && !/failed to fetch|networkerror|load failed|json/i.test(err.message)) {
      throw err;
    }
    return withClientTimeout(runOnDevice(), 30000, '搜索测试超时（30秒），已自动停止');
  }
}

/**
 * Sniffs multiple candidate search directories from the target site's HTML/forms/links/scripts
 * plus CMS presets and verifies them one-by-one (in fast concurrent batches) on both Web and Android APK.
 */
export async function sniffSearchDirectoriesSmart(
  site: ExtractedSiteProfile,
  query?: string,
  requestHeaders?: OptionalExtractHeaders
): Promise<SniffSearchDirectoriesResult> {
  const trimmed = (query || '').trim();
  const sampleMatch = SAMPLE_SITE_FIXTURES.find(
    (f) => f.url.replace(/\/+$/, '') === site.mainUrl.replace(/\/+$/, '')
  );
  if (sampleMatch) {
    const parsed = analyzeHtmlDocument(sampleMatch.html, sampleMatch.url, { sourceMode: 'sample' });
    const effectiveQuery = trimmed || parsed.sampleItems[0]?.title || '电影';
    const hits = parsed.sampleItems.filter((item) => matchesSearchQuery(item.title, effectiveQuery));
    const attempt = {
      template: site.searchUrlTemplate || parsed.searchUrlTemplate,
      method: (site.searchConfig?.method || 'GET') as 'GET' | 'POST',
      paramName: site.searchConfig?.paramName || 'wd',
      kind: 'html' as const,
      source: 'html-form' as const,
      label: '示例站点内置搜索目录',
      status: (hits.length > 0 ? 'verified' : 'partial') as 'verified' | 'partial',
      directMatchCount: hits.length,
      totalCount: parsed.sampleItems.length,
      matchedSelector: parsed.selectors.listItem,
      responseType: 'html' as const,
      sampleItems: (hits.length > 0 ? hits : parsed.sampleItems).slice(0, 5),
      discoveredConfig: {
        method: (site.searchConfig?.method || 'GET') as 'GET' | 'POST',
        paramName: site.searchConfig?.paramName || 'wd',
        listItemSelector: parsed.selectors.listItem,
        responseType: 'html' as const,
        verified: hits.length > 0,
        verifiedQuery: effectiveQuery,
        verifiedCount: hits.length,
      },
      durationMs: 10,
    };
    return {
      query: effectiveQuery,
      queryAutoPicked: !trimmed,
      sniffedCount: 1,
      testedCount: 1,
      verifiedCount: hits.length > 0 ? 1 : 0,
      bestAttempt: attempt,
      attempts: [attempt],
      trace: ['示例站点本地嗅探与验证完成'],
    };
  }

  const endpoint = apiUrl('/api/sniff-search');
  const hasExplicitBackend = /^https?:\/\//i.test(endpoint);

  const effectiveUseProxy = requestHeaders?.useProxy ?? (site.useProxy !== false);
  const effectiveRequestHeaders: OptionalExtractHeaders = {
    ...requestHeaders,
    useProxy: effectiveUseProxy,
  };

  const runOnDevice = async (): Promise<SniffSearchDirectoriesResult> => {
    const initialCookies: Record<string, string> = {};
    try {
      const persistedCookie = stripEphemeralAntiBotCookies(site.searchConfig?.autoCookie);
      if (persistedCookie) {
        initialCookies[new URL(site.mainUrl).origin] = persistedCookie;
      }
    } catch {
      // ignore invalid mainUrl
    }
    const { fetcher: gatedFetch } = wrapFetcherWithCookieGate(
      (url: string, opts?: PipelineFetchOptions) => fetchDirectly(url, opts, effectiveRequestHeaders),
      initialCookies
    );
    const searchFetcher: GenericSearchFetcher = async (url, opts) => {
      const res = await gatedFetch(url, {
        method: opts?.method || 'GET',
        body: opts?.body,
        timeoutMs: opts?.timeoutMs ?? 5000,
        profile: 'mobile',
        acceptJson: opts?.acceptJson,
        referer: opts?.referer || `${site.mainUrl}/`,
        cookie: opts?.cookie,
      });
      return { finalUrl: res.finalUrl, body: res.body, status: res.status };
    };
    return sniffAndVerifySearchDirectories(site, trimmed, searchFetcher, {
      maxCandidates: 15,
      concurrency: 3,
      timeoutMs: 5000,
      stopAfterVerifiedCount: 3,
      totalTimeoutMs: 20000,
    });
  };

  if (isNativeAndroidApp() && !hasExplicitBackend) {
    return withClientTimeout(
      runOnDevice(),
      25000,
      '自动嗅探搜索目录超时（25秒），已自动停止'
    );
  }

  try {
    const payload: Record<string, unknown> = { site, query: trimmed };
    if (requestHeaders?.customCookie?.trim()) payload['customCookie'] = requestHeaders.customCookie.trim();
    if (requestHeaders?.customReferer?.trim()) payload['customReferer'] = requestHeaders.customReferer.trim();
    if (requestHeaders?.customUserAgent?.trim()) payload['customUserAgent'] = requestHeaders.customUserAgent.trim();

    const resp = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      28000,
      '自动嗅探搜索目录超时（28秒），已自动停止',
      effectiveUseProxy
    );
    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return withClientTimeout(runOnDevice(), 25000, '自动嗅探搜索目录超时（25秒），已自动停止');
    }
    const data = (await resp.json()) as SniffSearchDirectoriesResult & { error?: string };
    if (!resp.ok) {
      throw new Error(data.error || `自动嗅探搜索目录失败 (HTTP ${resp.status})`);
    }
    return data;
  } catch (err) {
    if (err instanceof Error && !/failed to fetch|networkerror|load failed|json/i.test(err.message)) {
      throw err;
    }
    return withClientTimeout(runOnDevice(), 25000, '自动嗅探搜索目录超时（25秒），已自动停止');
  }
}

export interface SmartVerifyPlaybackResult extends VerifyPlaybackResult {
  mediaProxyToken?: string;
}

export function buildMediaProxyUrl(
  streamUrl: string,
  mediaProxyToken?: string,
  routeIdx = 0
): string {
  if (!mediaProxyToken && isNativeAndroidApp()) {
    return streamUrl;
  }
  const params = new URLSearchParams({
    url: streamUrl,
    route: String(routeIdx),
  });
  if (mediaProxyToken) {
    params.set('token', mediaProxyToken);
  }
  return apiUrl(`/api/media-proxy?${params.toString()}`);
}

/**
 * Ensures an opaque media-proxy session token exists on Web (or when an explicit backend is set)
 * so persisted playbackVerification routes retain their captured Referer/Origin/Cookie across reloads.
 */
export async function ensureMediaProxySession(
  routes: CapturedStreamHeaders[],
  useProxy: boolean = true
): Promise<string | undefined> {
  const endpoint = apiUrl('/api/media-proxy/session');
  const hasExplicitBackend = /^https?:\/\//i.test(endpoint);
  if (isNativeAndroidApp() && !hasExplicitBackend) {
    return undefined;
  }
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildProxyRequestHeaders(useProxy),
      },
      body: JSON.stringify({ routes }),
    });
    if (!resp.ok) return undefined;
    const data = (await resp.json()) as { mediaProxyToken?: string };
    return typeof data.mediaProxyToken === 'string' && data.mediaProxyToken
      ? data.mediaProxyToken
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Verifies movie playback (Search -> Decrypt -> Segment Magic Bytes -> Browser Sniff fallback).
 * Uses `/api/verify-playback` on Web (which also provides Playwright fallback & mediaProxyToken),
 * with an on-device CapacitorHttp fallback for standalone Android APK.
 */
export async function verifySitePlaybackSmart(
  site: ExtractedSiteProfile,
  params: {
    query?: string;
    detailUrl?: string;
    enableBrowserSniff?: boolean;
    forceBrowserSniff?: boolean;
  },
  requestHeaders?: OptionalExtractHeaders
): Promise<SmartVerifyPlaybackResult> {
  const query = params.query?.trim() || undefined;
  const detailUrl = params.detailUrl?.trim() || undefined;

  const sampleMatch = SAMPLE_SITE_FIXTURES.find(
    (f) => f.url.replace(/\/+$/, '') === site.mainUrl.replace(/\/+$/, '')
  );
  if (sampleMatch) {
    const parsed = analyzeHtmlDocument(sampleMatch.html, sampleMatch.url, { sourceMode: 'sample' });
    const first = parsed.sampleItems[0];
    return {
      verification: {
        verifiedAt: new Date().toISOString(),
        status: 'playable',
        testedTitle: query || first?.title || '示例影片',
        testedDetailUrl: detailUrl || first?.url || sampleMatch.url,
        playableCount: 1,
        totalRoutesTested: 1,
        bestStreamUrl: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
        bestStreamType: 'hls',
        decryptionMethods: ['direct-scan'],
        usedBrowserSniff: false,
        summaryText: '示例站点离线可播校验通过 (HLS)',
        routes: [
          {
            serverLabel: '示例直连线路',
            streamUrl: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
            streamType: 'hls',
            decryptionChain: ['示例直连'],
            capturedHeaders: { userAgent: DEFAULT_VERIFIER_UA },
            playable: true,
            statusText: '可播 · MPEG-TS (0x47) 标准分片',
            playlistStatus: 200,
            segmentStatus: 200,
            segmentMagic: 'ts-clean',
            source: 'http-decrypt',
          },
        ],
      },
      searchItems: parsed.sampleItems,
      logs: ['示例站点离线播放校验完成'],
    };
  }

  const endpoint = apiUrl('/api/verify-playback');
  const hasExplicitBackend = /^https?:\/\//i.test(endpoint);

  const effectiveUseProxy = requestHeaders?.useProxy ?? (site.useProxy !== false);

  const runOnDevice = async (): Promise<SmartVerifyPlaybackResult> => {
    const challengeAttemptedHosts = new Set<string>();
    const onDeviceFetcher: VerifierFetcher = async (targetUrl, reqOpts) => {
    const executeFetch = async (
        retryCount: number
      ): Promise<import('./playbackVerifier').VerifierFetchResponse | null> => {
        const cap = getCapacitorBridge();
        const nativeHttp = cap?.Plugins?.CapacitorHttp;
        const routeViaNativeSocks =
          shouldUseProxyForRequest(effectiveUseProxy) && isNativeProxyHttpAvailable();
        const method = reqOpts?.method || 'GET';
        const timeoutMs = reqOpts?.timeoutMs ?? 8000;
        const hasJsonBody = Boolean(method === 'POST' && reqOpts?.jsonBody !== undefined);
        const hasBody = Boolean(method === 'POST' && reqOpts?.body);
        const hostSession = getEphemeralHostSession(targetUrl);
        const mergedCookie = dedupeCookieHeader(
          stripEphemeralAntiBotCookies(reqOpts?.headers?.['Cookie']),
          hostSession?.cookies
        );
        // Critical: Turnstile-bound cf_clearance MUST be paired with the exact User-Agent that solved it.
        // Put User-Agent AFTER ...reqOpts?.headers so playbackVerifier's default desktop UA cannot overwrite it.
        const effectiveUa =
          requestHeaders?.customUserAgent?.trim() ||
          hostSession?.userAgent ||
          reqOpts?.headers?.['User-Agent'] ||
          DEFAULT_VERIFIER_UA;
        const headers: Record<string, string> = {
          Accept: reqOpts?.acceptJson || hasJsonBody ? 'application/json, */*' : '*/*',
          ...reqOpts?.headers,
          'User-Agent': effectiveUa,
          ...(mergedCookie ? { Cookie: mergedCookie } : {}),
        };
        if (isNativeAndroidApp() && (nativeHttp || routeViaNativeSocks)) {
          if (hasJsonBody) {
            headers['Content-Type'] = 'application/json';
          } else if (hasBody) {
            headers['Content-Type'] = 'application/x-www-form-urlencoded';
          }
          const wantBinary = Boolean(reqOpts?.maxBytes && reqOpts.maxBytes <= 131072);
          let res: CapacitorHttpResponse;
          try {
            if (routeViaNativeSocks) {
              const serializedBody = hasJsonBody
                ? JSON.stringify(reqOpts?.jsonBody)
                : hasBody && reqOpts?.body
                  ? new URLSearchParams(reqOpts.body).toString()
                  : undefined;
              const proxied = await nativeProxyHttpRequest({
                url: targetUrl,
                method,
                headers,
                ...(serializedBody !== undefined ? { data: serializedBody } : {}),
                connectTimeout: timeoutMs,
                readTimeout: timeoutMs,
                responseType: wantBinary ? 'arraybuffer' : 'text',
                useProxy: true,
              });
              if (!proxied) throw new Error('原生 SOCKS5 代理请求不可用');
              res = {
                status: proxied.status,
                url: proxied.url,
                data: proxied.data,
                headers: proxied.headers,
              };
            } else if (nativeHttp) {
              res =
                method === 'POST' && nativeHttp.post
                  ? await nativeHttp.post({
                      url: targetUrl,
                      headers,
                      data: hasJsonBody ? reqOpts?.jsonBody : reqOpts?.body,
                      connectTimeout: timeoutMs,
                      readTimeout: timeoutMs,
                      responseType: 'text',
                    })
                  : await nativeHttp.get({
                      url: targetUrl,
                      headers,
                      connectTimeout: timeoutMs,
                      readTimeout: timeoutMs,
                      responseType: wantBinary ? 'arraybuffer' : 'text',
                    });
            } else {
              throw new Error('原生网络通道不可用');
            }
          } catch (nativeErr) {
            const errMsg = nativeErr instanceof Error ? nativeErr.message : String(nativeErr || '');
            const isTlsOrTransportErr =
              /tls|ssl|handshake|packet header|reset|eof|socket|protocol|cert|closed|timeout|network/i.test(
                errMsg
              );
            if (
              retryCount === 0 &&
              isTlsOrTransportErr &&
              !wantBinary &&
              method === 'GET' &&
              !reqOpts?.acceptJson &&
              isNativePageHtmlAvailable()
            ) {
              const hl = await fetchNativePageHtml({
                url: targetUrl,
                ua: effectiveUa.includes('Windows NT') ? 'desktop' : 'mobile',
                cookie: headers['Cookie'],
                referer: headers['Referer'],
                timeoutMs: Math.max(timeoutMs, 13000),
                useProxy: effectiveUseProxy,
              });
              if (hl?.ok && hl.html) {
                return {
                  finalUrl: hl.url || targetUrl,
                  status: hl.status || 200,
                  contentType: 'text/html; charset=utf-8',
                  text: hl.html.slice(0, 2 * 1024 * 1024),
                  challengeRefreshed: true,
                };
              }
            }
            throw nativeErr;
          }
          const ct = String(res.headers?.['Content-Type'] || res.headers?.['content-type'] || '').toLowerCase();
          const cr = String(res.headers?.['Content-Range'] || res.headers?.['content-range'] || '');
          const crTotal = cr.match(/\/(\d+)\s*$/)?.[1];
          const cl = String(res.headers?.['Content-Length'] || res.headers?.['content-length'] || '');
          const parsedLen = crTotal ? Number.parseInt(crTotal, 10) : cl ? Number.parseInt(cl, 10) : NaN;
          const contentLength = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : undefined;
          let bytes: Uint8Array | undefined;
          let text = '';
          if (typeof res.data === 'string') {
            if (wantBinary) {
              try {
                const binStr = atob(res.data);
                bytes = Uint8Array.from(binStr, (c) => c.charCodeAt(0));
              } catch {
                bytes = new TextEncoder().encode(res.data);
                text = res.data;
              }
            } else {
              text = res.data;
              bytes = new TextEncoder().encode(res.data.slice(0, 65536));
            }
          } else if (res.data && typeof res.data === 'object') {
            text = JSON.stringify(res.data);
          }

          const rawSetCookie =
            res.headers?.['Set-Cookie'] || res.headers?.['set-cookie'];
          const setCookies = Array.isArray(rawSetCookie)
            ? rawSetCookie.map((s) => String(s))
            : typeof rawSetCookie === 'string' && rawSetCookie.trim()
              ? [rawSetCookie.trim()]
              : undefined;
          if (setCookies) {
            updateHostSessionExpiryFromHeaders(targetUrl, setCookies);
          }

          const trimmedText = text.trim();
          const looksLikeJsonBody =
            trimmedText.startsWith('{') || trimmedText.startsWith('[');
          const skipChallengeForMedia =
            wantBinary || isCrossOriginMediaBlock(targetUrl, headers, text);
          const isExplicitCfChallenge =
            hasCfMitigatedHeader(res.headers) || isAntiBotChallengeHtml(text);
          const isAjax403Challenge =
            !skipChallengeForMedia &&
            res.status === 403 &&
            (method === 'POST' ||
              Boolean(reqOpts?.acceptJson) ||
              /\/(?:ajax|api)\//i.test(targetUrl)) &&
            !looksLikeJsonBody &&
            (!trimmedText ||
              /cloudflare|turnstile|just\s*a\s*moment|captcha|attention\s*required|access\s*denied|forbidden/i.test(
                trimmedText
              ));
          const isChallenge =
            !skipChallengeForMedia && (isExplicitCfChallenge || isAjax403Challenge);
          if (isChallenge) {
            markEphemeralHostSessionExpired(targetUrl);
          }
          const targetHost = (() => {
            try {
              return new URL(targetUrl).hostname.toLowerCase();
            } catch {
              return '';
            }
          })();
          if (
            isChallenge &&
            !skipChallengeForMedia &&
            retryCount < 1 &&
            targetHost &&
            !challengeAttemptedHosts.has(targetHost) &&
            isNativeAutoChallengeAvailable()
          ) {
            challengeAttemptedHosts.add(targetHost);
            const hadCookie = Boolean(
              hostSession?.cookies || /cf_clearance=/i.test(headers['Cookie'] || '')
            );
            const solved = await solveNativeChallenge({
              url: targetUrl,
              ua: 'mobile',
              forceFresh: hadCookie,
            });
            if (solved.solved) {
              const retried = await executeFetch(retryCount + 1);
              if (
                retried &&
                retried.status !== 403 &&
                retried.status !== 503 &&
                !isAntiBotChallengeHtml(retried.text)
              ) {
                return { ...retried, challengeRefreshed: true };
              }
            }
          }

          if (
            retryCount === 0 &&
            !skipChallengeForMedia &&
            method === 'GET' &&
            !reqOpts?.acceptJson &&
            (isChallenge || res.status === 403 || res.status === 503) &&
            isNativePageHtmlAvailable()
          ) {
            const hl = await fetchNativePageHtml({
              url: targetUrl,
              ua: effectiveUa.includes('Windows NT') ? 'desktop' : 'mobile',
              cookie: headers['Cookie'],
              referer: headers['Referer'],
              timeoutMs: Math.max(timeoutMs, 11000),
            });
            if (hl?.ok && hl.html) {
              return {
                finalUrl: hl.url || targetUrl,
                status: hl.status || 200,
                contentType: 'text/html; charset=utf-8',
                text: hl.html.slice(0, 2 * 1024 * 1024),
                challengeRefreshed: true,
              };
            }
          }

          return {
            finalUrl: res.url || targetUrl,
            status: res.status,
            contentType: ct,
            text,
            bytes,
            contentLength,
            ...(setCookies ? { setCookies } : {}),
          };
        }
        return null;
      };

      const nativeResult = await executeFetch(0);
      if (nativeResult) return nativeResult;

      const method = reqOpts?.method || 'GET';
      const timeoutMs = reqOpts?.timeoutMs ?? 8000;
      const hasJsonBody = Boolean(method === 'POST' && reqOpts?.jsonBody !== undefined);
      const hasBody = Boolean(method === 'POST' && reqOpts?.body);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(targetUrl, {
          method,
          signal: controller.signal,
          ...(hasJsonBody
            ? {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(reqOpts!.jsonBody),
              }
            : hasBody && reqOpts?.body
              ? { body: new URLSearchParams(reqOpts.body).toString() }
              : {}),
        });
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        const cr = res.headers.get('content-range') || '';
        const crTotal = cr.match(/\/(\d+)\s*$/)?.[1];
        const cl = res.headers.get('content-length') || '';
        const parsedLen = crTotal ? Number.parseInt(crTotal, 10) : cl ? Number.parseInt(cl, 10) : NaN;
        const contentLength = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : undefined;
        const buf = new Uint8Array(await res.arrayBuffer());
        const sliced = reqOpts?.maxBytes ? buf.slice(0, reqOpts.maxBytes) : buf;
        const text =
          ct.startsWith('image/') || ct.startsWith('video/') || ct.startsWith('font/')
            ? ''
            : new TextDecoder('utf-8', { fatal: false }).decode(sliced);
        return {
          finalUrl: res.url || targetUrl,
          status: res.status,
          contentType: ct,
          text,
          bytes: sliced,
          contentLength,
        };
      } finally {
        clearTimeout(timer);
      }
    };

    const siteHostSession = getEphemeralHostSession(detailUrl || site.mainUrl);
    const mergedPlayCookie =
      dedupeCookieHeader(requestHeaders?.customCookie, siteHostSession?.cookies) || undefined;
    const effectivePlayUa =
      requestHeaders?.customUserAgent?.trim() || siteHostSession?.userAgent || undefined;
    const canSilentSniff = isNativePlaybackSniffAvailable() && params.enableBrowserSniff !== false;
    const autoSilentDirect = canSilentSniff && shouldPreferDirectSilentSniff(site);
    return verifySitePlaybackWorkflow(site, onDeviceFetcher, {
      query,
      detailUrl,
      customCookie: mergedPlayCookie,
      customReferer: requestHeaders?.customReferer,
      customUserAgent: effectivePlayUa,
      forceBrowserSniff: Boolean(params.forceBrowserSniff || autoSilentDirect),
      ...(canSilentSniff
        ? {
            onBrowserSniffFallback: (sniffUrl: string) =>
              sniffNativePlayback(sniffUrl, {
                ua: effectivePlayUa?.includes('Windows NT') ? 'desktop' : 'mobile',
                cookie: mergedPlayCookie,
                referer: requestHeaders?.customReferer || `${site.mainUrl}/`,
                timeoutMs: SILENT_SNIFF_TEMPLATE_DEFAULTS.timeoutMs,
                useProxy: effectiveUseProxy,
              }),
          }
        : {}),
      ...(isNativeAutoChallengeAvailable()
        ? { onWarmAdblockSession: warmNativeAdblockSession }
        : {}),
    });
  };

  if (isNativeAndroidApp() && !hasExplicitBackend) {
    return withClientTimeout(
      runOnDevice(),
      44000,
      '播放解密与分片检验超时（44秒），已自动停止'
    );
  }

  try {
    const payload: Record<string, unknown> = {
      site,
      query,
      detailUrl,
      enableBrowserSniff: params.enableBrowserSniff !== false,
      forceBrowserSniff: Boolean(params.forceBrowserSniff),
    };
    if (requestHeaders?.customCookie?.trim()) payload['customCookie'] = requestHeaders.customCookie.trim();
    if (requestHeaders?.customReferer?.trim()) payload['customReferer'] = requestHeaders.customReferer.trim();
    if (requestHeaders?.customUserAgent?.trim()) payload['customUserAgent'] = requestHeaders.customUserAgent.trim();

    const resp = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      46000,
      '播放解密与分片检验超时（46秒），已自动停止',
      effectiveUseProxy
    );
    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return withClientTimeout(runOnDevice(), 44000, '播放解密与分片检验超时（44秒），已自动停止');
    }
    const data = (await resp.json()) as SmartVerifyPlaybackResult & { error?: string };
    if (!resp.ok) {
      throw new Error(data.error || `播放实测失败 (HTTP ${resp.status})`);
    }
    return data;
  } catch (err) {
    if (err instanceof Error && !/failed to fetch|networkerror|load failed|json/i.test(err.message)) {
      throw err;
    }
    return withClientTimeout(runOnDevice(), 44000, '播放解密与分片检验超时（44秒），已自动停止');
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
  return enrichHtmlProfile(html, check.url.toString(), { sourceMode: 'html' });
}

/**
 * Probes a single stream route's real-time HTTP response latency, playability, duration,
 * and rolling live-window / ad status (works via direct CapacitorHttp on Android or `/api/probe-stream` on Web).
 */
export async function probeStreamLatencySmart(
  route: VerifiedStreamRoute,
  useProxy: boolean = true
): Promise<VerifiedStreamRoute> {
  const endpoint = apiUrl('/api/probe-stream');
  const hasExplicitBackend = /^https?:\/\//i.test(endpoint);

  const getHeaderCI = (
    hdrs: Record<string, string | string[]> | undefined,
    name: string
  ): string => {
    if (!hdrs) return '';
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(hdrs)) {
      if (k.toLowerCase() === target) {
        return Array.isArray(v) ? v.join(', ') : String(v || '');
      }
    }
    return '';
  };

  const runDirectOnDevice = async (): Promise<VerifiedStreamRoute> => {
    const startedAt = Date.now();
    const res = await verifyStreamPlayability(
      {
        serverLabel: route.serverLabel,
        embedUrl: route.embedUrl,
        streamUrl: route.streamUrl,
        streamType: route.streamType,
        decryptionChain: route.decryptionChain,
        headers: route.capturedHeaders || {},
        keys: route.capturedKeys,
        source: route.source,
      },
      async (targetUrl, reqOpts) => {
        const timeoutMs = reqOpts?.timeoutMs ?? 4500;
        const cap = getCapacitorBridge();
        const nativeHttp = cap?.Plugins?.CapacitorHttp;
        const routeViaNativeSocks =
          shouldUseProxyForRequest(useProxy) && isNativeProxyHttpAvailable();
        const wantBinary = Boolean(reqOpts?.maxBytes && reqOpts.maxBytes <= 131072);

        if (isNativeAndroidApp() && (nativeHttp || routeViaNativeSocks)) {
          const hostSession = getEphemeralHostSession(targetUrl);
          const effectiveUa =
            reqOpts?.headers?.['User-Agent'] ||
            route.capturedHeaders?.userAgent ||
            hostSession?.userAgent ||
            DEFAULT_VERIFIER_UA;
          const headers: Record<string, string> = {
            Accept: '*/*',
            ...reqOpts?.headers,
            'User-Agent': effectiveUa,
          };
          // Never leak foreign-domain cookies onto a cross-origin CDN stream
          if (!headers['Cookie'] && hostSession?.cookies) {
            headers['Cookie'] = hostSession.cookies;
          }
          let nativeRes: CapacitorHttpResponse;
          if (routeViaNativeSocks) {
            const proxied = await nativeProxyHttpRequest({
              url: targetUrl,
              method: 'GET',
              headers,
              connectTimeout: timeoutMs,
              readTimeout: timeoutMs,
              responseType: wantBinary ? 'arraybuffer' : 'text',
              useProxy: true,
            });
            if (!proxied) throw new Error('原生 SOCKS5 代理测速不可用');
            nativeRes = {
              status: proxied.status,
              url: proxied.url,
              data: proxied.data,
              headers: proxied.headers,
            };
          } else if (nativeHttp) {
            nativeRes = await nativeHttp.get({
              url: targetUrl,
              headers,
              connectTimeout: timeoutMs,
              readTimeout: timeoutMs,
              responseType: wantBinary ? 'arraybuffer' : 'text',
            });
          } else {
            throw new Error('原生测速通道不可用');
          }
          const ct = getHeaderCI(nativeRes.headers, 'content-type').toLowerCase();
          const cr = getHeaderCI(nativeRes.headers, 'content-range');
          const crTotal = cr.match(/\/(\d+)\s*$/)?.[1];
          const cl = getHeaderCI(nativeRes.headers, 'content-length');
          const parsedLen = crTotal ? Number.parseInt(crTotal, 10) : cl ? Number.parseInt(cl, 10) : NaN;
          const contentLength = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : undefined;
          let bytes: Uint8Array | undefined;
          let text = '';
          const rawData = nativeRes.data as unknown;
          if (rawData instanceof Uint8Array) {
            bytes = reqOpts?.maxBytes ? rawData.slice(0, reqOpts.maxBytes) : rawData;
          } else if (rawData instanceof ArrayBuffer) {
            const view = new Uint8Array(rawData);
            bytes = reqOpts?.maxBytes ? view.slice(0, reqOpts.maxBytes) : view;
          } else if (typeof rawData === 'string') {
            if (wantBinary) {
              try {
                const binStr = atob(rawData);
                const full = Uint8Array.from(binStr, (c) => c.charCodeAt(0));
                bytes = reqOpts?.maxBytes ? full.slice(0, reqOpts.maxBytes) : full;
              } catch {
                const full = new TextEncoder().encode(rawData);
                bytes = reqOpts?.maxBytes ? full.slice(0, reqOpts.maxBytes) : full;
                text = rawData;
              }
            } else {
              text = rawData;
              bytes = new TextEncoder().encode(rawData.slice(0, 65536));
            }
          } else if (rawData && typeof rawData === 'object') {
            text = JSON.stringify(rawData);
          }
          if (!text && bytes && !ct.startsWith('image/') && !ct.startsWith('video/') && !ct.startsWith('font/')) {
            text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
          }
          return {
            finalUrl: nativeRes.url || targetUrl,
            status: Number(nativeRes.status) || 0,
            contentType: ct,
            text,
            bytes,
            contentLength,
          };
        }

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const resp = await fetch(targetUrl, {
            method: 'GET',
            headers: reqOpts?.headers,
            signal: ctrl.signal,
          });
          const ct = (resp.headers.get('content-type') || '').toLowerCase();
          const cr = resp.headers.get('content-range') || '';
          const crTotal = cr.match(/\/(\d+)\s*$/)?.[1];
          const cl = resp.headers.get('content-length') || '';
          const parsedLen = crTotal ? Number.parseInt(crTotal, 10) : cl ? Number.parseInt(cl, 10) : NaN;
          const contentLength = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : undefined;
          const buf = new Uint8Array(await resp.arrayBuffer());
          const sliced = reqOpts?.maxBytes ? buf.slice(0, reqOpts.maxBytes) : buf;
          const text =
            ct.startsWith('image/') || ct.startsWith('video/') || ct.startsWith('font/')
              ? ''
              : new TextDecoder('utf-8', { fatal: false }).decode(sliced);
          return {
            finalUrl: resp.url || targetUrl,
            status: resp.status,
            contentType: ct,
            text,
            bytes: sliced,
            contentLength,
          };
        } finally {
          clearTimeout(timer);
        }
      }
    );
    return {
      ...res,
      decryptLatencyMs: route.decryptLatencyMs,
      responseLatencyMs: res.responseLatencyMs ?? Math.max(1, Date.now() - startedAt),
      lastProbedAt: Date.now(),
    };
  };

  if (isNativeAndroidApp() && !hasExplicitBackend) {
    try {
      return await runDirectOnDevice();
    } catch {
      return {
        ...route,
        lastProbedAt: Date.now(),
      };
    }
  }

  try {
    const resp = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          streamUrl: route.streamUrl,
          streamType: route.streamType,
          headers: route.capturedHeaders || {},
          embedUrl: route.embedUrl,
          serverLabel: route.serverLabel,
          source: route.source,
        }),
      },
      10000,
      '直链测速超时',
      useProxy
    );
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('application/json') || !resp.ok) {
      return await runDirectOnDevice();
    }
    const data = (await resp.json()) as { route?: VerifiedStreamRoute };
    if (!data?.route) {
      return await runDirectOnDevice();
    }
    return {
      ...data.route,
      decryptionChain: route.decryptionChain.length > 0 ? route.decryptionChain : data.route.decryptionChain,
      decryptLatencyMs: route.decryptLatencyMs,
      lastProbedAt: Date.now(),
    };
  } catch {
    try {
      return await runDirectOnDevice();
    } catch {
      return {
        ...route,
        lastProbedAt: Date.now(),
      };
    }
  }
}

/**
 * Ultra-fast HTTP episode stream resolver (typically 200-800ms, 15x-40x faster than WebView).
 * Directly fetches the episode HTML, decodes MacCMS player_aaaa (encrypt 0/1/2), MacPlayer,
 * iframe query params, inline atob(), and optionally peeks up to 2 player embed iframes in parallel.
 * Returns null immediately if anti-bot challenge is detected or no direct stream is found.
 */
export async function fastDecryptEpisodeSmart(
  episodeUrl: string,
  options: {
    site: ExtractedSiteProfile;
    title: string;
    cookie?: string;
    referer?: string;
    userAgent?: string;
    useProxy?: boolean;
    timeoutMs?: number;
  }
): Promise<{
  verification: PlaybackVerificationSummary;
  blockedByChallenge: boolean;
  elapsedMs: number;
  logs: string[];
} | {
  verification: null;
  blockedByChallenge: boolean;
  elapsedMs: number;
  logs: string[];
}> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(1500, Math.min(4500, options.timeoutMs ?? 3000));
  const useProxy = options.useProxy !== false;
  const hostSession = getEphemeralHostSession(episodeUrl || options.site.mainUrl);
  const cookie = dedupeCookieHeader(options.cookie, hostSession?.cookies) || undefined;
  const ua = options.userAgent?.trim() || hostSession?.userAgent || DEFAULT_VERIFIER_UA;
  const baseReferer = options.referer?.trim() || `${options.site.mainUrl}/`;
  const logs: string[] = [];

  const fetchHtmlFast = async (targetUrl: string, referer: string, reqTimeoutMs: number): Promise<string | null> => {
    const reqHeaders: Record<string, string> = {
      'User-Agent': ua,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      Referer: referer,
      ...(cookie ? { Cookie: cookie } : {}),
    };
    try {
      const cap = getCapacitorBridge();
      const nativeHttp = cap?.Plugins?.CapacitorHttp;
      const routeViaNativeSocks =
        shouldUseProxyForRequest(useProxy) && isNativeProxyHttpAvailable();
      if (isNativeAndroidApp() && (routeViaNativeSocks || nativeHttp)) {
        if (routeViaNativeSocks) {
          const proxied = await nativeProxyHttpRequest({
            url: targetUrl,
            method: 'GET',
            headers: reqHeaders,
            connectTimeout: reqTimeoutMs,
            readTimeout: reqTimeoutMs,
            responseType: 'text',
            useProxy: true,
          });
          if (proxied && proxied.status >= 200 && proxied.status < 400 && proxied.data) {
            return proxied.data;
          }
        }
        if (nativeHttp) {
          const res = await nativeHttp.get({
            url: targetUrl,
            headers: reqHeaders,
            connectTimeout: reqTimeoutMs,
            readTimeout: reqTimeoutMs,
            responseType: 'text',
          });
          if (res.status >= 200 && res.status < 400 && typeof res.data === 'string') {
            return res.data;
          }
        }
        return null;
      }
      const resp = await fetchWithTimeout(
        apiUrl('/api/fetch-html'),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: targetUrl,
            profile: 'mobile',
            customCookie: cookie,
            customReferer: referer,
            customUserAgent: ua,
          }),
        },
        reqTimeoutMs,
        '极速直解请求超时',
        useProxy
      );
      if (!resp.ok) return null;
      const j = (await resp.json()) as {
        html?: string;
        isAntiBotChallenge?: boolean;
      };
      if (j.isAntiBotChallenge) {
        return '__SF_CHALLENGE__';
      }
      return j.html || null;
    } catch {
      return null;
    }
  };

  try {
    const html = await fetchHtmlFast(episodeUrl, baseReferer, timeoutMs);
    if (!html) {
      return {
        verification: null,
        blockedByChallenge: false,
        elapsedMs: Math.max(1, Date.now() - startedAt),
        logs,
      };
    }

    if (html === '__SF_CHALLENGE__') {
      logs.push('极速直解检测到人机验证，立刻切换抓流流程');
      return {
        verification: null,
        blockedByChallenge: true,
        elapsedMs: Math.max(1, Date.now() - startedAt),
        logs,
      };
    }

    const first = extractFastEpisodeStreamFromHtml(html, episodeUrl);
    if (first.blockedByChallenge) {
      logs.push('极速直解检测到人机验证，立刻切换抓流流程');
      return {
        verification: null,
        blockedByChallenge: true,
        elapsedMs: Math.max(1, Date.now() - startedAt),
        logs,
      };
    }
    if (first.streams.length > 0) {
      const elapsedMs = Math.max(1, Date.now() - startedAt);
      logs.push(`极速直解成功（${elapsedMs}ms · ${first.methods.join(' / ') || 'http-fast-direct'}）`);
      return {
        verification: buildFastEpisodeVerification({
          detailUrl: episodeUrl,
          title: options.title,
          streams: first.streams,
          methods: first.methods,
          elapsedMs,
          userAgent: ua,
          cookie,
        }),
        blockedByChallenge: false,
        elapsedMs,
        logs,
      };
    }

    // Optional single parallel peek into up to 2 player embed iframes (2.2s cap)
    if (first.embeds.length > 0) {
      const topEmbeds = first.embeds.slice(0, 2);
      const peekResults = await Promise.all(
        topEmbeds.map(async (embedUrl) => {
          const embHtml = await fetchHtmlFast(embedUrl, episodeUrl, 2200);
          if (!embHtml || embHtml === '__SF_CHALLENGE__') return null;
          const parsed = extractFastEpisodeStreamFromHtml(embHtml, embedUrl);
          if (parsed.blockedByChallenge || parsed.streams.length === 0) return null;
          return { embedUrl, parsed };
        })
      );
      const hit = peekResults.find((r): r is NonNullable<typeof r> => Boolean(r));
      if (hit) {
        const elapsedMs = Math.max(1, Date.now() - startedAt);
        const methods = Array.from(new Set([...hit.parsed.methods, 'embed-fast-peek']));
        logs.push(`极速嵌入直解成功（${elapsedMs}ms · ${methods.join(' / ')}）`);
        return {
          verification: buildFastEpisodeVerification({
            detailUrl: episodeUrl,
            title: options.title,
            streams: hit.parsed.streams,
            methods,
            elapsedMs,
            embedUrl: hit.embedUrl,
            userAgent: ua,
            cookie,
          }),
          blockedByChallenge: false,
          elapsedMs,
          logs,
        };
      }
    }
  } catch {
    // silent fallthrough
  }

  return {
    verification: null,
    blockedByChallenge: false,
    elapsedMs: Math.max(1, Date.now() - startedAt),
    logs,
  };
}


import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import { GoogleGenAI } from '@google/genai';
import { analyzeHtmlDocument } from './src/lib/extractor.ts';
import {
  buildRetryHeaders,
  formatHttpBlockError,
  getHeaderProfileOrder,
  isWafOrBotBlock,
} from './src/lib/fetchProfiles.ts';
import { rewritePreviewHtml } from './src/lib/previewHtml.ts';
import {
  isAntiBotChallengeHtml,
} from './src/lib/fallbackExtract.ts';
import {
  enrichHtmlProfile,
  runCmsFallbackProbes,
  runUnifiedSiteExtraction,
  wrapFetcherWithCookieGate,
  type PipelineFetcher,
} from './src/lib/extractPipeline.ts';
import {
  liveSearchSite,
  matchesSearchQuery,
  probeWorkingSearchRule,
  sniffAndVerifySearchDirectories,
  type GenericSearchFetcher,
} from './src/lib/searchEngine.ts';
import { isPrivateIp, validatePublicUrl } from './src/lib/ssrf.ts';
import {
  PROXY_REQUEST_HEADER,
  validateProxyHostPort,
  type Socks5ProxyConfig,
} from './src/lib/proxyConfig.ts';
import {
  extractProxyFromRequestHeaders,
  fetchWithOptionalSocks5,
  testSocks5Connectivity,
} from './src/lib/socks5Fetch.ts';
import { SAMPLE_SITE_FIXTURES } from './src/lib/sampleFixtures.ts';
import { buildCloudStreamDeepLink } from './src/lib/cloudstream.ts';
import {
  DEFAULT_GITHUB_REPO_NAME,
  prepareGitHubSyncFiles,
  validateGitHubRepoName,
} from './src/lib/githubSync.ts';
import {
  GitHubAuthError,
  commitFilesAtomically,
  fetchExistingModuleHashes,
  fetchExistingPluginVersions,
  fetchGitHubBuildStatus,
  getTokenFormatHint,
  isTokenExpiringSoon,
  normalizeGitHubToken,
  refreshGitHubOAuthToken,
  startGitHubDeviceFlow,
  verifyGitHubToken,
} from './src/lib/githubDirectSync.ts';
import {
  DEFAULT_CLOUD_SYNC_REPO_NAME,
  inspectCloudSyncOnGitHubDirect,
  pullCloudSyncFromGitHubDirect,
  pushCloudSyncToGitHubDirect,
} from './src/lib/githubCloudSync.ts';
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  STATE_COOKIE_NAME,
  consumeOAuthState,
  createOAuthState,
  deleteSession,
  getRedirectUri,
  getSession,
  isAllowedRequestOrigin,
  renewSession,
  renderOAuthCallbackHtml,
  saveSession,
  shouldRenewSessionCookie,
  type OAuthSessionEntry,
} from './server/oauthHelpers.ts';
import {
  fetchHtmlInHeadlessBrowser,
  getCachedHeadlessOriginSession,
  sniffPlaybackInHeadlessBrowser,
} from './server/browserSniff.ts';
import {
  verifySitePlaybackWorkflow,
  verifyStreamPlayability,
  DEFAULT_VERIFIER_UA,
  type VerifierFetcher,
} from './src/lib/playbackVerifier.ts';
import type {
  CapturedStreamHeaders,
  CloudStreamPluginEntry,
  CloudStreamRepoJson,
  CloudStreamSourcesJson,
  ExtractedSiteProfile,
  ExtractionErrorItem,
  GitHubSyncResult,
  GitHubUserInfo,
  RepoConfig,
} from './src/types/cloudstream.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_BATCH_URLS = 15;
const MAX_REDIRECTS = 3;
const MAX_HOSTED_REPOS = 60;
const MAX_SUBTITLE_AUDIO_B64_LEN = 2_400_000;
const SUBTITLE_ZH_CACHE_MAX = 300;

const geminiApiKey = process.env.GEMINI_API_KEY?.trim() || '';
const geminiAi = geminiApiKey
  ? new GoogleGenAI({
      apiKey: geminiApiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    })
  : null;
const geminiAudioAi = geminiApiKey
  ? new GoogleGenAI({
      apiKey: geminiApiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    })
  : null;

const subtitleZhCache = new Map<string, string>();

function saveSubtitleZhCache(ja: string, zh: string): void {
  if (!ja || !zh) return;
  if (subtitleZhCache.size >= SUBTITLE_ZH_CACHE_MAX) {
    const oldest = subtitleZhCache.keys().next().value;
    if (oldest) subtitleZhCache.delete(oldest);
  }
  subtitleZhCache.set(ja, zh);
}

function extractInteractionText(interaction: unknown): string {
  if (!interaction || typeof interaction !== 'object') return '';
  const obj = interaction as {
    outputs?: unknown;
    steps?: Array<{ outputs?: unknown; content?: unknown }>;
    text?: unknown;
  };
  const collectParts = (list: unknown, out: string[]): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (
        item &&
        typeof item === 'object' &&
        (item as { type?: unknown }).type === 'text' &&
        typeof (item as { text?: unknown }).text === 'string'
      ) {
        out.push((item as { text: string }).text);
      }
    }
  };
  const parts: string[] = [];
  collectParts(obj.outputs, parts);
  if (parts.length === 0 && Array.isArray(obj.steps)) {
    for (const step of obj.steps) {
      if (step && typeof step === 'object') {
        collectParts(step.outputs, parts);
        collectParts(step.content, parts);
      }
    }
  }
  if (parts.length === 0 && typeof obj.text === 'string') {
    parts.push(obj.text);
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function stripSubtitlePunctuation(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/<\|[^|>]*\|>/g, ' ')
    .replace(/[\uD800-\uDFFF\u2600-\u27BF]/g, '')
    .replace(/["'`‘’“”«»‹›「」『』（）()【】《》〈〉〔〕［］[\]｛｝{}｢｣]+/g, '')
    .replace(/[。、，．！？：；…‥・･｡､‧—–―~〜,.!?;:/\\|@#$%^&*_+=<>-]+/g, ' ')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTranscribedJapanese(raw: string): string {
  const pre = raw
    .replace(/```[\s\S]*?```/g, '')
    .replace(/^(?:日语|日本語|字幕|transcript)\s*[:：]\s*/i, '')
    .trim();
  if (!pre) return '';
  // Drop hallucinated silence/sound-only tags before punctuation stripping
  if (/^(?:\[.*?\]|\(.*?\)|（.*?）|【.*?】|无语音|無音|音楽|music|silence|applause|♪+|\.+)$/i.test(pre)) {
    return '';
  }
  return stripSubtitlePunctuation(pre);
}

async function translateJapaneseViaFreeGtx(jaText: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=zh-CN&dt=t&q=${encodeURIComponent(
      jaText
    )}`;
    const resp = await serverFetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        Accept: 'application/json,*/*',
      },
    });
    if (!resp.ok) return '';
    const data = (await resp.json()) as unknown;
    if (!Array.isArray(data) || !Array.isArray(data[0])) return '';
    const out: string[] = [];
    for (const seg of data[0] as unknown[]) {
      if (Array.isArray(seg) && typeof seg[0] === 'string') {
        out.push(seg[0]);
      }
    }
    return out.join('').trim();
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function translateJapaneseSubtitleToChinese(
  jaText: string,
  prevContext?: string
): Promise<{ zh: string; engine: string; cached: boolean }> {
  const trimmed = jaText.trim();
  if (!trimmed) return { zh: '', engine: 'none', cached: false };

  const cached = subtitleZhCache.get(trimmed);
  if (cached) {
    return { zh: cached, engine: 'cache', cached: true };
  }

  if (geminiAi) {
    try {
      const ctxHint = prevContext?.trim()
        ? `上句参考：${prevContext.trim().slice(0, 80)}\n`
        : '';
      const interaction = await withServerTimeout(
        geminiAi.interactions.create({
          model: 'gemini-helium',
          input: `将下面这句日语视频对白翻译成自然、简洁、口语化的简体中文字幕。只输出中文译文，不要带任何标点符号、引号、括号或解释。\n${ctxHint}日语：${trimmed}`,
          generation_config: {
            thinking_level: 'minimal',
          },
          store: false,
        }),
        6000,
        '字幕翻译超时'
      );
      const zh = stripSubtitlePunctuation(extractInteractionText(interaction));
      if (zh) {
        saveSubtitleZhCache(trimmed, zh);
        return { zh, engine: 'gemini-helium', cached: false };
      }
    } catch {
      // Fall through to free zero-key translate endpoint
    }
  }

  const gtx = stripSubtitlePunctuation(await translateJapaneseViaFreeGtx(trimmed));
  if (gtx) {
    saveSubtitleZhCache(trimmed, gtx);
    return { zh: gtx, engine: 'free-translate', cached: false };
  }
  return { zh: '', engine: 'none', cached: false };
}

interface HostedBundle {
  id: string;
  repoJson: CloudStreamRepoJson;
  pluginsJson: CloudStreamPluginEntry[];
  sourcesJson: CloudStreamSourcesJson;
  createdAt: string;
}

const hostedStore = new Map<string, HostedBundle>();

function saveHostedBundle(bundle: HostedBundle): void {
  if (hostedStore.size >= MAX_HOSTED_REPOS) {
    const oldestKey = hostedStore.keys().next().value;
    if (oldestKey) hostedStore.delete(oldestKey);
  }
  hostedStore.set(bundle.id, bundle);
}

const PUBLIC_DNS_CACHE_TTL_MS = 30_000;
const PUBLIC_DNS_CACHE_MAX = 256;
const publicDnsCache = new Map<string, number>();

const requestProxyContext = new AsyncLocalStorage<Socks5ProxyConfig | null>();

function getActiveRequestProxy(): Socks5ProxyConfig | null {
  return requestProxyContext.getStore() ?? null;
}

async function serverFetch(
  input: string | URL,
  init?: RequestInit,
  overrideProxy?: Socks5ProxyConfig | null
): Promise<Response> {
  const urlStr = typeof input === 'string' ? input : input.toString();
  const activeProxy = overrideProxy !== undefined ? overrideProxy : getActiveRequestProxy();
  if (!activeProxy || !activeProxy.enabled) {
    return fetch(urlStr, init);
  }
  return fetchWithOptionalSocks5(urlStr, init, activeProxy, {
    validateRedirectUrl: (nextUrl) => {
      const check = validatePublicUrl(nextUrl);
      if (!check.ok) {
        throw new Error(check.error || '重定向目标地址不允许访问');
      }
    },
  });
}

async function assertResolvedPublicHost(url: URL, overrideProxy?: Socks5ProxyConfig | null): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const cachedAt = publicDnsCache.get(host);
  if (cachedAt && Date.now() - cachedAt < PUBLIC_DNS_CACHE_TTL_MS) {
    return;
  }
  const activeProxy = overrideProxy !== undefined ? overrideProxy : getActiveRequestProxy();
  let records: Array<{ address: string }>;
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (
      activeProxy?.enabled &&
      (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA' || code === 'SERVFAIL')
    ) {
      // Allow SOCKS5 remote DNS (ATYP=0x03) when local DNS cannot resolve the blocked domain,
      // since validatePublicUrl already rejected loopback/private/metadata/local hostnames.
      return;
    }
    throw err;
  }
  if (!records || records.length === 0) {
    if (activeProxy?.enabled) return;
    throw new Error('域名 DNS 解析失败');
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      publicDnsCache.delete(host);
      throw new Error('目标域名解析到了受限的内网或保留 IP 地址');
    }
  }
  if (publicDnsCache.size >= PUBLIC_DNS_CACHE_MAX) {
    const oldest = publicDnsCache.keys().next().value;
    if (oldest) publicDnsCache.delete(oldest);
  }
  publicDnsCache.set(host, Date.now());
}

interface SafeFetchOptions {
  timeoutMs?: number;
  profile?: 'mobile' | 'desktop';
  customCookie?: string;
  customReferer?: string;
  customUserAgent?: string;
  acceptJsonOrXml?: boolean;
  method?: 'GET' | 'POST';
  body?: Record<string, string>;
  disableHeadlessFallback?: boolean;
}

function withServerTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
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

class HttpStatusError extends Error {
  readonly status: number;
  readonly isWaf: boolean;
  constructor(message: string, status: number, isWaf = false) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
    this.isWaf = isWaf;
  }
}

async function safeFetchHtml(
  rawUrl: string,
  timeoutOrOptions: number | SafeFetchOptions = 10000
): Promise<{
  finalUrl: string;
  html: string;
  contentType: string;
}> {
  const options: SafeFetchOptions =
    typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;
  const timeoutMs = options.timeoutMs ?? 10000;
  let currentUrl = rawUrl;
  const retryOrder = getHeaderProfileOrder(options.profile || 'desktop');
  const httpMethod = options.method || 'GET';

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const validation = validatePublicUrl(currentUrl);
    if (!validation.ok || !validation.url) {
      throw new Error(validation.error || '无效的网址');
    }

    await assertResolvedPublicHost(validation.url);

    const cachedHeadless = getCachedHeadlessOriginSession(validation.url.toString());
    const effectiveOptions: SafeFetchOptions = cachedHeadless
      ? {
          ...options,
          customCookie:
            [options.customCookie, cachedHeadless.cookie].filter(Boolean).join('; ') || undefined,
          customUserAgent: options.customUserAgent?.trim() || cachedHeadless.userAgent,
        }
      : options;

    let lastStatusError: HttpStatusError | null = null;
    let redirected = false;

    for (let attempt = 0; attempt < retryOrder.length; attempt++) {
      const strategy = retryOrder[attempt];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const headers = buildRetryHeaders(validation.url, strategy, effectiveOptions);
        let requestBody: string | undefined;
        if (httpMethod === 'POST' && options.body) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
          if (options.acceptJsonOrXml) {
            headers['X-Requested-With'] = 'XMLHttpRequest';
            if (!headers['Origin']) {
              headers['Origin'] = validation.url.origin;
            }
          }
          requestBody = new URLSearchParams(options.body).toString();
        }
        const response = await serverFetch(validation.url.toString(), {
          method: httpMethod,
          redirect: 'manual',
          signal: controller.signal,
          headers,
          ...(requestBody ? { body: requestBody } : {}),
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) {
            throw new Error(`HTTP ${response.status} 重定向缺少 Location 响应头`);
          }
          currentUrl = new URL(location, validation.url).toString();
          redirected = true;
          break;
        }

        if (!response.ok) {
          const retryableBlock =
            response.status === 403 ||
            response.status === 406 ||
            response.status === 412 ||
            response.status === 503;

          let bodySnippet = '';
          try {
            bodySnippet = (await response.text()).slice(0, 4096);
          } catch {
            // ignore read errors on error status body
          }
          const waf = isWafOrBotBlock(response.status, bodySnippet, response.headers);
          lastStatusError = new HttpStatusError(
            formatHttpBlockError(response.status, waf),
            response.status,
            waf
          );

          const hasHeadlessSession = Boolean(getCachedHeadlessOriginSession(validation.url.toString()));
          // Automatically rotate header profile on strict 403/406/412/503 responses
          // Skip second futile Node fetch when we already know this origin needs Chromium Blink context
          if (retryableBlock && attempt < retryOrder.length - 1 && !hasHeadlessSession) {
            continue;
          }
          if (
            retryableBlock &&
            httpMethod === 'GET' &&
            !options.disableHeadlessFallback &&
            !options.acceptJsonOrXml
          ) {
            const hlRes = await fetchHtmlInHeadlessBrowser(validation.url.toString(), {
              cookie: effectiveOptions.customCookie,
              referer: effectiveOptions.customReferer,
              userAgent: effectiveOptions.customUserAgent,
              timeoutMs: 14000,
            });
            if (hlRes.ok && hlRes.html) {
              return {
                finalUrl: hlRes.finalUrl,
                html: hlRes.html,
                contentType: 'text/html; charset=utf-8',
              };
            }
            if (hlRes.interactiveChallenge && hlRes.error) {
              throw new HttpStatusError(hlRes.error, response.status, true);
            }
          }
          throw lastStatusError;
        }

        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        const isJsScript =
          /\.js$/i.test(validation.url.pathname) &&
          (contentType.includes('javascript') || contentType.includes('ecmascript'));
        if (
          !options.acceptJsonOrXml &&
          !isJsScript &&
          contentType &&
          !contentType.includes('text/html') &&
          !contentType.includes('application/xhtml') &&
          !contentType.includes('text/plain') &&
          !contentType.includes('application/xml')
        ) {
          throw new Error(`响应类型非 HTML 网页 (${contentType.split(';')[0]})`);
        }

        const reader = response.body?.getReader();
        if (!reader) {
          const text = await response.text();
          const clipped = text.slice(0, MAX_HTML_BYTES);
          if (
            httpMethod === 'GET' &&
            !options.disableHeadlessFallback &&
            !isJsScript &&
            isAntiBotChallengeHtml(clipped)
          ) {
            const hlRes = await fetchHtmlInHeadlessBrowser(validation.url.toString(), {
              cookie: effectiveOptions.customCookie,
              referer: effectiveOptions.customReferer,
              userAgent: effectiveOptions.customUserAgent,
              timeoutMs: 14000,
            });
            if (hlRes.ok && hlRes.html) {
              return {
                finalUrl: hlRes.finalUrl,
                html: hlRes.html,
                contentType: 'text/html; charset=utf-8',
              };
            }
          }
          return {
            finalUrl: validation.url.toString(),
            html: clipped,
            contentType,
          };
        }

        const chunks: Uint8Array[] = [];
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            received += value.byteLength;
            if (received > MAX_HTML_BYTES) {
              await reader.cancel();
              break;
            }
            chunks.push(value);
          }
        }

        const html = Buffer.concat(chunks).toString('utf-8');
        if (
          httpMethod === 'GET' &&
          !options.disableHeadlessFallback &&
          !isJsScript &&
          isAntiBotChallengeHtml(html)
        ) {
          const hlRes = await fetchHtmlInHeadlessBrowser(validation.url.toString(), {
            cookie: effectiveOptions.customCookie,
            referer: effectiveOptions.customReferer,
            userAgent: effectiveOptions.customUserAgent,
            timeoutMs: 14000,
          });
          if (hlRes.ok && hlRes.html) {
            return {
              finalUrl: hlRes.finalUrl,
              html: hlRes.html,
              contentType: 'text/html; charset=utf-8',
            };
          }
        }
        return { finalUrl: validation.url.toString(), html, contentType };
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          throw new Error('请求目标网站超时（10秒），可尝试“源码提取”模式');
        }
        if (err instanceof HttpStatusError) {
          throw err;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    if (redirected) {
      continue;
    }
    if (lastStatusError) {
      throw lastStatusError;
    }
  }

  throw new Error('重定向次数过多');
}

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function createServerPipelineFetcher(baseOpts: {
  customCookie?: string;
  customReferer?: string;
  customUserAgent?: string;
}): PipelineFetcher {
  return async (url, opts) => {
    const mergedCookie = [baseOpts.customCookie, opts?.cookie]
      .map((s) => (s || '').trim())
      .filter(Boolean)
      .join('; ') || undefined;
    const res = await safeFetchHtml(url, {
      timeoutMs: opts?.timeoutMs ?? 10000,
      profile: opts?.profile || 'desktop',
      customCookie: mergedCookie,
      customReferer: opts?.referer || baseOpts.customReferer,
      customUserAgent: baseOpts.customUserAgent,
      acceptJsonOrXml: opts?.acceptJsonOrXml || opts?.acceptJson,
      method: opts?.method || 'GET',
      body: opts?.body,
    });
    return { finalUrl: res.finalUrl, body: res.html };
  };
}

const MAX_MEDIA_PROXY_BYTES = 15 * 1024 * 1024; // 15 MB
const MEDIA_PROXY_SESSION_TTL_MS = 20 * 60 * 1000;
const MAX_MEDIA_PROXY_SESSIONS = 100;

interface MediaProxySession {
  createdAt: number;
  routes: CapturedStreamHeaders[];
  proxyConfig?: Socks5ProxyConfig | null;
}

const mediaProxySessions = new Map<string, MediaProxySession>();

function issueMediaProxyToken(routes: CapturedStreamHeaders[]): string {
  const now = Date.now();
  for (const [k, v] of mediaProxySessions.entries()) {
    if (now - v.createdAt > MEDIA_PROXY_SESSION_TTL_MS) {
      mediaProxySessions.delete(k);
    }
  }
  while (mediaProxySessions.size >= MAX_MEDIA_PROXY_SESSIONS) {
    const oldest = mediaProxySessions.keys().next().value;
    if (!oldest) break;
    mediaProxySessions.delete(oldest);
  }
  const token = crypto.randomBytes(16).toString('hex');
  mediaProxySessions.set(token, {
    createdAt: now,
    routes,
    proxyConfig: getActiveRequestProxy(),
  });
  return token;
}

function getMediaProxySessionInfo(
  token: string | undefined,
  routeIdx: number
): { headers?: CapturedStreamHeaders; proxyConfig?: Socks5ProxyConfig | null } {
  if (!token) return {};
  const session = mediaProxySessions.get(token);
  if (!session) return {};
  if (Date.now() - session.createdAt > MEDIA_PROXY_SESSION_TTL_MS) {
    mediaProxySessions.delete(token);
    return {};
  }
  return {
    headers: session.routes[routeIdx] || session.routes[0],
    proxyConfig: session.proxyConfig ?? null,
  };
}

async function readResponseBytesBounded(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf;
  }
  const chunks: Uint8Array[] = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      const remaining = maxBytes - received;
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        received += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      received += value.byteLength;
    }
  }
  return Buffer.concat(chunks);
}

function createServerVerifierFetcher(baseOpts?: {
  customCookie?: string;
  customReferer?: string;
  customUserAgent?: string;
}): VerifierFetcher {
  return async (rawUrl, opts) => {
    const timeoutMs = opts?.timeoutMs ?? 10000;
    const maxBytes = opts?.maxBytes ?? MAX_HTML_BYTES;
    const method = opts?.method || 'GET';
    let currentUrl = rawUrl;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const validation = validatePublicUrl(currentUrl);
      if (!validation.ok || !validation.url) {
        throw new Error(validation.error || '目标网址未通过安全校验');
      }
      await assertResolvedPublicHost(validation.url);

      const cachedHeadless = getCachedHeadlessOriginSession(validation.url.toString());
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const mergedCookie =
          [
            baseOpts?.customCookie,
            opts?.headers?.['Cookie'] || opts?.headers?.['cookie'],
            cachedHeadless?.cookie,
          ]
            .map((s) => (s || '').trim())
            .filter(Boolean)
            .join('; ') || undefined;

        const effectiveUa =
          opts?.headers?.['User-Agent'] ||
          baseOpts?.customUserAgent?.trim() ||
          cachedHeadless?.userAgent ||
          DEFAULT_VERIFIER_UA;

        const headers: Record<string, string> = {
          'User-Agent': effectiveUa,
          Accept:
            opts?.headers?.['Accept'] ||
            (opts?.acceptJson || opts?.jsonBody !== undefined
              ? 'application/json, text/javascript, */*; q=0.01'
              : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'),
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        };
        const referer =
          opts?.headers?.['Referer'] || opts?.headers?.['referer'] || baseOpts?.customReferer;
        if (referer) headers['Referer'] = referer;
        const origin = opts?.headers?.['Origin'] || opts?.headers?.['origin'];
        if (origin) headers['Origin'] = origin;
        if (mergedCookie) headers['Cookie'] = mergedCookie;
        if (opts?.headers?.['Range']) headers['Range'] = opts.headers['Range'];
        if (opts?.headers?.['X-Requested-With']) {
          headers['X-Requested-With'] = opts.headers['X-Requested-With'];
        }

        let requestBody: string | undefined;
        if (method === 'POST' && opts?.jsonBody !== undefined) {
          headers['Content-Type'] = 'application/json';
          if (!headers['X-Requested-With']) headers['X-Requested-With'] = 'XMLHttpRequest';
          if (!headers['Origin']) headers['Origin'] = validation.url.origin;
          requestBody = JSON.stringify(opts.jsonBody);
        } else if (method === 'POST' && opts?.body) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
          if (!headers['X-Requested-With']) headers['X-Requested-With'] = 'XMLHttpRequest';
          if (!headers['Origin']) headers['Origin'] = validation.url.origin;
          requestBody = new URLSearchParams(opts.body).toString();
        }

        const response = await serverFetch(validation.url.toString(), {
          method,
          redirect: 'manual',
          signal: controller.signal,
          headers,
          ...(requestBody ? { body: requestBody } : {}),
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) {
            throw new Error(`HTTP ${response.status} 重定向缺少 Location`);
          }
          currentUrl = new URL(location, validation.url).toString();
          continue;
        }

        const rawSetCookies =
          typeof (response.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function'
            ? (response.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
            : response.headers.get('set-cookie')
              ? [response.headers.get('set-cookie')!]
              : [];

        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        const crHeader = response.headers.get('content-range') || '';
        const crTotal = crHeader.match(/\/(\d+)\s*$/)?.[1];
        const clHeader = response.headers.get('content-length') || '';
        const parsedLen = crTotal
          ? Number.parseInt(crTotal, 10)
          : clHeader
            ? Number.parseInt(clHeader, 10)
            : NaN;
        const contentLength = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : undefined;
        const bytes = await readResponseBytesBounded(response, maxBytes);
        const text =
          contentType.startsWith('image/') ||
          contentType.startsWith('video/') ||
          contentType.startsWith('font/') ||
          contentType === 'application/octet-stream'
            ? ''
            : Buffer.from(bytes).toString('utf-8');

        const isBinaryProbe = Boolean(opts?.headers?.['Range'] || (opts?.maxBytes && opts.maxBytes <= 131072));
        if (
          method === 'GET' &&
          !isBinaryProbe &&
          !opts?.acceptJson &&
          (response.status === 403 || response.status === 503 || isAntiBotChallengeHtml(text))
        ) {
          const hlRes = await fetchHtmlInHeadlessBrowser(validation.url.toString(), {
            cookie: mergedCookie,
            referer,
            userAgent: effectiveUa,
            timeoutMs: 14000,
          });
          if (hlRes.ok && hlRes.html) {
            return {
              finalUrl: hlRes.finalUrl,
              status: 200,
              contentType: 'text/html; charset=utf-8',
              text: hlRes.html,
              setCookies: hlRes.cookies
                ? hlRes.cookies.split(';').map((s) => s.trim()).filter(Boolean)
                : rawSetCookies,
              challengeRefreshed: true,
            };
          }
        }

        return {
          finalUrl: validation.url.toString(),
          status: response.status,
          contentType,
          text,
          bytes,
          setCookies: rawSetCookies,
          contentLength,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    throw new Error('重定向次数过多');
  };
}

function rewriteHlsPlaylistForProxy(
  playlistText: string,
  playlistUrl: string,
  token: string,
  routeIdx: number
): string {
  const buildProxyUrl = (rawRef: string): string => {
    try {
      const abs = new URL(rawRef, playlistUrl).toString();
      return `/api/media-proxy?url=${encodeURIComponent(abs)}&token=${encodeURIComponent(token)}&route=${routeIdx}`;
    } catch {
      return rawRef;
    }
  };

  return playlistText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_m, uri: string) => `URI="${buildProxyUrl(uri)}"`);
      }
      return buildProxyUrl(trimmed);
    })
    .join('\n');
}

function getExternalBaseUrl(req: express.Request): string {
  const configuredAppUrl = process.env.APP_URL?.trim();
  if (configuredAppUrl && /^https?:\/\//i.test(configuredAppUrl)) {
    return configuredAppUrl.replace(/\/+$/, '');
  }
  const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() || req.protocol;
  const host = req.get('host') || 'localhost:3000';
  return `${proto}://${host}`;
}

const CAPACITOR_ALLOWED_ORIGINS = new Set([
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
]);

const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_OAUTH_SCOPE = 'repo workflow';

const BASE_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/',
};

const STATE_COOKIE_BASE = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/auth/callback',
};

function githubHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'CloudStream-Source-Forge',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setSessionCookie(res: express.Response, cookieValue: string): void {
  res.cookie(SESSION_COOKIE_NAME, cookieValue, {
    ...BASE_COOKIE_OPTIONS,
    maxAge: SESSION_TTL_MS,
  });
}

async function ensureFreshServerSession(
  req: express.Request,
  res: express.Response,
  forceRefresh = false
): Promise<OAuthSessionEntry | null> {
  const rawCookie = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
  const session = getSession(rawCookie);
  if (!session) return null;

  const envClientId = process.env['GITHUB_CLIENT_ID']?.trim() || '';
  const envClientSecret = process.env['GITHUB_CLIENT_SECRET']?.trim() || '';
  const refreshClientId = session.clientId || envClientId;

  const needsTokenRefresh =
    Boolean(session.refreshToken && refreshClientId) &&
    (forceRefresh || isTokenExpiringSoon(session.tokenExpiresAt));

  if (needsTokenRefresh && session.refreshToken) {
    try {
      const refreshed = await refreshGitHubOAuthToken({
        clientId: refreshClientId,
        refreshToken: session.refreshToken,
        clientSecret: refreshClientId === envClientId ? envClientSecret : undefined,
        fetchImpl: serverFetch as typeof fetch,
      });
      const nextTokenExpiresAt =
        typeof refreshed.expiresIn === 'number'
          ? Date.now() + refreshed.expiresIn * 1000
          : undefined;
      const cookieValue = saveSession(session.sid, refreshed.accessToken, session.user, {
        refreshToken: refreshed.refreshToken,
        tokenExpiresAt: nextTokenExpiresAt,
        clientId: refreshClientId,
      });
      setSessionCookie(res, cookieValue);
      return getSession(cookieValue) || {
        ...session,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        tokenExpiresAt: nextTokenExpiresAt,
        clientId: refreshClientId,
        expiresAt: Date.now() + SESSION_TTL_MS,
      };
    } catch (err) {
      if (err instanceof GitHubAuthError && err.status === 401) {
        deleteSession(rawCookie);
        res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
        return null;
      }
      if (forceRefresh) {
        return null;
      }
      // Keep current session on transient network errors during proactive refresh
    }
  } else if (forceRefresh) {
    return null;
  }

  if (shouldRenewSessionCookie(session)) {
    const renewed = renewSession(session);
    setSessionCookie(res, renewed.cookieValue);
    return renewed.entry;
  }

  return session;
}

async function waitForGitHubBranchReady(
  accessToken: string,
  owner: string,
  repoName: string,
  branch: string
): Promise<void> {
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repoName
  )}/git/ref/heads/${encodeURIComponent(branch)}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const resp = await serverFetch(url, { headers: githubHeaders(accessToken) });
    if (resp.ok) return;
    await sleep(500);
  }
}

async function upsertGitHubFile(params: {
  accessToken: string;
  owner: string;
  repoName: string;
  branch: string;
  filePath: string;
  content: string;
  message: string;
}): Promise<void> {
  const { accessToken, owner, repoName, branch, filePath, content, message } = params;
  const encodedPath = filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const endpoint = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repoName
  )}/contents/${encodedPath}`;
  const base64Content = Buffer.from(content, 'utf8').toString('base64');

  for (let attempt = 0; attempt < 2; attempt++) {
    let existingSha: string | undefined;
    const getResp = await serverFetch(`${endpoint}?ref=${encodeURIComponent(branch)}`, {
      headers: githubHeaders(accessToken),
    });

    if (getResp.ok) {
      const existingData = (await getResp.json()) as { sha?: string };
      existingSha = existingData.sha;
    } else if (getResp.status !== 404) {
      const errBody = await getResp.text().catch(() => '');
      throw new Error(`读取文件 ${filePath} 失败 (HTTP ${getResp.status}) ${errBody.slice(0, 120)}`);
    }

    const putResp = await serverFetch(endpoint, {
      method: 'PUT',
      headers: {
        ...githubHeaders(accessToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message,
        content: base64Content,
        branch,
        ...(existingSha ? { sha: existingSha } : {}),
      }),
    });

    if (putResp.ok) return;
    if (putResp.status === 409 && attempt === 0) {
      await sleep(300);
      continue;
    }

    const errJson = (await putResp.json().catch(() => ({}))) as { message?: string };
    if (
      putResp.status === 403 &&
      (filePath.startsWith('.github/workflows/') ||
        /workflow/i.test(errJson.message || ''))
    ) {
      throw new Error(
        '当前 GitHub 授权缺少 workflow 权限，无法自动写入 .cs3 编译工作流。请点击右上角“断开”，再重新“连接 GitHub 账号”授权即可。'
      );
    }
    throw new Error(
      `同步文件 ${filePath} 失败 (HTTP ${putResp.status})${
        errJson.message ? `：${errJson.message}` : ''
      }`
    );
  }
}

async function createServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '3mb' }));
  app.use(cookieParser());

  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && CAPACITOR_ALLOWED_ORIGINS.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', `Content-Type, Range, ${PROXY_REQUEST_HEADER}`);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Type');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    const proxyCfg = extractProxyFromRequestHeaders(req.headers);
    requestProxyContext.run(proxyCfg, next);
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.post('/api/proxy/test', async (req, res) => {
    const host = typeof req.body?.host === 'string' ? req.body.host : '';
    const port = req.body?.port;
    const username = typeof req.body?.username === 'string' ? req.body.username : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const validated = validateProxyHostPort(host, port);
    if (!validated.ok) {
      res.status(400).json({ ok: false, message: validated.error });
      return;
    }
    const result = await testSocks5Connectivity({
      enabled: true,
      host: validated.host,
      port: validated.port,
      username: username.trim().slice(0, 128),
      password: password.slice(0, 128),
    });
    res.json(result);
  });

  app.get('/api/app-icon', (req, res) => {
    const candidates = [
      path.resolve(__dirname, 'public/app-icon.png'),
      path.resolve(__dirname, 'dist/app-icon.png'),
      path.resolve(__dirname, 'src/assets/images/app_icon_1797714643274.jpg'),
      path.resolve(__dirname, 'dist/src/assets/images/app_icon_1797714643274.jpg'),
    ];
    const iconFile = candidates.find((p) => fs.existsSync(p));
    if (!iconFile) {
      res.status(404).json({ error: '应用图标文件不存在' });
      return;
    }
    const ext = iconFile.endsWith('.png') ? 'png' : 'jpg';
    if (req.query['download'] === '1' || req.query['download'] === 'true') {
      res.download(iconFile, `cloudstream-forge-icon.${ext}`);
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(iconFile);
  });

  // --- GitHub OAuth 2.0 & Auto-Sync Routes ---
  app.get('/api/auth/status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const clientId = process.env['GITHUB_CLIENT_ID']?.trim() || '';
    const configured = Boolean(clientId && process.env['GITHUB_CLIENT_SECRET']?.trim());
    const session = await ensureFreshServerSession(req, res, false);
    res.json({
      configured,
      connected: Boolean(session),
      user: session?.user,
      callbackUrl: getRedirectUri('/auth/callback'),
      ...(clientId ? { clientId } : {}),
    });
  });

  app.get('/api/auth/url', (_req, res) => {
    const clientId = process.env['GITHUB_CLIENT_ID']?.trim();
    const clientSecret = process.env['GITHUB_CLIENT_SECRET']?.trim();
    if (!clientId || !clientSecret) {
      res.status(500).json({
        configured: false,
        error: '尚未配置 GITHUB_CLIENT_ID 或 GITHUB_CLIENT_SECRET，请先在 Settings > Secrets 中添加。',
      });
      return;
    }

    const { state, nonce } = createOAuthState();
    res.cookie(STATE_COOKIE_NAME, nonce, {
      ...STATE_COOKIE_BASE,
      maxAge: 10 * 60 * 1000,
    });

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: getRedirectUri('/auth/callback'),
      scope: GITHUB_OAUTH_SCOPE,
      state,
    });
    res.json({ url: `${GITHUB_AUTHORIZE_URL}?${params.toString()}` });
  });

  app.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
    const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
    const errorDescription =
      typeof req.query['error_description'] === 'string'
        ? req.query['error_description']
        : undefined;
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
    const stateNonce = req.cookies?.[STATE_COOKIE_NAME] as string | undefined;

    res.clearCookie(STATE_COOKIE_NAME, STATE_COOKIE_BASE);

    if (error || !code || !consumeOAuthState(state, stateNonce)) {
      res
        .status(400)
        .type('html')
        .send(
          renderOAuthCallbackHtml(
            false,
            errorDescription || error || '无效或已过期的 OAuth 授权状态，请重新连接'
          )
        );
      return;
    }

    try {
      const tokenResp = await serverFetch(GITHUB_TOKEN_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: process.env['GITHUB_CLIENT_ID']?.trim() || '',
          client_secret: process.env['GITHUB_CLIENT_SECRET']?.trim() || '',
          code,
          redirect_uri: getRedirectUri('/auth/callback'),
        }),
      });

      const tokenData = (await tokenResp.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
      };
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(tokenData.error_description || tokenData.error || 'GitHub 令牌交换失败');
      }

      const userResp = await serverFetch(`${GITHUB_API_BASE}/user`, {
        headers: githubHeaders(tokenData.access_token),
      });
      if (!userResp.ok) {
        throw new Error(`无法读取 GitHub 账号信息 (HTTP ${userResp.status})`);
      }

      const rawUser = (await userResp.json()) as {
        login?: string;
        name?: string | null;
        avatar_url?: string;
        html_url?: string;
      };
      if (!rawUser.login) {
        throw new Error('GitHub 返回的用户数据缺少用户名');
      }

      const userInfo: GitHubUserInfo = {
        login: rawUser.login,
        name: rawUser.name ?? null,
        avatarUrl: rawUser.avatar_url || '',
        htmlUrl: rawUser.html_url || `https://github.com/${encodeURIComponent(rawUser.login)}`,
      };

      const sessionId = crypto.randomBytes(16).toString('hex');
      const tokenExpiresAt =
        typeof tokenData.expires_in === 'number' && Number.isFinite(tokenData.expires_in)
          ? Date.now() + tokenData.expires_in * 1000
          : undefined;
      const cookieValue = saveSession(sessionId, tokenData.access_token, userInfo, {
        refreshToken:
          typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
            ? tokenData.refresh_token
            : undefined,
        tokenExpiresAt,
        clientId: process.env['GITHUB_CLIENT_ID']?.trim() || undefined,
      });
      setSessionCookie(res, cookieValue);
      res.type('html').send(renderOAuthCallbackHtml(true));
    } catch (err) {
      console.error('GitHub OAuth callback error:', err);
      res
        .status(500)
        .type('html')
        .send(renderOAuthCallbackHtml(false, 'GitHub 授权回调处理失败，请稍后重试'));
    }
  });

  app.post('/api/auth/device/start', async (req, res) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: '非法请求来源' });
      return;
    }
    const bodyClientId =
      typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
    const clientId = bodyClientId || process.env['GITHUB_CLIENT_ID']?.trim() || '';
    if (!clientId) {
      res.status(400).json({
        error: '未找到 GitHub OAuth Client ID，请先填写你的 OAuth App Client ID（无需 Client Secret）。',
      });
      return;
    }
    try {
      const started = await startGitHubDeviceFlow({
        clientId,
        fetchImpl: serverFetch as typeof fetch,
      });
      res.json({ ...started, clientId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '无法启动 GitHub 快捷授权';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/auth/device/poll', async (req, res) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: '非法请求来源' });
      return;
    }
    const bodyClientId =
      typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
    const clientId = bodyClientId || process.env['GITHUB_CLIENT_ID']?.trim() || '';
    const deviceCode =
      typeof req.body?.deviceCode === 'string' ? req.body.deviceCode.trim() : '';
    if (!clientId || !deviceCode) {
      res.status(400).json({ error: '缺少 clientId 或 deviceCode' });
      return;
    }

    try {
      const tokenResp = await serverFetch(GITHUB_TOKEN_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: clientId,
          device_code: deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }),
      });
      const tokenData = (await tokenResp.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
        interval?: number;
      };

      if (tokenData.access_token) {
        const userInfo = await verifyGitHubToken(
          tokenData.access_token,
          serverFetch as typeof fetch
        );
        const sessionId = crypto.randomBytes(16).toString('hex');
        const tokenExpiresAt =
          typeof tokenData.expires_in === 'number' && Number.isFinite(tokenData.expires_in)
            ? Date.now() + tokenData.expires_in * 1000
            : undefined;
        const cookieValue = saveSession(sessionId, tokenData.access_token, userInfo, {
          refreshToken:
            typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
              ? tokenData.refresh_token
              : undefined,
          tokenExpiresAt,
          clientId,
        });
        setSessionCookie(res, cookieValue);
        res.json({ status: 'authorized', user: userInfo });
        return;
      }
      if (tokenData.error === 'authorization_pending') {
        res.json({ status: 'pending' });
        return;
      }
      if (tokenData.error === 'slow_down') {
        res.json({ status: 'slow_down', interval: tokenData.interval });
        return;
      }
      if (tokenData.error === 'expired_token') {
        res.json({ status: 'expired', error: '授权码已过期，请重新获取新的 8 位授权码。' });
        return;
      }
      if (tokenData.error === 'access_denied') {
        res.json({ status: 'denied', error: '你在 GitHub 取消了本次授权。' });
        return;
      }

      res.status(400).json({
        error: tokenData.error_description || tokenData.error || '轮询 GitHub 授权失败',
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'GitHub 授权状态检查失败',
      });
    }
  });

  app.post('/api/auth/token', async (req, res) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: '非法请求来源' });
      return;
    }
    const rawToken = typeof req.body?.token === 'string' ? req.body.token : '';
    const token = normalizeGitHubToken(rawToken);
    if (!token) {
      res.status(400).json({ error: '请粘贴 GitHub Personal Access Token（访问令牌）' });
      return;
    }
    const formatHint = getTokenFormatHint(token);
    if (formatHint && (/^(?:Ov23|Iv1\.)/.test(token) || /^[a-f0-9]{40}$/i.test(token))) {
      res.status(400).json({ error: formatHint });
      return;
    }

    try {
      const userInfo = await verifyGitHubToken(token, serverFetch as typeof fetch);
      const sessionId = crypto.randomBytes(16).toString('hex');
      const cookieValue = saveSession(sessionId, token, userInfo);
      setSessionCookie(res, cookieValue);
      res.json({ ok: true, user: userInfo });
    } catch (err) {
      const status = err instanceof GitHubAuthError ? err.status : 400;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'GitHub 令牌验证失败',
      });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: '非法请求来源' });
      return;
    }
    const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    deleteSession(sid);
    res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
    res.json({ ok: true });
  });

  app.post('/api/github/sync', async (req, res) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ error: '非法请求来源，已拒绝同步操作' });
      return;
    }

    const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    let session = await ensureFreshServerSession(req, res, false);
    if (!session) {
      res.status(401).json({ error: '请先点击“连接 GitHub 账号”完成授权后再同步' });
      return;
    }

    const rawRepoName =
      typeof req.body?.repoName === 'string' ? req.body.repoName : DEFAULT_GITHUB_REPO_NAME;
    const repoCheck = validateGitHubRepoName(rawRepoName);
    if (!repoCheck.ok || !repoCheck.repoName) {
      res.status(400).json({ error: repoCheck.error || '仓库名称格式不正确' });
      return;
    }

    const sites = Array.isArray(req.body?.sites)
      ? (req.body.sites as ExtractedSiteProfile[]).slice(0, 50)
      : [];
    const enabledSites = sites.filter((s) => s && s.enabled);
    if (enabledSites.length === 0) {
      res.status(400).json({ error: '请先提取并启用至少一个视频站点后再同步到 GitHub' });
      return;
    }

    const rawConfig = (req.body?.config || {}) as Partial<RepoConfig>;
    const config: RepoConfig = {
      name:
        typeof rawConfig.name === 'string' && rawConfig.name.trim()
          ? rawConfig.name.trim().slice(0, 80)
          : '我的云流自建影视仓库',
      description:
        typeof rawConfig.description === 'string'
          ? rawConfig.description.trim().slice(0, 240)
          : '由云流源工坊自动同步的 CloudStream 公开仓库',
      author:
        typeof rawConfig.author === 'string' && rawConfig.author.trim()
          ? rawConfig.author.trim().slice(0, 60)
          : session.user.login,
      repositoryUrl: typeof rawConfig.repositoryUrl === 'string' ? rawConfig.repositoryUrl : '',
      baseRawUrl: typeof rawConfig.baseRawUrl === 'string' ? rawConfig.baseRawUrl : '',
      manifestVersion: 1,
      apiVersion: 1,
    };

    const includeKotlinProviders = req.body?.includeKotlinProviders !== false;
    const repoName = repoCheck.repoName;
    const owner = session.user.login;
    let accessToken = session.accessToken;

    try {
      let branch = 'main';
      let createdNewRepo = false;

      let repoCheckResp = await serverFetch(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`,
        { headers: githubHeaders(accessToken) }
      );

      if (repoCheckResp.status === 401 && session.refreshToken) {
        const refreshedSession = await ensureFreshServerSession(req, res, true);
        if (refreshedSession) {
          session = refreshedSession;
          accessToken = refreshedSession.accessToken;
          repoCheckResp = await serverFetch(
            `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`,
            { headers: githubHeaders(accessToken) }
          );
        }
      }

      if (repoCheckResp.status === 401) {
        deleteSession(sid);
        res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
        res.status(401).json({ error: 'GitHub 授权已失效，请重新连接 GitHub 账号' });
        return;
      }

      if (repoCheckResp.ok) {
        const existingRepo = (await repoCheckResp.json()) as {
          private?: boolean;
          default_branch?: string;
        };
        if (existingRepo.private) {
          res.status(400).json({
            error: `仓库 "${repoName}" 已存在且为私有仓库，CloudStream 无法直接读取私有仓库的 JSON。请更换一个新的公开仓库名称，或在 GitHub 改为 Public。`,
          });
          return;
        }
        branch = existingRepo.default_branch || 'main';
      } else if (repoCheckResp.status === 404) {
        const createResp = await serverFetch(`${GITHUB_API_BASE}/user/repos`, {
          method: 'POST',
          headers: {
            ...githubHeaders(accessToken),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: repoName,
            description: config.description || 'CloudStream custom video source repository',
            private: false,
            auto_init: true,
          }),
        });

        if (createResp.status === 401) {
          deleteSession(sid);
          res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
          res.status(401).json({ error: 'GitHub 授权已失效，请重新连接 GitHub 账号' });
          return;
        }

        if (!createResp.ok) {
          const errData = (await createResp.json().catch(() => ({}))) as { message?: string };
          throw new Error(
            `自动创建公开仓库失败 (HTTP ${createResp.status})${
              errData.message ? `：${errData.message}` : ''
            }`
          );
        }

        const createdRepo = (await createResp.json()) as { default_branch?: string };
        branch = createdRepo.default_branch || 'main';
        createdNewRepo = true;
        await waitForGitHubBranchReady(accessToken, owner, repoName, branch);
      } else {
        const errData = (await repoCheckResp.json().catch(() => ({}))) as { message?: string };
        throw new Error(
          `检查 GitHub 仓库失败 (HTTP ${repoCheckResp.status})${
            errData.message ? `：${errData.message}` : ''
          }`
        );
      }

      const [existingVersions, existingBuildsHashes, existingMainHashes] = createdNewRepo
        ? [{}, null, null]
        : await Promise.all([
            fetchExistingPluginVersions({
              token: accessToken,
              owner,
              repoName,
              branch,
              fetchImpl: serverFetch as typeof fetch,
            }),
            includeKotlinProviders
              ? fetchExistingModuleHashes({
                  token: accessToken,
                  owner,
                  repoName,
                  ref: 'builds',
                  fetchImpl: serverFetch as typeof fetch,
                })
              : Promise.resolve(null),
            includeKotlinProviders
              ? fetchExistingModuleHashes({
                  token: accessToken,
                  owner,
                  repoName,
                  ref: branch,
                  fetchImpl: serverFetch as typeof fetch,
                })
              : Promise.resolve(null),
          ]);

      const prepared = prepareGitHubSyncFiles({
        owner,
        repoName,
        branch,
        config,
        sites: enabledSites,
        includeKotlinProviders,
        existingVersions,
        existingHashes: existingBuildsHashes,
      });

      const commitTime = new Date().toISOString();

      if (
        !createdNewRepo &&
        includeKotlinProviders &&
        existingMainHashes?.syncHash &&
        existingMainHashes.syncHash === prepared.syncHash
      ) {
        const skippedResult: GitHubSyncResult = {
          owner,
          repoName,
          branch,
          createdNewRepo: false,
          repoUrl: prepared.urls.repoUrl,
          actionsUrl: prepared.urls.actionsUrl,
          repoJsonUrl: prepared.urls.repoJsonUrl,
          pluginsJsonUrl: prepared.urls.pluginsJsonUrl,
          sourcesJsonUrl: prepared.urls.sourcesJsonUrl,
          deepLink: prepared.urls.deepLink,
          syncedFiles: [],
          syncedAt: commitTime,
          changedModules: [],
          unchangedModules: Object.keys(prepared.moduleHashes?.modules || {}),
          skippedNoChanges: true,
        };
        res.json(skippedResult);
        return;
      }

      const syncedFiles: string[] = [];
      const atomicOutcome = await commitFilesAtomically({
        token: accessToken,
        owner,
        repoName,
        branch,
        files: prepared.files,
        message: `Sync ${enabledSites.length} CloudStream provider(s) via CloudStream Source Forge (${commitTime})`,
        fetchImpl: serverFetch as typeof fetch,
      }).catch(() => 'failed' as const);

      if (atomicOutcome === 'unchanged') {
        const skippedResult: GitHubSyncResult = {
          owner,
          repoName,
          branch,
          createdNewRepo,
          repoUrl: prepared.urls.repoUrl,
          actionsUrl: prepared.urls.actionsUrl,
          repoJsonUrl: prepared.urls.repoJsonUrl,
          pluginsJsonUrl: prepared.urls.pluginsJsonUrl,
          sourcesJsonUrl: prepared.urls.sourcesJsonUrl,
          deepLink: prepared.urls.deepLink,
          syncedFiles: [],
          syncedAt: commitTime,
          ...(includeKotlinProviders
            ? {
                changedModules: [],
                unchangedModules: Object.keys(prepared.moduleHashes?.modules || {}),
              }
            : {}),
          skippedNoChanges: true,
        };
        res.json(skippedResult);
        return;
      }

      if (atomicOutcome === 'committed') {
        for (const f of prepared.files) syncedFiles.push(f.path);
      } else {
        for (const file of prepared.files) {
          await upsertGitHubFile({
            accessToken,
            owner,
            repoName,
            branch,
            filePath: file.path,
            content: file.content,
            message: `Sync ${file.path} via CloudStream Source Forge (${commitTime})`,
          });
          syncedFiles.push(file.path);
        }
      }

      const result: GitHubSyncResult = {
        owner,
        repoName,
        branch,
        createdNewRepo,
        repoUrl: prepared.urls.repoUrl,
        actionsUrl: prepared.urls.actionsUrl,
        repoJsonUrl: prepared.urls.repoJsonUrl,
        pluginsJsonUrl: prepared.urls.pluginsJsonUrl,
        sourcesJsonUrl: prepared.urls.sourcesJsonUrl,
        deepLink: prepared.urls.deepLink,
        syncedFiles,
        syncedAt: commitTime,
        ...(includeKotlinProviders
          ? {
              changedModules: prepared.changedModules,
              unchangedModules: prepared.unchangedModules,
            }
          : {}),
      };

      res.json(result);
    } catch (err) {
      console.error('GitHub sync error:', err);
      const message = err instanceof Error ? err.message : '同步到 GitHub 失败，请稍后重试';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/github/build-status', async (req, res) => {
    const rawOwner = typeof req.query['owner'] === 'string' ? req.query['owner'].trim() : '';
    const rawRepo = typeof req.query['repo'] === 'string' ? req.query['repo'].trim() : '';
    if (!rawOwner || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(rawOwner)) {
      res.status(400).json({ error: '无效的 GitHub 用户名' });
      return;
    }
    const repoCheck = validateGitHubRepoName(rawRepo);
    if (!repoCheck.ok || !repoCheck.repoName) {
      res.status(400).json({ error: repoCheck.error || '无效的仓库名称' });
      return;
    }

    const session = await ensureFreshServerSession(req, res, false);

    try {
      const status = await fetchGitHubBuildStatus({
        owner: rawOwner,
        repoName: repoCheck.repoName,
        token: session?.accessToken,
        fetchImpl: serverFetch as typeof fetch,
      });
      res.json(status);
    } catch (err) {
      const code = err instanceof GitHubAuthError ? err.status : 502;
      res.status(code).json({
        error: err instanceof Error ? err.message : '查询 .cs3 编译状态失败',
      });
    }
  });

  app.get('/api/github/cloud-sync/inspect', async (req, res) => {
    const session = await ensureFreshServerSession(req, res, false);
    if (!session) {
      res.status(401).json({ error: '请先登录 GitHub 账号' });
      return;
    }
    const rawRepo =
      typeof req.query['repo'] === 'string' && req.query['repo'].trim()
        ? req.query['repo'].trim()
        : DEFAULT_CLOUD_SYNC_REPO_NAME;
    try {
      const result = await inspectCloudSyncOnGitHubDirect({
        token: session.accessToken,
        owner: session.user.login,
        repoName: rawRepo,
        fetchImpl: serverFetch as typeof fetch,
      });
      res.json(result);
    } catch (err) {
      const code = err instanceof GitHubAuthError ? err.status : 500;
      res.status(code).json({
        error: err instanceof Error ? err.message : '检查云同步仓库失败',
      });
    }
  });

  app.post('/api/github/cloud-sync/push', async (req, res) => {
    const session = await ensureFreshServerSession(req, res, false);
    if (!session) {
      res.status(401).json({ error: '请先登录 GitHub 账号' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      repoName?: string;
      isPrivate?: boolean;
      workspaces?: unknown[];
      activeWorkspaceId?: string;
      memoryRecords?: unknown[];
      watchHistory?: unknown[];
      tagColorMap?: Record<string, number>;
      deviceLabel?: string;
    };
    const repoName =
      typeof body.repoName === 'string' && body.repoName.trim()
        ? body.repoName.trim()
        : DEFAULT_CLOUD_SYNC_REPO_NAME;
    try {
      const result = await pushCloudSyncToGitHubDirect({
        token: session.accessToken,
        owner: session.user.login,
        repoName,
        isPrivate: typeof body.isPrivate === 'boolean' ? body.isPrivate : true,
        workspaces: Array.isArray(body.workspaces) ? (body.workspaces as never[]) : [],
        activeWorkspaceId: typeof body.activeWorkspaceId === 'string' ? body.activeWorkspaceId : '',
        memoryRecords: Array.isArray(body.memoryRecords) ? (body.memoryRecords as never[]) : [],
        watchHistory: Array.isArray(body.watchHistory) ? (body.watchHistory as never[]) : [],
        tagColorMap: body.tagColorMap,
        deviceLabel: typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined,
        fetchImpl: serverFetch as typeof fetch,
      });
      res.json(result);
    } catch (err) {
      const code = err instanceof GitHubAuthError ? err.status : 500;
      res.status(code).json({
        error: err instanceof Error ? err.message : '推送云同步数据失败',
      });
    }
  });

  app.get('/api/github/cloud-sync/pull', async (req, res) => {
    const session = await ensureFreshServerSession(req, res, false);
    if (!session) {
      res.status(401).json({ error: '请先登录 GitHub 账号' });
      return;
    }
    const rawRepo =
      typeof req.query['repo'] === 'string' && req.query['repo'].trim()
        ? req.query['repo'].trim()
        : DEFAULT_CLOUD_SYNC_REPO_NAME;
    try {
      const result = await pullCloudSyncFromGitHubDirect({
        token: session.accessToken,
        owner: session.user.login,
        repoName: rawRepo,
        fetchImpl: serverFetch as typeof fetch,
      });
      res.json(result);
    } catch (err) {
      const code = err instanceof GitHubAuthError ? err.status : 500;
      res.status(code).json({
        error: err instanceof Error ? err.message : '拉取云同步数据失败',
      });
    }
  });

  // Sandboxed in-app website preview proxy (strips X-Frame-Options / frame-ancestors,
  // injects adaptive mobile viewport + safe postMessage navigation/DOM-extraction bridge).
  app.get('/api/preview', async (req, res) => {
    const rawUrl = typeof req.query['url'] === 'string' ? req.query['url'].trim() : '';
    const profile: 'mobile' | 'desktop' =
      req.query['ua'] === 'desktop' ? 'desktop' : 'mobile';
    if (!rawUrl) {
      res.status(400).type('html').send('<p style="font-family:system-ui;padding:16px">缺少目标网址参数</p>');
      return;
    }

    const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const sampleMatch = SAMPLE_SITE_FIXTURES.find(
      (fixture) => fixture.url.replace(/\/+$/, '') === normalized.replace(/\/+$/, '')
    );
    if (sampleMatch) {
      res.removeHeader('X-Frame-Options');
      res.setHeader(
        'Content-Security-Policy',
        "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'self';"
      );
      res.type('html').send(rewritePreviewHtml(sampleMatch.html, sampleMatch.url, { profile }));
      return;
    }

    const check = validatePublicUrl(normalized);
    if (!check.ok || !check.url) {
      res
        .status(400)
        .type('html')
        .send(
          `<p style="font-family:system-ui;padding:16px;color:#b91c1c">${escapeHtmlAttr(
            check.error || '目标网址不允许访问'
          )}</p>`
        );
      return;
    }

    try {
      let { finalUrl, html } = await safeFetchHtml(check.url.toString(), {
        timeoutMs: 12000,
        profile,
      });
      // If mobile UA returned an anti-bot challenge or empty response, retry once with alternate UA
      if (isAntiBotChallengeHtml(html)) {
        try {
          const alt = await safeFetchHtml(check.url.toString(), {
            timeoutMs: 10000,
            profile: profile === 'mobile' ? 'desktop' : 'mobile',
          });
          if (!isAntiBotChallengeHtml(alt.html) && alt.html.length > 200) {
            finalUrl = alt.finalUrl;
            html = alt.html;
          }
        } catch {
          // keep original response
        }
      }
      const isChallenge = isAntiBotChallengeHtml(html);
      const output = rewritePreviewHtml(html, finalUrl, {
        profile,
        antiBotBanner: isChallenge,
      });

      res.removeHeader('X-Frame-Options');
      res.setHeader(
        'Content-Security-Policy',
        "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'self';"
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.type('html').send(output);
    } catch (err) {
      const message = err instanceof Error ? err.message : '加载预览页面失败';
      const is403 = err instanceof HttpStatusError && err.status === 403;
      res.removeHeader('X-Frame-Options');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'self';"
      );
      res
        .status(is403 ? 403 : 500)
        .type('html')
        .send(
          `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head>
          <body style="margin:0;background:#f8fafc;font-family:system-ui,-apple-system,sans-serif;color:#0f172a;">
            <div style="max-width:520px;margin:48px auto;padding:24px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;box-sizing:border-box;">
              <h3 style="margin:0 0 10px;font-size:16px;font-weight:700;">${is403 ? '目标网站拦截了代理访问（HTTP 403）' : '代理预览未能打开该页面'}</h3>
              <p style="margin:0;color:#475569;font-size:13px;line-height:1.6;">${escapeHtmlAttr(message)}</p>
              <div style="display:flex;flex-wrap:wrap;gap:10px;margin-top:16px;">
                <button type="button" onclick="window.parent.postMessage({type:'INAPP_BROWSER_SWITCH_DIRECT'},'*')" style="padding:9px 14px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-size:13px;font-weight:600;cursor:pointer;">改用直接嵌入打开</button>
              </div>
              <p style="margin:14px 0 0;color:#64748b;font-size:12px;line-height:1.5;">提示：已自动轮换 4 组浏览器请求头（Chrome 桌面/手机/兼容/Safari）。若仍为 403，说明对方防火墙拦截了服务器 IP；请点击上方<strong>「改用直接嵌入打开」</strong>或右上角<strong>「外部打开」</strong>（配合“一键取源码脚本”复制源码），或使用新版安卓 APK 原生浏览器（走手机本地网络）。</p>
            </div>
          </body></html>`
        );
    }
  });

  app.post('/api/fetch-html', async (req, res) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const profile: 'mobile' | 'desktop' =
      req.body?.profile === 'mobile' ? 'mobile' : 'desktop';
    const customCookie =
      typeof req.body?.customCookie === 'string' ? req.body.customCookie : undefined;
    const customReferer =
      typeof req.body?.customReferer === 'string' ? req.body.customReferer : undefined;
    const customUserAgent =
      typeof req.body?.customUserAgent === 'string' ? req.body.customUserAgent : undefined;

    if (!rawUrl) {
      res.status(400).json({ error: '请输入要读取源码的视频网站地址' });
      return;
    }

    const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const sampleMatch = SAMPLE_SITE_FIXTURES.find(
      (fixture) => fixture.url.replace(/\/+$/, '') === normalized.replace(/\/+$/, '')
    );
    if (sampleMatch) {
      res.json({
        finalUrl: sampleMatch.url,
        html: sampleMatch.html,
        isAntiBotChallenge: false,
      });
      return;
    }

    const check = validatePublicUrl(normalized);
    if (!check.ok || !check.url) {
      res.status(400).json({ error: check.error || '网址格式校验未通过' });
      return;
    }

    try {
      const { finalUrl, html } = await safeFetchHtml(check.url.toString(), {
        timeoutMs: 12000,
        profile,
        customCookie,
        customReferer,
        customUserAgent,
      });
      const isAntiBotChallenge = isAntiBotChallengeHtml(html);
      res.json({ finalUrl, html, isAntiBotChallenge });
    } catch (err) {
      const message = err instanceof Error ? err.message : '抓取目标网页源码失败';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/extract', async (req, res) => {
    const rawUrls = req.body?.urls;
    const includeDetailProbe = Boolean(req.body?.includeDetailProbe);
    const customCookie =
      typeof req.body?.customCookie === 'string' ? req.body.customCookie : undefined;
    const customReferer =
      typeof req.body?.customReferer === 'string' ? req.body.customReferer : undefined;
    const customUserAgent =
      typeof req.body?.customUserAgent === 'string' ? req.body.customUserAgent : undefined;

    if (!Array.isArray(rawUrls) || rawUrls.length === 0) {
      res.status(400).json({ error: '请提供至少一个有效的视频网站地址' });
      return;
    }

    const targets = rawUrls
      .filter((u): u is string => typeof u === 'string')
      .map((u) => u.trim())
      .filter(Boolean)
      .slice(0, MAX_BATCH_URLS);

    if (targets.length === 0) {
      res.status(400).json({ error: '未检测到有效网址' });
      return;
    }

    const sites: ExtractedSiteProfile[] = [];
    const errors: ExtractionErrorItem[] = [];

    for (const target of targets) {
      const normalized = /^https?:\/\//i.test(target) ? target : `https://${target}`;

      const sampleMatch = SAMPLE_SITE_FIXTURES.find(
        (fixture) => fixture.url.replace(/\/+$/, '') === normalized.replace(/\/+$/, '')
      );
      if (sampleMatch) {
        const profile = analyzeHtmlDocument(sampleMatch.html, sampleMatch.url, {
          sourceMode: 'sample',
          detailHtml: includeDetailProbe ? sampleMatch.detailHtml : undefined,
        });
        sites.push({
          ...profile,
          extractionStrategy: '内置示例 HTML 解析',
          fallbackTrace: ['Stage 1 常规 HTML 解析成功'],
        });
        continue;
      }

      const check = validatePublicUrl(normalized);
      if (!check.ok || !check.url) {
        errors.push({ url: target, error: check.error || '网址格式校验未通过' });
        continue;
      }

      const fetcher = createServerPipelineFetcher({
        customCookie,
        customReferer,
        customUserAgent,
      });
      const verifierFetcher = createServerVerifierFetcher({
        customCookie,
        customReferer,
        customUserAgent,
      });

      try {
        const finalProfile = await runUnifiedSiteExtraction(check.url.toString(), fetcher, {
          includeDetailProbe,
          includeSearchProbe: true,
          verifierFetcher,
        });
        sites.push(finalProfile);
      } catch (err) {
        // When homepage returns HTTP 403/503, still probe public CMS APIs/RSS/sitemap
        // because many MacCMS & WordPress sites protect "/" while leaving APIs open.
        if (err instanceof HttpStatusError && (err.status === 403 || err.status === 503)) {
          const origin = check.url.origin;
          const emptyProfile: ExtractedSiteProfile = {
            id: `site_${crypto.randomBytes(4).toString('hex')}`,
            enabled: true,
            sourceMode: 'live',
            name: check.url.hostname,
            internalName: check.url.hostname.replace(/[^a-zA-Z0-9]/g, '') || 'CustomSource',
            mainUrl: origin,
            description: `${check.url.hostname} 视频源`,
            language: 'zh',
            iconUrl: `${origin}/favicon.ico`,
            tvTypes: ['Movie', 'TvSeries'],
            cmsType: 'Generic',
            searchUrlTemplate: '/index.php/vod/search.html?wd={query}',
            selectors: {
              listItem: '.module-item',
              title: '.module-poster-item-title, a',
              link: 'a',
              poster: 'img',
              posterAttr: 'data-original',
              badge: '.module-item-note',
              episodeItem: '.module-play-list-link',
              playerIframe: 'iframe',
            },
            categories: [],
            streamHints: {
              hasM3u8: false,
              hasMp4: false,
              iframeHosts: [],
              playerPattern: 'WebViewResolver 嗅探兜底',
            },
            sampleItems: [],
            matchedCardCount: 0,
            version: 1,
            status: 1,
            warnings: ['首页返回 HTTP 403，已尝试公开 CMS API/RSS/站点地图降级探测'],
            extractedAt: new Date().toISOString(),
          };
          const probeTrace = [
            `首页请求返回 HTTP ${err.status}（已自动轮换 4 组请求头）`,
            '正在探测同域公开 CMS JSON 接口 / RSS / Sitemap...',
          ];
          let recovered = await runCmsFallbackProbes(origin, emptyProfile, probeTrace, fetcher);
          if (recovered.matchedCardCount > 0) {
            const searchFetcher: GenericSearchFetcher = async (url, opts) => {
              const r = await fetcher(url, {
                method: opts?.method || 'GET',
                body: opts?.body,
                timeoutMs: opts?.timeoutMs ?? 4000,
                acceptJson: opts?.acceptJson,
                acceptJsonOrXml: opts?.acceptJson,
                referer: opts?.referer || `${origin}/`,
              });
              return { finalUrl: r.finalUrl, body: r.body };
            };
            const probed = await probeWorkingSearchRule(recovered, searchFetcher, {
              maxCandidates: 5,
              timeoutMs: 4000,
            });
            recovered = {
              ...recovered,
              searchUrlTemplate: probed.searchUrlTemplate,
              apiEndpoint: probed.apiEndpoint || recovered.apiEndpoint,
              searchConfig: probed.searchConfig,
              fallbackTrace: [...(recovered.fallbackTrace || []), ...probed.trace],
            };
            sites.push(recovered);
            continue;
          }
        }

        const message = err instanceof Error ? err.message : '抓取目标网页失败';
        errors.push({ url: target, error: message });
      }
    }

    res.json({ sites, errors });
  });

  app.post('/api/extract-html', (req, res) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const html = typeof req.body?.html === 'string' ? req.body.html : '';

    if (!rawUrl) {
      res.status(400).json({ error: '请输入该源码对应的网站域名或首页地址' });
      return;
    }
    if (!html.trim()) {
      res.status(400).json({ error: '请粘贴网页 HTML 源码后再提取' });
      return;
    }
    if (html.length > MAX_HTML_BYTES) {
      res.status(413).json({ error: 'HTML 内容超过 2MB 大小限制' });
      return;
    }

    const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const check = validatePublicUrl(normalized);
    if (!check.ok || !check.url) {
      res.status(400).json({ error: check.error || '网站地址格式不正确' });
      return;
    }

    try {
      const profile = enrichHtmlProfile(html, check.url.toString(), { sourceMode: 'html' });
      res.json({ site: profile });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '解析 HTML 失败';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/test-search', async (req, res) => {
    const rawQuery = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    const site = req.body?.site as ExtractedSiteProfile | undefined;
    const customCookie =
      typeof req.body?.customCookie === 'string' ? req.body.customCookie : undefined;
    const customReferer =
      typeof req.body?.customReferer === 'string' ? req.body.customReferer : undefined;
    const customUserAgent =
      typeof req.body?.customUserAgent === 'string' ? req.body.customUserAgent : undefined;

    if (!rawQuery) {
      res.status(400).json({ error: '请输入要测试搜索的中文或英文影片名称' });
      return;
    }
    if (!site || typeof site.mainUrl !== 'string') {
      res.status(400).json({ error: '缺少站点配置信息' });
      return;
    }

    // Handle built-in sample fixtures locally without outbound network calls
    const sampleMatch = SAMPLE_SITE_FIXTURES.find(
      (f) => f.url.replace(/\/+$/, '') === site.mainUrl.replace(/\/+$/, '')
    );
    if (sampleMatch) {
      const parsed = analyzeHtmlDocument(sampleMatch.html, sampleMatch.url, { sourceMode: 'sample' });
      const hits = parsed.sampleItems.filter((item) =>
        item.title.toLowerCase().includes(rawQuery.toLowerCase())
      );
      res.json({
        query: rawQuery,
        items: hits.length > 0 ? hits : parsed.sampleItems,
        usedTemplate: site.searchUrlTemplate,
        usedMethod: site.searchConfig?.method || 'GET',
        responseType: 'html',
        directMatchCount: hits.length,
        trace: ['示例站点本地匹配测试完成'],
      });
      return;
    }

    const check = validatePublicUrl(site.mainUrl);
    if (!check.ok || !check.url) {
      res.status(400).json({ error: check.error || '目标站点网址校验未通过' });
      return;
    }

    try {
      const rawFetcher = createServerPipelineFetcher({
        customCookie,
        customReferer,
        customUserAgent,
      });
      const initialCookies: Record<string, string> = {};
      if (site.searchConfig?.autoCookie) {
        initialCookies[check.url.origin] = site.searchConfig.autoCookie;
      }
      const { fetcher } = wrapFetcherWithCookieGate(rawFetcher, initialCookies);
      const searchFetcher: GenericSearchFetcher = async (url, opts) => {
        const r = await fetcher(url, {
          method: opts?.method || 'GET',
          body: opts?.body,
          timeoutMs: opts?.timeoutMs ?? 6000,
          profile: 'desktop',
          acceptJson: opts?.acceptJson,
          acceptJsonOrXml: opts?.acceptJson,
          referer: opts?.referer || `${site.mainUrl}/`,
          cookie: opts?.cookie,
        });
        return { finalUrl: r.finalUrl, body: r.body, status: r.status };
      };
      const result = await withServerTimeout(
        liveSearchSite(site, rawQuery, searchFetcher, {
          maxCandidates: 9,
          timeoutMs: 7500,
          totalTimeoutMs: 20000,
        }),
        22000,
        '搜索测试超时（22秒），已自动停止'
      );
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '实测搜索请求失败';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/sniff-search', async (req, res) => {
    const rawQuery = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    const site = req.body?.site as ExtractedSiteProfile | undefined;
    const customCookie =
      typeof req.body?.customCookie === 'string' ? req.body.customCookie : undefined;
    const customReferer =
      typeof req.body?.customReferer === 'string' ? req.body.customReferer : undefined;
    const customUserAgent =
      typeof req.body?.customUserAgent === 'string' ? req.body.customUserAgent : undefined;

    if (!site || typeof site.mainUrl !== 'string') {
      res.status(400).json({ error: '缺少站点配置信息' });
      return;
    }

    // Built-in sample fixtures respond offline without external network calls
    const sampleMatch = SAMPLE_SITE_FIXTURES.find(
      (f) => f.url.replace(/\/+$/, '') === site.mainUrl.replace(/\/+$/, '')
    );
    if (sampleMatch) {
      const parsed = analyzeHtmlDocument(sampleMatch.html, sampleMatch.url, { sourceMode: 'sample' });
      const query = rawQuery || parsed.sampleItems[0]?.title || '电影';
      const hits = parsed.sampleItems.filter((item) => matchesSearchQuery(item.title, query));
      const verifiedAttempt = {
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
          verifiedQuery: query,
          verifiedCount: hits.length,
        },
        durationMs: 12,
      };
      res.json({
        query,
        queryAutoPicked: !rawQuery,
        sniffedCount: 1,
        testedCount: 1,
        verifiedCount: hits.length > 0 ? 1 : 0,
        bestAttempt: verifiedAttempt,
        attempts: [verifiedAttempt],
        trace: ['示例站点本地嗅探与验证完成'],
      });
      return;
    }

    const check = validatePublicUrl(site.mainUrl);
    if (!check.ok || !check.url) {
      res.status(400).json({ error: check.error || '目标站点网址校验未通过' });
      return;
    }

    try {
      const rawFetcher = createServerPipelineFetcher({
        customCookie,
        customReferer,
        customUserAgent,
      });
      const initialCookies: Record<string, string> = {};
      if (site.searchConfig?.autoCookie) {
        initialCookies[check.url.origin] = site.searchConfig.autoCookie;
      }
      const { fetcher } = wrapFetcherWithCookieGate(rawFetcher, initialCookies);
      const searchFetcher: GenericSearchFetcher = async (url, opts) => {
        const r = await fetcher(url, {
          method: opts?.method || 'GET',
          body: opts?.body,
          timeoutMs: opts?.timeoutMs ?? 5000,
          profile: 'desktop',
          acceptJson: opts?.acceptJson,
          acceptJsonOrXml: opts?.acceptJson,
          referer: opts?.referer || `${site.mainUrl}/`,
          cookie: opts?.cookie,
        });
        return { finalUrl: r.finalUrl, body: r.body };
      };
      const result = await withServerTimeout(
        sniffAndVerifySearchDirectories(site, rawQuery, searchFetcher, {
          maxCandidates: 15,
          concurrency: 2,
          timeoutMs: 7500,
          stopAfterVerifiedCount: 3,
          totalTimeoutMs: 22000,
        }),
        24000,
        '搜索目录嗅探超时（24秒），已自动停止'
      );
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '自动嗅探搜索目录失败';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/verify-playback', async (req, res) => {
    const rawQuery = typeof req.body?.query === 'string' ? req.body.query.trim() : undefined;
    const rawDetailUrl =
      typeof req.body?.detailUrl === 'string' ? req.body.detailUrl.trim() : undefined;
    const site = req.body?.site as ExtractedSiteProfile | undefined;
    const customCookie =
      typeof req.body?.customCookie === 'string' ? req.body.customCookie : undefined;
    const customReferer =
      typeof req.body?.customReferer === 'string' ? req.body.customReferer : undefined;
    const customUserAgent =
      typeof req.body?.customUserAgent === 'string' ? req.body.customUserAgent : undefined;
    const enableBrowserSniff = req.body?.enableBrowserSniff !== false;
    const forceBrowserSniff = Boolean(req.body?.forceBrowserSniff);

    if (!site || typeof site.mainUrl !== 'string') {
      res.status(400).json({ error: '缺少站点配置信息' });
      return;
    }

    const siteCheck = validatePublicUrl(site.mainUrl);
    if (!siteCheck.ok || !siteCheck.url) {
      res.status(400).json({ error: siteCheck.error || '目标站点网址校验未通过' });
      return;
    }
    if (rawDetailUrl) {
      const detCheck = validatePublicUrl(rawDetailUrl);
      if (!detCheck.ok || !detCheck.url) {
        res.status(400).json({ error: detCheck.error || '详情页网址校验未通过' });
        return;
      }
    }

    const sampleMatch = SAMPLE_SITE_FIXTURES.find(
      (f) => f.url.replace(/\/+$/, '') === site.mainUrl.replace(/\/+$/, '')
    );
    if (sampleMatch) {
      const parsed = analyzeHtmlDocument(sampleMatch.html, sampleMatch.url, { sourceMode: 'sample' });
      const first = parsed.sampleItems[0];
      res.json({
        verification: {
          verifiedAt: new Date().toISOString(),
          status: 'playable',
          testedTitle: rawQuery || first?.title || '示例影片',
          testedDetailUrl: rawDetailUrl || first?.url || sampleMatch.url,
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
      });
      return;
    }

    try {
      const fetcher = createServerVerifierFetcher({
        customCookie,
        customReferer,
        customUserAgent,
      });

      const result = await withServerTimeout(
        verifySitePlaybackWorkflow(site, fetcher, {
          query: rawQuery,
          detailUrl: rawDetailUrl,
          customCookie,
          customReferer,
          customUserAgent,
          forceBrowserSniff,
          ...(enableBrowserSniff
            ? {
                onBrowserSniffFallback: (url: string) =>
                  sniffPlaybackInHeadlessBrowser(url, {
                    cookie: [site.searchConfig?.autoCookie, customCookie].filter(Boolean).join('; '),
                    referer: customReferer || `${site.mainUrl}/`,
                    userAgent: customUserAgent,
                  }),
              }
            : {}),
        }),
        35000,
        '视频解密与分片检验超时（35秒），已自动停止'
      );

      const routeHeadersList = result.verification.routes.map((r) => r.capturedHeaders || {});
      const mediaProxyToken = issueMediaProxyToken(routeHeadersList);
      res.json({
        ...result,
        mediaProxyToken,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '播放解密实测失败';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/media-proxy/session', (req, res) => {
    const rawRoutes = Array.isArray(req.body?.routes) ? req.body.routes.slice(0, 20) : [];
    const sanitizeHeaderVal = (val: unknown, maxLen: number): string | undefined => {
      if (typeof val !== 'string') return undefined;
      const cleaned = val.replace(/[\r\n\0]+/g, ' ').trim();
      return cleaned ? cleaned.slice(0, maxLen) : undefined;
    };
    const sanitizeUrlHeader = (val: unknown): string | undefined => {
      const cleaned = sanitizeHeaderVal(val, 512);
      if (!cleaned) return undefined;
      const check = validatePublicUrl(cleaned);
      return check.ok && check.url ? check.url.toString() : undefined;
    };

    const sanitizedRoutes: CapturedStreamHeaders[] = rawRoutes.map((entry: unknown) => {
      const obj = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
      const referer = sanitizeUrlHeader(obj['referer']);
      const origin = sanitizeUrlHeader(obj['origin']);
      const cookie = sanitizeHeaderVal(obj['cookie'], 4096);
      const userAgent = sanitizeHeaderVal(obj['userAgent'], 512);
      return {
        ...(referer ? { referer } : {}),
        ...(origin ? { origin } : {}),
        ...(cookie ? { cookie } : {}),
        ...(userAgent ? { userAgent } : {}),
      };
    });

    const mediaProxyToken = issueMediaProxyToken(sanitizedRoutes);
    res.json({ mediaProxyToken });
  });

  app.post('/api/probe-stream', async (req, res) => {
    try {
      const rawUrl = typeof req.body?.streamUrl === 'string' ? req.body.streamUrl.trim() : '';
      const check = validatePublicUrl(rawUrl);
      if (!check.ok || !check.url) {
        res.status(400).json({ error: check.error || '视频直链格式无效' });
        return;
      }
      await assertResolvedPublicHost(check.url);

      const rawType = req.body?.streamType;
      const streamType: 'hls' | 'mp4' | 'dash' | undefined =
        rawType === 'hls' || rawType === 'mp4' || rawType === 'dash' ? rawType : undefined;
      const hdrs =
        req.body?.headers && typeof req.body.headers === 'object'
          ? (req.body.headers as Record<string, unknown>)
          : {};
      const sanitizeStr = (v: unknown, max: number) =>
        typeof v === 'string' ? v.replace(/[\r\n\0]+/g, ' ').trim().slice(0, max) || undefined : undefined;
      const customReferer = sanitizeStr(hdrs['referer'], 512);
      const customOrigin = sanitizeStr(hdrs['origin'], 256);
      const customUserAgent = sanitizeStr(hdrs['userAgent'], 512);
      const customCookie = sanitizeStr(hdrs['cookie'], 4096);
      const capturedHeaders: CapturedStreamHeaders = {
        ...(customReferer ? { referer: customReferer } : {}),
        ...(customOrigin ? { origin: customOrigin } : {}),
        ...(customUserAgent ? { userAgent: customUserAgent } : {}),
        ...(customCookie ? { cookie: customCookie } : {}),
      };
      const embedUrl = sanitizeStr(req.body?.embedUrl, 512);
      const serverLabel = sanitizeStr(req.body?.serverLabel, 120) || '测速线路';

      const fetcher = createServerVerifierFetcher({
        customCookie,
        customReferer,
        customUserAgent,
      });

      const probed = await verifyStreamPlayability(
        {
          serverLabel,
          embedUrl,
          streamUrl: check.url.toString(),
          streamType,
          decryptionChain: ['实时测速校验'],
          headers: capturedHeaders,
          source: req.body?.source === 'browser-sniff' ? 'browser-sniff' : 'http-decrypt',
        },
        fetcher
      );
      res.json({ route: probed });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '测速请求失败';
      res.status(500).json({ error: msg });
    }
  });

  // SSRF-safe media preview proxy for hls.js (injects stored session Referer/Origin/Cookie without
  // leaking secrets into query strings, rewrites HLS playlist URIs, and normalizes disguised TS MIME).
  app.get('/api/media-proxy', async (req, res) => {
    const rawUrl = typeof req.query['url'] === 'string' ? req.query['url'].trim() : '';
    const token = typeof req.query['token'] === 'string' ? req.query['token'].trim() : undefined;
    const routeIdx = Math.max(0, Number.parseInt(String(req.query['route'] || '0'), 10) || 0);

    if (!rawUrl) {
      res.status(400).json({ error: '缺少目标媒体流 URL' });
      return;
    }

    const sessionInfo = getMediaProxySessionInfo(token, routeIdx);
    const storedHeaders = sessionInfo.headers;
    const mediaProxyConfig = sessionInfo.proxyConfig ?? getActiveRequestProxy();
    const rangeHeader =
      typeof req.headers['range'] === 'string' && /^bytes=\d+-\d*$/i.test(req.headers['range'])
        ? req.headers['range']
        : undefined;

    let currentUrl = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const validation = validatePublicUrl(currentUrl);
      if (!validation.ok || !validation.url) {
        res.status(400).json({ error: validation.error || '目标媒体网址不允许访问' });
        return;
      }

      try {
        await assertResolvedPublicHost(validation.url, mediaProxyConfig);
      } catch (err) {
        res.status(403).json({ error: err instanceof Error ? err.message : 'DNS 安全校验未通过' });
        return;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const buildReqHeaders = (includeRef: boolean): Record<string, string> => {
          const h: Record<string, string> = {
            Accept: '*/*',
            'User-Agent': storedHeaders?.userAgent || DEFAULT_VERIFIER_UA,
          };
          if (includeRef && storedHeaders?.referer) h['Referer'] = storedHeaders.referer;
          if (includeRef && storedHeaders?.origin) h['Origin'] = storedHeaders.origin;
          if (storedHeaders?.cookie) h['Cookie'] = storedHeaders.cookie;
          if (rangeHeader) h['Range'] = rangeHeader;
          return h;
        };

        let upstream = await serverFetch(
          validation.url.toString(),
          {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: buildReqHeaders(true),
          },
          mediaProxyConfig
        );

        if (
          (upstream.status === 400 || upstream.status === 403) &&
          (storedHeaders?.referer || storedHeaders?.origin)
        ) {
          upstream = await serverFetch(
            validation.url.toString(),
            {
              method: 'GET',
              redirect: 'manual',
              signal: controller.signal,
              headers: buildReqHeaders(false),
            },
            mediaProxyConfig
          );
        }

        if (upstream.status >= 300 && upstream.status < 400) {
          const location = upstream.headers.get('location');
          if (!location) {
            res.status(502).json({ error: '上游重定向缺少 Location' });
            return;
          }
          currentUrl = new URL(location, validation.url).toString();
          continue;
        }

        if (!upstream.ok && upstream.status !== 206) {
          const hint =
            upstream.status === 401 || upstream.status === 403 || upstream.status === 410
              ? '（可能防盗链拒绝、时效链接过期，或流链接绑定了验证时的 IP/ASN）'
              : '';
          res.status(upstream.status).json({
            error: `上游媒体服务器返回 HTTP ${upstream.status}${hint}`,
          });
          return;
        }

        const ct = (upstream.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('text/html') || ct.includes('application/xhtml')) {
          res.status(502).json({ error: '上游返回了 HTML 页面而非媒体流' });
          return;
        }

        const rawBytes = await readResponseBytesBounded(upstream, MAX_MEDIA_PROXY_BYTES);
        const headAscii = Buffer.from(rawBytes.slice(0, 256))
          .toString('utf-8')
          .trimStart();

        if (/^(?:<!doctype|<html|<head)/i.test(headAscii)) {
          res.status(502).json({ error: '上游响应内容为 HTML 页面，非视频流' });
          return;
        }

        // Rewrite HLS playlists so sub-playlists, keys, and disguised segments route through proxy
        if (headAscii.startsWith('#EXTM3U')) {
          const playlistText = Buffer.from(rawBytes).toString('utf-8');
          const rewritten = rewriteHlsPlaylistForProxy(
            playlistText,
            validation.url.toString(),
            token || '',
            routeIdx
          );
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.send(rewritten);
          return;
        }

        // Strip BMP disguised header wrapper if present before MPEG-TS sync byte 0x47
        let outputBytes = rawBytes;
        if (outputBytes.byteLength > 32 && outputBytes[0] === 0x42 && outputBytes[1] === 0x4d) {
          const limit = Math.min(outputBytes.byteLength - 1, 4096);
          for (let i = 14; i < limit; i++) {
            if (
              outputBytes[i] === 0x47 &&
              (i + 188 >= outputBytes.byteLength || outputBytes[i + 188] === 0x47)
            ) {
              outputBytes = outputBytes.subarray(i);
              break;
            }
          }
        }

        const isMpegTs = outputBytes.byteLength > 0 && outputBytes[0] === 0x47;
        const resolvedMime = isMpegTs
          ? 'video/mp2t'
          : ct || 'application/octet-stream';

        res.status(upstream.status === 206 ? 206 : 200);
        res.setHeader('Content-Type', resolvedMime);
        res.setHeader('Cache-Control', 'no-store');
        const contentRange = upstream.headers.get('content-range');
        if (contentRange) res.setHeader('Content-Range', contentRange);
        const acceptRanges = upstream.headers.get('accept-ranges');
        if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
        res.send(Buffer.from(outputBytes));
        return;
      } catch (err) {
        if (!res.headersSent) {
          res.status(502).json({
            error: err instanceof Error ? err.message : '代理拉取视频流失败',
          });
        }
        return;
      } finally {
        clearTimeout(timer);
      }
    }

    res.status(502).json({ error: '媒体代理重定向次数过多' });
  });

  const transcribeViaFreeSenseVoiceCpu = async (audioBase64: string): Promise<string> => {
    const host = 'https://funaudiollm-sensevoice.hf.space';
    const wavBytes = Buffer.from(audioBase64, 'base64');
    const boundary = `----StreamForgeWav${Date.now()}`;
    const headerPart = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="chunk.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
      'utf8'
    );
    const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const multipartBody = Buffer.concat([headerPart, wavBytes, footerPart]);

    const upResp = await withServerTimeout(
      serverFetch(`${host}/gradio_api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: multipartBody,
      }),
      8000,
      '免费云端音频上传超时'
    );
    if (!upResp.ok) throw new Error(`免费云端上传失败 (HTTP ${upResp.status})`);
    const uploaded = (await upResp.json()) as unknown;
    const remotePath = Array.isArray(uploaded) && typeof uploaded[0] === 'string' ? uploaded[0] : '';
    if (!remotePath) throw new Error('免费云端未返回音频路径');

    const callResp = await withServerTimeout(
      serverFetch(`${host}/gradio_api/call/recognize_cpu`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              path: remotePath,
              orig_name: 'chunk.wav',
              mime_type: 'audio/wav',
              meta: { _type: 'gradio.FileData' },
            },
            'ja',
          ],
        }),
      }),
      8000,
      '免费云端识别提交超时'
    );
    if (!callResp.ok) throw new Error(`免费云端识别暂忙 (HTTP ${callResp.status})`);
    const callJson = (await callResp.json()) as { event_id?: string };
    if (!callJson.event_id) throw new Error('免费云端未返回任务编号');

    const sseResp = await withServerTimeout(
      serverFetch(`${host}/gradio_api/call/recognize_cpu/${callJson.event_id}`, {
        headers: { Accept: 'text/event-stream' },
      }),
      13000,
      '免费云端识别响应超时'
    );
    if (!sseResp.ok) throw new Error(`免费云端识别异常 (HTTP ${sseResp.status})`);
    const sseText = await sseResp.text();
    let lastEvent = '';
    for (const line of sseText.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        lastEvent = line.slice(6).trim();
      } else if (line.startsWith('data:') && lastEvent === 'complete') {
        const payload = line.slice(5).trim();
        let rawText = payload;
        if (payload.startsWith('[')) {
          try {
            const parsed = JSON.parse(payload) as unknown;
            if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
              rawText = parsed[0];
            }
          } catch {
            // keep raw payload
          }
        }
        const ja = cleanTranscribedJapanese(rawText);
        const meaningful = ja.replace(/\s+/g, '');
        return meaningful.length <= 1 ? '' : ja;
      }
    }
    return '';
  };

  // --- Real-time Japanese Audio -> Dual JA/ZH Subtitle Endpoints ---
  app.post('/api/subtitle/transcribe-ja', async (req, res) => {
    const startedAt = Date.now();
    const audioBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64.trim() : '';
    const rawMime = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim() : 'audio/wav';
    const prevContext = typeof req.body?.prevContext === 'string' ? req.body.prevContext.slice(0, 120) : '';

    if (!audioBase64 || audioBase64.length > MAX_SUBTITLE_AUDIO_B64_LEN) {
      res.status(400).json({ error: '音频片段无效或超出大小限制' });
      return;
    }

    const safeMime = /^audio\/(?:wav|mp3|mpeg|ogg|webm|mp4|aac|flac)$/i.test(rawMime)
      ? rawMime.toLowerCase()
      : 'audio/wav';

    try {
      let ja = '';
      let asrEngine = '免费云端 SenseVoice';

      if (geminiAudioAi) {
        try {
          const asrInteraction = await withServerTimeout(
            geminiAudioAi.interactions.create({
              model: 'gemini-3.5-transcribe',
              input: [
                {
                  type: 'text',
                  text: 'Transcribe the Japanese speech in this audio clip accurately without any punctuation marks. Output ONLY the spoken Japanese text with no periods, commas, question marks, or quotes. If there is only silence, background music, or breathing with no words, output an empty string.',
                },
                {
                  type: 'audio',
                  data: audioBase64,
                  mime_type: safeMime,
                },
              ],
              store: false,
            }),
            12000,
            '日语语音识别超时'
          );
          ja = cleanTranscribedJapanese(extractInteractionText(asrInteraction));
          asrEngine = 'gemini-3.5-transcribe';
        } catch {
          ja = await transcribeViaFreeSenseVoiceCpu(audioBase64);
          asrEngine = '免费云端 SenseVoice';
        }
      } else {
        ja = await transcribeViaFreeSenseVoiceCpu(audioBase64);
      }

      if (!ja) {
        res.json({
          ja: '',
          zh: '',
          engine: asrEngine,
          latencyMs: Date.now() - startedAt,
        });
        return;
      }

      const translated = await translateJapaneseSubtitleToChinese(ja, prevContext);
      res.json({
        ja,
        zh: translated.zh,
        engine: `${asrEngine} + ${translated.engine}`,
        latencyMs: Date.now() - startedAt,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : '实时日语识别失败',
        ja: '',
        zh: '',
      });
    }
  });

  app.post('/api/subtitle/translate-ja', async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 300) : '';
    const prevContext = typeof req.body?.prevContext === 'string' ? req.body.prevContext.slice(0, 120) : '';
    if (!text) {
      res.json({ zh: '', cached: false, engine: 'none' });
      return;
    }
    try {
      const result = await translateJapaneseSubtitleToChinese(text, prevContext);
      res.json(result);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : '日语字幕翻译失败',
        zh: '',
      });
    }
  });

  app.post('/api/hosted', (req, res) => {
    const repoJson = req.body?.repoJson as CloudStreamRepoJson | undefined;
    const pluginsJson = req.body?.pluginsJson as CloudStreamPluginEntry[] | undefined;
    const sourcesJson = req.body?.sourcesJson as CloudStreamSourcesJson | undefined;

    if (!repoJson || typeof repoJson.name !== 'string' || !Array.isArray(pluginsJson)) {
      res.status(400).json({ error: '仓库配置不完整，无法生成在线托管链接' });
      return;
    }
    if (pluginsJson.length === 0) {
      res.status(400).json({ error: '请至少包含一个已启用的视频站点后再发布托管链接' });
      return;
    }

    const id = crypto.randomBytes(6).toString('hex');
    const baseUrl = getExternalBaseUrl(req);
    const repoJsonUrl = `${baseUrl}/api/hosted/${id}/repo.json`;
    const pluginsJsonUrl = `${baseUrl}/api/hosted/${id}/plugins.json`;
    const sourcesJsonUrl = `${baseUrl}/api/hosted/${id}/sources.json`;

    const hostedRepo: CloudStreamRepoJson = {
      name: repoJson.name.slice(0, 80),
      description: (repoJson.description || '').slice(0, 240),
      manifestVersion: 1,
      pluginLists: [pluginsJsonUrl],
    };

    const createdAt = new Date().toISOString();
    saveHostedBundle({
      id,
      repoJson: hostedRepo,
      pluginsJson,
      sourcesJson: sourcesJson || {
        schemaVersion: 1,
        generatedAt: createdAt,
        repository: {
          name: hostedRepo.name,
          description: hostedRepo.description,
          author: pluginsJson[0]?.authors?.[0] || 'StreamForge',
        },
        sources: [],
      },
      createdAt,
    });

    res.json({
      id,
      repoJsonUrl,
      pluginsJsonUrl,
      sourcesJsonUrl,
      deepLink: buildCloudStreamDeepLink(repoJsonUrl),
      createdAt,
    });
  });

  app.get('/api/hosted/:id/repo.json', (req, res) => {
    const bundle = hostedStore.get(req.params.id);
    if (!bundle) {
      res.status(404).json({ error: '未找到对应的托管仓库，可能服务已重启，请重新生成' });
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(JSON.stringify(bundle.repoJson, null, 2));
  });

  app.get('/api/hosted/:id/plugins.json', (req, res) => {
    const bundle = hostedStore.get(req.params.id);
    if (!bundle) {
      res.status(404).json({ error: '未找到对应的 plugins.json' });
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(JSON.stringify(bundle.pluginsJson, null, 2));
  });

  app.get('/api/hosted/:id/sources.json', (req, res) => {
    const bundle = hostedStore.get(req.params.id);
    if (!bundle) {
      res.status(404).json({ error: '未找到对应的 sources.json' });
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(JSON.stringify(bundle.sourcesJson, null, 2));
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

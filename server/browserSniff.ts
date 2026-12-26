import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserSniffCandidate, BrowserSniffResult } from '../src/lib/playbackVerifier.ts';
import { isAntiBotChallengeHtml, isAutoPassableJsWafHtml } from '../src/lib/fallbackExtract.ts';
import { isPrivateIp, validatePublicUrl } from '../src/lib/ssrf.ts';

const DEFAULT_SNIFF_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ORIGIN_SESSION_TTL_MS = 15 * 60 * 1000;
const MAX_ORIGIN_SESSIONS = 30;
const INTERACTIVE_BLOCK_TTL_MS = 60 * 1000;
const MAX_INTERACTIVE_BLOCKS = 50;
const CONTEXT_POOL_TTL_MS = 10 * 60 * 1000;
const MAX_CONTEXT_POOL = 8;

const originSessionCache = new Map<
  string,
  { cookies: string; userAgent: string; fetchedAt: number }
>();
const interactiveChallengeBlockCache = new Map<string, number>();

type PlaywrightModule = typeof import('playwright-core');
type PlaywrightBrowser = Awaited<ReturnType<PlaywrightModule['chromium']['launch']>>;
type PlaywrightContext = Awaited<ReturnType<PlaywrightBrowser['newContext']>>;

let sharedBrowser: PlaywrightBrowser | null = null;
let sharedBrowserLaunchPromise: Promise<PlaywrightBrowser> | null = null;
const originLocks = new Map<string, Promise<unknown>>();
const originContextPool = new Map<
  string,
  { context: PlaywrightContext; userAgent: string; createdAt: number; lastUsedAt: number }
>();

export interface HeadlessHtmlResult {
  ok: boolean;
  finalUrl: string;
  html: string;
  status: number;
  cookies?: string;
  userAgent?: string;
  interactiveChallenge?: boolean;
  error?: string;
}

const inFlightOriginHtml = new Map<string, Promise<HeadlessHtmlResult>>();

function isExplicitInteractiveChallenge(html: string): boolean {
  if (!html) return false;
  if (isAutoPassableJsWafHtml(html)) return false;
  const cleaned = html.replace(/cf-turnstile-lazy/gi, '');
  return /(?:(?<![a-z0-9_-])(?:cf-turnstile|h-captcha|g-recaptcha)(?![a-z0-9_-])|challenges\.cloudflare\.com\/turnstile|js\.hcaptcha\.com|google\.com\/recaptcha|performing security verification|verify you are human|just a moment|checking your browser)/i.test(
    cleaned
  );
}

function runWithOriginLock<T>(origin: string, fn: () => Promise<T>): Promise<T> {
  const prev = originLocks.get(origin) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  originLocks.set(origin, tail);
  tail.finally(() => {
    if (originLocks.get(origin) === tail) {
      originLocks.delete(origin);
    }
  });
  return next;
}

async function getSharedPlaywrightBrowser(
  playwright: PlaywrightModule,
  executablePath: string
): Promise<PlaywrightBrowser> {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  if (sharedBrowserLaunchPromise) {
    return sharedBrowserLaunchPromise;
  }
  sharedBrowserLaunchPromise = playwright.chromium
    .launch({
      executablePath,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
      ],
    })
    .then((b) => {
      sharedBrowser = b;
      b.on('disconnected', () => {
        if (sharedBrowser === b) sharedBrowser = null;
        originContextPool.clear();
      });
      return b;
    })
    .finally(() => {
      sharedBrowserLaunchPromise = null;
    });
  return sharedBrowserLaunchPromise;
}

function saveOriginSession(origin: string, cookies: string, userAgent: string): void {
  if (!cookies.trim()) return;
  if (originSessionCache.size >= MAX_ORIGIN_SESSIONS) {
    const oldest = originSessionCache.keys().next().value;
    if (oldest) originSessionCache.delete(oldest);
  }
  originSessionCache.set(origin, {
    cookies: cookies.trim(),
    userAgent: userAgent.trim() || DEFAULT_SNIFF_UA,
    fetchedAt: Date.now(),
  });
}

function markInteractiveChallengeBlocked(origin: string): void {
  if (interactiveChallengeBlockCache.size >= MAX_INTERACTIVE_BLOCKS) {
    const oldest = interactiveChallengeBlockCache.keys().next().value;
    if (oldest) interactiveChallengeBlockCache.delete(oldest);
  }
  interactiveChallengeBlockCache.set(origin, Date.now());
}

function isInteractiveChallengeBlocked(origin: string): boolean {
  const ts = interactiveChallengeBlockCache.get(origin);
  if (!ts) return false;
  if (Date.now() - ts > INTERACTIVE_BLOCK_TTL_MS) {
    interactiveChallengeBlockCache.delete(origin);
    return false;
  }
  return true;
}

export function getCachedHeadlessOriginSession(
  targetUrl: string
): { cookie: string; userAgent: string } | undefined {
  try {
    const origin = new URL(targetUrl).origin;
    const entry = originSessionCache.get(origin);
    if (!entry) return undefined;
    if (Date.now() - entry.fetchedAt > ORIGIN_SESSION_TTL_MS) {
      originSessionCache.delete(origin);
      return undefined;
    }
    return { cookie: entry.cookies, userAgent: entry.userAgent };
  } catch {
    return undefined;
  }
}

const AD_BLOCK_HOST_RE =
  /(?:doubleclick\.net|googlesyndication\.com|googletagmanager\.com|google-analytics\.com|adsterra|popads|popcash|exoclick|juicyads|trafficjunky|tsyndicate|mc\.yandex\.ru|histats\.com|disqus\.com)/i;

const STREAM_URL_RE =
  /(?:\.m3u8(?:\?|$|#)|\.mpd(?:\?|$|#)|\.mp4(?:\?|$|#)|\/(?:playlist|master|index|chunklist)[^/?#]*\.txt(?:\?|$)|\/hls\d*\/|\/v\/eyJ|type=hls|format=hls)/i;

const API_CAPTURE_RE = /\/(?:ajax|api)\//i;

function findChromiumExecutable(): string | null {
  const envPath = process.env['CHROMIUM_PATH']?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const fixedCandidates = [
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ];
  for (const p of fixedCandidates) {
    if (fs.existsSync(p)) return p;
  }

  const msRoot = '/ms-playwright';
  if (fs.existsSync(msRoot)) {
    try {
      const entries = fs.readdirSync(msRoot).sort().reverse();
      for (const entry of entries) {
        if (entry.startsWith('chromium_headless_shell')) {
          const cand = path.join(
            msRoot,
            entry,
            'chrome-headless-shell-linux64',
            'chrome-headless-shell'
          );
          if (fs.existsSync(cand)) return cand;
        }
        if (entry.startsWith('chromium-')) {
          const cand1 = path.join(msRoot, entry, 'chrome-linux64', 'chrome');
          const cand2 = path.join(msRoot, entry, 'chrome-linux', 'chrome');
          if (fs.existsSync(cand1)) return cand1;
          if (fs.existsSync(cand2)) return cand2;
        }
      }
    } catch {
      // ignore fs errors
    }
  }

  return null;
}

function parseCookieHeaderToPlaywrightCookies(cookieHeader: string, targetUrl: string) {
  let domain = '';
  let secure = false;
  try {
    const parsed = new URL(targetUrl);
    domain = parsed.hostname;
    secure = parsed.protocol === 'https:';
  } catch {
    return [];
  }

  return cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf('=');
      if (eq <= 0) return null;
      const name = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim();
      if (!name) return null;
      return {
        name,
        value,
        domain,
        path: '/',
        secure,
      };
    })
    .filter((c): c is NonNullable<typeof c> => Boolean(c));
}

function inferStreamTypeFromRequest(url: string, contentType = ''): 'hls' | 'mp4' | 'dash' {
  const lowUrl = url.toLowerCase();
  const lowCt = contentType.toLowerCase();
  if (
    lowCt.includes('mpegurl') ||
    lowUrl.includes('.m3u8') ||
    /\/(?:playlist|master|index|chunklist)[^/?#]*\.txt(?:\?|$)/i.test(lowUrl) ||
    lowUrl.includes('f4splay.') ||
    url.includes('/v/eyJ')
  ) {
    return 'hls';
  }
  if (lowCt.includes('dash+xml') || /\.mpd(?:\?|$)/i.test(lowUrl)) {
    return 'dash';
  }
  return 'mp4';
}

export async function fetchHtmlInHeadlessBrowser(
  targetUrl: string,
  opts?: {
    cookie?: string;
    referer?: string;
    userAgent?: string;
    timeoutMs?: number;
  }
): Promise<HeadlessHtmlResult> {
  const check = validatePublicUrl(targetUrl);
  if (!check.ok || !check.url) {
    return {
      ok: false,
      finalUrl: targetUrl,
      html: '',
      status: 400,
      error: check.error || '目标网址未通过安全校验',
    };
  }
  const origin = check.url.origin;
  if (opts?.cookie?.includes('cf_clearance=')) {
    interactiveChallengeBlockCache.delete(origin);
  }
  if (isInteractiveChallengeBlocked(origin)) {
    return {
      ok: false,
      finalUrl: targetUrl,
      html: '',
      status: 403,
      interactiveChallenge: true,
      error: '目标站点需要交互式 Cloudflare 人机验证（无头浏览器无法自动点选）',
    };
  }

  const dedupeKey = `${origin}::${check.url.toString()}`;
  const existingFlight = inFlightOriginHtml.get(dedupeKey);
  if (existingFlight) {
    return existingFlight;
  }

  const task = runWithOriginLock(origin, async (): Promise<HeadlessHtmlResult> => {
    try {
      const host = check.url!.hostname.replace(/^\[|\]$/g, '');
      const records = await dns.lookup(host, { all: true, verbatim: true });
      if (!records.length || records.some((r) => isPrivateIp(r.address))) {
        return {
          ok: false,
          finalUrl: targetUrl,
          html: '',
          status: 403,
          error: '目标域名解析到了受限或内网 IP 地址',
        };
      }
    } catch {
      return {
        ok: false,
        finalUrl: targetUrl,
        html: '',
        status: 502,
        error: '目标域名 DNS 解析失败',
      };
    }

    const executablePath = findChromiumExecutable();
    if (!executablePath) {
      return {
        ok: false,
        finalUrl: targetUrl,
        html: '',
        status: 503,
        error: '运行环境未检测到 Chromium 浏览器二进制文件',
      };
    }

    let playwright: PlaywrightModule;
    try {
      playwright = await import('playwright-core');
    } catch {
      return {
        ok: false,
        finalUrl: targetUrl,
        html: '',
        status: 503,
        error: '未加载 playwright-core 依赖',
      };
    }

    const userAgent = opts?.userAgent?.trim() || DEFAULT_SNIFF_UA;
    const timeoutMs = Math.min(opts?.timeoutMs ?? 14000, 16000);
    const publicHostCache = new Map<string, boolean>();
    const contextKey = `${origin}::${userAgent}`;

    const isHostPublicSafe = async (rawUrl: string): Promise<boolean> => {
      const v = validatePublicUrl(rawUrl);
      if (!v.ok || !v.url) return false;
      const host = v.url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      const cached = publicHostCache.get(host);
      if (cached !== undefined) return cached;
      try {
        const records = await dns.lookup(host, { all: true, verbatim: true });
        const safe = records.length > 0 && records.every((r) => !isPrivateIp(r.address));
        publicHostCache.set(host, safe);
        return safe;
      } catch {
        publicHostCache.set(host, false);
        return false;
      }
    };

    const getOrCreateOriginContext = async (): Promise<PlaywrightContext> => {
      const now = Date.now();
      for (const [k, entry] of originContextPool.entries()) {
        if (now - entry.createdAt > CONTEXT_POOL_TTL_MS) {
          originContextPool.delete(k);
          await entry.context.close().catch(() => {});
        }
      }
      const existing = originContextPool.get(contextKey);
      if (existing) {
        existing.lastUsedAt = now;
        return existing.context;
      }
      while (originContextPool.size >= MAX_CONTEXT_POOL) {
        const oldestKey = originContextPool.keys().next().value;
        if (!oldestKey) break;
        const oldEntry = originContextPool.get(oldestKey);
        originContextPool.delete(oldestKey);
        if (oldEntry) await oldEntry.context.close().catch(() => {});
      }

      const browser = await getSharedPlaywrightBrowser(playwright, executablePath);
      const context = await browser.newContext({
        userAgent,
        viewport: { width: 1280, height: 800 },
        ignoreHTTPSErrors: false,
      });

      await context.route('**/*', async (route) => {
        const reqUrl = route.request().url();
        if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
          await route.continue().catch(() => {});
          return;
        }
        const resType = route.request().resourceType();
        if (AD_BLOCK_HOST_RE.test(reqUrl) || resType === 'image' || resType === 'media' || resType === 'font') {
          await route.abort().catch(() => {});
          return;
        }
        const safe = await isHostPublicSafe(reqUrl);
        if (!safe) {
          await route.abort('accessdenied').catch(() => {});
          return;
        }
        await route.continue().catch(() => {});
      });

      originContextPool.set(contextKey, {
        context,
        userAgent,
        createdAt: now,
        lastUsedAt: now,
      });
      return context;
    };

    let page: Awaited<ReturnType<PlaywrightContext['newPage']>> | null = null;
    try {
      const context = await getOrCreateOriginContext();
      if (opts?.cookie?.trim()) {
        const parsedCookies = parseCookieHeaderToPlaywrightCookies(opts.cookie, targetUrl);
        if (parsedCookies.length > 0) {
          await context.addCookies(parsedCookies).catch(() => {});
        }
      }

      page = await context.newPage();
      const resp = await page.goto(targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(timeoutMs, 12000),
        ...(opts?.referer ? { referer: opts.referer } : {}),
      });
      let navStatus = resp?.status() ?? 200;

      let html = await page.content().catch(() => '');
      const waitDeadline = Date.now() + 8000;
      while (Date.now() < waitDeadline) {
        if (html.length > 400 && !isAntiBotChallengeHtml(html)) {
          break;
        }
        if (navStatus >= 400 && html.length > 0 && !isAntiBotChallengeHtml(html)) {
          break;
        }
        await page.waitForTimeout(550);
        try {
          html = await page.content();
        } catch {
          // Handle mid-navigation Execution context destroyed cleanly while Cloudflare redirects
          await page.waitForLoadState('domcontentloaded', { timeout: 2500 }).catch(() => {});
          html = await page.content().catch(() => '');
        }
      }

      const finalUrl = page.url() || targetUrl;
      const cookiesList = await context.cookies().catch(() => []);
      const primaryHost = check.url!.hostname.replace(/^www\./, '');
      const relevantCookies = cookiesList
        .filter((c) => c.domain.replace(/^\./, '').endsWith(primaryHost) || cookiesList.length <= 12)
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');

      const stillChallenge = isAntiBotChallengeHtml(html);
      if (stillChallenge) {
        if (isExplicitInteractiveChallenge(html)) {
          markInteractiveChallengeBlocked(origin);
        }
        return {
          ok: false,
          finalUrl,
          html,
          status: 403,
          interactiveChallenge: isExplicitInteractiveChallenge(html),
          cookies: relevantCookies || undefined,
          userAgent,
          error: '目标站点开启了交互式 Cloudflare 人机验证（无头浏览器无法自动点选），请用内置浏览器手动通过验证或粘贴源码提取',
        };
      }

      if (relevantCookies) {
        saveOriginSession(origin, relevantCookies, userAgent);
      }

      return {
        ok: html.length > 0,
        finalUrl,
        html,
        status: navStatus >= 400 ? navStatus : 200,
        cookies: relevantCookies || undefined,
        userAgent,
      };
    } catch (err) {
      const deadEntry = originContextPool.get(contextKey);
      if (deadEntry) {
        originContextPool.delete(contextKey);
        await deadEntry.context.close().catch(() => {});
      }
      return {
        ok: false,
        finalUrl: targetUrl,
        html: '',
        status: 502,
        error: err instanceof Error ? err.message : '无头浏览器抓取页面失败',
      };
    } finally {
      if (page) {
        await page.close().catch(() => {});
      }
    }
  });

  inFlightOriginHtml.set(dedupeKey, task);
  try {
    return await task;
  } finally {
    if (inFlightOriginHtml.get(dedupeKey) === task) {
      inFlightOriginHtml.delete(dedupeKey);
    }
  }
}

export async function sniffPlaybackInHeadlessBrowser(
  detailUrl: string,
  opts?: {
    cookie?: string;
    referer?: string;
    userAgent?: string;
    timeoutMs?: number;
  }
): Promise<BrowserSniffResult> {
  const logs: string[] = [];
  const capturedApis: Array<{ url: string; method: string; keys: string[] }> = [];
  const streams: BrowserSniffCandidate[] = [];
  const seenUrls = new Set<string>();

  const check = validatePublicUrl(detailUrl);
  if (!check.ok || !check.url) {
    return {
      used: false,
      available: false,
      error: check.error || '目标网址未通过安全校验',
      capturedApis: [],
      streams: [],
      logs: ['浏览器抓流已拦截不安全网址'],
    };
  }

  if (opts?.cookie?.includes('cf_clearance=')) {
    interactiveChallengeBlockCache.delete(check.url.origin);
  }
  if (isInteractiveChallengeBlocked(check.url.origin)) {
    return {
      used: false,
      available: true,
      error: '目标站点开启了交互式 Cloudflare 人机验证（无头浏览器无法自动点选），请在内置浏览器完成验证后重试',
      capturedApis: [],
      streams: [],
      logs: ['检测到交互式 Turnstile 验证，跳过重复无头抓流'],
    };
  }

  try {
    const host = check.url.hostname.replace(/^\[|\]$/g, '');
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (!records.length || records.some((r) => isPrivateIp(r.address))) {
      return {
        used: false,
        available: false,
        error: '目标域名解析到了受限或内网 IP 地址',
        capturedApis: [],
        streams: [],
        logs: ['浏览器抓流拒绝内网 DNS 解析结果'],
      };
    }
  } catch {
    return {
      used: false,
      available: false,
      error: '目标域名 DNS 解析失败',
      capturedApis: [],
      streams: [],
      logs: ['浏览器抓流 DNS 解析失败'],
    };
  }

  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    return {
      used: false,
      available: false,
      error: '运行环境未检测到 Chromium 浏览器二进制文件，暂不可用真机抓流兜底',
      capturedApis: [],
      streams: [],
      logs: ['未找到 Chromium 可执行文件，跳过无头浏览器兜底'],
    };
  }

  let playwright: typeof import('playwright-core');
  try {
    playwright = await import('playwright-core');
  } catch {
    return {
      used: false,
      available: false,
      error: '未加载 playwright-core 依赖',
      capturedApis: [],
      streams: [],
      logs: ['playwright-core 不可用'],
    };
  }

  const userAgent = opts?.userAgent?.trim() || DEFAULT_SNIFF_UA;
  const timeoutMs = opts?.timeoutMs ?? 20000;
  const publicHostCache = new Map<string, boolean>();
  let sniffContext: PlaywrightContext | null = null;

  const isHostPublicSafe = async (rawUrl: string): Promise<boolean> => {
    const v = validatePublicUrl(rawUrl);
    if (!v.ok || !v.url) return false;
    const host = v.url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const cached = publicHostCache.get(host);
    if (cached !== undefined) return cached;
    try {
      const records = await dns.lookup(host, { all: true, verbatim: true });
      const safe = records.length > 0 && records.every((r) => !isPrivateIp(r.address));
      publicHostCache.set(host, safe);
      return safe;
    } catch {
      publicHostCache.set(host, false);
      return false;
    }
  };

  try {
    const browser = await getSharedPlaywrightBrowser(playwright, executablePath);

    sniffContext = await browser.newContext({
      userAgent,
      viewport: { width: 1280, height: 800 },
      ignoreHTTPSErrors: false,
      ...(opts?.referer ? { extraHTTPHeaders: { Referer: opts.referer } } : {}),
    });
    const context = sniffContext;

    const cachedOrigin = originSessionCache.get(check.url.origin);
    const seedCookie = [cachedOrigin?.cookies, opts?.cookie].filter(Boolean).join('; ');
    if (seedCookie.trim()) {
      const parsedCookies = parseCookieHeaderToPlaywrightCookies(seedCookie, detailUrl);
      if (parsedCookies.length > 0) {
        await context.addCookies(parsedCookies).catch(() => {});
      }
    }

    // SSRF & ad-noise guard on all Chromium requests
    await context.route('**/*', async (route) => {
      const reqUrl = route.request().url();
      if (
        reqUrl.startsWith('data:') ||
        reqUrl.startsWith('blob:') ||
        reqUrl === 'about:blank'
      ) {
        await route.continue().catch(() => {});
        return;
      }
      if (AD_BLOCK_HOST_RE.test(reqUrl)) {
        await route.abort().catch(() => {});
        return;
      }
      const safe = await isHostPublicSafe(reqUrl);
      if (!safe) {
        await route.abort('accessdenied').catch(() => {});
        return;
      }
      await route.continue().catch(() => {});
    });

    const page = await context.newPage();

    const recordStream = (params: {
      url: string;
      contentType?: string;
      referer?: string;
      origin?: string;
      cookie?: string;
      embedUrl?: string;
      serverLabel?: string;
    }) => {
      const cleanUrl = params.url.trim();
      if (!/^https?:\/\//i.test(cleanUrl)) return;
      if (/\/(?:seg|segment|chunk)_\d+|\.ts(?:\?|$)|\.png(?:\?|$)|\.woff2?(?:\?|$)/i.test(cleanUrl)) {
        // Skip individual TS chunks; we want master/variant manifests or direct mp4
        return;
      }
      if (seenUrls.has(cleanUrl)) return;
      seenUrls.add(cleanUrl);

      const streamType = inferStreamTypeFromRequest(cleanUrl, params.contentType);
      streams.push({
        streamUrl: cleanUrl,
        streamType,
        embedUrl: params.embedUrl,
        referer: params.referer,
        origin: params.origin,
        userAgent,
        cookie: params.cookie,
        contentType: params.contentType,
        serverLabel: params.serverLabel || (streamType === 'hls' ? '浏览器抓取 HLS' : '浏览器抓取直链'),
      });
      logs.push(`[Playwright 捕获流] ${streamType.toUpperCase()} -> ${cleanUrl}`);
    };

    page.on('request', (req) => {
      const reqUrl = req.url();
      if (STREAM_URL_RE.test(reqUrl)) {
        const headers = req.headers();
        let frameUrl: string | undefined;
        try {
          frameUrl = req.frame().url();
        } catch {
          frameUrl = undefined;
        }
        recordStream({
          url: reqUrl,
          referer: headers['referer'] || frameUrl || detailUrl,
          origin: headers['origin'],
          cookie: headers['cookie'],
          embedUrl: frameUrl && frameUrl !== detailUrl ? frameUrl : undefined,
        });
      }
    });

    page.on('response', async (resp) => {
      const respUrl = resp.url();
      const ct = (resp.headers()['content-type'] || '').toLowerCase();
      const reqHeaders = resp.request().headers();
      let frameUrl: string | undefined;
      try {
        frameUrl = resp.request().frame().url();
      } catch {
        frameUrl = undefined;
      }

      if (
        STREAM_URL_RE.test(respUrl) ||
        ct.includes('mpegurl') ||
        ct.includes('dash+xml') ||
        ct.startsWith('video/')
      ) {
        if (resp.status() >= 200 && resp.status() < 400) {
          recordStream({
            url: respUrl,
            contentType: ct,
            referer: reqHeaders['referer'] || frameUrl || detailUrl,
            origin: reqHeaders['origin'],
            cookie: reqHeaders['cookie'],
            embedUrl: frameUrl && frameUrl !== detailUrl ? frameUrl : undefined,
          });
        }
      } else if (API_CAPTURE_RE.test(respUrl) && ct.includes('json')) {
        try {
          const text = await resp.text();
          if (text.trim().startsWith('{')) {
            const json = JSON.parse(text.trim()) as Record<string, unknown>;
            const keys = Object.keys(json).slice(0, 12);
            capturedApis.push({
              url: respUrl,
              method: resp.request().method(),
              keys,
            });
            for (const candidateKey of ['streaming_url', 'src', 'url', 'file', 'playUrl', 'm3u8', 'hls']) {
              const val = json[candidateKey];
              const isExplicitStreamKey = candidateKey === 'streaming_url' || candidateKey === 'm3u8' || candidateKey === 'hls';
              if (
                typeof val === 'string' &&
                /^https?:\/\//i.test(val) &&
                !/\.(?:jpe?g|png|gif|webp|svg|css|js|ico|woff2?)(?:[?#]|$)/i.test(val) &&
                (isExplicitStreamKey || STREAM_URL_RE.test(val))
              ) {
                recordStream({
                  url: val,
                  contentType: isExplicitStreamKey ? 'application/vnd.apple.mpegurl' : undefined,
                  referer: reqHeaders['referer'] || frameUrl || detailUrl,
                  origin: reqHeaders['origin'] || (() => {
                    try {
                      return new URL(respUrl).origin;
                    } catch {
                      return undefined;
                    }
                  })(),
                  cookie: reqHeaders['cookie'],
                  embedUrl: frameUrl && frameUrl !== detailUrl ? frameUrl : undefined,
                  serverLabel: `API 响应 (${candidateKey})`,
                });
              }
            }
          }
        } catch {
          // ignore body read errors
        }
      } else if (
        resp.status() >= 200 &&
        resp.status() < 400 &&
        !ct.startsWith('image/') &&
        !ct.startsWith('font/') &&
        !ct.startsWith('audio/') &&
        !/\.(?:jpe?g|png|gif|webp|svg|ico|woff2?|ttf)(?:[?#]|$)/i.test(respUrl)
      ) {
        const clHeader = Number(resp.headers()['content-length'] || 0);
        if (!clHeader || clHeader <= 524288) {
          try {
            const text = await resp.text();
            if (text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) {
              recordStream({
                url: respUrl,
                contentType: 'application/vnd.apple.mpegurl',
                referer: reqHeaders['referer'] || frameUrl || detailUrl,
                origin: reqHeaders['origin'],
                cookie: reqHeaders['cookie'],
                embedUrl: frameUrl && frameUrl !== detailUrl ? frameUrl : undefined,
                serverLabel: '伪装 MIME #EXTM3U 抓流',
              });
            }
          } catch {
            // ignore non-text or evicted bodies
          }
        }
      }
    });

    logs.push(`无头浏览器正在加载：${detailUrl}`);
    await page.goto(detailUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, 15000) });

    // Wait out automatic Cloudflare / Baota JS browser checks before probing players
    const chlDeadline = Date.now() + 8500;
    while (Date.now() < chlDeadline) {
      let currentHtml = '';
      try {
        currentHtml = await page.content();
      } catch {
        await page.waitForLoadState('domcontentloaded', { timeout: 2500 }).catch(() => {});
        currentHtml = await page.content().catch(() => '');
      }
      if (
        currentHtml.length > 400 &&
        !isAntiBotChallengeHtml(currentHtml) &&
        !isAutoPassableJsWafHtml(currentHtml)
      ) {
        break;
      }
      await page.waitForTimeout(550);
    }

    // Wait briefly for initial player scripts / XHRs to fire
    await page.waitForTimeout(2200);

    // If no streams yet, try clicking non-VIP server switch buttons or DooPlay options
    if (streams.length === 0) {
      try {
        const switchSel = '.switch-source[data-source]:not(.btn-player-vip), .dooplay_player_option';
        const switchCount = await page.locator(switchSel).count();
        const tryCount = Math.min(switchCount, 3);
        for (let i = 0; i < tryCount; i++) {
          if (streams.length > 0) break;
          await page.locator(switchSel).nth(i).click({ timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(2200);
        }
      } catch {
        // ignore interaction errors
      }
    }

    if (streams.length === 0) {
      // Try clicking generic play overlays in main frame or embedded player iframes
      for (const frame of page.frames()) {
        if (streams.length > 0) break;
        for (const selector of [
          '#start',
          '[id*="start-btn"]',
          '[class*="start-btn"]',
          '[style*="play.png"]',
          '[style*="play.svg"]',
          '[style*="play.webp"]',
          '[style*="play.gif"]',
          '[data-plyr="play"]',
          '.plyr__control--overlaid',
          '.dplayer-play-icon',
          '.dplayer-mobile-play',
          '.art-video-player',
          '.art-layer-play',
          '.art-icon-state',
          '.vjs-big-play-button',
          '.jw-display-icon-container',
          '.play-overlay',
          '.player-cover',
          '.video-cover',
          '[class*="play-btn"]',
          'button[aria-label*="Play" i]',
          'button[aria-label*="播放"]',
          '[role="button"][aria-label*="Play" i]',
          'video',
        ]) {
          try {
            const loc = frame.locator(selector).first();
            if ((await loc.count()) > 0) {
              await loc.click({ timeout: 1500 }).catch(() => {});
              await page.waitForTimeout(1500);
              if (streams.length > 0) break;
            }
          } catch {
            // ignore
          }
        }
        if (streams.length === 0) {
          try {
            const clickedBg = await frame.evaluate(() => {
              const els = document.querySelectorAll('div,a,button,span');
              for (let i = 0; i < els.length && i < 200; i++) {
                const el = els[i] as HTMLElement;
                const cs = window.getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden') continue;
                if (!/play\.(?:png|svg|webp|gif)/i.test(cs.backgroundImage || '')) continue;
                const r = el.getBoundingClientRect();
                if (r.width < 40 || r.height < 40) continue;
                el.click();
                return true;
              }
              return false;
            });
            if (clickedBg) {
              await page.waitForTimeout(1800);
            }
          } catch {
            // ignore cross-origin or detached frame errors
          }
        }
      }
    }

    if (streams.length === 0) {
      await page.waitForTimeout(1600);
    }

    // Also inspect DOM across main & child frames for <video>, <source>, and Video.js data-setup
    if (streams.length === 0) {
      for (const frame of page.frames()) {
        try {
          const domUrls = await frame.evaluate(() => {
            const out: string[] = [];
            document.querySelectorAll('video, source').forEach((el) => {
              const s = el.getAttribute('src') || el.getAttribute('data-src') || (el as HTMLVideoElement).currentSrc || '';
              if (s && s.startsWith('http')) out.push(s);
              const ds = el.getAttribute('data-setup');
              if (ds) {
                try {
                  const cfg = JSON.parse(ds) as { src?: string; sources?: Array<{ src?: string }> };
                  if (cfg.src && cfg.src.startsWith('http')) out.push(cfg.src);
                  if (Array.isArray(cfg.sources)) {
                    cfg.sources.forEach((srcObj) => {
                      if (srcObj?.src && srcObj.src.startsWith('http')) out.push(srcObj.src);
                    });
                  }
                } catch {}
              }
            });
            return out;
          });
          const fUrl = frame.url() || detailUrl;
          for (const u of domUrls) {
            recordStream({
              url: u,
              referer: fUrl,
              embedUrl: fUrl !== detailUrl ? fUrl : undefined,
              serverLabel: 'DOM 视频标签捕获',
            });
          }
        } catch {
          // ignore cross-origin or detached frame evaluation errors
        }
      }
    }

    const cookiesList = await context.cookies().catch(() => []);
    const primaryHost = check.url.hostname.replace(/^www\./, '');
    const relevantCookies = cookiesList
      .filter((c) => c.domain.replace(/^\./, '').endsWith(primaryHost) || cookiesList.length <= 12)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
    const finalHtml = await page.content().catch(() => '');
    if (relevantCookies && !isAntiBotChallengeHtml(finalHtml)) {
      saveOriginSession(check.url.origin, relevantCookies, userAgent);
    } else if (streams.length === 0 && isAntiBotChallengeHtml(finalHtml) && isExplicitInteractiveChallenge(finalHtml)) {
      markInteractiveChallengeBlocked(check.url.origin);
    }

    logs.push(
      `Playwright 抓流结束：捕获 ${streams.length} 条流、${capturedApis.length} 个 AJAX/API 接口、${cookiesList.length} 条 Cookie`
    );

    // Prioritize clean HLS manifests before disguised .txt / dash / mp4
    const sortedStreams = [...streams].sort((a, b) => {
      const score = (s: BrowserSniffCandidate) => {
        const isTxt = /\.txt(?:\?|$)/i.test(s.streamUrl);
        if (s.streamType === 'hls' && !isTxt) return 0;
        if (s.streamType === 'mp4') return 1;
        if (s.streamType === 'dash') return 2;
        return 3;
      };
      return score(a) - score(b);
    });

    return {
      used: true,
      available: true,
      cookies: relevantCookies || undefined,
      userAgent,
      capturedApis,
      streams: sortedStreams,
      logs,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : '无头浏览器抓取异常';
    logs.push(`Playwright 抓流异常：${message}`);
    return {
      used: true,
      available: true,
      error: message,
      userAgent,
      capturedApis,
      streams,
      logs,
    };
  } finally {
    if (sniffContext) {
      await sniffContext.close().catch(() => {});
    }
  }
}

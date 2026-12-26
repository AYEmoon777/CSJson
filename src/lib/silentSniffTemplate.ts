import {
  isLikelyAdOrPreviewStreamUrl,
  rankAndFilterExtractedStreams,
  resolveBestBrowserStreamHeaders,
} from './autoDecrypt.ts';
import {
  mergeProbedRouteResult,
  rankRoutesBySpeedAndQuality,
} from './verifyQueue.ts';
import type {
  ExtractedSiteProfile,
  PlaybackVerificationSummary,
  VerifiedStreamRoute,
} from '../types/cloudstream.ts';

export interface SilentSniffStreamInput {
  streamUrl: string;
  streamType?: 'hls' | 'mp4' | 'dash';
  embedUrl?: string;
  referer?: string;
  origin?: string;
  userAgent?: string;
  cookie?: string;
  contentType?: string;
  serverLabel?: string;
  contentLengthBytes?: number;
  durationSec?: number;
  adSuspect?: boolean;
  probeStatus?: 'verified_real' | 'tiny_ad_clip' | 'short_clip' | 'unknown' | 'pending';
}

export interface SilentSniffResultInput {
  streams: SilentSniffStreamInput[];
  userAgent?: string;
  cookies?: string;
  challengeDetected?: boolean;
  logs?: string[];
}

export const SILENT_SNIFF_TEMPLATE_DEFAULTS = {
  timeoutMs: 12000,
  embedDrillInDelayMs: 1800,
  maxRoutes: 6,
  maxBatchConcurrency: 2,
} as const;

const TINY_AD_MP4_BYTES = 1_572_864; // 1.5 MB
const REAL_FEATURE_MP4_BYTES = 4 * 1024 * 1024; // 4 MB
const TINY_AD_DURATION_SEC = 45;
const REAL_FEATURE_DURATION_SEC = 120;

function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function isProbedAdOrTinyClip(s: SilentSniffStreamInput): boolean {
  if (s.adSuspect || s.probeStatus === 'tiny_ad_clip') return true;
  if (isLikelyAdOrPreviewStreamUrl(s.streamUrl)) return true;
  if (
    typeof s.contentLengthBytes === 'number' &&
    s.contentLengthBytes > 0 &&
    s.contentLengthBytes < TINY_AD_MP4_BYTES
  ) {
    return true;
  }
  if (
    typeof s.durationSec === 'number' &&
    s.durationSec > 0 &&
    s.durationSec < TINY_AD_DURATION_SEC
  ) {
    return true;
  }
  return false;
}

function isProbedVerifiedReal(s: SilentSniffStreamInput): boolean {
  if (isProbedAdOrTinyClip(s)) return false;
  if (s.probeStatus === 'verified_real') return true;
  if (
    typeof s.contentLengthBytes === 'number' &&
    s.contentLengthBytes >= REAL_FEATURE_MP4_BYTES
  ) {
    return true;
  }
  if (
    typeof s.durationSec === 'number' &&
    s.durationSec >= REAL_FEATURE_DURATION_SEC
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true when a site is known (from SiteMemory or an earlier verified capture)
 * to rely on real browser JS/WebView rendering rather than a static HTTP decryptor.
 */
export function shouldPreferDirectSilentSniff(
  site: Pick<ExtractedSiteProfile, 'requiresWebView' | 'dynamicPlayer'> | null | undefined
): boolean {
  if (!site) return false;
  return Boolean(site.requiresWebView && !site.dynamicPlayer?.endpoint);
}

/**
 * Universal route builder for silent background WebView captures across any site structure
 * (direct HLS/MP4 players, iframe embeds, packed JS players, cross-origin anti-hotlink CDNs).
 */
export function buildSilentSniffRoutes(
  sniff: SilentSniffResultInput,
  pageUrl: string,
  options?: {
    fallbackUserAgent?: string;
    sniffElapsedMs?: number;
    labelPrefix?: string;
    maxRoutes?: number;
  }
): VerifiedStreamRoute[] {
  const streams = Array.isArray(sniff?.streams) ? sniff.streams : [];
  if (streams.length === 0) return [];

  const byUrl = new Map<string, SilentSniffStreamInput>();
  for (const s of streams) {
    if (!s?.streamUrl || !/^https?:\/\//i.test(s.streamUrl)) continue;
    const prev = byUrl.get(s.streamUrl);
    if (!prev || (!isProbedVerifiedReal(prev) && isProbedVerifiedReal(s))) {
      byUrl.set(s.streamUrl, s);
    }
  }
  if (byUrl.size === 0) return [];

  const allEntries = Array.from(byUrl.values());
  const hasNonAd = allEntries.some((s) => !isProbedAdOrTinyClip(s));
  const candidatePool = hasNonAd
    ? allEntries.filter((s) => !isProbedAdOrTinyClip(s))
    : allEntries;

  // Preserve URL-based ranking within same probe tier, while strictly putting
  // verified large/long feature streams ahead of unverified/short candidates.
  const rankedUrlOrder = new Map<string, number>();
  rankAndFilterExtractedStreams(
    candidatePool.map((s) => s.streamUrl),
    pageUrl
  ).forEach((u, i) => rankedUrlOrder.set(u, i));

  const orderedEntries = [...candidatePool].sort((a, b) => {
    const tier = (s: SilentSniffStreamInput) => {
      if (isProbedVerifiedReal(s)) return 0;
      if (isProbedAdOrTinyClip(s)) return 3;
      if (s.probeStatus === 'short_clip') return 2;
      return 1;
    };
    const td = tier(a) - tier(b);
    if (td !== 0) return td;
    const sizeDiff = (b.contentLengthBytes || 0) - (a.contentLengthBytes || 0);
    if (Math.abs(sizeDiff) > 512 * 1024) return sizeDiff;
    const durDiff = (b.durationSec || 0) - (a.durationSec || 0);
    if (Math.abs(durDiff) > 30) return durDiff;
    return (rankedUrlOrder.get(a.streamUrl) ?? 999) - (rankedUrlOrder.get(b.streamUrl) ?? 999);
  });

  const limit = Math.max(1, options?.maxRoutes ?? SILENT_SNIFF_TEMPLATE_DEFAULTS.maxRoutes);
  const prefix = options?.labelPrefix || '后台抓流';
  const elapsed =
    typeof options?.sniffElapsedMs === 'number' && Number.isFinite(options.sniffElapsedMs)
      ? Math.max(1, Math.round(options.sniffElapsedMs))
      : undefined;

  return orderedEntries.slice(0, limit).map((s, idx) => {
    const adSuspect = isProbedAdOrTinyClip(s);
    const verifiedReal = isProbedVerifiedReal(s);
    const shortClip = !adSuspect && s.probeStatus === 'short_clip';
    const normalizedHeaders = resolveBestBrowserStreamHeaders(
      { url: s.streamUrl, referer: s.referer, origin: s.origin },
      pageUrl,
      s.userAgent || sniff.userAgent || options?.fallbackUserAgent || undefined
    );
    const cookie = s.cookie || sniff.cookies || undefined;
    const metaTag =
      typeof s.contentLengthBytes === 'number' && s.contentLengthBytes > 0
        ? formatCompactBytes(s.contentLengthBytes)
        : typeof s.durationSec === 'number' && s.durationSec > 0
          ? `${Math.floor(s.durationSec / 60)}:${String(Math.floor(s.durationSec % 60)).padStart(2, '0')}`
          : '';
    return {
      serverLabel: `${prefix} ${idx + 1}`,
      ...(s.embedUrl ? { embedUrl: s.embedUrl } : {}),
      streamUrl: s.streamUrl,
      streamType: s.streamType || 'hls',
      decryptionChain: ['后台静音 WebView 通用模板', s.embedUrl ? 'Iframe 自动下钻' : '直连捕流'],
      capturedHeaders: {
        ...normalizedHeaders,
        ...(cookie ? { cookie } : {}),
      },
      playable: !adSuspect,
      ...(adSuspect ? { isAdSuspect: true } : {}),
      ...(shortClip ? { isShortClip: true } : {}),
      ...(typeof s.durationSec === 'number' && s.durationSec > 0
        ? { durationSeconds: Math.round(s.durationSec) }
        : {}),
      ...(elapsed !== undefined ? { decryptLatencyMs: elapsed } : {}),
      statusText: adSuspect
        ? `疑似动态广告/短片${metaTag ? `（${metaTag}）` : ''}（已自动过滤）`
        : verifiedReal
          ? `已验证正片流${metaTag ? ` · ${metaTag}` : ''}（正在校验播放...）`
          : shortClip
            ? `疑似较短片段${metaTag ? `（${metaTag}）` : ''}，正在确认是否为正片...`
            : '后台静默抓流完成（正在校验可播性与延迟...）',
      source: 'browser-sniff' as const,
    };
  });
}

export function mergeSilentSniffProbeRoute(
  baseRoute: VerifiedStreamRoute,
  probed: VerifiedStreamRoute
): VerifiedStreamRoute {
  return mergeProbedRouteResult(baseRoute, probed);
}

export function summarizeSilentSniffVerification(params: {
  detailUrl: string;
  title: string;
  routes: VerifiedStreamRoute[];
  sniffElapsedMs: number;
  capturedCookies?: string;
  challengeDetected?: boolean;
  isDisguised?: (route: Pick<VerifiedStreamRoute, 'segmentMagic' | 'streamUrl'>) => boolean;
  formatLatency?: (ms: number) => string;
}): PlaybackVerificationSummary {
  const rankedRoutes = rankRoutesBySpeedAndQuality(params.routes, {
    preferSpeed: true,
    isDisguised: params.isDisguised,
  });
  const nonAdRoutes = rankedRoutes.filter(
    (r) =>
      !r.isAdSuspect &&
      !r.isLiveStream &&
      !r.isShortClip &&
      !isLikelyAdOrPreviewStreamUrl(r.streamUrl)
  );
  const fullPlayable = nonAdRoutes.filter((r) => r.playable);
  const best = fullPlayable[0] || nonAdRoutes[0] || rankedRoutes[0];
  const challengeExpired = Boolean(params.challengeDetected && fullPlayable.length === 0);
  const fmtLatency = params.formatLatency || ((ms: number) => `${Math.round(ms)}ms`);

  const summaryText =
    fullPlayable.length > 0
      ? `后台静默抓流成功：${fullPlayable.length} 条可用正片${
          typeof fullPlayable[0].responseLatencyMs === 'number'
            ? ` · 直链 ${fmtLatency(fullPlayable[0].responseLatencyMs)}`
            : ''
        }`
      : challengeExpired
        ? '后台静默抓流检测到交互式人机验证，需打开内置浏览器过一次勾选'
        : '后台抓流仅检测到疑似广告/直播短窗/短片';

  return {
    verifiedAt: new Date().toISOString(),
    status: fullPlayable.length > 0 ? 'playable' : rankedRoutes.length > 0 ? 'partial' : 'failed',
    testedTitle: params.title,
    testedDetailUrl: params.detailUrl,
    playableCount: rankedRoutes.filter((r) => r.playable).length,
    totalRoutesTested: rankedRoutes.length,
    bestStreamUrl: best?.streamUrl,
    bestStreamType: best?.streamType,
    bestHeaders: best?.capturedHeaders,
    decryptionMethods: ['browser-network-sniff'],
    ...(params.capturedCookies ? { capturedCookies: params.capturedCookies } : {}),
    usedBrowserSniff: true,
    ...(challengeExpired ? { challengeExpired: true } : {}),
    totalDecryptMs: Math.max(1, Math.round(params.sniffElapsedMs)),
    summaryText,
    routes: rankedRoutes,
    suggestedSitePatch: {
      requiresWebView: true,
    },
  };
}

/**
 * Single decision gate determining whether the visible built-in browser should open.
 * Stays completely silent whenever a full-length stream was captured, and only prompts
 * the user when an interactive Cloudflare/captcha challenge actually blocks capture.
 */
export function shouldPromptVisibleChallengeBrowser(
  verification: Pick<PlaybackVerificationSummary, 'challengeExpired' | 'routes'>,
  opts?: { skipAutoBrowserPrompt?: boolean }
): boolean {
  if (opts?.skipAutoBrowserPrompt) return false;
  if (!verification.challengeExpired) return false;
  const fullLengthCount = verification.routes.filter(
    (r) => r.playable && !r.isAdSuspect && !r.isShortClip
  ).length;
  return fullLengthCount === 0;
}

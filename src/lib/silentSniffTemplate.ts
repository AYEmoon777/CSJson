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
}

export interface SilentSniffResultInput {
  streams: SilentSniffStreamInput[];
  userAgent?: string;
  cookies?: string;
  challengeDetected?: boolean;
  logs?: string[];
}

export const SILENT_SNIFF_TEMPLATE_DEFAULTS = {
  timeoutMs: 16500,
  embedDrillInDelayMs: 1800,
  maxRoutes: 6,
  maxBatchConcurrency: 2,
} as const;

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
    if (s?.streamUrl && /^https?:\/\//i.test(s.streamUrl) && !byUrl.has(s.streamUrl)) {
      byUrl.set(s.streamUrl, s);
    }
  }
  if (byUrl.size === 0) return [];

  const orderedUrls = rankAndFilterExtractedStreams(Array.from(byUrl.keys()), pageUrl);
  const hasNonAd = orderedUrls.some((u) => !isLikelyAdOrPreviewStreamUrl(u));
  const limit = Math.max(1, options?.maxRoutes ?? SILENT_SNIFF_TEMPLATE_DEFAULTS.maxRoutes);
  const prefix = options?.labelPrefix || '后台抓流';
  const elapsed =
    typeof options?.sniffElapsedMs === 'number' && Number.isFinite(options.sniffElapsedMs)
      ? Math.max(1, Math.round(options.sniffElapsedMs))
      : undefined;

  return orderedUrls
    .filter((u) => !hasNonAd || !isLikelyAdOrPreviewStreamUrl(u))
    .slice(0, limit)
    .map((u, idx) => {
      const s = byUrl.get(u)!;
      const adSuspect = isLikelyAdOrPreviewStreamUrl(u);
      const normalizedHeaders = resolveBestBrowserStreamHeaders(
        { url: s.streamUrl, referer: s.referer, origin: s.origin },
        pageUrl,
        s.userAgent || sniff.userAgent || options?.fallbackUserAgent || undefined
      );
      const cookie = s.cookie || sniff.cookies || undefined;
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
        ...(elapsed !== undefined ? { decryptLatencyMs: elapsed } : {}),
        statusText: adSuspect
          ? '疑似广告/直播窗流（已自动过滤）'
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

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSilentSniffRoutes,
  mergeSilentSniffProbeRoute,
  shouldPreferDirectSilentSniff,
  shouldPromptVisibleChallengeBrowser,
  summarizeSilentSniffVerification,
} from './silentSniffTemplate.ts';
import { verifySitePlaybackWorkflow } from './playbackVerifier.ts';
import { isLikelyAdOrPreviewStreamUrl } from './autoDecrypt.ts';
import type { ExtractedSiteProfile } from '../types/cloudstream.ts';

function makeSite(overrides?: Partial<ExtractedSiteProfile>): ExtractedSiteProfile {
  return {
    id: 'test-site',
    enabled: true,
    sourceMode: 'live',
    name: 'TestSite',
    internalName: 'testsite',
    mainUrl: 'https://missav.ws',
    description: '',
    language: 'en',
    iconUrl: '',
    tvTypes: ['Movie'],
    cmsType: 'generic',
    homePageUrl: 'https://missav.ws/en',
    searchUrlTemplate: 'https://missav.ws/en/search/{query}',
    selectors: {
      listItem: 'article',
      title: 'h3',
      link: 'a',
      poster: 'img',
      posterAttr: 'src',
      badge: '',
      episodeItem: '',
      playerIframe: 'iframe',
    },
    categories: [],
    streamHints: {
      hasM3u8: true,
      hasMp4: false,
      iframeHosts: [],
      playerPattern: 'hls',
    },
    sampleItems: [],
    matchedCardCount: 0,
    version: 1,
    status: 1,
    warnings: [],
    toolSteps: [],
    extractedAt: new Date().toISOString(),
    ...overrides,
  };
}

test('shouldPreferDirectSilentSniff matches memorized WebView sites without static dynamicPlayer', () => {
  assert.equal(shouldPreferDirectSilentSniff(makeSite({ requiresWebView: true })), true);
  assert.equal(shouldPreferDirectSilentSniff(makeSite({ requiresWebView: false })), false);
  assert.equal(
    shouldPreferDirectSilentSniff(
      makeSite({
        requiresWebView: true,
        dynamicPlayer: { endpoint: '/api/play', method: 'POST', encryption: 'plain' },
      })
    ),
    false
  );
});

test('buildSilentSniffRoutes filters ad CDNs, deduplicates URLs, and normalizes CDN self-referer', () => {
  const routes = buildSilentSniffRoutes(
    {
      userAgent: 'UA/1',
      cookies: 'sid=abc',
      streams: [
        {
          streamUrl: 'https://edge-hls.saawsedge.com/hls/208379894/master/208379894_480p.m3u8',
          streamType: 'hls',
        },
        {
          streamUrl: 'https://c.surrit.com/49723cd8-a273-4312-b2d0-7685a3e616a7/360p/video.m3u8',
          streamType: 'hls',
          referer: 'https://c.surrit.com/49723cd8-a273-4312-b2d0-7685a3e616a7/playlist.m3u8',
          origin: 'https://c.surrit.com',
          embedUrl: 'https://embed.example/e/123',
        },
        {
          streamUrl: 'https://c.surrit.com/49723cd8-a273-4312-b2d0-7685a3e616a7/360p/video.m3u8',
          streamType: 'hls',
        },
      ],
    },
    'https://missav.ws/en/dldss-605',
    { sniffElapsedMs: 1420 }
  );

  assert.equal(routes.length, 1);
  assert.equal(routes[0].source, 'browser-sniff');
  assert.equal(routes[0].playable, true);
  assert.equal(routes[0].capturedHeaders.referer, 'https://missav.ws/');
  assert.equal(routes[0].capturedHeaders.origin, 'https://missav.ws');
  assert.equal(routes[0].capturedHeaders.userAgent, 'UA/1');
  assert.equal(routes[0].capturedHeaders.cookie, 'sid=abc');
  assert.equal(routes[0].embedUrl, 'https://embed.example/e/123');
  assert.equal(routes[0].decryptLatencyMs, 1420);
});

test('mergeSilentSniffProbeRoute keeps clean WebView capture playable on probe 403', () => {
  const [base] = buildSilentSniffRoutes(
    {
      streams: [
        {
          streamUrl: 'https://c.surrit.com/49723cd8-a273-4312-b2d0-7685a3e616a7/playlist.m3u8',
          streamType: 'hls',
        },
      ],
    },
    'https://missav.ws/en/dldss-605'
  );
  const merged = mergeSilentSniffProbeRoute(base, {
    ...base,
    playable: false,
    playlistStatus: 403,
    statusText: 'HTTP 403',
    errorReason: 'Blocked by CDN WAF',
  });
  assert.equal(merged.playable, true);
  assert.equal(merged.playlistStatus, 403);
});

test('summarizeSilentSniffVerification persists requiresWebView patch and gates visible browser prompt', () => {
  const routes = buildSilentSniffRoutes(
    {
      streams: [
        {
          streamUrl: 'https://c.surrit.com/49723cd8-a273-4312-b2d0-7685a3e616a7/playlist.m3u8',
          streamType: 'hls',
        },
      ],
    },
    'https://missav.ws/en/dldss-605'
  );
  const okSummary = summarizeSilentSniffVerification({
    detailUrl: 'https://missav.ws/en/dldss-605',
    title: 'DLDSS-605',
    routes,
    sniffElapsedMs: 1200,
    challengeDetected: true,
  });
  assert.equal(okSummary.status, 'playable');
  assert.equal(okSummary.usedBrowserSniff, true);
  assert.equal(okSummary.challengeExpired, undefined);
  assert.equal(okSummary.suggestedSitePatch?.requiresWebView, true);
  assert.equal(shouldPromptVisibleChallengeBrowser(okSummary), false);

  const cfSummary = summarizeSilentSniffVerification({
    detailUrl: 'https://missav.ws/en/dldss-605',
    title: 'DLDSS-605',
    routes: [],
    sniffElapsedMs: 3100,
    challengeDetected: true,
  });
  assert.equal(cfSummary.status, 'failed');
  assert.equal(cfSummary.challengeExpired, true);
  assert.equal(shouldPromptVisibleChallengeBrowser(cfSummary), true);
  assert.equal(shouldPromptVisibleChallengeBrowser(cfSummary, { skipAutoBrowserPrompt: true }), false);
});

test('verifySitePlaybackWorkflow keeps clean silent WebView capture playable on probe 403 and only flags challengeExpired on interactive captcha', async () => {
  const site = makeSite();

  // Case 1: silent WebView captures a real stream; HTTP probe returns 403 -> must stay playable & NOT trigger challengeExpired
  const okRes = await verifySitePlaybackWorkflow(
    site,
    async (url: string) => {
      if (url.includes('c.surrit.com')) {
        return {
          finalUrl: url,
          status: 403,
          contentType: 'text/html',
          text: 'Attention Required! Cloudflare',
        };
      }
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<html><title>DLDSS-605</title><body><div class="player"></div></body></html>',
      };
    },
    {
      detailUrl: 'https://missav.ws/en/dldss-605',
      onBrowserSniffFallback: async () => ({
        used: true,
        available: true,
        capturedApis: [],
        logs: ['silent ok'],
        streams: [
          {
            streamUrl: 'https://c.surrit.com/49723cd8-a273-4312-b2d0-7685a3e616a7/360p/video.m3u8',
            streamType: 'hls',
            referer: 'https://c.surrit.com/49723cd8-a273-4312-b2d0-7685a3e616a7/playlist.m3u8',
            origin: 'https://c.surrit.com',
          },
        ],
      }),
    }
  );
  assert.equal(okRes.verification.usedBrowserSniff, true);
  assert.equal(okRes.verification.status, 'playable');
  assert.equal(okRes.verification.challengeExpired, undefined);
  assert.equal(okRes.verification.bestHeaders?.referer, 'https://missav.ws/');
  assert.equal(okRes.verification.suggestedSitePatch?.requiresWebView, true);

  // Case 2: silent WebView hits interactive CF challenge with 0 streams -> MUST set challengeExpired
  const cfRes = await verifySitePlaybackWorkflow(
    site,
    async (url: string) => ({
      finalUrl: url,
      status: 200,
      contentType: 'text/html',
      text: '<html><title>DLDSS-606</title><body></body></html>',
    }),
    {
      detailUrl: 'https://missav.ws/en/dldss-606',
      onBrowserSniffFallback: async () => ({
        used: true,
        available: true,
        challengeDetected: true,
        capturedApis: [],
        logs: ['cf challenge'],
        streams: [],
      }),
    }
  );
  assert.equal(cfRes.verification.challengeExpired, true);
  assert.equal(shouldPromptVisibleChallengeBrowser(cfRes.verification), true);
});

test('buildSilentSniffRoutes filters tiny dynamic ad clips and prioritizes verified large/long feature streams', () => {
  assert.equal(isLikelyAdOrPreviewStreamUrl('https://cdn.example.com/ad-video/banner.mp4'), true);
  assert.equal(isLikelyAdOrPreviewStreamUrl('https://cdn.example.com/promo/clip_ad1.mp4'), true);
  assert.equal(isLikelyAdOrPreviewStreamUrl('https://cdn.example.com/floating/intro.mp4'), true);
  assert.equal(isLikelyAdOrPreviewStreamUrl('https://cdn.example.com/download/?fid=abc'), false);
  assert.equal(isLikelyAdOrPreviewStreamUrl('https://cdn.example.com/uploads/feature-1080p.mp4'), false);

  const routes = buildSilentSniffRoutes(
    {
      streams: [
        {
          streamUrl: 'https://cdn.example.net/loop-top.mp4',
          streamType: 'mp4',
          contentLengthBytes: 420_000,
          probeStatus: 'tiny_ad_clip',
        },
        {
          streamUrl: 'https://cdn.example.net/pre-spot/playlist.m3u8',
          streamType: 'hls',
          durationSec: 18,
          adSuspect: true,
        },
        {
          streamUrl: 'https://media.example.net/full/movie.mp4',
          streamType: 'mp4',
          contentLengthBytes: 96 * 1024 * 1024,
          probeStatus: 'verified_real',
        },
        {
          streamUrl: 'https://media.example.net/unknown/alt.m3u8',
          streamType: 'hls',
          probeStatus: 'unknown',
        },
      ],
    },
    'https://javideo.net/watch/123'
  );

  assert.equal(routes.length, 2);
  assert.equal(routes[0].streamUrl, 'https://media.example.net/full/movie.mp4');
  assert.match(routes[0].statusText, /96 MB/);
  assert.equal(routes[1].streamUrl, 'https://media.example.net/unknown/alt.m3u8');
});

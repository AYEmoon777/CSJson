import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampSearchPageSize,
  createAsyncVerifyPool,
  createSemaphore,
  formatLatencyLabel,
  getLatencyTone,
  mergeProbedRouteResult,
  QueueCancelledError,
  rankRoutesBySpeedAndQuality,
  runSilentBatchSniff,
} from './verifyQueue.ts';
import {
  isLikelyAdOrPreviewStreamUrl,
  resolveBestBrowserStreamHeaders,
} from './autoDecrypt.ts';
import {
  clearLearnedSitePlayerMemory,
  verifyPlayableStreamsForDetailPage,
  verifyStreamPlayability,
  type VerifierFetcher,
} from './playbackVerifier.ts';
import { probeStreamLatencySmart } from './clientExtract.ts';
import type { ExtractedSiteProfile, VerifiedStreamRoute } from '../types/cloudstream.ts';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const makeMpegTsSample = () => {
  const buf = new Uint8Array(188 * 2);
  buf[0] = 0x47;
  buf[188] = 0x47;
  return buf;
};

const makeSite = (mainUrl = 'https://bench.example'): ExtractedSiteProfile => ({
  id: 'bench-site',
  enabled: true,
  sourceMode: 'live',
  name: 'BenchSite',
  internalName: 'bench',
  mainUrl,
  description: '',
  language: 'en',
  iconUrl: '',
  searchUrlTemplate: '/search/{query}',
  searchConfig: {
    method: 'GET',
    responseType: 'html',
    listItemSelector: '.card',
    verified: true,
  },
  tvTypes: ['Movie'],
  cmsType: 'custom',
  categories: [],
  selectors: {
    listItem: '.card',
    title: '.title',
    link: 'a',
    poster: 'img',
    posterAttr: 'src',
    badge: '.badge',
    playerIframe: 'iframe',
    episodeItem: '.ep a',
  },
  streamHints: {
    hasM3u8: false,
    hasMp4: false,
    iframeHosts: [],
    playerPattern: 'none',
  },
  sampleItems: [],
  matchedCardCount: 0,
  version: 1,
  status: 1,
  warnings: [],
  extractedAt: new Date().toISOString(),
});

test('clampSearchPageSize clamps bounds to 1..20 safely', () => {
  assert.equal(clampSearchPageSize(0), 1);
  assert.equal(clampSearchPageSize(-10), 1);
  assert.equal(clampSearchPageSize(5), 5);
  assert.equal(clampSearchPageSize('12'), 12);
  assert.equal(clampSearchPageSize(20), 20);
  assert.equal(clampSearchPageSize(50), 20);
  assert.equal(clampSearchPageSize(Number.NaN), 5);
  assert.equal(clampSearchPageSize(null), 5);
});

test('createAsyncVerifyPool enforces concurrency limit, deduplicates keys, and cancels only queued tasks', async () => {
  const pool = createAsyncVerifyPool<string>({ concurrency: 2 });
  let runningNow = 0;
  let maxRunning = 0;
  let taskACalls = 0;

  const makeTask = (id: string, ms: number) => async () => {
    runningNow += 1;
    maxRunning = Math.max(maxRunning, runningNow);
    await sleep(ms);
    runningNow -= 1;
    return `done:${id}`;
  };

  const pA1 = pool.enqueue('a', async () => {
    taskACalls += 1;
    return makeTask('a', 60)();
  });
  // Duplicate enqueue for same key must reuse in-flight promise
  const pA2 = pool.enqueue('a', async () => {
    taskACalls += 1;
    return 'should-not-run';
  });
  assert.equal(pA1, pA2);

  const pB = pool.enqueue('b', makeTask('b', 60));
  const pC = pool.enqueue('c', makeTask('c', 60));
  const pD = pool.enqueue('d', makeTask('d', 60));

  assert.equal(pool.getQueuePosition('a'), 0);
  assert.equal(pool.getQueuePosition('c'), 1);
  assert.equal(pool.getQueuePosition('d'), 2);
  assert.equal(pool.getSnapshot().totalActive, 2);
  assert.equal(pool.getSnapshot().totalQueued, 2);

  const cancelled = pool.cancelQueued();
  assert.equal(cancelled, 2);
  await assert.rejects(pC, QueueCancelledError);
  await assert.rejects(pD, QueueCancelledError);

  const [resA, resB] = await Promise.all([pA1, pB]);
  assert.equal(resA, 'done:a');
  assert.equal(resB, 'done:b');
  assert.equal(taskACalls, 1);
  assert.equal(maxRunning, 2);
  assert.equal(pool.getSnapshot().totalActive, 0);
  assert.equal(pool.getSnapshot().totalQueued, 0);
});

test('createSemaphore restricts heavy fallback permits cleanly', async () => {
  const limit = createSemaphore(1);
  let active = 0;
  let peak = 0;
  await Promise.all(
    [1, 2, 3].map(() =>
      limit(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(20);
        active -= 1;
      })
    )
  );
  assert.equal(peak, 1);
});

test('playbackVerifier deduplicates concurrent script fetches and remembers winning CDN header mode', async () => {
  clearLearnedSitePlayerMemory();
  let scriptFetchCount = 0;
  let playlistReferer403Count = 0;
  let playlistNoRef200Count = 0;
  const tsBytes = makeMpegTsSample();

  const fetcher: VerifierFetcher = async (url, opts) => {
    await sleep(30);
    if (url.endsWith('/player.js')) {
      scriptFetchCount += 1;
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/javascript',
        text: 'fetch("/api/player?id=" + vid)',
      };
    }
    if (url.includes('/video-')) {
      const m3u8Url = 'https://cdn.bench.example/master.m3u8';
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><head><title>Clip</title></head><body><script src="/player.js"></script><script>var source="${m3u8Url}";</script></body></html>`,
      };
    }
    if (url.endsWith('/master.m3u8')) {
      if (opts?.headers?.['Referer']) {
        playlistReferer403Count += 1;
        return {
          finalUrl: url,
          status: 403,
          contentType: 'text/html',
          text: 'forbidden referer',
        };
      }
      playlistNoRef200Count += 1;
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXTINF:600,\nseg0.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url.endsWith('/seg0.ts')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: tsBytes,
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/html', text: 'not found' };
  };

  const site = makeSite('https://site.bench.example');
  // First video learns that cdn.bench.example rejects Referer and succeeds with no-referer
  const first = await verifyPlayableStreamsForDetailPage(
    site,
    'https://site.bench.example/video-1',
    fetcher
  );
  assert.equal(first.verification.status, 'playable');
  assert.ok(playlistReferer403Count >= 1);
  assert.ok(playlistNoRef200Count >= 1);

  // Second video on same CDN skips the wasted 403 Referer round-trip completely!
  const before403 = playlistReferer403Count;
  const second = await verifyPlayableStreamsForDetailPage(
    site,
    'https://site.bench.example/video-2',
    fetcher
  );
  assert.equal(second.verification.status, 'playable');
  assert.equal(playlistReferer403Count, before403);
  assert.equal(scriptFetchCount, 1); // fetched once for video 1 and reused from cache for video 2
});

test('benchmark: parallel verification pool, 404 path race, sniff stream verification, and learned header mode', async () => {
  clearLearnedSitePlayerMemory();
  const tsBytes = makeMpegTsSample();

  // Scenario A: 12 videos clicked concurrently (120ms simulated RTT each)
  const seqStart = performance.now();
  for (let i = 0; i < 12; i++) await sleep(20);
  const seqMs = performance.now() - seqStart;
  const pool = createAsyncVerifyPool<void>({ concurrency: 6 });
  const parStart = performance.now();
  await Promise.all(
    Array.from({ length: 12 }, (_, i) => pool.enqueue(`v${i}`, () => sleep(20)))
  );
  const parMs = performance.now() - parStart;
  assert.ok(seqMs / parMs > 4.0, `Expected >4x speedup from 6-worker pool, got ${(seqMs / parMs).toFixed(2)}x`);

  // Scenario B: 6 sniffed streams verified in parallel vs serial
  const makeSniffFetcher = (): VerifierFetcher => async (url) => {
    await sleep(25);
    if (url.includes('/video-')) {
      return { finalUrl: url, status: 200, contentType: 'text/html', text: '<html><title>Sniff</title></html>' };
    }
    if (url.endsWith('.m3u8')) {
      return { finalUrl: url, status: 200, contentType: 'application/vnd.apple.mpegurl', text: '#EXTM3U\n#EXTINF:180,\nseg.ts\n' };
    }
    return { finalUrl: url, status: 200, contentType: 'video/mp2t', text: '', bytes: tsBytes };
  };
  const sniffStreams = Array.from({ length: 6 }, (_, i) => ({
    streamUrl: `https://cdn.sniff.example/s${i}.m3u8`,
    streamType: 'hls' as const,
    serverLabel: `Sniff-${i + 1}`,
  }));
  const snRes = await verifyPlayableStreamsForDetailPage(
    makeSite('https://sniff.example'),
    'https://sniff.example/video-1',
    makeSniffFetcher(),
    {
      forceBrowserSniff: true,
      onBrowserSniffFallback: async () => ({
        used: true,
        available: true,
        capturedApis: [],
        streams: sniffStreams,
        logs: [],
      }),
    }
  );
  assert.equal(snRes.verification.playableCount, 6);

  // Scenario C: 404 alternate path recovery races concurrently
  const altHits: string[] = [];
  const altFetcher: VerifierFetcher = async (url) => {
    altHits.push(url);
    await sleep(25);
    if (url.endsWith('/v/club-176')) {
      return { finalUrl: url, status: 404, contentType: 'text/html', text: 'not found' };
    }
    if (url.endsWith('/club-176')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><title>CLUB-176</title><body><script>var s="https://cdn.alt.example/p.m3u8";</script>${'x'.repeat(600)}</body></html>`,
      };
    }
    if (url.endsWith('p.m3u8')) {
      return { finalUrl: url, status: 200, contentType: 'application/vnd.apple.mpegurl', text: '#EXTM3U\n#EXTINF:600,\nseg.ts\n' };
    }
    return { finalUrl: url, status: 200, contentType: 'video/mp2t', text: '', bytes: tsBytes };
  };
  const altRes = await verifyPlayableStreamsForDetailPage(
    makeSite('https://alt.example'),
    'https://alt.example/v/club-176',
    altFetcher
  );
  assert.equal(altRes.verification.status, 'playable');
  assert.ok(altHits.some((u) => u.endsWith('/club-176')));
});

test('filters live-cam ad CDNs (saawsedge), normalizes CDN self-referer, flags rolling live windows, and ranks by speed', async () => {
  // 1. Live-cam / banner-ad HLS CDN detection
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://edge-hls.saawsedge.com/hls/208379894/master/208379894_480p.m3u8'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://c.surrit.com/3953ecdd-dc41-40e7-be03-000000000000/playlist.m3u8'),
    false
  );

  // 2. Self-referer normalization (c.surrit.com -> https://missav.ws/)
  const hdrs = resolveBestBrowserStreamHeaders(
    {
      url: 'https://c.surrit.com/49723cd8-a273-4312-b2d0-7685a3e616a7/360p/video.m3u8',
      referer: 'https://c.surrit.com/49723cd8-a273-4312-b2d0-7685a3e616a7/playlist.m3u8',
      origin: 'https://c.surrit.com',
    },
    'https://missav.ws/en/dldss-605',
    'TestUA/1.0'
  );
  assert.equal(hdrs.referer, 'https://missav.ws/');
  assert.equal(hdrs.origin, 'https://missav.ws');
  assert.equal(hdrs.userAgent, 'TestUA/1.0');

  // 3. Rolling live-window playlist detection (missing #EXT-X-ENDLIST, short duration)
  const tsBytes = makeMpegTsSample();
  const liveRes = await verifyStreamPlayability(
    {
      serverLabel: 'CamAd',
      streamUrl: 'https://unknown-cdn.example/stream.m3u8',
      streamType: 'hls',
      decryptionChain: ['test'],
      headers: {},
      source: 'browser-sniff',
    },
    async (url) => {
      if (url.endsWith('.m3u8')) {
        return {
          finalUrl: url,
          status: 200,
          contentType: 'application/vnd.apple.mpegurl',
          text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg1.ts\n#EXTINF:6,\nseg2.ts\n#EXTINF:6,\nseg3.ts\n',
        };
      }
      return { finalUrl: url, status: 200, contentType: 'video/mp2t', text: '', bytes: tsBytes };
    }
  );
  assert.equal(liveRes.isLiveStream, true);
  assert.equal(liveRes.isAdSuspect, true);
  assert.ok(typeof liveRes.responseLatencyMs === 'number' && liveRes.responseLatencyMs >= 1);

  // 4. Latency/quality ranking puts fastest non-ad non-live VOD route first
  const ranked = rankRoutesBySpeedAndQuality([
    { streamUrl: 'a', streamType: 'hls', playable: true, isLiveStream: true, responseLatencyMs: 50 },
    { streamUrl: 'b', streamType: 'hls', playable: true, responseLatencyMs: 920 },
    { streamUrl: 'c', streamType: 'hls', playable: true, responseLatencyMs: 210 },
    { streamUrl: 'd', streamType: 'hls', playable: false, responseLatencyMs: 10 },
  ]);
  assert.deepEqual(
    ranked.map((r) => r.streamUrl),
    ['c', 'b', 'a', 'd']
  );
  assert.equal(formatLatencyLabel(420), '420ms');
  assert.equal(formatLatencyLabel(1450), '1.45s');
  assert.equal(getLatencyTone(300), 'fast');
  assert.equal(getLatencyTone(1200), 'medium');
  assert.equal(getLatencyTone(3000), 'slow');
});

test('mergeProbedRouteResult preserves browser-sniff capture on probe 403/transport block but still drops ads and 404s', () => {
  const baseBrowserRoute: VerifiedStreamRoute = {
    serverLabel: '浏览器抓流 1',
    streamUrl: 'https://c.surrit.com/313c64a3/playlist.m3u8',
    streamType: 'hls',
    decryptionChain: ['内置浏览器实时抓流'],
    capturedHeaders: { referer: 'https://missav.ws/en/nact-226', origin: 'https://missav.ws' },
    playable: true,
    statusText: '内置浏览器捕获（正在校验可播性与延迟...）',
    source: 'browser-sniff',
  };

  // HTTP 403 block on a real browser-sniff route must NOT downgrade to hard FAIL or wipe Referer
  const blocked403 = mergeProbedRouteResult(baseBrowserRoute, {
    ...baseBrowserRoute,
    capturedHeaders: { referer: 'https://missav.ws/' },
    playable: false,
    playlistStatus: 403,
    responseLatencyMs: 1370,
    errorReason: 'HTTP 403',
    statusText: '播放列表被 CDN 防盗链或 Cloudflare 拦截 (HTTP 403)',
  });
  assert.equal(blocked403.playable, true);
  assert.equal(blocked403.capturedHeaders.referer, 'https://missav.ws/en/nact-226');
  assert.equal(blocked403.errorReason, undefined);
  assert.equal(blocked403.responseLatencyMs, 1370);
  assert.match(blocked403.statusText || '', /HTTP 403/);

  // Confirmed 404 expired URL MUST still fail
  const dead404 = mergeProbedRouteResult(baseBrowserRoute, {
    ...baseBrowserRoute,
    playable: false,
    playlistStatus: 404,
    statusText: '播放列表请求失败 (HTTP 404)',
  });
  assert.equal(dead404.playable, false);

  // Confirmed live-cam ad MUST still be flagged as ad/live
  const adRoute = mergeProbedRouteResult(baseBrowserRoute, {
    ...baseBrowserRoute,
    playable: true,
    isLiveStream: true,
    isAdSuspect: true,
    statusText: '疑似直播广告窗',
  });
  assert.equal(adRoute.isLiveStream, true);
  assert.equal(adRoute.isAdSuspect, true);

  // Non-browser-sniff (http-decrypt) route MUST still fail on 403
  const httpRoute = { ...baseBrowserRoute, source: 'http-decrypt' as const };
  const httpBlocked = mergeProbedRouteResult(httpRoute, {
    ...httpRoute,
    playable: false,
    playlistStatus: 403,
    statusText: 'HTTP 403',
  });
  assert.equal(httpBlocked.playable, false);
});

test('probeStreamLatencySmart uses CapacitorHttp on native Android with Referer/Origin/User-Agent and base64 TS decoding', async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const seenCalls: Array<{ url: string; headers?: Record<string, string>; responseType?: string }> = [];
  const tsBytes = makeMpegTsSample();
  const tsBase64 = Buffer.from(tsBytes).toString('base64');

  (globalThis as { window?: unknown }).window = {
    location: { origin: 'http://localhost' },
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          get: async (opts: { url: string; headers?: Record<string, string>; responseType?: string }) => {
            seenCalls.push({ url: opts.url, headers: opts.headers, responseType: opts.responseType });
            if (opts.url.endsWith('.m3u8')) {
              return {
                url: opts.url,
                status: 200,
                headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
                data: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:60,\nseg0.ts\n#EXTINF:60,\nseg1.ts\n#EXT-X-ENDLIST\n',
              };
            }
            return {
              url: opts.url,
              status: 200,
              headers: { 'Content-Type': 'video/mp2t' },
              data: tsBase64,
            };
          },
        },
      },
    },
  };

  try {
    const route: VerifiedStreamRoute = {
      serverLabel: '浏览器抓流 1',
      streamUrl: 'https://c.surrit.com/313c64a3/playlist.m3u8',
      streamType: 'hls',
      decryptionChain: ['内置浏览器实时抓流'],
      capturedHeaders: {
        referer: 'https://missav.ws/en/nact-226',
        origin: 'https://missav.ws',
        userAgent: 'TestMobileUA/131.0',
      },
      playable: true,
      statusText: '内置浏览器捕获',
      source: 'browser-sniff',
    };
    const probed = await probeStreamLatencySmart(route);
    assert.equal(probed.playable, true);
    assert.equal(probed.isAdSuspect, false);
    assert.equal(probed.isLiveStream, undefined);
    assert.equal(probed.playlistStatus, 200);
    assert.ok(seenCalls.length >= 2);
    assert.equal(seenCalls[0].headers?.['Referer'], 'https://missav.ws/en/nact-226');
    assert.equal(seenCalls[0].headers?.['Origin'], 'https://missav.ws');
    assert.equal(seenCalls[0].headers?.['User-Agent'], 'TestMobileUA/131.0');
    assert.equal(seenCalls[1].responseType, 'arraybuffer');
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('runSilentBatchSniff caps concurrency at 2, halts on challengeDetected, and honors abort', async () => {
  let active = 0;
  let peakActive = 0;
  const seenDone: Array<[number, number]> = [];

  const summary = await runSilentBatchSniff(
    ['v1', 'v2', 'v3', 'v4', 'v5'],
    async (id) => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await sleep(25);
      active -= 1;
      return { id, challenge: false };
    },
    {
      concurrency: 2,
      onItemDone: (_item, _res, done, total) => seenDone.push([done, total]),
    }
  );
  assert.equal(peakActive, 2);
  assert.equal(summary.results.length, 5);
  assert.equal(summary.challengeHit, false);
  assert.equal(summary.aborted, false);
  assert.deepEqual(seenDone[seenDone.length - 1], [5, 5]);

  // Challenge circuit breaker stops remaining items early
  const startedCf: string[] = [];
  const cfSummary = await runSilentBatchSniff(
    ['c1', 'c2', 'c3', 'c4', 'c5'],
    async (id) => {
      startedCf.push(id);
      await sleep(15);
      return { id, challenge: id === 'c1' };
    },
    {
      concurrency: 1,
      isChallengeHit: (r) => r.challenge,
    }
  );
  assert.equal(cfSummary.challengeHit, true);
  assert.equal(cfSummary.challengeItem, 'c1');
  assert.deepEqual(startedCf, ['c1']);

  // Abort stops dispatching subsequent items
  let cancel = false;
  const startedAbort: string[] = [];
  const abortSummary = await runSilentBatchSniff(
    ['a1', 'a2', 'a3'],
    async (id) => {
      startedAbort.push(id);
      await sleep(15);
      cancel = true;
      return { id };
    },
    {
      concurrency: 1,
      shouldAbort: () => cancel,
    }
  );
  assert.equal(abortSummary.aborted, true);
  assert.deepEqual(startedAbort, ['a1']);
});

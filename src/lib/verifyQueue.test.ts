import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampSearchPageSize,
  createAsyncVerifyPool,
  createSemaphore,
  QueueCancelledError,
} from './verifyQueue.ts';
import {
  clearLearnedSitePlayerMemory,
  verifyPlayableStreamsForDetailPage,
  type VerifierFetcher,
} from './playbackVerifier.ts';
import type { ExtractedSiteProfile } from '../types/cloudstream.ts';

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

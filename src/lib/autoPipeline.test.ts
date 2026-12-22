import test from 'node:test';
import assert from 'node:assert/strict';
import type { ExtractedSiteProfile, SiteMemoryRecord } from '../types/cloudstream';
import { runFullSiteAutoPipeline, type AutoPipelineDeps } from './autoPipeline';
import { buildMemoryRecordFromSite } from './siteMemory';

function mockProfile(overrides?: Partial<ExtractedSiteProfile>): ExtractedSiteProfile {
  return {
    id: 'site_auto_1',
    enabled: true,
    sourceMode: 'live',
    name: 'AutoDemo',
    internalName: 'AutoDemo',
    mainUrl: 'https://autodemo.example.com',
    description: 'Demo',
    language: 'zh',
    iconUrl: '',
    tvTypes: ['Movie'],
    cmsType: 'MacCMS',
    searchUrlTemplate: '/vodsearch/-------------.html?wd={query}',
    selectors: {
      listItem: '.vod-item',
      title: 'h3',
      link: 'a[href]',
      poster: 'img',
      posterAttr: 'data-src',
      badge: '.note',
      episodeItem: '.ep a',
      playerIframe: 'iframe[src]',
    },
    categories: [{ name: '电影', path: '/vodtype/1.html', tvType: 'Movie' }],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
    sampleItems: [
      {
        title: 'ABC-123 测试影片',
        url: 'https://autodemo.example.com/voddetail/101.html',
        posterUrl: '',
        badge: 'HD',
      },
    ],
    matchedCardCount: 8,
    version: 1,
    status: 1,
    warnings: [],
    extractedAt: '2026-12-22T00:00:00.000Z',
    ...overrides,
  };
}

test('runFullSiteAutoPipeline completes full 5-stage happy path and auto-memorizes winning recipe', async () => {
  const site = mockProfile();
  let memorized: SiteMemoryRecord | null = null;

  const deps: AutoPipelineDeps = {
    extractUrls: async () => ({ sites: [site], errors: [] }),
    extractHtml: () => site,
    sniffSearch: async () => ({
      query: 'ABC-123',
      queryAutoPicked: true,
      sniffedCount: 4,
      testedCount: 2,
      verifiedCount: 1,
      bestAttempt: {
        template: '/api.php/provide/vod/?ac=detail&wd={query}',
        method: 'GET',
        paramName: 'wd',
        kind: 'json',
        source: 'cms-preset',
        label: 'MacCMS JSON API',
        status: 'verified',
        directMatchCount: 2,
        totalCount: 2,
        responseType: 'json',
        sampleItems: [
          {
            title: 'ABC-123 测试影片',
            url: 'https://autodemo.example.com/voddetail/101.html',
            posterUrl: '',
            badge: 'HD',
          },
        ],
        discoveredConfig: {
          method: 'GET',
          paramName: 'wd',
          responseType: 'json',
          verified: true,
          verifiedQuery: 'ABC-123',
          verifiedCount: 2,
        },
        durationMs: 120,
      },
      attempts: [],
      trace: [],
    }),
    testSearch: async () => ({
      query: 'ABC-123',
      items: [],
      usedTemplate: '',
      usedMethod: 'GET',
      responseType: 'html',
      directMatchCount: 0,
      trace: [],
    }),
    verifyPlayback: async () => ({
      verification: {
        verifiedAt: '2026-12-22T01:00:00.000Z',
        status: 'playable',
        testedTitle: 'ABC-123 测试影片',
        testedDetailUrl: 'https://autodemo.example.com/voddetail/101.html',
        playableCount: 1,
        totalRoutesTested: 1,
        bestStreamUrl: 'https://cdn.example.com/video/index.m3u8',
        bestStreamType: 'hls',
        decryptionMethods: ['maccms-player-aaaa'],
        usedBrowserSniff: false,
        summaryText: 'HLS 分片检验通过',
        routes: [
          {
            serverLabel: '默认线路',
            streamUrl: 'https://cdn.example.com/video/index.m3u8',
            streamType: 'hls',
            decryptionChain: ['maccms-player-aaaa'],
            capturedHeaders: {},
            playable: true,
            statusText: '可播',
            source: 'http-decrypt',
          },
        ],
      },
      logs: ['解密成功'],
    }),
  };

  const result = await runFullSiteAutoPipeline({
    targetUrl: 'https://autodemo.example.com',
    memoryRecords: [],
    onMemorize: (_s, rec) => {
      memorized = rec;
    },
    deps,
  });

  assert.equal(result.status, 'success');
  assert.equal(result.steps.find((s) => s.id === 'extract')?.status, 'success');
  assert.equal(result.steps.find((s) => s.id === 'search')?.status, 'success');
  assert.equal(result.steps.find((s) => s.id === 'decrypt')?.status, 'success');
  assert.equal(result.steps.find((s) => s.id === 'memorize')?.status, 'success');
  assert.ok(memorized);
  assert.equal((memorized as SiteMemoryRecord).domain, 'autodemo.example.com');
  assert.equal(
    (memorized as SiteMemoryRecord).searchUrlTemplate,
    '/api.php/provide/vod/?ac=detail&wd={query}'
  );
});

test('runFullSiteAutoPipeline pauses cleanly with needs_human on Cloudflare challenge and resumes with browser HTML', async () => {
  const site = mockProfile();
  let extractCalled = 0;

  const deps: AutoPipelineDeps = {
    extractUrls: async () => {
      extractCalled++;
      return {
        sites: [],
        errors: [
          {
            url: 'https://autodemo.example.com',
            error: '检测到反爬人机验证 (HTTP 403)，请点击“内置浏览器抓源码”',
          },
        ],
      };
    },
    extractHtml: () => site,
    sniffSearch: async () => ({
      query: 'ABC-123',
      queryAutoPicked: true,
      sniffedCount: 1,
      testedCount: 1,
      verifiedCount: 1,
      bestAttempt: {
        template: '/?s={query}',
        method: 'GET',
        kind: 'html',
        source: 'html-form',
        label: 'Form',
        status: 'verified',
        directMatchCount: 1,
        totalCount: 1,
        responseType: 'html',
        sampleItems: site.sampleItems,
        discoveredConfig: { method: 'GET', responseType: 'html', verified: true },
        durationMs: 50,
      },
      attempts: [],
      trace: [],
    }),
    testSearch: async () => ({
      query: 'ABC-123',
      items: site.sampleItems,
      usedTemplate: '/?s={query}',
      usedMethod: 'GET',
      responseType: 'html',
      directMatchCount: 1,
      trace: [],
    }),
    verifyPlayback: async () => ({
      verification: {
        verifiedAt: '2026-12-22T01:00:00.000Z',
        status: 'playable',
        playableCount: 1,
        totalRoutesTested: 1,
        bestStreamUrl: 'https://cdn.example.com/ok.m3u8',
        bestStreamType: 'hls',
        decryptionMethods: ['direct'],
        summaryText: '可播',
        routes: [],
      },
      logs: [],
    }),
  };

  const paused = await runFullSiteAutoPipeline({
    targetUrl: 'https://autodemo.example.com',
    memoryRecords: [],
    deps,
  });

  assert.equal(paused.status, 'needs_human');
  assert.equal(paused.humanAction?.kind, 'verify_site');
  assert.equal(extractCalled, 1);

  // Resume with HTML captured from built-in browser after user tapped Cloudflare checkbox
  const resumed = await runFullSiteAutoPipeline({
    targetUrl: 'https://autodemo.example.com',
    memoryRecords: [],
    humanCapturedHtml: '<html><body><div class="vod-item">verified html content padded to exceed length threshold 1234567890</div></body></html>',
    deps,
  });

  assert.equal(resumed.status, 'success');
  assert.equal(extractCalled, 1); // Did not re-hit blocked network endpoint
});

test('runFullSiteAutoPipeline uses remembered search recipe fast-path when site memory hits', async () => {
  const verifiedSite = mockProfile({
    searchUrlTemplate: '/?s={query}',
    searchConfig: { method: 'GET', paramName: 's', responseType: 'html', verified: true },
    playbackVerification: {
      verifiedAt: '2026-12-22T00:30:00.000Z',
      status: 'playable',
      playableCount: 1,
      totalRoutesTested: 1,
      bestStreamType: 'hls',
      decryptionMethods: ['direct'],
      summaryText: '可播',
      routes: [],
    },
  });
  const memoryRec = buildMemoryRecordFromSite(verifiedSite)!;

  let sniffCalled = 0;
  let fastTestCalled = 0;

  const deps: AutoPipelineDeps = {
    extractUrls: async () => ({
      sites: [mockProfile({ searchConfig: undefined, searchUrlTemplate: '' })],
      errors: [],
    }),
    extractHtml: () => verifiedSite,
    sniffSearch: async () => {
      sniffCalled++;
      throw new Error('Should not run full sniff when remembered recipe fast-path succeeds');
    },
    testSearch: async () => {
      fastTestCalled++;
      return {
        query: 'ABC-123',
        items: verifiedSite.sampleItems,
        usedTemplate: '/?s={query}',
        usedMethod: 'GET',
        responseType: 'html',
        directMatchCount: 1,
        trace: [],
      };
    },
    verifyPlayback: async () => ({
      verification: {
        verifiedAt: '2026-12-22T01:00:00.000Z',
        status: 'playable',
        playableCount: 1,
        totalRoutesTested: 1,
        bestStreamType: 'hls',
        decryptionMethods: ['direct'],
        summaryText: '可播',
        routes: [],
      },
      logs: [],
    }),
  };

  const res = await runFullSiteAutoPipeline({
    targetUrl: 'https://autodemo.example.com',
    memoryRecords: [memoryRec],
    deps,
  });

  assert.equal(res.status, 'success');
  assert.equal(res.matchedMemory?.matchType, 'exact');
  assert.equal(fastTestCalled, 1);
  assert.equal(sniffCalled, 0);
  assert.equal(res.memorizedRecord?.successCount, 2);
});

test('runFullSiteAutoPipeline recovers automatically from TLS packet header error via silent WebView HTML, or pauses cleanly with browser takeover', async () => {
  const site = mockProfile();

  // Case 1: silent WebView HTML succeeds -> pipeline finishes end-to-end with zero clicks
  const autoRecovered = await runFullSiteAutoPipeline({
    targetUrl: 'https://javgg.net',
    memoryRecords: [],
    deps: {
      extractUrls: async () => ({
        sites: [],
        errors: [{ url: 'https://javgg.net', error: 'Unable to parse TLS packet header' }],
      }),
      fetchNativeHtml: async () => ({
        ok: true,
        url: 'https://javgg.net/',
        status: 200,
        html: '<html><body><article>loaded via Blink WebView TLS stack with enough length 12345678901234567890</article></body></html>',
      }),
      extractHtml: () => site,
      sniffSearch: async () => ({
        query: 'ABC-123',
        queryAutoPicked: true,
        sniffedCount: 1,
        testedCount: 1,
        verifiedCount: 1,
        bestAttempt: {
          template: '/?s={query}',
          method: 'GET',
          kind: 'html',
          source: 'html-form',
          label: 'WP',
          status: 'verified',
          directMatchCount: 1,
          totalCount: 1,
          responseType: 'html',
          sampleItems: site.sampleItems,
          discoveredConfig: { method: 'GET', responseType: 'html', verified: true },
          durationMs: 40,
        },
        attempts: [],
        trace: [],
      }),
      testSearch: async () => ({
        query: 'ABC-123',
        items: site.sampleItems,
        usedTemplate: '/?s={query}',
        usedMethod: 'GET',
        responseType: 'html',
        directMatchCount: 1,
        trace: [],
      }),
      verifyPlayback: async () => ({
        verification: {
          verifiedAt: '2026-12-22T01:00:00.000Z',
          status: 'playable',
          playableCount: 1,
          totalRoutesTested: 1,
          bestStreamType: 'hls',
          decryptionMethods: ['direct'],
          summaryText: '可播',
          routes: [],
        },
        logs: [],
      }),
    },
  });
  assert.equal(autoRecovered.status, 'success');

  // Case 2: silent WebView unavailable -> escalates to needs_human instead of dead-ending
  const escalated = await runFullSiteAutoPipeline({
    targetUrl: 'https://javgg.net',
    memoryRecords: [],
    deps: {
      extractUrls: async () => ({
        sites: [],
        errors: [{ url: 'https://javgg.net', error: 'Unable to parse TLS packet header' }],
      }),
      fetchNativeHtml: async () => null,
      extractHtml: () => site,
      sniffSearch: async () => {
        throw new Error('should not reach search');
      },
      testSearch: async () => {
        throw new Error('should not reach search');
      },
      verifyPlayback: async () => {
        throw new Error('should not reach decrypt');
      },
    },
  });
  assert.equal(escalated.status, 'needs_human');
  assert.equal(escalated.humanAction?.kind, 'verify_site');
  assert.ok(escalated.humanAction?.title.includes('TLS'));
});


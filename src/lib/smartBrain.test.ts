import test from 'node:test';
import assert from 'node:assert/strict';
import type { ExtractedSiteProfile } from '../types/cloudstream';
import { buildMemoryRecordFromSite } from './siteMemory';
import {
  applyTransferLearningRecipe,
  buildWebViewSearchCandidates,
  clearHostTransportPolicies,
  extractSiteDna,
  findSimilarSiteMemory,
  getHostTransportPolicy,
  recordHostHttpFailure,
  recordHostHttpSuccess,
} from './smartBrain';
import { runFullSiteAutoPipeline } from './autoPipeline';

function makeSite(overrides?: Partial<ExtractedSiteProfile>): ExtractedSiteProfile {
  return {
    id: 's_1',
    enabled: true,
    sourceMode: 'live',
    name: 'Donor Site',
    internalName: 'DonorSite',
    mainUrl: 'https://donor-site.net',
    description: '',
    language: 'ja',
    iconUrl: '',
    tvTypes: ['Movie'],
    cmsType: 'WordPress/DooPlay',
    searchUrlTemplate: '/?s={query}',
    selectors: {
      listItem: 'article.item',
      title: 'h3 a',
      link: 'a[href]',
      poster: 'img',
      posterAttr: 'data-src',
      badge: '.quality',
      episodeItem: '.ep a',
      playerIframe: 'iframe.metaframe',
    },
    categories: [{ name: 'Latest', path: '/latest/', tvType: 'Movie' }],
    streamHints: {
      hasM3u8: true,
      hasMp4: false,
      iframeHosts: ['f4scdn.com'],
      playerPattern: 'POST /ajax/player (dooplay)',
    },
    sampleItems: [
      {
        title: 'SSIS-100 Sample',
        url: 'https://donor-site.net/video/ssis-100/',
        posterUrl: '',
        badge: 'HD',
      },
    ],
    matchedCardCount: 10,
    version: 1,
    status: 1,
    warnings: [],
    extractedAt: '2026-12-22T00:00:00.000Z',
    searchConfig: {
      method: 'GET',
      paramName: 's',
      responseType: 'html',
      verified: true,
    },
    dynamicPlayer: {
      endpoint: '/ajax/player',
      method: 'POST',
      encryption: 'base64-xor',
    },
    playbackVerification: {
      verifiedAt: '2026-12-22T01:00:00.000Z',
      status: 'playable',
      playableCount: 1,
      totalRoutesTested: 1,
      bestStreamType: 'hls',
      decryptionMethods: ['POST /ajax/player', 'dean-edwards-packer'],
      summaryText: '可播',
      routes: [],
    },
    ...overrides,
  };
}

test('Host transport circuit breaker flips to webview-first on HTTP failure and resets on success', () => {
  clearHostTransportPolicies();
  assert.equal(getHostTransportPolicy('https://javgg.net/watch/1').policy, 'http-race');
  recordHostHttpFailure('https://javgg.net/', 'Unable to parse TLS packet header');
  const tripped = getHostTransportPolicy('https://www.javgg.net/search');
  assert.equal(tripped.policy, 'webview-first');
  assert.ok(tripped.reason?.includes('TLS'));

  recordHostHttpSuccess('https://javgg.net');
  assert.equal(getHostTransportPolicy('https://javgg.net').policy, 'http-race');
});

test('Cross-site transfer learning matches structurally similar unseen domain and transfers winning recipe safely', () => {
  const donorMem = buildMemoryRecordFromSite(makeSite())!;
  const unseenSite = makeSite({
    id: 's_new',
    name: 'Brand New Site',
    internalName: 'BrandNewSite',
    mainUrl: 'https://totally-new-jav.org',
    searchUrlTemplate: '',
    searchConfig: undefined,
    dynamicPlayer: undefined,
    playbackVerification: undefined,
  });

  const dna = extractSiteDna(unseenSite);
  assert.equal(dna.cmsFamily, 'wordpress');

  const match = findSimilarSiteMemory([donorMem], unseenSite);
  assert.ok(match);
  assert.ok(match.score >= 60);
  assert.equal(match.record.domain, 'donor-site.net');

  const upgraded = applyTransferLearningRecipe(unseenSite, match);
  assert.equal(upgraded.mainUrl, 'https://totally-new-jav.org');
  assert.equal(upgraded.name, 'Brand New Site');
  assert.equal(upgraded.dynamicPlayer?.endpoint, '/ajax/player');
  assert.equal(upgraded.searchUrlTemplate, '/?s={query}');
  assert.equal(upgraded.searchConfig?.verified, false);
});

test('buildWebViewSearchCandidates builds prioritized absolute search URLs', () => {
  const site = makeSite({ mainUrl: 'https://javgg.net', searchUrlTemplate: '/?s={query}' });
  const cands = buildWebViewSearchCandidates(site, 'DLDSS 123');
  assert.ok(cands.length >= 2);
  assert.equal(cands[0].url, 'https://javgg.net/?s=DLDSS%20123');
});

test('Parallel speculative racing lets fast WebView win immediately without waiting for slow HTTP timeout', async () => {
  clearHostTransportPolicies();
  const site = makeSite({
    mainUrl: 'https://race-fast.example.com',
    playbackVerification: undefined,
  });

  let verifyForceSniffFlag: boolean | undefined;
  const started = Date.now();

  const res = await runFullSiteAutoPipeline({
    targetUrl: 'https://race-fast.example.com',
    memoryRecords: [],
    mode: 'turbo-single',
    deps: {
      // Simulate slow HTTP that would have stalled for 1.5s
      extractUrls: async () => {
        await new Promise((r) => setTimeout(r, 1500));
        return {
          sites: [],
          errors: [{ url: 'https://race-fast.example.com', error: 'Unable to parse TLS packet header' }],
        };
      },
      // Simulate fast Chromium WebView returning valid DOM in 25ms
      fetchNativeHtml: async (u) => {
        await new Promise((r) => setTimeout(r, 25));
        return {
          ok: true,
          url: u,
          status: 200,
          html: '<html><body><article class="item"><a href="/video/ssis-100/"><h3>SSIS-100 Sample</h3><img data-src="https://img.example.com/1.jpg" /></a></article></body></html>',
        };
      },
      extractHtml: () => site,
      sniffSearch: async () => ({
        query: 'SSIS-100',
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
          durationMs: 20,
        },
        attempts: [],
        trace: [],
      }),
      testSearch: async () => ({
        query: 'SSIS-100',
        items: site.sampleItems,
        usedTemplate: '/?s={query}',
        usedMethod: 'GET',
        responseType: 'html',
        directMatchCount: 1,
        trace: [],
      }),
      verifyPlayback: async (_s, p) => {
        verifyForceSniffFlag = p.forceBrowserSniff;
        return {
          verification: {
            verifiedAt: '2026-12-22T01:00:00.000Z',
            status: 'playable',
            playableCount: 1,
            totalRoutesTested: 1,
            bestStreamType: 'hls',
            decryptionMethods: ['browser-network-sniff'],
            usedBrowserSniff: true,
            summaryText: 'WebView 实时抓流可播',
            routes: [],
          },
          logs: [],
        };
      },
    },
  });

  const elapsed = Date.now() - started;
  assert.equal(res.status, 'success');
  assert.ok(elapsed < 1000, `Expected fast WebView race win (<1000ms), got ${elapsed}ms`);
  assert.equal(res.brainProfile?.winningChannel, 'Chromium WebView 竞速胜出');
  assert.equal(verifyForceSniffFlag !== undefined, true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import type { ExtractedSiteProfile } from '../types/cloudstream';
import {
  applyMemoryRecipeToSite,
  buildMemoryRecordFromSite,
  exportSiteMemoryBundle,
  findMatchingSiteMemory,
  hydrateSiteProfileFromMemory,
  isSitePlayableVerified,
  isSitePlaybackTrailerOnly,
  isSiteSearchVerified,
  mergeSiteMemoryRecords,
  normalizeSiteHost,
  parseAndValidateMemoryImport,
  removeSiteMemoryRecord,
  searchSiteMemoryRecords,
  syncSiteSearchStatusToMemory,
  upsertSiteMemoryRecord,
} from './siteMemory';

function createMockSite(overrides?: Partial<ExtractedSiteProfile>): ExtractedSiteProfile {
  return {
    id: 'site_1',
    enabled: true,
    sourceMode: 'live',
    name: 'JavGG Demo',
    internalName: 'JavGGDemo',
    mainUrl: 'https://www.javgg.net',
    description: 'Demo video site',
    language: 'ja',
    iconUrl: 'https://www.javgg.net/favicon.ico',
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
      playerIframe: 'iframe[src]',
    },
    categories: [{ name: 'Latest', path: '/jav/', tvType: 'Movie' }],
    streamHints: {
      hasM3u8: true,
      hasMp4: false,
      iframeHosts: ['f4scdn.com'],
      playerPattern: 'POST /ajax/player',
    },
    sampleItems: [
      {
        title: 'MILD-963 Sample',
        url: 'https://www.javgg.net/jav/mild-963/',
        posterUrl: '',
        badge: 'HD',
      },
    ],
    matchedCardCount: 12,
    version: 1,
    status: 1,
    warnings: [],
    extractedAt: '2026-12-22T00:00:00.000Z',
    extractionStrategy: '纯 HTTP 优先提取',
    searchConfig: {
      method: 'GET',
      paramName: 's',
      responseType: 'html',
      verified: true,
      verifiedQuery: 'MILD-963',
      verifiedCount: 3,
      autoCookie: 'cf_clearance=ephemeral123; session_gate=keep_me; __cf_bm=dropme',
    },
    playbackVerification: {
      verifiedAt: '2026-12-22T01:00:00.000Z',
      status: 'playable',
      testedTitle: 'MILD-963 Sample',
      testedDetailUrl: 'https://www.javgg.net/jav/mild-963/',
      playableCount: 2,
      totalRoutesTested: 2,
      bestStreamUrl: 'https://cdn.example.com/hls/master.m3u8',
      bestStreamType: 'hls',
      bestHeaders: { referer: 'https://f4scdn.com/e/abc' },
      decryptionMethods: ['POST /ajax/player', 'dean-edwards-packer'],
      usedBrowserSniff: false,
      summaryText: '实测可播 · HLS 720p',
      routes: [
        {
          serverLabel: '线路 1',
          streamUrl: 'https://cdn.example.com/hls/master.m3u8',
          streamType: 'hls',
          decryptionChain: ['POST /ajax/player', 'dean-edwards-packer'],
          capturedHeaders: { referer: 'https://f4scdn.com/e/abc' },
          playable: true,
          requiresReferer: true,
          statusText: '可播',
          source: 'http-decrypt',
        },
      ],
      suggestedSitePatch: {
        dynamicPlayer: {
          endpoint: '/ajax/player',
          method: 'POST',
          encryption: 'base64-xor',
        },
        autoCookie: 'cf_clearance=must_strip; lang=ja',
      },
    },
    ...overrides,
  };
}

test('normalizeSiteHost extracts domain and registrable root domain cleanly', () => {
  const a = normalizeSiteHost('https://www.sub.example.com/watch/123');
  assert.ok(a);
  assert.equal(a.domain, 'sub.example.com');
  assert.equal(a.rootDomain, 'example.com');

  const b = normalizeSiteHost('https://m.video.co.jp/');
  assert.ok(b);
  assert.equal(b.rootDomain, 'video.co.jp');

  assert.equal(normalizeSiteHost('javascript:alert(1)'), null);
});

test('buildMemoryRecordFromSite strips ephemeral anti-bot cookies and absorbs suggestedSitePatch', () => {
  const site = createMockSite();
  const record = buildMemoryRecordFromSite(site);
  assert.ok(record);
  assert.equal(record.domain, 'javgg.net');
  assert.equal(record.dynamicPlayer?.endpoint, '/ajax/player');
  assert.equal(record.dynamicPlayer?.encryption, 'base64-xor');
  assert.equal(record.requiresReferer, true);
  assert.equal(record.successCount, 1);
  // Ephemeral cf_clearance / __cf_bm must never persist in memory library
  assert.ok(!record.searchConfig?.autoCookie?.includes('cf_clearance'));
  assert.ok(!record.searchConfig?.autoCookie?.includes('__cf_bm'));
  assert.ok(record.searchConfig?.autoCookie?.includes('lang=ja'));
  assert.ok(record.solutionSummary.includes('/ajax/player'));
});

test('buildMemoryRecordFromSite ignores sites without playable verification', () => {
  const unverified = createMockSite({
    playbackVerification: {
      verifiedAt: '2026-12-22T01:00:00.000Z',
      status: 'failed',
      playableCount: 0,
      totalRoutesTested: 1,
      decryptionMethods: [],
      summaryText: '失败',
      routes: [],
    },
  });
  assert.equal(buildMemoryRecordFromSite(unverified), null);
});

test('upsertSiteMemoryRecord increments successCount and preserves other sites', () => {
  const site1 = createMockSite();
  const site2 = createMockSite({
    id: 'site_2',
    name: 'JavFC2',
    mainUrl: 'https://javfc2.xyz',
    cmsType: 'Custom',
  });

  let state = upsertSiteMemoryRecord([], site1).records;
  state = upsertSiteMemoryRecord(state, site2).records;
  assert.equal(state.length, 2);

  const updated = upsertSiteMemoryRecord(state, site1);
  assert.equal(updated.records.length, 2);
  assert.equal(updated.saved?.successCount, 2);

  const afterRemove = removeSiteMemoryRecord(updated.records, updated.saved!.id);
  assert.equal(afterRemove.length, 1);
  assert.equal(afterRemove[0].domain, 'javfc2.xyz');
});

test('findMatchingSiteMemory matches exact host first then registrable root domain', () => {
  const rec = buildMemoryRecordFromSite(createMockSite())!;
  const exact = findMatchingSiteMemory([rec], 'https://javgg.net/watch/abc');
  assert.equal(exact?.matchType, 'exact');

  const root = findMatchingSiteMemory([rec], 'https://m.javgg.net/watch/abc');
  assert.equal(root?.matchType, 'root-domain');
  assert.equal(root?.record.domain, 'javgg.net');

  assert.equal(findMatchingSiteMemory([rec], 'https://other-site.org'), null);
});

test('applyMemoryRecipeToSite and hydrateSiteProfileFromMemory restore full working config', () => {
  const rec = buildMemoryRecordFromSite(createMockSite())!;
  const freshSite = createMockSite({
    searchUrlTemplate: '/wrong/?q={query}',
    searchConfig: { method: 'GET', responseType: 'html', verified: false },
    dynamicPlayer: undefined,
    playbackVerification: undefined,
  });

  const applied = applyMemoryRecipeToSite(freshSite, rec);
  assert.equal(applied.searchUrlTemplate, '/?s={query}');
  assert.equal(applied.searchConfig?.verified, true);
  assert.equal(applied.dynamicPlayer?.endpoint, '/ajax/player');

  const hydrated = hydrateSiteProfileFromMemory(rec);
  assert.equal(hydrated.mainUrl, 'https://www.javgg.net');
  assert.equal(hydrated.dynamicPlayer?.endpoint, '/ajax/player');
});

test('searchSiteMemoryRecords filters across domain, name, cms, and decryption methods', () => {
  const rec1 = buildMemoryRecordFromSite(createMockSite())!;
  const rec2 = buildMemoryRecordFromSite(
    createMockSite({
      name: 'FC2 Cinema',
      mainUrl: 'https://javfc2.xyz',
      cmsType: 'NextJS',
      playbackVerification: {
        verifiedAt: '2026-12-22T02:00:00.000Z',
        status: 'playable',
        playableCount: 1,
        totalRoutesTested: 1,
        bestStreamType: 'mp4',
        decryptionMethods: ['api-stream-mirror'],
        summaryText: 'MP4 直链可播',
        routes: [],
      },
    })
  )!;

  assert.equal(searchSiteMemoryRecords([rec1, rec2], 'javfc2').length, 1);
  assert.equal(searchSiteMemoryRecords([rec1, rec2], 'packer').length, 1);
  assert.equal(searchSiteMemoryRecords([rec1, rec2], 'dooplay hls').length, 1);
  assert.equal(searchSiteMemoryRecords([rec1, rec2], '').length, 2);
});

test('exportSiteMemoryBundle and parseAndValidateMemoryImport roundtrip safely and reject malicious entries', () => {
  const rec = buildMemoryRecordFromSite(createMockSite())!;
  const jsonText = exportSiteMemoryBundle([rec]);
  const parsed = parseAndValidateMemoryImport(jsonText);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.records[0].domain, 'javgg.net');

  // Inject malicious javascript: URL and ephemeral cookie into an import payload
  const dirtyImport = JSON.stringify({
    schemaVersion: 1,
    records: [
      { mainUrl: 'javascript:alert(1)', name: 'XSS' },
      {
        mainUrl: 'https://clean-video.org',
        name: 'Clean Video',
        searchConfig: {
          method: 'GET',
          responseType: 'html',
          verified: true,
          autoCookie: 'cf_clearance=bad; pref=1',
        },
      },
    ],
  });
  const checked = parseAndValidateMemoryImport(dirtyImport);
  assert.equal(checked.ok, true);
  assert.equal(checked.skippedCount, 1);
  assert.equal(checked.records.length, 1);
  assert.equal(checked.records[0].domain, 'clean-video.org');
  assert.equal(checked.records[0].searchConfig?.autoCookie, 'pref=1');

  const merged = mergeSiteMemoryRecords([rec], checked.records, 'merge');
  assert.equal(merged.length, 2);
});

test('dual check helpers reject trailer-only captures and persist searchVerified + playbackVerified in memory', () => {
  const trailerOnlySite = createMockSite({
    searchConfig: { method: 'GET', responseType: 'html', verified: false },
    playbackVerification: {
      verifiedAt: '2026-12-22T03:00:00.000Z',
      status: 'partial',
      playableCount: 2,
      totalRoutesTested: 3,
      decryptionMethods: ['browser-network-sniff'],
      summaryText: '仅捕获到样片/短片或疑似广告',
      routes: [
        {
          serverLabel: 'WebView Fetch 抓流',
          streamUrl: 'https://n2j9y0x0.bxcdn.net/library/914186/preview.mp4',
          streamType: 'mp4',
          decryptionChain: ['Playwright 真机抓流'],
          requiresReferer: false,
          capturedHeaders: {},
          playable: true,
          isShortClip: true,
          isAdSuspect: true,
          statusText: '疑似广告/短片 · 5.9 MB',
          source: 'browser-sniff',
        },
      ],
    },
  });

  assert.equal(isSiteSearchVerified(trailerOnlySite), false);
  assert.equal(isSitePlayableVerified(trailerOnlySite), false);
  assert.equal(isSitePlaybackTrailerOnly(trailerOnlySite), true);
  assert.equal(buildMemoryRecordFromSite(trailerOnlySite), null);

  // Memorize site with playback verified first (search not verified yet)
  const playOnlySite = createMockSite({
    searchConfig: { method: 'GET', responseType: 'html', verified: false },
  });
  const firstUpsert = upsertSiteMemoryRecord([], playOnlySite);
  assert.equal(firstUpsert.saved?.playbackVerified, true);
  assert.equal(firstUpsert.saved?.searchVerified, false);

  // Later verify search directory and sync into existing memory record
  const searchVerifiedSite = createMockSite({
    searchUrlTemplate: '/?s={query}',
    searchConfig: { method: 'GET', responseType: 'html', verified: true, verifiedQuery: 'START-695' },
  });
  assert.equal(isSiteSearchVerified(searchVerifiedSite), true);
  const synced = syncSiteSearchStatusToMemory(firstUpsert.records, searchVerifiedSite);
  assert.equal(synced.length, 1);
  assert.equal(synced[0].searchVerified, true);
  assert.equal(synced[0].playbackVerified, true);
  assert.equal(synced[0].searchConfig?.verified, true);

  // Verify JSON export/import roundtrip preserves both check flags
  const exported = exportSiteMemoryBundle(synced);
  const imported = parseAndValidateMemoryImport(exported);
  assert.equal(imported.ok, true);
  assert.equal(imported.records[0].searchVerified, true);
  assert.equal(imported.records[0].playbackVerified, true);
});

test('siteMemory preserves homePageUrl and never overwrites a searchTemplateLocked site', () => {
  const siteWithHomeAndLock = createMockSite({
    homePageUrl: 'https://www.javgg.net/jp/',
    searchUrlTemplate: '/manual-dir/?k={query}',
    searchTemplateLocked: true,
    searchConfig: {
      method: 'GET',
      paramName: 'k',
      responseType: 'html',
      verified: true,
      verifiedQuery: 'MILD-963',
    },
  });

  const rec = buildMemoryRecordFromSite(siteWithHomeAndLock)!;
  assert.equal(rec.homePageUrl, 'https://www.javgg.net/jp/');
  assert.equal(rec.searchTemplateLocked, true);

  // Export/import roundtrip preserves both fields
  const parsed = parseAndValidateMemoryImport(exportSiteMemoryBundle([rec]));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.records[0].homePageUrl, 'https://www.javgg.net/jp/');
  assert.equal(parsed.records[0].searchTemplateLocked, true);

  // Applying a different memory record onto a locked site must keep the locked template
  const otherMem = buildMemoryRecordFromSite(
    createMockSite({
      searchUrlTemplate: '/?s={query}',
      searchTemplateLocked: false,
    })
  )!;
  const localLockedSite = createMockSite({
    homePageUrl: 'https://www.javgg.net/custom-home/',
    searchUrlTemplate: '/locked-only/?wd={query}',
    searchTemplateLocked: true,
    searchConfig: { method: 'GET', paramName: 'wd', responseType: 'html', verified: false },
  });
  const applied = applyMemoryRecipeToSite(localLockedSite, otherMem);
  assert.equal(applied.searchUrlTemplate, '/locked-only/?wd={query}');
  assert.equal(applied.searchTemplateLocked, true);
  assert.equal(applied.homePageUrl, 'https://www.javgg.net/custom-home/');
});

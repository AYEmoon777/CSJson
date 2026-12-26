import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeNuxtDevaluePayload,
  extractHydratedCatalogFromHtml,
  filterHydratedCatalogItems,
  shouldSearchPageCatalog,
} from './ssrHydrationCatalog.ts';
import { analyzeHtmlDocument } from './extractor.ts';
import { liveSearchSite } from './searchEngine.ts';

function buildNuxtDevalueSampleHtml(): string {
  // Mirrors official Nuxt 3 devalue reference-array format (no hardcoded site names)
  const payload = [
    ['Reactive', 1],
    { data: 2, pinia: 20 },
    { filesRes: 3 },
    { files: 4, total_count: 14, params: 15 },
    [5, 10],
    { id: 6, name: 7, kind: 8, thumbnail_link: 9, params: 17 },
    'FOLDER0001_ABC',
    'Sample Actress - ABC-123 Demo Title',
    'drive#folder',
    'https://cdn.example.com/thumbs/abc123.jpg',
    { id: 11, name: 12, kind: 13, thumbnail_link: 18, size: 19, file_extension: 21 },
    'FILE0002_XYZ',
    'Second Video XYZ-999 Sample.mp4',
    'drive#file',
    '1360',
    { anonymous_play_seconds: 16 },
    '120',
    { total_size: '3485758120' },
    'https://cdn.example.com/thumbs/xyz999.jpg',
    '2147483648',
    { empty: -1 },
    '.mp4',
  ];
  return `<!DOCTYPE html><html><head><title>Shared Folder Demo</title></head><body>
    <a class="name">Sample Actress - ABC-123 Demo Title</a>
    <a class="name">Second Video XYZ-999 Sample.mp4</a>
    <script type="application/json" id="__NUXT_DATA__">${JSON.stringify(payload)}</script>
  </body></html>`;
}

test('decodeNuxtDevaluePayload resolves Reactive wrappers and negative sentinels safely', () => {
  const raw = [['Reactive', 1], { a: 2, b: -1, c: 3 }, 'hello', ['Set', 2]];
  const decoded = decodeNuxtDevaluePayload(raw) as Record<string, unknown>;
  assert.equal(decoded.a, 'hello');
  assert.equal(decoded.b, undefined);
  assert.deepEqual(decoded.c, ['hello']);
});

test('extractHydratedCatalogFromHtml parses Nuxt 3 directory items, covers, sibling URLs, total_count, and preview limit', () => {
  const pageUrl = 'https://share.example.com/s/SHARE12345/ROOTFOLDER99999';
  const html = buildNuxtDevalueSampleHtml();
  const res = extractHydratedCatalogFromHtml(html, pageUrl);

  assert.equal(res.sourceKind, 'nuxt-data');
  assert.equal(res.items.length, 2);
  assert.equal(res.totalCount, 1360);
  assert.equal(res.previewLimitSeconds, 120);
  assert.equal(res.hasEmbeddedVideoFile, true);

  assert.equal(res.items[0].title, 'Sample Actress - ABC-123 Demo Title');
  assert.equal(res.items[0].posterUrl, 'https://cdn.example.com/thumbs/abc123.jpg');
  assert.equal(res.items[0].url, 'https://share.example.com/s/SHARE12345/FOLDER0001_ABC');
  assert.match(res.items[0].badge, /目录/);
  assert.match(res.items[0].badge, /3\.2GB/);

  assert.equal(res.items[1].url, 'https://share.example.com/s/SHARE12345/FILE0002_XYZ');
  assert.match(res.items[1].badge, /MP4/);
  assert.match(res.items[1].badge, /2\.0GB/);
});

test('extractHydratedCatalogFromHtml supports Next.js __NEXT_DATA__, JSON-LD ItemList, and no-href SPA DOM fallback', () => {
  const nextHtml = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        videos: [
          {
            id: 'v1',
            title: 'Next Demo Movie',
            url: '/watch/v1',
            poster: 'https://img.example.com/v1.jpg',
          },
          {
            id: 'v2',
            title: 'Next Second Series',
            url: '/watch/v2',
            poster: 'https://img.example.com/v2.jpg',
          },
        ],
      },
    },
  })}</script></body></html>`;
  const nextRes = extractHydratedCatalogFromHtml(nextHtml, 'https://next.example.com/catalog');
  assert.equal(nextRes.sourceKind, 'next-data');
  assert.equal(nextRes.items.length, 2);
  assert.equal(nextRes.items[0].url, 'https://next.example.com/watch/v1');

  const ldHtml = `<html><body><script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, item: { name: 'LD Movie One', url: 'https://ld.example.com/m/1', image: 'https://ld.example.com/1.jpg' } },
      { '@type': 'ListItem', position: 2, item: { name: 'LD Movie Two', url: 'https://ld.example.com/m/2', image: 'https://ld.example.com/2.jpg' } },
    ],
  })}</script></body></html>`;
  const ldRes = extractHydratedCatalogFromHtml(ldHtml, 'https://ld.example.com/list');
  assert.equal(ldRes.sourceKind, 'json-ld');
  assert.equal(ldRes.items.length, 2);

  const spaHtml = `<html><body><main>
    <div class="file-item"><a class="name">Alpha Documentary 2026.mp4</a></div>
    <div class="file-item"><a class="name">Beta Concert Live.mp4</a></div>
    <div class="file-item"><a class="name">Gamma Short Film.mp4</a></div>
    <nav><a class="name">English</a><a class="name">Learn More</a></nav>
  </main></body></html>`;
  const spaRes = extractHydratedCatalogFromHtml(spaHtml, 'https://spa.example.com/s/demo');
  assert.equal(spaRes.sourceKind, 'spa-dom');
  assert.equal(spaRes.items.length, 3);
  assert.equal(spaRes.hasEmbeddedVideoFile, true);
});

test('filterHydratedCatalogItems matches compact codes, multi-token queries, and browse-all keywords', () => {
  const items = [
    { title: 'Sample Actress - ABC-123 Demo Title', url: 'https://x.test/1', posterUrl: '', badge: '目录' },
    { title: 'Second Video XYZ-999 Sample.mp4', url: 'https://x.test/2', posterUrl: '', badge: 'MP4' },
  ];
  assert.equal(filterHydratedCatalogItems(items, 'abc123').length, 1);
  assert.equal(filterHydratedCatalogItems(items, 'second sample').length, 1);
  assert.equal(filterHydratedCatalogItems(items, '全部').length, 2);
  assert.equal(filterHydratedCatalogItems(items, '*').length, 2);
  assert.equal(filterHydratedCatalogItems(items, 'nonexistent').length, 0);
});

test('shouldSearchPageCatalog ignores bare roots and matches sub-path directory URLs', () => {
  assert.equal(shouldSearchPageCatalog('https://example.com/', 'https://example.com'), false);
  assert.equal(shouldSearchPageCatalog('https://example.com', 'https://example.com'), false);
  assert.equal(shouldSearchPageCatalog('https://example.com/s/SHARE/FOLDER', 'https://example.com'), true);
});

test('analyzeHtmlDocument and liveSearchSite automatically switch sub-path Nuxt share pages to page-catalog mode without login', async () => {
  const pageUrl = 'https://share.example.com/s/SHARE12345/ROOTFOLDER99999';
  const html = buildNuxtDevalueSampleHtml();
  const profile = analyzeHtmlDocument(html, pageUrl);

  assert.equal(profile.searchConfig?.mode, 'page-catalog');
  assert.equal(profile.searchUrlTemplate, '/s/SHARE12345/ROOTFOLDER99999');
  assert.equal(profile.matchedCardCount, 2);
  assert.equal(profile.sampleItems.length, 2);

  // Even for a legacy saved profile still in 'standard' mode, liveSearchSite falls back to exact homePageUrl
  const legacyProfile = {
    ...profile,
    searchUrlTemplate: '/search?q={query}',
    searchConfig: { method: 'GET' as const, responseType: 'html' as const, verified: false, mode: 'standard' as const },
  };
  const requestedUrls: string[] = [];
  const res = await liveSearchSite(
    legacyProfile,
    'abc123',
    async (url) => {
      requestedUrls.push(url);
      if (url === pageUrl) {
        return { finalUrl: pageUrl, body: html, status: 200 };
      }
      return { finalUrl: url, body: '<html><body>Not found</body></html>', status: 404 };
    },
    { maxCandidates: 2, timeoutMs: 3000, totalTimeoutMs: 8000 }
  );

  assert.equal(res.catalogMode, true);
  assert.equal(res.directMatchCount, 1);
  assert.equal(res.items[0].title, 'Sample Actress - ABC-123 Demo Title');
  assert.equal(res.catalogTotalCount, 1360);
  assert.equal(res.previewLimitSeconds, 120);
  assert.equal(res.discoveredConfig?.mode, 'page-catalog');
  assert.ok(requestedUrls.includes(pageUrl));
});

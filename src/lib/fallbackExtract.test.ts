import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProfileFromJsonPayload,
  extractEmbeddedStructuredData,
  extractItemsFromGenericJson,
  extractItemsFromXmlFeed,
  isAntiBotChallengeHtml,
  isSpaShellHtml,
  parseCurlCommand,
} from './fallbackExtract.ts';

test('isAntiBotChallengeHtml detects Cloudflare and F5 TSPD challenges', () => {
  assert.equal(isAntiBotChallengeHtml('<html><title>Just a moment...</title></html>'), true);
  assert.equal(isAntiBotChallengeHtml('<script src="/TSPD/0823?type=11"></script>'), true);
  assert.equal(isAntiBotChallengeHtml('<html><body><h1>Normal Movies</h1></body></html>'), false);
});

test('isSpaShellHtml detects empty React/Next mount shells', () => {
  const spa = '<html><body><div id="root"></div><script src="/app.js"></script></body></html>';
  assert.equal(isSpaShellHtml(spa), true);

  const ssr = `<html><body><div id="root">${'电影'.repeat(160)}</div></body></html>`;
  assert.equal(isSpaShellHtml(ssr), false);
});

test('extractEmbeddedStructuredData recovers JSON-LD VideoObject items and stream hints', () => {
  const html = `
    <html><head>
      <script type="application/ld+json">
        {
          "@context": "https://schema.org",
          "@type": "VideoObject",
          "name": "星际航程 2025",
          "url": "/watch/123",
          "thumbnailUrl": "https://cdn.example.com/poster.jpg",
          "contentUrl": "https://cdn.example.com/stream/index.m3u8"
        }
      </script>
    </head><body><div id="app"></div></body></html>
  `;
  const result = extractEmbeddedStructuredData(html, 'https://movies.example.com');
  assert.ok(result);
  assert.equal(result.strategy, 'JSON-LD 结构化数据提取');
  assert.equal(result.sampleItems.length, 1);
  assert.equal(result.sampleItems[0].title, '星际航程 2025');
  assert.equal(result.sampleItems[0].url, 'https://movies.example.com/watch/123');
  assert.equal(result.hasM3u8, true);
});

test('extractEmbeddedStructuredData recovers Next.js __NEXT_DATA__ payloads', () => {
  const html = `
    <html><body>
      <script id="__NEXT_DATA__" type="application/json">
        {"props":{"pageProps":{"items":[{"title":"暗影追凶","url":"/video/88","poster":"/p/88.jpg"}]}}}
      </script>
    </body></html>
  `;
  const result = extractEmbeddedStructuredData(html, 'https://nextvod.example.com');
  assert.ok(result);
  assert.match(result.strategy, /__NEXT_DATA__/);
  assert.equal(result.sampleItems.length, 1);
  assert.equal(result.sampleItems[0].title, '暗影追凶');
});

test('extractItemsFromGenericJson parses MacCMS JSON API list and categories', () => {
  const payload = {
    class: [
      { type_id: 1, type_name: '电影' },
      { type_id: 2, type_name: '电视剧' },
    ],
    list: [
      {
        vod_id: 42,
        vod_name: '测试影片',
        type_name: '电影',
        vod_pic: 'https://img.example.com/42.jpg',
        vod_remarks: 'HD国语',
        vod_play_url: '正片$https://stream.example.com/42/index.m3u8',
      },
    ],
  };
  const result = extractItemsFromGenericJson(payload, 'https://mac.example.com');
  assert.equal(result.sampleItems.length, 1);
  assert.equal(result.sampleItems[0].title, '测试影片');
  assert.equal(result.hasM3u8, true);
  assert.equal(result.categories.length, 2);
});

test('parseCurlCommand extracts URL and optional headers without execution', () => {
  const curl = `curl 'https://api.example.com/vod/list?pg=1' -H 'Referer: https://example.com/' -H 'User-Agent: CustomUA/1.0' -H 'Cookie: sid=abc123'`;
  const parsed = parseCurlCommand(curl);
  assert.ok(parsed);
  assert.equal(parsed.url, 'https://api.example.com/vod/list?pg=1');
  assert.equal(parsed.referer, 'https://example.com/');
  assert.equal(parsed.userAgent, 'CustomUA/1.0');
  assert.equal(parsed.cookie, 'sid=abc123');
  assert.equal(parseCurlCommand('https://example.com'), null);
});

test('extractItemsFromXmlFeed parses RSS and sitemap video links', () => {
  const rss = `<?xml version="1.0"?><rss><channel>
    <item><title>纪录片精选</title><link>https://rss.example.com/video/1</link></item>
  </channel></rss>`;
  const rssItems = extractItemsFromXmlFeed(rss, 'https://rss.example.com');
  assert.equal(rssItems.length, 1);
  assert.equal(rssItems[0].badge, 'RSS');

  const sitemap = `<?xml version="1.0"?><urlset>
    <url><loc>https://map.example.com/vod/detail/99</loc></url>
    <url><loc>https://map.example.com/about</loc></url>
  </urlset>`;
  const mapItems = extractItemsFromXmlFeed(sitemap, 'https://map.example.com');
  assert.equal(mapItems.length, 1);
  assert.equal(mapItems[0].badge, 'Sitemap');
});

test('buildProfileFromJsonPayload builds complete CloudStream site profile from MacCMS JSON', () => {
  const json = JSON.stringify({
    class: [{ type_id: 1, type_name: '热门电影' }],
    list: [
      {
        vod_id: 1001,
        vod_name: '极速追踪',
        vod_pic: 'https://cdn.example.com/1001.jpg',
        vod_play_url: 'HD$https://cdn.example.com/1001.m3u8',
      },
    ],
  });
  const profile = buildProfileFromJsonPayload(
    'https://vod.example.com/api.php/provide/vod/?ac=videolist',
    json
  );
  assert.equal(profile.mainUrl, 'https://vod.example.com');
  assert.equal(profile.matchedCardCount, 1);
  assert.equal(profile.streamHints.hasM3u8, true);
  assert.equal(profile.requiresWebView, false);
  assert.equal(profile.searchUrlTemplate, '/api.php/provide/vod/?ac=videolist&wd={query}');
});

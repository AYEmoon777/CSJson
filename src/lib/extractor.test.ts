import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeHtmlDocument, parseUrlBatch } from './extractor';
import { SAMPLE_SITE_FIXTURES } from './sampleFixtures';

test('parseUrlBatch normalizes multiple URLs, deduplicates, and separates invalid lines', () => {
  const raw = `
    cinehub.example.org
    https://cinehub.example.org/
    https://anipulse.example.org/anime
    not-a-domain
  `;
  const result = parseUrlBatch(raw);
  assert.deepEqual(result.validUrls, [
    'https://cinehub.example.org',
    'https://anipulse.example.org/anime',
  ]);
  assert.deepEqual(result.invalidLines, ['not-a-domain']);
});

test('analyzeHtmlDocument extracts MacCMS metadata, selectors, categories, search, and HLS stream', () => {
  const fixture = SAMPLE_SITE_FIXTURES[0];
  const profile = analyzeHtmlDocument(fixture.html, fixture.url, {
    sourceMode: 'sample',
    detailHtml: fixture.detailHtml,
  });

  assert.equal(profile.name, '星辰影院');
  assert.equal(profile.language, 'zh');
  assert.equal(profile.cmsType, 'MacCMS / 苹果CMS');
  assert.equal(profile.matchedCardCount, 4);
  assert.equal(profile.sampleItems.length, 4);
  assert.equal(profile.sampleItems[0].title, '深海回响');
  assert.equal(profile.searchUrlTemplate, '/index.php/vod/search.html?wd={query}');
  assert.equal(profile.streamHints.hasM3u8, true);
  assert.equal(profile.selectors.listItem, '.module-item');
  assert.equal(profile.selectors.episodeItem, '.module-play-list-link');
  assert.ok(profile.tvTypes.includes('Movie'));
  assert.ok(profile.tvTypes.includes('TvSeries'));
  assert.ok(profile.tvTypes.includes('Anime'));
  assert.equal(profile.tvTypes.includes('Live'), false);
});

test('analyzeHtmlDocument extracts Anime and DooPlay fixtures cleanly', () => {
  const animeProfile = analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[1].html, SAMPLE_SITE_FIXTURES[1].url, {
    sourceMode: 'sample',
  });
  assert.equal(animeProfile.name, '番剧次元社');
  assert.equal(animeProfile.matchedCardCount, 3);
  assert.ok(animeProfile.streamHints.iframeHosts.includes('embed.anipulse-cdn.example.org'));

  const dooPlayProfile = analyzeHtmlDocument(SAMPLE_SITE_FIXTURES[2].html, SAMPLE_SITE_FIXTURES[2].url, {
    sourceMode: 'sample',
  });
  assert.equal(dooPlayProfile.name, 'NordicFilm Archive');
  assert.equal(dooPlayProfile.language, 'en');
  assert.equal(dooPlayProfile.cmsType, 'WordPress / DooPlay');
  assert.equal(dooPlayProfile.searchUrlTemplate, '/?s={query}');
  assert.equal(dooPlayProfile.streamHints.hasMp4, true);
});

test('analyzeHtmlDocument handles full-width pipe titles, skips banner_li, infers tvTypes, and detects TSPD challenge', () => {
  const html = `<!doctype html>
  <html lang="zh-CN">
    <head>
      <title>海外华人影视网站｜免费高清追剧App、电视直播</title>
      <meta name="description" content="ITalkBB TV面向海外华人，提供华语电视剧、电影、综艺及中文电视直播。" />
    </head>
    <body>
      <ul>
        <li class="banner_li"><a href="/promo/1" title="广告轮播"><img src="/b1.jpg" /></a></li>
        <li class="banner_li"><a href="/promo/2" title="广告轮播2"><img src="/b2.jpg" /></a></li>
      </ul>
      <div class="vod-box"><a href="/vod/101" title="剧集一"><img src="/p1.jpg" /></a><h3>剧集一</h3></div>
      <div class="vod-box"><a href="/vod/102" title="剧集二"><img src="/p2.jpg" /></a><h3>剧集二</h3></div>
      <script>window["bobcmn"] = "TSPD_101";</script>
    </body>
  </html>`;

  const profile = analyzeHtmlDocument(html, 'https://www.italkbbtv.com', { sourceMode: 'html' });
  assert.equal(profile.name, '海外华人影视网站');
  assert.equal(profile.internalName, 'ItalkbbtvProvider');
  assert.equal(profile.selectors.listItem, 'div.vod-box');
  assert.ok(profile.tvTypes.includes('TvSeries'));
  assert.ok(profile.tvTypes.includes('Movie'));
  assert.ok(profile.tvTypes.includes('Live'));
  assert.ok(profile.warnings.some((w) => w.includes('反爬虫人机验证')));
  assert.equal(
    profile.warnings.some((w) => w.includes('首页未直接暴露视频流地址')),
    false
  );
  assert.ok(profile.streamHints.playerPattern.includes('播放页五级自动解析'));
});

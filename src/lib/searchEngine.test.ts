import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEncodedSearchUrl,
  liveSearchSite,
  matchesSearchQuery,
  parseSearchResponse,
  probeWorkingSearchRule,
  type GenericSearchFetcher,
} from './searchEngine';
import { runUnifiedSiteExtraction, type PipelineFetcher } from './extractPipeline';
import { analyzeHtmlDocument } from './extractor';

test('buildEncodedSearchUrl handles Chinese and multi-word English queries in path and query templates', () => {
  const pathCn = buildEncodedSearchUrl(
    '/vodsearch/{query}-------------.html',
    '流浪地球',
    'https://demo.example.org'
  );
  assert.equal(
    pathCn,
    'https://demo.example.org/vodsearch/%E6%B5%81%E6%B5%AA%E5%9C%B0%E7%90%83-------------.html'
  );

  const pathEn = buildEncodedSearchUrl(
    '/vodsearch/{query}-------------.html',
    'The Matrix',
    'https://demo.example.org'
  );
  assert.equal(
    pathEn,
    'https://demo.example.org/vodsearch/The%20Matrix-------------.html'
  );

  const queryEn = buildEncodedSearchUrl(
    '/index.php/vod/search.html?wd={query}',
    'Spider-Man',
    'https://demo.example.org'
  );
  assert.equal(
    queryEn,
    'https://demo.example.org/index.php/vod/search.html?wd=Spider-Man'
  );
});

test('matchesSearchQuery handles Chinese, English, punctuation differences, and CJK prefix', () => {
  assert.equal(matchesSearchQuery('流浪地球2 高清国语', '流浪地球'), true);
  assert.equal(matchesSearchQuery('Spider-Man: No Way Home', 'spider man no way home'), true);
  assert.equal(matchesSearchQuery('Avatar: The Way of Water', 'Avatar'), true);
  assert.equal(matchesSearchQuery('复仇者联盟4：终局之战', '复仇者联盟终局'), true);
  assert.equal(matchesSearchQuery('泰坦尼克号', '流浪地球'), false);
});

test('parseSearchResponse extracts MacCMS ajax/suggest JSON using root url pattern', () => {
  const payload = JSON.stringify({
    code: 1,
    msg: 'ok',
    url: '/voddetail/id.html',
    list: [
      { id: 1088, name: '流浪地球2', pic: 'https://img.example.org/1088.jpg' },
      { id: 2099, name: 'Avatar The Way of Water', pic: '/upload/2099.jpg' },
    ],
  });

  const parsed = parseSearchResponse(
    payload,
    'https://demo.example.org/index.php/ajax/suggest?mid=1&wd=%E6%B5%81%E6%B5%AA%E5%9C%B0%E7%90%83',
    'https://demo.example.org',
    '流浪地球'
  );
  assert.equal(parsed.responseType, 'json');
  assert.equal(parsed.detailUrlPattern, '/voddetail/{id}.html');
  assert.equal(parsed.directMatchCount, 1);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].title, '流浪地球2');
  assert.equal(parsed.items[0].url, 'https://demo.example.org/voddetail/1088.html');
  assert.equal(parsed.items[1].url, 'https://demo.example.org/voddetail/2099.html');
});

test('parseSearchResponse ignores sidebar trending widget and action-button titles, selecting real search cards', () => {
  const html = `
    <html>
      <body>
        <aside class="sidebar">
          <div class="module-item">
            <a href="/voddetail/901.html" title="热门榜单电影一"><img src="/901.jpg" /></a>
          </div>
          <div class="module-item">
            <a href="/voddetail/902.html" title="热门榜单电影二"><img src="/902.jpg" /></a>
          </div>
        </aside>
        <main class="search-results">
          <div class="module-search-item">
            <div class="video-info">
              <a href="/vodtype/1.html" class="cat-tag">电影</a>
              <h3 class="module-card-item-title"><a href="/voddetail/777.html" title="Interstellar 星际穿越">Interstellar 星际穿越</a></h3>
              <a href="/vodplay/777-1-1.html" class="btn">立即播放</a>
            </div>
            <img data-original="https://img.example.org/777.jpg" />
          </div>
          <div class="module-search-item">
            <div class="video-info">
              <a href="/vodtype/1.html" class="cat-tag">科幻</a>
              <h3 class="module-card-item-title"><a href="/voddetail/778.html" title="Interstellar Making Of">Interstellar Making Of</a></h3>
              <a href="/vodplay/778-1-1.html" class="btn">查看详情</a>
            </div>
            <img data-original="https://img.example.org/778.jpg" />
          </div>
        </main>
      </body>
    </html>
  `;

  const parsed = parseSearchResponse(
    html,
    'https://demo.example.org/vodsearch/Interstellar-------------.html',
    'https://demo.example.org',
    'Interstellar'
  );
  assert.equal(parsed.responseType, 'html');
  assert.equal(parsed.matchedSelector, '.module-search-item');
  assert.equal(parsed.directMatchCount, 2);
  assert.equal(parsed.items[0].title, 'Interstellar 星际穿越');
  assert.equal(parsed.items[0].url, 'https://demo.example.org/voddetail/777.html');
  assert.ok(!parsed.items.some((item) => item.url.includes('/vodtype/')));
  assert.ok(!parsed.items.some((item) => item.title === '立即播放'));
});

test('probeWorkingSearchRule discovers JS rewrite search endpoint when form URL fails', async () => {
  const homeHtml = `
    <html>
      <head><title>海螺影视</title></head>
      <body>
        <nav>
          <a href="/vodtype/1.html">电影fenlei1</a>
          <a href="/vodtype/2.html">电视剧</a>
          <a href="/user/history.html">观看历史</a>
        </nav>
        <form action="/broken-search" method="get"><input name="q" /></form>
        <div class="hl-list-item">
          <a href="/voddetail/501.html" title="三体全集"><img data-original="/501.jpg" /></a>
        </div>
        <div class="hl-list-item">
          <a href="/voddetail/502.html" title="Dune Part Two"><img data-original="/502.jpg" /></a>
        </div>
        <script>
          function goSearch(wd) { location.href = '/vodsearch/' + wd + '-------------.html'; }
        </script>
      </body>
    </html>
  `;
  const profile = analyzeHtmlDocument(homeHtml, 'https://conch.example.org');

  // Verify fenlei1 suffix was stripped and history was rejected
  assert.ok(profile.categories.some((c) => c.name === '电影'));
  assert.ok(!profile.categories.some((c) => /fenlei/i.test(c.name)));
  assert.ok(!profile.categories.some((c) => c.name.includes('观看历史')));

  const fetcher: GenericSearchFetcher = async (url) => {
    if (url.includes('/vodsearch/') && url.includes('-------------.html')) {
      return {
        finalUrl: url,
        status: 200,
        body: `
          <html><body>
            <div class="hl-list-item">
              <a href="/voddetail/501.html" title="三体全集"><img data-original="/501.jpg" /></a>
            </div>
          </body></html>
        `,
      };
    }
    throw new Error('HTTP 404');
  };

  const probed = await probeWorkingSearchRule(profile, fetcher, { html: homeHtml });
  assert.equal(probed.searchConfig.verified, true);
  assert.equal(probed.searchUrlTemplate, '/vodsearch/{query}-------------.html');
  assert.equal(probed.searchConfig.listItemSelector, '.hl-list-item');
});

test('runUnifiedSiteExtraction probes detail, play page m3u8, and verifies live Chinese + English search', async () => {
  const homeHtml = `
    <html>
      <head><title>影核视频</title></head>
      <body>
        <header>
          <nav>
            <a href="/vodtype/1.html">电影</a>
            <a href="/vodtype/2.html">电视剧</a>
            <a href="/vodtype/4.html">动漫</a>
          </nav>
        </header>
        <div class="module-item">
          <a href="/voddetail/101.html" title="流浪地球2"><img data-original="https://cdn.example.org/101.jpg" /></a>
        </div>
        <div class="module-item">
          <a href="/voddetail/102.html" title="Inception 盗梦空间"><img data-original="https://cdn.example.org/102.jpg" /></a>
        </div>
      </body>
    </html>
  `;

  const detailHtml = `
    <html><body>
      <div class="module-info-heading"><h1>流浪地球2</h1></div>
      <div class="module-play-list-content">
        <a href="/vodplay/101-1-1.html">HD国语</a>
      </div>
    </body></html>
  `;

  const playHtml = `
    <html><body>
      <script>var player_aaaa={"flag":"play","encrypt":0,"url":"https://stream.example.org/hls/101/index.m3u8"};</script>
    </body></html>
  `;

  const mockFetcher: PipelineFetcher = async (url) => {
    if (url === 'https://hub.example.org' || url === 'https://hub.example.org/') {
      return { finalUrl: 'https://hub.example.org/', body: homeHtml, status: 200 };
    }
    if (url.includes('/voddetail/101.html')) {
      return { finalUrl: url, body: detailHtml, status: 200 };
    }
    if (url.includes('/vodplay/101-1-1.html')) {
      return { finalUrl: url, body: playHtml, status: 200 };
    }
    if (url.includes('/index.php/ajax/suggest')) {
      const wd = decodeURIComponent(new URL(url).searchParams.get('wd') || '');
      const catalog = [
        { id: 101, name: '流浪地球2', pic: 'https://cdn.example.org/101.jpg' },
        { id: 102, name: 'Inception 盗梦空间', pic: 'https://cdn.example.org/102.jpg' },
      ].filter((item) => item.name.toLowerCase().includes(wd.toLowerCase()));
      return {
        finalUrl: url,
        status: 200,
        body: JSON.stringify({ code: 1, url: '/voddetail/id.html', list: catalog }),
      };
    }
    throw new Error('HTTP 404');
  };

  const profile = await runUnifiedSiteExtraction('https://hub.example.org', mockFetcher, {
    includeDetailProbe: true,
    includeSearchProbe: true,
  });

  assert.equal(profile.streamHints.hasM3u8, true);
  assert.equal(profile.requiresWebView, false);
  assert.equal(profile.searchConfig?.verified, true);
  assert.equal(profile.searchConfig?.responseType, 'json');
  assert.equal(profile.searchConfig?.detailUrlPattern, '/voddetail/{id}.html');

  // Test live English search using the verified profile
  const enResult = await liveSearchSite(profile, 'Inception', mockFetcher);
  assert.equal(enResult.directMatchCount, 1);
  assert.equal(enResult.items[0].title, 'Inception 盗梦空间');
  assert.equal(enResult.items[0].url, 'https://hub.example.org/voddetail/102.html');

  // Test live Chinese search using the verified profile
  const cnResult = await liveSearchSite(profile, '流浪地球', mockFetcher);
  assert.equal(cnResult.directMatchCount, 1);
  assert.equal(cnResult.items[0].title, '流浪地球2');
});

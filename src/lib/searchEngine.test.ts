import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEncodedSearchUrl,
  buildQuerySlugCandidates,
  extractJsCookieGate,
  extractLoginUrlFromResponse,
  extractSuggestedKeywordPool,
  inferDetailUrlPatternFromSamples,
  isDynamicCodeSlugHref,
  isSearchLoginRequired,
  liveSearchSite,
  matchesSearchQuery,
  parseRssSearchItems,
  parseSearchResponse,
  pickSuggestedKeywords,
  probeWorkingSearchRule,
  sniffAndVerifySearchDirectories,
  sniffSearchCandidatesFromHtml,
  type GenericSearchFetcher,
} from './searchEngine';
import {
  runUnifiedSiteExtraction,
  wrapFetcherWithCookieGate,
  type PipelineFetcher,
} from './extractPipeline';
import { analyzeHtmlDocument } from './extractor';
import type { ExtractedSiteProfile } from '../types/cloudstream';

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

test('sniffSearchCandidatesFromHtml extracts form, search links, inline JS, and same-origin theme scripts', () => {
  const html = `
    <html>
      <head>
        <script src="/static/js/jquery.min.js"></script>
        <script src="https://cdn.other.com/search.js"></script>
        <script src="/static/js/search-app.js"></script>
      </head>
      <body>
        <header>
          <a href="/so.html">搜片</a>
          <a href="/vodsearch/-------------.html">站内搜索</a>
          <form action="/custom/find" method="post">
            <input name="keyword" placeholder="搜索片名" />
          </form>
        </header>
        <script>
          const api = '/api/v1/search?q=' + encodeURIComponent(q);
        </script>
      </body>
    </html>
  `;

  const res = sniffSearchCandidatesFromHtml(html, 'https://demo.example.org');
  const templates = res.candidates.map((c) => `${c.method}:${c.template}`);
  assert.ok(templates.includes('POST:/custom/find'));
  assert.ok(templates.includes('GET:/so.html?wd={query}'));
  assert.ok(templates.includes('GET:/so/{query}.html'));
  assert.ok(templates.includes('GET:/vodsearch/{query}-------------.html'));
  assert.ok(templates.includes('GET:/api/v1/search?q={query}'));
  assert.deepEqual(res.scriptUrls, ['https://demo.example.org/static/js/search-app.js']);
});

test('sniffAndVerifySearchDirectories sniffs homepage & external JS and batch-verifies working directories', async () => {
  const homeHtml = `
    <html>
      <head>
        <title>极光影院</title>
        <script src="/assets/js/common-search.js"></script>
      </head>
      <body>
        <nav>
          <a href="/vodtype/1.html">电影</a>
          <a href="/vodtype/2.html">电视剧</a>
        </nav>
        <div class="module-item">
          <a href="/voddetail/301.html" title="哪吒之魔童闹海"><img data-original="/301.jpg" /></a>
        </div>
        <div class="module-item">
          <a href="/voddetail/302.html" title="流浪地球2"><img data-original="/302.jpg" /></a>
        </div>
      </body>
    </html>
  `;
  const externalJs = `
    function submitSearch(kw) {
      window.location.href = '/so/' + kw + '.html';
    }
  `;

  const brokenProfile = {
    ...analyzeHtmlDocument(homeHtml, 'https://aurora.example.org'),
    searchUrlTemplate: '/broken-search?q={query}',
  };

  const mockFetcher: GenericSearchFetcher = async (url) => {
    if (url === 'https://aurora.example.org' || url === 'https://aurora.example.org/') {
      return { finalUrl: 'https://aurora.example.org/', body: homeHtml, status: 200 };
    }
    if (url.endsWith('/assets/js/common-search.js')) {
      return { finalUrl: url, body: externalJs, status: 200 };
    }
    if (url.includes('/so/') && url.endsWith('.html')) {
      return {
        finalUrl: url,
        status: 200,
        body: `
          <html><body>
            <div class="module-search-item">
              <a href="/voddetail/301.html" title="哪吒之魔童闹海">哪吒之魔童闹海</a>
            </div>
          </body></html>
        `,
      };
    }
    if (url.includes('/index.php/ajax/suggest')) {
      return {
        finalUrl: url,
        status: 200,
        body: JSON.stringify({
          code: 1,
          url: '/voddetail/id.html',
          list: [{ id: 301, name: '哪吒之魔童闹海', pic: '/301.jpg' }],
        }),
      };
    }
    throw new Error('HTTP 404');
  };

  const result = await sniffAndVerifySearchDirectories(brokenProfile, '', mockFetcher, {
    maxCandidates: 12,
    concurrency: 3,
    stopAfterVerifiedCount: 3,
  });

  assert.equal(result.queryAutoPicked, true);
  assert.ok(result.query.length > 0);
  assert.ok(result.verifiedCount >= 2);
  assert.equal(result.bestAttempt?.status, 'verified');
  assert.equal(result.bestAttempt?.discoveredConfig?.verified, true);
  assert.ok(result.attempts.some((a) => a.template === '/so/{query}.html' && a.status === 'verified'));
  assert.ok(
    result.attempts.some(
      (a) => a.template.includes('/index.php/ajax/suggest') && a.status === 'verified'
    )
  );
});

test('handles /search/-------------.html with search CAPTCHA by flagging captcha and bypassing via ajax/suggest', async () => {
  const { isSearchCaptchaPage } = await import('./searchEngine');
  const { generateKotlinProvider } = await import('./cloudstream');

  const homeHtml = `
    <html>
      <head><title>低端演示站</title></head>
      <body>
        <form action="/search/-------------.html" method="post">
          <input name="wd" placeholder="搜索电影" />
        </form>
        <div class="module-item">
          <a href="/voddetail/801.html" title="奥本海默 Oppenheimer"><img src="/801.jpg" /></a>
        </div>
        <div class="module-item">
          <a href="/voddetail/802.html" title="沙丘2 Dune"><img src="/802.jpg" /></a>
        </div>
      </body>
    </html>
  `;

  const captchaHtml = `
    <html><body>
      <form><img src="/index.php/verify/index.html" class="mac_verify" /><p>请输入验证码后继续搜索</p></form>
    </body></html>
  `;
  assert.equal(isSearchCaptchaPage(captchaHtml), true);

  const profile = analyzeHtmlDocument(homeHtml, 'https://ddys-demo.example.org');
  const mockFetcher: GenericSearchFetcher = async (url) => {
    if (url === 'https://ddys-demo.example.org' || url === 'https://ddys-demo.example.org/') {
      return { finalUrl: 'https://ddys-demo.example.org/', body: homeHtml, status: 200 };
    }
    if (url.includes('/search/')) {
      return { finalUrl: url, body: captchaHtml, status: 200 };
    }
    if (url.includes('/index.php/ajax/suggest')) {
      return {
        finalUrl: url,
        status: 200,
        body: JSON.stringify({
          code: 1,
          url: '/voddetail/id.html',
          list: [{ id: 801, name: '奥本海默 Oppenheimer', pic: '/801.jpg' }],
        }),
      };
    }
    throw new Error('HTTP 404');
  };

  const sniff = await sniffAndVerifySearchDirectories(profile, '奥本海默', mockFetcher, {
    maxCandidates: 10,
    concurrency: 3,
  });

  assert.equal(sniff.captchaDetected, true);
  assert.ok(sniff.attempts.some((a) => a.captchaBlocked === true));
  assert.equal(sniff.bestAttempt?.status, 'verified');
  assert.ok(sniff.bestAttempt?.template.includes('/index.php/ajax/suggest'));

  const kt = generateKotlinProvider(profile, {
    name: 'Test',
    description: 'Desc',
    author: 'Tester',
    repositoryUrl: 'https://github.com/a/b',
    baseRawUrl: 'https://raw.githubusercontent.com/a/b/builds',
    manifestVersion: 1,
    apiVersion: 1,
  });
  assert.ok(kt.includes('isSearchCaptchaHtml'));
  assert.ok(kt.includes('tryCatalogFilterSearch'));
  assert.ok(kt.includes('/search/{query}-------------.html'));
});

test('extractJsCookieGate, buildQuerySlugCandidates, and parseRssSearchItems handle ddys-style CAPTCHA + cookie gate sites', async () => {
  const gateHtml = `
    <html><head><title>请输入密码访问</title></head>
    <body><div class="password-container"><script>
      function checkPassword() { setCookie("pageLogin", "ok", EXPIRE_DAYS); }
    </script></div></body></html>
  `;
  assert.equal(extractJsCookieGate(gateHtml), 'pageLogin=ok');

  const cnSlugs = buildQuerySlugCandidates('流浪地球');
  assert.ok(cnSlugs.includes('liulangdiqiu'));
  assert.ok(cnSlugs.includes('liulangdiqiu2'));
  assert.deepEqual(buildQuerySlugCandidates('流浪地球2')[0], 'liulangdiqiu2');
  assert.ok(buildQuerySlugCandidates('庆余年第二季').includes('qingyunian2'));
  const enSlugs = buildQuerySlugCandidates('Spider-Man');
  assert.ok(enSlugs.includes('spiderman'));
  assert.ok(enSlugs.includes('spider-man'));

  const rssXml = `<?xml version="1.0" encoding="UTF-8" ?><rss version="2.0"><channel>
    <item>
      <title>奥本海默 HD国语</title>
      <link>http://www.old-mirror.vip/video/aobenhaimo.html</link>
      <author>基里安·墨菲,艾米莉·布朗特</author>
      <description><![CDATA[科学家奥本海默传记片]]></description>
    </item>
  </channel></rss>`;
  const rssHits = parseRssSearchItems(rssXml, 'https://ddys.example.org', '基里安');
  assert.equal(rssHits.length, 1);
  assert.equal(rssHits[0].title, '奥本海默');
  assert.equal(rssHits[0].url, 'https://ddys.example.org/video/aobenhaimo.html');

  // End-to-end: gate cookie + locked search + disabled ajax/api -> bypasses via /video/{slug}.html
  const unlockedHomeHtml = `
    <html><head><title>低端影视</title></head><body>
      <nav><a href="/category/dianying.html">电影</a><a href="/category/juji.html">剧集</a></nav>
      <form action="/search/-------------.html" method="post"><input name="wd" /></form>
      <div class="stui-vodlist__box">
        <a class="stui-vodlist__thumb lazyload" href="/video/liulangdiqiu2.html" title="流浪地球2" data-original="https://img.example.org/lldq2.jpg"></a>
      </div>
      <div class="stui-vodlist__box">
        <a class="stui-vodlist__thumb lazyload" href="/video/aobenhaimo.html" title="奥本海默" data-original="https://img.example.org/obhm.jpg"></a>
      </div>
    </body></html>
  `;
  const detailHtml = `
    <html><head><title>奥本海默详情介绍-在线观看 - 低端影视</title></head><body>
      <div class="stui-content__thumb"><a class="pic"><img class="lazyload" data-original="https://img.example.org/obhm.jpg" src="/load.gif" /></a></div>
      <div class="stui-content__detail"><h1 class="title">奥本海默</h1></div>
      <ul class="stui-content__playlist"><li><a href="/player/aobenhaimo-1-1.html">蓝光</a></li></ul>
    </body></html>
  `;
  const captchaHtml = `<html><head><title>系统安全验证</title></head><body><img src="/verify/index.html" />请输入验证码</body></html>`;

  const rawFetcher: PipelineFetcher = async (url, opts) => {
    if (!opts?.cookie?.includes('pageLogin=ok')) {
      return { finalUrl: url, body: gateHtml, status: 200 };
    }
    if (url === 'https://ddys.example.org' || url === 'https://ddys.example.org/') {
      return { finalUrl: 'https://ddys.example.org/', body: unlockedHomeHtml, status: 200 };
    }
    if (url.includes('/video/aobenhaimo.html')) {
      return { finalUrl: url, body: detailHtml, status: 200 };
    }
    if (url.includes('/search/')) {
      return { finalUrl: url, body: captchaHtml, status: 200 };
    }
    if (url.includes('/rss.xml')) {
      return { finalUrl: url, body: rssXml, status: 200 };
    }
    throw new Error('HTTP 404');
  };

  const { fetcher: gatedFetcher } = wrapFetcherWithCookieGate(rawFetcher);
  const profile = await runUnifiedSiteExtraction('https://ddys.example.org/', rawFetcher, {
    includeDetailProbe: true,
    includeSearchProbe: false,
  });
  assert.equal(profile.searchConfig?.autoCookie, 'pageLogin=ok');

  const sniff = await sniffAndVerifySearchDirectories(profile, '奥本海默', gatedFetcher, {
    maxCandidates: 8,
    concurrency: 3,
  });
  assert.equal(sniff.captchaDetected, true);
  assert.equal(sniff.slugBypassUsed, true);
  assert.equal(sniff.bestAttempt?.status, 'verified');
  assert.equal(sniff.bestAttempt?.template, '/video/{slug}.html');
  assert.equal(sniff.bestAttempt?.sampleItems[0]?.title, '奥本海默');
  assert.equal(sniff.bestAttempt?.sampleItems[0]?.posterUrl, 'https://img.example.org/obhm.jpg');

  const { generateKotlinProvider } = await import('./cloudstream');
  const upgradedProfile = {
    ...profile,
    searchUrlTemplate: sniff.bestAttempt!.template,
    searchConfig: sniff.bestAttempt!.discoveredConfig,
  };
  const kt = generateKotlinProvider(upgradedProfile, {
    name: 'Test',
    description: 'Desc',
    author: 'Tester',
    repositoryUrl: 'https://github.com/a/b',
    baseRawUrl: 'https://raw.githubusercontent.com/a/b/builds',
    manifestVersion: 1,
    apiVersion: 1,
  });
  assert.ok(kt.includes('Transliterator.getInstance'));
  assert.ok(kt.includes('Build.VERSION.SDK_INT < Build.VERSION_CODES.Q'));
  assert.ok(kt.includes('tryDirectSlugSearch'));
  assert.ok(kt.includes('tryRssSearch'));
  assert.ok(kt.includes('resolveMacCmsPlayerConfigUrl'));
  assert.ok(kt.includes('extractJsCookieGate'));
  assert.ok(kt.includes('pageLogin=ok'));
  assert.ok(kt.includes('a[href*=\\"/player/\\"]'));
});

test('SPA Proxy Aggregator (/api/proxy.php): auto-extracts categories, verifies bilingual search, ranks direct m3u8 lines, and generates Kotlin provider', async () => {
  const { runUnifiedSiteExtraction } = await import('./extractPipeline');
  const { generateKotlinProvider } = await import('./cloudstream');

  const spaHtml = `<!doctype html><html lang="zh-CN"><head><title>洛雪TV · 影视推荐</title>
    <script>window.CESHI_WEBHOME_SETTINGS = {"homeTitle":"洛雪TV"};</script>
    <script src="/js/webhome-app.js"></script></head><body><div id="app"></div></body></html>`;

  const configJson = JSON.stringify({
    home_title: '洛雪TV',
    home_source: 'qilin',
    official_source: 'qilin',
    sources: {
      qilin: { format: 'json', name: '官采蓝光', order: 0 },
      mj: { format: 'xml', name: '4k60帧🔥', order: 1 },
      '360zy': { format: 'xml', name: '360资源', order: 3 },
    },
  });

  const homeJson = JSON.stringify({
    categories: {
      国产剧: [
        { id: 79586, name: '庆余年第二季', pic: 'https://img.example.org/qyn2.jpg', remarks: '全36集' },
      ],
      科幻片: [
        { id: 28716, name: '流浪地球', pic: 'https://img.example.org/lldq.jpg', remarks: '高清正片' },
      ],
    },
  });

  const searchCnJson = JSON.stringify({
    keyword: '庆余年',
    results: [
      { id: 15639, name: '庆余年第二季', pic: '', remarks: '全36集', source: 'qilin', source_name: '官采蓝光', type: '国产剧' },
      { id: 14144, name: '庆余年第二季', pic: 'https://img.example.org/mj.jpg', remarks: '4K', source: 'mj', source_name: '4k60帧🔥', type: '国产剧' },
    ],
    sources: { qilin: '官采蓝光', mj: '4k60帧🔥' },
  });

  const searchEnJson = JSON.stringify({
    keyword: 'Spider-Man',
    results: [
      { id: '629541', name: 'Spider-Man: No Way Home', pic: 'https://img.example.org/spidey.webp', remarks: 'HD', source: '360zy', source_name: '360资源', type: '动作片' },
    ],
    sources: { '360zy': '360资源' },
  });

  const mockFetcher = async (url: string) => {
    if (url.includes('/api/proxy.php?action=config')) {
      return { finalUrl: url, body: configJson, status: 200 };
    }
    if (url.includes('/api/proxy.php?action=home')) {
      return { finalUrl: url, body: homeJson, status: 200 };
    }
    if (url.includes('/api/proxy.php?action=search')) {
      if (url.toLowerCase().includes('spider')) {
        return { finalUrl: url, body: searchEnJson, status: 200 };
      }
      return { finalUrl: url, body: searchCnJson, status: 200 };
    }
    return { finalUrl: 'https://tv.lxyy.example/', body: spaHtml, status: 200 };
  };

  const profile = await runUnifiedSiteExtraction('https://tv.lxyy.example/', mockFetcher);
  assert.equal(profile.apiEndpoint, '/api/proxy.php');
  assert.equal(profile.searchConfig?.mode, 'proxy-api');
  assert.equal(profile.searchConfig?.verified, true);
  assert.equal(profile.searchUrlTemplate, '/api/proxy.php?action=search&wd={query}');
  assert.ok(profile.categories.length >= 2);
  assert.ok(profile.categories[0].path.includes('/api/proxy.php?action=home'));
  assert.equal(profile.requiresWebView, false);

  // Direct m3u8 source (`mj`) should rank above official source (`qilin`) in live search
  const cnRes = await liveSearchSite(profile, '庆余年', mockFetcher);
  assert.equal(cnRes.directMatchCount, 2);
  assert.ok(cnRes.items[0].url.includes('source=mj&id=14144'));
  assert.ok(cnRes.items[0].badge.includes('4k60帧'));

  const enRes = await liveSearchSite(profile, 'Spider-Man', mockFetcher);
  assert.equal(enRes.directMatchCount, 1);
  assert.ok(enRes.items[0].url.includes('source=360zy&id=629541'));

  const kt = generateKotlinProvider(profile, {
    name: 'TestRepo',
    description: 'Desc',
    author: 'Tester',
    repositoryUrl: 'https://github.com/a/b',
    baseRawUrl: 'https://raw.githubusercontent.com/a/b/builds',
    manifestVersion: 1,
    apiVersion: 1,
  });
  assert.ok(kt.includes('val primarySearchMode = "proxy-api"'));
  assert.ok(kt.includes('trySearchProxyApi'));
  assert.ok(kt.includes('tryLoadFromProxyApi'));
  assert.ok(kt.includes('parseProxyHomeCategory'));
  assert.ok(kt.includes('proxyplay::'));
  assert.ok(kt.includes('ensureProxyHumanGateCookie'));
  assert.ok(kt.includes('solveSimpleMathCaptcha'));
  assert.ok(kt.includes('fetchProxySearchJson'));
  assert.ok(kt.includes('safeGetText'));
  assert.ok(kt.includes('/turnstile_gate.php'));
  assert.ok(kt.includes('need_captcha'));
  assert.ok(!kt.includes('kotlinx.coroutines'));
});

test('SPA Proxy Aggregator: automatically solves need_captcha arithmetic challenge in liveSearchSite', async () => {
  const { solveSimpleMathCaptcha } = await import('./searchEngine');
  assert.equal(solveSimpleMathCaptcha('13 + 7 = ?'), 20);
  assert.equal(solveSimpleMathCaptcha('19 - 5 = ?'), 14);
  assert.equal(solveSimpleMathCaptcha('6 × 4 = ?'), 24);
  assert.equal(solveSimpleMathCaptcha('18 ÷ 3 = ?'), 6);

  const profile: ExtractedSiteProfile = {
    id: 'lxyy-cap',
    enabled: true,
    sourceMode: 'live',
    name: '洛雪TV',
    internalName: 'LxyyTv',
    mainUrl: 'https://tv.lxyy.example',
    description: '测试站点',
    language: 'zh',
    iconUrl: 'https://tv.lxyy.example/favicon.ico',
    tvTypes: ['Movie', 'TvSeries'],
    cmsType: 'SPA 多源聚合代理站',
    apiEndpoint: '/api/proxy.php',
    searchUrlTemplate: '/api/proxy.php?action=search&wd={query}',
    searchConfig: {
      method: 'GET',
      paramName: 'wd',
      responseType: 'json',
      verified: true,
      mode: 'proxy-api',
    },
    categories: [{ name: '国产剧', path: '/api/proxy.php?action=home&cat=%E5%9B%BD%E4%BA%A7%E5%89%A7', tvType: 'TvSeries' }],
    selectors: {
      listItem: '',
      title: '',
      link: '',
      poster: '',
      posterAttr: 'src',
      badge: '',
      episodeItem: '',
      playerIframe: '',
    },
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: 'proxy-api' },
    sampleItems: [],
    matchedCardCount: 0,
    version: 1,
    status: 1,
    warnings: [],
    requiresWebView: false,
    extractedAt: new Date().toISOString(),
  };

  let captchaSolvedCalls = 0;
  const captchaFetcher = async (url: string) => {
    if (url.includes('action=captcha')) {
      return {
        finalUrl: url,
        status: 200,
        body: JSON.stringify({ success: true, question: '15 + 9 = ?', token: 'tok_abc123' }),
      };
    }
    if (url.includes('action=search')) {
      if (url.includes('captcha=tok_abc123') && url.includes('captcha_answer=24')) {
        captchaSolvedCalls += 1;
        return {
          finalUrl: url,
          status: 200,
          body: JSON.stringify({
            keyword: '流浪地球',
            results: [
              { id: 28716, name: '流浪地球', pic: 'https://img.example.org/lldq.jpg', remarks: '4K', source: 'mj', source_name: '4k60帧🔥' },
            ],
          }),
        };
      }
      return {
        finalUrl: url,
        status: 200,
        body: JSON.stringify({ need_captcha: true, message: '请输入验证码' }),
      };
    }
    return { finalUrl: url, status: 404, body: '' };
  };

  const res = await liveSearchSite(profile, '流浪地球', captchaFetcher);
  assert.equal(captchaSolvedCalls, 1);
  assert.equal(res.directMatchCount, 1);
  assert.equal(res.items[0].title, '流浪地球');
  assert.ok(res.items[0].url.includes('source=mj&id=28716'));
});

test('parseSearchResponse extracts posters from varied JSON keys/objects and HTML lazy/multi-img/background markup', () => {
  const jsonPayload = JSON.stringify({
    results: [
      { id: 1, title: 'Alpha Movie', url: '/v/1', img: 'https://cdn.example.org/alpha.jpg' },
      { id: 2, title: 'Beta Movie', url: '/v/2', thumbnail: { large: 'https://cdn.example.org/beta-lg.webp' } },
      { id: 3, title: 'Gamma Movie', url: '/v/3', poster_url: '//cdn.example.org/gamma.jpg' },
    ],
  });
  const jsonParsed = parseSearchResponse(
    jsonPayload,
    'https://demo.example.org/ajax/search',
    'https://demo.example.org',
    'Movie'
  );
  assert.equal(jsonParsed.items.length, 3);
  assert.equal(jsonParsed.items[0].posterUrl, 'https://cdn.example.org/alpha.jpg');
  assert.equal(jsonParsed.items[1].posterUrl, 'https://cdn.example.org/beta-lg.webp');
  assert.equal(jsonParsed.items[2].posterUrl, 'https://cdn.example.org/gamma.jpg');

  const htmlPayload = `
    <html><body>
      <div class="movie-card">
        <a href="/detail/11">
          <img class="flag-icon" src="/static/flags/jp.png" />
          <img class="cover" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-srcset="https://cdn.example.org/11-sm.jpg 320w, https://cdn.example.org/11-lg.jpg 640w" />
        </a>
        <h3><a href="/detail/11">CODE-111 Full Title</a></h3>
      </div>
      <div class="movie-card">
        <a href="/detail/22">
          <picture>
            <source data-srcset="https://cdn.example.org/22.webp 2x" />
            <img src="/static/placeholder.png" />
          </picture>
        </a>
        <h3><a href="/detail/22">CODE-222 Full Title</a></h3>
      </div>
      <div class="movie-card">
        <a href="/detail/33" style="background-image: url('/uploads/33.jpg')">CODE-333 Full Title</a>
      </div>
    </body></html>
  `;
  const htmlParsed = parseSearchResponse(
    htmlPayload,
    'https://demo.example.org/search/CODE',
    'https://demo.example.org',
    'CODE'
  );
  assert.equal(htmlParsed.items.length, 3);
  assert.equal(htmlParsed.items[0].posterUrl, 'https://cdn.example.org/11-lg.jpg');
  assert.equal(htmlParsed.items[1].posterUrl, 'https://cdn.example.org/22.webp');
  assert.equal(htmlParsed.items[2].posterUrl, 'https://demo.example.org/uploads/33.jpg');
});

test('parseSearchResponse infers root-level code slug pattern and extracts nested JSON/HTML-snippet/noscript posters', () => {
  const jsonPayload = JSON.stringify({
    list: [
      { id: 1, title: 'SDMM-248', code: 'sdmm-248-rm', images: ['https://cdn.example.org/sdmm-248.jpg'] },
      { id: 2, title: 'ABW-252', code: 'abw-252-rm', html: '<img data-src="https://cdn.example.org/abw-252.webp" />' },
      { id: 3, title: 'SSIS-100', code: 'ssis-100-rm', custom_thumb_ref: '//cdn.example.org/ssis-100.jpg' },
    ],
  });
  const parsedJson = parseSearchResponse(
    jsonPayload,
    'https://demo.example.org/ajax/search',
    'https://demo.example.org',
    'SDMM',
    undefined,
    '/{id}'
  );
  assert.equal(parsedJson.items.length, 3);
  assert.equal(parsedJson.items[0].url, 'https://demo.example.org/sdmm-248-rm');
  assert.equal(parsedJson.items[0].posterUrl, 'https://cdn.example.org/sdmm-248.jpg');
  assert.equal(parsedJson.items[1].posterUrl, 'https://cdn.example.org/abw-252.webp');
  assert.equal(parsedJson.items[2].posterUrl, 'https://cdn.example.org/ssis-100.jpg');

  const htmlNoscript = `
    <html><body>
      <div class="movie-card">
        <a href="/abw-252-rm">
          <noscript><img src="https://cdn.example.org/ns-252.jpg" /></noscript>
          <img src="/static/loading.gif" />
        </a>
        <h3><a href="/abw-252-rm">ABW-252 Full Title</a></h3>
      </div>
    </body></html>
  `;
  const parsedHtml = parseSearchResponse(
    htmlNoscript,
    'https://demo.example.org/search/abw',
    'https://demo.example.org',
    'ABW'
  );
  assert.equal(parsedHtml.items.length, 1);
  assert.equal(parsedHtml.detailUrlPattern, '/{id}');
  assert.equal(parsedHtml.items[0].posterUrl, 'https://cdn.example.org/ns-252.jpg');
});

test('WordPress /?s= search results page is not misclassified as homepage echo', async () => {
  const homeHtml = `
    <html><head><title>DemoWP - Free Streaming</title></head><body>
      <form action="/" method="get"><input name="s" placeholder="Search..." /></form>
      <div class="result-item"><a href="/jav/ssis-101/">SSIS-101 Home</a><img src="/101.jpg" /></div>
      <div class="result-item"><a href="/jav/ssis-102/">SSIS-102 Home</a><img src="/102.jpg" /></div>
      <div class="result-item"><a href="/jav/ssis-103/">SSIS-103 Home</a><img src="/103.jpg" /></div>
      <div class="result-item"><a href="/jav/ssis-104/">SSIS-104 Home</a><img src="/104.jpg" /></div>
    </body></html>
  `;
  const profile = analyzeHtmlDocument(homeHtml, 'https://wp-demo.example.org');

  const fetcher: GenericSearchFetcher = async (url) => {
    if (url === 'https://wp-demo.example.org' || url === 'https://wp-demo.example.org/') {
      return { finalUrl: 'https://wp-demo.example.org/', body: homeHtml, status: 200 };
    }
    if (url.includes('/?s=')) {
      return {
        finalUrl: url,
        status: 200,
        body: `
          <html><head><title>You searched for SSIS-900 - DemoWP</title></head>
          <body class="search search-results">
            <div class="result-item"><a href="/jav/ssis-900/">SSIS-900 Matched Feature</a><img src="/900.jpg" /></div>
          </body></html>
        `,
      };
    }
    throw new Error('HTTP 404');
  };

  const live = await liveSearchSite(profile, 'SSIS-900', fetcher);
  assert.equal(live.items.length, 1);
  assert.equal(live.items[0].title, 'SSIS-900 Matched Feature');
  assert.equal(live.directMatchCount, 1);
});

test('sniffAndVerifySearchDirectories enforces timeoutMs/totalTimeoutMs and settles cleanly when fetchers stall', async () => {
  const homeHtml = `
    <html><head><title>Hung Site</title></head><body>
      <form action="/search" method="get"><input name="q" /></form>
      <div class="movie-card"><a href="/m/1">Demo Movie 1</a></div>
    </body></html>
  `;
  const profile = analyzeHtmlDocument(homeHtml, 'https://hung.example.org');
  const stalledFetcher: GenericSearchFetcher = () => new Promise(() => {});

  const startedAt = Date.now();
  const res = await sniffAndVerifySearchDirectories(profile, 'Demo', stalledFetcher, {
    maxCandidates: 4,
    concurrency: 2,
    timeoutMs: 80,
    totalTimeoutMs: 700,
  });
  const elapsed = Date.now() - startedAt;

  assert.equal(res.verifiedCount, 0);
  assert.ok(elapsed < 1500, `Expected fast timeout settlement, took ${elapsed}ms`);
});

test('extractor and searchEngine filter external social links (Telegram/Discord) and prioritize WordPress /?s= before POST ajax probes', async () => {
  const { buildSearchCandidates } = await import('./searchEngine.ts');
  const homeHtml = `
    <html><head>
      <title>JavGG Demo</title>
      <link rel="stylesheet" href="/wp-content/themes/dooplay/style.css" />
    </head><body>
      <div class="movies-list">
        <article class="item">
          <a href="https://t.me/javggclub">Telegram (New)</a>
        </article>
        <article class="item">
          <a href="https://discord.gg/demo">Join Discord</a>
        </article>
        <article class="item">
          <a href="/jav/dldss-420/"><img src="/d1.jpg" alt="DLDSS-420 Real Movie" /><h3>DLDSS-420 Real Movie</h3></a>
        </article>
        <article class="item">
          <a href="/jav/dldss-421/"><img src="/d2.jpg" alt="DLDSS-421 Second Movie" /><h3>DLDSS-421 Second Movie</h3></a>
        </article>
        <article class="item">
          <a href="/jav/dldss-422/"><img src="/d3.jpg" alt="DLDSS-422 Third Movie" /><h3>DLDSS-422 Third Movie</h3></a>
        </article>
      </div>
    </body></html>
  `;

  const profile = analyzeHtmlDocument(homeHtml, 'https://javgg-demo.example.net');
  assert.ok(profile.sampleItems.length >= 3);
  assert.ok(
    profile.sampleItems.every((it) => !it.url.includes('t.me') && !it.url.includes('discord.gg')),
    'Sample items must exclude Telegram/Discord promo cards'
  );

  const parsedSearch = parseSearchResponse(
    homeHtml,
    'https://javgg-demo.example.net/?s=DLDSS',
    'https://javgg-demo.example.net',
    'DLDSS'
  );
  assert.ok(parsedSearch.items.length === 3);
  assert.ok(parsedSearch.items.every((it) => !it.url.includes('t.me') && !it.url.includes('discord.gg')));

  const candidates = buildSearchCandidates(profile, 'DLDSS');
  const wpIdx = candidates.findIndex((c) => c.method === 'GET' && c.template === '/?s={query}');
  const ajaxPostIdx = candidates.findIndex((c) => c.method === 'POST' && c.template === '/ajax/search');
  assert.ok(wpIdx >= 0, 'Expected /?s={query} WordPress candidate');
  assert.ok(ajaxPostIdx === -1 || wpIdx < ajaxPostIdx, 'Expected WordPress /?s={query} before generic POST /ajax/search');
});

test('parseSearchResponse matches /jav/ detail links and ranks URL-slug hits (LTX)', () => {
  const html = `
    <html>
      <head><title>You searched for LTX - JavGG</title></head>
      <body class="search search-results">
        <main>
          <a href="https://javgg.net/jav/dldss-588-reduce-mosaic-ltx/">
            <img data-src="https://img.example/dldss588.jpg" alt="DLDSS-588" />
            <span>DLDSS-588</span>
          </a>
          <a href="https://javgg.net/jav/hmn-935-reduce-mosaic-ltx/">
            <img data-src="https://img.example/hmn935.jpg" alt="HMN-935" />
            <span>HMN-935 Reduce Mosaic LTX</span>
          </a>
        </main>
      </body>
    </html>
  `;
  const parsed = parseSearchResponse(html, 'https://javgg.net/?s=LTX', 'https://javgg.net', 'LTX');
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.directMatchCount, 2);
  assert.equal(parsed.items[0].posterUrl, 'https://img.example/dldss588.jpg');
});

test('liveSearchSite flags captchaDetected when verified primary directory hits Cloudflare challenge', async () => {
  const site = {
    id: 'javgg',
    enabled: true,
    sourceMode: 'live' as const,
    name: 'JavGG',
    internalName: 'JavGG',
    mainUrl: 'https://javgg-cf.example.net',
    description: '',
    language: 'en',
    iconUrl: '',
    tvTypes: ['Movie' as const],
    cmsType: 'WordPress / DooPlay',
    searchUrlTemplate: '/?s={query}',
    selectors: {
      listItem: 'article.item',
      title: 'h3',
      link: 'a',
      poster: 'img',
      posterAttr: 'src',
      badge: '',
      episodeItem: '',
      playerIframe: 'iframe',
    },
    categories: [],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
    sampleItems: [],
    matchedCardCount: 0,
    version: 1,
    status: 1 as const,
    warnings: [],
    extractedAt: '2026-12-23T00:00:00.000Z',
    searchConfig: {
      method: 'GET' as const,
      responseType: 'html' as const,
      verified: true,
    },
  };

  let calls = 0;
  const res = await liveSearchSite(
    site,
    'LTX',
    async () => {
      calls += 1;
      throw new Error('检测到反爬人机验证 (HTTP 403)，请点击“内置浏览器抓源码”完成验证');
    },
    { maxCandidates: 9, timeoutMs: 200, primaryTimeoutMs: 300, totalTimeoutMs: 2000 }
  );
  assert.equal(res.items.length, 0);
  assert.equal(res.captchaDetected, true);
  assert.equal(calls, 1, 'Should stop early when verified primary template hits Cloudflare challenge');
});

test('liveSearchSite allows primaryTimeoutMs headroom for slow challenge-solving search', async () => {
  const site = {
    id: 'javgg-slow',
    enabled: true,
    sourceMode: 'live' as const,
    name: 'JavGG',
    internalName: 'JavGG',
    mainUrl: 'https://javgg-slow.example.net',
    description: '',
    language: 'en',
    iconUrl: '',
    tvTypes: ['Movie' as const],
    cmsType: 'WordPress / DooPlay',
    searchUrlTemplate: '/?s={query}',
    selectors: {
      listItem: 'article.item',
      title: 'h3',
      link: 'a',
      poster: 'img',
      posterAttr: 'src',
      badge: '',
      episodeItem: '',
      playerIframe: 'iframe',
    },
    categories: [],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
    sampleItems: [],
    matchedCardCount: 0,
    version: 1,
    status: 1 as const,
    warnings: [],
    extractedAt: '2026-12-23T00:00:00.000Z',
    searchConfig: {
      method: 'GET' as const,
      responseType: 'html' as const,
      verified: true,
    },
  };

  const res = await liveSearchSite(
    site,
    'LTX',
    async (url) => {
      await new Promise((r) => setTimeout(r, 150));
      return {
        finalUrl: url,
        body: `
          <html><head><title>You searched for LTX</title></head>
          <body class="search search-results">
            <article class="item">
              <a href="https://javgg-slow.example.net/jav/hmn-935-ltx/">
                <img src="https://img.example/1.jpg" /><h3>HMN-935 LTX</h3>
              </a>
            </article>
            <article class="item">
              <a href="https://javgg-slow.example.net/jav/dldss-588-ltx/">
                <img src="https://img.example/2.jpg" /><h3>DLDSS-588 LTX</h3>
              </a>
            </article>
          </body></html>
        `,
      };
    },
    { maxCandidates: 5, timeoutMs: 80, primaryTimeoutMs: 1300, totalTimeoutMs: 3000 }
  );
  assert.equal(res.items.length, 2);
  assert.equal(res.directMatchCount, 2);
});

test('extractSuggestedKeywordPool and pickSuggestedKeywords extract clean diverse keywords and rotate batches', () => {
  const javSite = {
    id: 'javgg',
    extractedAt: '2026-12-23T05:00:00.000Z',
    sampleItems: [
      { title: 'DLDSS-588 Reduce Mosaic LTX', url: 'https://javgg.net/jav/dldss-588-reduce-mosaic-ltx/', posterUrl: '', badge: '' },
      { title: 'Reduce Mosaic HD', url: 'https://javgg.net/jav/hmn-935-reduce-mosaic-ltx/', posterUrl: '', badge: '' },
      { title: 'START 695 Uncensored', url: 'https://javgg.net/jav/start-695/', posterUrl: '', badge: '' },
      { title: 'dldss-588 duplicate', url: 'https://javgg.net/jav/dldss-588-alt/', posterUrl: '', badge: '' },
      { title: 'IPX-910 Sub HD', url: 'https://javgg.net/jav/ipx-910/', posterUrl: '', badge: '' },
      { title: 'SSIS-301', url: 'https://javgg.net/jav/ssis-301/', posterUrl: '', badge: '' },
    ],
  };

  const javPool = extractSuggestedKeywordPool(javSite);
  assert.deepEqual(javPool, ['DLDSS-588', 'HMN-935', 'START-695', 'IPX-910', 'SSIS-301']);

  const batch0 = pickSuggestedKeywords(javSite, { count: 3, batchIndex: 0 });
  const batch0Repeat = pickSuggestedKeywords(javSite, { count: 3, batchIndex: 0 });
  const batch1 = pickSuggestedKeywords(javSite, { count: 3, batchIndex: 1 });
  assert.equal(batch0.keywords.length, 3);
  assert.equal(batch0.hasMore, true);
  assert.deepEqual(batch0.keywords, batch0Repeat.keywords, 'Same seed and batchIndex must be stable');
  assert.notDeepEqual(batch0.keywords, batch1.keywords, 'Next batch should rotate keywords');

  const cnEnSite = {
    id: 'maccms',
    extractedAt: '2026-12-23T05:00:00.000Z',
    sampleItems: [
      { title: '[HD] 流浪地球2 (2023) 完整版', url: 'https://demo.cn/v/1', posterUrl: '', badge: '' },
      { title: '庆余年【更新至46集】中字', url: 'https://demo.cn/v/2', posterUrl: '', badge: '' },
      { title: 'The Dark Knight 1080p BluRay', url: 'https://demo.cn/v/3', posterUrl: '', badge: '' },
      { title: '电影 在线 观看', url: 'https://demo.cn/v/4', posterUrl: '', badge: '' },
    ],
  };
  const cnEnPool = extractSuggestedKeywordPool(cnEnSite);
  assert.ok(cnEnPool.includes('流浪地球'));
  assert.ok(cnEnPool.includes('庆余年'));
  assert.ok(cnEnPool.includes('Dark Knight'));
  assert.ok(!cnEnPool.some((k) => k === '电影' || k === '在线' || k === '1080p'));

  const emptyPick = pickSuggestedKeywords({ sampleItems: [] });
  assert.deepEqual(emptyPick, { keywords: [], totalPool: 0, hasMore: false });
});

test('liveSearchSite does not falsely flag captchaDetected when secondary JSON REST fallback returns HTTP 403 after HTML /?s= returns 200', async () => {
  const site = {
    id: 'javgg-rest-403',
    enabled: true,
    sourceMode: 'live' as const,
    name: 'JavGG',
    internalName: 'JavGG',
    mainUrl: 'https://javgg-rest.example.net',
    description: '',
    language: 'en',
    iconUrl: '',
    tvTypes: ['Movie' as const],
    cmsType: 'WordPress / DooPlay',
    searchUrlTemplate: '/?s={query}',
    selectors: {
      listItem: 'article.item',
      title: 'h3',
      link: 'a',
      poster: 'img',
      posterAttr: 'src',
      badge: '',
      episodeItem: '',
      playerIframe: 'iframe',
    },
    categories: [],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
    sampleItems: [],
    matchedCardCount: 0,
    version: 1,
    status: 1 as const,
    warnings: [],
    extractedAt: '2026-12-23T00:00:00.000Z',
    searchConfig: {
      method: 'GET' as const,
      responseType: 'html' as const,
      verified: true,
    },
  };

  const res = await liveSearchSite(
    site,
    'DLDSS',
    async (url, opts) => {
      if (opts?.acceptJson || url.includes('wp-json')) {
        throw new Error('检测到反爬人机验证 (HTTP 403)');
      }
      return {
        finalUrl: url,
        status: 200,
        body: '<html><head><title>You searched for DLDSS</title></head><body><p>Nothing found</p></body></html>',
      };
    },
    { maxCandidates: 5, timeoutMs: 300, totalTimeoutMs: 2000 }
  );

  assert.equal(res.items.length, 0);
  assert.equal(res.captchaDetected, undefined, 'Secondary JSON 403 must not falsely set captchaDetected');
});

test('liveSearchSite keeps fallback results on /?s= query URL instead of discarding as bare root', async () => {
  const site = {
    id: 'javgg-root-query',
    enabled: true,
    sourceMode: 'live' as const,
    name: 'JavGG',
    internalName: 'JavGG',
    mainUrl: 'https://javgg-query.example.net',
    description: '',
    language: 'en',
    iconUrl: '',
    tvTypes: ['Movie' as const],
    cmsType: 'WordPress / DooPlay',
    searchUrlTemplate: '/?s={query}',
    selectors: {
      listItem: 'article.item',
      title: 'h3',
      link: 'a',
      poster: 'img',
      posterAttr: 'src',
      badge: '',
      episodeItem: '',
      playerIframe: 'iframe',
    },
    categories: [],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
    sampleItems: [],
    matchedCardCount: 0,
    version: 1,
    status: 1 as const,
    warnings: [],
    extractedAt: '2026-12-23T00:00:00.000Z',
    searchConfig: {
      method: 'GET' as const,
      responseType: 'html' as const,
      verified: true,
    },
  };

  const res = await liveSearchSite(
    site,
    'UNMATCHED',
    async (url) => {
      if (url.includes('?s=UNMATCHED')) {
        return {
          finalUrl: 'https://javgg-query.example.net/?s=UNMATCHED',
          status: 200,
          body: `
            <html><head><title>You searched for UNMATCHED</title></head>
            <body class="search search-results">
              <article class="item"><a href="/jav/demo-001/"><img src="/1.jpg" /><h3>Demo Feature 001</h3></a></article>
            </body></html>
          `,
        };
      }
      throw new Error('HTTP 404');
    },
    { maxCandidates: 2, timeoutMs: 300, totalTimeoutMs: 2000 }
  );

  assert.equal(res.items.length, 1, 'Should preserve /?s= results rather than discarding as root-only');
  assert.equal(res.items[0].title, 'Demo Feature 001');
});

test('searchTemplateLocked restricts buildSearchCandidates and liveSearchSite strictly to the locked directory', async () => {
  const { buildSearchCandidates } = await import('./searchEngine.ts');
  const lockedProfile: ExtractedSiteProfile = {
    id: 'locked-site',
    enabled: true,
    sourceMode: 'live',
    name: 'Locked Site',
    internalName: 'LockedSite',
    mainUrl: 'https://locked.example.org',
    homePageUrl: 'https://locked.example.org/cn/',
    description: '',
    language: 'zh',
    iconUrl: '',
    tvTypes: ['Movie'],
    cmsType: 'MacCMS / 苹果CMS',
    searchUrlTemplate: '/alt-search/find?kw={query}',
    searchTemplateLocked: true,
    selectors: {
      listItem: '.module-item',
      title: 'h3',
      link: 'a',
      poster: 'img',
      posterAttr: 'src',
      badge: '',
      episodeItem: '',
      playerIframe: 'iframe',
    },
    categories: [],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
    sampleItems: [],
    matchedCardCount: 0,
    version: 1,
    status: 1,
    warnings: [],
    extractedAt: '2026-12-24T00:00:00.000Z',
    searchConfig: {
      method: 'GET',
      responseType: 'html',
      verified: true,
    },
  };

  const candidates = buildSearchCandidates(lockedProfile, '流浪地球');
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].template, '/alt-search/find?kw={query}');

  const requestedUrls: string[] = [];
  const res = await liveSearchSite(
    lockedProfile,
    '流浪地球',
    async (url) => {
      requestedUrls.push(url);
      return {
        finalUrl: url,
        status: 200,
        body: '<html><body><p>没有找到相关影片</p></body></html>',
      };
    },
    { maxCandidates: 9, timeoutMs: 300, totalTimeoutMs: 2000 }
  );

  assert.equal(requestedUrls.length, 1);
  assert.ok(requestedUrls[0].includes('/alt-search/find?kw='));
  assert.equal(res.usedTemplate, '/alt-search/find?kw={query}');
  assert.equal(res.items.length, 0);

  const sniffUrls: string[] = [];
  await sniffAndVerifySearchDirectories(
    { ...lockedProfile, searchTemplateLocked: false },
    '流浪地球',
    async (url) => {
      sniffUrls.push(url);
      return {
        finalUrl: url,
        status: 200,
        body: '<html><body><form action="/cn/so" method="get"><input name="q" /></form></body></html>',
      };
    },
    { maxCandidates: 2, concurrency: 1, timeoutMs: 200, totalTimeoutMs: 1000 }
  );
  assert.equal(sniffUrls[0], 'https://locked.example.org/cn/');
});

test('dynamic sharded code slugs work across mixed directory prefixes and reject Login noise keywords', () => {
  assert.equal(isDynamicCodeSlugHref('/dm43/en/club-176'), true);
  assert.equal(isDynamicCodeSlugHref('/en/dldss-588-uncensored-leak'), true);
  assert.equal(isDynamicCodeSlugHref('/en/search/CLUB-176'), false);
  assert.equal(isDynamicCodeSlugHref('/en/login'), false);

  const mixedSamples = [
    { title: 'CLUB-176 Sample One', url: 'https://missav.ws/dm43/en/club-176', posterUrl: '', badge: '' },
    { title: 'DLDSS-588 Sample Two', url: 'https://missav.ws/en/dldss-588', posterUrl: '', badge: '' },
    { title: 'Login to your account', url: 'https://missav.ws/en/login', posterUrl: '', badge: '' },
    { title: 'Copyright 2026 All rights reserved', url: 'https://missav.ws/copyright', posterUrl: '', badge: '' },
    { title: 'Register password', url: 'https://missav.ws/register', posterUrl: '', badge: '' },
    { title: '隐私政策 版权所有', url: 'https://missav.ws/privacy', posterUrl: '', badge: '' },
  ];
  assert.equal(inferDetailUrlPatternFromSamples(mixedSamples, 'https://missav.ws'), undefined);

  const uniformSamples = [
    { title: 'CLUB-176 One', url: 'https://missav.ws/dm43/en/club-176', posterUrl: '', badge: '' },
    { title: 'CLUB-177 Two', url: 'https://missav.ws/dm43/en/club-177', posterUrl: '', badge: '' },
  ];
  assert.equal(
    inferDetailUrlPatternFromSamples(uniformSamples, 'https://missav.ws'),
    '/dm43/en/{id}'
  );

  const searchHtml = `<!doctype html>
  <html><body>
    <main>
      <a href="/en/login">Login to your account</a>
      <a href="/dm43/en/club-176">CLUB-176 Real Sharded Page</a>
      <a href="/en/dldss-588">DLDSS-588 Direct Locale Page</a>
    </main>
  </body></html>`;
  const parsed = parseSearchResponse(
    searchHtml,
    'https://missav.ws/en/search/CLUB-176',
    'https://missav.ws',
    'CLUB-176'
  );
  assert.ok(parsed.items.some((item) => item.url === 'https://missav.ws/dm43/en/club-176'));
  assert.equal(
    parsed.items.some((item) => /login/i.test(item.title)),
    false
  );

  const keywords = extractSuggestedKeywordPool({ sampleItems: mixedSamples });
  assert.ok(keywords.includes('CLUB-176'));
  assert.ok(keywords.includes('DLDSS-588'));
  assert.equal(
    keywords.some((kw) => /login|account|your|copyright|reserved|register|password|隐私|版权/i.test(kw)),
    false
  );
});

test('isSearchLoginRequired detects HTTP 401, login redirects, JSON auth errors, and HTML login walls without false positives', () => {
  assert.equal(isSearchLoginRequired('', 'https://demo.example.com/search?q=a', 401), true);
  assert.equal(isSearchLoginRequired('<html></html>', 'https://demo.example.com/member/login?next=/search', 200), true);
  assert.equal(
    isSearchLoginRequired(JSON.stringify({ code: 401, msg: '请先登录' }), 'https://demo.example.com/api/search', 200),
    true
  );
  assert.equal(
    isSearchLoginRequired(JSON.stringify({ code: 403, message: 'Login required to search' }), 'https://demo.example.com/api/search', 200),
    true
  );
  assert.equal(
    isSearchLoginRequired('<html><title>会员登录</title><form><input type="password" /></form></html>', 'https://demo.example.com/search', 200),
    true
  );
  assert.equal(
    isSearchLoginRequired('<div>请先登录后搜索内容</div>', 'https://demo.example.com/search', 200),
    true
  );
  assert.equal(
    isSearchLoginRequired(
      '<html><title>搜索结果</title><nav><a href="/login">登录</a></nav><div class="video-item"><a href="/v/1">Demo Movie</a></div></html>',
      'https://demo.example.com/search?q=demo',
      200
    ),
    false
  );
  assert.equal(
    extractLoginUrlFromResponse(
      '<a href="/auth/login?from=search">登录</a>',
      'https://demo.example.com/search?q=demo',
      'https://demo.example.com'
    ),
    'https://demo.example.com/auth/login?from=search'
  );
});

test('liveSearchSite returns loginRequired and loginUrl immediately when search endpoint asks for login', async () => {
  const site: ExtractedSiteProfile = {
    id: 'test-login-site',
    enabled: true,
    sourceMode: 'live',
    name: 'Login Gate Site',
    internalName: 'LoginGateSite',
    mainUrl: 'https://demo-login.example.com',
    description: '',
    language: 'zh',
    iconUrl: '',
    tvTypes: ['Movie'],
    cmsType: 'SPA / 现代前端站点',
    searchUrlTemplate: '/api/video/search?keyword={query}',
    searchConfig: { method: 'GET', responseType: 'json', verified: false },
    selectors: {
      listItem: '.video-item',
      title: 'a',
      link: 'a@href',
      poster: 'img',
      posterAttr: 'src',
      badge: '',
      episodeItem: '',
      playerIframe: 'iframe',
    },
    categories: [],
    sampleItems: [],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
    matchedCardCount: 0,
    version: 1,
    status: 1,
    warnings: [],
    extractedAt: new Date().toISOString(),
  };

  let calls = 0;
  const fetcher: GenericSearchFetcher = async (url) => {
    calls += 1;
    return {
      finalUrl: url,
      status: 401,
      body: JSON.stringify({ code: 401, msg: '请先登录后再搜索' }),
    };
  };

  const res = await liveSearchSite(site, '测试片名', fetcher, { maxCandidates: 5 });
  assert.equal(res.loginRequired, true);
  assert.ok(res.loginUrl && res.loginUrl.includes('demo-login.example.com'));
  assert.equal(res.items.length, 0);
  assert.equal(calls, 1, 'should short-circuit fallback probing when primary endpoint requires login');
});

test('parseSearchResponse preserves cards with titles > 120 chars and extracts lazy data-src over default-cover placeholder', () => {
  const longTitle =
    '[LTX] Very Long Video Title Exceeding One Hundred Twenty Characters So Card Extraction Never Drops Into Bare Link Fallback - Actress Name [Uncensored]';
  assert.ok(longTitle.length > 120);

  const html = `
    <html><body>
      <div class="catalog"><div class="row row--grid">
        <div class="col-6">
          <div class="card">
            <div class="card__cover">
              <img class="lazy" src="https://javct.net/images/default-cover.jpg" data-src="https://cdn001.imggle.net/webp/poster/11262026/a086eb6983.webp" alt="${longTitle}" />
              <a href="https://javct.net/v/crpd-357-rm" class="card__play"><i class="icon"></i></a>
            </div>
            <div class="card__content">
              <h3 class="card__title"><a href="https://javct.net/v/crpd-357-rm">${longTitle}</a></h3>
              <span class="card__category"><a href="https://javct.net/v/crpd-357-rm">CRPD-357-RM</a></span>
            </div>
          </div>
        </div>
      </div></div>
      <div class="promo"><a href="https://partner.example.xyz/home/movies.html">PARTNER</a></div>
    </body></html>
  `;

  const parsed = parseSearchResponse(
    html,
    'https://javct.net/search/CRPD-357-RM',
    'https://javct.net',
    'CRPD-357-RM'
  );
  assert.equal(parsed.matchedSelector, '.card');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].url, 'https://javct.net/v/crpd-357-rm');
  assert.equal(
    parsed.items[0].posterUrl,
    'https://cdn001.imggle.net/webp/poster/11262026/a086eb6983.webp'
  );
  assert.ok(parsed.items[0].title.startsWith('[LTX] Very Long Video Title'));
});

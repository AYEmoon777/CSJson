import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeHtmlDocument,
  classifyTvType,
  isNonVideoCardUrl,
  isUiOrAccountNoiseTitle,
  normalizeHomePageUrl,
  parseUrlBatch,
  proofreadCategories,
  resolveSiteHomeUrl,
} from './extractor';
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

test('analyzeHtmlDocument auto-detects 12+ regional/genre categories across nav, sub-nav, and CMS URLs while filtering noise', () => {
  assert.equal(classifyTvType('国产剧', '/vodtype/13.html'), 'AsianDrama');
  assert.equal(classifyTvType('韩剧', '/vodtype/14.html'), 'AsianDrama');
  assert.equal(classifyTvType('短剧', '/vodtype/30.html'), 'AsianDrama');
  assert.equal(classifyTvType('美剧', '/vodtype/16.html'), 'TvSeries');
  assert.equal(classifyTvType('大陆综艺', '/vodtype/25.html'), 'TvSeries');
  assert.equal(classifyTvType('动作片', '/vodtype/6.html'), 'Movie');
  assert.equal(classifyTvType('科幻片', '/vodtype/9.html'), 'Movie');
  assert.equal(classifyTvType('国漫', '/vodtype/20.html'), 'Anime');
  assert.equal(classifyTvType('纪录片', '/vodtype/28.html'), 'Documentary');

  const html = `<!doctype html>
  <html lang="zh-CN">
    <head><title>全能影院</title></head>
    <body>
      <header>
        <nav>
          <a href="/">首页</a>
          <a href="/vodtype/13.html">国产剧</a>
          <a href="/vodtype/14.html">韩剧</a>
          <a href="/vodtype/15.html">日剧</a>
          <a href="/vodtype/16.html">美剧</a>
          <a href="/vodtype/17.html">港台剧</a>
          <a href="/vodtype/30.html">短剧</a>
          <a href="/login">登录</a>
          <a href="/app">APP下载</a>
        </nav>
      </header>
      <div class="sub-nav">
        <a href="/vodtype/6.html">动作片</a>
        <a href="/vodtype/7.html">喜剧片</a>
        <a href="/vodtype/9.html">科幻片</a>
        <a href="/vodtype/20.html">国漫</a>
        <a href="/vodtype/21.html">日漫</a>
        <a href="/vodtype/25.html">大陆综艺</a>
        <a href="/vodtype/28.html">纪录片</a>
        <a href="/vodshow/1---2025.html">2025</a>
      </div>
      <div class="custom-wrap">
        <a href="/vodtype/99.html">奈飞精选</a>
        <a href="/voddetail/1001.html">不要误识别的电影标题</a>
      </div>
      <div class="module-item"><a href="/voddetail/1001.html" title="样本片一"><img src="/1.jpg" /></a></div>
      <div class="module-item"><a href="/voddetail/1002.html" title="样本片二"><img src="/2.jpg" /></a></div>
    </body>
  </html>`;

  const profile = analyzeHtmlDocument(html, 'https://allvod.example.org');
  const names = profile.categories.map((c) => c.name);
  assert.ok(profile.categories.length >= 14, `expected >=14 categories, got ${profile.categories.length}: ${names.join(',')}`);
  for (const expected of ['国产剧', '韩剧', '日剧', '美剧', '港台剧', '短剧', '动作片', '喜剧片', '科幻片', '国漫', '日漫', '大陆综艺', '纪录片', '奈飞精选']) {
    assert.ok(names.includes(expected), `missing expected category: ${expected}`);
  }
  assert.equal(names.includes('登录'), false);
  assert.equal(names.includes('APP下载'), false);
  assert.equal(names.includes('2025'), false);
  assert.equal(names.includes('不要误识别的电影标题'), false);
});

test('category engine rejects 观看历史/下载/site names, avoids false word matches, and recovers headings + pinyin + embedded JSON', () => {
  assert.equal(classifyTvType('delivery', '/other'), 'Others');
  assert.equal(classifyTvType('专栏', '/guocanju/'), 'AsianDrama');
  assert.equal(classifyTvType('新上映', '/dianying/'), 'Movie');

  const html = `<!doctype html>
  <html lang="zh-CN">
    <head>
      <title>极光影院 - 免费高清影视</title>
      <meta property="og:site_name" content="极光影院" />
    </head>
    <body>
      <header>
        <a class="logo" href="/home">极光影院</a>
        <nav>
          <a href="/home">极光影院</a>
          <a href="/vodtype/1.html">极光影院官网</a>
          <a href="/history">观看历史</a>
          <a href="/vodtype/90.html">观看历史</a>
          <a href="/download">下载</a>
          <a href="/vodtype/91.html">高速下载</a>
          <a href="/vodtype/92.html">APP下载</a>
          <a href="/user/center">个人中心</a>
          <a href="/fav">我的收藏</a>
          <a href="/contact">联系我们</a>
          <a href="/dianying/">电影 (128)</a>
          <a href="/dianshiju/">电视剧</a>
        </nav>
      </header>
      <section>
        <h2>热播短剧 <a href="/duanju/">更多</a></h2>
      </section>
      <script id="__NEXT_DATA__" type="application/json">
        {"props":{"pageProps":{"class":[{"type_id":33,"type_name":"泰剧"},{"type_id":34,"type_name":"观看历史"},{"type_id":35,"type_name":"客户端下载"}]}}}
      </script>
      <div class="module-item"><a href="/voddetail/1.html" title="影片一"><img src="/1.jpg" /></a></div>
      <div class="module-item"><a href="/voddetail/2.html" title="影片二"><img src="/2.jpg" /></a></div>
    </body>
  </html>`;

  const profile = analyzeHtmlDocument(html, 'https://aurora.example.org');
  const names = profile.categories.map((c) => c.name);
  assert.ok(names.includes('电影'), `missing 电影 in ${names.join(',')}`);
  assert.ok(names.includes('电视剧'), `missing 电视剧 in ${names.join(',')}`);
  assert.ok(names.includes('热播短剧'), `missing 热播短剧 in ${names.join(',')}`);
  assert.ok(names.includes('泰剧'), `missing 泰剧 in ${names.join(',')}`);

  for (const forbidden of [
    '极光影院',
    '极光影院官网',
    '观看历史',
    '下载',
    '高速下载',
    'APP下载',
    '个人中心',
    '我的收藏',
    '联系我们',
    '客户端下载',
  ]) {
    assert.equal(names.includes(forbidden), false, `should reject noise category: ${forbidden}`);
  }

  const cleaned = proofreadCategories(
    [
      { name: '极光影院', path: '/home', tvType: 'Movie' },
      { name: '观看历史', path: '/history', tvType: 'Others' },
      { name: '电影下载', path: '/down', tvType: 'Movie' },
      { name: '国产剧 (88)', path: '/vodtype/13.html', tvType: 'Others' },
      { name: '国产剧', path: '/vodshow/13.html', tvType: 'AsianDrama' },
      { name: '韩剧', path: '/vodtype/14.html', tvType: 'Others' },
    ],
    { name: '极光影院', mainUrl: 'https://aurora.example.org' }
  );
  assert.equal(cleaned.removedCount, 4);
  assert.deepEqual(
    cleaned.categories.map((c) => [c.name, c.tvType]),
    [
      ['国产剧', 'AsianDrama'],
      ['韩剧', 'AsianDrama'],
    ]
  );
});

test('category cleanup removes slug suffixes like 电影fenlei1 and detects SeaCMS/MacCMS search + API endpoints', () => {
  const html = `<!doctype html>
  <html lang="zh-CN">
    <head><title>测试影视站</title></head>
    <body>
      <header>
        <nav>
          <a href="/vodtype/1.html">电影<span class="en">fenlei1</span></a>
          <a href="/vodtype/2.html">电视剧fenlei2</a>
          <a href="/vodtype/3.html">综艺 type_3</a>
          <a href="/vodtype/4.html">动漫cat1</a>
          <a href="/vodtype/5.html">fenlei1</a>
          <a href="/vodtype/6.html">4K电影</a>
        </nav>
      </header>
      <form action="/search.php" method="get">
        <input type="text" name="searchword" placeholder="输入片名搜索" />
      </form>
      <script>const api = "/api.php/provide/vod/";</script>
      <div class="module-item"><a href="/voddetail/88.html" title="流浪地球"><img src="/1.jpg" /></a></div>
      <div class="module-item"><a href="/voddetail/89.html" title="The Matrix"><img src="/2.jpg" /></a></div>
    </body>
  </html>`;

  const profile = analyzeHtmlDocument(html, 'https://demo.example.org');
  const names = profile.categories.map((c) => c.name);
  assert.ok(names.includes('电影'), `expected 电影 in ${names.join(',')}`);
  assert.ok(names.includes('电视剧'), `expected 电视剧 in ${names.join(',')}`);
  assert.ok(names.includes('综艺'), `expected 综艺 in ${names.join(',')}`);
  assert.ok(names.includes('动漫'), `expected 动漫 in ${names.join(',')}`);
  assert.ok(names.includes('4K电影'), `expected 4K电影 in ${names.join(',')}`);
  assert.equal(names.some((n) => /fenlei|type_3|cat1/i.test(n)), false, `slug leaked into: ${names.join(',')}`);
  assert.equal(profile.searchUrlTemplate, '/search.php?searchword={query}');
  assert.equal(profile.apiEndpoint, '/api.php/provide/vod/');

  const proof = proofreadCategories(
    [
      { name: '电影fenlei1', path: '/vodtype/1.html', tvType: 'Others' },
      { name: '电影', path: '/vodshow/1.html', tvType: 'Movie' },
      { name: 'fenlei2', path: '/vodtype/2.html', tvType: 'Others' },
      { name: '科幻片abc3', path: '/vodtype/9.html', tvType: 'Movie' },
    ],
    { name: '测试影视站', mainUrl: 'https://demo.example.org' }
  );
  assert.equal(proof.removedCount, 2);
  assert.deepEqual(
    proof.categories.map((c) => [c.name, c.tvType]),
    [
      ['电影', 'Movie'],
      ['科幻片', 'Movie'],
    ]
  );
});

test('normalizeHomePageUrl, resolveSiteHomeUrl, and analyzeHtmlDocument preserve non-root homepage entries', () => {
  assert.equal(normalizeHomePageUrl('', 'https://demo.example.org'), '');
  assert.equal(normalizeHomePageUrl('/', 'https://demo.example.org'), '');
  assert.equal(normalizeHomePageUrl('https://demo.example.org/', 'https://demo.example.org'), '');
  assert.equal(normalizeHomePageUrl('cn/', 'https://demo.example.org'), 'https://demo.example.org/cn/');
  assert.equal(
    normalizeHomePageUrl('/vod/home.html?tab=hot', 'https://demo.example.org'),
    'https://demo.example.org/vod/home.html?tab=hot'
  );
  assert.equal(
    normalizeHomePageUrl('https://sub.example.org/index/', 'https://demo.example.org'),
    'https://sub.example.org/index/'
  );
  assert.equal(normalizeHomePageUrl('javascript:alert(1)', 'https://demo.example.org'), '');

  const html = `<!doctype html>
  <html lang="zh-CN">
    <head><title>分区影院</title></head>
    <body>
      <div class="module-item"><a href="/voddetail/1.html" title="测试片一"><img src="/1.jpg" /></a></div>
      <div class="module-item"><a href="/voddetail/2.html" title="测试片二"><img src="/2.jpg" /></a></div>
    </body>
  </html>`;

  const subProfile = analyzeHtmlDocument(html, 'https://demo.example.org/cn/index.html');
  assert.equal(subProfile.mainUrl, 'https://demo.example.org');
  assert.equal(subProfile.homePageUrl, 'https://demo.example.org/cn/index.html');
  assert.equal(resolveSiteHomeUrl(subProfile), 'https://demo.example.org/cn/index.html');

  const rootProfile = analyzeHtmlDocument(html, 'https://demo.example.org/');
  assert.equal(rootProfile.homePageUrl, undefined);
  assert.equal(resolveSiteHomeUrl(rootProfile), 'https://demo.example.org');
});

test('analyzeHtmlDocument filters Login/Account UI noise and avoids freezing mixed shard detail prefixes', () => {
  assert.equal(isUiOrAccountNoiseTitle('Login to your account'), true);
  assert.equal(isUiOrAccountNoiseTitle('Sign up for free'), true);
  assert.equal(isUiOrAccountNoiseTitle('Forgot password?'), true);
  assert.equal(isUiOrAccountNoiseTitle('CLUB-176 Classic Title'), false);

  const html = `<!doctype html>
  <html lang="en">
    <head><title>ShardVod</title></head>
    <body>
      <div class="thumbnail">
        <a href="/en/login" title="Login to your account"><img src="/login.jpg" /></a>
        <div class="title">Login to your account</div>
      </div>
      <div class="thumbnail">
        <a href="/dm43/en/club-176" title="CLUB-176 Sample One"><img src="/club.jpg" /></a>
        <div class="title">CLUB-176 Sample One</div>
      </div>
      <div class="thumbnail">
        <a href="/en/dldss-588" title="DLDSS-588 Sample Two"><img src="/dldss.jpg" /></a>
        <div class="title">DLDSS-588 Sample Two</div>
      </div>
    </body>
  </html>`;

  const profile = analyzeHtmlDocument(html, 'https://missav.ws/en/');
  assert.equal(
    profile.sampleItems.some((item) => /login/i.test(item.title) || /\/login/i.test(item.url)),
    false
  );
  assert.equal(profile.searchConfig?.detailUrlPattern, undefined);
});

test('expanded UI, auth, copyright, legal, and non-video path blacklists reject noise without false positives', () => {
  const noiseSamples = [
    'Login to your account',
    'Register',
    'Registration',
    'password',
    'Reset your password',
    'Copyright',
    '© 2026 Example Site',
    'All rights reserved',
    '18 U.S.C. 2257 Compliance Statement',
    'Privacy Policy',
    'Terms of Service',
    'Cookie Settings',
    'Enable JavaScript to continue',
    'DMCA Takedown Notice',
    'Contact Us',
    'About Us',
    'Back to top',
    'No results found',
    'Loading...',
    '版权所有',
    '隐私政策',
    '忘记密码',
    '免费注册',
    '会员中心',
    'English',
    '日本語',
    'パスワード',
  ];
  for (const label of noiseSamples) {
    assert.equal(isUiOrAccountNoiseTitle(label), true, `Expected noise: ${label}`);
  }

  const validTitles = [
    'CLUB-176 Classic Title',
    'Cancel My Wedding',
    'Loading Love',
    '流浪地球2',
    'DLDSS-588 特别篇',
  ];
  for (const title of validTitles) {
    assert.equal(isUiOrAccountNoiseTitle(title), false, `Unexpected false positive: ${title}`);
  }

  assert.equal(isNonVideoCardUrl('https://example.com/en/login'), true);
  assert.equal(isNonVideoCardUrl('https://example.com/copyright'), true);
  assert.equal(isNonVideoCardUrl('https://example.com/register/new'), true);
  assert.equal(isNonVideoCardUrl('https://example.com/password/reset'), true);
  assert.equal(isNonVideoCardUrl('https://example.com/2257'), true);
  assert.equal(isNonVideoCardUrl('https://example.com/dm43/en/club-176'), false);
  assert.equal(isNonVideoCardUrl('https://example.com/voddetail/12345.html'), false);
});



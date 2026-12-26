import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProfileFromJsonPayload,
  extractEmbeddedStructuredData,
  extractItemsFromGenericJson,
  extractItemsFromXmlFeed,
  isAntiBotChallengeHtml,
  isAutoPassableJsWafHtml,
  isSpaShellHtml,
  parseCurlCommand,
} from './fallbackExtract.ts';

test('isAntiBotChallengeHtml detects Cloudflare and F5 TSPD challenges', () => {
  assert.equal(isAntiBotChallengeHtml('<html><title>Just a moment...</title></html>'), true);
  assert.equal(isAntiBotChallengeHtml('<script src="/TSPD/0823?type=11"></script>'), true);
  assert.equal(isAntiBotChallengeHtml('<html><body><h1>Normal Movies</h1></body></html>'), false);
});

test('isAutoPassableJsWafHtml distinguishes Baota /robot.php JS check from interactive Turnstile', () => {
  const baotaHtml = `
    <html><head><title>人机验证</title></head>
    <body><h1>防火墙正在检查您的访问</h1><p id="bt-info">正在进行人机识别，请稍等……</p>
    <script>fetch('/robot.php', { method: 'POST' }).then(() => location.reload());</script></body></html>
  `;
  assert.equal(isAutoPassableJsWafHtml(baotaHtml), true);
  assert.equal(isAntiBotChallengeHtml(baotaHtml), true);

  const turnstileHtml = `
    <html><head><title>人机验证</title></head>
    <body><p id="bt-info">正在进行人机识别</p><div class="cf-turnstile" data-sitekey="0x123"></div></body></html>
  `;
  assert.equal(isAutoPassableJsWafHtml(turnstileHtml), false);
  assert.equal(isAntiBotChallengeHtml(turnstileHtml), true);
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

test('isAntiBotChallengeHtml ignores passive Cloudflare CDN, jsd beacons, and lazy modal turnstile', () => {
  const realPage = `
    <html>
      <head>
        <script src="https://cdnjs.cloudflare.com/ajax/libs/jquery/3.5.1/jquery.min.js"></script>
        <script>var u='/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=abc123';</script>
      </head>
      <body>
        <div class="jc-auth-captcha"><div class="cf-turnstile-lazy" data-sitekey="0x4AAA"></div></div>
        <div class="card"><h3>Movie A</h3></div>
      </body>
    </html>
  `;
  assert.equal(isAntiBotChallengeHtml(realPage), false);
  assert.equal(isAntiBotChallengeHtml('<title>Attention Required! | Cloudflare</title>'), true);
});

test('detectDynamicPlayerConfig and xorDecryptBase64 decode encrypted AJAX iframe payloads', async () => {
  const { detectDynamicPlayerConfig, xorDecryptBase64 } = await import('./extractor.ts');
  const key = 'secretkey123';
  const expected = '<iframe src="https://embed.example.com/e/xyz123"></iframe>';
  const xored = Buffer.from(
    expected
      .split('')
      .map((ch, i) => ch.charCodeAt(0) ^ key.charCodeAt(i % key.length))
  ).toString('base64');

  assert.equal(xorDecryptBase64(xored, key), expected);

  const detailHtml = `
    <div id="clickfakeplayer" data-source="998877"></div>
    <button class="switch-source" data-source="998877" data-id="112233">Server 1</button>
    <script>window.__pt = "tok123"; window.__pk = "${key}";</script>
  `;
  const mainJs = `
    function xorDecrypt(encoded, key) {
      var decoded = atob(encoded);
      var out = '';
      for (var i = 0; i < decoded.length; i++) {
        out += String.fromCharCode(decoded.charCodeAt(i) ^ key.charCodeAt(i % key.length));
      }
      return out;
    }
    $.ajax({
      url: '/ajax/player',
      type: 'POST',
      data: { episode: episode, filmId: filmId, pt: window.__pt }
    }).done(function(item) {
      if (item.next_pt) window.__pt = item.next_pt;
      if (item.next_pk) window.__pk = item.next_pk;
      return xorDecrypt(item.player_enc, window.__pk);
    });
  `;

  const cfg = detectDynamicPlayerConfig(detailHtml, mainJs);
  assert.ok(cfg);
  assert.equal(cfg.endpoint, '/ajax/player');
  assert.equal(cfg.method, 'POST');
  assert.equal(cfg.encryption, 'base64-xor');
  assert.equal(cfg.tokenVar, '__pt');
  assert.equal(cfg.keyVar, '__pk');
  assert.equal(cfg.encField, 'player_enc');
  assert.equal(cfg.nextTokenField, 'next_pt');
  assert.equal(cfg.nextKeyField, 'next_pk');
  assert.equal(cfg.serverButtonSelector, '.switch-source[data-source]');
});

test('extractJsSearchCandidates and parseSearchResponse handle POST /ajax/search and Meilisearch hits', async () => {
  const { extractJsSearchCandidates, parseSearchResponse } = await import('./searchEngine.ts');
  const liveJs = `
    $.ajax({
      url: '/ajax/search',
      method: 'POST',
      dataType: 'json',
      data: { q: keyword }
    }).done(function(res) {
      var allHref = '/search/' + encodeURIComponent(normalizeSearchKeyword(keyword));
    });
  `;
  const cands = extractJsSearchCandidates(liveJs);
  assert.ok(cands.some((c) => c.method === 'POST' && c.template === '/ajax/search' && c.paramName === 'q' && c.kind === 'json'));
  assert.ok(cands.some((c) => c.method === 'GET' && c.template === '/search/{query}'));

  const hitsJson = JSON.stringify({
    hits: [
      {
        code: 'abc-123',
        name: 'Sample Video ABC-123',
        poster: 'https://img.example.com/abc-123.jpg',
      },
    ],
  });
  const parsed = parseSearchResponse(hitsJson, 'https://site.example.com/ajax/search', 'https://site.example.com', 'abc-123');
  assert.equal(parsed.responseType, 'json');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].url, 'https://site.example.com/v/abc-123');
  assert.equal(parsed.items[0].posterUrl, 'https://img.example.com/abc-123.jpg');
});

test('generateKotlinProvider emits zero-coroutines dynamic XOR player + embed data-api resolver', async () => {
  const { generateKotlinProvider } = await import('./cloudstream.ts');
  const kt = generateKotlinProvider(
    {
      id: 'dyn1',
      enabled: true,
      sourceMode: 'live',
      name: 'DynSite',
      internalName: 'DynSiteProvider',
      mainUrl: 'https://dynsite.example.com',
      description: 'Test dynamic site',
      language: 'en',
      iconUrl: 'https://dynsite.example.com/favicon.ico',
      tvTypes: ['Movie'],
      cmsType: '通用视频站',
      searchUrlTemplate: '/ajax/search',
      selectors: {
        listItem: '.card',
        title: '.card__title',
        link: 'a[href]',
        poster: 'img',
        posterAttr: 'data-src',
        badge: '.card__rate',
        episodeItem: '.switch-source',
        playerIframe: 'iframe[src]',
      },
      categories: [{ name: 'Uncensored', path: '/uncensored', tvType: 'Movie' }],
      streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: ['f4scdn.com'], playerPattern: 'dynamic' },
      sampleItems: [],
      matchedCardCount: 10,
      version: 1,
      status: 1,
      warnings: [],
      extractedAt: new Date().toISOString(),
      searchConfig: {
        method: 'POST',
        paramName: 'q',
        responseType: 'json',
        verified: true,
        detailUrlPattern: '/v/{id}',
      },
      dynamicPlayer: {
        endpoint: '/ajax/player',
        method: 'POST',
        tokenVar: '__pt',
        tokenParam: 'pt',
        keyVar: '__pk',
        filmIdParam: 'filmId',
        episodeParam: 'episode',
        filmIdAttr: 'data-source',
        episodeAttr: 'data-id',
        encField: 'player_enc',
        nextTokenField: 'next_pt',
        nextKeyField: 'next_pk',
        encryption: 'base64-xor',
        serverButtonSelector: '.switch-source[data-source]',
        embedApiAttr: 'data-api',
        embedNeedsAbZero: true,
      },
    },
    {
      name: 'TestRepo',
      description: 'Test',
      author: 'Test',
      repositoryUrl: 'https://github.com/test/repo',
      baseRawUrl: 'https://raw.githubusercontent.com/test/repo/main',
      manifestVersion: 1,
      apiVersion: 1,
    }
  );
  assert.ok(!kt.includes('kotlinx.coroutines'));
  assert.ok(kt.includes('xorDecryptBase64'));
  assert.ok(kt.includes('tryResolveDynamicPlayerEmbed'));
  assert.ok(kt.includes('tryResolveEmbedDataApi'));
  assert.ok(kt.includes('root.optJSONArray("hits")'));
  assert.ok(kt.includes('Regex("""data-api=["\'](/api/[^"\']+)["\']"""'));
  assert.ok(kt.includes('ab=0'));
  assert.ok(kt.includes('rawText.replace("cf-turnstile-lazy"'));
  assert.ok(kt.includes('"Origin" to mainUrl'));
  assert.ok(kt.includes('matchesQuery(it.name, rawQuery) || matchesQuery(it.url, rawQuery)'));
  assert.ok(kt.includes('rawQuery.trim().lowercase()'));
  assert.ok(kt.includes('?.take(160)'));
  assert.ok(!kt.includes('it.length <= 120'));
  assert.ok(!kt.includes('/{query}$"""'));
  assert.ok(kt.includes('normTpl == "/search/{query}"'));
  assert.ok(kt.includes('if (true || primaryPostHits.any'));
  assert.ok(kt.includes('hdrs["Origin"] ='));
  assert.ok(kt.includes('sextb.net'));
});

test('parseSearchResponse preserves >120-char titles, decodes entities, and infers slug detailUrlPattern', async () => {
  const { parseSearchResponse, inferDetailUrlPatternFromSamples } = await import('./searchEngine.ts');
  const longTitle = `Don&#39;t Miss &quot;Special&quot; ${'Very Long Subtitle '.repeat(12)}FTAV-003`;
  const json = JSON.stringify({
    hits: [
      {
        code: 'ftav-003-rm',
        title: longTitle,
        poster: 'https://img.example.com/ftav.jpg',
      },
    ],
  });
  const parsed = parseSearchResponse(json, 'https://javct.example.com/ajax/search', 'https://javct.example.com', 'ftav-003');
  assert.equal(parsed.items.length, 1);
  assert.ok(parsed.items[0].title.startsWith("Don't Miss \"Special\""));
  assert.ok(parsed.items[0].title.length <= 140);
  assert.equal(parsed.items[0].url, 'https://javct.example.com/v/ftav-003-rm');
  assert.equal(
    inferDetailUrlPatternFromSamples(
      [{ title: 'FTAV-003', url: 'https://javct.example.com/v/ftav-003-rm', posterUrl: '', badge: '' }],
      'https://javct.example.com'
    ),
    '/v/{id}'
  );
});

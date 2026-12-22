import test from 'node:test';
import assert from 'node:assert/strict';
import {
  autoDecryptPlayerPayload,
  decodeBase64Xor,
  decodeEscapedJsText,
  decodeFromCharCodeBlocks,
  decodeInlineAtobBlocks,
  extractStreamTapeUrl,
  unpackDeanEdwardsPacker,
} from './autoDecrypt.ts';
import { generateKotlinProvider } from './cloudstream.ts';
import { analyzeHtmlDocument } from './extractor.ts';
import type { ExtractedSiteProfile, RepoConfig } from '../types/cloudstream.ts';

test('unpackDeanEdwardsPacker unpacks base-36 and base-62 RyderJet/VidHide scripts', () => {
  const packed = `eval(function(p,a,c,k,e,d){while(c--)if(k[c])p=p.replace(new RegExp('\\\\b'+c.toString(a)+'\\\\b','g'),k[c]);return p}('0 1={"2":"3://4.5/6/7.8?9=a","b":"/c/d/7.8"};',14,14,'var|links|hls2|https|cdn01|ryderjet|hls|master|m3u8|t|xyz123|hls4|stream|abc999'.split('|')))`;
  const blocks = unpackDeanEdwardsPacker(packed);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0], /https:\/\/cdn01\.ryderjet\/hls\/master\.m3u8\?t=xyz123/);
  assert.match(blocks[0], /\/stream\/abc999\/master\.m3u8/);

  const res = autoDecryptPlayerPayload(packed, { baseUrl: 'https://ryderjet.com/v/zf8kdtpjavrd' });
  assert.ok(res.methodsUsed.includes('dean-edwards-packer'));
  assert.ok(res.streamUrls.includes('https://cdn01.ryderjet/hls/master.m3u8?t=xyz123'));
  assert.ok(res.streamUrls.includes('https://ryderjet.com/stream/abc999/master.m3u8'));
});

test('extractStreamTapeUrl assembles robotlink and chained substring tokens', () => {
  const html = `
    <script>
      document.getElementById('robotlink').innerHTML = '//strtape.cloud/get_video?id=rxkX3lBbJ7tb03P&expires=1770000' + ('xxxx&ip=1234&token=abcdef12345').substring(2).substring(2);
    </script>
  `;
  const url = extractStreamTapeUrl(html);
  assert.equal(
    url,
    'https://strtape.cloud/get_video?id=rxkX3lBbJ7tb03P&expires=1770000&ip=1234&token=abcdef12345&stream=1'
  );
  const auto = autoDecryptPlayerPayload(html);
  assert.ok(auto.methodsUsed.includes('streamtape-token'));
  assert.equal(auto.streamUrls[0], url);
});

test('decodeBase64Xor, inline atob (normal + reversed), fromCharCode and hex escapes', () => {
  // Base64-XOR roundtrip
  const secret = '<iframe src="https://ryderjet.com/v/abc123"></iframe>';
  const key = 'k3y9';
  const xored = Buffer.from(
    Array.from(secret).map((ch, i) => ch.charCodeAt(0) ^ key.charCodeAt(i % key.length))
  ).toString('base64');
  assert.equal(decodeBase64Xor(xored, key), secret);

  // Hex & unicode escape decoding
  assert.equal(
    decodeEscapedJsText('\\x68\\x74\\x74\\x70\\x73:\\/\\/cdn.test\\/play.m3u8'),
    'https://cdn.test/play.m3u8'
  );

  // Normal + reversed atob
  const stream = 'https://cdn.example.com/live/index.m3u8';
  const b64 = Buffer.from(stream, 'utf8').toString('base64');
  const revB64 = b64.split('').reverse().join('');
  assert.ok(decodeInlineAtobBlocks(`var u = atob("${b64}");`).includes(stream));
  assert.ok(decodeInlineAtobBlocks(`var u = atob("${revB64}");`).includes(stream));

  // String.fromCharCode
  const codes = Array.from(stream)
    .map((c) => c.charCodeAt(0))
    .join(',');
  assert.ok(decodeFromCharCodeBlocks(`const s = String.fromCharCode(${codes});`).includes(stream));
});

test('extractor and Kotlin generator exclude non-video taxonomy index paths and keep real video feeds', () => {
  const html = `<!doctype html><html><head><title>JavCT</title></head><body>
    <nav>
      <a href="/categories">Categories</a>
      <a href="/models">Models</a>
      <a href="/studios">Studios</a>
      <a href="/labels">Labels</a>
      <a href="/directors">Directors</a>
      <a href="/censored">Censored</a>
      <a href="/uncensored">Uncensored</a>
      <a href="/subtitle">Subtitle</a>
      <a href="/amateur">Amateur</a>
    </nav>
    <main>
      <div class="card"><a href="/v/ssis-206-us" title="SSIS-206 Test 1"><img data-src="https://cdn.test/1.jpg" /></a></div>
      <div class="card"><a href="/v/ssis-207-us" title="SSIS-207 Test 2"><img data-src="https://cdn.test/2.jpg" /></a></div>
      <div class="card"><a href="/v/ssis-208-us" title="SSIS-208 Test 3"><img data-src="https://cdn.test/3.jpg" /></a></div>
      <div class="card"><a href="/v/ssis-209-us" title="SSIS-209 Test 4"><img data-src="https://cdn.test/4.jpg" /></a></div>
    </main>
  </body></html>`;
  const profile = analyzeHtmlDocument(html, 'https://javct.net/', { sourceMode: 'live' });
  const catPaths = profile.categories.map((c) => c.path);
  assert.ok(!catPaths.includes('/categories'));
  assert.ok(!catPaths.includes('/models'));
  assert.ok(!catPaths.includes('/studios'));
  assert.ok(!catPaths.includes('/labels'));
  assert.ok(!catPaths.includes('/directors'));
  assert.ok(catPaths.includes('/censored'));
  assert.ok(catPaths.includes('/uncensored'));
  assert.ok(catPaths.includes('/subtitle'));
});

test('generated Kotlin provider passes strict Android ART ICU regex & multi-decryption audit', () => {
  const site: ExtractedSiteProfile = {
    id: 'javct',
    enabled: true,
    sourceMode: 'live',
    name: 'JavCT',
    internalName: 'JavctNet',
    mainUrl: 'https://javct.net',
    description: 'Test site',
    language: 'ja',
    iconUrl: 'https://javct.net/favicon.ico',
    tvTypes: ['Movie'],
    cmsType: 'Custom / HTML',
    searchUrlTemplate: '/ajax/search',
    selectors: {
      listItem: '.card',
      title: 'h3, .title',
      link: 'a[href]',
      poster: 'img',
      posterAttr: 'data-src',
      badge: '.badge',
      episodeItem: '.switch-source',
      playerIframe: 'iframe',
    },
    categories: [
      { name: 'Categories', path: '/categories', tvType: 'Movie' },
      { name: 'Models', path: '/models', tvType: 'Movie' },
      { name: 'Censored', path: '/censored', tvType: 'Movie' },
      { name: 'Subtitle', path: '/subtitle', tvType: 'Movie' },
    ],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: ['ryderjet.com'], playerPattern: 'dynamic' },
    sampleItems: [
      { title: 'SSIS-206', url: 'https://javct.net/v/ssis-206-us', posterUrl: 'https://cdn.test/1.jpg', badge: 'HD' },
      { title: 'SSIS-207', url: 'https://javct.net/v/ssis-207-us', posterUrl: 'https://cdn.test/2.jpg', badge: 'HD' },
      { title: 'SSIS-208', url: 'https://javct.net/v/ssis-208-us', posterUrl: 'https://cdn.test/3.jpg', badge: 'HD' },
      { title: 'SSIS-209', url: 'https://javct.net/v/ssis-209-us', posterUrl: 'https://cdn.test/4.jpg', badge: 'HD' },
    ],
    matchedCardCount: 4,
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
      idField: 'code',
      fallbackTemplates: ['/search/{query}'],
    },
    dynamicPlayer: {
      endpoint: '/ajax/player',
      method: 'POST',
      encryption: 'base64-xor',
      tokenVar: '__pt',
      tokenParam: 'pt',
      keyVar: '__pk',
      filmIdParam: 'filmId',
      episodeParam: 'episode',
      filmIdAttr: 'data-source',
      episodeAttr: 'data-id',
      encField: 'player_enc',
      serverButtonSelector: '.switch-source[data-source]',
    },
  };
  const cfg: RepoConfig = {
    name: 'TestRepo',
    description: 'Test',
    author: 'Tester',
    repositoryUrl: 'https://github.com/test/repo',
    baseRawUrl: 'https://raw.githubusercontent.com/test/repo/builds',
    manifestVersion: 1,
    apiVersion: 1,
  };

  const kt = generateKotlinProvider(site, cfg);

  // 1. ZERO Android-incompatible Java SE POSIX character classes (\p{Punct}, etc.)
  assert.doesNotMatch(
    kt,
    /\\p\{(?:Punct|Alnum|Alpha|Digit|Space|Graph|Print|XDigit|Blank|Cntrl|Lower|Upper)\}/,
    'Generated Kotlin must not contain Java SE POSIX \\p{...} classes that crash Android ART ICU regex'
  );

  // 2. ZERO forbidden kotlinx.coroutines or invalid stdlib helpers
  assert.doesNotMatch(kt, /kotlinx\.coroutines/);
  assert.doesNotMatch(kt, /\blinkedListOf\b/);

  // 3. Audit every Regex("""...""") literal for unescaped `{` (illegal in Android ICU regex)
  const regexLiterals = Array.from(kt.matchAll(/Regex\(\s*"""([\s\S]*?)"""/g)).map((m) => m[1]);
  assert.ok(regexLiterals.length >= 20, 'Should inspect all generated Kotlin Regex literals');
  for (const pat of regexLiterals) {
    // Strip valid escaped \{ and valid quantifiers {n}, {n,}, {n,m}
    const stripped = pat
      .replace(/\\\{/g, '')
      .replace(/\{\d+(?:,\d*)?\}/g, '');
    assert.ok(
      !stripped.includes('{'),
      `Android ICU regex hazard (unescaped '{') in pattern: ${pat}`
    );
  }

  // 4. Verify key fixes are present in generated Kotlin
  assert.match(kt, /unpackDeanEdwardsPacker/);
  assert.match(kt, /extractStreamTapeDirectUrl/);
  assert.match(kt, /tryDecryptAesCbcBase64/);
  assert.match(kt, /resolveAgainstBase/);
  assert.match(kt, /preferCodeAsId/);
  assert.match(kt, /"\$mainUrl\/ajax\/search"/);
  assert.match(kt, /"\/" to "最新更新"/);
  assert.doesNotMatch(kt, /"\/categories" to/);
  assert.doesNotMatch(kt, /"\/models" to/);
  assert.match(kt, /\(\?<!\[a-zA-Z0-9_-\]\)\(\?:cf-turnstile\|g-recaptcha\|h-captcha\)/);

  // 5. Verify playback fix for obfuscated .txt/.png HLS (ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED 3003) & multi-server backup links
  assert.match(kt, /import okhttp3\.Interceptor/);
  assert.match(kt, /import okhttp3\.Response/);
  assert.match(kt, /override fun getVideoInterceptor\(extractorLink: ExtractorLink\): Interceptor\?/);
  assert.match(kt, /return object : Interceptor \{/);
  assert.doesNotMatch(kt, /return@Interceptor/);
  assert.match(kt, /"Content-Type", "video\/mp2t"/);
  assert.match(kt, /"Content-Type", "application\/vnd\.apple\.mpegurl"/);
  assert.doesNotMatch(kt, /hdrs\["Referer"\] = refererUrl/);
  assert.match(kt, /private fun isHlsLikeUrl/);
  assert.match(kt, /playlist\|master\|index\|chunklist/);
  assert.match(kt, /forceType: ExtractorLinkType\? = null/);
  assert.match(kt, /declaredType == "hls" \|\| declaredType == "m3u8" -> ExtractorLinkType\.M3U8/);
  assert.match(kt, /"Origin" to embedOrigin/);
  assert.match(kt, /if \(!emitted && proxyUrl\.startsWith\("http"\)/);
  assert.match(kt, /isSameHostProxy = hasExternalM3u8/);
  assert.match(kt, /when \(lbl\) \{\s*"fl" -> 0/);
  assert.match(kt, /val isHtmlBody = ct\.contains\("text\/html"\)/);
  assert.match(kt, /encodedData = formData\.mapValues \{ URLEncoder\.encode\(it\.value, "UTF-8"\) \}/);
  assert.match(kt, /for \(altBtn in altButtons\.take\(2\)\)/);
  assert.match(kt, /for \(btn in pageDynButtons\.take\(3\)\)/);

  // 6. Verify KDoc / block comments never contain nested /* (Kotlin supports nested /* */ comments, so "image/*" inside /** ... */ breaks compilation)
  const blockCommentBodies = Array.from(kt.matchAll(/^[ \t]*\/\*([\s\S]*?)\*\//gm)).map((m) => m[1]);
  assert.ok(blockCommentBodies.length >= 4, 'Should inspect all generated Kotlin KDoc/block comments');
  for (const body of blockCommentBodies) {
    assert.ok(!body.includes('/*'), `Nested '/*' found inside Kotlin block comment: ${body.slice(0, 120)}`);
  }
});

test('extractStreamTapeUrl handles ideoolink empty-string concatenation and prefers robotlink', () => {
  const html = `
    <script>
      document.getElementById('ideoolink').innerHTML = "/strtape.c" + ''+ ('xcdbloud/get_video?id=90Ko1De7bxSaKVj&expires=1797944332&token=aaa').substring(1).substring(2);
      document.getElementById('robotlink').innerHTML = '//strtape.'+ ('xcdcloud/get_video?id=90Ko1De7bxSaKVj&expires=1797944332&token=bbb').substring(2).substring(1);
    </script>
  `;
  const url = extractStreamTapeUrl(html);
  assert.equal(
    url,
    'https://strtape.cloud/get_video?id=90Ko1De7bxSaKVj&expires=1797944332&token=bbb&stream=1'
  );

  const ideoolinkOnly = `
    <script>
      document.getElementById('ideoolink').innerHTML = "//strtape." + ''+ ('xnftbloud/get_video?id=90Ko1De7bxSaKVj&expires=1797944332&token=ccc').substring(3).substring(1);
    </script>
  `;
  assert.equal(
    extractStreamTapeUrl(ideoolinkOnly),
    'https://strtape.bloud/get_video?id=90Ko1De7bxSaKVj&expires=1797944332&token=ccc&stream=1'
  );
});

test('isSearchCaptchaPage ignores benign jc-auth-captcha class while still detecting real h-captcha / cf-turnstile', async () => {
  const { isSearchCaptchaPage } = await import('./searchEngine.ts');
  const benignHtml = `<html><body><div class="jc-auth-captcha"><div class="cf-turnstile-lazy"></div></div><div class="card"><a href="/v/ssis-206-us">SSIS-206</a></div></body></html>`;
  assert.equal(isSearchCaptchaPage(benignHtml), false);

  const realHCaptcha = `<html><body><form><div class="h-captcha" data-sitekey="abc"></div></form></body></html>`;
  assert.equal(isSearchCaptchaPage(realHCaptcha), true);

  const realTurnstile = `<html><body><div class="cf-turnstile" data-sitekey="xyz"></div></body></html>`;
  assert.equal(isSearchCaptchaPage(realTurnstile), true);
});

test('autoDecrypt handles WP Rocket base64 scripts, reversed-Base64+XOR server buttons, and CryptoJS JSON envelopes with tokenized .m3u8', async () => {
  const nodeCrypto = await import('node:crypto');
  const {
    autoDecryptPlayerPayloadAsync,
    decodeRocketLazyScripts,
    decryptCryptoJsJsonEnvelopeAsync,
    extractEncodedServerLinks,
  } = await import('./autoDecrypt.ts');

  // 1) WP Rocket lazy base64 inline script
  const lazyJs = 'var defaultUrl = "https://x.embed.example/x/abc123";';
  const lazyB64 = Buffer.from(lazyJs, 'utf8').toString('base64');

  // 2) Reversed URL-safe Base64 + XOR server buttons (box-server / datalink)
  const xorKey = 'KmzWa8awaallakclnu';
  const encServer = (url: string) => {
    const raw = Buffer.from(
      Array.from(url).map((ch, i) => ch.charCodeAt(0) ^ xorKey.charCodeAt(i % xorKey.length))
    );
    return raw.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').split('').reverse().join('');
  };
  const srv1 = 'https://x.embed.example/x/abc123';
  const srv2 = 'https://x.embed.example/x/backup999';
  const detailHtml = `
    <script data-rocketlazyloadscript="data:text/javascript;base64,${lazyB64}"></script>
    <div class="box-server" data-server-urls='["${encServer(srv1)}","${encServer(srv2)}"]'>
      <a href="javascript:void(0)" datalink="${encServer(srv1)}"><input type="button" value="WS"></a>
      <a href="javascript:void(0)" datalink="${encServer(srv2)}"><input type="button" value="HV"></a>
    </div>
  `;
  assert.deepEqual(decodeRocketLazyScripts(detailHtml), [lazyJs]);
  assert.deepEqual(extractEncodedServerLinks(detailHtml, 'https://javcc.example/test-1'), [srv1, srv2]);

  const detailRes = await autoDecryptPlayerPayloadAsync(detailHtml, { baseUrl: 'https://javcc.example/test-1' });
  assert.ok(detailRes.methodsUsed.includes('rocket-lazyload-b64'));
  assert.ok(detailRes.methodsUsed.includes('reversed-b64-xor-servers'));
  assert.deepEqual(detailRes.iframeUrls, [srv1, srv2]);

  // 3) CryptoJS JSON envelope {ct, iv, s} with split-plus passphrase (pox/dp) and tokenized .m3u8/<token>
  const targetM3u8 = 'https://api.embed.example/t/vod-master.m3u8/VTJGc2RHVmtYMTlZaG1tKzVuTnQ2VGZ3';
  const pox = 'prefixAAA+XsecretKey99+suffixBBB';
  const pass = pox.split('+')[1].slice(1); // "secretKey99"
  const salt = nodeCrypto.randomBytes(8);
  const iv = nodeCrypto.randomBytes(16);
  let derived = Buffer.alloc(0);
  let block = Buffer.alloc(0);
  while (derived.length < 32) {
    const h = nodeCrypto.createHash('md5');
    if (block.length) h.update(block);
    h.update(Buffer.from(pass, 'utf8'));
    h.update(salt);
    block = h.digest();
    derived = Buffer.concat([derived, block]);
  }
  const cipher = nodeCrypto.createCipheriv('aes-256-cbc', derived.subarray(0, 32), iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(targetM3u8), 'utf8'), cipher.final()]);
  const dpB64 = Buffer.from(
    JSON.stringify({ ct: ct.toString('base64'), iv: iv.toString('hex'), s: salt.toString('hex') }),
    'utf8'
  ).toString('base64');
  const embedHtml = `<script>let pox = '${pox}';let dp = '${dpB64}';</script>`;

  const decBlocks = await decryptCryptoJsJsonEnvelopeAsync(embedHtml);
  assert.deepEqual(decBlocks, [targetM3u8]);

  const embedRes = await autoDecryptPlayerPayloadAsync(embedHtml, { baseUrl: 'https://x.embed.example/x/backup999' });
  assert.ok(embedRes.methodsUsed.includes('cryptojs-json-aes'));
  assert.deepEqual(embedRes.streamUrls, [targetM3u8]);
});

test('autoDecrypt extracts Video.js data-setup, <video>/<source> extensionless streams, lazy iframes, and MIRROR declarations', () => {
  const html = `
    <html><body>
      <video id="player" data-setup='{"sources":[{"src":"https://cdn.fc2demo.net/hls/stream999/master","type":"application/x-mpegURL"}]}'>
        <source src="https://cdn.fc2demo.net/mp4/direct100" type="video/mp4" />
      </video>
      <iframe data-lazy-src="https://abjav.example.net/e/lazy123"></iframe>
      <script>var MIRROR = 'https://bfgouwq.live/e/lazy123';</script>
      <button data-embed="https://vidjav.example.net/e/btn789">Server 2</button>
    </body></html>
  `;
  const res = autoDecryptPlayerPayload(html, { baseUrl: 'https://javfc2.example.net/watch/5026988' });
  assert.ok(res.streamUrls.includes('https://cdn.fc2demo.net/hls/stream999/master'));
  assert.ok(res.streamUrls.includes('https://cdn.fc2demo.net/mp4/direct100'));
  assert.ok(res.iframeUrls.includes('https://abjav.example.net/e/lazy123'));
  assert.ok(res.iframeUrls.includes('https://bfgouwq.live/e/lazy123'));
  assert.ok(res.iframeUrls.includes('https://vidjav.example.net/e/btn789'));

  // Ensure generated Kotlin includes social URL exclusion, VideoJS data-setup, lazy iframe, and MIRROR resolution
  const sampleSite = analyzeHtmlDocument(
    '<html><head><title>WP Demo</title></head><body><div class="card"><a href="/v/abc">ABC</a><img src="/1.jpg"/></div><div class="card"><a href="/v/def">DEF</a><img src="/2.jpg"/></div><div class="card"><a href="/v/ghi">GHI</a><img src="/3.jpg"/></div></body></html>',
    'https://wp-demo.example.net'
  );
  const kt = generateKotlinProvider(sampleSite, {
    name: 'TestRepo',
    description: 'Test',
    author: 'Tester',
    repositoryUrl: 'https://github.com/a/b',
    baseRawUrl: 'https://raw.githubusercontent.com/a/b/builds',
    manifestVersion: 1,
    apiVersion: 1,
  });
  assert.match(kt, /externalSocialUrlRegex/);
  assert.match(kt, /socialPromptTitleRegex/);
  assert.match(kt, /data-lazy-src/);
  assert.match(kt, /VideoJS/);
  assert.match(kt, /MIRROR/);
});


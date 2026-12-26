import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
import {
  autoDecryptPlayerPayloadAsync,
  extractNonUniversalIgnoredStreamHosts,
  extractPlayerAaaaUrl,
  extractStreamTapeUrl,
  isLikelyAdOrPreviewStreamUrl,
  rankAndFilterExtractedStreams,
} from './autoDecrypt.ts';
import {
  buildPlaylistHeaderVariants,
  classifySegmentBytes,
  clearLearnedSitePlayerMemory,
  extractVideoDetailMetadata,
  formatDurationLabel,
  isGenericOrLanguageTitle,
  verifyPlayableStreamsForDetailPage,
  verifySitePlaybackWorkflow,
  verifyStreamPlayability,
  type VerifierFetcher,
} from './playbackVerifier.ts';
import {
  buildHlsNativeHeaders,
  createCapacitorHlsLoaderClass,
  decodeCapacitorBinaryData,
  unwrapBmpDisguisedTs,
} from './hlsNativeBridge.ts';
import { isAntiBotChallengeHtml } from './fallbackExtract.ts';
import { detectDynamicPlayerConfig } from './extractor.ts';
import {
  isAdOrNoiseTitle,
  isSearchCaptchaPage,
  matchesSearchQuery,
  parseSearchResponse,
  SEARCH_CARD_SELECTORS,
  urlMatchesDetailQuery,
} from './searchEngine.ts';
import {
  clearEphemeralHostSessions,
  getHostSessionStatus,
  markEphemeralHostSessionExpired,
  parseAntiBotCookieExpiryMs,
  saveEphemeralHostSession,
} from './nativeBrowser.ts';
import { generateKotlinProvider } from './cloudstream.ts';
import type { ExtractedSiteProfile } from '../types/cloudstream.ts';

function createBaseMockSite(overrides?: Partial<ExtractedSiteProfile>): ExtractedSiteProfile {
  return {
    id: 'mock-enc-site',
    enabled: true,
    sourceMode: 'live',
    name: 'MockEncVod',
    internalName: 'MockEncVod',
    mainUrl: 'https://mockvod.example.com',
    description: 'Mock encrypted site',
    language: 'ja',
    iconUrl: 'https://mockvod.example.com/favicon.ico',
    tvTypes: ['Movie'],
    cmsType: 'Custom / HTML',
    searchUrlTemplate: '/ajax/search',
    selectors: {
      listItem: '.card',
      title: 'h3, a',
      link: 'a',
      poster: 'img',
      posterAttr: 'data-src',
      badge: '.badge',
      episodeItem: '.switch-source',
      playerIframe: 'iframe',
    },
    categories: [{ name: 'Movies', path: '/movies', tvType: 'Movie' }],
    streamHints: {
      hasM3u8: false,
      hasMp4: false,
      iframeHosts: [],
      playerPattern: 'dynamic',
    },
    sampleItems: [
      {
        title: 'ABC-100 Sample Movie',
        url: 'https://mockvod.example.com/v/abc-100',
        posterUrl: 'https://mockvod.example.com/p/1.jpg',
        badge: 'HD',
      },
    ],
    matchedCardCount: 1,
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
    },
    ...overrides,
  };
}

test('classifySegmentBytes identifies clean TS, disguised MIME TS, BMP-wrapped TS, MP4/fMP4, AES-128, and HTML errors', () => {
  const tsBytes = new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03, 0x04]);
  assert.equal(classifySegmentBytes(tsBytes, 'video/mp2t').kind, 'ts-clean');
  assert.equal(classifySegmentBytes(tsBytes, 'video/mp2t').valid, true);

  // Disguised .png / .woff2 segment starting with 0x47
  const disguisedPng = classifySegmentBytes(tsBytes, 'image/png');
  assert.equal(disguisedPng.kind, 'ts-disguised-mime');
  assert.equal(disguisedPng.valid, true);
  assert.equal(classifySegmentBytes(tsBytes, 'font/woff2').kind, 'ts-disguised-mime');

  // BMP-wrapped MPEG-TS ("BM" + offset header + 0x47 ... +188: 0x47)
  const bmpWrapped = new Uint8Array(260);
  bmpWrapped[0] = 0x42; // 'B'
  bmpWrapped[1] = 0x4d; // 'M'
  bmpWrapped[62] = 0x47;
  bmpWrapped[62 + 188] = 0x47;
  const bmpRes = classifySegmentBytes(bmpWrapped, 'image/bmp');
  assert.equal(bmpRes.kind, 'ts-bmp-wrapped');
  assert.equal(bmpRes.valid, true);

  // MP4 ftyp
  const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  assert.equal(classifySegmentBytes(mp4Bytes, 'video/mp4').kind, 'mp4');
  assert.equal(classifySegmentBytes(mp4Bytes, 'video/mp4').valid, true);

  // AES-128 encrypted segment
  const aesChunk = new Uint8Array(32).fill(0xa5);
  const aesRes = classifySegmentBytes(aesChunk, 'application/octet-stream', {
    isHlsAesEncrypted: true,
  });
  assert.equal(aesRes.kind, 'hls-aes128');
  assert.equal(aesRes.valid, true);

  // HTML 404/403 error disguised with 200 status
  const htmlBytes = new TextEncoder().encode('<!doctype html><html><body>Access Denied</body></html>');
  const htmlRes = classifySegmentBytes(htmlBytes, 'text/html');
  assert.equal(htmlRes.kind, 'html-error');
  assert.equal(htmlRes.valid, false);
});

test('autoDecryptPlayerPayloadAsync decrypts CryptoJS AES-CBC, player_aaaa, botlink StreamTape & ranks external CDNs', async () => {
  // 1. CryptoJS.AES.decrypt("Salted__...", "secret-key")
  const plainStream = 'https://cdn-aes.example.net/live/playlist.m3u8';
  const pass = 'mySecretPass123';
  const salt = crypto.randomBytes(8);
  // OpenSSL EVP_BytesToKey MD5 derivation (32B key + 16B iv)
  const md5 = (buf: Buffer) => crypto.createHash('md5').update(buf).digest();
  const d1 = md5(Buffer.concat([Buffer.from(pass, 'utf8'), salt]));
  const d2 = md5(Buffer.concat([d1, Buffer.from(pass, 'utf8'), salt]));
  const d3 = md5(Buffer.concat([d2, Buffer.from(pass, 'utf8'), salt]));
  const key = Buffer.concat([d1, d2]);
  const iv = d3;
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainStream, 'utf8'), cipher.final()]);
  const opensslB64 = Buffer.concat([Buffer.from('Salted__', 'utf8'), salt, encrypted]).toString('base64');

  const aesHtml = `<script>var x = CryptoJS.AES.decrypt("${opensslB64}", "${pass}").toString(CryptoJS.enc.Utf8);</script>`;
  const aesAuto = await autoDecryptPlayerPayloadAsync(aesHtml, { baseUrl: 'https://player.example.net' });
  assert.ok(aesAuto.methodsUsed.includes('cryptojs-aes'));
  assert.ok(aesAuto.streamUrls.includes(plainStream));

  // 2. player_aaaa encrypt=1 (URI) and encrypt=2 (base64 + URI)
  const uriMacUrl = encodeURIComponent('https://vod.mac.test/2025/plain.m3u8');
  assert.equal(
    extractPlayerAaaaUrl(`<script>var player_aaaa={"flag":"play","encrypt":1,"url":"${uriMacUrl}"};</script>`)?.url,
    'https://vod.mac.test/2025/plain.m3u8'
  );
  const encodedMacUrl = Buffer.from(encodeURIComponent('https://vod.mac.test/2025/index.m3u8')).toString('base64');
  const macHtml = `<script>var player_aaaa={"flag":"play","encrypt":2,"url":"${encodedMacUrl}"};</script>`;
  assert.equal(extractPlayerAaaaUrl(macHtml)?.url, 'https://vod.mac.test/2025/index.m3u8');

  // 3. StreamTape botlink & single-slash decoy filtering
  const stHtml = `
    <script>
      document.getElementById('norobotlink').innerHTML = '/streamtape.com/get_video?id=decoy';
      document.getElementById('botlink').innerHTML = '//strtape.cloud/get_video?id=REAL1&expires=1799' + ('abcde&token=REALTOK').substring(5);
    </script>
  `;
  assert.equal(
    extractStreamTapeUrl(stHtml),
    'https://strtape.cloud/get_video?id=REAL1&expires=1799&token=REALTOK&stream=1'
  );

  // 4. Ranking filters out .txt & same-host /stream/ proxies when external .m3u8 exists
  const ranked = rankAndFilterExtractedStreams(
    [
      'https://embed.test/stream/abc/master.m3u8',
      'https://cdn.other.test/hls/master.txt',
      'https://cdn.external.test/hls/master.m3u8',
    ],
    'https://embed.test'
  );
  assert.deepEqual(ranked, ['https://cdn.external.test/hls/master.m3u8']);
});

test('verifySitePlaybackWorkflow searches movie, decrypts rotating dynamicPlayer & data-api (ab=0), verifies disguised .png 0x47 segment & returns site patch', async () => {
  const site = createBaseMockSite();

  const detailHtml = `
    <html>
      <head><title>ABC-100 Sample Movie - MockEncVod</title></head>
      <body>
        <h1>ABC-100 Sample Movie</h1>
        <button class="switch-source" data-source="9001" data-id="1">F4</button>
        <button class="switch-source" data-source="9001" data-id="2">FL</button>
        <script>
          window.__pt = "pt_init_1";
          window.__pk = "secretKey";
          function xorDecrypt(s, k) {
            var b = atob(s), r = '';
            for (var i = 0; i < b.length; i++) r += String.fromCharCode(b.charCodeAt(i) ^ k.charCodeAt(i % k.length));
            return r;
          }
          function loadPlayer() {
            $.post('/ajax/player', { episode: ep, filmId: id, pt: window.__pt }, function(res) {
              if (res.next_pt) window.__pt = res.next_pt;
              if (res.next_pk) window.__pk = res.next_pk;
              var html = xorDecrypt(res.player_enc, window.__pk);
            });
          }
        </script>
      </body>
    </html>
  `;

  const xorEncode = (text: string, key: string): string =>
    Buffer.from(
      Array.from(text).map((ch, idx) => ch.charCodeAt(0) ^ key.charCodeAt(idx % key.length))
    ).toString('base64');

  const flEmbedUrl = 'https://ryderjet.example.net/v/fl999';
  const f4EmbedUrl = 'https://f4scdn.example.net/e/f4888';

  const mockFetcher: VerifierFetcher = async (url, opts) => {
    if (url.endsWith('/ajax/search') && opts?.method === 'POST') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          results: [
            { title: 'ABC-100 Sample Movie', code: 'abc-100', slug: 'abc-100', poster: 'https://mockvod.example.com/p/1.jpg' },
          ],
        }),
      };
    }

    if (url === 'https://mockvod.example.com/v/abc-100') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: detailHtml,
        setCookies: ['session_gate=ok123; Path=/; HttpOnly'],
      };
    }

    if (url === 'https://mockvod.example.com/ajax/player' && opts?.method === 'POST') {
      const ep = opts.body?.episode;
      if (ep === '2') {
        return {
          finalUrl: url,
          status: 200,
          contentType: 'application/json',
          text: JSON.stringify({
            player_enc: xorEncode(`<iframe src="${flEmbedUrl}"></iframe>`, 'secretKey'),
            next_pt: 'pt_step_2',
            next_pk: 'secretKey2',
          }),
        };
      }
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          player_enc: xorEncode(`<iframe src="${f4EmbedUrl}"></iframe>`, 'secretKey2'),
          next_pt: 'pt_step_3',
          next_pk: 'secretKey3',
        }),
      };
    }

    if (url === flEmbedUrl) {
      // Packed RyderJet page exposing external m3u8
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<script>var links={"hls2":"https://cdn-fl.example.net/stream/master.m3u8"};</script>`,
      };
    }

    if (url === f4EmbedUrl) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<div id="player" data-api="/api/embed/f4888"></div>`,
      };
    }

    if (url.startsWith('https://f4scdn.example.net/api/embed/f4888')) {
      if (!url.includes('ab=0')) {
        return {
          finalUrl: url,
          status: 403,
          contentType: 'application/json',
          text: JSON.stringify({ adblock: true }),
        };
      }
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          src: 'https://f4splay.example.net/hls/playlist.txt',
          type: 'hls',
        }),
      };
    }

    if (url === 'https://cdn-fl.example.net/stream/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\nseg0.ts\n',
      };
    }

    if (url === 'https://cdn-fl.example.net/stream/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }

    if (url === 'https://f4splay.example.net/hls/playlist.txt') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/plain',
        text: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1200000\n720p/index.txt\n',
      };
    }

    if (url === 'https://f4splay.example.net/hls/720p/index.txt') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/plain',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\nseg_00000.png\n',
      };
    }

    if (url === 'https://f4splay.example.net/hls/720p/seg_00000.png') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'image/png',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0xaa, 0xbb, 0xcc]),
      };
    }

    return { finalUrl: url, status: 404, contentType: 'text/plain', text: 'not found' };
  };

  const result = await verifySitePlaybackWorkflow(site, mockFetcher, { query: 'ABC-100' });
  assert.equal(result.verification.status, 'playable');
  assert.equal(result.verification.playableCount, 2);
  assert.equal(result.verification.capturedCookies, 'session_gate=ok123');
  assert.ok(result.verification.routes.some((r) => r.segmentMagic === 'ts-clean'));
  assert.ok(result.verification.routes.some((r) => r.segmentMagic === 'ts-disguised-mime'));
  assert.equal(result.verification.suggestedSitePatch?.autoCookie, 'session_gate=ok123');
  assert.equal(result.verification.suggestedSitePatch?.dynamicPlayer?.endpoint, '/ajax/player');
});

test('verifySitePlaybackWorkflow invokes browser sniff fallback when static HTTP decryption finds zero playable routes', async () => {
  const site = createBaseMockSite();
  const mockFetcher: VerifierFetcher = async (url) => {
    if (url === 'https://mockvod.example.com/v/abc-100') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<html><body><div id="obfuscated-player">loading...</div></body></html>',
      };
    }
    if (url === 'https://sniffed-cdn.example.net/live/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\nchunk0.ts\n',
      };
    }
    if (url === 'https://sniffed-cdn.example.net/live/chunk0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const result = await verifySitePlaybackWorkflow(site, mockFetcher, {
    detailUrl: 'https://mockvod.example.com/v/abc-100',
    onBrowserSniffFallback: async () => ({
      used: true,
      available: true,
      cookies: 'cf_clearance=demo_cookie_val',
      userAgent: 'Mozilla/5.0 Test',
      capturedApis: [{ url: 'https://mockvod.example.com/api/get_link', method: 'POST', keys: ['src'] }],
      streams: [
        {
          streamUrl: 'https://sniffed-cdn.example.net/live/master.m3u8',
          streamType: 'hls',
          referer: 'https://mockvod.example.com/v/abc-100',
          serverLabel: 'Playwright 捕获主线',
        },
      ],
      logs: ['Playwright captured 1 stream'],
    }),
  });

  assert.equal(result.verification.usedBrowserSniff, true);
  assert.equal(result.verification.status, 'playable');
  assert.equal(result.verification.playableCount, 1);
  assert.equal(result.verification.bestStreamUrl, 'https://sniffed-cdn.example.net/live/master.m3u8');
  assert.equal(result.verification.capturedCookies, 'cf_clearance=demo_cookie_val');
  assert.equal(result.verification.suggestedSitePatch?.autoCookie, undefined);
});

test('decodeCapacitorBinaryData and unwrapBmpDisguisedTs strip BMP wrapper before MPEG-TS sync bytes', () => {
  const raw = new Uint8Array(256);
  raw[0] = 0x42; // 'B'
  raw[1] = 0x4d; // 'M'
  raw[54] = 0x47;
  raw[54 + 188] = 0x47;
  raw[55] = 0x40;

  const b64 = Buffer.from(raw).toString('base64');
  const decoded = decodeCapacitorBinaryData(b64);
  assert.equal(decoded.byteLength, 256);

  const unwrapped = unwrapBmpDisguisedTs(decoded);
  assert.equal(unwrapped[0], 0x47);
  assert.equal(unwrapped.byteLength, 256 - 54);
});

test('buildHlsNativeHeaders constructs Referer/Origin/Cookie and exclusive rangeEnd header', () => {
  const hdrs = buildHlsNativeHeaders({
    captured: {
      referer: 'https://ryderjet.com/v/abc',
      cookie: 'cf_gate=1',
      userAgent: 'TestUA/1.0',
    },
    rangeStart: 0,
    rangeEnd: 1024,
    includeReferer: true,
  });
  assert.equal(hdrs['Referer'], 'https://ryderjet.com/v/abc');
  assert.equal(hdrs['Origin'], 'https://ryderjet.com');
  assert.equal(hdrs['Cookie'], 'cf_gate=1');
  assert.equal(hdrs['User-Agent'], 'TestUA/1.0');
  assert.equal(hdrs['Range'], 'bytes=0-1023');

  const stripped = buildHlsNativeHeaders({
    captured: { referer: 'https://ryderjet.com/', origin: 'https://ryderjet.com' },
    includeReferer: false,
  });
  assert.equal(stripped['Referer'], undefined);
  assert.equal(stripped['Origin'], undefined);
});

test('CapacitorHlsLoader loads playlists/segments via native client, strips BMP, and retries 403 without Referer', async () => {
  const tsPayload = new Uint8Array(240);
  tsPayload[0] = 0x42;
  tsPayload[1] = 0x4d;
  tsPayload[32] = 0x47;
  tsPayload[32 + 188] = 0x47;
  const tsB64 = Buffer.from(tsPayload).toString('base64');

  const seenCalls: Array<{ url: string; referer?: string; responseType?: string }> = [];
  const LoaderCls = createCapacitorHlsLoaderClass(
    { referer: 'https://ryderjet.com/', cookie: 'k=v' },
    {
      get: async (opts) => {
        seenCalls.push({
          url: opts.url,
          referer: opts.headers?.['Referer'],
          responseType: opts.responseType,
        });
        if (opts.url.endsWith('master.m3u8')) {
          return {
            status: 200,
            url: opts.url,
            headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
            data: '#EXTM3U\n#EXT-X-TARGETDURATION:6\nseg0.png\n',
          };
        }
        if (opts.headers?.['Referer']) {
          return {
            status: 403,
            url: opts.url,
            headers: {} as Record<string, string>,
            data: '',
          };
        }
        return {
          status: 200,
          url: opts.url,
          headers: { 'Content-Type': 'image/png' },
          data: tsB64,
        };
      },
    }
  );

  const playlistLoader = new LoaderCls({});
  const playlistText = await new Promise<string>((resolve, reject) => {
    playlistLoader.load(
      { url: 'https://cdn.example.com/master.m3u8', responseType: 'text' } as never,
      { timeout: 5000 } as never,
      {
        onSuccess: (resp) => resolve(String(resp.data || '')),
        onError: (err) => reject(new Error(err.text)),
        onTimeout: () => reject(new Error('timeout')),
      }
    );
  });
  assert.match(playlistText, /^#EXTM3U/);

  const segLoader = new LoaderCls({});
  const segBuf = await new Promise<ArrayBuffer>((resolve, reject) => {
    segLoader.load(
      { url: 'https://cdn2.example.com/seg0.png', responseType: 'arraybuffer' } as never,
      { timeout: 5000 } as never,
      {
        onSuccess: (resp) => resolve(resp.data as ArrayBuffer),
        onError: (err) => reject(new Error(err.text)),
        onTimeout: () => reject(new Error('timeout')),
      }
    );
  });
  const segBytes = new Uint8Array(segBuf);
  assert.equal(segBytes[0], 0x47);
  assert.equal(segBytes.byteLength, 240 - 32);
  assert.equal(seenCalls.length, 3);
  assert.equal(seenCalls[1].referer, 'https://ryderjet.com/');
  assert.equal(seenCalls[2].referer, undefined);
});

test('CapacitorHlsLoader rejects HTML responses instead of passing HTML to hls.js', async () => {
  const LoaderCls = createCapacitorHlsLoaderClass(undefined, {
    get: async (opts) => ({
      status: 200,
      url: opts.url,
      headers: { 'Content-Type': 'text/plain' },
      data: '<!DOCTYPE html><html><body>Access Denied</body></html>',
    }),
  });
  const loader = new LoaderCls({});
  const errCode = await new Promise<number>((resolve) => {
    loader.load(
      { url: 'https://cdn.example.com/master.m3u8', responseType: 'text' } as never,
      { timeout: 5000 } as never,
      {
        onSuccess: () => resolve(200),
        onError: (err) => resolve(err.code),
        onTimeout: () => resolve(-1),
      }
    );
  });
  assert.equal(errCode, 502);
});

test('isAntiBotChallengeHtml and isSearchCaptchaPage detect Checking your browser interstitial pages', () => {
  const cfInterstitial =
    '<!DOCTYPE html><html><head><title>Checking your browser...</title></head><body><script>window._cf_chl_opt={};</script></body></html>';
  assert.equal(isAntiBotChallengeHtml(cfInterstitial), true);
  assert.equal(isSearchCaptchaPage(cfInterstitial), true);
  assert.equal(isAntiBotChallengeHtml('<html><head><title>Home</title></head><body>Normal content</body></html>'), false);
});

test('detectDynamicPlayerConfig detects expanded AJAX episode endpoints and attributes', () => {
  const html = `
    <div class="btn-player" data-film="9876" data-ep="2">Server 1</div>
    <script>
      $.post('/ajax/episode', { filmId: $(this).data('film'), episode: $(this).data('ep') });
    </script>
  `;
  const cfg = detectDynamicPlayerConfig(html);
  assert.ok(cfg);
  assert.equal(cfg.endpoint, '/ajax/episode');
  assert.equal(cfg.filmIdAttr, 'data-film');
  assert.equal(cfg.episodeAttr, 'data-ep');
  assert.equal(cfg.serverButtonSelector, '.btn-player, .episode-item, .server-item');
});

test('SEARCH_CARD_SELECTORS includes expanded CMS card classes', () => {
  for (const sel of ['.tray-item', '.episode-item', '.item-video', '.thumb-block', '.movie-box']) {
    assert.ok(SEARCH_CARD_SELECTORS.includes(sel), `missing selector ${sel}`);
  }
});

test('generateKotlinProvider emits CloudflareKiller interceptor fallback cleanly', () => {
  const site = createBaseMockSite();
  const kt = generateKotlinProvider(site, {
    name: 'Test Repo',
    description: 'desc',
    author: 'Tester',
    repositoryUrl: 'https://github.com/example/repo',
    baseRawUrl: 'https://raw.githubusercontent.com/example/repo/main',
    manifestVersion: 1,
    apiVersion: 1,
  });
  assert.ok(kt.includes('import com.lagradost.cloudstream3.network.CloudflareKiller'));
  assert.ok(kt.includes('private val cfKiller by lazy { CloudflareKiller() }'));
  assert.ok(kt.includes('private fun isCloudflareChallenge(code: Int, body: String): Boolean'));
  assert.ok(kt.includes('interceptor = cfKiller'));
});

test('search filters out Advertise banner links and /search URL false hits while matching code suffixes', () => {
  assert.equal(isAdOrNoiseTitle('Advertise on Example: your banner here'), true);
  assert.equal(isAdOrNoiseTitle('Contact Us'), true);
  assert.equal(isAdOrNoiseTitle('JUL-920 Full Feature Film'), false);

  assert.equal(urlMatchesDetailQuery('https://example.com/search/jul-920-rm', 'JUL-920-RM'), false);
  assert.equal(urlMatchesDetailQuery('https://example.com/movie/jul-920-full', 'JUL-920-RM'), true);

  assert.equal(matchesSearchQuery('JUL-920 Full Feature', 'JUL-920-RM'), true);

  const html = `
    <div class="search-item"><a href="/advertise" title="Advertise on Example: your banner here">Advertise on Example: your banner here</a></div>
    <div class="search-item"><a href="/search/jul-920-rm" title="Advertise on Example: your banner here">Advertise on Example: your banner here</a></div>
    <div class="search-item"><a href="/movie/jul-920" title="JUL-920 Full Feature">JUL-920 Full Feature</a></div>
  `;
  const parsed = parseSearchResponse(html, 'https://example.com/search/jul-920-rm', 'https://example.com', 'JUL-920-RM');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].title, 'JUL-920 Full Feature');
  assert.equal(parsed.directMatchCount, 1);
});

test('isLikelyAdOrPreviewStreamUrl and rankAndFilterExtractedStreams drop ad/preview URLs when real media exists', () => {
  assert.equal(isLikelyAdOrPreviewStreamUrl('https://ads.example.com/preroll/promo.mp4'), true);
  assert.equal(isLikelyAdOrPreviewStreamUrl('https://cdn.example.com/trailer/clip_trailer.m3u8'), true);
  assert.equal(isLikelyAdOrPreviewStreamUrl('https://cdn.example.net/hls2/feature/master.m3u8'), false);

  const ranked = rankAndFilterExtractedStreams(
    [
      'https://ads.example.com/preroll/spot.mp4',
      'https://cdn.example.com/preview/short_preview.m3u8',
      'https://cdn.example.net/hls2/feature/master.m3u8',
    ],
    'https://embed.example.com/e/123'
  );
  assert.deepEqual(ranked, ['https://cdn.example.net/hls2/feature/master.m3u8']);
});

test('verifyStreamPlayability retries HTTP 502 playlist without Referer, picks highest bandwidth, and computes duration', async () => {
  const seenReferers: Array<string | undefined> = [];
  const fetcher: VerifierFetcher = async (url, opts) => {
    if (url === 'https://cdn.example.net/master.m3u8') {
      seenReferers.push(opts?.headers?.['Referer']);
      if (opts?.headers?.['Referer']) {
        return { finalUrl: url, status: 502, contentType: 'text/plain', text: 'Bad Gateway' };
      }
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2500000\nhigh.m3u8\n',
      };
    }
    if (url === 'https://cdn.example.net/high.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:120,\nseg0.ts\n#EXTINF:180,\nseg1.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url === 'https://cdn.example.net/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const res = await verifyStreamPlayability(
    {
      serverLabel: 'CDN线路',
      streamUrl: 'https://cdn.example.net/master.m3u8',
      decryptionChain: ['direct-scan'],
      headers: { referer: 'https://trailerhg.xyz/', userAgent: 'TestUA' },
      source: 'http-decrypt',
    },
    fetcher
  );

  assert.equal(res.playable, true);
  assert.equal(res.subPlaylistUrl, 'https://cdn.example.net/high.m3u8');
  assert.equal(res.durationSeconds, 300);
  assert.equal(res.segmentCount, 2);
  assert.equal(res.isShortClip, false);
  assert.equal(res.isAdSuspect, false);
  assert.equal(res.capturedHeaders.referer, undefined);
  assert.match(res.statusText, /5:00/);
  assert.equal(formatDurationLabel(3665), '1:01:05');
  assert.ok(seenReferers.length >= 2);
});

test('verifySitePlaybackWorkflow prefers full-length stream over short pre-roll ad and triggers browser sniff if only ad found', async () => {
  const site = createBaseMockSite();
  let sniffCalled = false;
  const fetcher: VerifierFetcher = async (url) => {
    if (url === 'https://mockvod.example.com/v/abc-100') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<script>var s = "https://cdn-short.example.net/spot.m3u8";</script>',
      };
    }
    if (url === 'https://cdn-short.example.net/spot.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXTINF:15,\ns0.ts\n#EXTINF:10,\ns1.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url === 'https://cdn-full.example.net/feature.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXTINF:360,\nf0.ts\n#EXTINF:360,\nf1.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url.endsWith('.ts')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const result = await verifySitePlaybackWorkflow(site, fetcher, {
    detailUrl: 'https://mockvod.example.com/v/abc-100',
    onBrowserSniffFallback: async () => {
      sniffCalled = true;
      return {
        used: true,
        available: true,
        capturedApis: [],
        streams: [
          {
            streamUrl: 'https://cdn-full.example.net/feature.m3u8',
            streamType: 'hls',
            serverLabel: '正片抓流',
          },
        ],
        logs: ['found full feature'],
      };
    },
  });

  assert.equal(sniffCalled, true);
  assert.equal(result.verification.bestStreamUrl, 'https://cdn-full.example.net/feature.m3u8');
  assert.equal(result.verification.routes[0].isAdSuspect, false);
  assert.equal(result.verification.routes[1].isAdSuspect, true);
  assert.match(result.verification.summaryText, /1 条正片/);
});

test('isLikelyAdOrPreviewStreamUrl catches sample subdomains and preview/litevideo/freepv paths', () => {
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://sample.example-cdn.com/sample/studio/item-252.mp4'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://cc3001.example.com/litevideo/freepv/a/ab/abw252_mhb_w.mp4'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://cdn.example.com/previews/clip-01.mp4'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://cdn.example.com/trailers/item.m3u8'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://tencc3001.dmm.co.jp/pv/LQweRjcsTKW3dHtQlYT6IWieD2tQ'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://cc3001.dmm.co.jp/pv/abw252_mhb_w.mp4'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://cdn.example.com/pv/promo-01.mp4'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://awscc3001.r18.com/clip/foo.mp4'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://sample.mgstage.com/clip/bar.mp4'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://mirror-cdn.example.net/files/abw252_mhb_w.mp4'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://cdn.example.net/demo/intro.m3u8'),
    true
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://custom-bad.example.xyz/v/123.mp4', ['custom-bad.example.xyz']),
    true
  );
  assert.deepEqual(
    extractNonUniversalIgnoredStreamHosts(
      [
        'https://tencc3001.dmm.co.jp/pv/LQweRjcsTKW3dHtQlYT6IWieD2tQ',
        'https://custom-bad.example.xyz/v/123.mp4',
        'https://media.example.net/hls2/bad.m3u8',
      ],
      ['https://media.example.net/hls2/feature-master.m3u8']
    ),
    ['custom-bad.example.xyz']
  );
  assert.equal(
    isLikelyAdOrPreviewStreamUrl('https://media.example.net/hls2/feature-master.m3u8'),
    false
  );
});

test('8.4 MB MP4 is classified as short/sample suspect and does not count as full-length feature', async () => {
  const ftypBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const res = await verifyStreamPlayability(
    {
      serverLabel: '详情页直解',
      streamUrl: 'https://cdn.example.net/media/clip-8mb.mp4',
      streamType: 'mp4',
      decryptionChain: ['direct-scan'],
      headers: { referer: 'https://mockvod.example.com/item-1' },
      source: 'http-decrypt',
    },
    async (url) => ({
      finalUrl: url,
      status: 206,
      contentType: 'video/mp4',
      text: '',
      bytes: ftypBytes,
      contentLength: 8_400_000,
    })
  );

  assert.equal(res.playable, true);
  assert.equal(res.isShortClip, true);
  assert.equal(res.isAdSuspect, true);
  assert.match(res.statusText, /疑似广告\/短片/);
  assert.match(res.statusText, /8\.0 MB/);
});

test('verifyPlayableStreamsForDetailPage skips sample MP4, scans >2 scripts, and parses non-JSON HTML AJAX iframe', async () => {
  const site = createBaseMockSite();
  const requestedScripts: string[] = [];

  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === 'https://mockvod.example.com/item-252') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `
          <html><head><title>ITEM-252</title></head><body>
            <h1>ITEM-252 Feature</h1>
            <video src="https://sample.example-cdn.com/sample/studio/item-252.mp4"></video>
            <button class="switch-source" data-source="252" data-id="1">FL</button>
            <script src="/js/app.js"></script>
            <script src="/js/common.js"></script>
            <script src="/js/custom.js"></script>
            <script src="/js/watch.js"></script>
          </body></html>
        `,
      };
    }
    if (url.includes('/js/')) {
      requestedScripts.push(url);
      if (url.endsWith('/js/watch.js')) {
        return {
          finalUrl: url,
          status: 200,
          contentType: 'application/javascript',
          text: `function loadPlayer(f, e) { $.post('/ajax/source', { filmId: f, episode: e }); }`,
        };
      }
      return { finalUrl: url, status: 200, contentType: 'application/javascript', text: '// noop' };
    }
    if (url === 'https://mockvod.example.com/ajax/source' && init?.method === 'POST') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<iframe src="https://embed.example.net/player/252"></iframe>`,
      };
    }
    if (url === 'https://embed.example.net/player/252') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<script>const hls = "https://cdn-full.example.net/hls/item-252.m3u8";</script>`,
      };
    }
    if (url === 'https://cdn-full.example.net/hls/item-252.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXTINF:420,\nf0.ts\n#EXTINF:420,\nf1.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url.endsWith('.ts')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification, logs } = await verifyPlayableStreamsForDetailPage(
    site,
    'https://mockvod.example.com/item-252',
    fetcher
  );

  assert.equal(requestedScripts.includes('https://mockvod.example.com/js/watch.js'), true);
  assert.equal(verification.bestStreamUrl, 'https://cdn-full.example.net/hls/item-252.m3u8');
  assert.equal(verification.routes[0].isAdSuspect, false);
  assert.match(verification.summaryText, /1 条正片/);
  assert.equal(logs.some((l) => l.includes('动态接口解密')), true);
});

test('verifyPlayableStreamsForDetailPage falls back to probing /ajax/player when buttons exist without static script config', async () => {
  const site = createBaseMockSite();
  let ajaxCalled = false;

  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === 'https://mockvod.example.com/item-999') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `
          <html><body>
            <h1>ITEM-999</h1>
            <button class="switch-source" data-source="999" data-id="2">ST</button>
          </body></html>
        `,
      };
    }
    if (url === 'https://mockvod.example.com/ajax/player' && init?.method === 'POST') {
      ajaxCalled = true;
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          embed: 'https://embed.example.net/e/999',
        }),
      };
    }
    if (url === 'https://embed.example.net/e/999') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<script>var file = "https://cdn-full.example.net/hls/999.m3u8";</script>`,
      };
    }
    if (url === 'https://cdn-full.example.net/hls/999.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXTINF:600,\ns0.ts\n#EXTINF:600,\ns1.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url.endsWith('.ts')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification } = await verifyPlayableStreamsForDetailPage(
    site,
    'https://mockvod.example.com/item-999',
    fetcher
  );

  assert.equal(ajaxCalled, true);
  assert.equal(verification.bestStreamUrl, 'https://cdn-full.example.net/hls/999.m3u8');
  assert.equal(verification.suggestedSitePatch?.dynamicPlayer?.endpoint, '/ajax/player');
  assert.match(verification.summaryText, /1 条正片/);
});

test('verifyPlayableStreamsForDetailPage recovers from 404 /v/ URL, extracts full metadata, and defaults to mobile UA', async () => {
  const { DEFAULT_VERIFIER_UA } = await import('./playbackVerifier');
  assert.match(DEFAULT_VERIFIER_UA, /Android/i);
  assert.match(DEFAULT_VERIFIER_UA, /Mobile/i);

  const site = {
    id: 'sextb-test',
    enabled: true,
    sourceMode: 'live' as const,
    name: 'Demo',
    internalName: 'Demo',
    mainUrl: 'https://demo.example.net',
    description: '',
    language: 'en',
    iconUrl: '',
    tvTypes: ['Movie' as const],
    cmsType: 'Custom',
    searchUrlTemplate: '/ajax/search',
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
    categories: [],
    streamHints: { hasM3u8: true, hasMp4: false, iframeHosts: [], playerPattern: '' },
    sampleItems: [],
    matchedCardCount: 0,
    version: 1,
    status: 1 as const,
    warnings: [],
    extractedAt: new Date().toISOString(),
  };

  let requestedUa = '';
  const fetcher: VerifierFetcher = async (url, opts) => {
    requestedUa = opts?.headers?.['User-Agent'] || requestedUa;
    if (url === 'https://demo.example.net/v/sdmm-248-rm') {
      return {
        finalUrl: url,
        status: 404,
        contentType: 'text/html',
        text: '<html><body>404 Not Found</body></html>',
      };
    }
    if (url === 'https://demo.example.net/sdmm-248-rm') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `
          <html>
            <head>
              <meta property="og:image" content="https://cdn.example.net/covers/sdmm-248.jpg" />
              <script type="application/ld+json">
                {"@context":"https://schema.org","@type":"VideoObject","name":"SDMM-248 Sample Feature","duration":"PT2H5M","datePublished":"2026-08-01","description":"A full length sample description for verifying adaptive synopsis card rendering cleanly on mobile screens."}
              </script>
            </head>
            <body>
              <h1>SDMM-248 Sample Feature</h1>
              <table>
                <tr><th>Director</th><td>Takeshi Yamada</td></tr>
                <tr><th>Actress</th><td><a href="/a/1">Hana Sato</a>, <a href="/a/2">Mina Ito</a></td></tr>
                <tr><th>Studio</th><td>SOD Create</td></tr>
                <tr><th>Genre</th><td>Drama, Comedy</td></tr>
              </table>
              <script>var streamUrl = "https://cdn-main.example.net/hls/sdmm248/master.m3u8";</script>
            </body>
          </html>
        `,
      };
    }
    if (url === 'https://cdn-main.example.net/hls/sdmm248/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXTINF:600,\ns0.ts\n#EXTINF:600,\ns1.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url.endsWith('.ts')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification, logs } = await verifyPlayableStreamsForDetailPage(
    site,
    'https://demo.example.net/v/sdmm-248-rm',
    fetcher
  );

  assert.match(requestedUa, /Android/i);
  assert.equal(verification.testedDetailUrl, 'https://demo.example.net/sdmm-248-rm');
  assert.equal(verification.playableCount, 1);
  assert.equal(verification.testedMetadata?.posterUrl, 'https://cdn.example.net/covers/sdmm-248.jpg');
  assert.equal(verification.testedMetadata?.code, 'SDMM-248');
  assert.equal(verification.testedMetadata?.duration, '2:05:00');
  assert.equal(verification.testedMetadata?.director, 'Takeshi Yamada');
  assert.equal(verification.testedMetadata?.studio, 'SOD Create');
  assert.deepEqual(verification.testedMetadata?.actors, ['Hana Sato', 'Mina Ito']);
  assert.deepEqual(verification.testedMetadata?.genres, ['Drama', 'Comedy']);
  assert.ok(logs.some((l) => l.includes('已自动修正路径')));
  assert.ok(logs.some((l) => l.includes('总耗时')));
});

test('verifyPlayableStreamsForDetailPage handles non-standard script names, nested dynamic JSON, and CSRF headers', async () => {
  const site = createBaseMockSite();
  site.dynamicPlayer = undefined;
  let seenCsrf = '';
  let altPayloadSeen = false;

  const embedUrl = 'https://embed.example.net/v/nested-1';
  const streamUrl = 'https://cdn.example.net/nested/master.m3u8';
  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === 'https://demo.example.net/nested-1') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `
          <html>
            <head>
              <meta name="csrf-token" content="csrf_tok_99" />
              <script src="/js/site.min.js"></script>
            </head>
            <body>
              <h1>Nested Demo</h1>
              <button class="switch-source" data-source="555" data-id="1">FL</button>
              <button class="switch-source" data-source="555" data-id="2">ST</button>
            </body>
          </html>`,
      };
    }
    if (url === 'https://demo.example.net/js/site.min.js') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/javascript',
        text: `window.__pt="t0";window.__pk="k0";function load(ep,f){$.post('/ajax/player',{episode:ep,filmId:f,pt:window.__pt},function(r){});}`,
      };
    }
    if (url === 'https://demo.example.net/ajax/player' && init?.method === 'POST') {
      seenCsrf = init.headers?.['X-CSRF-TOKEN'] || '';
      if (init.body?.episode === '1') {
        return {
          finalUrl: url,
          status: 200,
          contentType: 'application/json',
          text: JSON.stringify({
            status: true,
            data: {
              next_pt: 't1',
              next_pk: 'k1',
              player_enc: Buffer.from(
                `<iframe src="${embedUrl}"></iframe>`
                  .split('')
                  .map((ch, i) => String.fromCharCode(ch.charCodeAt(0) ^ 'k0'.charCodeAt(i % 2)))
                  .join(''),
                'latin1'
              ).toString('base64'),
            },
          }),
        };
      }
      if (init.body?.source) {
        altPayloadSeen = true;
      }
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({ status: false, message: 'token expired' }),
      };
    }
    if (url === embedUrl) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<script>var s="${streamUrl}";</script>`,
      };
    }
    if (url === streamUrl) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\nseg0.ts\n',
      };
    }
    if (url === 'https://cdn.example.net/nested/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification, logs } = await verifyPlayableStreamsForDetailPage(
    site,
    'https://demo.example.net/nested-1',
    fetcher
  );

  assert.equal(seenCsrf, 'csrf_tok_99');
  assert.equal(altPayloadSeen, false);
  assert.equal(verification.playableCount, 1);
  assert.equal(verification.bestStreamUrl, streamUrl);
  assert.ok(logs.some((l) => l.includes('keys=[status,message]') && l.includes('token expired')));
});

test('adaptive script memory races 8 scripts, learns winning script, and reuses it on next video', async () => {
  const origin = 'https://adaptive-learn.example.net';
  clearLearnedSitePlayerMemory(origin);
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = undefined;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const fetchedScriptsVideo1: string[] = [];
  const fetchedScriptsVideo2: string[] = [];
  let activeVideo = 1;

  const xorEnc = (plain: string, key: string) =>
    Buffer.from(
      plain
        .split('')
        .map((ch, i) => String.fromCharCode(ch.charCodeAt(0) ^ key.charCodeAt(i % key.length)))
        .join(''),
      'latin1'
    ).toString('base64');

  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === `${origin}/v1` || url === `${origin}/v2`) {
      const id = url.endsWith('/v1') ? '101' : '202';
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `
          <html>
            <head>
              <script src="/js/noise-1.js"></script>
              <script src="/js/noise-2.js"></script>
              <script src="/js/player-core.js"></script>
              <script src="/js/slow-dead.js"></script>
              <script src="/js/noise-3.js"></script>
              <script src="/js/noise-4.js"></script>
              <script src="/js/noise-5.js"></script>
              <script src="/js/noise-6.js"></script>
            </head>
            <body>
              <h1>Adaptive ${id}</h1>
              <button class="switch-source" data-source="${id}" data-id="1">FL</button>
            </body>
          </html>`,
      };
    }
    if (url.includes('/js/')) {
      (activeVideo === 1 ? fetchedScriptsVideo1 : fetchedScriptsVideo2).push(url);
      if (url.endsWith('/slow-dead.js')) {
        await sleep(900);
        return { finalUrl: url, status: 504, contentType: 'text/plain', text: '' };
      }
      if (url.endsWith('/player-core.js')) {
        await sleep(15);
        return {
          finalUrl: url,
          status: 200,
          contentType: 'application/javascript',
          text: `window.__pt="t0";window.__pk="k0";function go(ep,f){$.post('/ajax/player',{episode:ep,filmId:f,pt:window.__pt},function(r){});}`,
        };
      }
      await sleep(25);
      return { finalUrl: url, status: 200, contentType: 'application/javascript', text: 'console.log(1);' };
    }
    if (url === `${origin}/ajax/player` && init?.method === 'POST') {
      const embedUrl = `https://embed.adaptive.test/${init.body?.filmId || 'x'}`;
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          status: true,
          next_pt: 't1',
          next_pk: 'k1',
          player_enc: xorEnc(`<iframe src="${embedUrl}"></iframe>`, 'k0'),
        }),
      };
    }
    if (url.startsWith('https://embed.adaptive.test/')) {
      const id = url.split('/').pop();
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<script>var s="https://cdn.adaptive.test/${id}/master.m3u8";</script>`,
      };
    }
    if (url.endsWith('/master.m3u8')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:600,\nseg0.ts\n',
      };
    }
    if (url.endsWith('/seg0.ts')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  // First video (cold): races 8 scripts, MUST NOT block 900ms on slow-dead.js
  const t0 = Date.now();
  const r1 = await verifyPlayableStreamsForDetailPage(site, `${origin}/v1`, fetcher);
  const dt1 = Date.now() - t0;
  assert.equal(r1.verification.playableCount, 1);
  assert.equal(r1.verification.scriptCacheStatus, 'learned-new');
  assert.deepEqual(r1.verification.learnedScripts, ['player-core.js']);
  assert.ok(dt1 < 650, `Expected cold race scan to skip 900ms slow script, took ${dt1}ms`);
  assert.ok(fetchedScriptsVideo1.length === 8);
  assert.deepEqual(r1.verification.suggestedSitePatch?.dynamicPlayer?.sourceScriptUrls, [
    `${origin}/js/player-core.js`,
  ]);

  // Second video (warm): skips broad scan completely (0 extra script requests because cached!)
  activeVideo = 2;
  const r2 = await verifyPlayableStreamsForDetailPage(site, `${origin}/v2`, fetcher);
  assert.equal(r2.verification.playableCount, 1);
  assert.equal(r2.verification.scriptCacheStatus, 'memory-hit');
  assert.deepEqual(r2.verification.learnedScripts, ['player-core.js']);
  assert.equal(fetchedScriptsVideo2.length, 0, 'Warm memory hit should make 0 script HTTP requests');

  clearLearnedSitePlayerMemory(origin);
});

test('adaptive script memory self-heals when remembered script becomes stale', async () => {
  const origin = 'https://stale-memory.example.net';
  clearLearnedSitePlayerMemory(origin);
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = {
    endpoint: '/ajax/old-dead',
    method: 'POST',
    filmIdParam: 'filmId',
    episodeParam: 'episode',
    filmIdAttr: 'data-source',
    episodeAttr: 'data-id',
    tokenVar: '__pt',
    tokenParam: 'pt',
    keyVar: '__pk',
    encField: 'player_enc',
    encryption: 'base64-xor',
    serverButtonSelector: '.switch-source[data-source]',
    sourceScriptUrls: [`${origin}/js/old-removed.js`],
    sourceMode: 'script',
  };

  const xorEnc = (plain: string, key: string) =>
    Buffer.from(
      plain
        .split('')
        .map((ch, i) => String.fromCharCode(ch.charCodeAt(0) ^ key.charCodeAt(i % key.length)))
        .join(''),
      'latin1'
    ).toString('base64');

  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === `${origin}/video-9`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `
          <html>
            <head>
              <script src="/js/new-player-v2.js"></script>
            </head>
            <body>
              <h1>Relearned Demo</h1>
              <button class="switch-source" data-source="9" data-id="1">FL</button>
            </body>
          </html>`,
      };
    }
    if (url === `${origin}/js/old-removed.js`) {
      return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
    }
    if (url === `${origin}/js/new-player-v2.js`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/javascript',
        text: `window.__pt="n0";window.__pk="k2";function run(ep,f){$.post('/ajax/new-player',{episode:ep,filmId:f,pt:window.__pt},function(r){});}`,
      };
    }
    if (url === `${origin}/ajax/old-dead`) {
      return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
    }
    if (url === `${origin}/ajax/new-player` && init?.method === 'POST') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          status: true,
          player_enc: xorEnc('<iframe src="https://embed.relearn.test/9"></iframe>', 'k2'),
        }),
      };
    }
    if (url === 'https://embed.relearn.test/9') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<script>var s="https://cdn.relearn.test/9/index.m3u8";</script>',
      };
    }
    if (url === 'https://cdn.relearn.test/9/index.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:600,\nseg0.ts\n',
      };
    }
    if (url === 'https://cdn.relearn.test/9/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/video-9`,
    fetcher
  );
  assert.equal(verification.playableCount, 1);
  assert.equal(verification.scriptCacheStatus, 'fallback-relearned');
  assert.deepEqual(verification.learnedScripts, ['new-player-v2.js']);
  assert.equal(verification.suggestedSitePatch?.dynamicPlayer?.endpoint, '/ajax/new-player');

  clearLearnedSitePlayerMemory(origin);
});

test('pipelined verification exits early without waiting for slow dead sibling embed', async () => {
  const origin = 'https://early-exit.example.net';
  clearLearnedSitePlayerMemory(origin);
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = undefined;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const fetcher: VerifierFetcher = async (url) => {
    if (url === `${origin}/multi`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `
          <html><body>
            <h1>Multi</h1>
            <iframe src="https://fast.embed.test/1"></iframe>
            <iframe src="https://dead.embed.test/2"></iframe>
          </body></html>`,
      };
    }
    if (url === 'https://fast.embed.test/1') {
      await sleep(20);
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<script>var s="https://fast.cdn.test/1/master.m3u8";</script>',
      };
    }
    if (url === 'https://dead.embed.test/2') {
      await sleep(2000);
      return { finalUrl: url, status: 504, contentType: 'text/plain', text: '' };
    }
    if (url === 'https://fast.cdn.test/1/master.m3u8') {
      await sleep(15);
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:600,\nseg0.ts\n',
      };
    }
    if (url === 'https://fast.cdn.test/1/seg0.ts') {
      await sleep(15);
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const t0 = Date.now();
  const { verification } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/multi`,
    fetcher
  );
  const dt = Date.now() - t0;
  assert.equal(verification.playableCount, 1);
  assert.equal(verification.bestStreamUrl, 'https://fast.cdn.test/1/master.m3u8');
  assert.ok(dt < 650, `Expected pipelined early exit < 650ms (vs 2000ms dead embed), got ${dt}ms`);
});

test('HTTP 403 from dynamic player marks challengeExpired and skips broad script rescan', async () => {
  const origin = 'https://expired-403.example.net';
  clearLearnedSitePlayerMemory(origin);
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = {
    endpoint: '/ajax/player',
    method: 'POST',
    filmIdParam: 'filmId',
    episodeParam: 'episode',
    filmIdAttr: 'data-source',
    episodeAttr: 'data-id',
    tokenVar: '__pt',
    tokenParam: 'pt',
    keyVar: '__pk',
    encField: 'player_enc',
    encryption: 'base64-xor',
    serverButtonSelector: '.switch-source[data-source]',
    sourceScriptUrls: [`${origin}/js/sextb.js`],
    sourceMode: 'script',
  };

  let ajaxCalls = 0;
  let noiseScriptFetched = false;
  const fetcher: VerifierFetcher = async (url) => {
    if (url === `${origin}/dldss-588-rm`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `
          <html>
            <head>
              <script src="/js/sextb.js"></script>
              <script src="/js/other-noise.js"></script>
            </head>
            <body>
              <h1>DLDSS-588</h1>
              <button class="switch-source" data-source="1" data-id="1">FL</button>
              <button class="switch-source" data-source="1" data-id="2">SW</button>
              <button class="switch-source" data-source="1" data-id="3">VIP 2</button>
              <button class="switch-source" data-source="1" data-id="4">F4</button>
            </body>
          </html>`,
      };
    }
    if (url === `${origin}/js/sextb.js`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/javascript',
        text: 'window.__pt="t0";window.__pk="k0";$.post("/ajax/player",{episode:ep,filmId:f,pt:window.__pt},r=>{});',
      };
    }
    if (url === `${origin}/js/other-noise.js`) {
      noiseScriptFetched = true;
      return { finalUrl: url, status: 200, contentType: 'application/javascript', text: 'var x=1;' };
    }
    if (url === `${origin}/ajax/player`) {
      ajaxCalls += 1;
      return {
        finalUrl: url,
        status: 403,
        contentType: 'application/json',
        text: '{"error":"forbidden"}',
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification, logs } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/dldss-588-rm`,
    fetcher
  );
  assert.equal(verification.playableCount, 0);
  assert.equal(verification.challengeExpired, true);
  assert.equal(verification.scriptCacheStatus, 'memory-hit');
  assert.equal(noiseScriptFetched, false, 'Should NOT re-scan scripts when server returned HTTP 403');
  assert.ok(ajaxCalls <= 2, `Should stop early after 403 instead of hitting all 4 servers, got ${ajaxCalls}`);
  assert.ok(logs.some((l) => l.includes('HTTP 403') && l.includes('过期')));
  clearLearnedSitePlayerMemory(origin);
});

test('parseAntiBotCookieExpiryMs and getHostSessionStatus distinguish exact vs estimated TTL', () => {
  clearEphemeralHostSessions();
  const baseNow = Date.parse('2026-12-22T10:00:00.000Z');
  assert.equal(
    parseAntiBotCookieExpiryMs(['cf_clearance=abc123; Path=/; Max-Age=1200; HttpOnly'], baseNow),
    baseNow + 1200 * 1000
  );
  assert.equal(
    parseAntiBotCookieExpiryMs(['__cf_bm=xyz; Expires=Tue, 22 Dec 2026 10:15:00 GMT; HttpOnly'], baseNow),
    Date.parse('2026-12-22T10:15:00.000Z')
  );
  assert.equal(parseAntiBotCookieExpiryMs(['theme=dark; Max-Age=86400'], baseNow), undefined);

  const url = 'https://ttl-check.example.net/';
  saveEphemeralHostSession(url, 'cf_clearance=tok', 'MobileUA');
  const est = getHostSessionStatus(url);
  assert.ok(est && est.hasSession && !est.expired && !est.isExactExpiry && est.hasCfClearance);

  const exactExp = Date.now() + 900_000;
  saveEphemeralHostSession(url, 'cf_clearance=tok', 'MobileUA', exactExp);
  const exact = getHostSessionStatus(url);
  assert.ok(exact && exact.hasSession && !exact.expired && exact.isExactExpiry);

  markEphemeralHostSessionExpired(url);
  const expired = getHostSessionStatus(url);
  assert.ok(expired && !expired.hasSession && expired.expired);

  clearEphemeralHostSessions();
});

test('dynamic player tries next_pk fallback, unescapes URL-encoded embed, and logs safe diagnostics on server error text', async () => {
  const origin = 'https://diag-player.example.net';
  clearLearnedSitePlayerMemory(origin);
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = {
    endpoint: '/ajax/player',
    method: 'POST',
    filmIdParam: 'filmId',
    episodeParam: 'episode',
    filmIdAttr: 'data-source',
    episodeAttr: 'data-id',
    tokenVar: '__pt',
    tokenParam: 'pt',
    keyVar: '__pk',
    encField: 'player_enc',
    encryption: 'base64-xor',
    serverButtonSelector: '.switch-source[data-source]',
    sourceMode: 'inline',
  };

  const xorEnc = (plain: string, key: string) =>
    Buffer.from(
      plain
        .split('')
        .map((ch, i) => String.fromCharCode(ch.charCodeAt(0) ^ key.charCodeAt(i % key.length)))
        .join(''),
      'latin1'
    ).toString('base64');

  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === `${origin}/sdam-189-rm`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `
          <html>
            <head><script>window.__pt="t0";window.__pk="stale_key";</script></head>
            <body>
              <h1>SDAM-189</h1>
              <button class="switch-source" data-source="1" data-id="1">FL</button>
              <button class="switch-source" data-source="1" data-id="2">SW</button>
            </body>
          </html>`,
      };
    }
    if (url === `${origin}/ajax/player`) {
      if (init?.body?.episode === '1') {
        // Encrypted with next_pk instead of stale_key AND URL-encoded iframe with protocol-relative src
        return {
          finalUrl: url,
          status: 200,
          contentType: 'application/json',
          text: JSON.stringify({
            status: true,
            next_pk: 'fresh_key',
            player_enc: xorEnc(encodeURIComponent('<iframe src="//embed.diag.test/v1"></iframe>'), 'fresh_key'),
          }),
        };
      }
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({ status: true, player_enc: 'Video unavailable' }),
      };
    }
    if (url === 'https://embed.diag.test/v1') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<script>var s="https://cdn.diag.test/v1/master.m3u8";</script>',
      };
    }
    if (url === 'https://cdn.diag.test/v1/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:600,\nseg0.ts\n',
      };
    }
    if (url === 'https://cdn.diag.test/v1/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification, logs } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/sdam-189-rm`,
    fetcher
  );
  assert.equal(verification.playableCount, 1);
  assert.equal(verification.bestStreamUrl, 'https://cdn.diag.test/v1/master.m3u8');
  assert.ok(logs.some((l) => l.includes('field=player_enc') && l.includes('Video unavailable')));
  clearLearnedSitePlayerMemory(origin);
});

test('dynamic player 403 early-stop logs accurate auth failure message and preview diagnostics', async () => {
  const origin = 'https://auth403.test';
  clearLearnedSitePlayerMemory(origin);
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = {
    endpoint: '/ajax/player',
    method: 'POST',
    serverButtonSelector: '.switch-source[data-source]',
    filmIdAttr: 'data-source',
    episodeAttr: 'data-id',
    filmIdParam: 'filmId',
    episodeParam: 'episode',
    tokenVar: '__pt',
    tokenParam: 'pt',
    keyVar: '__pk',
    encField: 'player_enc',
    encryption: 'base64-xor',
    sourceMode: 'inline',
  };

  const fetcher: VerifierFetcher = async (url) => {
    if (url === `${origin}/dldss-588-rm`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><head><meta name="csrf-token" content="csrf-old"></head><body>
          <script>window.__pt="tok_1";window.__pk="k_1";</script>
          <button class="switch-source" data-source="588" data-id="1">FL</button>
          <button class="switch-source" data-source="588" data-id="2">SW</button>
          <button class="switch-source" data-source="588" data-id="3">VIP 2</button>
          <button class="switch-source" data-source="588" data-id="4">F4</button>
        </body></html>`,
      };
    }
    if (url === `${origin}/ajax/player`) {
      return {
        finalUrl: url,
        status: 403,
        contentType: 'text/html',
        text: '<html><body>Forbidden by edge</body></html>',
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification, logs } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/dldss-588-rm`,
    fetcher
  );
  assert.equal(verification.playableCount, 0);
  assert.equal(verification.challengeExpired, true);
  assert.ok(logs.some((l) => l.includes('HTTP 403') && l.includes('Forbidden by edge')));
  assert.ok(logs.some((l) => l.includes('检测到 HTTP 403 验证失效，已提前中止剩余动态线路探测')));
  assert.ok(!logs.some((l) => l.includes('已验证可播正片，提前中止剩余动态线路探测')));
  clearLearnedSitePlayerMemory(origin);
});

test('dynamic player refreshes detail tokens once on HTTP 403 and succeeds with fresh __pt', async () => {
  const origin = 'https://refresh403.test';
  clearLearnedSitePlayerMemory(origin);
  let detailFetches = 0;
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = {
    endpoint: '/ajax/player',
    method: 'POST',
    serverButtonSelector: '.switch-source[data-source]',
    filmIdAttr: 'data-source',
    episodeAttr: 'data-id',
    filmIdParam: 'filmId',
    episodeParam: 'episode',
    tokenVar: '__pt',
    tokenParam: 'pt',
    keyVar: '__pk',
    encField: 'player_enc',
    encryption: 'plain',
    sourceMode: 'inline',
  };

  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === `${origin}/video-1`) {
      detailFetches += 1;
      const tok = detailFetches === 1 ? 'stale_tok' : 'fresh_tok';
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><head><title>Sample Video Page For Token Refresh Verification</title></head><body>
          <h1>Sample Video 101</h1>
          <p>Normal detail page content exceeding two hundred bytes so the verifier treats the refreshed page response as valid HTML.</p>
          <script>window.__pt="${tok}";</script>
          <button class="switch-source" data-source="101" data-id="1">FL</button>
        </body></html>`,
      };
    }
    if (url === `${origin}/ajax/player`) {
      if (init?.body?.pt === 'stale_tok') {
        return {
          finalUrl: url,
          status: 403,
          contentType: 'text/html',
          text: 'Forbidden',
        };
      }
      if (init?.body?.pt === 'fresh_tok') {
        return {
          finalUrl: url,
          status: 200,
          contentType: 'application/json',
          text: JSON.stringify({
            status: true,
            player_enc: '<iframe src="https://embed.refresh.test/v1"></iframe>',
          }),
        };
      }
    }
    if (url === 'https://embed.refresh.test/v1') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<script>var src="https://cdn.refresh.test/v1/master.m3u8";</script>',
      };
    }
    if (url === 'https://cdn.refresh.test/v1/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:600,\nseg0.ts\n',
      };
    }
    if (url === 'https://cdn.refresh.test/v1/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification, logs } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/video-1`,
    fetcher
  );
  assert.equal(detailFetches, 2);
  assert.equal(verification.playableCount, 1);
  assert.equal(verification.bestStreamUrl, 'https://cdn.refresh.test/v1/master.m3u8');
  assert.ok(logs.some((l) => l.includes('已重新拉取详情页同步最新令牌/CSRF 并重试当前线路')));
  clearLearnedSitePlayerMemory(origin);
});

test('dynamic player auto-bypasses E_ADBLOCK response with ab=0 retry', async () => {
  const origin = 'https://adblock-pass.test';
  clearLearnedSitePlayerMemory(origin);
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = {
    endpoint: '/ajax/player',
    method: 'POST',
    serverButtonSelector: '.switch-source[data-source]',
    filmIdAttr: 'data-source',
    episodeAttr: 'data-id',
    filmIdParam: 'filmId',
    episodeParam: 'episode',
    tokenVar: '__pt',
    tokenParam: 'pt',
    keyVar: '__pk',
    encField: 'player_enc',
    encryption: 'plain',
    sourceMode: 'inline',
  };

  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === `${origin}/dldss-588-rm`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><body>
          <script>window.__pt="t_ab";</script>
          <button class="switch-source" data-source="588" data-id="1">FL</button>
        </body></html>`,
      };
    }
    if (url === `${origin}/ajax/player`) {
      if (init?.body?.ab !== '0') {
        return {
          finalUrl: url,
          status: 200,
          contentType: 'application/json',
          text: JSON.stringify({ status: false, code: 'E_ADBLOCK' }),
        };
      }
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          status: true,
          player_enc: '<iframe src="https://embed.ab.test/v1"></iframe>',
        }),
      };
    }
    if (url === 'https://embed.ab.test/v1') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<script>var src="https://cdn.ab.test/v1/master.m3u8";</script>',
      };
    }
    if (url === 'https://cdn.ab.test/v1/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:600,\nseg0.ts\n',
      };
    }
    if (url === 'https://cdn.ab.test/v1/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification, logs } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/dldss-588-rm`,
    fetcher
  );
  assert.equal(verification.playableCount, 1);
  assert.equal(verification.adblockBlocked, undefined);
  assert.ok(logs.some((l) => l.includes('已通过 E_ADBLOCK')));
  clearLearnedSitePlayerMemory(origin);
});

test('persistent E_ADBLOCK sets adblockBlocked without false challengeExpired or script rescan', async () => {
  const origin = 'https://adblock-hard.test';
  clearLearnedSitePlayerMemory(origin);
  let noiseFetched = false;
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = {
    endpoint: '/ajax/player',
    method: 'POST',
    serverButtonSelector: '.switch-source[data-source]',
    filmIdAttr: 'data-source',
    episodeAttr: 'data-id',
    filmIdParam: 'filmId',
    episodeParam: 'episode',
    tokenVar: '__pt',
    tokenParam: 'pt',
    keyVar: '__pk',
    encField: 'player_enc',
    encryption: 'base64-xor',
    sourceScriptUrls: [`${origin}/js/sextb.js`],
    sourceMode: 'script',
  };

  const fetcher: VerifierFetcher = async (url) => {
    if (url === `${origin}/dldss-588-rm`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><head>
          <script src="/js/sextb.js"></script>
          <script src="/js/noise.js"></script>
        </head><body>
          <script>window.__pt="t_hard";window.__pk="k_hard";</script>
          <button class="switch-source" data-source="588" data-id="1">FL</button>
        </body></html>`,
      };
    }
    if (url === `${origin}/js/sextb.js`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/javascript',
        text: '$.ajax({ url: "/ajax/player", method: "POST", data: { episode: ep, filmId: f, pt: window.__pt, check: "v1" } });',
      };
    }
    if (url === `${origin}/js/noise.js`) {
      noiseFetched = true;
      return { finalUrl: url, status: 200, contentType: 'application/javascript', text: 'var n=1;' };
    }
    if (url === `${origin}/ajax/player`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({ status: false, code: 'E_ADBLOCK', msg: 'Please disable adblock' }),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification, logs } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/dldss-588-rm`,
    fetcher
  );
  assert.equal(verification.playableCount, 0);
  assert.equal(verification.adblockBlocked, true);
  assert.equal(verification.challengeExpired, undefined);
  assert.equal(noiseFetched, false);
  assert.ok(logs.some((l) => l.includes('E_ADBLOCK') && l.includes('scriptParams=[episode,filmId,pt,check]')));
  clearLearnedSitePlayerMemory(origin);
});

test('clean .m3u8 ranks ahead of disguised .txt route and is not preempted by early grace exit', async () => {
  const origin = 'https://clean-vs-txt.test';
  clearLearnedSitePlayerMemory(origin);
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = undefined;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const txtUrl = 'https://disguised.example.net/hls/playlist.txt';
  const cleanUrl = 'https://clean-cdn.example.net/hls/master.m3u8';

  const fetcher: VerifierFetcher = async (url) => {
    if (url === `${origin}/movie-77`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><body>
          <h1>Movie 77</h1>
          <iframe src="https://embed-disguised.example.net/e/1"></iframe>
          <iframe src="https://embed-clean.example.net/e/2"></iframe>
        </body></html>`,
      };
    }
    if (url === 'https://embed-disguised.example.net/e/1') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<script>var s="${txtUrl}";</script>`,
      };
    }
    if (url === 'https://embed-clean.example.net/e/2') {
      // Slower than PIPELINE_EARLY_EXIT_GRACE_MS (180ms) so disguised route would preempt if early exit fired
      await sleep(260);
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<script>var s="${cleanUrl}";</script>`,
      };
    }
    if (url === txtUrl) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/plain',
        text: '#EXTM3U\n#EXTINF:600,\nseg0.bmp\n#EXTINF:600,\nseg1.bmp\n#EXT-X-ENDLIST\n',
      };
    }
    if (url === 'https://disguised.example.net/hls/seg0.bmp') {
      const bmp = new Uint8Array(260);
      bmp[0] = 0x42;
      bmp[1] = 0x4d;
      bmp[54] = 0x47;
      bmp[54 + 188] = 0x47;
      return {
        finalUrl: url,
        status: 200,
        contentType: 'image/bmp',
        text: '',
        bytes: bmp,
      };
    }
    if (url === cleanUrl) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXTINF:600,\nseg0.ts\n#EXTINF:600,\nseg1.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url === 'https://clean-cdn.example.net/hls/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { isDisguisedStreamRoute } = await import('./playbackVerifier.ts');
  const { verification } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/movie-77`,
    fetcher
  );

  assert.equal(verification.playableCount, 2);
  assert.equal(verification.bestStreamUrl, cleanUrl);
  assert.equal(isDisguisedStreamRoute(verification.routes[0]), false);
  assert.equal(isDisguisedStreamRoute(verification.routes[1]), true);
  clearLearnedSitePlayerMemory(origin);
});

test('resolves WordPress DooPlay .dooplay_player_option and POST /api/stream JSON embeds', async () => {
  const origin = 'https://wp-dooplay.test';
  clearLearnedSitePlayerMemory(origin);
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = undefined;

  let seenApiJsonBody: unknown;
  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === `${origin}/jav/ssis-999/`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><body>
          <h1>SSIS-999</h1>
          <ul>
            <li class="dooplay_player_option" data-type="movie" data-post="12345" data-nume="1">Server AB</li>
          </ul>
        </body></html>`,
      };
    }
    if (url === `${origin}/wp-admin/admin-ajax.php` && init?.method === 'POST') {
      assert.equal(init.body?.action, 'doo_player_ajax');
      assert.equal(init.body?.post, '12345');
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          embed_url: 'https://abjav.example.net/e/abc999xyz',
          type: 'iframe',
        }),
      };
    }
    if (url === 'https://abjav.example.net/e/abc999xyz') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<script>const filecode = "abc999xyz"; fetch('/api/stream', { method: 'POST' });</script>`,
      };
    }
    if (url === 'https://abjav.example.net/api/stream' && init?.method === 'POST') {
      seenApiJsonBody = init.jsonBody;
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          streaming_url: 'https://cdn-ab.example.net/v/abc999xyz/master.m3u8',
        }),
      };
    }
    if (url === 'https://cdn-ab.example.net/v/abc999xyz/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXTINF:720,\nseg0.ts\n#EXTINF:720,\nseg1.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url === 'https://cdn-ab.example.net/v/abc999xyz/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/jav/ssis-999/`,
    fetcher
  );
  assert.deepEqual(seenApiJsonBody, {
    filecode: 'abc999xyz',
    device: 'desktop',
    codecs: ['h264', 'hevc', 'av1'],
  });
  assert.equal(verification.playableCount, 1);
  assert.equal(verification.bestStreamUrl, 'https://cdn-ab.example.net/v/abc999xyz/master.m3u8');

  const kt = generateKotlinProvider(site, {
    name: 'TestRepo',
    description: 'Desc',
    author: 'Tester',
    repositoryUrl: 'https://github.com/a/b',
    baseRawUrl: 'https://raw.githubusercontent.com/a/b/builds',
    manifestVersion: 1,
    apiVersion: 1,
  });
  assert.ok(kt.includes('tryResolveEmbedPostStreamApi'));
  assert.ok(kt.includes('doo_player_ajax'));
  clearLearnedSitePlayerMemory(origin);
});

test('detects JAVGG Checking Browser and Turnstile Performing security verification challenges', () => {
  const javggCheck = '<html><head><title>JAVGG | Checking Browser</title></head><body>Checking your browser before accessing...</body></html>';
  const turnstileCheck = '<html><head><title>Just a moment...</title></head><body><div>Performing security verification</div></body></html>';

  assert.equal(isAntiBotChallengeHtml(javggCheck), true);
  assert.equal(isAntiBotChallengeHtml(turnstileCheck), true);
  assert.equal(isSearchCaptchaPage(javggCheck), true);
  assert.equal(isSearchCaptchaPage(turnstileCheck), true);
});

test('verifySitePlaybackWorkflow skips external social sample items and resolves MIRROR /api/stream embeds', async () => {
  const origin = 'https://mirror-demo.example.net';
  clearLearnedSitePlayerMemory(origin);
  const site = createBaseMockSite();
  site.mainUrl = origin;
  site.dynamicPlayer = undefined;
  site.sampleItems = [
    { title: 'Telegram (New)', url: 'https://t.me/javggclub', posterUrl: '', badge: '' },
    { title: 'SSIS-777 Real Sample', url: `${origin}/jav/ssis-777/`, posterUrl: '', badge: '' },
  ];

  const fetchedUrls: string[] = [];
  const fetcher: VerifierFetcher = async (url, init) => {
    fetchedUrls.push(`${init?.method || 'GET'} ${url}`);
    if (url === `${origin}/jav/ssis-777/`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><body>
          <h1>SSIS-777 Real Sample</h1>
          <div class="player"><iframe data-lazy-src="https://abjav.dead.example/e/vid777ok"></iframe></div>
        </body></html>`,
      };
    }
    if (url === 'https://abjav.dead.example/e/vid777ok') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<script>
          const filecode = "vid777ok";
          var MIRROR = "https://mirror.live.example/e/vid777ok";
          fetch('/api/stream', { method: 'POST' });
        </script>`,
      };
    }
    if (url === 'https://abjav.dead.example/api/stream' && init?.method === 'POST') {
      return { finalUrl: url, status: 502, contentType: 'text/plain', text: 'bad gateway' };
    }
    if (url === 'https://mirror.live.example/api/stream' && init?.method === 'POST') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          streaming_url: 'https://cdn.mirror.example/v/vid777ok/master.m3u8',
        }),
      };
    }
    if (url === 'https://cdn.mirror.example/v/vid777ok/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXTINF:900,\nseg0.ts\n#EXTINF:900,\nseg1.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url === 'https://cdn.mirror.example/v/vid777ok/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const result = await verifySitePlaybackWorkflow(site, fetcher);
  assert.ok(!fetchedUrls.some((u) => u.includes('t.me')), 'Must never verify Telegram promo URL');
  assert.equal(result.verification.testedDetailUrl, `${origin}/jav/ssis-777/`);
  assert.equal(result.verification.playableCount, 1);
  assert.equal(result.verification.bestStreamUrl, 'https://cdn.mirror.example/v/vid777ok/master.m3u8');
  clearLearnedSitePlayerMemory(origin);
});

test('isAntiBotChallengeHtml detects javgg-style 435KB base64-prefixed Cloudflare challenge page', async () => {
  const { isAntiBotChallengeHtml } = await import('./fallbackExtract');
  const hugeBase64 = 'A'.repeat(20_000);
  const html = `<!doctype html><html><head><title>javgg.net</title></head><body><img src="data:image/png;base64,${hugeBase64}"><h1>Please wait while we validate your connection.</h1><script>window._cf_chl_opt={cZone:'javgg.net'};</script><a href="https://t.me/javggclub">Telegram (New)</a></body></html>`;
  assert.equal(isAntiBotChallengeHtml(html), true);
});

test('verifyPlayableStreamsForDetailPage falls back to DooPlay v2 REST API and marks trailer-only captures as partial', async () => {
  const origin = 'https://dooplay-v2.example';
  const site = createBaseMockSite();
  site.mainUrl = origin;

  let restCalled = false;
  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === `${origin}/jav/start-695/`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `
          <html><body>
            <h1>START-695</h1>
            <ul>
              <li class="dooplay_player_option" data-type="movie" data-post="914186" data-nume="1">Server 1</li>
            </ul>
          </body></html>
        `,
      };
    }
    if (url === `${origin}/wp-admin/admin-ajax.php` && init?.method === 'POST') {
      return { finalUrl: url, status: 400, contentType: 'text/plain', text: '0' };
    }
    if (url === `${origin}/wp-json/dooplayer/v2/914186/movie/1`) {
      restCalled = true;
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          embed_url: '<iframe src="https://embed.dooplay-v2.example/e/start-695"></iframe>',
          type: 'iframe',
        }),
      };
    }
    if (url === 'https://embed.dooplay-v2.example/e/start-695') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<script>const hls = "https://cdn.dooplay-v2.example/hls/start-695/master.m3u8";</script>`,
      };
    }
    if (url === 'https://cdn.dooplay-v2.example/hls/start-695/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXTINF:600,\nseg0.ts\n#EXTINF:600,\nseg1.ts\n#EXT-X-ENDLIST\n',
      };
    }
    if (url === 'https://cdn.dooplay-v2.example/hls/start-695/seg0.ts') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: new Uint8Array([0x47, 0x40, 0x11, 0x10, 0x00, 0x01, 0x02, 0x03]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const { verification } = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/jav/start-695/`,
    fetcher
  );
  assert.equal(restCalled, true);
  assert.equal(verification.status, 'playable');
  assert.equal(verification.bestStreamUrl, 'https://cdn.dooplay-v2.example/hls/start-695/master.m3u8');

  // Verify trailer-only MP4 (5.9 MB) reports status 'partial' instead of falsely claiming 'playable'
  const trailerFetcher: VerifierFetcher = async (url) => {
    if (url === `${origin}/jav/trailer-only/`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<html><body><h1>Trailer Only</h1></body></html>',
      };
    }
    if (url === 'https://cdn.dooplay-v2.example/short-5mb.mp4') {
      return {
        finalUrl: url,
        status: 206,
        contentType: 'video/mp4',
        contentLength: 5_900_000,
        text: '',
        bytes: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: '' };
  };

  const trailerResult = await verifyPlayableStreamsForDetailPage(
    site,
    `${origin}/jav/trailer-only/`,
    trailerFetcher,
    {
      onBrowserSniffFallback: async () => ({
        used: true,
        available: true,
        capturedApis: [],
        streams: [
          {
            streamUrl: 'https://cdn.dooplay-v2.example/short-5mb.mp4',
            streamType: 'mp4',
            serverLabel: 'WebView Fetch 抓流',
          },
        ],
        logs: [],
      }),
    }
  );
  assert.equal(trailerResult.verification.status, 'partial');
  assert.equal(trailerResult.verification.routes[0].isShortClip, true);
});

test('buildPlaylistHeaderVariants tries page-origin Referer with/without Origin before CDN streamOrigin and surfaces WAF 403 clearly', async () => {
  const variants = buildPlaylistHeaderVariants(
    {
      Accept: '*/*',
      Referer: 'https://missav.ws/en/dldss-588-uncensored-leak',
      Origin: 'https://missav.ws',
      'User-Agent': 'TestMobileUA',
    },
    {
      referer: 'https://missav.ws/en/dldss-588-uncensored-leak',
      origin: 'https://missav.ws',
      userAgent: 'TestMobileUA',
    },
    'https://c.surrit.com/11111111-2222-3333-4444-555555555555/playlist.m3u8'
  );

  const labels = variants.map((v) => `${v.captured.referer || 'NONE'}|${v.captured.origin || 'NONE'}`);
  assert.equal(labels[0], 'https://missav.ws/en/dldss-588-uncensored-leak|https://missav.ws');
  assert.ok(labels.indexOf('https://missav.ws/|https://missav.ws') < labels.indexOf('https://c.surrit.com/|https://c.surrit.com'));
  assert.ok(labels.indexOf('https://missav.ws/|NONE') < labels.indexOf('https://c.surrit.com/|https://c.surrit.com'));
  assert.ok(labels.indexOf('https://missav.ws/en/dldss-588-uncensored-leak|NONE') < labels.indexOf('https://c.surrit.com/|https://c.surrit.com'));

  const wafHtml = '<html><head><title>Attention Required! | Cloudflare</title></head><body><div class="cf-error-details">Sorry, you have been blocked</div></body></html>';
  const blockedRoute = await verifyStreamPlayability(
    {
      serverLabel: '详情页直解',
      streamUrl: 'https://c.surrit.com/11111111-2222-3333-4444-555555555555/playlist.m3u8',
      decryptionChain: ['packer'],
      headers: {
        referer: 'https://missav.ws/en/dldss-588-uncensored-leak',
        origin: 'https://missav.ws',
      },
      source: 'http-decrypt',
    },
    async (url) => ({
      finalUrl: url,
      status: 403,
      contentType: 'text/html',
      text: wafHtml,
    })
  );
  assert.equal(blockedRoute.playable, false);
  assert.equal(blockedRoute.playlistStatus, 403);
  assert.match(blockedRoute.statusText, /CDN 防盗链或 Cloudflare 拦截/);
});

test('verifyPlayableStreamsForDetailPage recovers from 404 /en/club-176 via site search to sharded /dm43/en/club-176', async () => {
  clearLearnedSitePlayerMemory();
  const site = createBaseMockSite({
    name: 'MissAVShardMock',
    internalName: 'MissAVShardMock',
    mainUrl: 'https://missav.ws',
    searchUrlTemplate: '/en/search/{query}',
    selectors: {
      listItem: '.thumbnail',
      title: '.title',
      link: 'a',
      poster: 'img',
      posterAttr: 'src',
      badge: '',
      episodeItem: '',
      playerIframe: 'iframe',
    },
    sampleItems: [
      { title: 'CLUB-176 Mock', url: 'https://missav.ws/dm43/en/club-176', posterUrl: '', badge: '' },
    ],
  });

  const m3u8Url = 'https://c.surrit.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/playlist.m3u8';
  const masterPlaylist = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720\n720p/video.m3u8\n';
  const mediaPlaylist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n';
  const tsBytes = new Uint8Array(200);
  tsBytes[0] = 0x47;
  tsBytes[188] = 0x47;

  const requestedUrls: string[] = [];
  const fetcher: VerifierFetcher = async (url) => {
    requestedUrls.push(url);
    if (url === 'https://missav.ws/en/club-176' || url === 'https://missav.ws/club-176' || url === 'https://missav.ws/v/club-176') {
      return {
        finalUrl: url,
        status: 404,
        contentType: 'text/html',
        text: '<html><body>404 Not Found</body></html>',
      };
    }
    if (url.startsWith('https://missav.ws/en/search/CLUB-176')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><body><main>
          <div class="thumbnail"><a href="/dm43/en/club-176"><img src="/club.jpg" /></a><div class="title">CLUB-176 Sharded Real</div></div>
        </main></body></html>`,
      };
    }
    if (url === 'https://missav.ws/dm43/en/club-176') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><head><title>CLUB-176 Sharded Real</title></head><body>
          <h1>CLUB-176 Sharded Real</h1>
          <script>var source = "${m3u8Url}";</script>
          ${'<!-- pad -->'.repeat(80)}
        </body></html>`,
      };
    }
    if (url === m3u8Url) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: masterPlaylist,
      };
    }
    if (url.endsWith('720p/video.m3u8')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: mediaPlaylist,
      };
    }
    if (url.endsWith('seg0.ts')) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp2t',
        text: '',
        bytes: tsBytes,
      };
    }
    return {
      finalUrl: url,
      status: 404,
      contentType: 'text/plain',
      text: 'not found',
    };
  };

  const result = await verifyPlayableStreamsForDetailPage(
    site,
    'https://missav.ws/en/club-176',
    fetcher,
    { testedTitle: 'CLUB-176' }
  );

  assert.equal(result.verification.testedDetailUrl, 'https://missav.ws/dm43/en/club-176');
  assert.ok(result.logs.some((l) => l.includes('已通过站内搜索定位真实路径') && l.includes('/dm43/en/club-176')));
  assert.ok(result.verification.playableCount >= 1);
  assert.equal(result.verification.bestStreamUrl, m3u8Url);
});

test('cross-origin CDN playlists never leak site cookies, WAF 403 sets challengeExpired even with ad clips, and generic titles are replaced', async () => {
  clearLearnedSitePlayerMemory();
  assert.equal(isGenericOrLanguageTitle('English'), true);
  assert.equal(isGenericOrLanguageTitle('未命名影片'), true);
  assert.equal(isGenericOrLanguageTitle('CLUB-176 Real Movie Title'), false);

  const variants = buildPlaylistHeaderVariants(
    {
      Accept: '*/*',
      Referer: 'https://missav.ws/dm43/en/club-176',
      Origin: 'https://missav.ws',
      Cookie: '__cf_bm=site-only-cookie',
    },
    {
      referer: 'https://missav.ws/dm43/en/club-176',
      origin: 'https://missav.ws',
      cookie: '__cf_bm=site-only-cookie',
    },
    'https://c.surrit.com/e0c2d559-e5e4-4b44-a001-000000000000/playlist.m3u8'
  );
  assert.equal(
    variants.some((v) => Boolean(v.headers['Cookie'])),
    false
  );

  const site = createBaseMockSite({
    name: 'MissAVWafMock',
    internalName: 'MissAVWafMock',
    mainUrl: 'https://missav.ws',
    searchUrlTemplate: '/en/search/{query}',
    sampleItems: [],
  });
  const m3u8Url = 'https://c.surrit.com/e0c2d559-e5e4-4b44-a001-000000000000/playlist.m3u8';
  const adMp4Url = 'https://ads.example.com/preroll-promo.mp4';
  const wafHtml =
    '<html><head><title>Attention Required! | Cloudflare</title></head><body><div class="cf-error-details">Sorry, you have been blocked</div></body></html>';
  const mp4Bytes = new Uint8Array(256);
  mp4Bytes[4] = 0x66; // f
  mp4Bytes[5] = 0x74; // t
  mp4Bytes[6] = 0x79; // y
  mp4Bytes[7] = 0x70; // p

  const fetcher: VerifierFetcher = async (url) => {
    if (url === 'https://missav.ws/dm43/en/club-176') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><head><title>CLUB-176 Real Detail Title</title></head><body>
          <h1>CLUB-176 Real Detail Title</h1>
          <script>var hls = "${m3u8Url}"; var ad = "${adMp4Url}";</script>
          ${'<!-- pad -->'.repeat(80)}
        </body></html>`,
      };
    }
    if (url === m3u8Url) {
      return {
        finalUrl: url,
        status: 403,
        contentType: 'text/html',
        text: wafHtml,
      };
    }
    if (url === adMp4Url) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'video/mp4',
        text: '',
        bytes: mp4Bytes,
        contentLength: 200_000,
      };
    }
    return { finalUrl: url, status: 404, contentType: 'text/plain', text: 'not found' };
  };

  const result = await verifyPlayableStreamsForDetailPage(
    site,
    'https://missav.ws/dm43/en/club-176',
    fetcher,
    { testedTitle: 'English' }
  );

  assert.equal(result.verification.testedTitle, 'CLUB-176 Real Detail Title');
  assert.equal(result.verification.challengeExpired, true);
  assert.match(result.verification.summaryText, /Cloudflare \/ CDN 拦截 \(HTTP 403\)/);
  assert.match(result.verification.summaryText, /打开详情页过验证/);
});

test('extractVideoDetailMetadata prioritizes live rendered DOM covers over stale og:image and parses .card__meta details', () => {
  const html = `
    <html>
      <head>
        <meta property="og:image" content="https://cdna.sextb.net/thumb/11262026/a086eb6983.jpg" />
      </head>
      <body>
        <img class="cover" fetchpriority="high" src="https://cdn001.imggle.net/thumb/11262026/a086eb6983.jpg" />
        <div id="tab-info">
          <div class="card__cover">
            <img src="https://cdn001.imggle.net/webp/poster/11262026/a086eb6983.webp" />
          </div>
          <ul class="card__meta">
            <li><span>Label:</span> <a href="/label/cross"><strong>Cross</strong></a><button class="fav-heart">♡</button></li>
            <li><span>Studio:</span> <a href="/studio/cross"><strong>Cross</strong></a></li>
            <li><span>Model(s):</span> <a href="/model/megu"><strong>Megu Kamijou</strong></a></li>
            <li><span>Categories:</span> <a href="/c/1"><strong>Big Tits</strong></a> <a href="/c/2"><strong>Creampie</strong></a></li>
            <li><span>Running time:</span> 119 min</li>
            <li><span>Release Date:</span> Jul. 16, 2010</li>
          </ul>
          <div class="card__description">CRPD-357-RM detailed movie synopsis text here.</div>
        </div>
      </body>
    </html>
  `;
  const $ = cheerio.load(html);
  const meta = extractVideoDetailMetadata($, 'https://javct.net/v/crpd-357-rm', 'CRPD-357-RM');
  assert.equal(meta.posterUrl, 'https://cdn001.imggle.net/thumb/11262026/a086eb6983.jpg');
  assert.ok(meta.posterFallbacks?.includes('https://cdn001.imggle.net/webp/poster/11262026/a086eb6983.webp'));
  assert.ok(meta.posterFallbacks?.includes('https://cdna.sextb.net/thumb/11262026/a086eb6983.jpg'));
  assert.equal(meta.label, 'Cross');
  assert.equal(meta.studio, 'Cross');
  assert.deepEqual(meta.actors, ['Megu Kamijou']);
  assert.deepEqual(meta.genres, ['Big Tits', 'Creampie']);
  assert.equal(meta.duration, '119 min');
  assert.equal(meta.releaseDate, 'Jul. 16, 2010');
  assert.equal(meta.code, 'CRPD-357');
  assert.equal(meta.description, 'CRPD-357-RM detailed movie synopsis text here.');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearAllAdblockWarmed,
  clearAdblockWarmed,
  extractAdblockBypassSignals,
  isAdblockErrorPayload,
  isAdblockWarmed,
  markAdblockWarmed,
} from './adblockBypass.ts';
import {
  clearLearnedSitePlayerMemory,
  verifyPlayableStreamsForDetailPage,
  type VerifierFetcher,
} from './playbackVerifier.ts';
import type { ExtractedSiteProfile } from '../types/cloudstream.ts';

function buildDynamicSite(origin: string, scriptUrl?: string): ExtractedSiteProfile {
  return {
    id: 'ab-test',
    enabled: true,
    sourceMode: 'html',
    name: 'AB Test',
    internalName: 'AbTest',
    mainUrl: origin,
    description: 'Anti-adblock test site',
    language: 'en',
    iconUrl: `${origin}/favicon.ico`,
    tvTypes: ['Movie'],
    cmsType: 'Custom / HTML',
    searchUrlTemplate: '/ajax/search',
    matchedCardCount: 1,
    version: 1,
    status: 1,
    warnings: [],
    extractedAt: new Date().toISOString(),
    selectors: {
      listItem: '.item',
      title: 'a',
      link: 'a',
      poster: '',
      posterAttr: '',
      badge: '',
      episodeItem: '',
      playerIframe: '',
    },
    categories: [],
    sampleItems: [],
    streamHints: { hasM3u8: true, hasMp4: false, playerPattern: 'dynamic', iframeHosts: [] },
    dynamicPlayer: {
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
      ...(scriptUrl ? { sourceScriptUrls: [scriptUrl], sourceMode: 'script' } : { sourceMode: 'inline' }),
    },
  };
}

test('extractAdblockBypassSignals captures only safe adblock cookies and same-origin beacons', () => {
  const js = `
    document.cookie = "adblock=0; path=/";
    document.cookie = "auth_token=secret123; path=/";
    document.cookie = "ads_ok=1; max-age=3600";
    $.post("/ajax/ab-check", { ok: 1 });
    fetch("/api/adblock/verify");
    $.post("/ajax/player", { filmId: 1 });
    $.post("/ajax/login", { user: "a" });
  `;
  const signals = extractAdblockBypassSignals(js, 'https://example.test');
  assert.deepEqual(signals.cookies, ['adblock=0', 'ads_ok=1']);
  assert.deepEqual(signals.beaconEndpoints, [
    { url: 'https://example.test/ajax/ab-check', method: 'POST' },
    { url: 'https://example.test/api/adblock/verify', method: 'GET' },
  ]);
});

test('isAdblockErrorPayload detects E_ADBLOCK and adblock flags without false positives', () => {
  assert.equal(isAdblockErrorPayload('{"code":"E_ADBLOCK"}', { code: 'E_ADBLOCK' }), true);
  assert.equal(isAdblockErrorPayload('{"adblock":true}', { adblock: true }), true);
  assert.equal(
    isAdblockErrorPayload('{"status":true,"player_enc":"https://cdn.test/a.m3u8"}', {
      status: true,
    } as Record<string, unknown>),
    false
  );
});

test('adblock warm-up cache tracks origins independently and clears cleanly', () => {
  clearAllAdblockWarmed();
  assert.equal(isAdblockWarmed('https://site-a.test/video-1'), false);
  markAdblockWarmed('https://site-a.test/video-1');
  assert.equal(isAdblockWarmed('https://site-a.test/video-2'), true);
  assert.equal(isAdblockWarmed('https://site-b.test/video-1'), false);
  clearAdblockWarmed('https://site-a.test/');
  assert.equal(isAdblockWarmed('https://site-a.test/video-2'), false);
});

test('Stage 1 JS-sniffed cookie & beacon bypass resolves E_ADBLOCK without WebView warm-up', async () => {
  const origin = 'https://beacon-ab.test';
  clearLearnedSitePlayerMemory(origin);
  let beaconHit = false;
  let warmCalled = false;
  const site = buildDynamicSite(origin, `${origin}/js/player.js`);

  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === `${origin}/v1`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><head><script src="/js/player.js"></script></head><body>
          <script>window.__pt="t1";</script>
          <button class="switch-source" data-source="1" data-id="1">FL</button>
        </body></html>`,
      };
    }
    if (url === `${origin}/js/player.js`) {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/javascript',
        text: 'document.cookie="ads_ok=1"; $.post("/ajax/ab-check", {ok:1}); $.post("/ajax/player", {episode:ep,filmId:f,pt:window.__pt});',
      };
    }
    if (url === `${origin}/ajax/ab-check`) {
      beaconHit = true;
      return { finalUrl: url, status: 200, contentType: 'application/json', text: '{"ok":true}' };
    }
    if (url === `${origin}/ajax/player`) {
      const cookie = init?.headers?.['Cookie'] || '';
      if (!beaconHit || !cookie.includes('ads_ok=1')) {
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
          player_enc: '<iframe src="https://embed.beacon.test/v1"></iframe>',
        }),
      };
    }
    if (url === 'https://embed.beacon.test/v1') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<script>var src="https://cdn.beacon.test/v1/master.m3u8";</script>',
      };
    }
    if (url === 'https://cdn.beacon.test/v1/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:600,\nseg0.ts\n',
      };
    }
    if (url === 'https://cdn.beacon.test/v1/seg0.ts') {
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
    `${origin}/v1`,
    fetcher,
    {
      onWarmAdblockSession: async () => {
        warmCalled = true;
        return { warmed: true };
      },
    }
  );
  assert.equal(verification.playableCount, 1);
  assert.equal(beaconHit, true);
  assert.equal(warmCalled, false);
  assert.ok(logs.some((l) => l.includes('已自动同步站点 JS 反广告 Cookie/信标并重试')));
  clearLearnedSitePlayerMemory(origin);
});

test('Stage 3 silent WebView warm-up resolves persistent E_ADBLOCK without user popup', async () => {
  const origin = 'https://silent-warm.test';
  clearLearnedSitePlayerMemory(origin);
  let warmCalls = 0;
  let detailCalls = 0;
  const site = buildDynamicSite(origin);

  const fetcher: VerifierFetcher = async (url, init) => {
    if (url === `${origin}/dldss-588-rm`) {
      detailCalls += 1;
      const tok = detailCalls === 1 ? 'tok_before' : 'tok_after';
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: `<html><head><title>Silent Warm Video Test Page Exceeding Two Hundred Characters</title></head><body>
          <h1>Video 588</h1>
          <p>Sample page content ensuring length exceeds two hundred bytes so token refresh runs after silent warm-up completes.</p>
          <script>window.__pt="${tok}";</script>
          <button class="switch-source" data-source="588" data-id="1">FL</button>
        </body></html>`,
      };
    }
    if (url === `${origin}/ajax/player`) {
      const cookie = init?.headers?.['Cookie'] || '';
      if (!cookie.includes('ab_passed=1')) {
        return {
          finalUrl: url,
          status: 200,
          contentType: 'application/json',
          text: JSON.stringify({ status: false, code: 'E_ADBLOCK' }),
        };
      }
      assert.equal(init?.body?.pt, 'tok_after');
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          status: true,
          player_enc: '<iframe src="https://embed.warm.test/v1"></iframe>',
        }),
      };
    }
    if (url === 'https://embed.warm.test/v1') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'text/html',
        text: '<script>var src="https://cdn.warm.test/v1/master.m3u8";</script>',
      };
    }
    if (url === 'https://cdn.warm.test/v1/master.m3u8') {
      return {
        finalUrl: url,
        status: 200,
        contentType: 'application/vnd.apple.mpegurl',
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:600,\nseg0.ts\n',
      };
    }
    if (url === 'https://cdn.warm.test/v1/seg0.ts') {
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
    fetcher,
    {
      onWarmAdblockSession: async () => {
        warmCalls += 1;
        return { warmed: true, cookies: 'cf_clearance=keep_me; ab_passed=1' };
      },
    }
  );
  assert.equal(warmCalls, 1);
  assert.equal(verification.playableCount, 1);
  assert.equal(verification.adblockBlocked, undefined);
  assert.equal(verification.challengeExpired, undefined);
  assert.ok(logs.some((l) => l.includes('静默预热会话后已成功通过 E_ADBLOCK')));
  clearLearnedSitePlayerMemory(origin);
});

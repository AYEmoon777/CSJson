import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFastEpisodeVerification,
  extractFastEpisodeStreamFromHtml,
} from './fastEpisodeDecrypt.ts';

test('extractFastEpisodeStreamFromHtml decodes MacCMS player_aaaa encrypt 0/1/2 instantly', () => {
  const plainHtml = `
    <html><body><script>
      var player_aaaa={"flag":"play","encrypt":0,"from":"ffm3u8","url":"https://vip.ffzy-plays.com/20261011/59346_59f0551c/index.m3u8"};
    </script></body></html>
  `;
  const plain = extractFastEpisodeStreamFromHtml(plainHtml, 'https://www.kankanya.pro/play/127730-1-4.html');
  assert.equal(plain.blockedByChallenge, false);
  assert.equal(plain.streams[0], 'https://vip.ffzy-plays.com/20261011/59346_59f0551c/index.m3u8');
  assert.ok(plain.methods.includes('player_aaaa-fast'));

  const encoded = encodeURIComponent('https://vip.ffzy-plays.com/20261011/ep4/index.m3u8');
  const enc1Html = `<html><body><script>var player_aaaa={"encrypt":1,"url":"${encoded}"};</script></body></html>`;
  const enc1 = extractFastEpisodeStreamFromHtml(enc1Html, 'https://www.kankanya.pro/play/127730-1-4.html');
  assert.equal(enc1.streams[0], 'https://vip.ffzy-plays.com/20261011/ep4/index.m3u8');
  assert.ok(enc1.methods.includes('player_aaaa-enc1-fast'));

  const b64 = Buffer.from(encodeURIComponent('https://vip.ffzy-plays.com/20261011/ep5/index.m3u8')).toString('base64');
  const enc2Html = `<html><body><script>var player_aaaa={"encrypt":2,"url":"${b64}"};</script></body></html>`;
  const enc2 = extractFastEpisodeStreamFromHtml(enc2Html, 'https://www.kankanya.pro/play/127730-1-5.html');
  assert.equal(enc2.streams[0], 'https://vip.ffzy-plays.com/20261011/ep5/index.m3u8');
  assert.ok(enc2.methods.includes('player_aaaa-enc2-fast'));
});

test('extractFastEpisodeStreamFromHtml extracts iframe query param streams and detects Cloudflare challenge', () => {
  const target = 'https://cdn.example.com/hls/ep2/index.m3u8';
  const iframeHtml = `
    <html><body>
      <iframe src="https://player.example.net/jx/?url=${encodeURIComponent(target)}"></iframe>
    </body></html>
  `;
  const res = extractFastEpisodeStreamFromHtml(iframeHtml, 'https://www.example.com/play/1-1-2.html');
  assert.equal(res.streams[0], target);

  const cfHtml = `<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/"></script></body></html>`;
  const cfRes = extractFastEpisodeStreamFromHtml(cfHtml, 'https://www.example.com/play/1-1-2.html');
  assert.equal(cfRes.blockedByChallenge, true);
  assert.equal(cfRes.streams.length, 0);

  const summary = buildFastEpisodeVerification({
    detailUrl: 'https://www.kankanya.pro/play/127730-1-4.html',
    title: '学生会也有洞!',
    streams: [target],
    methods: ['player_aaaa-fast'],
    elapsedMs: 280,
  });
  assert.equal(summary.status, 'playable');
  assert.equal(summary.usedBrowserSniff, false);
  assert.equal(summary.suggestedSitePatch?.requiresWebView, false);
});

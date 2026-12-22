import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBitrate,
  formatCodecLabel,
  formatVideoSpecDetails,
  inferQualityFromHints,
  mapDimensionsToQualityLabel,
  parseDashMpdSpecs,
  parseHlsMasterSpecs,
  parseMp4Dimensions,
} from './videoSpecs.ts';
import { verifyStreamPlayability } from './playbackVerifier.ts';

test('parseHlsMasterSpecs extracts all variants, sorts highest first, and parses fps/codecs/range', () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,FRAME-RATE=25.0,CODECS="avc1.4d401e,mp4a.40.2"
360p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3296175,RESOLUTION=1920x1080,FRAME-RATE=29.970,CODECS="avc1.640028,mp4a.40.2",VIDEO-RANGE=SDR
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720,FRAME-RATE=30,CODECS="hev1.1.6.L120,mp4a.40.2",VIDEO-RANGE=PQ
720p/index.m3u8
`;
  const spec = parseHlsMasterSpecs(master);
  assert.ok(spec);
  assert.equal(spec.source, 'hls-master');
  assert.equal(spec.qualityLabel, '1080p');
  assert.equal(spec.width, 1920);
  assert.equal(spec.height, 1080);
  assert.equal(spec.bandwidthBps, 3296175);
  assert.equal(spec.frameRate, 29.97);
  assert.equal(spec.codecLabel, 'H.264/AAC');
  assert.equal(spec.videoRange, undefined);
  assert.deepEqual(
    spec.variants?.map((v) => v.label),
    ['1080p', '720p', '360p']
  );
  assert.equal(spec.variants?.[1].codecLabel, 'HEVC/AAC');
  assert.equal(spec.variants?.[1].videoRange, 'PQ');
  assert.equal(formatVideoSpecDetails(spec), '1920×1080 · 3.3 Mbps · 29.97fps · H.264/AAC');
});

test('mapDimensionsToQualityLabel handles portrait, 4K, 1440p, 720p, and SD dimensions', () => {
  assert.equal(mapDimensionsToQualityLabel(3840, 2160), '4K');
  assert.equal(mapDimensionsToQualityLabel(2560, 1440), '1440p');
  assert.equal(mapDimensionsToQualityLabel(1080, 1920), '1080p');
  assert.equal(mapDimensionsToQualityLabel(1280, 720), '720p');
  assert.equal(mapDimensionsToQualityLabel(854, 480), '480p');
  assert.equal(formatCodecLabel('av01.0.08M.08,opus'), 'AV1/Opus');
  assert.equal(formatBitrate(850_000), '850 kbps');
  assert.equal(formatBitrate(12_400_000), '12 Mbps');
});

test('parseDashMpdSpecs skips audio representations and parses video specs', () => {
  const mpd = `<MPD>
    <AdaptationSet>
      <Representation mimeType="audio/mp4" bandwidth="128000" codecs="mp4a.40.2"/>
      <Representation mimeType="video/mp4" width="1280" height="720" bandwidth="2200000" frameRate="30000/1001" codecs="avc1.64001f"/>
      <Representation mimeType="video/mp4" width="1920" height="1080" bandwidth="5100000" frameRate="60" codecs="hev1.1.6.L120"/>
    </AdaptationSet>
  </MPD>`;
  const spec = parseDashMpdSpecs(mpd);
  assert.ok(spec);
  assert.equal(spec.source, 'dash-mpd');
  assert.equal(spec.qualityLabel, '1080p');
  assert.equal(spec.frameRate, 60);
  assert.equal(spec.codecLabel, 'HEVC');
  assert.deepEqual(
    spec.variants?.map((v) => v.label),
    ['1080p', '720p']
  );
});

test('parseMp4Dimensions reads 16.16 fixed-point width/height from tkhd box', () => {
  const buf = new Uint8Array(160);
  const view = new DataView(buf.buffer);
  // Box size 92, type 'tkhd', version 0
  const start = 16;
  view.setUint32(start, 92, false);
  buf[start + 4] = 0x74; // t
  buf[start + 5] = 0x6b; // k
  buf[start + 6] = 0x68; // h
  buf[start + 7] = 0x64; // d
  buf[start + 8] = 0; // version 0
  view.setUint32(start + 8 + 76, 1280 << 16, false);
  view.setUint32(start + 8 + 80, 720 << 16, false);
  assert.deepEqual(parseMp4Dimensions(buf), { width: 1280, height: 720 });
});

test('inferQualityFromHints recognizes URL and label resolution hints', () => {
  assert.equal(inferQualityFromHints('https://cdn.example/v/1080/video.mp4')?.qualityLabel, '1080p');
  assert.equal(inferQualityFromHints('https://cdn.example/play.m3u8?quality=720')?.qualityLabel, '720p');
  assert.equal(inferQualityFromHints('https://cdn.example/play.m3u8', '线路A 4K')?.qualityLabel, '4K');
  assert.equal(inferQualityFromHints('https://cdn.example/play.m3u8', '默认线路'), undefined);
});

test('verifyStreamPlayability preserves HLS master videoSpec after fetching sub-playlist', async () => {
  const masterBody = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
https://cdn.test/720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080,FRAME-RATE=30,CODECS="avc1.640028,mp4a.40.2"
https://cdn.test/1080p.m3u8
`;
  const subBody = `#EXTM3U
#EXTINF:10.0,
https://cdn.test/seg0.ts
`;
  const tsBytes = new Uint8Array(200);
  tsBytes[0] = 0x47;

  const route = await verifyStreamPlayability(
    {
      serverLabel: 'Line 1',
      streamUrl: 'https://cdn.test/master.m3u8',
      decryptionChain: ['direct'],
      headers: {},
      source: 'http-decrypt',
    },
    async (url) => {
      if (url.endsWith('master.m3u8')) {
        return { finalUrl: url, status: 200, contentType: 'application/vnd.apple.mpegurl', text: masterBody };
      }
      if (url.endsWith('1080p.m3u8')) {
        return { finalUrl: url, status: 200, contentType: 'application/vnd.apple.mpegurl', text: subBody };
      }
      return { finalUrl: url, status: 206, contentType: 'video/mp2t', text: '', bytes: tsBytes };
    }
  );
  assert.equal(route.playable, true);
  assert.equal(route.videoSpec?.qualityLabel, '1080p');
  assert.equal(route.videoSpec?.width, 1920);
  assert.equal(route.videoSpec?.height, 1080);
  assert.equal(route.videoSpec?.variants?.length, 2);
});

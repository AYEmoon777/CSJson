import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendSubtitleHistory,
  buildNormalizedEnergyCurve,
  bytesToBase64,
  cleanCloudSubtitleJapanese,
  computeFloatRms,
  computeJapaneseKaraokeState,
  computeOptimalSyncLeadMs,
  downsampleFloat32ToInt16,
  encodePcm16ToWavBytes,
  extractAudioTrackFromMpegTs,
  normalizeSubtitleLine,
  pickActiveSubtitleCue,
  resolveAutoSubtitlePlan,
  stripSubtitlePunctuation,
} from './liveSubtitle.ts';

describe('liveSubtitle utilities', () => {
  it('computes accurate RMS energy for silence vs active sine speech', () => {
    const silence = new Float32Array(1024);
    assert.equal(computeFloatRms(silence), 0);

    const tone = new Float32Array(1024);
    for (let i = 0; i < tone.length; i++) {
      tone[i] = Math.sin((2 * Math.PI * i) / 32) * 0.5;
    }
    const rms = computeFloatRms(tone);
    assert.ok(rms > 0.34 && rms < 0.36, `Expected ~0.353 RMS, got ${rms}`);
  });

  it('downsamples 48kHz Float32 PCM cleanly to 16kHz Int16 mono', () => {
    const input = new Float32Array(4800); // 100ms at 48kHz
    input.fill(0.5);
    const out = downsampleFloat32ToInt16(input, 48000, 16000);
    assert.equal(out.length, 1600);
    assert.ok(Math.abs(out[0] - 16384) <= 2);
    assert.ok(Math.abs(out[out.length - 1] - 16384) <= 2);
  });

  it('encodes valid 16kHz mono RIFF/WAVE bytes and base64', () => {
    const pcm = new Int16Array([0, 1000, -1000, 32767, -32768]);
    const wav = encodePcm16ToWavBytes(pcm, 16000);
    assert.equal(wav.byteLength, 44 + pcm.length * 2);
    const header = Buffer.from(wav.slice(0, 12)).toString('ascii');
    assert.equal(header, 'RIFF\x2e\x00\x00\x00WAVE');
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    assert.equal(view.getUint16(20, true), 1); // PCM
    assert.equal(view.getUint16(22, true), 1); // Mono
    assert.equal(view.getUint32(24, true), 16000); // Sample rate
    assert.equal(view.getUint16(34, true), 16); // Bits per sample
    assert.equal(view.getInt16(44 + 6, true), 32767);
    assert.equal(view.getInt16(44 + 8, true), -32768);

    const b64 = bytesToBase64(wav);
    assert.ok(b64.startsWith('UklGR')); // "RIFF" in base64
  });

  it('normalizes whitespace and deduplicates refining partial subtitles in history', () => {
    assert.equal(normalizeSubtitleLine('  こんにちは\n  世界  '), 'こんにちは 世界');

    let hist = appendSubtitleHistory([], 'ありがとう', '');
    assert.equal(hist.length, 1);
    assert.equal(hist[0].ja, 'ありがとう');
    assert.equal(hist[0].zh, '');

    // Partial refines into full utterance with Chinese translation -> updates in place
    hist = appendSubtitleHistory(hist, 'ありがとうございます', '非常感谢');
    assert.equal(hist.length, 1);
    assert.equal(hist[0].ja, 'ありがとうございます');
    assert.equal(hist[0].zh, '非常感谢');

    // Distinct next sentence appends as a new entry
    hist = appendSubtitleHistory(hist, 'ちょっと待ってください', '请稍等一下');
    assert.equal(hist.length, 2);
    assert.equal(hist[1].zh, '请稍等一下');
  });

  it('strips all punctuation from JA and ZH subtitles while preserving Katakana prolonged vowel ー', () => {
    assert.equal(stripSubtitlePunctuation('こんにちは、元気ですか？'), 'こんにちは 元気ですか');
    assert.equal(stripSubtitlePunctuation('「コーヒーをください！」'), 'コーヒーをください');
    assert.equal(stripSubtitlePunctuation('你好，你今天还好吗？！（测试）'), '你好 你今天还好吗 测试');
    assert.equal(stripSubtitlePunctuation('スーパー・マーケット…すごい〜'), 'スーパー マーケット すごい');
    assert.equal(normalizeSubtitleLine('「大丈夫、ちょっと待って！」'), '大丈夫 ちょっと待って');
  });

  it('cleans SenseVoice emotion tags, emojis, punctuation, single-char noise, and Whisper hallucinations', () => {
    assert.equal(cleanCloudSubtitleJapanese('<|ja|><|HAPPY|>😊 こんにちは！'), 'こんにちは');
    assert.equal(cleanCloudSubtitleJapanese('🎼 そ。'), '');
    assert.equal(cleanCloudSubtitleJapanese('はい。'), 'はい');
    assert.equal(cleanCloudSubtitleJapanese('Subtitles by the Amara.org community'), '');
    assert.equal(cleanCloudSubtitleJapanese('ご視聴ありがとうございました'), '');
  });

  it('calibrates VOD look-ahead sync lead window and aligns Japanese karaoke to speech energy', () => {
    // Fast SenseVoice CPU (~500ms RTT + 2000ms chunk) -> ~3480ms lead
    const fastLead = computeOptimalSyncLeadMs(500, 2000);
    assert.ok(fastLead >= 3000 && fastLead <= 4200, `Unexpected fast lead: ${fastLead}`);

    // Slow GPU spike (~3500ms RTT) gets smoothly damped when EMA previous lead exists
    const smoothedLead = computeOptimalSyncLeadMs(3500, 2400, fastLead);
    assert.ok(smoothedLead > fastLead && smoothedLead < 6500);

    // Speech energy curve slows down during silent mid-sentence pause
    const rmsFrames = [
      0.4, 0.45, 0.5, 0.4, // first phrase
      0.01, 0.01, 0.01, 0.01, // mid-sentence breath pause
      0.45, 0.5, 0.4, 0.35, // second phrase
    ];
    const curve = buildNormalizedEnergyCurve(rmsFrames, 12);
    assert.equal(curve.length, 12);
    assert.equal(curve[11], 1);
    const beforePause = computeJapaneseKaraokeState('大丈夫、ちょっと待って', 0.33, curve);
    const afterPause = computeJapaneseKaraokeState('大丈夫、ちょっと待って', 0.6, curve);
    const atEnd = computeJapaneseKaraokeState('大丈夫、ちょっと待って', 1.0, curve);
    assert.ok(afterPause.charProgress - beforePause.charProgress < 1.5, 'Karaoke should hold during silence');
    assert.equal(atEnd.litCount, Array.from('大丈夫、ちょっと待って').length);

    // Timestamped cue picker pre-displays cues 220ms early, hands off smoothly, and respects natural hold tail
    const cues = [
      { id: 'c1', startMs: 10000, endMs: 12200, ja: 'おはよう', zh: '早上好' },
      { id: 'c2', startMs: 13500, endMs: 15800, ja: '元気ですか', zh: '你好吗' },
      { id: 'c3', startMs: 15850, endMs: 17900, ja: '今日はいい天気ですね', zh: '今天天气真好' },
    ];
    assert.equal(pickActiveSubtitleCue(cues, 9500), null);
    assert.equal(pickActiveSubtitleCue(cues, 9820)?.id, 'c1'); // 180ms early eye-scan reveal
    assert.equal(pickActiveSubtitleCue(cues, 10000)?.id, 'c1');
    assert.equal(pickActiveSubtitleCue(cues, 12500)?.id, 'c1'); // within 560ms tail hold
    assert.equal(pickActiveSubtitleCue(cues, 13000), null); // cleared cleanly before c2 pre-display window
    assert.equal(pickActiveSubtitleCue(cues, 13320)?.id, 'c2'); // pre-displayed 180ms before c2 onset
    assert.equal(pickActiveSubtitleCue(cues, 14000)?.id, 'c2');
    assert.equal(pickActiveSubtitleCue(cues, 15750)?.id, 'c3'); // seamless 100ms early handoff on back-to-back lines
  });

  it('auto-routes Android 11/12 vs Android 13+ with free cloud ready out of the box', () => {
    // Android 13+ Auto prefers system on-device NPU when offline model is not downloaded
    const a14Auto = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 34,
      androidRelease: '14',
      enginePref: 'auto',
      cloudProvider: 'free_cloud',
      hasCloudEndpoint: false,
      modelDownloaded: false,
    });
    assert.equal(a14Auto.recommendedEngine, 'system_local');
    assert.equal(a14Auto.needsModelDownload, false);
    assert.equal(a14Auto.osTag, 'Android 14');

    // Android 13+ Auto prefers downloaded official local SenseVoice over ROM NPU
    const a14AutoWithModel = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 34,
      androidRelease: '14',
      enginePref: 'auto',
      cloudProvider: 'free_cloud',
      hasCloudEndpoint: false,
      modelDownloaded: true,
    });
    assert.equal(a14AutoWithModel.recommendedEngine, 'sherpa_local');
    assert.equal(a14AutoWithModel.needsModelDownload, false);

    // Android 11 Auto with downloaded offline model prefers local Sherpa-ONNX
    const a11LocalReady = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 30,
      androidRelease: '11',
      enginePref: 'auto',
      cloudProvider: 'free_cloud',
      hasCloudEndpoint: false,
      modelDownloaded: true,
    });
    assert.equal(a11LocalReady.recommendedEngine, 'sherpa_local');
    assert.equal(a11LocalReady.needsModelDownload, false);

    // Android 11 Auto without model immediately routes to zero-config Free Cloud ASR
    const a11FreeCloud = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 30,
      androidRelease: '11',
      enginePref: 'auto',
      cloudProvider: 'free_cloud',
      hasCloudEndpoint: false,
      modelDownloaded: false,
    });
    assert.equal(a11FreeCloud.recommendedEngine, 'cloud');
    assert.equal(a11FreeCloud.needsModelDownload, false);
    assert.equal(a11FreeCloud.needsCloudConfig, false);

    // Android 11 Auto with custom_backend selected but no URL prompts offline model download
    const a11CustomNoUrl = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 30,
      androidRelease: '11',
      enginePref: 'auto',
      cloudProvider: 'custom_backend',
      hasCloudEndpoint: false,
      modelDownloaded: false,
    });
    assert.equal(a11CustomNoUrl.recommendedEngine, 'sherpa_local');
    assert.equal(a11CustomNoUrl.needsModelDownload, true);

    // Manual cloud with free_cloud needs NO config
    const manualFreeCloud = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 30,
      androidRelease: '11',
      enginePref: 'cloud',
      cloudProvider: 'free_cloud',
      hasCloudEndpoint: false,
      modelDownloaded: false,
    });
    assert.equal(manualFreeCloud.recommendedEngine, 'cloud');
    assert.equal(manualFreeCloud.needsCloudConfig, false);

    // Manual cloud with custom_backend without backend URL flags needsCloudConfig
    const manualCustomNoUrl = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 30,
      androidRelease: '11',
      enginePref: 'cloud',
      cloudProvider: 'custom_backend',
      hasCloudEndpoint: false,
      modelDownloaded: false,
    });
    assert.equal(manualCustomNoUrl.recommendedEngine, 'cloud');
    assert.equal(manualCustomNoUrl.needsCloudConfig, true);
  });

  it('demuxes audio elementary stream cleanly from 188-byte MPEG-TS packets with adaptation fields', () => {
    // Build 3 MPEG-TS packets:
    // Packet 0: video PES on PID 0x0100 (stream_id 0xE0) -> must be ignored
    // Packet 1: audio PES start on PID 0x0101 (stream_id 0xC0) with 2-byte adaptation field + 5-byte PTS
    // Packet 2: audio PES continuation on PID 0x0101
    const ts = new Uint8Array(188 * 3);

    // Packet 0 (video PID 0x0100, PUSI=1, AFC=1)
    ts[0] = 0x47;
    ts[1] = 0x41; // PUSI + PID high 0x01
    ts[2] = 0x00; // PID low 0x00
    ts[3] = 0x10; // payload only
    ts.set([0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x00, 0x00], 4);
    ts.fill(0xaa, 13, 188);

    // Packet 1 (audio PID 0x0101, PUSI=1, AFC=3 with 2-byte adaptation field)
    const p1 = 188;
    ts[p1] = 0x47;
    ts[p1 + 1] = 0x41; // PUSI + PID high 0x01
    ts[p1 + 2] = 0x01; // PID low 0x01
    ts[p1 + 3] = 0x31; // adaptation + payload
    ts[p1 + 4] = 0x02; // adaptation field length = 2 (takes bytes p1+4..p1+6)
    const pesStart = p1 + 4 + 1 + 2; // p1 + 7
    // PES header: 00 00 01 C0 00 00 80 80 05 + 5 PTS bytes -> 14 bytes total
    ts.set([0x00, 0x00, 0x01, 0xc0, 0x00, 0x00, 0x80, 0x80, 0x05, 0x21, 0x00, 0x01, 0x00, 0x01], pesStart);
    const es1Start = pesStart + 14;
    const es1Len = p1 + 188 - es1Start; // 167 bytes
    for (let i = 0; i < es1Len; i++) {
      ts[es1Start + i] = (i & 0xff) === 0 ? 0xff : (i & 0xff);
    }

    // Packet 2 (audio PID 0x0101, PUSI=0, AFC=1 continuation)
    const p2 = 188 * 2;
    ts[p2] = 0x47;
    ts[p2 + 1] = 0x01; // PUSI=0 + PID high 0x01
    ts[p2 + 2] = 0x01; // PID low 0x01
    ts[p2 + 3] = 0x12; // payload only
    const es2Len = 184;
    ts.fill(0x55, p2 + 4, p2 + 188);

    const extracted = extractAudioTrackFromMpegTs(ts);
    assert.ok(extracted, 'Expected audio bytes to be extracted');
    assert.equal(extracted.byteLength, es1Len + es2Len);
    assert.equal(extracted[0], 0xff);
    assert.equal(extracted[1], 1);
    assert.equal(extracted[es1Len], 0x55);
    assert.equal(extracted[extracted.byteLength - 1], 0x55);

    // Invalid/non-TS input returns null cleanly
    assert.equal(extractAudioTrackFromMpegTs(new Uint8Array([1, 2, 3, 4])), null);
  });
});

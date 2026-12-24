import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendSubtitleHistory,
  bytesToBase64,
  computeFloatRms,
  downsampleFloat32ToInt16,
  encodePcm16ToWavBytes,
  normalizeSubtitleLine,
  resolveAutoSubtitlePlan,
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

  it('auto-routes Android 11/12 vs Android 13+ and respects manual local/cloud selection', () => {
    // Android 13+ Auto prefers system on-device NPU
    const a14Auto = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 34,
      androidRelease: '14',
      enginePref: 'auto',
      hasCloudEndpoint: true,
      modelDownloaded: false,
    });
    assert.equal(a14Auto.recommendedEngine, 'system_local');
    assert.equal(a14Auto.needsModelDownload, false);
    assert.equal(a14Auto.osTag, 'Android 14');

    // Android 11 Auto with downloaded offline model prefers local Sherpa-ONNX
    const a11LocalReady = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 30,
      androidRelease: '11',
      enginePref: 'auto',
      hasCloudEndpoint: true,
      modelDownloaded: true,
    });
    assert.equal(a11LocalReady.recommendedEngine, 'sherpa_local');
    assert.equal(a11LocalReady.needsModelDownload, false);

    // Android 11 Auto without model but with cloud backend routes to cloud zero-heat ASR
    const a11Cloud = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 30,
      androidRelease: '11',
      enginePref: 'auto',
      hasCloudEndpoint: true,
      modelDownloaded: false,
    });
    assert.equal(a11Cloud.recommendedEngine, 'cloud');
    assert.equal(a11Cloud.needsModelDownload, false);

    // Android 11 Auto without model and without cloud backend prompts 1-tap offline model download
    const a11NeedsDl = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 30,
      androidRelease: '11',
      enginePref: 'auto',
      hasCloudEndpoint: false,
      modelDownloaded: false,
    });
    assert.equal(a11NeedsDl.recommendedEngine, 'sherpa_local');
    assert.equal(a11NeedsDl.needsModelDownload, true);

    // Manual cloud without backend flags needsCloudConfig
    const manualCloudNoUrl = resolveAutoSubtitlePlan({
      isNative: true,
      androidSdk: 33,
      androidRelease: '13',
      enginePref: 'cloud',
      hasCloudEndpoint: false,
      modelDownloaded: true,
    });
    assert.equal(manualCloudNoUrl.recommendedEngine, 'cloud');
    assert.equal(manualCloudNoUrl.needsCloudConfig, true);
  });
});

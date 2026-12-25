import {
  isNativeSubtitleTranscribeAvailable,
  proxyAwareFetch,
  transcribeNativeSubtitlePcm,
} from './nativeBrowser';

export type SubtitleDisplayMode = 'bilingual' | 'zh' | 'ja';
export type SubtitleFontSize = 'sm' | 'md' | 'lg';
export type SubtitleEnginePref = 'auto' | 'local' | 'cloud';
export type SubtitleCloudProvider = 'free_cloud' | 'custom_backend';
export type SubtitleActiveEngine = 'system_local' | 'sherpa_local' | 'cloud' | 'none';

export interface SubtitleEntry {
  id: string;
  ja: string;
  zh: string;
  timestampMs: number;
}

export interface SubtitlePrefs {
  mode: SubtitleDisplayMode;
  fontSize: SubtitleFontSize;
  enginePref: SubtitleEnginePref;
  cloudProvider: SubtitleCloudProvider;
  syncEnabled: boolean;
  karaokeEnabled: boolean;
}

export interface SubtitleSyncCue {
  id: string;
  startMs: number;
  endMs: number;
  ja: string;
  zh: string;
  /** Normalized cumulative vocal-activity curve [0..1] across [startMs, endMs] */
  energyCurve?: number[];
  engine?: string;
  asrLatencyMs?: number;
}

export interface KaraokeProgressState {
  /** Continuous character position in [0, ja.length] */
  charProgress: number;
  /** Count of fully spoken characters [0, ja.length] */
  litCount: number;
  /** Index of the currently active syllable/character (-1 when not inside text) */
  activeIndex: number;
  /** Sub-character sweep fraction [0, 1] for the active character */
  activeFraction: number;
  /** Overall normalized vocal fill ratio [0, 1] */
  fillRatio: number;
}

const SUBTITLE_PREFS_KEY = 'sf_live_subtitle_prefs_v1';

export function loadSubtitlePrefs(): SubtitlePrefs {
  const defaults: SubtitlePrefs = {
    mode: 'bilingual',
    fontSize: 'md',
    enginePref: 'auto',
    cloudProvider: 'free_cloud',
    syncEnabled: true,
    karaokeEnabled: true,
  };
  try {
    const raw = window.localStorage.getItem(SUBTITLE_PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<SubtitlePrefs>;
    const mode: SubtitleDisplayMode =
      parsed.mode === 'zh' || parsed.mode === 'ja' || parsed.mode === 'bilingual'
        ? parsed.mode
        : 'bilingual';
    const fontSize: SubtitleFontSize =
      parsed.fontSize === 'sm' || parsed.fontSize === 'lg' || parsed.fontSize === 'md'
        ? parsed.fontSize
        : 'md';
    const enginePref: SubtitleEnginePref =
      parsed.enginePref === 'local' || parsed.enginePref === 'cloud' || parsed.enginePref === 'auto'
        ? parsed.enginePref
        : 'auto';
    const cloudProvider: SubtitleCloudProvider =
      parsed.cloudProvider === 'custom_backend' || parsed.cloudProvider === 'free_cloud'
        ? parsed.cloudProvider
        : 'free_cloud';
    const syncEnabled = typeof parsed.syncEnabled === 'boolean' ? parsed.syncEnabled : true;
    const karaokeEnabled = typeof parsed.karaokeEnabled === 'boolean' ? parsed.karaokeEnabled : true;
    return { mode, fontSize, enginePref, cloudProvider, syncEnabled, karaokeEnabled };
  } catch {
    return defaults;
  }
}

export function saveSubtitlePrefs(prefs: SubtitlePrefs): void {
  try {
    window.localStorage.setItem(SUBTITLE_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

export interface AutoSubtitlePlan {
  recommendedEngine: Exclude<SubtitleActiveEngine, 'none'>;
  osTag: string;
  shortSummary: string;
  needsModelDownload: boolean;
  needsCloudConfig: boolean;
}

/**
 * Mirrors LiveSubtitleEngine's Android OS-version-aware engine selection rules
 * so the UI can display crisp guidance and automatic routing badges for
 * Android 11/12 (API < 33) vs Android 13+ (API >= 33) vs Web.
 */
export function resolveAutoSubtitlePlan(input: {
  isNative: boolean;
  androidSdk?: number;
  androidRelease?: string;
  enginePref: SubtitleEnginePref;
  cloudProvider?: SubtitleCloudProvider;
  hasCloudEndpoint: boolean;
  modelDownloaded: boolean;
}): AutoSubtitlePlan {
  const sdk = typeof input.androidSdk === 'number' && input.androidSdk > 0 ? input.androidSdk : 0;
  const osTag =
    sdk > 0
      ? `Android ${input.androidRelease || (sdk >= 34 ? '14' : sdk === 33 ? '13' : sdk === 32 || sdk === 31 ? '12' : '11')}`
      : input.isNative
        ? 'Android'
        : 'Web';
  const cloudProvider: SubtitleCloudProvider = input.cloudProvider || 'free_cloud';
  const cloudReady = cloudProvider === 'free_cloud' || input.hasCloudEndpoint;

  if (!input.isNative) {
    return {
      recommendedEngine: 'cloud',
      osTag,
      shortSummary: '云端免费识别',
      needsModelDownload: false,
      needsCloudConfig: false,
    };
  }

  const isApi33Plus = sdk >= 33;

  if (input.enginePref === 'cloud') {
    return {
      recommendedEngine: 'cloud',
      osTag,
      shortSummary: cloudProvider === 'free_cloud' ? '免费公益云端' : '自建云端低耗',
      needsModelDownload: false,
      needsCloudConfig: !cloudReady,
    };
  }

  if (input.enginePref === 'local') {
    if (input.modelDownloaded) {
      return {
        recommendedEngine: 'sherpa_local',
        osTag,
        shortSummary: '手动·本地离线',
        needsModelDownload: false,
        needsCloudConfig: false,
      };
    }
    if (isApi33Plus) {
      return {
        recommendedEngine: 'system_local',
        osTag,
        shortSummary: '手动·本地 NPU',
        needsModelDownload: false,
        needsCloudConfig: false,
      };
    }
    return {
      recommendedEngine: 'sherpa_local',
      osTag,
      shortSummary: '手动·需下模型',
      needsModelDownload: true,
      needsCloudConfig: false,
    };
  }

  // Auto mode: OS-version-aware selection
  if (isApi33Plus) {
    if (input.modelDownloaded) {
      return {
        recommendedEngine: 'sherpa_local',
        osTag,
        shortSummary: `${osTag} 自动→本地离线`,
        needsModelDownload: false,
        needsCloudConfig: false,
      };
    }
    return {
      recommendedEngine: 'system_local',
      osTag,
      shortSummary: `${osTag} 自动→NPU`,
      needsModelDownload: false,
      needsCloudConfig: false,
    };
  }

  if (input.modelDownloaded) {
    return {
      recommendedEngine: 'sherpa_local',
      osTag,
      shortSummary: `${osTag} 自动→本地离线`,
      needsModelDownload: false,
      needsCloudConfig: false,
    };
  }

  if (cloudReady) {
    return {
      recommendedEngine: 'cloud',
      osTag,
      shortSummary:
        cloudProvider === 'free_cloud'
          ? `${osTag} 自动→免费云端`
          : `${osTag} 自动→自建云端`,
      needsModelDownload: false,
      needsCloudConfig: false,
    };
  }

  return {
    recommendedEngine: 'sherpa_local',
    osTag,
    shortSummary: `${osTag} 自动→本地模型`,
    needsModelDownload: true,
    needsCloudConfig: false,
  };
}

/**
 * Removes all punctuation, brackets, quotes, tags, and symbols from Japanese
 * and Chinese subtitle text while preserving Japanese Katakana prolonged sound
 * mark 'ー' (U+30FC) and clean single-space phrase boundaries.
 */
export function stripSubtitlePunctuation(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/<\|[^|>]*\|>/g, ' ')
    .replace(/[\uD800-\uDFFF\u2600-\u27BF]/g, '')
    .replace(/["'`‘’“”«»‹›「」『』（）()【】《》〈〉〔〕［］[\]｛｝{}｢｣]+/g, '')
    .replace(/[。、，．！？：；…‥・･｡､‧—–―~〜,.!?;:/\\|@#$%^&*_+=<>-]+/g, ' ')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeSubtitleLine(raw: string): string {
  return stripSubtitlePunctuation(raw || '');
}

/**
 * Strips SenseVoice metadata tags, emojis, punctuation, known silence
 * hallucinations, and single-character noise blips from ASR outputs.
 */
export function cleanCloudSubtitleJapanese(raw: string): string {
  const stripped = stripSubtitlePunctuation(raw);
  if (!stripped) return '';
  const low = stripped.toLowerCase();
  if (
    low.includes('subtitles by') ||
    low.includes('amara') ||
    low.includes('thank you for watching') ||
    low.includes('thanks for watching') ||
    stripped.includes('ご視聴ありがとう') ||
    stripped.includes('チャンネル登録')
  ) {
    return '';
  }
  const meaningful = stripped.replace(/\s+/g, '');
  if (meaningful.length <= 1) return '';
  return stripped;
}

/**
 * Computes the optimal look-ahead lead window (ms) from measured ASR+translation
 * RTT and typical speech chunk duration so subtitles arrive BEFORE the main video
 * playhead reaches each spoken phrase.
 */
export function computeOptimalSyncLeadMs(
  measuredAsrRttMs: number,
  chunkDurationMs = 2100,
  prevLeadMs?: number
): number {
  const safeRtt = Number.isFinite(measuredAsrRttMs) ? Math.max(250, Math.min(6000, measuredAsrRttMs)) : 1200;
  // Always reserve headroom for a full continuous dialogue clause (~2.1s) so long lines never arrive late
  const safeChunk = Number.isFinite(chunkDurationMs) ? Math.max(2100, Math.min(2600, chunkDurationMs)) : 2100;
  // Lead covers: clause capture + crisp pause flush (~300ms) + cloud RTT + render/eye-scan margin (~750ms)
  const rawTarget = Math.round(safeChunk + 300 + safeRtt + 750);
  const clamped = Math.max(3200, Math.min(8200, rawTarget));
  if (typeof prevLeadMs === 'number' && Number.isFinite(prevLeadMs) && prevLeadMs > 0) {
    // Smooth EMA so occasional network spikes don't jerk the look-ahead window
    return Math.round(Math.max(3200, Math.min(8200, prevLeadMs * 0.65 + clamped * 0.35)));
  }
  return clamped;
}

/**
 * Converts a sequence of frame RMS values into a monotonic cumulative vocal
 * activity curve [0..1] of length `bins` so karaoke sweeps naturally pause on
 * breaths/commas and accelerate during dense spoken syllables.
 */
export function buildNormalizedEnergyCurve(sliceRms: number[], bins = 32): number[] {
  const safeBins = Math.max(4, Math.min(64, Math.round(bins)));
  if (!sliceRms || sliceRms.length === 0) {
    return Array.from({ length: safeBins }, (_, i) => (i + 1) / safeBins);
  }
  const maxRms = Math.max(0.0001, ...sliceRms.map((v) => (Number.isFinite(v) && v > 0 ? v : 0)));
  const threshold = maxRms * 0.14;
  const binWeights = new Array<number>(safeBins).fill(0);

  for (let i = 0; i < safeBins; i++) {
    const start = Math.floor((i * sliceRms.length) / safeBins);
    const end = Math.max(start + 1, Math.floor(((i + 1) * sliceRms.length) / safeBins));
    let sum = 0;
    for (let j = start; j < end && j < sliceRms.length; j++) {
      const r = Number.isFinite(sliceRms[j]) && sliceRms[j] > 0 ? sliceRms[j] : 0;
      sum += r;
    }
    const avg = sum / Math.max(1, end - start);
    if (avg < threshold) {
      binWeights[i] = 0.08;
    } else {
      const norm = Math.min(1, avg / maxRms);
      binWeights[i] = 0.25 + 0.75 * Math.sqrt(norm);
    }
  }

  const total = binWeights.reduce((acc, w) => acc + w, 0) || 1;
  const curve = new Array<number>(safeBins);
  let acc = 0;
  for (let i = 0; i < safeBins; i++) {
    acc += binWeights[i];
    curve[i] = Math.min(1, acc / total);
  }
  curve[safeBins - 1] = 1;
  return curve;
}

/**
 * Samples a normalized cumulative vocal activity curve at time ratio `t` in [0, 1].
 */
export function sampleEnergyCurve(curve: number[] | undefined, normalizedTime: number): number {
  const t = Math.max(0, Math.min(1, Number.isFinite(normalizedTime) ? normalizedTime : 0));
  if (!curve || curve.length < 2) return t;
  const scaled = t * (curve.length - 1);
  const idx = Math.floor(scaled);
  const frac = scaled - idx;
  if (idx >= curve.length - 1) return curve[curve.length - 1];
  return curve[idx] + (curve[idx + 1] - curve[idx]) * frac;
}

const SMALL_KANA_RE = /[っゃゅょぁぃぅぇぉッャュョァィゥェォゎヮ]/;
const COMMA_PAUSE_RE = /[、,，…・]/;
const END_PUNCT_RE = /[。．.！!？?「」『』（）()~〜]/;
const KANJI_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/;

/**
 * Assigns Japanese mora duration weights per character so karaoke progression
 * matches natural spoken rhythm (kanji ~1.65 morae, small kana glides fast,
 * commas hold a brief natural breath).
 */
export function computeJapaneseCharWeights(ja: string): number[] {
  const chars = Array.from(ja || '');
  return chars.map((ch) => {
    if (/\s/.test(ch)) return 0.25;
    if (END_PUNCT_RE.test(ch)) return 0.3;
    if (COMMA_PAUSE_RE.test(ch)) return 0.72;
    if (SMALL_KANA_RE.test(ch)) return 0.45;
    if (KANJI_RE.test(ch)) return 1.65;
    if (/[a-zA-Z0-9]/.test(ch)) return 0.65;
    return 1.0;
  });
}

/**
 * Computes exact sub-character Japanese karaoke highlight progress for a given
 * normalized playback time [0..1] inside a cue, modulated by its vocal energy curve.
 */
export function computeJapaneseKaraokeState(
  ja: string,
  normalizedTime: number,
  energyCurve?: number[]
): KaraokeProgressState {
  const chars = Array.from(ja || '');
  const len = chars.length;
  if (len === 0) {
    return { charProgress: 0, litCount: 0, activeIndex: -1, activeFraction: 0, fillRatio: 0 };
  }
  const t = Math.max(0, Math.min(1, Number.isFinite(normalizedTime) ? normalizedTime : 0));
  const vocalProgress = sampleEnergyCurve(energyCurve, t);
  if (vocalProgress <= 0) {
    return { charProgress: 0, litCount: 0, activeIndex: 0, activeFraction: 0, fillRatio: 0 };
  }
  if (vocalProgress >= 1) {
    return { charProgress: len, litCount: len, activeIndex: len - 1, activeFraction: 1, fillRatio: 1 };
  }

  const weights = computeJapaneseCharWeights(ja);
  const totalWeight = weights.reduce((a, b) => a + b, 0) || len;
  const targetWeight = vocalProgress * totalWeight;

  let acc = 0;
  for (let i = 0; i < len; i++) {
    const w = weights[i] || 1;
    if (acc + w >= targetWeight) {
      const frac = Math.max(0, Math.min(1, (targetWeight - acc) / w));
      return {
        charProgress: i + frac,
        litCount: i,
        activeIndex: i,
        activeFraction: frac,
        fillRatio: vocalProgress,
      };
    }
    acc += w;
  }

  return { charProgress: len, litCount: len, activeIndex: len - 1, activeFraction: 1, fillRatio: 1 };
}

/**
 * Picks the exact timestamped subtitle cue for the current video playback position (ms).
 * Pre-displays an upcoming cue 220ms before speech onset so the viewer's eye scans it
 * comfortably before the first syllable, seamlessly hands off 120ms ahead on back-to-back
 * lines, and gently holds finished cues for `holdAfterMs` during natural pauses.
 */
export function pickActiveSubtitleCue(
  cues: SubtitleSyncCue[],
  playPosMs: number,
  holdAfterMs = 560,
  preDisplayLeadMs = 220
): SubtitleSyncCue | null {
  if (!cues || cues.length === 0 || !Number.isFinite(playPosMs)) return null;
  const handoffLeadMs = Math.min(120, preDisplayLeadMs);

  // 1) Active speaking cue (with crisp 120ms handoff to the next back-to-back cue)
  let active: SubtitleSyncCue | null = null;
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (playPosMs >= c.startMs - handoffLeadMs && playPosMs <= c.endMs) {
      active = c;
    }
  }
  if (active) return active;

  // 2) Pre-display upcoming cue 220ms early when no earlier cue is speaking
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (playPosMs >= c.startMs - preDisplayLeadMs && playPosMs <= c.endMs) {
      return c;
    }
  }

  // 3) Check for a recently completed cue still within natural hold tail
  for (let i = cues.length - 1; i >= 0; i--) {
    const c = cues[i];
    if (playPosMs > c.endMs && playPosMs <= c.endMs + holdAfterMs) {
      return c;
    }
  }
  return null;
}

export function computeFloatRms(samples: Float32Array): number {
  if (!samples || samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Downsamples Float32 PCM [-1, 1] from any input sample rate to 16-bit signed
 * little-endian Int16 PCM at `targetRate` (default 16kHz mono).
 */
export function downsampleFloat32ToInt16(
  input: Float32Array,
  inputRate: number,
  targetRate = 16000
): Int16Array {
  if (!input || input.length === 0) return new Int16Array(0);
  const safeInRate = inputRate > 0 ? inputRate : targetRate;
  const safeOutRate = targetRate > 0 ? targetRate : 16000;
  const ratio = safeInRate / safeOutRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);

  if (Math.abs(ratio - 1) < 0.001) {
    for (let i = 0; i < outLen; i++) {
      const clamped = Math.max(-1, Math.min(1, input[i]));
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return out;
  }

  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let acc = 0;
    for (let j = start; j < end; j++) {
      acc += input[j];
    }
    const avg = acc / (end - start);
    const clamped = Math.max(-1, Math.min(1, avg));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

/**
 * Wraps 16-bit signed mono PCM samples into a standard RIFF/WAVE binary buffer.
 */
export function encodePcm16ToWavBytes(samples: Int16Array, sampleRate = 16000): Uint8Array {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byteRate = sampleRate * channels * bytesPerSample
  view.setUint16(32, 2, true); // blockAlign
  view.setUint16(34, 16, true); // bitsPerSample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(offset, samples[i], true);
    offset += 2;
  }
  return new Uint8Array(buf);
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Appends or updates the latest subtitle line in history, preventing duplicate
 * entries when a partial line refines into its final form or translation arrives.
 */
export function appendSubtitleHistory(
  history: SubtitleEntry[],
  rawJa: string,
  rawZh: string,
  maxItems = 30
): SubtitleEntry[] {
  const ja = normalizeSubtitleLine(rawJa);
  const zh = normalizeSubtitleLine(rawZh);
  if (!ja && !zh) return history;

  const now = Date.now();
  const prev = history[history.length - 1];
  if (prev) {
    const sameJa = ja && prev.ja && (prev.ja === ja || ja.startsWith(prev.ja) || prev.ja.startsWith(ja));
    const sameZh = zh && prev.zh && prev.zh === zh;
    const withinWindow = now - prev.timestampMs < 9000;
    if ((sameJa || sameZh) && withinWindow) {
      const updated: SubtitleEntry = {
        ...prev,
        ja: ja || prev.ja,
        zh: zh || prev.zh,
        timestampMs: now,
      };
      return [...history.slice(0, -1), updated];
    }
  }

  const next: SubtitleEntry = {
    id: `${now}_${Math.random().toString(36).slice(2, 7)}`,
    ja,
    zh,
    timestampMs: now,
  };
  const merged = [...history, next];
  return merged.length > maxItems ? merged.slice(merged.length - maxItems) : merged;
}

interface AttachedAudioGraph {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
}

const videoAudioGraphCache = new WeakMap<HTMLVideoElement, AttachedAudioGraph>();

export interface WebSubtitleSyncStatus {
  buffering: boolean;
  leadMs: number;
  measuredLatencyMs: number;
  lookAheadActive: boolean;
}

export interface WebSubtitleTapCallbacks {
  onCaption: (caption: {
    ja: string;
    zh: string;
    engine: string;
    latencyMs?: number;
    karaoke?: KaraokeProgressState;
    cueStartMs?: number;
    cueEndMs?: number;
  }) => void;
  onKaraokeTick?: (frame: {
    ja: string;
    zh: string;
    karaoke: KaraokeProgressState;
    visible: boolean;
  }) => void;
  onSyncState?: (state: WebSubtitleSyncStatus) => void;
  onStatus: (status: string, engine?: string) => void;
}

export interface IngestedMediaSegment {
  key: string;
  startSec: number;
  durationSec: number;
  bytes: Uint8Array;
  initBytes?: Uint8Array | null;
  isAudioOnly?: boolean;
}

export interface WebSubtitleTapOptions {
  endpointUrl?: string;
  syncEnabled?: boolean;
  /** When true (HLS.js streams), decodes audio directly from in-memory media segments (zero CORS, zero Android WebView MediaCodec silence) */
  segmentCaptureMode?: boolean;
  enginePref?: SubtitleEnginePref;
  cloudProvider?: SubtitleCloudProvider;
  hasCustomBackend?: boolean;
  isNativeApp?: boolean;
  /** Optional same-origin proxy URL for non-HLS cross-origin MP4 shadow capture on Web */
  proxyMediaUrl?: string;
  /** Optional media loader to attach HLS/MP4 stream onto the hidden silent look-ahead <video> */
  attachShadowMedia?: (shadowVideo: HTMLVideoElement) => (() => void) | void;
}

export interface WebSubtitleTapController {
  stop: () => void;
  reset: () => void;
  skipSyncWait: () => void;
  ingestMediaSegment: (seg: IngestedMediaSegment) => void;
}

/**
 * Pure TypeScript 188-byte MPEG-TS audio elementary stream demuxer.
 * Extracts raw ADTS AAC / MP3 payloads from audio PES packets (stream_id 0xC0..0xDF)
 * so Web Audio `decodeAudioData` can decode HLS `.ts` segments completely in-memory
 * with zero CORS taint and zero Android WebView hardware MediaCodec silence.
 */
export function extractAudioTrackFromMpegTs(tsBytes: Uint8Array): Uint8Array | null {
  if (!tsBytes || tsBytes.byteLength < 188) return null;

  // Locate TS sync byte 0x47 aligned to 188-byte packet stride
  let startOffset = -1;
  const maxProbe = Math.min(tsBytes.byteLength - 188, 188 * 4);
  for (let i = 0; i <= maxProbe; i++) {
    if (tsBytes[i] === 0x47 && (i + 188 >= tsBytes.byteLength || tsBytes[i + 188] === 0x47)) {
      startOffset = i;
      break;
    }
  }
  if (startOffset < 0) return null;

  let audioPid = -1;
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  for (let p = startOffset; p + 188 <= tsBytes.byteLength; p += 188) {
    if (tsBytes[p] !== 0x47) continue;
    const b1 = tsBytes[p + 1];
    const b2 = tsBytes[p + 2];
    const b3 = tsBytes[p + 3];
    const pusi = (b1 & 0x40) !== 0;
    const pid = ((b1 & 0x1f) << 8) | b2;
    if (pid === 0x1fff) continue; // null stuffing packet

    const afc = (b3 >> 4) & 0x03;
    if (afc === 0 || afc === 2) continue; // no payload
    let payloadOffset = p + 4;
    if (afc === 3) {
      const afLen = tsBytes[payloadOffset];
      payloadOffset += 1 + afLen;
    }
    const packetEnd = p + 188;
    if (payloadOffset >= packetEnd) continue;

    if (pusi && payloadOffset + 9 <= packetEnd) {
      if (
        tsBytes[payloadOffset] === 0x00 &&
        tsBytes[payloadOffset + 1] === 0x00 &&
        tsBytes[payloadOffset + 2] === 0x01
      ) {
        const streamId = tsBytes[payloadOffset + 3];
        if (streamId >= 0xc0 && streamId <= 0xdf) {
          if (audioPid < 0) {
            audioPid = pid;
          }
          if (pid === audioPid) {
            const pesHeaderDataLen = tsBytes[payloadOffset + 8];
            const esStart = payloadOffset + 9 + pesHeaderDataLen;
            if (esStart < packetEnd) {
              const slice = tsBytes.subarray(esStart, packetEnd);
              chunks.push(slice);
              totalBytes += slice.byteLength;
            }
          }
          continue;
        }
      }
    }

    if (audioPid >= 0 && pid === audioPid) {
      const slice = tsBytes.subarray(payloadOffset, packetEnd);
      chunks.push(slice);
      totalBytes += slice.byteLength;
    }
  }

  if (totalBytes < 64) return null;
  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

const DIRECT_FREE_CLOUD_TIERS = [
  { host: 'https://funaudiollm-sensevoice.hf.space', endpoint: 'recognize_cpu', label: '免费云端 SenseVoice', isWhisper: false },
  { host: 'https://funaudiollm-sensevoice.hf.space', endpoint: 'model_inference', label: '免费云端 GPU 备用', isWhisper: false },
  { host: 'https://hf-audio-whisper-large-v3.hf.space', endpoint: 'transcribe', label: '免费云端 Whisper', isWhisper: true },
] as const;

const directTierCooldownUntil = [0, 0, 0];

async function translateJaToZhDirect(jaText: string): Promise<string> {
  const cleaned = jaText.trim();
  if (!cleaned) return '';
  try {
    const gtxUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=zh-CN&dt=t&q=${encodeURIComponent(cleaned)}`;
    const r = await proxyAwareFetch(gtxUrl, { method: 'GET' }, true);
    if (r.ok) {
      const data = (await r.json().catch(() => null)) as unknown;
      if (Array.isArray(data) && Array.isArray(data[0])) {
        const joined = (data[0] as unknown[])
          .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
          .join('');
        const norm = normalizeSubtitleLine(joined);
        if (norm) return norm;
      }
    }
  } catch {
    // fallback to MyMemory below
  }
  try {
    const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(cleaned)}&langpair=ja|zh-CN`;
    const r = await proxyAwareFetch(mmUrl, { method: 'GET' }, true);
    if (r.ok) {
      const data = (await r.json().catch(() => null)) as { responseData?: { translatedText?: string } } | null;
      const norm = normalizeSubtitleLine(data?.responseData?.translatedText || '');
      if (norm) return norm;
    }
  } catch {
    // ignore
  }
  return '';
}

async function transcribeWavDirectFreeCloud(wavBytes: Uint8Array): Promise<{
  ja: string;
  zh: string;
  engine: string;
  error?: string;
}> {
  const now = Date.now();
  let sawQuota = false;

  for (let i = 0; i < DIRECT_FREE_CLOUD_TIERS.length; i++) {
    const tier = DIRECT_FREE_CLOUD_TIERS[i];
    if (now < directTierCooldownUntil[i]) {
      if (directTierCooldownUntil[i] - now > 60_000) sawQuota = true;
      continue;
    }
    try {
      const form = new FormData();
      const wavCopy = new Uint8Array(wavBytes.byteLength);
      wavCopy.set(wavBytes);
      form.append('files', new Blob([wavCopy], { type: 'audio/wav' }), 'chunk.wav');
      const uploadResp = await fetch(`${tier.host}/gradio_api/upload`, {
        method: 'POST',
        body: form,
      });
      if (uploadResp.status === 429) {
        sawQuota = true;
        directTierCooldownUntil[i] = Date.now() + 10 * 60_000;
        continue;
      }
      if (!uploadResp.ok) {
        directTierCooldownUntil[i] = Date.now() + 45_000;
        continue;
      }
      const uploaded = (await uploadResp.json().catch(() => null)) as string[] | null;
      const remotePath = Array.isArray(uploaded) && uploaded[0] ? String(uploaded[0]) : '';
      if (!remotePath) {
        directTierCooldownUntil[i] = Date.now() + 45_000;
        continue;
      }

      const callResp = await fetch(`${tier.host}/gradio_api/call/${tier.endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              path: remotePath,
              orig_name: 'chunk.wav',
              mime_type: 'audio/wav',
              meta: { _type: 'gradio.FileData' },
            },
            tier.isWhisper ? 'transcribe' : 'ja',
          ],
        }),
      });
      if (callResp.status === 429) {
        sawQuota = true;
        directTierCooldownUntil[i] = Date.now() + 10 * 60_000;
        continue;
      }
      if (!callResp.ok) {
        directTierCooldownUntil[i] = Date.now() + 45_000;
        continue;
      }
      const callJson = (await callResp.json().catch(() => null)) as { event_id?: string } | null;
      const eventId = callJson?.event_id?.trim();
      if (!eventId) {
        directTierCooldownUntil[i] = Date.now() + 45_000;
        continue;
      }

      const sseResp = await fetch(`${tier.host}/gradio_api/call/${tier.endpoint}/${eventId}`, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      });
      if (sseResp.status === 429) {
        sawQuota = true;
        directTierCooldownUntil[i] = Date.now() + 10 * 60_000;
        continue;
      }
      if (!sseResp.ok) {
        directTierCooldownUntil[i] = Date.now() + 45_000;
        continue;
      }
      const sseText = await sseResp.text();
      let lastEvent = '';
      let rawText = '';
      let completed = false;
      let hitQuotaErr = false;
      for (const line of sseText.split(/\r?\n/)) {
        if (line.startsWith('event:')) {
          lastEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (lastEvent === 'complete') {
            completed = true;
            try {
              const parsed = JSON.parse(payload) as unknown;
              rawText = Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : String(parsed ?? '');
            } catch {
              rawText = payload;
            }
            break;
          } else if (lastEvent === 'error') {
            if (/quota|exceeded|rate|429|limit|gpu/i.test(payload)) {
              hitQuotaErr = true;
            }
            break;
          }
        }
      }
      if (completed) {
        const cleanJa = cleanCloudSubtitleJapanese(rawText);
        const zh = cleanJa ? await translateJaToZhDirect(cleanJa) : '';
        return { ja: cleanJa, zh, engine: tier.label };
      }
      if (hitQuotaErr) {
        sawQuota = true;
        directTierCooldownUntil[i] = Date.now() + 10 * 60_000;
      } else {
        directTierCooldownUntil[i] = Date.now() + 45_000;
      }
    } catch {
      directTierCooldownUntil[i] = Date.now() + 30_000;
    }
  }

  return {
    ja: '',
    zh: '',
    engine: '',
    error: sawQuota
      ? '免费公益云端时段额度已满，可稍后重试或配置自建后端'
      : '免费云端识别暂时繁忙，正在自动重试',
  };
}

/**
 * Low-overhead Web Audio PCM capture with:
 * 1) CORS-free HLS.js in-memory segment audio demux + `decodeAudioData` (immune to CORS & Android WebView MediaCodec silence)
 * 2) Native Android `LiveSubtitleEngine` PCM bridge (local Sherpa-ONNX + 3-tier Free Cloud + Custom Backend + ProxyRouter)
 * 3) Direct Free Cloud fallback + VOD Look-Ahead Sync & 60fps Energy-Aligned Japanese Karaoke highlighting
 */
export function startWebVideoSubtitleTap(
  video: HTMLVideoElement,
  callbacks: WebSubtitleTapCallbacks,
  endpointOrOptions: string | WebSubtitleTapOptions = '/api/subtitle/transcribe-ja'
): WebSubtitleTapController {
  const opts: WebSubtitleTapOptions =
    typeof endpointOrOptions === 'string'
      ? { endpointUrl: endpointOrOptions }
      : endpointOrOptions;
  const endpointUrl = opts.endpointUrl || '/api/subtitle/transcribe-ja';
  const wantSync = opts.syncEnabled !== false;
  const segmentCaptureMode = Boolean(opts.segmentCaptureMode);
  const enginePref = opts.enginePref || 'auto';
  const cloudProvider = opts.cloudProvider || 'free_cloud';
  const hasCustomBackend = opts.hasCustomBackend !== false;
  const isNativeApp = Boolean(opts.isNativeApp);

  let stopped = false;
  let processor: ScriptProcessorNode | null = null;
  let muteSink: GainNode | null = null;
  let shadowVideo: HTMLVideoElement | null = null;
  let shadowCleanup: (() => void) | null = null;
  let shadowAudioCtx: AudioContext | null = null;
  let decodeAudioCtx: AudioContext | null = null;
  let lookAheadActive = false;
  let syncBuffering = false;
  let pausedMainForSync = false;
  let prebufferDeadlineTimer: number | null = null;
  let shadowSyncInterval: number | null = null;
  let rafId: number | null = null;
  let fellBackFromShadow = false;

  let targetLeadMs = 4800;
  let measuredLatencyMs = 0;
  let cueQueue: SubtitleSyncCue[] = [];
  let lastDispatchedCueId = '';
  let directCue: { ja: string; zh: string; startedAt: number; durationMs: number; energyCurve?: number[] } | null = null;

  let speechChunks: Int16Array[] = [];
  let speechRmsFrames: number[] = [];
  let speechSamples = 0;
  let speechStartMediaMs = 0;
  let speechEndMediaMs = 0;
  let speechStartedAtWall = 0;
  let lastVoiceAtWall = 0;
  let softDipStartWall = 0;
  let inFlightCount = 0;
  let lastContextJa = '';
  let nonZeroSeen = false;
  let playingSilentFrames = 0;
  let seekGeneration = 0;

  // Segment-decoded utterance pipeline (CORS-free HLS mode)
  interface PendingUtterance {
    pcm16: Int16Array;
    startMs: number;
    endMs: number;
    rmsFrames: number[];
    gen: number;
  }
  const processedSegmentKeys = new Set<string>();
  let pendingUtterances: PendingUtterance[] = [];

  const TARGET_RATE = 16000;
  const VAD_THRESHOLD = 0.008;
  const SOFT_DIP_THRESHOLD = VAD_THRESHOLD * 1.35;
  const MIN_SPEECH_SAMPLES = Math.round(TARGET_RATE * 0.72);
  const SOFT_SPLIT_SAMPLES = Math.round(TARGET_RATE * 1.25);
  const MAX_SPEECH_SAMPLES = Math.round(TARGET_RATE * 2.1);
  const PAUSE_FLUSH_MS = 300;
  const SOFT_DIP_FLUSH_MS = 110;
  const MAX_CONCURRENT_REQUESTS = 2;

  const emitSyncState = () => {
    callbacks.onSyncState?.({
      buffering: false,
      leadMs: targetLeadMs,
      measuredLatencyMs,
      lookAheadActive,
    });
  };

  const clearBuffers = () => {
    speechChunks = [];
    speechRmsFrames = [];
    speechSamples = 0;
    speechStartMediaMs = 0;
    speechEndMediaMs = 0;
    speechStartedAtWall = 0;
    lastVoiceAtWall = 0;
    softDipStartWall = 0;
  };

  const finishSyncPrebuffer = () => {
    syncBuffering = false;
    if (prebufferDeadlineTimer !== null) {
      window.clearTimeout(prebufferDeadlineTimer);
      prebufferDeadlineTimer = null;
    }
    emitSyncState();
    if (pausedMainForSync && !stopped) {
      pausedMainForSync = false;
      void video.play().catch(() => {});
    }
  };

  const beginSyncPrebuffer = (fromSec: number) => {
    if (!lookAheadActive || !shadowVideo || stopped) return;
    seekGeneration++;
    cueQueue = [];
    lastDispatchedCueId = '';
    clearBuffers();
    const safeSec = Math.max(0, fromSec);
    syncBuffering = false;
    pausedMainForSync = false;
    try {
      shadowVideo.currentTime = safeSec;
      shadowVideo.playbackRate = 1.26;
      void shadowVideo.play().catch(() => {});
    } catch {
      // ignore seek before ready
    }
    emitSyncState();
  };

  const transcribePcm16Unified = async (
    mergedPcm16: Int16Array,
    prevCtx: string
  ): Promise<{ ja: string; zh: string; engine?: string; error?: string }> => {
    // 1) Native Android APK bridge -> uses LiveSubtitleEngine (Local Sherpa-ONNX / 3-tier Free Cloud / Custom Backend / ProxyRouter)
    if (isNativeSubtitleTranscribeAvailable()) {
      const rawBytes = new Uint8Array(
        mergedPcm16.buffer,
        mergedPcm16.byteOffset,
        mergedPcm16.byteLength
      );
      const nativeRes = await transcribeNativeSubtitlePcm({
        pcmBase64: bytesToBase64(rawBytes),
        enginePref,
        cloudProvider,
        cloudEndpoint: hasCustomBackend ? endpointUrl : '',
        prevContext: prevCtx,
      });
      if (nativeRes) {
        return nativeRes;
      }
    }

    const wavBytes = encodePcm16ToWavBytes(mergedPcm16, TARGET_RATE);

    // 2) Configured backend server `/api/subtitle/transcribe-ja` (Web app or Custom Backend on APK)
    const shouldTryBackend = !isNativeApp || (cloudProvider === 'custom_backend' && hasCustomBackend);
    if (shouldTryBackend) {
      try {
        const audioBase64 = bytesToBase64(wavBytes);
        const resp = await proxyAwareFetch(
          endpointUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              audioBase64,
              mimeType: 'audio/wav',
              prevContext: prevCtx,
            }),
          },
          true
        );
        const data = (await resp.json().catch(() => ({}))) as {
          ja?: string;
          zh?: string;
          engine?: string;
          error?: string;
        };
        if (resp.ok) {
          return {
            ja: data.ja || '',
            zh: data.zh || '',
            engine: data.engine,
          };
        }
        // If relative endpoint 404s on static/APK build, fall through to direct Free Cloud ASR
        if (resp.status !== 404 && resp.status !== 405 && data.error) {
          return { ja: '', zh: '', error: data.error };
        }
      } catch {
        // Fall through to direct Free Cloud ASR if backend unreachable
      }
    }

    // 3) Direct Free Public Cloud ASR fallback (zero backend, zero API key)
    return transcribeWavDirectFreeCloud(wavBytes);
  };

  const commitTranscribedCue = (
    data: { ja: string; zh: string; engine?: string; error?: string },
    rttMs: number,
    chunkDurationMs: number,
    capturedStartMs: number,
    capturedEndMs: number,
    capturedRms: number[],
    isFromDirectMainTap: boolean
  ) => {
    if (data.error && !data.ja && !data.zh) {
      callbacks.onStatus(data.error);
      return;
    }

    measuredLatencyMs = measuredLatencyMs > 0 ? Math.round(measuredLatencyMs * 0.6 + rttMs * 0.4) : rttMs;
    targetLeadMs = computeOptimalSyncLeadMs(measuredLatencyMs, chunkDurationMs, targetLeadMs);
    emitSyncState();

    const ja = normalizeSubtitleLine(data.ja || '');
    const zh = normalizeSubtitleLine(data.zh || '');
    if (!ja && !zh) return;
    if (ja) lastContextJa = ja;

    const energyCurve = buildNormalizedEnergyCurve(capturedRms, 32);
    const effectiveStartMs = Math.max(0, capturedStartMs - 60);
    const effectiveEndMs = Math.max(effectiveStartMs + chunkDurationMs, capturedEndMs + 160);

    if (lookAheadActive) {
      const cue: SubtitleSyncCue = {
        id: `${effectiveStartMs}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        startMs: effectiveStartMs,
        endMs: effectiveEndMs,
        ja,
        zh,
        energyCurve,
        engine: data.engine || '免费云端同步字幕',
        asrLatencyMs: rttMs,
      };
      cueQueue = [...cueQueue.filter((c) => c.endMs > video.currentTime * 1000 - 4000), cue]
        .sort((a, b) => a.startMs - b.startMs)
        .slice(-50);

      if (syncBuffering) {
        finishSyncPrebuffer();
      }
      const playMs = isFromDirectMainTap ? capturedEndMs : video.currentTime * 1000;
      if (playMs >= cue.startMs - 240 && playMs <= cue.endMs + 520) {
        lastDispatchedCueId = cue.id;
        const normT = Math.max(0, Math.min(1, (playMs - cue.startMs) / Math.max(300, cue.endMs - cue.startMs)));
        callbacks.onCaption({
          ja,
          zh,
          engine: cue.engine || '云端同步字幕',
          latencyMs: rttMs,
          cueStartMs: cue.startMs,
          cueEndMs: cue.endMs,
          karaoke: computeJapaneseKaraokeState(ja, normT, energyCurve),
        });
      }
    } else {
      directCue = {
        ja,
        zh,
        startedAt: Date.now(),
        durationMs: chunkDurationMs,
        energyCurve,
      };
      callbacks.onCaption({
        ja,
        zh,
        engine: data.engine || '云端日语字幕',
        latencyMs: rttMs,
        karaoke: computeJapaneseKaraokeState(ja, 0.25, energyCurve),
      });
    }
  };

  const drainPendingUtterances = () => {
    if (stopped || inFlightCount >= MAX_CONCURRENT_REQUESTS) return;
    const playMs = Math.round((Number.isFinite(video.currentTime) ? video.currentTime : 0) * 1000);
    // Drop utterances that have already passed playhead by > 2.2s so subtitles catch up fast after seek
    pendingUtterances = pendingUtterances
      .filter((u) => u.gen === seekGeneration && u.endMs >= playMs - 2200)
      .sort((a, b) => a.startMs - b.startMs);

    while (!stopped && inFlightCount < MAX_CONCURRENT_REQUESTS && pendingUtterances.length > 0) {
      // Only transcribe utterances within 28s ahead of playhead so we never burn quota on far-buffered segments
      const next = pendingUtterances[0];
      if (next.startMs > playMs + 28000) break;
      pendingUtterances.shift();

      inFlightCount++;
      const reqStartedAt = Date.now();
      const chunkDurationMs = Math.max(650, Math.round((next.pcm16.length * 1000) / TARGET_RATE));
      void (async () => {
        try {
          const res = await transcribePcm16Unified(next.pcm16, lastContextJa);
          if (stopped || next.gen !== seekGeneration) return;
          commitTranscribedCue(
            res,
            Date.now() - reqStartedAt,
            chunkDurationMs,
            next.startMs,
            next.endMs,
            next.rmsFrames,
            false
          );
        } catch {
          if (!stopped) {
            callbacks.onStatus('云端字幕暂时繁忙，正在自动重试');
          }
        } finally {
          inFlightCount = Math.max(0, inFlightCount - 1);
          if (!stopped) {
            drainPendingUtterances();
          }
        }
      })();
    }
  };

  const flushToServer = async (
    tapSource: HTMLVideoElement,
    capturedStartMs: number,
    capturedEndMs: number,
    capturedRms: number[]
  ) => {
    if (stopped || inFlightCount >= MAX_CONCURRENT_REQUESTS || speechSamples < Math.round(TARGET_RATE * 0.55)) {
      if (speechSamples < Math.round(TARGET_RATE * 0.55)) {
        clearBuffers();
      }
      return;
    }
    const merged = new Int16Array(speechSamples);
    let offset = 0;
    for (const chunk of speechChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const chunkDurationMs = Math.max(650, Math.round((merged.length * 1000) / TARGET_RATE));
    const genAtSend = seekGeneration;
    clearBuffers();

    inFlightCount++;
    const reqStartedAt = Date.now();
    try {
      const data = await transcribePcm16Unified(merged, lastContextJa);
      if (stopped || genAtSend !== seekGeneration) return;
      commitTranscribedCue(
        data,
        Date.now() - reqStartedAt,
        chunkDurationMs,
        capturedStartMs,
        capturedEndMs,
        capturedRms,
        tapSource !== shadowVideo
      );
    } catch {
      if (!stopped) {
        callbacks.onStatus('云端字幕接口暂不可达，请检查网络连接');
      }
    } finally {
      inFlightCount = Math.max(0, inFlightCount - 1);
    }
  };

  const teardownShadowVideo = () => {
    if (shadowSyncInterval !== null) {
      window.clearInterval(shadowSyncInterval);
      shadowSyncInterval = null;
    }
    video.removeEventListener('pause', onMainPause);
    video.removeEventListener('play', onMainPlay);
    video.removeEventListener('seeked', onMainSeeked);
    try {
      if (processor) {
        processor.onaudioprocess = null;
        processor.disconnect();
      }
    } catch {
      // ignore
    }
    try {
      muteSink?.disconnect();
    } catch {
      // ignore
    }
    processor = null;
    muteSink = null;
    try {
      shadowCleanup?.();
    } catch {
      // ignore
    }
    shadowCleanup = null;
    if (shadowVideo) {
      try {
        shadowVideo.pause();
        shadowVideo.removeAttribute('src');
        shadowVideo.load();
      } catch {
        // ignore
      }
      shadowVideo = null;
    }
    if (shadowAudioCtx) {
      try {
        void shadowAudioCtx.close().catch(() => {});
      } catch {
        // ignore
      }
      shadowAudioCtx = null;
    }
  };

  const attachMainVideoTap = (AudioCtx: typeof AudioContext) => {
    lookAheadActive = false;
    nonZeroSeen = false;
    playingSilentFrames = 0;
    clearBuffers();
    try {
      let graph = videoAudioGraphCache.get(video);
      if (!graph) {
        const ctx = new AudioCtx();
        const source = ctx.createMediaElementSource(video);
        source.connect(ctx.destination);
        graph = { ctx, source };
        videoAudioGraphCache.set(video, graph);
      }
      if (graph.ctx.state === 'suspended') {
        void graph.ctx.resume().catch(() => {});
      }
      attachProcessorToSource(graph.ctx, graph.source, video, AudioCtx);
      callbacks.onStatus('监听日语语音中...', '云端日语字幕');
      emitSyncState();
    } catch {
      callbacks.onStatus(
        isNativeApp
          ? '当前直连视频受限，点右上角置顶悬浮即可原生识别'
          : '该跨域视频轨受浏览器安全限制，建议切换 HLS 线路或使用客户端'
      );
    }
  };

  const attachProcessorToSource = (
    ctx: AudioContext,
    source: MediaElementAudioSourceNode,
    tapVideo: HTMLVideoElement,
    AudioCtxCtor: typeof AudioContext
  ) => {
    processor = ctx.createScriptProcessor(4096, 1, 1);
    muteSink = ctx.createGain();
    muteSink.gain.value = 0;

    const inputRate = ctx.sampleRate || 48000;
    const frameDurMs = (4096 * 1000) / inputRate;

    processor.onaudioprocess = (ev) => {
      if (stopped || tapVideo.paused || tapVideo.ended) return;
      const input = ev.inputBuffer.getChannelData(0);
      const rms = computeFloatRms(input);
      if (rms > 0.0001) {
        nonZeroSeen = true;
        playingSilentFrames = 0;
      } else if (!tapVideo.muted && tapVideo.volume > 0 && !nonZeroSeen) {
        playingSilentFrames++;
        // If hidden shadowVideo produces silent frames (CORS / autoplay / decoder limit), auto-fallback to main video!
        if (tapVideo === shadowVideo && playingSilentFrames === 24 && !fellBackFromShadow) {
          fellBackFromShadow = true;
          teardownShadowVideo();
          attachMainVideoTap(AudioCtxCtor);
          return;
        }
        if (tapVideo !== shadowVideo && playingSilentFrames === 42) {
          callbacks.onStatus(
            isNativeApp
              ? '当前直连视频受限，点右上角置顶悬浮即可原生识别'
              : '该跨域视频轨受浏览器安全限制，建议切换 HLS 线路或使用客户端'
          );
        }
      }

      const now = Date.now();
      const mediaNowMs = Math.max(0, Math.round(tapVideo.currentTime * 1000));
      if (rms >= VAD_THRESHOLD) {
        if (speechSamples === 0) {
          speechStartedAtWall = now;
          softDipStartWall = 0;
          speechStartMediaMs = Math.max(0, Math.round(mediaNowMs - frameDurMs));
        }
        lastVoiceAtWall = now;
        speechEndMediaMs = mediaNowMs;
        speechRmsFrames.push(rms);
        const pcm16 = downsampleFloat32ToInt16(input, inputRate, TARGET_RATE);
        speechChunks.push(pcm16);
        speechSamples += pcm16.length;
        if (rms < SOFT_DIP_THRESHOLD) {
          if (softDipStartWall === 0) softDipStartWall = now;
        } else {
          softDipStartWall = 0;
        }
      } else if (speechSamples > 0) {
        if (softDipStartWall === 0) softDipStartWall = now;
        if (now - lastVoiceAtWall < PAUSE_FLUSH_MS) {
          speechRmsFrames.push(rms);
          const pcm16 = downsampleFloat32ToInt16(input, inputRate, TARGET_RATE);
          speechChunks.push(pcm16);
          speechSamples += pcm16.length;
        }
      }

      const enoughSpeechAndPaused =
        speechSamples >= MIN_SPEECH_SAMPLES && lastVoiceAtWall > 0 && now - lastVoiceAtWall >= PAUSE_FLUSH_MS;
      const softBreathSplit =
        speechSamples >= SOFT_SPLIT_SAMPLES && softDipStartWall > 0 && now - softDipStartWall >= SOFT_DIP_FLUSH_MS;
      const reachedMaxChunk =
        speechSamples >= MAX_SPEECH_SAMPLES || (speechStartedAtWall > 0 && speechSamples >= MIN_SPEECH_SAMPLES && now - speechStartedAtWall >= 2250);

      if ((enoughSpeechAndPaused || softBreathSplit || reachedMaxChunk) && inFlightCount < MAX_CONCURRENT_REQUESTS) {
        const sMs = speechStartMediaMs;
        const eMs = Math.max(sMs + 650, speechEndMediaMs);
        const rmsCopy = speechRmsFrames.slice();
        void flushToServer(tapVideo, sMs, eMs, rmsCopy);
      }
    };

    source.connect(processor);
    processor.connect(muteSink);
    muteSink.connect(ctx.destination);
  };

  // Decode an in-memory HLS segment (MPEG-TS / fMP4 / AAC) into exact timestamped VAD speech chunks
  const ingestMediaSegment = (seg: IngestedMediaSegment) => {
    if (stopped || !segmentCaptureMode || !decodeAudioCtx) return;
    if (!seg.bytes || seg.bytes.byteLength < 64) return;
    if (processedSegmentKeys.has(seg.key)) return;
    processedSegmentKeys.add(seg.key);
    if (processedSegmentKeys.size > 160) {
      const oldest = processedSegmentKeys.values().next().value;
      if (oldest) processedSegmentKeys.delete(oldest);
    }

    const genAtIngest = seekGeneration;
    const segStartMs = Math.max(0, Math.round(seg.startSec * 1000));

    let audioBytes: Uint8Array | null = null;
    // Detect MPEG-TS sync byte 0x47 (first byte or within first 188 bytes)
    const looksLikeMpegTs =
      !seg.isAudioOnly &&
      ((seg.bytes[0] === 0x47 && (seg.bytes.byteLength < 189 || seg.bytes[188] === 0x47)) ||
        (seg.bytes.byteLength >= 376 && seg.bytes[188] === 0x47));
    if (looksLikeMpegTs) {
      audioBytes = extractAudioTrackFromMpegTs(seg.bytes);
    } else if (seg.initBytes && seg.initBytes.byteLength > 0) {
      const combined = new Uint8Array(seg.initBytes.byteLength + seg.bytes.byteLength);
      combined.set(seg.initBytes, 0);
      combined.set(seg.bytes, seg.initBytes.byteLength);
      audioBytes = combined;
    } else {
      audioBytes = seg.bytes;
    }

    if (!audioBytes || audioBytes.byteLength < 64) return;
    // Copy to a detached ArrayBuffer because decodeAudioData neuters the buffer it receives
    const copyBuf = new ArrayBuffer(audioBytes.byteLength);
    new Uint8Array(copyBuf).set(audioBytes);

    void decodeAudioCtx
      .decodeAudioData(copyBuf)
      .then((audioBuffer) => {
        if (stopped || genAtIngest !== seekGeneration) return;
        const rate = audioBuffer.sampleRate || 48000;
        const len = audioBuffer.length;
        if (len < Math.round(rate * 0.25)) return;

        // Mix down to mono Float32Array
        const ch0 = audioBuffer.getChannelData(0);
        let mono: Float32Array;
        if (audioBuffer.numberOfChannels > 1) {
          const ch1 = audioBuffer.getChannelData(1);
          mono = new Float32Array(len);
          for (let i = 0; i < len; i++) {
            mono[i] = (ch0[i] + ch1[i]) * 0.5;
          }
        } else {
          mono = ch0;
        }

        // Run frame-by-frame VAD over the decoded segment to emit crisp natural utterances
        const frameSize = Math.max(512, Math.round(rate * 0.08)); // 80ms analysis frames
        const frameDurMs = (frameSize * 1000) / rate;
        let localChunks: Int16Array[] = [];
        let localRms: number[] = [];
        let localSamples = 0;
        let localStartMs = 0;
        let localEndMs = 0;
        let silentTailMs = 0;
        let softDipMs = 0;

        const emitLocalUtterance = () => {
          if (localSamples >= Math.round(TARGET_RATE * 0.58)) {
            const merged = new Int16Array(localSamples);
            let off = 0;
            for (const c of localChunks) {
              merged.set(c, off);
              off += c.length;
            }
            pendingUtterances.push({
              pcm16: merged,
              startMs: localStartMs,
              endMs: Math.max(localStartMs + 650, localEndMs),
              rmsFrames: localRms.slice(),
              gen: genAtIngest,
            });
          }
          localChunks = [];
          localRms = [];
          localSamples = 0;
          silentTailMs = 0;
          softDipMs = 0;
        };

        for (let offset = 0; offset < len; offset += frameSize) {
          const slice = mono.subarray(offset, Math.min(len, offset + frameSize));
          const rms = computeFloatRms(slice);
          const frameStartMs = segStartMs + Math.round((offset * 1000) / rate);
          const frameEndMs = Math.round(frameStartMs + frameDurMs);

          if (rms >= VAD_THRESHOLD) {
            if (localSamples === 0) {
              localStartMs = frameStartMs;
              softDipMs = 0;
            }
            silentTailMs = 0;
            localEndMs = frameEndMs;
            localRms.push(rms);
            const pcm16 = downsampleFloat32ToInt16(slice, rate, TARGET_RATE);
            localChunks.push(pcm16);
            localSamples += pcm16.length;
            if (rms < SOFT_DIP_THRESHOLD) {
              softDipMs += frameDurMs;
            } else {
              softDipMs = 0;
            }
          } else if (localSamples > 0) {
            silentTailMs += frameDurMs;
            softDipMs += frameDurMs;
            if (silentTailMs < PAUSE_FLUSH_MS) {
              localRms.push(rms);
              const pcm16 = downsampleFloat32ToInt16(slice, rate, TARGET_RATE);
              localChunks.push(pcm16);
              localSamples += pcm16.length;
            }
          }

          const pausedDone = localSamples >= MIN_SPEECH_SAMPLES && silentTailMs >= PAUSE_FLUSH_MS;
          const softSplit = localSamples >= SOFT_SPLIT_SAMPLES && softDipMs >= SOFT_DIP_FLUSH_MS;
          const maxCap = localSamples >= MAX_SPEECH_SAMPLES;
          if (pausedDone || softSplit || maxCap) {
            emitLocalUtterance();
          }
        }
        // Flush trailing utterance at segment boundary if meaningful
        emitLocalUtterance();

        drainPendingUtterances();
      })
      .catch(() => {
        // Skip undecodable/non-audio init fragment silently
      });
  };

  // 60fps KTV karaoke & millisecond cue renderer
  let karaokeTickCount = 0;
  const runKaraokeLoop = () => {
    if (stopped) return;
    karaokeTickCount++;
    // Periodically drain queued segment utterances as playhead advances
    if (segmentCaptureMode && karaokeTickCount % 20 === 0 && pendingUtterances.length > 0) {
      drainPendingUtterances();
    }
    if (lookAheadActive) {
      const playMs = Math.round(video.currentTime * 1000);
      const cue = pickActiveSubtitleCue(cueQueue, playMs, 560, 220);
      if (cue) {
        const dur = Math.max(300, cue.endMs - cue.startMs);
        const normT = Math.max(0, Math.min(1, (playMs - cue.startMs) / dur));
        const karaoke = computeJapaneseKaraokeState(cue.ja, normT, cue.energyCurve);
        if (cue.id !== lastDispatchedCueId) {
          lastDispatchedCueId = cue.id;
          callbacks.onCaption({
            ja: cue.ja,
            zh: cue.zh,
            engine: cue.engine || '云端同步字幕',
            latencyMs: cue.asrLatencyMs,
            cueStartMs: cue.startMs,
            cueEndMs: cue.endMs,
            karaoke,
          });
        } else {
          callbacks.onKaraokeTick?.({
            ja: cue.ja,
            zh: cue.zh,
            karaoke,
            visible: true,
          });
        }
      } else if (lastDispatchedCueId) {
        lastDispatchedCueId = '';
        callbacks.onKaraokeTick?.({
          ja: '',
          zh: '',
          karaoke: { charProgress: 0, litCount: 0, activeIndex: -1, activeFraction: 0, fillRatio: 0 },
          visible: false,
        });
      }
    } else if (directCue) {
      const elapsed = Date.now() - directCue.startedAt;
      const normT = Math.max(0, Math.min(1, elapsed / Math.max(600, directCue.durationMs)));
      const karaoke = computeJapaneseKaraokeState(directCue.ja, normT, directCue.energyCurve);
      callbacks.onKaraokeTick?.({
        ja: directCue.ja,
        zh: directCue.zh,
        karaoke,
        visible: elapsed < Math.max(4500, directCue.durationMs + 2200),
      });
    }
    rafId = window.requestAnimationFrame(runKaraokeLoop);
  };

  const onMainPause = () => {
    if (!lookAheadActive || !shadowVideo || pausedMainForSync) return;
    const leadSec = (targetLeadMs + 1200) / 1000;
    if (shadowVideo.currentTime >= video.currentTime + leadSec) {
      shadowVideo.pause();
    }
  };

  const onMainPlay = () => {
    if (!lookAheadActive || !shadowVideo) return;
    if (shadowVideo.paused && !shadowVideo.ended) {
      void shadowVideo.play().catch(() => {});
    }
  };

  const onMainSeeked = () => {
    if (segmentCaptureMode) {
      drainPendingUtterances();
      return;
    }
    if (!lookAheadActive || !shadowVideo) return;
    beginSyncPrebuffer(video.currentTime);
  };

  try {
    const AudioCtx =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      callbacks.onStatus('当前浏览器不支持实时音频轨捕获');
      return { stop: () => {}, reset: () => {}, skipSyncWait: () => {}, ingestMediaSegment: () => {} };
    }

    if (segmentCaptureMode) {
      // Pure CORS-free HLS segment audio decoding! Zero createMediaElementSource, zero shadow <video>!
      decodeAudioCtx = new AudioCtx();
      lookAheadActive = true;
      video.addEventListener('seeked', onMainSeeked);
      callbacks.onStatus('正在实时识别...', '云端免费识别');
      emitSyncState();
    } else {
      const isVod = Number.isFinite(video.duration) && video.duration > 15;
      if (wantSync && isVod && (typeof opts.attachShadowMedia === 'function' || opts.proxyMediaUrl)) {
        try {
          const sv = document.createElement('video');
          sv.playsInline = true;
          sv.muted = false; // Silent via GainNode(0) so Web Audio captures full PCM
          sv.crossOrigin = 'anonymous';
          sv.preload = 'auto';
          if (opts.proxyMediaUrl) {
            sv.src = opts.proxyMediaUrl;
            shadowCleanup = () => {
              sv.removeAttribute('src');
              sv.load();
            };
          } else if (typeof opts.attachShadowMedia === 'function') {
            const cleanupFn = opts.attachShadowMedia(sv);
            shadowCleanup = typeof cleanupFn === 'function' ? cleanupFn : null;
          }
          shadowVideo = sv;

          // If shadowVideo fails to load (e.g. CORS reject on cross-origin MP4), immediately fall back to main video
          sv.addEventListener(
            'error',
            () => {
              if (!stopped && !fellBackFromShadow) {
                fellBackFromShadow = true;
                teardownShadowVideo();
                attachMainVideoTap(AudioCtx);
              }
            },
            { once: true }
          );

          const sCtx = new AudioCtx();
          shadowAudioCtx = sCtx;
          if (sCtx.state === 'suspended') {
            void sCtx.resume().catch(() => {});
          }
          const sSource = sCtx.createMediaElementSource(sv);
          attachProcessorToSource(sCtx, sSource, sv, AudioCtx);
          lookAheadActive = true;

          video.addEventListener('pause', onMainPause);
          video.addEventListener('play', onMainPlay);
          video.addEventListener('seeked', onMainSeeked);

          shadowSyncInterval = window.setInterval(() => {
            if (stopped || !shadowVideo || !lookAheadActive) return;
            const mainMs = video.currentTime * 1000;
            const shadowMs = shadowVideo.currentTime * 1000;
            const lead = shadowMs - mainMs;

            if (video.paused && !pausedMainForSync) {
              if (lead >= targetLeadMs + 1200 && !shadowVideo.paused) {
                shadowVideo.playbackRate = 1.0;
                shadowVideo.pause();
              }
              return;
            }
            if (lead < -1800 || lead > targetLeadMs + 4200) {
              try {
                shadowVideo.currentTime = Math.max(0, (mainMs + Math.min(1800, targetLeadMs)) / 1000);
                shadowVideo.playbackRate = 1.26;
                if (shadowVideo.paused && !shadowVideo.ended) {
                  void shadowVideo.play().catch(() => {});
                }
              } catch {
                // ignore
              }
            } else if (lead > targetLeadMs + 1100) {
              shadowVideo.playbackRate = 1.0;
              if (!shadowVideo.paused) shadowVideo.pause();
            } else if (lead < targetLeadMs - 350) {
              shadowVideo.playbackRate = 1.26;
              if (shadowVideo.paused && !shadowVideo.ended) {
                void shadowVideo.play().catch(() => {});
              }
            } else {
              shadowVideo.playbackRate = 1.0;
              if (shadowVideo.paused && !shadowVideo.ended) {
                void shadowVideo.play().catch(() => {});
              }
            }
          }, 350);

          beginSyncPrebuffer(video.currentTime);
        } catch {
          lookAheadActive = false;
        }
      }

      if (!lookAheadActive) {
        attachMainVideoTap(AudioCtx);
      }
    }

    rafId = window.requestAnimationFrame(runKaraokeLoop);
  } catch {
    callbacks.onStatus(
      isNativeApp
        ? '当前直连视频受限，点右上角置顶悬浮即可原生识别'
        : '无法接入视频音轨，建议切换 HLS 线路或使用客户端'
    );
  }

  return {
    ingestMediaSegment,
    skipSyncWait: () => {
      finishSyncPrebuffer();
    },
    reset: () => {
      seekGeneration++;
      clearBuffers();
      pendingUtterances = [];
      processedSegmentKeys.clear();
      cueQueue = [];
      directCue = null;
      lastDispatchedCueId = '';
      lastContextJa = '';
    },
    stop: () => {
      stopped = true;
      finishSyncPrebuffer();
      if (prebufferDeadlineTimer !== null) {
        window.clearTimeout(prebufferDeadlineTimer);
        prebufferDeadlineTimer = null;
      }
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      video.removeEventListener('seeked', onMainSeeked);
      teardownShadowVideo();
      clearBuffers();
      pendingUtterances = [];
      processedSegmentKeys.clear();
      cueQueue = [];
      directCue = null;
      if (decodeAudioCtx) {
        try {
          void decodeAudioCtx.close().catch(() => {});
        } catch {
          // ignore
        }
        decodeAudioCtx = null;
      }
    },
  };
}

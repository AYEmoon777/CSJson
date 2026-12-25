import { proxyAwareFetch } from './nativeBrowser';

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

export interface WebSubtitleTapOptions {
  endpointUrl?: string;
  syncEnabled?: boolean;
  /** Optional media loader to attach HLS/MP4 stream onto the hidden silent look-ahead <video> */
  attachShadowMedia?: (shadowVideo: HTMLVideoElement) => (() => void) | void;
}

export interface WebSubtitleTapController {
  stop: () => void;
  reset: () => void;
  skipSyncWait: () => void;
}

/**
 * Low-overhead Web Audio PCM capture with RMS VAD + optional VOD Look-Ahead Sync
 * & 60fps Energy-Aligned Japanese Karaoke highlighting.
 *
 * When `syncEnabled` is true on a VOD stream (`duration > 15s`), spins up a silent
 * hidden shadow `<video>` running `leadMs` ahead of the visible `<video>`, briefly
 * pre-buffers the first speech cue (auto-calibrating latency), and renders every
 * cue at the exact millisecond matching `video.currentTime` with KTV karaoke sync.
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

  let stopped = false;
  let processor: ScriptProcessorNode | null = null;
  let muteSink: GainNode | null = null;
  let shadowVideo: HTMLVideoElement | null = null;
  let shadowCleanup: (() => void) | null = null;
  let shadowAudioCtx: AudioContext | null = null;
  let lookAheadActive = false;
  let syncBuffering = false;
  let pausedMainForSync = false;
  let prebufferDeadlineTimer: number | null = null;
  let shadowSyncInterval: number | null = null;
  let rafId: number | null = null;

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
    // Silent background look-ahead catch-up: never pause main playback or flash intermittent sync prompts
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
      const wavBytes = encodePcm16ToWavBytes(merged, TARGET_RATE);
      const audioBase64 = bytesToBase64(wavBytes);
      const resp = await proxyAwareFetch(
        endpointUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audioBase64,
            mimeType: 'audio/wav',
            prevContext: lastContextJa,
          }),
        },
        true
      );
      if (stopped || genAtSend !== seekGeneration) return;
      const data = (await resp.json().catch(() => ({}))) as {
        ja?: string;
        zh?: string;
        engine?: string;
        latencyMs?: number;
        error?: string;
      };
      if (!resp.ok) {
        if (data.error) {
          callbacks.onStatus(data.error);
        }
        return;
      }
      const rttMs = Date.now() - reqStartedAt;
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
          id: `${effectiveStartMs}_${Date.now()}`,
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
          .slice(-40);

        // First speech cue arrived during pre-buffer -> immediately resume main playback in sync!
        if (syncBuffering) {
          finishSyncPrebuffer();
        }
        // If cue already covers current playhead, emit immediately
        const playMs = tapSource === shadowVideo ? video.currentTime * 1000 : capturedEndMs;
        if (playMs >= cue.startMs - 200 && playMs <= cue.endMs + 480) {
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
    } catch {
      if (!stopped) {
        callbacks.onStatus('字幕接口暂不可达（请在网络畅通环境或 Android 客户端使用）');
      }
    } finally {
      inFlightCount = Math.max(0, inFlightCount - 1);
    }
  };

  const attachProcessorToSource = (
    ctx: AudioContext,
    source: MediaElementAudioSourceNode,
    tapVideo: HTMLVideoElement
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
        if (playingSilentFrames === 42) {
          callbacks.onStatus('该跨域视频轨受浏览器安全限制无法抓取音频，Android 端原生播放器可无限制识别');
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

  // 60fps KTV karaoke & millisecond cue renderer
  const runKaraokeLoop = () => {
    if (stopped) return;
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
    // Allow shadow video to finish filling targetLeadMs ahead, then pause to save quota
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
    if (!lookAheadActive || !shadowVideo) return;
    beginSyncPrebuffer(video.currentTime);
  };

  try {
    const AudioCtx =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      callbacks.onStatus('当前浏览器不支持实时音频轨捕获');
      return { stop: () => {}, reset: () => {}, skipSyncWait: () => {} };
    }

    const isVod = Number.isFinite(video.duration) && video.duration > 15;
    if (wantSync && isVod && typeof opts.attachShadowMedia === 'function') {
      try {
        const sv = document.createElement('video');
        sv.playsInline = true;
        sv.muted = false; // Silent via GainNode(0) so Web Audio captures full PCM
        sv.crossOrigin = video.crossOrigin || 'anonymous';
        sv.preload = 'auto';
        const cleanupFn = opts.attachShadowMedia(sv);
        shadowCleanup = typeof cleanupFn === 'function' ? cleanupFn : null;
        shadowVideo = sv;

        const sCtx = new AudioCtx();
        shadowAudioCtx = sCtx;
        if (sCtx.state === 'suspended') {
          void sCtx.resume().catch(() => {});
        }
        const sSource = sCtx.createMediaElementSource(sv);
        // NOTE: Do NOT connect shadow source to sCtx.destination directly -> 100% silent!
        attachProcessorToSource(sCtx, sSource, sv);
        lookAheadActive = true;

        video.addEventListener('pause', onMainPause);
        video.addEventListener('play', onMainPlay);
        video.addEventListener('seeked', onMainSeeked);

        // Drift-lock controller keeps shadow video steadily `targetLeadMs` ahead of visible video
        // using gentle 1.26x catch-up without pausing main playback or skipping dialogue audio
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
      attachProcessorToSource(graph.ctx, graph.source, video);
      callbacks.onStatus('监听日语语音中...', '云端日语字幕');
      emitSyncState();
    }

    rafId = window.requestAnimationFrame(runKaraokeLoop);
  } catch {
    callbacks.onStatus('无法接入视频音轨（跨域视频请使用 Android 客户端原生播放器）');
  }

  return {
    skipSyncWait: () => {
      finishSyncPrebuffer();
    },
    reset: () => {
      seekGeneration++;
      clearBuffers();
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
      if (shadowSyncInterval !== null) {
        window.clearInterval(shadowSyncInterval);
        shadowSyncInterval = null;
      }
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      video.removeEventListener('pause', onMainPause);
      video.removeEventListener('play', onMainPlay);
      video.removeEventListener('seeked', onMainSeeked);
      clearBuffers();
      cueQueue = [];
      directCue = null;
      try {
        if (processor) {
          processor.onaudioprocess = null;
          processor.disconnect();
        }
      } catch {
        // ignore disconnect errors
      }
      try {
        muteSink?.disconnect();
      } catch {
        // ignore disconnect errors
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
    },
  };
}

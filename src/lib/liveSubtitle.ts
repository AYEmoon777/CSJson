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
}

const SUBTITLE_PREFS_KEY = 'sf_live_subtitle_prefs_v1';

export function loadSubtitlePrefs(): SubtitlePrefs {
  const defaults: SubtitlePrefs = {
    mode: 'bilingual',
    fontSize: 'md',
    enginePref: 'auto',
    cloudProvider: 'free_cloud',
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
    return { mode, fontSize, enginePref, cloudProvider };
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

export function normalizeSubtitleLine(raw: string): string {
  return (raw || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Strips SenseVoice metadata tags, emojis, known silence hallucinations, and
 * single-character noise blips from free cloud ASR outputs.
 */
export function cleanCloudSubtitleJapanese(raw: string): string {
  if (!raw) return '';
  const stripped = raw
    .replace(/<\|[^|>]*\|>/g, '')
    .replace(/[\uD800-\uDFFF\u2600-\u27BF]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return '';
  const low = stripped.toLowerCase();
  if (
    low.includes('subtitles by') ||
    low.includes('amara.org') ||
    low.includes('thank you for watching') ||
    low.includes('thanks for watching') ||
    stripped.includes('ご視聴ありがとう') ||
    stripped.includes('チャンネル登録')
  ) {
    return '';
  }
  const meaningful = stripped.replace(/[\p{P}\p{Z}\p{S}。、！？「」『』（）…・〜ー]+/gu, '');
  if (meaningful.length <= 1) return '';
  return stripped;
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

export interface WebSubtitleTapCallbacks {
  onCaption: (caption: { ja: string; zh: string; engine: string; latencyMs?: number }) => void;
  onStatus: (status: string, engine?: string) => void;
}

export interface WebSubtitleTapController {
  stop: () => void;
  reset: () => void;
}

/**
 * Low-overhead Web Audio PCM capture with RMS VAD for browser `<video>` playback.
 * Only sends active speech segments (1.1s–3.2s) to `/api/subtitle/transcribe-ja`
 * with concurrency = 1 so silence never wastes CPU or API calls.
 */
export function startWebVideoSubtitleTap(
  video: HTMLVideoElement,
  callbacks: WebSubtitleTapCallbacks,
  endpointUrl = '/api/subtitle/transcribe-ja'
): WebSubtitleTapController {
  let stopped = false;
  let processor: ScriptProcessorNode | null = null;
  let muteSink: GainNode | null = null;
  let speechChunks: Int16Array[] = [];
  let speechSamples = 0;
  let speechStartedAt = 0;
  let lastVoiceAt = 0;
  let inFlight = false;
  let lastContextJa = '';
  let nonZeroSeen = false;
  let playingSilentFrames = 0;

  const TARGET_RATE = 16000;
  const VAD_THRESHOLD = 0.008;
  const MIN_SPEECH_SAMPLES = Math.round(TARGET_RATE * 1.1);
  const MAX_SPEECH_SAMPLES = Math.round(TARGET_RATE * 3.1);
  const PAUSE_FLUSH_MS = 480;

  const clearBuffers = () => {
    speechChunks = [];
    speechSamples = 0;
    speechStartedAt = 0;
    lastVoiceAt = 0;
  };

  const flushToServer = async () => {
    if (stopped || inFlight || speechSamples < Math.round(TARGET_RATE * 0.6)) {
      clearBuffers();
      return;
    }
    const merged = new Int16Array(speechSamples);
    let offset = 0;
    for (const chunk of speechChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    clearBuffers();

    inFlight = true;
    try {
      const wavBytes = encodePcm16ToWavBytes(merged, TARGET_RATE);
      const audioBase64 = bytesToBase64(wavBytes);
      const resp = await fetch(endpointUrl || '/api/subtitle/transcribe-ja', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64,
          mimeType: 'audio/wav',
          prevContext: lastContextJa,
        }),
      });
      if (stopped) return;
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
      const ja = normalizeSubtitleLine(data.ja || '');
      const zh = normalizeSubtitleLine(data.zh || '');
      if (ja || zh) {
        if (ja) lastContextJa = ja;
        callbacks.onCaption({
          ja,
          zh,
          engine: data.engine || '云端日语字幕',
          latencyMs: data.latencyMs,
        });
      }
    } catch {
      if (!stopped) {
        callbacks.onStatus('字幕接口暂不可达（请在网络畅通环境或 Android 13+ 客户端使用）');
      }
    } finally {
      inFlight = false;
    }
  };

  try {
    const AudioCtx =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      callbacks.onStatus('当前浏览器不支持实时音频轨捕获');
      return { stop: () => {}, reset: () => {} };
    }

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

    processor = graph.ctx.createScriptProcessor(4096, 1, 1);
    muteSink = graph.ctx.createGain();
    muteSink.gain.value = 0;

    const inputRate = graph.ctx.sampleRate || 48000;
    callbacks.onStatus('监听日语语音中...', '云端日语字幕');

    processor.onaudioprocess = (ev) => {
      if (stopped || video.paused || video.ended) return;
      const input = ev.inputBuffer.getChannelData(0);
      const rms = computeFloatRms(input);
      if (rms > 0.0001) {
        nonZeroSeen = true;
        playingSilentFrames = 0;
      } else if (!video.muted && video.volume > 0 && !nonZeroSeen) {
        playingSilentFrames++;
        if (playingSilentFrames === 42) {
          callbacks.onStatus('该跨域视频轨受浏览器安全限制无法抓取音频，Android 端原生播放器可无限制识别');
        }
      }

      const now = Date.now();
      if (rms >= VAD_THRESHOLD) {
        if (speechSamples === 0) speechStartedAt = now;
        lastVoiceAt = now;
        const pcm16 = downsampleFloat32ToInt16(input, inputRate, TARGET_RATE);
        speechChunks.push(pcm16);
        speechSamples += pcm16.length;
      } else if (speechSamples > 0) {
        // Append tiny trailing silence so word endings stay natural
        if (now - lastVoiceAt < PAUSE_FLUSH_MS) {
          const pcm16 = downsampleFloat32ToInt16(input, inputRate, TARGET_RATE);
          speechChunks.push(pcm16);
          speechSamples += pcm16.length;
        }
      }

      const enoughSpeechAndPaused =
        speechSamples >= MIN_SPEECH_SAMPLES && lastVoiceAt > 0 && now - lastVoiceAt >= PAUSE_FLUSH_MS;
      const reachedMaxChunk =
        speechSamples >= MAX_SPEECH_SAMPLES || (speechStartedAt > 0 && now - speechStartedAt >= 3300);

      if ((enoughSpeechAndPaused || reachedMaxChunk) && !inFlight) {
        void flushToServer();
      }
    };

    graph.source.connect(processor);
    processor.connect(muteSink);
    muteSink.connect(graph.ctx.destination);
  } catch {
    callbacks.onStatus('无法接入视频音轨（跨域视频请使用 Android 客户端原生播放器）');
  }

  return {
    reset: () => {
      clearBuffers();
      lastContextJa = '';
    },
    stop: () => {
      stopped = true;
      clearBuffers();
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
    },
  };
}

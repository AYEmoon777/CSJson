package com.streamforge.cloudstream;

import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Base64;

import androidx.media3.common.C;
import androidx.media3.common.audio.BaseAudioProcessor;
import androidx.media3.common.util.UnstableApi;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Dual-engine real-time Japanese speech recognition & Chinese subtitle engine
 * for Media3 ExoPlayer supporting BOTH Android 11/12 AND Android 13+.
 *
 * Engine Modes (user-selectable + OS-aware Auto):
 * - "auto":
 *     * Android 13+ (API 33+): Prefers hardware/NPU on-device SpeechRecognizer
 *       (0 MB download, ~250ms streaming partials, lowest heat), seamlessly
 *       falling back to Local SenseVoice-Small (if downloaded), Cloud Low-Heat
 *       ASR (if backend configured), or system speech service.
 *     * Android 11/12 (API < 33): Uses Local SenseVoice-Small INT8 if already
 *       downloaded, otherwise Cloud Low-Heat ASR if backend URL is configured,
 *       otherwise guides 1-tap offline model download and auto-starts on finish.
 * - "local":
 *     * Android 11/12: Local Sherpa-ONNX SenseVoice-Small INT8 (numThreads=2,
 *       cool thermals, 100% offline ASR + free cached JP->ZH translation).
 *     * Android 13+: Local SenseVoice-Small if downloaded, otherwise System NPU
 *       on-device SpeechRecognizer (or guides SenseVoice download if ROM lacks NPU).
 * - "cloud":
 *     * Android 11+ & 13+: VAD-gated 16kHz WAV speech chunks (1.0s-3.0s, pure
 *       silence skipped, concurrency=1) -> configured backend `/api/subtitle/transcribe-ja`.
 *       Zero device CPU/heat.
 */
@UnstableApi
public class LiveSubtitleEngine {
    public static final String PREF_AUTO = "auto";
    public static final String PREF_LOCAL = "local";
    public static final String PREF_CLOUD = "cloud";

    public static final String ENGINE_NONE = "none";
    public static final String ENGINE_SYSTEM_LOCAL = "system_local";
    public static final String ENGINE_SHERPA_LOCAL = "sherpa_local";
    public static final String ENGINE_CLOUD = "cloud";

    public interface Listener {
        void onSubtitleUpdate(
                String jaText,
                String zhText,
                boolean isFinal,
                String statusText,
                String engineLabel,
                String activeEngineId
        );
    }

    private static final class PcmFrame {
        final byte[] pcm;
        final double rms;
        final long tsMs;

        PcmFrame(byte[] pcm, double rms, long tsMs) {
            this.pcm = pcm;
            this.rms = rms;
            this.tsMs = tsMs;
        }
    }

    private static final int TARGET_SAMPLE_RATE = 16000;
    private static final int BYTES_PER_SEC = TARGET_SAMPLE_RATE * 2;
    private static final int PCM_QUEUE_CAPACITY = 96;
    private static final double VAD_RMS_THRESHOLD = 210.0;
    private static final double CHUNK_SPEECH_RMS = 235.0;
    private static final long VAD_HANGOVER_MS = 1800L;
    private static final long PARTIAL_TRANSLATE_INTERVAL_MS = 520L;
    private static final int TRANSLATE_CACHE_SIZE = 160;

    // VAD speech segmenter thresholds for Sherpa-ONNX & Cloud modes
    private static final int PRE_ROLL_BYTES = (BYTES_PER_SEC * 200) / 1000; // 200ms pre-roll
    private static final int MIN_SPEECH_BYTES = (BYTES_PER_SEC * 900) / 1000; // 0.9s minimum
    private static final int MAX_SPEECH_BYTES = BYTES_PER_SEC * 3; // 3.0s max chunk
    private static final long PAUSE_FLUSH_MS = 430L;

    private final Context appContext;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final TapAudioProcessor audioProcessor = new TapAudioProcessor();
    private final ArrayBlockingQueue<PcmFrame> pcmQueue = new ArrayBlockingQueue<>(PCM_QUEUE_CAPACITY);
    private final AtomicInteger translateSeq = new AtomicInteger(0);
    private final AtomicInteger chunkGen = new AtomicInteger(0);
    private final AtomicReference<byte[]> latestSpeechChunk = new AtomicReference<>(null);
    private final Object chunkSignal = new Object();
    private final SherpaLocalRecognizer sherpaRecognizer = new SherpaLocalRecognizer();

    private final Map<String, String> translationCache = Collections.synchronizedMap(
            new LinkedHashMap<String, String>(TRANSLATE_CACHE_SIZE, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
                    return size() > TRANSLATE_CACHE_SIZE;
                }
            }
    );

    private volatile boolean enabled = false;
    private volatile boolean released = false;
    private volatile String enginePreference = PREF_AUTO;
    private volatile String cloudEndpoint = "";
    private volatile String activeEngineId = ENGINE_NONE;
    private volatile boolean onDeviceFallbackUsed = false;
    private volatile long lastSpeechAtMs = 0L;
    private volatile long lastPartialTranslateAtMs = 0L;
    private volatile String lastJaText = "";
    private volatile String lastZhText = "";
    private volatile String lastTranslatedJa = "";
    private volatile String currentStatus = "";
    private volatile String currentEngineLabel = "";
    private volatile long sessionGeneration = 0L;

    private SpeechRecognizer speechRecognizer;
    private ParcelFileDescriptor pipeReadFd;
    private ParcelFileDescriptor pipeWriteFd;
    private Thread pipeWriterThread;
    private Thread vadCollectorThread;
    private Thread chunkWorkerThread;
    private ExecutorService translateExecutor;
    private Runnable restartRunnable;

    private final SherpaLocalRecognizer.DownloadListener modelDownloadListener = new SherpaLocalRecognizer.DownloadListener() {
        @Override
        public void onDownloadStateChanged(
                final boolean downloading,
                final int progress,
                final boolean downloaded,
                final String statusMessage
        ) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (released || !enabled) return;
                    if (downloading) {
                        if (ENGINE_SHERPA_LOCAL.equals(activeEngineId) || ENGINE_NONE.equals(activeEngineId)) {
                            currentStatus = (statusMessage != null && !statusMessage.isEmpty())
                                    ? statusMessage
                                    : ("下载离线日语模型 " + progress + "%");
                            dispatchUpdate(lastJaText, lastZhText, false, currentStatus, currentEngineLabel);
                        }
                    } else if (downloaded) {
                        // Model just finished downloading! Hot-start local Sherpa-ONNX immediately if desired.
                        if (PREF_LOCAL.equals(enginePreference)
                                || (PREF_AUTO.equals(enginePreference) && !ENGINE_SYSTEM_LOCAL.equals(activeEngineId))) {
                            startRecognitionSession();
                        }
                    } else if (statusMessage != null && !statusMessage.isEmpty()
                            && (ENGINE_SHERPA_LOCAL.equals(activeEngineId) || ENGINE_NONE.equals(activeEngineId))) {
                        currentStatus = statusMessage;
                        dispatchUpdate(lastJaText, lastZhText, true, currentStatus, currentEngineLabel);
                    }
                }
            });
        }
    };

    public LiveSubtitleEngine(Context context, Listener listener) {
        this.appContext = context.getApplicationContext();
        this.listener = listener;
        SherpaLocalRecognizer.addDownloadListener(modelDownloadListener);
    }

    public TapAudioProcessor getAudioProcessor() {
        return audioProcessor;
    }

    public boolean isEnabled() {
        return enabled;
    }

    public String getEnginePreference() {
        return enginePreference;
    }

    public String getActiveEngineId() {
        return activeEngineId;
    }

    public String getLastJaText() {
        return lastJaText;
    }

    public String getLastZhText() {
        return lastZhText;
    }

    public String getStatusText() {
        return currentStatus;
    }

    public String getEngineLabel() {
        return currentEngineLabel;
    }

    public static String normalizeEnginePreference(String raw) {
        if (PREF_LOCAL.equalsIgnoreCase(raw)) return PREF_LOCAL;
        if (PREF_CLOUD.equalsIgnoreCase(raw)) return PREF_CLOUD;
        return PREF_AUTO;
    }

    public void setEngineConfig(final String pref, final String endpoint) {
        if (released) return;
        final String nextPref = normalizeEnginePreference(pref);
        final String nextEndpoint = sanitizeEndpoint(endpoint);
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (released) return;
                boolean changed = !nextPref.equals(enginePreference) || !nextEndpoint.equals(cloudEndpoint);
                enginePreference = nextPref;
                cloudEndpoint = nextEndpoint;
                if (changed && enabled) {
                    onDeviceFallbackUsed = false;
                    lastJaText = "";
                    lastZhText = "";
                    lastTranslatedJa = "";
                    startRecognitionSession();
                }
            }
        });
    }

    public void setEnabled(final boolean enable) {
        if (released) return;
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (released) return;
                if (enabled == enable) return;
                enabled = enable;
                audioProcessor.setCaptureEnabled(enable);
                if (enable) {
                    onDeviceFallbackUsed = false;
                    lastJaText = "";
                    lastZhText = "";
                    lastTranslatedJa = "";
                    ensureTranslateExecutor();
                    startRecognitionSession();
                } else {
                    stopRecognitionSession(true);
                    activeEngineId = ENGINE_NONE;
                    currentStatus = "";
                    currentEngineLabel = "";
                    lastJaText = "";
                    lastZhText = "";
                    lastTranslatedJa = "";
                    dispatchUpdate("", "", true, "", "");
                }
            }
        });
    }

    public void onSeek() {
        pcmQueue.clear();
        latestSpeechChunk.set(null);
        chunkGen.incrementAndGet();
        if (!enabled || released) return;
        translateSeq.incrementAndGet();
        lastJaText = "";
        lastZhText = "";
        lastTranslatedJa = "";
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (!enabled || released) return;
                dispatchUpdate("", "", true, currentStatus, currentEngineLabel);
            }
        });
    }

    public void release() {
        released = true;
        enabled = false;
        audioProcessor.setCaptureEnabled(false);
        SherpaLocalRecognizer.removeDownloadListener(modelDownloadListener);
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                stopRecognitionSession(true);
            }
        });
        sherpaRecognizer.release();
        ExecutorService exec = translateExecutor;
        translateExecutor = null;
        if (exec != null) {
            exec.shutdownNow();
        }
    }

    private static String sanitizeEndpoint(String raw) {
        if (raw == null) return "";
        String t = raw.trim();
        if (t.isEmpty()) return "";
        String low = t.toLowerCase(Locale.ROOT);
        if (!low.startsWith("http://") && !low.startsWith("https://")) return "";
        return t;
    }

    private boolean hasCloudEndpoint() {
        return cloudEndpoint != null && !cloudEndpoint.isEmpty();
    }

    private synchronized void ensureTranslateExecutor() {
        if (translateExecutor == null || translateExecutor.isShutdown()) {
            translateExecutor = Executors.newSingleThreadExecutor();
        }
    }

    /**
     * Resolves the optimal recognition engine based on user selection AND Android OS version:
     * - Android 13+ (API 33+): supports hardware/NPU SpeechRecognizer pipe + Sherpa-ONNX + Cloud
     * - Android 11/12 (API < 33): supports Sherpa-ONNX local offline + Cloud low-heat ASR
     */
    private String resolveTargetEngine() {
        boolean isApi33Plus = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU;
        boolean sherpaLibReady = SherpaLocalRecognizer.isLibraryAvailable();
        boolean sherpaModelReady = sherpaLibReady && SherpaLocalRecognizer.isModelDownloaded(appContext);
        boolean cloudReady = hasCloudEndpoint();
        boolean sysOnDeviceReady = isApi33Plus && !onDeviceFallbackUsed
                && SpeechRecognizer.isOnDeviceRecognitionAvailable(appContext);
        boolean sysAnyReady = isApi33Plus && SpeechRecognizer.isRecognitionAvailable(appContext);

        if (PREF_CLOUD.equals(enginePreference)) {
            return ENGINE_CLOUD;
        }

        if (PREF_LOCAL.equals(enginePreference)) {
            if (sherpaModelReady) return ENGINE_SHERPA_LOCAL;
            if (sysOnDeviceReady) return ENGINE_SYSTEM_LOCAL;
            return ENGINE_SHERPA_LOCAL;
        }

        // PREF_AUTO: automatic OS-version-aware engine selection
        if (isApi33Plus) {
            if (sysOnDeviceReady) return ENGINE_SYSTEM_LOCAL;
            if (sherpaModelReady) return ENGINE_SHERPA_LOCAL;
            if (cloudReady) return ENGINE_CLOUD;
            if (sysAnyReady) return ENGINE_SYSTEM_LOCAL;
            return ENGINE_SHERPA_LOCAL;
        } else {
            // Android 11 / 12 (API 30-32): never rely on API 33 EXTRA_AUDIO_SOURCE!
            if (sherpaModelReady) return ENGINE_SHERPA_LOCAL;
            if (cloudReady) return ENGINE_CLOUD;
            return ENGINE_SHERPA_LOCAL;
        }
    }

    private void startRecognitionSession() {
        if (!enabled || released) return;
        stopRecognitionSession(false);

        String target = resolveTargetEngine();
        if (ENGINE_SYSTEM_LOCAL.equals(target)) {
            startSystemSpeechSession();
        } else if (ENGINE_CLOUD.equals(target)) {
            startCloudChunkSession();
        } else {
            startSherpaLocalSession();
        }
    }

    private String osPrefix() {
        return "Android " + Build.VERSION.RELEASE;
    }

    private void startSherpaLocalSession() {
        activeEngineId = ENGINE_SHERPA_LOCAL;
        boolean autoMode = PREF_AUTO.equals(enginePreference);
        currentEngineLabel = autoMode ? ("本地离线 · " + osPrefix()) : "本地离线 SenseVoice";

        if (!SherpaLocalRecognizer.isLibraryAvailable()) {
            currentStatus = "当前安装包未内置本地离线识别库，请更新 APK 或切换「云端」引擎";
            dispatchUpdate("", "", true, currentStatus, currentEngineLabel);
            return;
        }

        if (!SherpaLocalRecognizer.isModelDownloaded(appContext)) {
            if (SherpaLocalRecognizer.isDownloading()) {
                int pct = SherpaLocalRecognizer.getDownloadProgress();
                String dlMsg = SherpaLocalRecognizer.getDownloadStatus();
                currentStatus = !dlMsg.isEmpty() ? dlMsg : ("下载离线日语模型中 " + pct + "%");
            } else {
                currentStatus = "首次本地离线识别需下载日语模型 (~226MB)，点击下方「下载离线模型」即可";
            }
            dispatchUpdate("", "", true, currentStatus, currentEngineLabel);
            return;
        }

        final long gen = ++sessionGeneration;
        chunkGen.incrementAndGet();
        latestSpeechChunk.set(null);
        currentStatus = sherpaRecognizer.isInitialized() ? "本地离线监听日语中..." : "正在加载离线日语模型...";
        dispatchUpdate(lastJaText, lastZhText, false, currentStatus, currentEngineLabel);

        startVadCollectorThread(gen);

        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                if (!sherpaRecognizer.initIfReady(appContext)) {
                    if (gen == sessionGeneration && enabled && !released) {
                        String err = sherpaRecognizer.getLastInitError();
                        currentStatus = "本地离线模型加载失败：" + (err.isEmpty() ? "未知错误" : err);
                        dispatchUpdate(lastJaText, lastZhText, true, currentStatus, currentEngineLabel);
                    }
                    return;
                }
                if (gen == sessionGeneration && enabled && !released) {
                    currentStatus = "本地离线监听中";
                    dispatchUpdate(lastJaText, lastZhText, false, currentStatus, currentEngineLabel);
                }

                while (enabled && !released && gen == sessionGeneration) {
                    byte[] pcmChunk = takeLatestSpeechChunk(gen);
                    if (pcmChunk == null || gen != sessionGeneration || !enabled || released) continue;
                    int activeChunkGen = chunkGen.get();
                    String ja = sherpaRecognizer.transcribe16kPcm16(pcmChunk);
                    if (gen != sessionGeneration || !enabled || released || activeChunkGen != chunkGen.get()) {
                        continue;
                    }
                    if (ja != null && !ja.isEmpty()) {
                        handleRecognizedJapanese(ja, true);
                    }
                }
            }
        }, "sf-subtitle-sherpa-worker");
        worker.setDaemon(true);
        worker.setPriority(Thread.NORM_PRIORITY - 1);
        chunkWorkerThread = worker;
        worker.start();
    }

    private void startCloudChunkSession() {
        activeEngineId = ENGINE_CLOUD;
        boolean autoMode = PREF_AUTO.equals(enginePreference);
        currentEngineLabel = autoMode ? ("云端低耗 · " + osPrefix()) : "云端低耗日语";

        if (!hasCloudEndpoint()) {
            currentStatus = "未配置云端字幕后端地址，请先配置后端或切回「本地」离线模式";
            dispatchUpdate("", "", true, currentStatus, currentEngineLabel);
            return;
        }

        final long gen = ++sessionGeneration;
        chunkGen.incrementAndGet();
        latestSpeechChunk.set(null);
        currentStatus = "云端低耗监听日语中...";
        dispatchUpdate(lastJaText, lastZhText, false, currentStatus, currentEngineLabel);

        startVadCollectorThread(gen);

        final String endpoint = cloudEndpoint;
        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                while (enabled && !released && gen == sessionGeneration) {
                    byte[] pcmChunk = takeLatestSpeechChunk(gen);
                    if (pcmChunk == null || gen != sessionGeneration || !enabled || released) continue;
                    int activeChunkGen = chunkGen.get();
                    CloudResult res = postCloudTranscribe(endpoint, pcmChunk, lastJaText);
                    if (gen != sessionGeneration || !enabled || released || activeChunkGen != chunkGen.get()) {
                        continue;
                    }
                    if (res == null) {
                        currentStatus = "云端字幕接口暂不可达，请检查网络或切回「本地」";
                        dispatchUpdate(lastJaText, lastZhText, false, currentStatus, currentEngineLabel);
                        sleepQuietly(1800L);
                        continue;
                    }
                    if (res.error != null && !res.error.isEmpty()) {
                        currentStatus = res.error;
                        dispatchUpdate(lastJaText, lastZhText, false, currentStatus, currentEngineLabel);
                        sleepQuietly(2200L);
                        continue;
                    }
                    if (!res.ja.isEmpty() || !res.zh.isEmpty()) {
                        currentStatus = "";
                        if (!res.ja.isEmpty()) lastJaText = res.ja;
                        if (!res.zh.isEmpty()) {
                            lastZhText = res.zh;
                            if (!res.ja.isEmpty()) {
                                translationCache.put(res.ja, res.zh);
                            }
                        }
                        if (res.zh.isEmpty() && !res.ja.isEmpty()) {
                            handleRecognizedJapanese(res.ja, true);
                        } else {
                            dispatchUpdate(lastJaText, lastZhText, true, "", currentEngineLabel);
                        }
                    }
                }
            }
        }, "sf-subtitle-cloud-worker");
        worker.setDaemon(true);
        worker.setPriority(Thread.NORM_PRIORITY - 1);
        chunkWorkerThread = worker;
        worker.start();
    }

    private void startVadCollectorThread(final long gen) {
        Thread collector = new Thread(new Runnable() {
            @Override
            public void run() {
                ByteArrayOutputStream preRoll = new ByteArrayOutputStream(PRE_ROLL_BYTES + 4096);
                ByteArrayOutputStream speechBuf = new ByteArrayOutputStream(MAX_SPEECH_BYTES + 4096);
                long lastVoiceAt = 0L;
                long speechStartAt = 0L;
                int seenChunkGen = chunkGen.get();

                while (enabled && !released && gen == sessionGeneration) {
                    int curGen = chunkGen.get();
                    if (curGen != seenChunkGen) {
                        seenChunkGen = curGen;
                        preRoll.reset();
                        speechBuf.reset();
                        lastVoiceAt = 0L;
                        speechStartAt = 0L;
                    }
                    PcmFrame frame;
                    try {
                        frame = pcmQueue.poll(80, TimeUnit.MILLISECONDS);
                    } catch (InterruptedException ignored) {
                        break;
                    }
                    long now = System.currentTimeMillis();
                    if (frame != null && frame.pcm != null && frame.pcm.length > 0) {
                        boolean isVoice = frame.rms >= CHUNK_SPEECH_RMS;
                        if (isVoice) {
                            if (speechBuf.size() == 0) {
                                byte[] pre = preRoll.toByteArray();
                                if (pre.length > 0) {
                                    int start = Math.max(0, pre.length - PRE_ROLL_BYTES);
                                    speechBuf.write(pre, start, pre.length - start);
                                }
                                preRoll.reset();
                                speechStartAt = now;
                            }
                            speechBuf.write(frame.pcm, 0, frame.pcm.length);
                            lastVoiceAt = now;
                        } else if (speechBuf.size() > 0) {
                            if (now - lastVoiceAt < PAUSE_FLUSH_MS) {
                                speechBuf.write(frame.pcm, 0, frame.pcm.length);
                            }
                        } else {
                            preRoll.write(frame.pcm, 0, frame.pcm.length);
                            if (preRoll.size() > PRE_ROLL_BYTES * 2) {
                                byte[] all = preRoll.toByteArray();
                                preRoll.reset();
                                preRoll.write(all, all.length - PRE_ROLL_BYTES, PRE_ROLL_BYTES);
                            }
                        }
                    }

                    int buffered = speechBuf.size();
                    boolean enoughAndPaused = buffered >= MIN_SPEECH_BYTES
                            && lastVoiceAt > 0L
                            && (now - lastVoiceAt >= PAUSE_FLUSH_MS);
                    boolean reachedMax = buffered >= MAX_SPEECH_BYTES
                            || (speechStartAt > 0L && buffered >= MIN_SPEECH_BYTES && (now - speechStartAt >= 3200L));
                    boolean staleTail = buffered > 0
                            && buffered < MIN_SPEECH_BYTES
                            && lastVoiceAt > 0L
                            && (now - lastVoiceAt >= 1200L);

                    if (enoughAndPaused || reachedMax) {
                        byte[] readyChunk = speechBuf.toByteArray();
                        speechBuf.reset();
                        lastVoiceAt = 0L;
                        speechStartAt = 0L;
                        publishLatestSpeechChunk(readyChunk);
                    } else if (staleTail) {
                        // Discard very short noise spikes (<0.9s) so we never burn CPU/API on clicks or sighs
                        speechBuf.reset();
                        lastVoiceAt = 0L;
                        speechStartAt = 0L;
                    }
                }
            }
        }, "sf-subtitle-vad-collector");
        collector.setDaemon(true);
        collector.setPriority(Thread.NORM_PRIORITY - 1);
        vadCollectorThread = collector;
        collector.start();
    }

    private void publishLatestSpeechChunk(byte[] chunk) {
        if (chunk == null || chunk.length < MIN_SPEECH_BYTES) return;
        latestSpeechChunk.set(chunk);
        synchronized (chunkSignal) {
            chunkSignal.notifyAll();
        }
    }

    private byte[] takeLatestSpeechChunk(long gen) {
        while (enabled && !released && gen == sessionGeneration) {
            byte[] got = latestSpeechChunk.getAndSet(null);
            if (got != null) return got;
            synchronized (chunkSignal) {
                if (latestSpeechChunk.get() != null) continue;
                try {
                    chunkSignal.wait(250L);
                } catch (InterruptedException ignored) {
                    return null;
                }
            }
        }
        return null;
    }

    private void startSystemSpeechSession() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            // Safety guard: Android 11/12 never enters SpeechRecognizer pipe
            if (hasCloudEndpoint()) {
                startCloudChunkSession();
            } else {
                startSherpaLocalSession();
            }
            return;
        }

        boolean useOnDevice = !onDeviceFallbackUsed
                && SpeechRecognizer.isOnDeviceRecognitionAvailable(appContext);
        boolean canSystemOnline = SpeechRecognizer.isRecognitionAvailable(appContext);

        if (!useOnDevice && !canSystemOnline) {
            if (SherpaLocalRecognizer.isModelDownloaded(appContext)) {
                startSherpaLocalSession();
                return;
            }
            if (PREF_AUTO.equals(enginePreference) && hasCloudEndpoint()) {
                startCloudChunkSession();
                return;
            }
            startSherpaLocalSession();
            return;
        }

        try {
            ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
            pipeReadFd = pipe[0];
            pipeWriteFd = pipe[1];

            final long gen = ++sessionGeneration;
            activeEngineId = ENGINE_SYSTEM_LOCAL;
            speechRecognizer = useOnDevice
                    ? SpeechRecognizer.createOnDeviceSpeechRecognizer(appContext)
                    : SpeechRecognizer.createSpeechRecognizer(appContext);
            currentEngineLabel = useOnDevice
                    ? (PREF_AUTO.equals(enginePreference) ? ("系统 NPU · " + osPrefix()) : "本地 NPU 离线日语")
                    : "系统低耗日语引擎";
            currentStatus = useOnDevice ? "本地 NPU 监听日语中..." : "正在实时识别日语...";
            dispatchUpdate(lastJaText, lastZhText, false, currentStatus, currentEngineLabel);

            final boolean startedOnDevice = useOnDevice;
            speechRecognizer.setRecognitionListener(new RecognitionListener() {
                @Override
                public void onReadyForSpeech(Bundle params) {
                    if (gen != sessionGeneration || !enabled) return;
                    currentStatus = startedOnDevice ? "本地 NPU 监听中" : "实时监听中";
                    dispatchUpdate(lastJaText, lastZhText, false, currentStatus, currentEngineLabel);
                }

                @Override
                public void onBeginningOfSpeech() {
                }

                @Override
                public void onRmsChanged(float rmsdB) {
                }

                @Override
                public void onBufferReceived(byte[] buffer) {
                }

                @Override
                public void onEndOfSpeech() {
                }

                @Override
                public void onError(int error) {
                    if (gen != sessionGeneration || !enabled || released) return;
                    if (error == 12 || error == 13) {
                        // ERROR_LANGUAGE_NOT_SUPPORTED (12) / ERROR_LANGUAGE_UNAVAILABLE (13)
                        if (startedOnDevice && !onDeviceFallbackUsed) {
                            onDeviceFallbackUsed = true;
                            if (SherpaLocalRecognizer.isModelDownloaded(appContext)) {
                                currentStatus = "系统未装日语离线包，已自动切换本地 SenseVoice 模型";
                                dispatchUpdate(lastJaText, lastZhText, false, currentStatus, "本地离线 SenseVoice");
                                scheduleSessionRestart(220L);
                                return;
                            }
                            if (PREF_AUTO.equals(enginePreference) && hasCloudEndpoint()) {
                                currentStatus = "系统未装日语离线包，已自动切换云端低耗识别";
                                dispatchUpdate(lastJaText, lastZhText, false, currentStatus, "云端低耗日语");
                                scheduleSessionRestart(220L);
                                return;
                            }
                            if (SpeechRecognizer.isRecognitionAvailable(appContext)) {
                                currentStatus = "未检测到系统日语离线包，已自动切换系统低耗识别...";
                                dispatchUpdate(lastJaText, lastZhText, false, currentStatus, "系统低耗日语引擎");
                                scheduleSessionRestart(300L);
                                return;
                            }
                        }
                        // Fallback guidance: user can download self-contained SenseVoice model in 1 tap
                        startSherpaLocalSession();
                        return;
                    }
                    if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
                        onDeviceFallbackUsed = true;
                        startSherpaLocalSession();
                        return;
                    }
                    long backoff = (error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY) ? 650L : 260L;
                    scheduleSessionRestart(backoff);
                }

                @Override
                public void onResults(Bundle results) {
                    if (gen != sessionGeneration || !enabled || released) return;
                    handleRecognitionBundle(results, true);
                    scheduleSessionRestart(120L);
                }

                @Override
                public void onSegmentResults(Bundle segmentResults) {
                    if (gen != sessionGeneration || !enabled || released) return;
                    handleRecognitionBundle(segmentResults, true);
                }

                @Override
                public void onEndOfSegmentedSession() {
                    if (gen != sessionGeneration || !enabled || released) return;
                    scheduleSessionRestart(120L);
                }

                @Override
                public void onPartialResults(Bundle partialResults) {
                    if (gen != sessionGeneration || !enabled || released) return;
                    handleRecognitionBundle(partialResults, false);
                }

                @Override
                public void onEvent(int eventType, Bundle params) {
                }
            });

            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "ja-JP");
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, "ja-JP");
            intent.putExtra(RecognizerIntent.EXTRA_ONLY_RETURN_LANGUAGE_PREFERENCE, true);
            intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
            intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            if (useOnDevice) {
                intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
            }
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, pipeReadFd);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, android.media.AudioFormat.ENCODING_PCM_16BIT);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, TARGET_SAMPLE_RATE);
            intent.putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE);

            startPipeWriterThread(pipeWriteFd, gen);
            speechRecognizer.startListening(intent);
        } catch (Throwable t) {
            String msg = t.getMessage() != null ? t.getMessage() : "启动失败";
            currentStatus = "实时字幕启动异常：" + msg;
            dispatchUpdate(lastJaText, lastZhText, true, currentStatus, currentEngineLabel);
            stopRecognitionSession(false);
        }
    }

    private void startPipeWriterThread(final ParcelFileDescriptor writeFd, final long gen) {
        final byte[] silentFrame = new byte[640]; // 20ms of 16kHz 16-bit mono silence
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                OutputStream os = new ParcelFileDescriptor.AutoCloseOutputStream(writeFd);
                try {
                    while (enabled && !released && gen == sessionGeneration) {
                        PcmFrame frame = pcmQueue.poll(60, TimeUnit.MILLISECONDS);
                        if (frame != null && frame.pcm != null && frame.pcm.length > 0) {
                            os.write(frame.pcm);
                        } else {
                            os.write(silentFrame);
                        }
                    }
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                } catch (IOException ignored) {
                    // Pipe closed when session recycles
                } finally {
                    try {
                        os.close();
                    } catch (Exception ignored) {
                    }
                }
            }
        }, "sf-subtitle-pcm-pipe");
        t.setDaemon(true);
        t.setPriority(Thread.NORM_PRIORITY - 1);
        pipeWriterThread = t;
        t.start();
    }

    private void scheduleSessionRestart(long delayMs) {
        if (!enabled || released) return;
        if (restartRunnable != null) {
            mainHandler.removeCallbacks(restartRunnable);
        }
        restartRunnable = new Runnable() {
            @Override
            public void run() {
                restartRunnable = null;
                if (enabled && !released) {
                    startRecognitionSession();
                }
            }
        };
        mainHandler.postDelayed(restartRunnable, Math.max(80L, delayMs));
    }

    private void stopRecognitionSession(boolean clearQueue) {
        sessionGeneration++;
        chunkGen.incrementAndGet();
        latestSpeechChunk.set(null);
        synchronized (chunkSignal) {
            chunkSignal.notifyAll();
        }
        if (restartRunnable != null) {
            mainHandler.removeCallbacks(restartRunnable);
            restartRunnable = null;
        }
        if (speechRecognizer != null) {
            try {
                speechRecognizer.cancel();
            } catch (Exception ignored) {
            }
            try {
                speechRecognizer.destroy();
            } catch (Exception ignored) {
            }
            speechRecognizer = null;
        }
        Thread writer = pipeWriterThread;
        pipeWriterThread = null;
        if (writer != null) {
            writer.interrupt();
        }
        Thread collector = vadCollectorThread;
        vadCollectorThread = null;
        if (collector != null) {
            collector.interrupt();
        }
        Thread worker = chunkWorkerThread;
        chunkWorkerThread = null;
        if (worker != null) {
            worker.interrupt();
        }
        if (pipeWriteFd != null) {
            try {
                pipeWriteFd.close();
            } catch (Exception ignored) {
            }
            pipeWriteFd = null;
        }
        if (pipeReadFd != null) {
            try {
                pipeReadFd.close();
            } catch (Exception ignored) {
            }
            pipeReadFd = null;
        }
        if (clearQueue) {
            pcmQueue.clear();
        }
    }

    private void handleRecognitionBundle(Bundle bundle, boolean isFinal) {
        if (bundle == null) return;
        ArrayList<String> matches = bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (matches == null || matches.isEmpty()) return;
        String raw = matches.get(0);
        if (raw == null) return;
        String cleanJa = raw.replace('\r', ' ').replace('\n', ' ').replaceAll("\\s+", " ").trim();
        if (cleanJa.isEmpty()) return;
        handleRecognizedJapanese(cleanJa, isFinal);
    }

    private void handleRecognizedJapanese(String cleanJa, boolean isFinal) {
        if (cleanJa == null || cleanJa.isEmpty()) return;
        lastJaText = cleanJa;
        currentStatus = "";

        String cached = translationCache.get(cleanJa);
        if (cached != null) {
            lastZhText = cached;
            lastTranslatedJa = cleanJa;
            dispatchUpdate(cleanJa, cached, isFinal, "", currentEngineLabel);
            return;
        }

        // Emit Japanese immediately (0ms UI wait!) while Chinese translates asynchronously
        dispatchUpdate(cleanJa, lastZhText, isFinal, "", currentEngineLabel);

        long now = System.currentTimeMillis();
        boolean shouldTranslate = isFinal
                || (!cleanJa.equals(lastTranslatedJa)
                && (now - lastPartialTranslateAtMs >= PARTIAL_TRANSLATE_INTERVAL_MS));
        if (!shouldTranslate) return;

        lastPartialTranslateAtMs = now;
        lastTranslatedJa = cleanJa;
        requestTranslationAsync(cleanJa, isFinal);
    }

    private void requestTranslationAsync(final String jaText, final boolean isFinal) {
        ensureTranslateExecutor();
        final int seq = translateSeq.incrementAndGet();
        ExecutorService exec = translateExecutor;
        if (exec == null || exec.isShutdown()) return;
        exec.submit(new Runnable() {
            @Override
            public void run() {
                if (!enabled || released || seq != translateSeq.get()) return;
                String zh = translateJaToZh(jaText);
                if (!enabled || released) return;
                if (zh != null && !zh.isEmpty()) {
                    translationCache.put(jaText, zh);
                    if (seq == translateSeq.get() || jaText.equals(lastJaText)) {
                        lastZhText = zh;
                        dispatchUpdate(lastJaText.isEmpty() ? jaText : lastJaText, zh, isFinal, "", currentEngineLabel);
                    }
                }
            }
        });
    }

    private void dispatchUpdate(
            final String jaText,
            final String zhText,
            final boolean isFinal,
            final String statusText,
            final String engineLabel
    ) {
        if (listener == null) return;
        final String engId = activeEngineId != null ? activeEngineId : ENGINE_NONE;
        if (Looper.myLooper() == Looper.getMainLooper()) {
            listener.onSubtitleUpdate(jaText, zhText, isFinal, statusText, engineLabel, engId);
        } else {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    listener.onSubtitleUpdate(jaText, zhText, isFinal, statusText, engineLabel, engId);
                }
            });
        }
    }

    private static final class CloudResult {
        final String ja;
        final String zh;
        final String error;

        CloudResult(String ja, String zh, String error) {
            this.ja = ja != null ? ja : "";
            this.zh = zh != null ? zh : "";
            this.error = error != null ? error : "";
        }
    }

    private static CloudResult postCloudTranscribe(String endpoint, byte[] pcm16Le, String prevContext) {
        HttpURLConnection conn = null;
        try {
            byte[] wav = wrapPcm16AsWav(pcm16Le, TARGET_SAMPLE_RATE);
            String b64 = Base64.encodeToString(wav, Base64.NO_WRAP);
            JSONObject payload = new JSONObject();
            payload.put("audioBase64", b64);
            payload.put("mimeType", "audio/wav");
            if (prevContext != null && !prevContext.isEmpty()) {
                payload.put("prevContext", prevContext.length() > 80 ? prevContext.substring(0, 80) : prevContext);
            }
            byte[] bodyBytes = payload.toString().getBytes(StandardCharsets.UTF_8);

            URL url = new URL(endpoint);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(12000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Accept", "application/json");
            conn.setFixedLengthStreamingMode(bodyBytes.length);
            OutputStream os = conn.getOutputStream();
            try {
                os.write(bodyBytes);
                os.flush();
            } finally {
                os.close();
            }

            int code = conn.getResponseCode();
            InputStream stream = (code >= 200 && code < 300) ? conn.getInputStream() : conn.getErrorStream();
            String respText = readStreamUtf8(stream, 65536);
            JSONObject obj = respText.trim().startsWith("{") ? new JSONObject(respText) : new JSONObject();
            if (code < 200 || code >= 300) {
                String err = obj.optString("error", "云端字幕服务异常 (HTTP " + code + ")");
                return new CloudResult("", "", err);
            }
            String ja = obj.optString("ja", "").replace('\r', ' ').replace('\n', ' ').trim();
            String zh = obj.optString("zh", "").replace('\r', ' ').replace('\n', ' ').trim();
            return new CloudResult(ja, zh, "");
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static byte[] wrapPcm16AsWav(byte[] pcm16Le, int sampleRate) {
        int dataLen = pcm16Le.length;
        int totalLen = 44 + dataLen;
        byte[] wav = new byte[totalLen];
        ByteBuffer header = ByteBuffer.wrap(wav, 0, 44).order(ByteOrder.LITTLE_ENDIAN);
        header.put((byte) 'R').put((byte) 'I').put((byte) 'F').put((byte) 'F');
        header.putInt(36 + dataLen);
        header.put((byte) 'W').put((byte) 'A').put((byte) 'V').put((byte) 'E');
        header.put((byte) 'f').put((byte) 'm').put((byte) 't').put((byte) ' ');
        header.putInt(16); // PCM subchunk size
        header.putShort((short) 1); // PCM format
        header.putShort((short) 1); // Mono
        header.putInt(sampleRate);
        header.putInt(sampleRate * 2); // ByteRate
        header.putShort((short) 2); // BlockAlign
        header.putShort((short) 16); // BitsPerSample
        header.put((byte) 'd').put((byte) 'a').put((byte) 't').put((byte) 'a');
        header.putInt(dataLen);
        System.arraycopy(pcm16Le, 0, wav, 44, dataLen);
        return wav;
    }

    private static void sleepQuietly(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    private static String translateJaToZh(String jaText) {
        if (jaText == null || jaText.trim().isEmpty()) return "";
        String gtx = translateViaGoogleGtx(jaText);
        if (gtx != null && !gtx.isEmpty()) return gtx;
        String mm = translateViaMyMemory(jaText);
        return mm != null ? mm : "";
    }

    private static String translateViaGoogleGtx(String jaText) {
        HttpURLConnection conn = null;
        try {
            String q = URLEncoder.encode(jaText, "UTF-8");
            URL url = new URL("https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=zh-CN&dt=t&q=" + q);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(3500);
            conn.setReadTimeout(4500);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36");
            conn.setRequestProperty("Accept", "application/json,*/*");
            if (conn.getResponseCode() != 200) return null;
            String body = readStreamUtf8(conn.getInputStream(), 65536);
            JSONArray root = new JSONArray(body);
            JSONArray sentences = root.optJSONArray(0);
            if (sentences == null) return null;
            StringBuilder out = new StringBuilder();
            for (int i = 0; i < sentences.length(); i++) {
                JSONArray seg = sentences.optJSONArray(i);
                if (seg != null) {
                    String piece = seg.optString(0, "");
                    if (!piece.isEmpty()) out.append(piece);
                }
            }
            return out.toString().trim();
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String translateViaMyMemory(String jaText) {
        HttpURLConnection conn = null;
        try {
            String q = URLEncoder.encode(jaText, "UTF-8");
            URL url = new URL("https://api.mymemory.translated.net/get?q=" + q + "&langpair=ja|zh-CN");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(3500);
            conn.setReadTimeout(4500);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", "application/json");
            if (conn.getResponseCode() != 200) return null;
            String body = readStreamUtf8(conn.getInputStream(), 65536);
            JSONObject obj = new JSONObject(body);
            JSONObject rd = obj.optJSONObject("responseData");
            if (rd == null) return null;
            String translated = rd.optString("translatedText", "").trim();
            if (translated.isEmpty() || translated.toUpperCase(Locale.US).contains("MYMEMORY WARNING")) {
                return null;
            }
            return translated;
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String readStreamUtf8(InputStream is, int maxBytes) throws IOException {
        if (is == null) return "";
        BufferedInputStream bis = new BufferedInputStream(is);
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[2048];
        int total = 0;
        int n;
        while (total < maxBytes && (n = bis.read(buf, 0, Math.min(buf.length, maxBytes - total))) != -1) {
            bos.write(buf, 0, n);
            total += n;
        }
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    /**
     * Pass-through Media3 AudioProcessor that taps ExoPlayer's decoded 16-bit PCM
     * stream without altering playback audio, blocking, or opening the microphone.
     * Downsamples to 16kHz mono on-the-fly ONLY when captureEnabled == true.
     */
    @UnstableApi
    public final class TapAudioProcessor extends BaseAudioProcessor {
        private volatile boolean captureEnabled = false;
        private int inSampleRate = 48000;
        private int inChannels = 2;
        private double resamplePos = 0.0;

        public void setCaptureEnabled(boolean on) {
            this.captureEnabled = on;
            if (!on) {
                pcmQueue.clear();
            }
        }

        @Override
        protected AudioFormat onConfigure(AudioFormat inputAudioFormat) throws UnhandledAudioFormatException {
            if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT) {
                throw new UnhandledAudioFormatException(inputAudioFormat);
            }
            inSampleRate = inputAudioFormat.sampleRate > 0 ? inputAudioFormat.sampleRate : 48000;
            inChannels = Math.max(1, inputAudioFormat.channelCount);
            resamplePos = 0.0;
            return inputAudioFormat;
        }

        @Override
        public void queueInput(ByteBuffer inputBuffer) {
            int remaining = inputBuffer.remaining();
            if (remaining <= 0) return;

            if (captureEnabled && enabled && !released) {
                tapDownsample16kMono(inputBuffer.duplicate());
            }

            ByteBuffer out = replaceOutputBuffer(remaining);
            out.put(inputBuffer);
            out.flip();
        }

        @Override
        protected void onFlush() {
            resamplePos = 0.0;
        }

        @Override
        protected void onReset() {
            resamplePos = 0.0;
        }

        private void tapDownsample16kMono(ByteBuffer dup) {
            dup.order(ByteOrder.LITTLE_ENDIAN);
            int bytesPerFrame = inChannels * 2;
            int totalFrames = dup.remaining() / bytesPerFrame;
            if (totalFrames <= 0) return;

            double step = (double) inSampleRate / (double) TARGET_SAMPLE_RATE;
            if (step <= 0.0) step = 1.0;

            int estimatedOut = Math.max(1, (int) Math.ceil(totalFrames / step) + 2);
            byte[] outBytes = new byte[estimatedOut * 2];
            int outByteIdx = 0;
            double sumSq = 0.0;
            int sampleCount = 0;
            int basePos = dup.position();

            double pos = resamplePos;
            while (pos < totalFrames) {
                int frameIdx = (int) pos;
                int offset = basePos + frameIdx * bytesPerFrame;
                int mixed = 0;
                for (int ch = 0; ch < inChannels; ch++) {
                    mixed += dup.getShort(offset + ch * 2);
                }
                int mono = mixed / inChannels;
                if (mono > 32767) mono = 32767;
                else if (mono < -32768) mono = -32768;

                if (outByteIdx + 1 < outBytes.length) {
                    outBytes[outByteIdx++] = (byte) (mono & 0xFF);
                    outBytes[outByteIdx++] = (byte) ((mono >> 8) & 0xFF);
                }
                sumSq += (double) mono * (double) mono;
                sampleCount++;
                pos += step;
            }
            resamplePos = pos - totalFrames;
            if (resamplePos < 0.0) resamplePos = 0.0;

            if (outByteIdx <= 0 || sampleCount <= 0) return;

            double rms = Math.sqrt(sumSq / sampleCount);
            long now = System.currentTimeMillis();
            if (rms >= VAD_RMS_THRESHOLD) {
                lastSpeechAtMs = now;
            }

            byte[] exact = (outByteIdx == outBytes.length) ? outBytes : new byte[outByteIdx];
            if (exact != outBytes) {
                System.arraycopy(outBytes, 0, exact, 0, outByteIdx);
            }
            // Gate extended low-energy background hum to pure silence to lower NPU/CPU load & avoid hallucinations
            if (rms < VAD_RMS_THRESHOLD && (now - lastSpeechAtMs) > VAD_HANGOVER_MS) {
                Arrays.fill(exact, (byte) 0);
            }

            PcmFrame frame = new PcmFrame(exact, rms, now);
            // Never block ExoPlayer audio thread: drop oldest stale frame if queue fills
            if (!pcmQueue.offer(frame)) {
                pcmQueue.poll();
                pcmQueue.offer(frame);
            }
        }
    }
}

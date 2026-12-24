package com.streamforge.cloudstream;

import android.content.Context;
import android.content.res.AssetManager;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Locale;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

/**
 * Self-contained offline Japanese speech recognizer backed by Sherpa-ONNX +
 * quantized SenseVoice-Small INT8 (works on Android 11, 12, 13, 14+ without
 * requiring Google SpeechRecognizer or microphone permissions).
 *
 * Uses reflection against com.k2fsa.sherpa.onnx.* (verified against
 * sherpa-onnx-1.12.0.aar) so compilation remains decoupled and runtime JNI
 * executes natively at full speed with numThreads=2 for cool thermals.
 *
 * Model weights (~226 MB) are downloaded on-demand to app-private filesDir with
 * atomic temp-file swap, dual-mirror failover (hf-mirror.com + huggingface.co),
 * live progress callbacks, cancellation, and 1-tap deletion.
 */
public final class SherpaLocalRecognizer {
    public interface DownloadListener {
        void onDownloadStateChanged(boolean downloading, int progress, boolean downloaded, String statusMessage);
    }

    // Official FunAudioLLM SenseVoiceSmall (2024-07-17) — exact same model as Cloud SenseVoice.
    // NOTE: Do NOT use 2025-09-09 (WSYue-ASR), which was fine-tuned on 21,800h Cantonese and degrades Japanese.
    private static final String MODEL_SUBDIR = "subtitle-models/sensevoice-ja-official-20240717";
    private static final String LEGACY_MODEL_SUBDIR = "subtitle-models/sensevoice";
    private static final String MODEL_FILE_NAME = "model.int8.onnx";
    private static final String TOKENS_FILE_NAME = "tokens.txt";
    private static final long MIN_MODEL_BYTES = 180L * 1024L * 1024L;
    private static final long MIN_TOKENS_BYTES = 100L * 1024L;
    private static final long ESTIMATED_TOTAL_BYTES = 239_549_735L;

    private static final String[] TOKENS_URLS = new String[]{
            "https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt",
            "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt"
    };
    private static final String[] MODEL_URLS = new String[]{
            "https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx",
            "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx"
    };

    private static final Pattern SENSEVOICE_TAG_PATTERN = Pattern.compile("<\\|[^|>]*\\|>");
    private static final Pattern BRACKET_QUOTE_PUNCT_PATTERN = Pattern.compile(
            "[\"'`‘’“”«»‹›「」『』（）()【】《》〈〉〔〕［］\\[\\]｛｝{}｢｣]+"
    );
    private static final Pattern SEPARATOR_PUNCT_PATTERN = Pattern.compile(
            "[。、，．！？：；…‥・･｡､‧—–―~〜,.!?;:/\\\\|@#$%^&*_+=<>\\-\\p{P}\\p{S}]+"
    );
    private static final AtomicBoolean sLegacyCleaned = new AtomicBoolean(false);

    private static final AtomicBoolean sDownloading = new AtomicBoolean(false);
    private static final AtomicBoolean sCancelRequested = new AtomicBoolean(false);
    private static volatile int sDownloadProgress = 0;
    private static volatile String sDownloadStatus = "";
    private static volatile Thread sDownloadThread = null;
    private static final CopyOnWriteArrayList<DownloadListener> sListeners = new CopyOnWriteArrayList<>();
    private static volatile Boolean sLibraryAvailableCache = null;

    private final Object nativeLock = new Object();
    private Object recognizerObj = null;
    private Method createStreamMethod = null;
    private Method decodeMethod = null;
    private Method getResultMethod = null;
    private Method releaseRecognizerMethod = null;
    private Method acceptWaveformMethod = null;
    private Method releaseStreamMethod = null;
    private Method getTextMethod = null;
    private volatile String lastInitError = "";

    public static void addDownloadListener(DownloadListener listener) {
        if (listener != null && !sListeners.contains(listener)) {
            sListeners.add(listener);
        }
    }

    public static void removeDownloadListener(DownloadListener listener) {
        if (listener != null) {
            sListeners.remove(listener);
        }
    }

    private static void notifyDownloadListeners(Context ctx, String statusMessage) {
        sDownloadStatus = statusMessage != null ? statusMessage : "";
        boolean dl = sDownloading.get();
        int prog = sDownloadProgress;
        boolean ready = ctx != null && isModelDownloaded(ctx);
        for (DownloadListener l : sListeners) {
            try {
                l.onDownloadStateChanged(dl, prog, ready, sDownloadStatus);
            } catch (Exception ignored) {
            }
        }
    }

    public static boolean isLibraryAvailable() {
        Boolean cached = sLibraryAvailableCache;
        if (cached != null) return cached;
        boolean ok;
        try {
            Class.forName("com.k2fsa.sherpa.onnx.OfflineRecognizer");
            Class.forName("com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig");
            ok = true;
        } catch (Throwable ignored) {
            ok = false;
        }
        sLibraryAvailableCache = ok;
        return ok;
    }

    public static File getModelDir(Context context) {
        return new File(context.getApplicationContext().getFilesDir(), MODEL_SUBDIR);
    }

    public static File getModelFile(Context context) {
        return new File(getModelDir(context), MODEL_FILE_NAME);
    }

    public static File getTokensFile(Context context) {
        return new File(getModelDir(context), TOKENS_FILE_NAME);
    }

    private static void cleanupLegacyCantoneseModelIfPresent(Context context) {
        if (context == null || !sLegacyCleaned.compareAndSet(false, true)) return;
        try {
            File legacyDir = new File(context.getApplicationContext().getFilesDir(), LEGACY_MODEL_SUBDIR);
            if (legacyDir.isDirectory()) {
                File[] files = legacyDir.listFiles();
                if (files != null) {
                    for (File f : files) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                    }
                }
                //noinspection ResultOfMethodCallIgnored
                legacyDir.delete();
            }
        } catch (Exception ignored) {
        }
    }

    public static boolean isModelDownloaded(Context context) {
        if (context == null) return false;
        cleanupLegacyCantoneseModelIfPresent(context);
        File model = getModelFile(context);
        File tokens = getTokensFile(context);
        return model.isFile() && model.length() >= MIN_MODEL_BYTES
                && tokens.isFile() && tokens.length() >= MIN_TOKENS_BYTES;
    }

    public static long getDownloadedSizeBytes(Context context) {
        if (context == null) return 0L;
        long total = 0L;
        File model = getModelFile(context);
        File tokens = getTokensFile(context);
        if (model.isFile()) total += model.length();
        if (tokens.isFile()) total += tokens.length();
        return total;
    }

    public static boolean isDownloading() {
        return sDownloading.get();
    }

    public static int getDownloadProgress() {
        return sDownloadProgress;
    }

    public static String getDownloadStatus() {
        return sDownloadStatus != null ? sDownloadStatus : "";
    }

    public static void cancelDownload(Context context) {
        sCancelRequested.set(true);
        Thread t = sDownloadThread;
        if (t != null) {
            t.interrupt();
        }
        notifyDownloadListeners(context, "已取消下载");
    }

    public static boolean deleteModel(Context context) {
        if (context == null) return false;
        cancelDownload(context);
        sLegacyCleaned.set(false);
        cleanupLegacyCantoneseModelIfPresent(context);
        File dir = getModelDir(context);
        boolean ok = true;
        if (dir.isDirectory()) {
            File[] files = dir.listFiles();
            if (files != null) {
                for (File f : files) {
                    if (!f.delete()) {
                        ok = false;
                    }
                }
            }
        }
        sDownloadProgress = 0;
        notifyDownloadListeners(context, "已清理本地日语模型");
        return ok;
    }

    public static boolean startModelDownload(final Context context) {
        if (context == null) return false;
        final Context appCtx = context.getApplicationContext();
        if (isModelDownloaded(appCtx)) {
            sDownloadProgress = 100;
            notifyDownloadListeners(appCtx, "离线日语模型已就绪");
            return true;
        }
        if (!sDownloading.compareAndSet(false, true)) {
            return true;
        }
        sCancelRequested.set(false);
        sDownloadProgress = 0;
        notifyDownloadListeners(appCtx, "正在连接模型镜像源...");

        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    File dir = getModelDir(appCtx);
                    if (!dir.exists() && !dir.mkdirs()) {
                        throw new IOException("无法创建模型存储目录");
                    }
                    File tokensFile = getTokensFile(appCtx);
                    if (!tokensFile.isFile() || tokensFile.length() < MIN_TOKENS_BYTES) {
                        notifyDownloadListeners(appCtx, "正在下载词表 (tokens.txt)...");
                        downloadWithMirrors(TOKENS_URLS, tokensFile, MIN_TOKENS_BYTES, 0, 2, appCtx);
                    }
                    if (sCancelRequested.get()) {
                        notifyDownloadListeners(appCtx, "已取消下载");
                        return;
                    }
                    File modelFile = getModelFile(appCtx);
                    if (!modelFile.isFile() || modelFile.length() < MIN_MODEL_BYTES) {
                        notifyDownloadListeners(appCtx, "正在下载原版离线日语模型 (~228MB)...");
                        downloadWithMirrors(MODEL_URLS, modelFile, MIN_MODEL_BYTES, 2, 98, appCtx);
                    }
                    if (sCancelRequested.get()) {
                        notifyDownloadListeners(appCtx, "已取消下载");
                        return;
                    }
                    sDownloadProgress = 100;
                    sDownloading.set(false);
                    notifyDownloadListeners(appCtx, "原版离线日语模型已就绪，正在启动本地识别...");
                } catch (Exception e) {
                    sDownloading.set(false);
                    String msg = sCancelRequested.get()
                            ? "已取消下载"
                            : ("模型下载失败：" + (e.getMessage() != null ? e.getMessage() : "网络异常"));
                    notifyDownloadListeners(appCtx, msg);
                } finally {
                    sDownloading.set(false);
                    sDownloadThread = null;
                }
            }
        }, "sf-sherpa-model-dl");
        t.setDaemon(true);
        t.setPriority(Thread.NORM_PRIORITY - 1);
        sDownloadThread = t;
        t.start();
        return true;
    }

    private static void downloadWithMirrors(
            String[] urls,
            File destFile,
            long minValidBytes,
            int basePercent,
            int spanPercent,
            Context appCtx
    ) throws IOException {
        IOException lastErr = null;
        File tmpFile = new File(destFile.getParentFile(), destFile.getName() + ".tmp");
        for (int i = 0; i < urls.length; i++) {
            if (sCancelRequested.get()) {
                throw new IOException("已取消");
            }
            String urlStr = urls[i];
            if (i > 0) {
                notifyDownloadListeners(appCtx, "正在切换备用镜像源下载...");
            }
            try {
                downloadSingleFile(urlStr, tmpFile, minValidBytes, basePercent, spanPercent, appCtx);
                if (destFile.exists() && !destFile.delete()) {
                    throw new IOException("无法覆盖旧模型文件");
                }
                if (!tmpFile.renameTo(destFile)) {
                    throw new IOException("模型文件保存失败");
                }
                return;
            } catch (IOException ex) {
                lastErr = ex;
                if (sCancelRequested.get()) {
                    //noinspection ResultOfMethodCallIgnored
                    tmpFile.delete();
                    throw ex;
                }
            }
        }
        if (lastErr != null) throw lastErr;
        throw new IOException("所有镜像源下载失败");
    }

    private static void downloadSingleFile(
            String initialUrl,
            File tmpFile,
            long minValidBytes,
            int basePercent,
            int spanPercent,
            Context appCtx
    ) throws IOException {
        long existingBytes = tmpFile.isFile() ? tmpFile.length() : 0L;
        HttpURLConnection conn = openWithRedirects(initialUrl, existingBytes);
        try {
            int code = conn.getResponseCode();
            boolean resuming = (code == HttpURLConnection.HTTP_PARTIAL && existingBytes > 0L);
            if (code == 416) {
                // Range not satisfiable -> restart cleanly
                conn.disconnect();
                //noinspection ResultOfMethodCallIgnored
                tmpFile.delete();
                existingBytes = 0L;
                conn = openWithRedirects(initialUrl, 0L);
                code = conn.getResponseCode();
                resuming = false;
            }
            if (code < 200 || code >= 300) {
                throw new IOException("HTTP " + code);
            }

            long contentLen = getContentLengthLongCompat(conn);
            long totalBytes;
            if (resuming && contentLen > 0L) {
                totalBytes = existingBytes + contentLen;
            } else if (contentLen > 0L) {
                totalBytes = contentLen;
            } else {
                totalBytes = minValidBytes >= MIN_MODEL_BYTES ? ESTIMATED_TOTAL_BYTES : 320_000L;
            }

            long downloaded = resuming ? existingBytes : 0L;
            InputStream in = new BufferedInputStream(conn.getInputStream(), 32768);
            BufferedOutputStream out = new BufferedOutputStream(new FileOutputStream(tmpFile, resuming), 32768);
            try {
                byte[] buf = new byte[32768];
                int n;
                long lastReportMs = 0L;
                int lastReportedPct = -1;
                while ((n = in.read(buf)) != -1) {
                    if (sCancelRequested.get() || Thread.currentThread().isInterrupted()) {
                        throw new IOException("已取消");
                    }
                    out.write(buf, 0, n);
                    downloaded += n;
                    long now = System.currentTimeMillis();
                    int pct = basePercent + (int) Math.min(spanPercent, Math.round((downloaded * (double) spanPercent) / Math.max(1L, totalBytes)));
                    if (pct != lastReportedPct && (now - lastReportMs >= 260L || pct == basePercent + spanPercent)) {
                        lastReportMs = now;
                        lastReportedPct = pct;
                        sDownloadProgress = Math.max(0, Math.min(99, pct));
                        if (minValidBytes >= MIN_MODEL_BYTES) {
                            double doneMb = downloaded / (1024.0 * 1024.0);
                            double totMb = totalBytes / (1024.0 * 1024.0);
                            notifyDownloadListeners(
                                    appCtx,
                                    String.format(Locale.US, "下载离线日语模型 %d%% (%.1f/%.0f MB)", sDownloadProgress, doneMb, totMb)
                            );
                        }
                    }
                }
                out.flush();
            } finally {
                try {
                    out.close();
                } catch (Exception ignored) {
                }
                try {
                    in.close();
                } catch (Exception ignored) {
                }
            }

            if (tmpFile.length() < minValidBytes) {
                //noinspection ResultOfMethodCallIgnored
                tmpFile.delete();
                throw new IOException("下载文件不完整");
            }
        } finally {
            conn.disconnect();
        }
    }

    private static HttpURLConnection openWithRedirects(String initialUrl, long rangeOffset) throws IOException {
        String current = initialUrl;
        for (int hops = 0; hops < 6; hops++) {
            URL u = new URL(current);
            HttpURLConnection conn = (HttpURLConnection) u.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(25000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36");
            conn.setRequestProperty("Accept", "*/*");
            if (rangeOffset > 0L) {
                conn.setRequestProperty("Range", "bytes=" + rangeOffset + "-");
            }
            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307
                    || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.trim().isEmpty()) {
                    throw new IOException("重定向缺少目标地址");
                }
                current = new URL(u, loc.trim()).toString();
                continue;
            }
            return conn;
        }
        throw new IOException("重定向次数过多");
    }

    private static long getContentLengthLongCompat(HttpURLConnection conn) {
        try {
            String raw = conn.getHeaderField("Content-Length");
            if (raw != null && !raw.trim().isEmpty()) {
                return Long.parseLong(raw.trim());
            }
        } catch (Exception ignored) {
        }
        return conn.getContentLength();
    }

    public String getLastInitError() {
        return lastInitError != null ? lastInitError : "";
    }

    public boolean isInitialized() {
        synchronized (nativeLock) {
            return recognizerObj != null;
        }
    }

    public boolean initIfReady(Context context) {
        synchronized (nativeLock) {
            if (recognizerObj != null) return true;
            lastInitError = "";
            if (!isLibraryAvailable()) {
                lastInitError = "当前安装包未包含 Sherpa-ONNX 离线库";
                return false;
            }
            if (!isModelDownloaded(context)) {
                lastInitError = "尚未下载离线日语模型";
                return false;
            }
            try {
                File modelFile = getModelFile(context);
                File tokensFile = getTokensFile(context);

                Class<?> svCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig");
                Object svCfg = svCls.getDeclaredConstructor().newInstance();
                svCls.getMethod("setModel", String.class).invoke(svCfg, modelFile.getAbsolutePath());
                svCls.getMethod("setLanguage", String.class).invoke(svCfg, "ja");
                // Disable ITN so SenseVoice neither injects punctuation nor converts spoken numbers to Chinese numerals
                svCls.getMethod("setUseInverseTextNormalization", boolean.class).invoke(svCfg, false);

                Class<?> modelCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineModelConfig");
                Object modelCfg = modelCls.getDeclaredConstructor().newInstance();
                modelCls.getMethod("setSenseVoice", svCls).invoke(modelCfg, svCfg);
                modelCls.getMethod("setTokens", String.class).invoke(modelCfg, tokensFile.getAbsolutePath());
                int cores = Runtime.getRuntime().availableProcessors();
                int threads = Math.max(2, Math.min(3, cores / 2));
                modelCls.getMethod("setNumThreads", int.class).invoke(modelCfg, threads);
                modelCls.getMethod("setProvider", String.class).invoke(modelCfg, "cpu");
                modelCls.getMethod("setDebug", boolean.class).invoke(modelCfg, false);

                Class<?> recCfgCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineRecognizerConfig");
                Object recCfg = recCfgCls.getDeclaredConstructor().newInstance();
                recCfgCls.getMethod("setModelConfig", modelCls).invoke(recCfg, modelCfg);
                recCfgCls.getMethod("setDecodingMethod", String.class).invoke(recCfg, "greedy_search");

                Class<?> recCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineRecognizer");
                Constructor<?> ctor = recCls.getConstructor(AssetManager.class, recCfgCls);
                Object rec = ctor.newInstance(null, recCfg);

                Class<?> streamCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineStream");
                Class<?> resultCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineRecognizerResult");

                createStreamMethod = recCls.getMethod("createStream");
                decodeMethod = recCls.getMethod("decode", streamCls);
                getResultMethod = recCls.getMethod("getResult", streamCls);
                releaseRecognizerMethod = recCls.getMethod("release");
                acceptWaveformMethod = streamCls.getMethod("acceptWaveform", float[].class, int.class);
                releaseStreamMethod = streamCls.getMethod("release");
                getTextMethod = resultCls.getMethod("getText");
                recognizerObj = rec;
                return true;
            } catch (Throwable t) {
                Throwable cause = t.getCause() != null ? t.getCause() : t;
                lastInitError = cause.getMessage() != null ? cause.getMessage() : cause.getClass().getSimpleName();
                release();
                return false;
            }
        }
    }

    public String transcribe16kPcm16(byte[] pcm16Le) {
        if (pcm16Le == null || pcm16Le.length < 3200) return "";
        int sampleCount = pcm16Le.length / 2;

        // Prepend 100ms & append 200ms silence so SenseVoice LFR-7 stacking never clips boundary morae
        final int padHead = 1600;
        final int padTail = 3200;
        float[] samples = new float[padHead + sampleCount + padTail];

        // Pass 1: decode PCM16LE and compute DC offset mean
        double meanSum = 0.0;
        for (int i = 0; i < sampleCount; i++) {
            int lo = pcm16Le[i * 2] & 0xFF;
            int hi = pcm16Le[i * 2 + 1];
            short s = (short) ((hi << 8) | lo);
            float v = s / 32768.0f;
            samples[padHead + i] = v;
            meanSum += v;
        }
        float dcOffset = (float) (meanSum / Math.max(1, sampleCount));

        // Pass 2: remove DC offset and measure peak amplitude
        float peak = 0f;
        for (int i = 0; i < sampleCount; i++) {
            float v = samples[padHead + i] - dcOffset;
            samples[padHead + i] = v;
            float a = Math.abs(v);
            if (a > peak) peak = a;
        }

        // Pass 3: gentle AGC for quiet speech (lift toward 0.72 peak, cap at 3.2x to avoid boosting noise floor)
        if (peak > 0.015f && peak < 0.65f) {
            float gain = Math.min(3.2f, 0.72f / peak);
            for (int i = 0; i < sampleCount; i++) {
                float v = samples[padHead + i] * gain;
                if (v > 0.99f) v = 0.99f;
                else if (v < -0.99f) v = -0.99f;
                samples[padHead + i] = v;
            }
        }

        synchronized (nativeLock) {
            if (recognizerObj == null || createStreamMethod == null) return "";
            Object stream = null;
            try {
                stream = createStreamMethod.invoke(recognizerObj);
                if (stream == null) return "";
                acceptWaveformMethod.invoke(stream, samples, 16000);
                decodeMethod.invoke(recognizerObj, stream);
                Object result = getResultMethod.invoke(recognizerObj, stream);
                String raw = result != null ? (String) getTextMethod.invoke(result) : "";
                return cleanSenseVoiceText(raw);
            } catch (Throwable ignored) {
                return "";
            } finally {
                if (stream != null && releaseStreamMethod != null) {
                    try {
                        releaseStreamMethod.invoke(stream);
                    } catch (Throwable ignored) {
                    }
                }
            }
        }
    }

    public void release() {
        synchronized (nativeLock) {
            Object rec = recognizerObj;
            Method rel = releaseRecognizerMethod;
            recognizerObj = null;
            createStreamMethod = null;
            decodeMethod = null;
            getResultMethod = null;
            releaseRecognizerMethod = null;
            acceptWaveformMethod = null;
            releaseStreamMethod = null;
            getTextMethod = null;
            if (rec != null && rel != null) {
                try {
                    rel.invoke(rec);
                } catch (Throwable ignored) {
                }
            }
        }
    }

    public static String stripSubtitlePunctuation(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        String noTags = SENSEVOICE_TAG_PATTERN.matcher(raw).replaceAll(" ");
        StringBuilder sb = new StringBuilder(noTags.length());
        for (int i = 0; i < noTags.length(); i++) {
            char c = noTags.charAt(i);
            if (Character.isSurrogate(c) || (c >= '\u2600' && c <= '\u27BF')) {
                continue;
            }
            sb.append(c);
        }
        // Preserve Katakana prolonged sound mark 'ー' (U+30FC) while removing all brackets, quotes, and punctuation
        String step1 = BRACKET_QUOTE_PUNCT_PATTERN.matcher(sb.toString()).replaceAll("");
        String step2 = SEPARATOR_PUNCT_PATTERN.matcher(step1).replaceAll(" ");
        return step2
                .replace('\r', ' ')
                .replace('\n', ' ')
                .replaceAll("\\s+", " ")
                .trim();
    }

    private static String cleanSenseVoiceText(String raw) {
        String cleaned = stripSubtitlePunctuation(raw);
        if (cleaned.isEmpty()) return "";
        String low = cleaned.toLowerCase(Locale.ROOT);
        if (low.contains("subtitles by")
                || low.contains("amara")
                || low.contains("thank you for watching")
                || low.contains("thanks for watching")
                || cleaned.contains("ご視聴ありがとう")
                || cleaned.contains("チャンネル登録")) {
            return "";
        }
        String compact = cleaned.replace(" ", "");
        if (compact.length() <= 1) {
            return "";
        }
        return cleaned;
    }
}

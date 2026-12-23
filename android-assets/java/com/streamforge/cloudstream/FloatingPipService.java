package com.streamforge.cloudstream;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.SurfaceTexture;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * System-level floating overlay video player (SYSTEM_ALERT_WINDOW) that stays
 * pinned on top of the Android home screen and all other apps.
 *
 * Audio independence: uses android.media.MediaPlayer directly WITHOUT calling
 * AudioManager.requestAudioFocus(), so playback never interrupts, ducks, or
 * competes with music, podcasts, calls, or other apps' audio focus.
 *
 * Stream compatibility: runs an ephemeral loopback HTTP proxy (127.0.0.1) so
 * Referer/Origin/Cookie/User-Agent headers survive every HLS sub-playlist,
 * key, and segment fetch, CDN 400/403 retries without Referer/Origin, BMP
 * wrapper headers are stripped, and disguised MIME types (font/woff,
 * image/png, etc.) are served as clean video/mp2t or video/mp4 to MediaPlayer.
 */
public class FloatingPipService extends Service {
    public static final String ACTION_START = "com.streamforge.cloudstream.action.START_PIP";
    public static final String ACTION_STOP = "com.streamforge.cloudstream.action.STOP_PIP";
    public static final String ACTION_SET_MUTED = "com.streamforge.cloudstream.action.SET_MUTED";

    public static final String EXTRA_STREAM_URL = "extra_stream_url";
    public static final String EXTRA_STREAM_TYPE = "extra_stream_type";
    public static final String EXTRA_TITLE = "extra_title";
    public static final String EXTRA_REFERER = "extra_referer";
    public static final String EXTRA_ORIGIN = "extra_origin";
    public static final String EXTRA_USER_AGENT = "extra_user_agent";
    public static final String EXTRA_COOKIE = "extra_cookie";
    public static final String EXTRA_MUTED = "extra_muted";
    public static final String EXTRA_START_MS = "extra_start_ms";
    public static final String EXTRA_WIDTH_DP = "extra_width_dp";

    private static final String CHANNEL_ID = "floating_pip_channel";
    private static final int NOTIFICATION_ID = 43021;
    private static final int MIN_WIDTH_DP = 160;
    private static final int HEADER_HEIGHT_DP = 32;
    private static final int FOOTER_HEIGHT_DP = 20;
    private static final int SAFE_MARGIN_DP = 8;
    private static final int MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
    private static final Pattern URI_ATTR_PATTERN = Pattern.compile("(URI\\s*=\\s*\")([^\"]+)(\")", Pattern.CASE_INSENSITIVE);

    private static volatile boolean sRunning = false;
    private static volatile boolean sMuted = false;
    private static volatile int sLastPositionMs = 0;

    public static boolean isRunning() {
        return sRunning;
    }

    public static boolean isMutedState() {
        return sMuted;
    }

    public static int getCurrentPositionMs() {
        return sLastPositionMs;
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Runnable positionSyncRunnable = new Runnable() {
        @Override
        public void run() {
            if (!sRunning) return;
            syncLastPosition();
            mainHandler.postDelayed(this, 800L);
        }
    };

    private WindowManager windowManager;
    private WindowManager.LayoutParams wmParams;
    private LinearLayout rootView;
    private FrameLayout videoFrame;
    private TextureView textureView;
    private ProgressBar loadingSpinner;
    private TextView titleView;
    private ImageView playPauseBtn;
    private ImageView muteBtn;
    private TextView ratioLabelView;
    private TextView errorView;

    private MediaPlayer mediaPlayer;
    private Surface videoSurface;
    private ScaleGestureDetector scaleDetector;

    private String currentUrl = "";
    private String currentStreamType = "";
    private String currentTitle = "悬浮试播";
    private volatile Map<String, String> currentHeaders = new HashMap<>();
    private volatile boolean isMuted = false;
    private boolean isPrepared = false;
    private boolean isPausedByUser = false;
    private int pendingSeekMs = 0;
    private float aspectRatio = 16f / 9f;
    private int currentWidthPx = 0;

    // Ephemeral loopback proxy state
    private ServerSocket proxyServer;
    private ExecutorService proxyExecutor;
    private Thread proxyAcceptThread;
    private volatile boolean proxyActive = false;
    private int proxyPort = 0;
    private String proxyToken = "";
    private final AtomicInteger proxyIdGen = new AtomicInteger(1);
    private final ConcurrentHashMap<String, String> proxyIdToUrl = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, String> proxyUrlToId = new ConcurrentHashMap<>();
    private final AtomicInteger proxyHitCount = new AtomicInteger(0);
    private volatile String lastProxyError = "";
    private volatile String lastProxyTrace = "";

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private GradientDrawable roundedBg(int fillColor, int strokeColor, int radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fillColor);
        d.setCornerRadius(dp(radiusDp));
        if (strokeColor != Color.TRANSPARENT) {
            d.setStroke(dp(1), strokeColor);
        }
        return d;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        windowManager = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            syncLastPosition();
            stopSelfClean();
            return START_NOT_STICKY;
        }

        if (ACTION_SET_MUTED.equals(intent.getAction())) {
            boolean muted = intent.getBooleanExtra(EXTRA_MUTED, isMuted);
            setMutedInternal(muted);
            return START_NOT_STICKY;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) {
            Toast.makeText(this, "请先授予「显示在其他应用上层」悬浮窗权限", Toast.LENGTH_SHORT).show();
            stopSelfClean();
            return START_NOT_STICKY;
        }

        String url = intent.getStringExtra(EXTRA_STREAM_URL);
        if (url == null || url.trim().isEmpty()) {
            stopSelfClean();
            return START_NOT_STICKY;
        }

        currentUrl = url.trim();
        String st = intent.getStringExtra(EXTRA_STREAM_TYPE);
        currentStreamType = (st != null) ? st.trim().toLowerCase(Locale.US) : "";
        String title = intent.getStringExtra(EXTRA_TITLE);
        currentTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "悬浮试播";
        isMuted = intent.getBooleanExtra(EXTRA_MUTED, false);
        sMuted = isMuted;
        pendingSeekMs = Math.max(0, intent.getIntExtra(EXTRA_START_MS, 0));
        sLastPositionMs = pendingSeekMs;
        isPausedByUser = false;
        lastProxyError = "";
        lastProxyTrace = "";
        proxyHitCount.set(0);
        proxyIdToUrl.clear();
        proxyUrlToId.clear();

        Map<String, String> headers = new HashMap<>();
        String referer = intent.getStringExtra(EXTRA_REFERER);
        String origin = intent.getStringExtra(EXTRA_ORIGIN);
        String ua = intent.getStringExtra(EXTRA_USER_AGENT);
        String cookie = intent.getStringExtra(EXTRA_COOKIE);
        if (referer != null && !referer.trim().isEmpty()) headers.put("Referer", referer.trim());
        if (origin != null && !origin.trim().isEmpty()) {
            headers.put("Origin", origin.trim());
        } else if (referer != null && !referer.trim().isEmpty()) {
            try {
                URL refUrl = new URL(referer.trim());
                headers.put("Origin", refUrl.getProtocol() + "://" + refUrl.getAuthority());
            } catch (Exception ignored) {
            }
        }
        if (ua != null && !ua.trim().isEmpty()) headers.put("User-Agent", ua.trim());
        if (cookie != null && !cookie.trim().isEmpty()) headers.put("Cookie", cookie.trim());
        currentHeaders = headers;

        int requestedWidthDp = intent.getIntExtra(EXTRA_WIDTH_DP, 260);
        promoteToForeground();
        ensureProxyStarted();

        if (rootView == null) {
            buildOverlayView(requestedWidthDp);
        } else {
            if (titleView != null) titleView.setText(currentTitle);
            if (errorView != null) errorView.setVisibility(View.GONE);
            if (loadingSpinner != null) loadingSpinner.setVisibility(View.VISIBLE);
            updateMuteButton();
            updatePlayPauseButton();
            updateRatioLabel();
        }

        sRunning = true;
        mainHandler.removeCallbacks(positionSyncRunnable);
        mainHandler.postDelayed(positionSyncRunnable, 800L);
        startPlaybackIfSurfaceReady();
        return START_NOT_STICKY;
    }

    private void setMutedInternal(boolean muted) {
        isMuted = muted;
        sMuted = muted;
        applyVolume();
        updateMuteButton();
        updateRatioLabel();
    }

    private void syncLastPosition() {
        if (mediaPlayer != null && isPrepared) {
            try {
                int pos = mediaPlayer.getCurrentPosition();
                if (pos >= 0) {
                    sLastPositionMs = pos;
                }
            } catch (Exception ignored) {
            }
        }
    }

    // --- Ephemeral local loopback proxy (fixes disguised MIME, BMP TS & Referer/Cookie on HLS sub-requests) ---

    private synchronized void ensureProxyStarted() {
        if (proxyActive && proxyServer != null && !proxyServer.isClosed()) {
            return;
        }
        stopProxy();
        try {
            proxyToken = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
            proxyServer = new ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"));
            proxyPort = proxyServer.getLocalPort();
            proxyExecutor = Executors.newCachedThreadPool();
            proxyActive = true;

            proxyAcceptThread = new Thread(new Runnable() {
                @Override
                public void run() {
                    while (proxyActive) {
                        try {
                            final Socket socket = proxyServer.accept();
                            ExecutorService exec = proxyExecutor;
                            if (exec != null && !exec.isShutdown()) {
                                exec.submit(new Runnable() {
                                    @Override
                                    public void run() {
                                        handleProxyClient(socket);
                                    }
                                });
                            } else {
                                safeClose(socket);
                            }
                        } catch (IOException e) {
                            if (!proxyActive) break;
                        }
                    }
                }
            }, "FloatingPipProxy");
            proxyAcceptThread.setDaemon(true);
            proxyAcceptThread.start();
        } catch (Exception e) {
            lastProxyError = "本地转发启动失败";
            stopProxy();
        }
    }

    private synchronized void stopProxy() {
        proxyActive = false;
        if (proxyServer != null) {
            try {
                proxyServer.close();
            } catch (Exception ignored) {
            }
            proxyServer = null;
        }
        if (proxyExecutor != null) {
            proxyExecutor.shutdownNow();
            proxyExecutor = null;
        }
        proxyAcceptThread = null;
        proxyPort = 0;
        proxyIdToUrl.clear();
        proxyUrlToId.clear();
    }

    private String registerProxyUrl(String targetUrl, String fileName) {
        String id = proxyUrlToId.get(targetUrl);
        if (id == null) {
            id = String.valueOf(proxyIdGen.getAndIncrement());
            proxyUrlToId.put(targetUrl, id);
            proxyIdToUrl.put(id, targetUrl);
        }
        // Always end path with real extension (.m3u8 / .ts / .mp4 / .bin) so Android NuPlayer picks HTTPLiveSource properly
        return "http://127.0.0.1:" + proxyPort + "/" + proxyToken + "/" + id + "/" + fileName;
    }

    private void handleProxyClient(Socket socket) {
        try {
            socket.setSoTimeout(15000);
            BufferedReader reader = new BufferedReader(
                    new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII)
            );
            String requestLine = reader.readLine();
            if (requestLine == null || requestLine.isEmpty()) {
                safeClose(socket);
                return;
            }
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                safeClose(socket);
                return;
            }
            String method = parts[0].toUpperCase(Locale.US);
            String rawPath = parts[1];

            String rangeHeader = null;
            String line;
            while ((line = reader.readLine()) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String name = line.substring(0, colon).trim().toLowerCase(Locale.US);
                    if ("range".equals(name)) {
                        rangeHeader = line.substring(colon + 1).trim();
                    }
                }
            }

            OutputStream out = new BufferedOutputStream(socket.getOutputStream());
            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                writeSimpleError(out, 405, "Method Not Allowed");
                return;
            }

            String expectedPrefix = "/" + proxyToken + "/";
            if (!rawPath.startsWith(expectedPrefix)) {
                writeSimpleError(out, 403, "Forbidden");
                return;
            }

            int qIdx = rawPath.indexOf('?');
            String pathOnly = qIdx >= 0 ? rawPath.substring(0, qIdx) : rawPath;
            String rest = pathOnly.substring(expectedPrefix.length());
            int slashIdx = rest.indexOf('/');
            String id = slashIdx >= 0 ? rest.substring(0, slashIdx) : "";
            String fileName = slashIdx >= 0 ? rest.substring(slashIdx + 1) : "";
            String lowerName = fileName.toLowerCase(Locale.US);

            String targetUrl = proxyIdToUrl.get(id);
            if (targetUrl == null || !isAllowedHttpUrl(targetUrl)) {
                writeSimpleError(out, 404, "Unknown stream id");
                return;
            }

            proxyHitCount.incrementAndGet();
            boolean isPlaylistReq = lowerName.endsWith(".m3u8");
            boolean isKeyReq = lowerName.endsWith(".bin");
            String effectiveRange = (isPlaylistReq || isKeyReq) ? null : rangeHeader;
            forwardUpstream(targetUrl, fileName, effectiveRange, "HEAD".equals(method), out);
        } catch (Exception ignored) {
            // Client closed early (e.g., seek or stop)
        } finally {
            safeClose(socket);
        }
    }

    private void forwardUpstream(String initialUrl, String fileName, String rangeHeader, boolean headOnly, OutputStream out) throws IOException {
        HttpResult res = openUpstreamWithFallback(initialUrl, rangeHeader, true);
        if (res == null || res.conn == null) {
            lastProxyError = "上游连接超时";
            lastProxyTrace = "err@" + fileName;
            writeSimpleError(out, 502, "Upstream failed");
            return;
        }

        // Retry without Referer/Origin on cross-host CDN 400/403 (mirrors hlsNativeBridge.ts)
        if ((res.status == 400 || res.status == 403)
                && (currentHeaders.containsKey("Referer") || currentHeaders.containsKey("Origin"))) {
            res.conn.disconnect();
            HttpResult retry = openUpstreamWithFallback(initialUrl, rangeHeader, false);
            if (retry != null && retry.conn != null) {
                res = retry;
            }
        }

        HttpURLConnection conn = res.conn;
        try {
            int status = res.status;
            String finalUrl = res.finalUrl;
            String contentType = conn.getContentType();
            if (contentType == null) contentType = "";
            String lowerCt = contentType.toLowerCase(Locale.US);
            String lowerName = fileName != null ? fileName.toLowerCase(Locale.US) : "";

            if (status < 200 || status >= 400) {
                lastProxyError = "CDN HTTP " + status;
                lastProxyTrace = status + "@" + fileName;
                writeSimpleError(out, status >= 400 ? status : 502, "Upstream HTTP " + status);
                return;
            }

            if (lowerCt.contains("text/html") || lowerCt.contains("application/xhtml")) {
                lastProxyError = "上游返回 HTML 拦截页";
                lastProxyTrace = "html@" + fileName;
                writeSimpleError(out, 502, "HTML error response");
                return;
            }

            if (headOnly) {
                long len = getContentLengthCompat(conn);
                String headCt = lowerName.endsWith(".m3u8")
                        ? "application/vnd.apple.mpegurl"
                        : lowerName.endsWith(".ts")
                                ? "video/mp2t"
                                : lowerName.endsWith(".mp4")
                                        ? "video/mp4"
                                        : (contentType.isEmpty() ? "application/octet-stream" : contentType);
                StringBuilder hdr = new StringBuilder();
                hdr.append("HTTP/1.1 ").append(status).append(status == 206 ? " Partial Content\r\n" : " OK\r\n");
                hdr.append("Content-Type: ").append(headCt).append("\r\n");
                if (len >= 0) hdr.append("Content-Length: ").append(len).append("\r\n");
                String acceptRanges = conn.getHeaderField("Accept-Ranges");
                if (acceptRanges != null && !acceptRanges.isEmpty()) {
                    hdr.append("Accept-Ranges: ").append(acceptRanges).append("\r\n");
                }
                hdr.append("Connection: close\r\n\r\n");
                out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));
                out.flush();
                return;
            }

            BufferedInputStream in = new BufferedInputStream(conn.getInputStream(), 16384);
            // Peek up to 4096 bytes to detect M3U8 playlists, HTML errors, disguised MIME & BMP-wrapped MPEG-TS
            byte[] peek = new byte[4096];
            int peekLen = readUpTo(in, peek);

            if (peekLen <= 0) {
                lastProxyError = "上游返回空内容";
                lastProxyTrace = "empty@" + fileName;
                writeSimpleError(out, 502, "Empty upstream body");
                return;
            }

            if (looksLikeHtmlBytes(peek, peekLen)) {
                lastProxyError = "分片返回 HTML 报错页";
                lastProxyTrace = "htmlbody@" + fileName;
                writeSimpleError(out, 502, "HTML snippet response");
                return;
            }

            boolean urlLooksM3u8 = finalUrl.toLowerCase(Locale.US).contains(".m3u8") || lowerName.endsWith(".m3u8");
            boolean ctLooksM3u8 = lowerCt.contains("mpegurl") || lowerCt.contains("x-mpegurl");
            boolean bodyLooksM3u8 = startsWithExtM3u(peek, peekLen);

            if (bodyLooksM3u8 || (ctLooksM3u8 && !isBinaryMediaMagic(peek, peekLen)) || (urlLooksM3u8 && peek[0] == '#')) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                bos.write(peek, 0, peekLen);
                byte[] buf = new byte[8192];
                int n;
                while (bos.size() < MAX_PLAYLIST_BYTES && (n = in.read(buf)) != -1) {
                    bos.write(buf, 0, n);
                }
                String rawPlaylist = new String(bos.toByteArray(), StandardCharsets.UTF_8);
                String rewritten = rewriteM3u8Playlist(rawPlaylist, finalUrl);
                byte[] outBytes = rewritten.getBytes(StandardCharsets.UTF_8);
                lastProxyTrace = status + ",m3u8," + outBytes.length + "B";
                String hdr = "HTTP/1.1 200 OK\r\n"
                        + "Content-Type: application/vnd.apple.mpegurl\r\n"
                        + "Content-Length: " + outBytes.length + "\r\n"
                        + "Cache-Control: no-store\r\n"
                        + "Connection: close\r\n\r\n";
                out.write(hdr.getBytes(StandardCharsets.US_ASCII));
                out.write(outBytes);
                out.flush();
                return;
            }

            // Unwrap BMP-disguised MPEG-TS header if present
            int stripOffset = findBmpWrappedTsOffset(peek, peekLen);
            String resolvedCt = lowerName.endsWith(".bin")
                    ? "application/octet-stream"
                    : resolveMediaContentType(peek, stripOffset, peekLen, lowerCt, finalUrl);
            long upstreamLen = getContentLengthCompat(conn);
            long outLen = (upstreamLen >= 0) ? Math.max(0L, upstreamLen - stripOffset) : -1L;
            lastProxyTrace = status + "," + resolvedCt + "," + (outLen >= 0 ? outLen + "B" : "stream");

            StringBuilder hdr = new StringBuilder();
            hdr.append("HTTP/1.1 ").append(status).append(status == 206 ? " Partial Content\r\n" : " OK\r\n");
            hdr.append("Content-Type: ").append(resolvedCt).append("\r\n");
            if (outLen >= 0) {
                hdr.append("Content-Length: ").append(outLen).append("\r\n");
            }
            if (stripOffset == 0) {
                String contentRange = conn.getHeaderField("Content-Range");
                if (contentRange != null && !contentRange.isEmpty()) {
                    hdr.append("Content-Range: ").append(contentRange).append("\r\n");
                }
                String acceptRanges = conn.getHeaderField("Accept-Ranges");
                if (acceptRanges != null && !acceptRanges.isEmpty()) {
                    hdr.append("Accept-Ranges: ").append(acceptRanges).append("\r\n");
                }
            }
            hdr.append("Connection: close\r\n\r\n");
            out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));

            out.write(peek, stripOffset, peekLen - stripOffset);
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            out.flush();
        } finally {
            conn.disconnect();
        }
    }

    private static class HttpResult {
        HttpURLConnection conn;
        int status;
        String finalUrl;
    }

    private HttpResult openUpstreamWithFallback(String urlStr, String rangeHeader, boolean includeReferer) {
        String current = urlStr;
        for (int hops = 0; hops < 6; hops++) {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(current);
                conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(15000);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("Accept", "*/*");
                conn.setRequestProperty("Accept-Encoding", "identity");
                String ua = currentHeaders.get("User-Agent");
                conn.setRequestProperty("User-Agent", (ua != null && !ua.isEmpty())
                        ? ua
                        : "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36");
                if (includeReferer) {
                    String ref = currentHeaders.get("Referer");
                    if (ref != null && !ref.isEmpty()) conn.setRequestProperty("Referer", ref);
                    String origin = currentHeaders.get("Origin");
                    if (origin != null && !origin.isEmpty()) conn.setRequestProperty("Origin", origin);
                }
                String cookie = currentHeaders.get("Cookie");
                if (cookie != null && !cookie.isEmpty()) {
                    conn.setRequestProperty("Cookie", cookie);
                }
                if (rangeHeader != null && !rangeHeader.isEmpty()) {
                    conn.setRequestProperty("Range", rangeHeader);
                }

                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (loc == null || loc.isEmpty()) return null;
                    current = resolveRelativeUrl(current, loc);
                    if (!isAllowedHttpUrl(current)) return null;
                    continue;
                }
                HttpResult result = new HttpResult();
                result.conn = conn;
                result.status = code;
                result.finalUrl = current;
                return result;
            } catch (Exception e) {
                if (conn != null) conn.disconnect();
                return null;
            }
        }
        return null;
    }

    private String rewriteM3u8Playlist(String content, String baseUrl) {
        StringBuilder out = new StringBuilder(content.length() + 1024);
        String[] lines = content.split("\\r?\\n");
        boolean nextLineIsVariantPlaylist = false;
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                out.append('\n');
                continue;
            }
            if (trimmed.startsWith("#")) {
                String upper = trimmed.toUpperCase(Locale.US);
                if (upper.startsWith("#EXT-X-STREAM-INF")) {
                    nextLineIsVariantPlaylist = true;
                }
                if (trimmed.contains("URI=\"") || trimmed.contains("URI =\"")) {
                    boolean isKeyLine = upper.startsWith("#EXT-X-KEY");
                    boolean isMediaLine = upper.startsWith("#EXT-X-MEDIA") || upper.startsWith("#EXT-X-I-FRAME-STREAM-INF");
                    Matcher m = URI_ATTR_PATTERN.matcher(line);
                    StringBuffer sb = new StringBuffer();
                    while (m.find()) {
                        String rawUri = m.group(2);
                        String abs = resolveRelativeUrl(baseUrl, rawUri);
                        if (isAllowedHttpUrl(abs)) {
                            String fname = (isMediaLine || abs.toLowerCase(Locale.US).contains(".m3u8"))
                                    ? "playlist.m3u8"
                                    : (isKeyLine ? "key.bin" : "seg.ts");
                            String proxied = registerProxyUrl(abs, fname);
                            m.appendReplacement(sb, Matcher.quoteReplacement(m.group(1) + proxied + m.group(3)));
                        } else {
                            m.appendReplacement(sb, Matcher.quoteReplacement(m.group(0)));
                        }
                    }
                    m.appendTail(sb);
                    out.append(sb).append('\n');
                } else {
                    out.append(line).append('\n');
                }
            } else {
                String abs = resolveRelativeUrl(baseUrl, trimmed);
                if (isAllowedHttpUrl(abs)) {
                    String lowAbs = abs.toLowerCase(Locale.US);
                    boolean isPl = nextLineIsVariantPlaylist || lowAbs.contains(".m3u8") || lowAbs.contains("/playlist");
                    String fname = isPl ? "playlist.m3u8" : "seg.ts";
                    out.append(registerProxyUrl(abs, fname)).append('\n');
                } else {
                    out.append(line).append('\n');
                }
                nextLineIsVariantPlaylist = false;
            }
        }
        return out.toString();
    }

    private static long getContentLengthCompat(HttpURLConnection conn) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            return conn.getContentLengthLong();
        }
        String raw = conn.getHeaderField("Content-Length");
        if (raw != null && !raw.trim().isEmpty()) {
            try {
                return Long.parseLong(raw.trim());
            } catch (Exception ignored) {
            }
        }
        return conn.getContentLength();
    }

    private static String resolveRelativeUrl(String baseUrl, String relative) {
        try {
            return new URL(new URL(baseUrl), relative).toString();
        } catch (Exception e) {
            return relative;
        }
    }

    private static boolean isAllowedHttpUrl(String url) {
        if (url == null) return false;
        String low = url.trim().toLowerCase(Locale.US);
        return low.startsWith("http://") || low.startsWith("https://");
    }

    private static int readUpTo(InputStream in, byte[] target) throws IOException {
        int total = 0;
        while (total < target.length) {
            int n = in.read(target, total, target.length - total);
            if (n == -1) break;
            total += n;
        }
        return total;
    }

    private static boolean startsWithExtM3u(byte[] bytes, int len) {
        int i = 0;
        // Skip optional UTF-8 BOM
        if (len >= 3 && (bytes[0] & 0xFF) == 0xEF && (bytes[1] & 0xFF) == 0xBB && (bytes[2] & 0xFF) == 0xBF) {
            i = 3;
        }
        while (i < len && (bytes[i] == ' ' || bytes[i] == '\t' || bytes[i] == '\r' || bytes[i] == '\n')) {
            i++;
        }
        if (i + 7 > len) return false;
        String head = new String(bytes, i, 7, StandardCharsets.US_ASCII);
        return "#EXTM3U".equalsIgnoreCase(head);
    }

    private static boolean looksLikeHtmlBytes(byte[] bytes, int len) {
        int sampleLen = Math.min(len, 256);
        String sample = new String(bytes, 0, sampleLen, StandardCharsets.UTF_8).trim().toLowerCase(Locale.US);
        return sample.startsWith("<!doctype") || sample.startsWith("<html") || sample.startsWith("<head");
    }

    private static boolean isBinaryMediaMagic(byte[] bytes, int len) {
        if (len >= 1 && (bytes[0] & 0xFF) == 0x47) return true;
        if (len >= 8 && bytes[4] == 'f' && bytes[5] == 't' && bytes[6] == 'y' && bytes[7] == 'p') return true;
        return false;
    }

    private static int findBmpWrappedTsOffset(byte[] bytes, int len) {
        if (len > 32 && bytes[0] == 0x42 && bytes[1] == 0x4D) {
            int limit = Math.min(len - 1, 4096);
            for (int i = 14; i < limit; i++) {
                if ((bytes[i] & 0xFF) == 0x47
                        && (i + 188 >= len || (bytes[i + 188] & 0xFF) == 0x47)) {
                    return i;
                }
            }
        }
        return 0;
    }

    private static String resolveMediaContentType(byte[] bytes, int offset, int len, String lowerCt, String url) {
        int avail = len - offset;
        if (avail >= 1 && (bytes[offset] & 0xFF) == 0x47) {
            return "video/mp2t";
        }
        if (avail >= 8 && bytes[offset + 4] == 'f' && bytes[offset + 5] == 't'
                && bytes[offset + 6] == 'y' && bytes[offset + 7] == 'p') {
            return "video/mp4";
        }
        if (avail >= 8 && bytes[offset + 4] == 'm' && bytes[offset + 5] == 'o'
                && bytes[offset + 6] == 'o' && bytes[offset + 7] == 'f') {
            return "video/mp4";
        }
        if (avail >= 4 && (bytes[offset] & 0xFF) == 0x1A && (bytes[offset + 1] & 0xFF) == 0x45
                && (bytes[offset + 2] & 0xFF) == 0xDF && (bytes[offset + 3] & 0xFF) == 0xA3) {
            return "video/webm";
        }
        if (lowerCt.startsWith("video/") || lowerCt.startsWith("audio/")) {
            return lowerCt.split(";")[0].trim();
        }
        if (url != null && url.toLowerCase(Locale.US).contains(".mp4")) {
            return "video/mp4";
        }
        return "application/octet-stream";
    }

    private static void writeSimpleError(OutputStream out, int code, String msg) throws IOException {
        byte[] body = msg.getBytes(StandardCharsets.UTF_8);
        String hdr = "HTTP/1.1 " + code + " " + msg + "\r\n"
                + "Content-Type: text/plain\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        out.write(body);
        out.flush();
    }

    private static void safeClose(Socket s) {
        if (s != null) {
            try {
                s.close();
            } catch (Exception ignored) {
            }
        }
    }

    // --- Foreground service notification ---

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null && nm.getNotificationChannel(CHANNEL_ID) == null) {
                NotificationChannel ch = new NotificationChannel(
                        CHANNEL_ID,
                        "屏幕最上层悬浮试播",
                        NotificationManager.IMPORTANCE_LOW
                );
                ch.setDescription("保持悬浮小窗在桌面及其他应用上方播放（独立音频不抢占焦点）");
                ch.setSound(null, null);
                ch.enableVibration(false);
                nm.createNotificationChannel(ch);
            }
        }
    }

    private void promoteToForeground() {
        try {
            Intent openIntent = new Intent(this, MainActivity.class);
            openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                piFlags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent openPending = PendingIntent.getActivity(this, 0, openIntent, piFlags);

            Intent stopIntent = new Intent(this, FloatingPipService.class);
            stopIntent.setAction(ACTION_STOP);
            PendingIntent stopPending = PendingIntent.getService(this, 1, stopIntent, piFlags);

            Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(this, CHANNEL_ID)
                    : new Notification.Builder(this);

            builder.setSmallIcon(android.R.drawable.ic_media_play)
                    .setContentTitle("悬浮播放：" + currentTitle)
                    .setContentText("独立音频播放中 · 不抢占其他应用音频焦点")
                    .setContentIntent(openPending)
                    .setOngoing(true)
                    .addAction(new Notification.Action.Builder(
                            android.R.drawable.ic_menu_close_clear_cancel,
                            "关闭悬浮",
                            stopPending
                    ).build());

            Notification notification = builder.build();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                );
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception ignored) {
            // Best-effort foreground promotion
        }
    }

    // --- Crisp tintable vector-style Drawables (avoids inconsistent Android emoji colors) ---

    private static class OverlayIconDrawable extends Drawable {
        static final int PLAY = 1;
        static final int PAUSE = 2;
        static final int VOLUME_ON = 3;
        static final int VOLUME_OFF = 4;

        private final int type;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private int color = Color.WHITE;

        OverlayIconDrawable(int type, int color) {
            this.type = type;
            this.color = color;
            paint.setColor(color);
        }

        void setIconColor(int c) {
            this.color = c;
            paint.setColor(c);
            invalidateSelf();
        }

        @Override
        public void draw(Canvas canvas) {
            int w = getBounds().width();
            int h = getBounds().height();
            float cx = w * 0.5f;
            float cy = h * 0.5f;
            float s = Math.min(w, h) * 0.30f;

            paint.setColor(color);
            if (type == PLAY) {
                paint.setStyle(Paint.Style.FILL);
                Path p = new Path();
                p.moveTo(cx - s * 0.65f, cy - s * 0.9f);
                p.lineTo(cx + s * 0.95f, cy);
                p.lineTo(cx - s * 0.65f, cy + s * 0.9f);
                p.close();
                canvas.drawPath(p, paint);
            } else if (type == PAUSE) {
                paint.setStyle(Paint.Style.FILL);
                float barW = s * 0.42f;
                float gap = s * 0.30f;
                canvas.drawRoundRect(cx - gap * 0.5f - barW, cy - s * 0.85f, cx - gap * 0.5f, cy + s * 0.85f, 2f, 2f, paint);
                canvas.drawRoundRect(cx + gap * 0.5f, cy - s * 0.85f, cx + gap * 0.5f + barW, cy + s * 0.85f, 2f, 2f, paint);
            } else {
                // Speaker body
                paint.setStyle(Paint.Style.FILL);
                Path speaker = new Path();
                speaker.moveTo(cx - s * 0.95f, cy - s * 0.36f);
                speaker.lineTo(cx - s * 0.42f, cy - s * 0.36f);
                speaker.lineTo(cx + s * 0.08f, cy - s * 0.85f);
                speaker.lineTo(cx + s * 0.08f, cy + s * 0.85f);
                speaker.lineTo(cx - s * 0.42f, cy + s * 0.36f);
                speaker.lineTo(cx - s * 0.95f, cy + s * 0.36f);
                speaker.close();
                canvas.drawPath(speaker, paint);

                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(Math.max(2f, s * 0.20f));
                paint.setStrokeCap(Paint.Cap.ROUND);
                if (type == VOLUME_ON) {
                    canvas.drawArc(cx - s * 0.15f, cy - s * 0.48f, cx + s * 0.55f, cy + s * 0.48f, -50f, 100f, false, paint);
                    canvas.drawArc(cx - s * 0.20f, cy - s * 0.84f, cx + s * 0.92f, cy + s * 0.84f, -50f, 100f, false, paint);
                } else {
                    float x1 = cx + s * 0.32f;
                    float x2 = cx + s * 0.92f;
                    float y1 = cy - s * 0.35f;
                    float y2 = cy + s * 0.35f;
                    canvas.drawLine(x1, y1, x2, y2, paint);
                    canvas.drawLine(x2, y1, x1, y2, paint);
                }
            }
        }

        @Override
        public void setAlpha(int alpha) {
            paint.setAlpha(alpha);
        }

        @Override
        public void setColorFilter(ColorFilter colorFilter) {
            paint.setColorFilter(colorFilter);
        }

        @Override
        public int getOpacity() {
            return PixelFormat.TRANSLUCENT;
        }
    }

    // --- Overlay View ---

    @SuppressLint("ClickableViewAccessibility")
    private void buildOverlayView(int requestedWidthDp) {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int screenW = dm.widthPixels;
        int screenH = dm.heightPixels;
        int maxW = Math.max(dp(MIN_WIDTH_DP), screenW - dp(SAFE_MARGIN_DP * 2));
        currentWidthPx = Math.max(dp(MIN_WIDTH_DP), Math.min(maxW, dp(requestedWidthDp)));
        int videoH = Math.round(currentWidthPx / aspectRatio);
        int totalH = videoH + dp(HEADER_HEIGHT_DP) + dp(FOOTER_HEIGHT_DP);

        int overlayType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;

        wmParams = new WindowManager.LayoutParams(
                currentWidthPx,
                WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT
        );
        wmParams.gravity = Gravity.TOP | Gravity.START;
        wmParams.x = Math.max(dp(SAFE_MARGIN_DP), screenW - currentWidthPx - dp(12));
        wmParams.y = Math.max(dp(48), screenH - totalH - dp(84));

        rootView = new LinearLayout(this);
        rootView.setOrientation(LinearLayout.VERTICAL);
        rootView.setBackground(roundedBg(Color.parseColor("#F5020617"), Color.parseColor("#66475569"), 10));
        rootView.setClipToOutline(true);

        // --- Header Bar (draggable across entire screen) ---
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setBackgroundColor(Color.parseColor("#F50F172A"));
        header.setPadding(dp(8), 0, dp(4), 0);

        titleView = new TextView(this);
        titleView.setText(currentTitle);
        titleView.setTextColor(Color.WHITE);
        titleView.setTextSize(11f);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setSingleLine(true);
        header.addView(titleView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        playPauseBtn = new ImageView(this);
        playPauseBtn.setScaleType(ImageView.ScaleType.FIT_CENTER);
        playPauseBtn.setImageDrawable(new OverlayIconDrawable(OverlayIconDrawable.PAUSE, Color.WHITE));
        playPauseBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                togglePlayPause();
            }
        });
        header.addView(playPauseBtn, new LinearLayout.LayoutParams(dp(28), dp(HEADER_HEIGHT_DP)));

        muteBtn = new ImageView(this);
        muteBtn.setScaleType(ImageView.ScaleType.FIT_CENTER);
        updateMuteButton();
        muteBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                setMutedInternal(!isMuted);
            }
        });
        header.addView(muteBtn, new LinearLayout.LayoutParams(dp(28), dp(HEADER_HEIGHT_DP)));

        TextView returnBtn = createOverlayIconBtn("↗");
        returnBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                syncLastPosition();
                Intent open = new Intent(FloatingPipService.this, MainActivity.class);
                open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                try {
                    startActivity(open);
                } catch (Exception ignored) {
                }
                stopSelfClean();
            }
        });
        header.addView(returnBtn, new LinearLayout.LayoutParams(dp(28), dp(HEADER_HEIGHT_DP)));

        TextView closeBtn = createOverlayIconBtn("✕");
        closeBtn.setTextColor(Color.parseColor("#CBD5E1"));
        closeBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                syncLastPosition();
                stopSelfClean();
            }
        });
        header.addView(closeBtn, new LinearLayout.LayoutParams(dp(28), dp(HEADER_HEIGHT_DP)));

        attachDragListener(header);
        rootView.addView(header, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(HEADER_HEIGHT_DP)));

        // --- Aspect-Ratio Locked Video Container ---
        videoFrame = new FrameLayout(this);
        videoFrame.setBackgroundColor(Color.BLACK);

        textureView = new TextureView(this);
        textureView.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
            @Override
            public void onSurfaceTextureAvailable(SurfaceTexture surface, int width, int height) {
                if (videoSurface != null) {
                    videoSurface.release();
                }
                videoSurface = new Surface(surface);
                startPlaybackIfSurfaceReady();
            }

            @Override
            public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int width, int height) {
            }

            @Override
            public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
                if (mediaPlayer != null) {
                    try {
                        mediaPlayer.setSurface(null);
                    } catch (Exception ignored) {
                    }
                }
                if (videoSurface != null) {
                    videoSurface.release();
                    videoSurface = null;
                }
                return true;
            }

            @Override
            public void onSurfaceTextureUpdated(SurfaceTexture surface) {
            }
        });
        videoFrame.addView(textureView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        loadingSpinner = new ProgressBar(this);
        FrameLayout.LayoutParams spinParams = new FrameLayout.LayoutParams(dp(26), dp(26));
        spinParams.gravity = Gravity.CENTER;
        videoFrame.addView(loadingSpinner, spinParams);

        errorView = new TextView(this);
        errorView.setTextColor(Color.parseColor("#FDE68A"));
        errorView.setBackgroundColor(Color.parseColor("#F50F172A"));
        errorView.setTextSize(10f);
        errorView.setGravity(Gravity.CENTER);
        errorView.setPadding(dp(8), dp(8), dp(8), dp(8));
        errorView.setVisibility(View.GONE);
        videoFrame.addView(errorView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Pinch-to-zoom + drag + single-tap play/pause on video area
        scaleDetector = new ScaleGestureDetector(this, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
            @Override
            public boolean onScale(ScaleGestureDetector detector) {
                if (detector == null) return false;
                float scale = detector.getScaleFactor();
                int nextW = Math.round(currentWidthPx * scale);
                int centerX = wmParams.x + currentWidthPx / 2;
                applyOverlayWidth(nextW, centerX - nextW / 2, wmParams.y);
                return true;
            }
        });
        attachVideoTouchListener(videoFrame);

        rootView.addView(videoFrame, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, videoH));

        // --- Compact Bottom Resize Strip (BL & BR grips + clickable preset label) ---
        LinearLayout footer = new LinearLayout(this);
        footer.setOrientation(LinearLayout.HORIZONTAL);
        footer.setGravity(Gravity.CENTER_VERTICAL);
        footer.setBackgroundColor(Color.parseColor("#F50F172A"));

        TextView leftGrip = new TextView(this);
        leftGrip.setText("◣");
        leftGrip.setTextColor(Color.parseColor("#94A3B8"));
        leftGrip.setTextSize(11f);
        leftGrip.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        leftGrip.setPadding(dp(6), 0, dp(4), 0);
        attachResizeListener(leftGrip, true);
        footer.addView(leftGrip, new LinearLayout.LayoutParams(dp(36), ViewGroup.LayoutParams.MATCH_PARENT));

        ratioLabelView = new TextView(this);
        ratioLabelView.setTextColor(Color.parseColor("#94A3B8"));
        ratioLabelView.setTextSize(9.5f);
        ratioLabelView.setGravity(Gravity.CENTER);
        ratioLabelView.setSingleLine(true);
        updateRatioLabel();
        ratioLabelView.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                cyclePresetSize();
            }
        });
        footer.addView(ratioLabelView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f));

        TextView rightGrip = new TextView(this);
        rightGrip.setText("◢");
        rightGrip.setTextColor(Color.parseColor("#94A3B8"));
        rightGrip.setTextSize(11f);
        rightGrip.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        rightGrip.setPadding(dp(4), 0, dp(6), 0);
        attachResizeListener(rightGrip, false);
        footer.addView(rightGrip, new LinearLayout.LayoutParams(dp(36), ViewGroup.LayoutParams.MATCH_PARENT));

        rootView.addView(footer, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(FOOTER_HEIGHT_DP)));

        if (windowManager != null) {
            windowManager.addView(rootView, wmParams);
        }
    }

    private TextView createOverlayIconBtn(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(Color.WHITE);
        tv.setTextSize(13f);
        tv.setGravity(Gravity.CENTER);
        return tv;
    }

    @SuppressLint("ClickableViewAccessibility")
    private void attachDragListener(View handle) {
        handle.setOnTouchListener(new View.OnTouchListener() {
            private int startX;
            private int startY;
            private float touchStartX;
            private float touchStartY;

            @Override
            public boolean onTouch(View v, MotionEvent event) {
                if (wmParams == null || windowManager == null) return false;
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        startX = wmParams.x;
                        startY = wmParams.y;
                        touchStartX = event.getRawX();
                        touchStartY = event.getRawY();
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        int dx = Math.round(event.getRawX() - touchStartX);
                        int dy = Math.round(event.getRawY() - touchStartY);
                        clampAndUpdatePosition(startX + dx, startY + dy);
                        return true;
                    default:
                        return false;
                }
            }
        });
    }

    @SuppressLint("ClickableViewAccessibility")
    private void attachVideoTouchListener(View target) {
        target.setOnTouchListener(new View.OnTouchListener() {
            private int startX;
            private int startY;
            private float touchStartX;
            private float touchStartY;
            private boolean moved = false;

            @Override
            public boolean onTouch(View v, MotionEvent event) {
                if (scaleDetector != null) {
                    scaleDetector.onTouchEvent(event);
                }
                if (event.getPointerCount() > 1) {
                    moved = true;
                    return true;
                }
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        startX = wmParams.x;
                        startY = wmParams.y;
                        touchStartX = event.getRawX();
                        touchStartY = event.getRawY();
                        moved = false;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        int dx = Math.round(event.getRawX() - touchStartX);
                        int dy = Math.round(event.getRawY() - touchStartY);
                        if (Math.abs(dx) > dp(6) || Math.abs(dy) > dp(6)) {
                            moved = true;
                            clampAndUpdatePosition(startX + dx, startY + dy);
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                        if (!moved) {
                            togglePlayPause();
                        }
                        return true;
                    default:
                        return false;
                }
            }
        });
    }

    @SuppressLint("ClickableViewAccessibility")
    private void attachResizeListener(View grip, final boolean anchorRightEdge) {
        grip.setOnTouchListener(new View.OnTouchListener() {
            private int startWidth;
            private int startX;
            private int startY;
            private float touchStartX;
            private float touchStartY;

            @Override
            public boolean onTouch(View v, MotionEvent event) {
                if (wmParams == null || windowManager == null) return false;
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        startWidth = currentWidthPx;
                        startX = wmParams.x;
                        startY = wmParams.y;
                        touchStartX = event.getRawX();
                        touchStartY = event.getRawY();
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        float dx = event.getRawX() - touchStartX;
                        float dy = event.getRawY() - touchStartY;
                        float horiz = anchorRightEdge ? -dx : dx;
                        float projected = dy * aspectRatio;
                        float effective = Math.abs(horiz) >= Math.abs(projected) ? horiz : projected;
                        int nextW = Math.round(startWidth + effective);
                        int nextX = anchorRightEdge ? (startX + startWidth - nextW) : startX;
                        applyOverlayWidth(nextW, nextX, startY);
                        return true;
                    default:
                        return false;
                }
            }
        });
    }

    private void cyclePresetSize() {
        int[] presetsDp = new int[]{200, 270, 340};
        int curDp = Math.round(currentWidthPx / getResources().getDisplayMetrics().density);
        int nextDp = presetsDp[0];
        for (int p : presetsDp) {
            if (p > curDp + 18) {
                nextDp = p;
                break;
            }
        }
        int nextW = dp(nextDp);
        int rightEdge = wmParams.x + currentWidthPx;
        applyOverlayWidth(nextW, rightEdge - nextW, wmParams.y);
    }

    private int getMaxAllowedWidthPx() {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int maxByW = Math.max(dp(MIN_WIDTH_DP), dm.widthPixels - dp(SAFE_MARGIN_DP * 2));
        int availH = Math.max(dp(100), dm.heightPixels - dp(SAFE_MARGIN_DP * 2 + HEADER_HEIGHT_DP + FOOTER_HEIGHT_DP + 40));
        int maxByH = Math.max(dp(MIN_WIDTH_DP), Math.round(availH * aspectRatio));
        return Math.min(maxByW, maxByH);
    }

    private void applyOverlayWidth(int requestedWidthPx, int requestedX, int requestedY) {
        if (wmParams == null || windowManager == null || rootView == null || videoFrame == null) return;
        int minW = dp(MIN_WIDTH_DP);
        int maxW = getMaxAllowedWidthPx();
        int clampedW = Math.max(minW, Math.min(maxW, requestedWidthPx));
        int videoH = Math.max(dp(90), Math.round(clampedW / aspectRatio));

        currentWidthPx = clampedW;
        wmParams.width = clampedW;

        ViewGroup.LayoutParams vfParams = videoFrame.getLayoutParams();
        vfParams.height = videoH;
        videoFrame.setLayoutParams(vfParams);

        clampAndUpdatePosition(requestedX, requestedY);
        updateRatioLabel();
    }

    private void clampAndUpdatePosition(int x, int y) {
        if (wmParams == null || windowManager == null || rootView == null) return;
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int margin = dp(SAFE_MARGIN_DP);
        int totalH = Math.round(currentWidthPx / aspectRatio) + dp(HEADER_HEIGHT_DP + FOOTER_HEIGHT_DP);
        int maxX = Math.max(margin, dm.widthPixels - currentWidthPx - margin);
        int maxY = Math.max(margin, dm.heightPixels - totalH - margin);

        wmParams.x = Math.max(margin, Math.min(maxX, x));
        wmParams.y = Math.max(margin, Math.min(maxY, y));
        try {
            windowManager.updateViewLayout(rootView, wmParams);
        } catch (Exception ignored) {
        }
    }

    private void startPlaybackIfSurfaceReady() {
        if (videoSurface == null || currentUrl.isEmpty()) return;
        releaseMediaPlayer();
        isPrepared = false;
        lastProxyError = "";
        if (loadingSpinner != null) loadingSpinner.setVisibility(View.VISIBLE);
        if (errorView != null) errorView.setVisibility(View.GONE);

        try {
            ensureProxyStarted();
            String lowUrl = currentUrl.toLowerCase(Locale.US);
            boolean isHls = "hls".equals(currentStreamType)
                    || lowUrl.contains(".m3u8")
                    || lowUrl.contains("/hls/")
                    || lowUrl.contains("/api/stream");
            String initFile = isHls ? "playlist.m3u8" : "video.mp4";
            String playUrl = (proxyActive && proxyPort > 0)
                    ? registerProxyUrl(currentUrl, initFile)
                    : currentUrl;

            MediaPlayer mp = new MediaPlayer();
            // Intentionally NO AudioManager.requestAudioFocus() — audio stays independent of other apps!
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                mp.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
                        .build());
            }
            mp.setSurface(videoSurface);
            if (playUrl.startsWith("http://127.0.0.1:")) {
                mp.setDataSource(this, Uri.parse(playUrl));
            } else {
                mp.setDataSource(this, Uri.parse(playUrl), currentHeaders);
            }
            mp.setOnPreparedListener(new MediaPlayer.OnPreparedListener() {
                @Override
                public void onPrepared(MediaPlayer player) {
                    isPrepared = true;
                    if (loadingSpinner != null) loadingSpinner.setVisibility(View.GONE);
                    updateAspectRatioFromPlayer(player);
                    applyVolume();
                    if (pendingSeekMs > 0) {
                        try {
                            player.seekTo(pendingSeekMs);
                        } catch (Exception ignored) {
                        }
                        pendingSeekMs = 0;
                    }
                    if (!isPausedByUser) {
                        player.start();
                    }
                    updatePlayPauseButton();
                }
            });
            mp.setOnVideoSizeChangedListener(new MediaPlayer.OnVideoSizeChangedListener() {
                @Override
                public void onVideoSizeChanged(MediaPlayer player, int width, int height) {
                    updateAspectRatioFromPlayer(player);
                }
            });
            mp.setOnErrorListener(new MediaPlayer.OnErrorListener() {
                @Override
                public boolean onError(MediaPlayer player, int what, int extra) {
                    String trace = "hits=" + proxyHitCount.get()
                            + (lastProxyTrace != null && !lastProxyTrace.isEmpty() ? "," + lastProxyTrace : "");
                    final String detail = (lastProxyError != null && !lastProxyError.isEmpty())
                            ? lastProxyError + " (" + trace + ")"
                            : "解码异常 " + what + "/" + extra + " (" + trace + ")";
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (loadingSpinner != null) loadingSpinner.setVisibility(View.GONE);
                            if (errorView != null) {
                                errorView.setText("无法播放：" + detail + "\n点右上角 ↗ 回应用观看");
                                errorView.setVisibility(View.VISIBLE);
                            }
                        }
                    });
                    return true;
                }
            });
            mp.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override
                public void onCompletion(MediaPlayer player) {
                    isPausedByUser = true;
                    updatePlayPauseButton();
                }
            });
            mediaPlayer = mp;
            mp.prepareAsync();
        } catch (Exception e) {
            if (loadingSpinner != null) loadingSpinner.setVisibility(View.GONE);
            if (errorView != null) {
                String reason = e.getMessage() != null && !e.getMessage().isEmpty()
                        ? e.getMessage()
                        : "启动异常";
                errorView.setText("悬浮播放启动失败：" + reason + "\n点右上角 ↗ 回应用观看");
                errorView.setVisibility(View.VISIBLE);
            }
        }
    }

    private void updateAspectRatioFromPlayer(MediaPlayer player) {
        if (player == null) return;
        int vw = player.getVideoWidth();
        int vh = player.getVideoHeight();
        if (vw > 0 && vh > 0) {
            float raw = (float) vw / (float) vh;
            aspectRatio = Math.max(0.45f, Math.min(2.8f, raw));
            applyOverlayWidth(currentWidthPx, wmParams.x, wmParams.y);
        }
    }

    private void applyVolume() {
        if (mediaPlayer == null || !isPrepared) return;
        try {
            float vol = isMuted ? 0f : 1f;
            mediaPlayer.setVolume(vol, vol);
        } catch (Exception ignored) {
        }
    }

    private void togglePlayPause() {
        if (mediaPlayer == null || !isPrepared) return;
        try {
            if (mediaPlayer.isPlaying()) {
                mediaPlayer.pause();
                isPausedByUser = true;
            } else {
                mediaPlayer.start();
                isPausedByUser = false;
            }
            syncLastPosition();
            updatePlayPauseButton();
        } catch (Exception ignored) {
        }
    }

    private void updatePlayPauseButton() {
        if (playPauseBtn == null) return;
        boolean playing = false;
        try {
            playing = mediaPlayer != null && isPrepared && mediaPlayer.isPlaying();
        } catch (Exception ignored) {
        }
        playPauseBtn.setImageDrawable(new OverlayIconDrawable(
                playing ? OverlayIconDrawable.PAUSE : OverlayIconDrawable.PLAY,
                Color.WHITE
        ));
    }

    private void updateMuteButton() {
        if (muteBtn == null) return;
        muteBtn.setImageDrawable(new OverlayIconDrawable(
                isMuted ? OverlayIconDrawable.VOLUME_OFF : OverlayIconDrawable.VOLUME_ON,
                isMuted ? Color.parseColor("#FCD34D") : Color.WHITE
        ));
    }

    private void updateRatioLabel() {
        if (ratioLabelView == null) return;
        String ratioText;
        if (Math.abs(aspectRatio - 16f / 9f) <= 0.1f) {
            ratioText = "16:9";
        } else if (Math.abs(aspectRatio - 9f / 16f) <= 0.08f) {
            ratioText = "9:16";
        } else if (Math.abs(aspectRatio - 4f / 3f) <= 0.08f) {
            ratioText = "4:3";
        } else if (Math.abs(aspectRatio - 1f) <= 0.06f) {
            ratioText = "1:1";
        } else {
            ratioText = String.format(Locale.US, "%.1f:1", aspectRatio);
        }
        ratioLabelView.setText(ratioText + (isMuted ? " · 静音" : " · 独立音"));
    }

    private void releaseMediaPlayer() {
        if (mediaPlayer != null) {
            try {
                mediaPlayer.reset();
            } catch (Exception ignored) {
            }
            try {
                mediaPlayer.release();
            } catch (Exception ignored) {
            }
            mediaPlayer = null;
        }
        isPrepared = false;
    }

    private void removeOverlayView() {
        if (rootView != null && windowManager != null) {
            try {
                windowManager.removeView(rootView);
            } catch (Exception ignored) {
            }
        }
        rootView = null;
    }

    private void stopSelfClean() {
        sRunning = false;
        mainHandler.removeCallbacks(positionSyncRunnable);
        releaseMediaPlayer();
        stopProxy();
        removeOverlayView();
        if (videoSurface != null) {
            videoSurface.release();
            videoSurface = null;
        }
        try {
            stopForeground(true);
        } catch (Exception ignored) {
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        sRunning = false;
        mainHandler.removeCallbacks(positionSyncRunnable);
        releaseMediaPlayer();
        stopProxy();
        removeOverlayView();
        if (videoSurface != null) {
            videoSurface.release();
            videoSurface = null;
        }
        super.onDestroy();
    }
}

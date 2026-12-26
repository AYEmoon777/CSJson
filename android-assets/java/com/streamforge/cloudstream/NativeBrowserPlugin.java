package com.streamforge.cloudstream;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.Process;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Base64;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.zip.GZIPInputStream;
import java.util.zip.InflaterInputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;

/**
 * Capacitor 6 bridge plugin exposing the native Android Chromium WebView browser
 * (InAppBrowserActivity) plus silent background anti-bot challenge solving
 * (mirroring CloudStream's CloudflareKiller behavior on-device).
 */
@CapacitorPlugin(name = "NativeBrowser")
public class NativeBrowserPlugin extends Plugin {
    private static final String MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
    private static final String DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    private static final Pattern STREAM_URL_PATTERN = Pattern.compile(
            "(?:\\.m3u8|\\.mp4|\\.mpd|/hls\\d*/|/v/eyJ|(?:playlist|master|index|chunklist)[^/?#]*\\.txt)(?:[/?#]|$)",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern SKIP_STREAM_PATTERN = Pattern.compile(
            "(?:\\.(?:jpe?g|png|gif|webp|svg|ico|css|js|woff2?|ttf)(?:[?#]|$)|://(?:sample|preview|trailer|ads?)\\.|(?:^|[./])(?:(?:tencc|cc|awscc)\\d*\\.(?:dmm\\.co\\.jp|r18\\.com)|dmm\\.co\\.jp/(?:pv|litevideo|freepv)/|sample\\.mgstage\\.com|prestige-av\\.com/sample)|(?:^|[./])(?:saawsedge|stripcdn|doppiocdn|chaturbate|mmcdn|bongacams|livejasmin|camwhores|myfreecams|streamate|camsoda|flirt4free|imlive|xlovecam|xhamsterlive|exoclick|tsyndicate|juicyads|trafficjunky|popads|popcash|clickadu|adsterra|hilltopads|magsrv|realsrv|smartpop)\\.|/hls/\\d{6,}/master/|/thumb|/previews?|/samples?|/trailers?|/litevideo/|/freepv/|/pv/|/dmc/|/short/|/demo/|/clips?/|/sprite|/banners?|/preroll|/pre-roll|/vast|/vpaid|/adserver|/ad[-_]?video|/video[-_]?ad|/pop[-_]?video|/banner[-_]?video|/gif[-_]?video|/floating[-_]?ad|/autoplay[-_]?ad|/promo[-_]?video|/sponsors?/|/creatives?/|/campaigns?/|/floating/|/ads?/|/promo/|/teaser|/popunder|/commercial|/bumper|doubleclick|googlesyndication|analytics|_(?:sm|dm|mhb|dmb)_(?:w|s)\\.(?:mp4|m3u8)(?:[?#]|$)|[_-](?:preview|trailer|sample|teaser|demo|ad\\d*|promo|banner)\\.(?:mp4|m3u8|webm|ts)(?:[?#]|$))",
            Pattern.CASE_INSENSITIVE
    );
    static final long REAL_FEATURE_MP4_MIN_BYTES = 4L * 1024L * 1024L;
    static final long TINY_AD_MP4_MAX_BYTES = 1_572_864L;
    static final double REAL_FEATURE_HLS_MIN_SEC = 120.0;
    static final double TINY_AD_HLS_MAX_SEC = 45.0;
    private static final Pattern EXTINF_DURATION_PATTERN = Pattern.compile("#EXTINF:([0-9]+(?:\\.[0-9]+)?)");
    private static final Pattern CONTENT_RANGE_TOTAL_PATTERN = Pattern.compile("/(\\d+)\\s*$");
    private static final int MAX_CAPTURED_STREAMS = 25;
    private static final String UPDATE_PREFS_NAME = "sf_updater_prefs";
    private static final String KEY_COMPLETED_INSTALL_COUNT = "completed_install_count";
    private static final String KEY_INSTALL_LAUNCH_COUNT = "install_launch_count";
    private static final String KEY_LAST_SEEN_VERSION_CODE = "last_seen_version_code";
    private static final String KEY_LAST_CLEANUP_AT_MS = "last_cleanup_at_ms";
    private static final int CLEANUP_EVERY_N_INSTALLS = 3;
    private static final long STALE_TMP_MAX_AGE_MS = 10L * 60L * 1000L;
    private static final long STALE_APK_MAX_AGE_MS = 7L * 24L * 60L * 60L * 1000L;
    private static final long INSTALLER_GRACE_WINDOW_MS = 2L * 60L * 1000L;
    private static final long CLEANUP_MIN_CHECK_INTERVAL_MS = 30L * 1000L;
    private static final long STARTUP_CLEANUP_DELAY_MS = 2500L;
    private static final String UPDATE_APK_FILE_NAME = "cloudstream-forge-update.apk";
    private static final String UPDATE_TMP_FILE_NAME = "cloudstream-forge-update.tmp";
    private static final String GESTURE_PREFS_NAME = "sf_player_gestures_v1";
    private static final int MAX_SAVED_GESTURE_HOSTS = 80;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private WebView silentWebView;
    private Runnable silentPollRunnable;
    private boolean silentActive = false;
    private final List<WebView> activeHiddenWebViews = Collections.synchronizedList(new ArrayList<WebView>());
    private final AtomicBoolean updateTransferInProgress = new AtomicBoolean(false);
    private final AtomicBoolean updateCleanupRunning = new AtomicBoolean(false);
    private volatile long lastInstallerLaunchAtMs = 0L;
    private volatile long lastUpdateCleanupCheckAtMs = 0L;
    private final Object pluginRelayLock = new Object();
    private volatile WebViewStreamRelay pluginStreamRelay = null;

    @Override
    public void load() {
        super.load();
        ProxyRouter.init(getContext());
        mainHandler.postDelayed(new Runnable() {
            @Override
            public void run() {
                scheduleSilentUpdateCacheCleanup(false);
            }
        }, STARTUP_CLEANUP_DELAY_MS);
    }

    private static boolean isAllowedHttpUrl(String url) {
        if (url == null) return false;
        String low = url.trim().toLowerCase(Locale.ROOT);
        return low.startsWith("http://") || low.startsWith("https://");
    }

    private static String sanitizeHeaderValue(String raw) {
        if (raw == null) return "";
        return raw.replace('\r', ' ').replace('\n', ' ').trim();
    }

    private static boolean looksLikeChallengePage(String title, String htmlSnippet) {
        String combined = ((title != null ? title : "") + "\n" + (htmlSnippet != null ? htmlSnippet : "")).toLowerCase(Locale.ROOT);
        return combined.contains("just a moment")
                || combined.contains("checking your browser")
                || combined.contains("checking browser")
                || combined.contains("please wait while we validate your connection")
                || combined.contains("performing security verification")
                || combined.contains("attention required")
                || combined.contains("cf-browser-verification")
                || combined.contains("challenge-platform")
                || combined.contains("_cf_chl_opt")
                || combined.contains("ddos-guard")
                || combined.contains("enable javascript and cookies to continue")
                || combined.contains("cf-turnstile")
                || combined.contains("verify you are human");
    }

    private static boolean looksLikeInteractiveChallenge(String htmlSnippet) {
        if (htmlSnippet == null || htmlSnippet.isEmpty()) return false;
        String low = htmlSnippet.toLowerCase(Locale.ROOT);
        return low.contains("cf-turnstile")
                || low.contains("challenges.cloudflare.com/turnstile")
                || low.contains("challenges.cloudflare.com/cdn-cgi")
                || low.contains("h-captcha")
                || low.contains("g-recaptcha");
    }

    private static void mergeCookieString(Map<String, String> target, String rawCookies) {
        if (rawCookies == null || rawCookies.isEmpty()) return;
        for (String seg : rawCookies.split(";")) {
            String trimmed = seg.trim();
            int eq = trimmed.indexOf('=');
            if (eq > 0) {
                String name = trimmed.substring(0, eq).trim();
                if (!name.isEmpty()) {
                    target.put(name, trimmed);
                }
            }
        }
    }

    static String mergeCookies(String originCookies, String directCookies) {
        Map<String, String> merged = new LinkedHashMap<>();
        mergeCookieString(merged, originCookies);
        mergeCookieString(merged, directCookies);
        StringBuilder sb = new StringBuilder();
        for (String pair : merged.values()) {
            if (sb.length() > 0) sb.append("; ");
            sb.append(pair);
        }
        return sb.toString();
    }

    /**
     * Expires Android WebView cookies strictly for the target hostname (and safe
     * registrable parent domain when given a subdomain) without ever calling removeAllCookies().
     */
    static void clearCookiesForHost(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            return;
        }
        try {
            android.net.Uri parsed = android.net.Uri.parse(rawUrl.trim());
            String host = parsed.getHost();
            if (host == null || host.trim().isEmpty()) {
                return;
            }
            host = host.trim().toLowerCase(Locale.ROOT);
            LinkedHashSet<String> hosts = new LinkedHashSet<>();
            hosts.add(host);

            if (!host.matches("^\\d+\\.\\d+\\.\\d+\\.\\d+$")) {
                String[] labels = host.split("\\.");
                if (labels.length >= 3) {
                    String tld = labels[labels.length - 1];
                    String sld = labels[labels.length - 2];
                    boolean isMultiPartSuffix = tld.length() == 2
                            && ("co".equals(sld) || "com".equals(sld) || "org".equals(sld)
                            || "net".equals(sld) || "gov".equals(sld) || "edu".equals(sld) || "ac".equals(sld));
                    int keep = isMultiPartSuffix ? 3 : 2;
                    if (labels.length > keep) {
                        StringBuilder parent = new StringBuilder();
                        for (int i = labels.length - keep; i < labels.length; i++) {
                            if (parent.length() > 0) parent.append('.');
                            parent.append(labels[i]);
                        }
                        hosts.add(parent.toString());
                    }
                }
            }

            CookieManager cm = CookieManager.getInstance();
            String expire = "Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/";
            String rawPath = parsed.getPath();
            boolean hasSubPath = rawPath != null && !rawPath.isEmpty() && !"/".equals(rawPath);

            for (String h : hosts) {
                LinkedHashSet<String> urls = new LinkedHashSet<>();
                urls.add("https://" + h + "/");
                urls.add("http://" + h + "/");
                if (hasSubPath && h.equals(host)) {
                    urls.add(rawUrl.trim());
                }
                LinkedHashSet<String> cookieNames = new LinkedHashSet<>();
                for (String u : urls) {
                    String existing = cm.getCookie(u);
                    if (existing != null && !existing.isEmpty()) {
                        for (String part : existing.split(";")) {
                            String trimmed = part.trim();
                            int eq = trimmed.indexOf('=');
                            if (eq > 0) {
                                String name = trimmed.substring(0, eq).trim();
                                if (!name.isEmpty()) {
                                    cookieNames.add(name);
                                }
                            }
                        }
                    }
                }
                for (String name : cookieNames) {
                    cm.setCookie("https://" + h + "/", name + "=; " + expire + "; Secure");
                    cm.setCookie("https://" + h + "/", name + "=; " + expire + "; Secure; SameSite=None");
                    cm.setCookie("https://" + h + "/", name + "=; " + expire + "; Secure; SameSite=None; Partitioned");
                    cm.setCookie("https://" + h + "/", name + "=; " + expire + "; Domain=" + h + "; Secure");
                    cm.setCookie("https://" + h + "/", name + "=; " + expire + "; Domain=" + h + "; Secure; SameSite=None");
                    cm.setCookie("https://" + h + "/", name + "=; " + expire + "; Domain=." + h + "; Secure");
                    cm.setCookie("https://" + h + "/", name + "=; " + expire + "; Domain=." + h + "; Secure; SameSite=None");
                    cm.setCookie("https://" + h + "/", name + "=; " + expire + "; Domain=." + h + "; Secure; SameSite=None; Partitioned");
                    cm.setCookie("http://" + h + "/", name + "=; " + expire);
                    cm.setCookie("http://" + h + "/", name + "=; " + expire + "; Domain=" + h);
                    cm.setCookie("http://" + h + "/", name + "=; " + expire + "; Domain=." + h);
                    if (hasSubPath && h.equals(host)) {
                        cm.setCookie(rawUrl.trim(), name + "=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=" + rawPath);
                    }
                }
            }
            cm.flush();

            // Also remove matching host cookies from CapacitorHttp's java.net.CookieManager jar (if present)
            java.net.CookieHandler handler = java.net.CookieHandler.getDefault();
            if (handler instanceof java.net.CookieManager) {
                java.net.CookieStore store = ((java.net.CookieManager) handler).getCookieStore();
                if (store != null) {
                    java.util.List<java.net.HttpCookie> all = new java.util.ArrayList<>(store.getCookies());
                    for (java.net.HttpCookie c : all) {
                        String dom = c.getDomain() != null ? c.getDomain().trim().toLowerCase(Locale.ROOT) : "";
                        String normDom = dom.startsWith(".") ? dom.substring(1) : dom;
                        boolean matched = false;
                        for (String h : hosts) {
                            if (normDom.equals(h) || normDom.endsWith("." + h) || h.endsWith("." + normDom)) {
                                matched = true;
                                break;
                            }
                        }
                        if (matched) {
                            try {
                                store.remove(null, c);
                            } catch (Exception ignoredRemove) {
                                try {
                                    store.remove(new java.net.URI("https://" + normDom + "/"), c);
                                } catch (Exception ignoredUri) {
                                    // ignore single cookie removal failure
                                }
                            }
                        }
                    }
                }
            }
        } catch (Exception ignored) {
            // Never fall back to removeAllCookies() so unrelated sites remain untouched
        }
    }

    private String readCookiesForUrl(String url) {
        try {
            CookieManager cm = CookieManager.getInstance();
            cm.flush();
            String direct = sanitizeHeaderValue(cm.getCookie(url));
            String byOrigin = "";
            android.net.Uri parsed = android.net.Uri.parse(url);
            if (parsed.getScheme() != null && parsed.getHost() != null) {
                String origin = parsed.getScheme() + "://" + parsed.getHost() + "/";
                byOrigin = sanitizeHeaderValue(cm.getCookie(origin));
            }
            return mergeCookies(byOrigin, direct);
        } catch (Exception ignored) {
            // ignore cookie lookup failures
        }
        return "";
    }

    private static String toOriginHomepage(String rawUrl) {
        try {
            android.net.Uri parsed = android.net.Uri.parse(rawUrl);
            if (parsed.getScheme() != null && parsed.getHost() != null) {
                int port = parsed.getPort();
                if (port > 0 && port != 80 && port != 443) {
                    return parsed.getScheme() + "://" + parsed.getHost() + ":" + port + "/";
                }
                return parsed.getScheme() + "://" + parsed.getHost() + "/";
            }
        } catch (Exception ignored) {
            // fallback to original URL
        }
        return rawUrl;
    }

    private void cleanupSilentWebView() {
        silentActive = false;
        if (silentPollRunnable != null) {
            mainHandler.removeCallbacks(silentPollRunnable);
            silentPollRunnable = null;
        }
        if (silentWebView != null) {
            try {
                ViewGroup parent = (ViewGroup) silentWebView.getParent();
                if (parent != null) {
                    parent.removeView(silentWebView);
                }
                silentWebView.stopLoading();
                silentWebView.destroy();
            } catch (Exception ignored) {
                // ignore cleanup failures
            }
            silentWebView = null;
        }
    }

    private void destroyHiddenWebView(final WebView wv) {
        if (wv == null) return;
        activeHiddenWebViews.remove(wv);
        try {
            ViewGroup parent = (ViewGroup) wv.getParent();
            if (parent != null) {
                parent.removeView(wv);
            }
            wv.stopLoading();
            wv.destroy();
        } catch (Exception ignored) {
            // ignore cleanup failures
        }
    }

    private static String normalizeCapturedStreamType(String rawUrl) {
        String low = rawUrl != null ? rawUrl.toLowerCase(Locale.ROOT) : "";
        if (low.contains(".mpd")) return "dash";
        if (low.contains(".mp4") && !low.contains(".m3u8")) return "mp4";
        return "hls";
    }

    private void seedMissingCookies(String targetUrl, String cookieHeader) {
        if (cookieHeader == null || cookieHeader.trim().isEmpty()) return;
        try {
            String origin = toOriginHomepage(targetUrl);
            CookieManager cm = CookieManager.getInstance();
            String existingRaw = cm.getCookie(origin);
            LinkedHashSet<String> existingNames = new LinkedHashSet<>();
            if (existingRaw != null && !existingRaw.isEmpty()) {
                for (String seg : existingRaw.split(";")) {
                    String trimmed = seg.trim();
                    int eq = trimmed.indexOf('=');
                    if (eq > 0) {
                        existingNames.add(trimmed.substring(0, eq).trim());
                    }
                }
            }
            boolean isHttps = origin.toLowerCase(Locale.ROOT).startsWith("https://");
            for (String seg : cookieHeader.split(";")) {
                String trimmed = seg.trim();
                int eq = trimmed.indexOf('=');
                if (eq <= 0) continue;
                String name = trimmed.substring(0, eq).trim();
                if (name.isEmpty() || existingNames.contains(name)) continue;
                cm.setCookie(origin, trimmed + "; Path=/" + (isHttps ? "; Secure" : ""));
            }
            cm.flush();
        } catch (Exception ignored) {
            // ignore malformed cookie seed
        }
    }

    static JSONObject probeStreamMetadata(
            String rawUrl,
            String streamType,
            String referer,
            String origin,
            String userAgent,
            String cookie,
            boolean useProxy
    ) {
        JSONObject result = new JSONObject();
        try {
            result.put("probeStatus", "unknown");
        } catch (Exception ignored) {
        }
        if (!isAllowedHttpUrl(rawUrl)) return result;
        String currentUrl = rawUrl;
        HttpURLConnection conn = null;
        InputStream in = null;
        boolean isHls = "hls".equalsIgnoreCase(streamType)
                || rawUrl.toLowerCase(Locale.ROOT).contains(".m3u8")
                || rawUrl.toLowerCase(Locale.ROOT).contains("/hls")
                || rawUrl.toLowerCase(Locale.ROOT).contains("/v/eyj");
        try {
            int redirects = 0;
            while (redirects <= 3) {
                conn = ProxyRouter.openConnection(new URL(currentUrl), useProxy);
                conn.setRequestMethod("GET");
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(1800);
                conn.setReadTimeout(2000);
                conn.setRequestProperty("Accept", "*/*");
                conn.setRequestProperty("Accept-Encoding", "identity");
                conn.setRequestProperty("Range", isHls ? "bytes=0-65535" : "bytes=0-0");
                if (userAgent != null && !userAgent.isEmpty()) conn.setRequestProperty("User-Agent", userAgent);
                if (referer != null && !referer.isEmpty()) conn.setRequestProperty("Referer", referer);
                if (origin != null && !origin.isEmpty()) conn.setRequestProperty("Origin", origin);
                if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM
                        || code == HttpURLConnection.HTTP_MOVED_TEMP
                        || code == HttpURLConnection.HTTP_SEE_OTHER
                        || code == 307 || code == 308) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    conn = null;
                    if (loc == null || loc.trim().isEmpty()) break;
                    currentUrl = new URL(new URL(currentUrl), loc.trim()).toString();
                    redirects++;
                    continue;
                }
                if (code < 200 || code >= 400) {
                    return result;
                }
                String ct = conn.getHeaderField("Content-Type");
                String lowCt = ct != null ? ct.toLowerCase(Locale.ROOT) : "";
                long totalBytes = -1L;
                String cr = conn.getHeaderField("Content-Range");
                if (cr != null) {
                    java.util.regex.Matcher m = CONTENT_RANGE_TOTAL_PATTERN.matcher(cr);
                    if (m.find()) {
                        try { totalBytes = Long.parseLong(m.group(1)); } catch (Exception ignored) {}
                    }
                }
                if (totalBytes <= 0L) {
                    String cl = conn.getHeaderField("Content-Length");
                    if (cl != null && !cl.trim().isEmpty()) {
                        try {
                            long parsed = Long.parseLong(cl.trim());
                            if (code != HttpURLConnection.HTTP_PARTIAL || parsed > 65536L) {
                                totalBytes = parsed;
                            }
                        } catch (Exception ignored) {}
                    }
                }
                if (totalBytes > 0L) {
                    result.put("contentLengthBytes", totalBytes);
                }

                // Reject fake HTML / image / JSON responses posing as video URLs
                if (!isHls && (lowCt.startsWith("text/html") || lowCt.startsWith("image/") || lowCt.startsWith("application/json"))) {
                    result.put("probeStatus", "tiny_ad_clip");
                    result.put("adSuspect", true);
                    return result;
                }

                if (isHls) {
                    in = new BufferedInputStream(conn.getInputStream());
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] buf = new byte[8192];
                    int n;
                    int totalRead = 0;
                    while (totalRead < 65536 && (n = in.read(buf, 0, Math.min(buf.length, 65536 - totalRead))) != -1) {
                        bos.write(buf, 0, n);
                        totalRead += n;
                    }
                    String body = bos.toString("UTF-8").replace("\uFEFF", "").trim();
                    if (body.startsWith("#EXTM3U")) {
                        if (body.contains("#EXT-X-STREAM-INF:")) {
                            result.put("probeStatus", "verified_real");
                            return result;
                        }
                        double sumSec = 0.0;
                        java.util.regex.Matcher em = EXTINF_DURATION_PATTERN.matcher(body);
                        while (em.find()) {
                            try { sumSec += Double.parseDouble(em.group(1)); } catch (Exception ignored) {}
                        }
                        if (sumSec > 0.0) {
                            result.put("durationSec", Math.round(sumSec * 10.0) / 10.0);
                            if (sumSec >= REAL_FEATURE_HLS_MIN_SEC) {
                                result.put("probeStatus", "verified_real");
                            } else if (sumSec < TINY_AD_HLS_MAX_SEC && body.contains("#EXT-X-ENDLIST")) {
                                result.put("probeStatus", "tiny_ad_clip");
                                result.put("adSuspect", true);
                            } else if (sumSec < REAL_FEATURE_HLS_MIN_SEC && body.contains("#EXT-X-ENDLIST")) {
                                result.put("probeStatus", "short_clip");
                            } else if (totalRead >= 65000 && sumSec >= 40.0) {
                                // First 64KB already holds >40s of segments => almost certainly a long feature playlist
                                result.put("probeStatus", "verified_real");
                            }
                        } else if (totalRead >= 16384 && !body.contains("#EXT-X-ENDLIST")) {
                            result.put("probeStatus", "verified_real");
                        }
                    } else if (lowCt.startsWith("text/html") || lowCt.startsWith("image/")) {
                        result.put("probeStatus", "tiny_ad_clip");
                        result.put("adSuspect", true);
                    }
                    return result;
                }

                // Direct MP4 / DASH size classification
                if (totalBytes >= REAL_FEATURE_MP4_MIN_BYTES) {
                    result.put("probeStatus", "verified_real");
                } else if (totalBytes > 0L && totalBytes < TINY_AD_MP4_MAX_BYTES) {
                    result.put("probeStatus", "tiny_ad_clip");
                    result.put("adSuspect", true);
                } else if (totalBytes >= TINY_AD_MP4_MAX_BYTES && totalBytes < REAL_FEATURE_MP4_MIN_BYTES) {
                    result.put("probeStatus", "short_clip");
                }
                return result;
            }
        } catch (Exception ignored) {
            // Keep probeStatus = "unknown" so anti-hotlink streams are never discarded
        } finally {
            try { if (in != null) in.close(); } catch (Exception ignored) {}
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
        return result;
    }

    static boolean isStreamVerifiedReal(JSONObject item) {
        if (item == null) return false;
        if (item.optBoolean("adSuspect", false)) return false;
        String ps = item.optString("probeStatus", "");
        if ("verified_real".equals(ps)) return true;
        if ("tiny_ad_clip".equals(ps)) return false;
        long bytes = item.optLong("contentLengthBytes", 0L);
        if (bytes >= REAL_FEATURE_MP4_MIN_BYTES) return true;
        double dur = item.optDouble("durationSec", 0.0);
        return dur >= REAL_FEATURE_HLS_MIN_SEC;
    }

    static boolean isStreamAdOrTinyClip(JSONObject item) {
        if (item == null) return false;
        if (item.optBoolean("adSuspect", false)) return true;
        String ps = item.optString("probeStatus", "");
        if ("tiny_ad_clip".equals(ps)) return true;
        long bytes = item.optLong("contentLengthBytes", 0L);
        if (bytes > 0L && bytes < TINY_AD_MP4_MAX_BYTES) return true;
        double dur = item.optDouble("durationSec", 0.0);
        return dur > 0.0 && dur < TINY_AD_HLS_MAX_SEC;
    }

    private static int streamCandidateRank(JSONObject item) {
        String u = item.optString("streamUrl", item.optString("url", "")).toLowerCase(Locale.ROOT);
        String t = item.optString("streamType", "").toLowerCase(Locale.ROOT);
        boolean isTxt = Pattern.compile("\\.txt(?:[?#]|$)").matcher(u).find();
        int base;
        if ("hls".equals(t) || u.contains(".m3u8") || u.contains("/hls") || u.contains("/v/eyj")) {
            base = 0;
        } else if ("dash".equals(t) || u.contains(".mpd")) {
            base = 1;
        } else if ("mp4".equals(t) || u.contains(".mp4")) {
            base = 2;
        } else {
            base = 3;
        }
        int tierPenalty;
        if (isStreamVerifiedReal(item)) {
            tierPenalty = -100;
        } else if (isStreamAdOrTinyClip(item)) {
            tierPenalty = 1000;
        } else if ("short_clip".equals(item.optString("probeStatus", ""))) {
            tierPenalty = 50;
        } else {
            tierPenalty = 0;
        }
        return tierPenalty + base + (isTxt ? 10 : 0);
    }

    @PluginMethod
    public void clearHostCookies(PluginCall call) {
        String url = call.getString("url", "");
        if (!isAllowedHttpUrl(url)) {
            call.reject("Only http/https URLs are allowed");
            return;
        }
        clearCookiesForHost(url);
        call.resolve();
    }

    @PluginMethod
    public void listExternalPlayers(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            JSObject empty = new JSObject();
            empty.put("players", new JSArray());
            call.resolve(empty);
            return;
        }
        PackageManager pm = activity.getPackageManager();
        String selfPkg = activity.getPackageName();
        Map<String, String> found = new LinkedHashMap<>();

        Intent queryIntent = new Intent(Intent.ACTION_VIEW);
        queryIntent.setDataAndType(Uri.parse("https://example.com/video.m3u8"), "video/*");
        List<ResolveInfo> resolved = pm.queryIntentActivities(queryIntent, PackageManager.MATCH_DEFAULT_ONLY);
        if (resolved == null || resolved.isEmpty()) {
            resolved = pm.queryIntentActivities(queryIntent, 0);
        }
        if (resolved != null) {
            for (ResolveInfo info : resolved) {
                if (info.activityInfo == null || info.activityInfo.packageName == null) continue;
                String pkg = info.activityInfo.packageName.trim();
                if (pkg.isEmpty() || pkg.equals(selfPkg) || found.containsKey(pkg)) continue;
                CharSequence cs = info.loadLabel(pm);
                String label = cs != null ? cs.toString().trim() : pkg;
                found.put(pkg, label.isEmpty() ? pkg : label);
            }
        }

        String[] knownPackages = new String[] {
                "com.lagradost.cloudstream3",
                "com.lagradost.cloudstream3.prerelease",
                "com.lagradost.cloudstream3.beta",
                "com.mxtech.videoplayer.ad",
                "com.mxtech.videoplayer.pro",
                "com.mxtech.videoplayer.beta",
                "org.videolan.vlc",
                "is.xyz.mpv",
                "com.brouken.player",
                "dev.anilbeesetti.nextplayer",
                "com.newin.nplayer.pro",
                "com.newin.nplayer.free",
                "com.maras.nplayer",
                "org.xbmc.kodi",
                "com.kmplayer",
                "com.video.player.videoplayer",
                "com.huawei.himovie",
                "com.miui.video",
                "com.coloros.video"
        };
        for (String pkg : knownPackages) {
            if (pkg.equals(selfPkg) || found.containsKey(pkg)) continue;
            try {
                ApplicationInfo appInfo = pm.getApplicationInfo(pkg, 0);
                CharSequence cs = pm.getApplicationLabel(appInfo);
                String label = cs != null ? cs.toString().trim() : pkg;
                found.put(pkg, label.isEmpty() ? pkg : label);
            } catch (PackageManager.NameNotFoundException ignored) {
                // player not installed
            }
        }

        JSArray list = new JSArray();
        for (Map.Entry<String, String> entry : found.entrySet()) {
            JSObject obj = new JSObject();
            obj.put("packageName", entry.getKey());
            obj.put("label", entry.getValue());
            list.put(obj);
        }
        JSObject ret = new JSObject();
        ret.put("players", list);
        call.resolve(ret);
    }

    @PluginMethod
    public void openExternalPlayer(PluginCall call) {
        String url = call.getString("url", "");
        if (!isAllowedHttpUrl(url)) {
            call.reject("Only http/https URLs are allowed");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("No active Android activity");
            return;
        }

        String trimmedUrl = url.trim();
        Uri streamUri = Uri.parse(trimmedUrl);
        String packageName = call.getString("packageName", "");
        if (packageName != null) packageName = packageName.trim();
        String title = call.getString("title", "");
        String referer = sanitizeHeaderValue(call.getString("referer", ""));
        String origin = sanitizeHeaderValue(call.getString("origin", ""));
        String userAgent = sanitizeHeaderValue(call.getString("userAgent", ""));

        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(streamUri, "video/*");
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (title != null && !title.trim().isEmpty()) {
            intent.putExtra("title", title.trim());
            intent.putExtra(Intent.EXTRA_TITLE, title.trim());
        }

        ArrayList<String> headers = new ArrayList<>();
        if (!referer.isEmpty()) {
            headers.add("Referer");
            headers.add(referer);
        }
        if (!origin.isEmpty()) {
            headers.add("Origin");
            headers.add(origin);
        }
        if (!userAgent.isEmpty()) {
            headers.add("User-Agent");
            headers.add(userAgent);
        }
        String[] headersArr = !headers.isEmpty() ? headers.toArray(new String[0]) : null;
        if (headersArr != null) {
            intent.putExtra("headers", headersArr);
        }

        boolean hasSpecificPkg = packageName != null
                && !packageName.isEmpty()
                && !"__system_chooser__".equals(packageName);

        JSObject ret = new JSObject();
        if (hasSpecificPkg) {
            // CloudStream exposes DownloadedPlayerActivity via ACTION_SEND (*/*) and content:// ACTION_VIEW
            if (packageName.startsWith("com.lagradost.cloudstream3")) {
                try {
                    Intent csSend = new Intent(Intent.ACTION_SEND);
                    csSend.setType("text/plain");
                    csSend.setPackage(packageName);
                    csSend.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    csSend.putExtra(Intent.EXTRA_TEXT, trimmedUrl);
                    csSend.putExtra(Intent.EXTRA_STREAM, streamUri);
                    if (title != null && !title.trim().isEmpty()) {
                        csSend.putExtra("title", title.trim());
                        csSend.putExtra(Intent.EXTRA_SUBJECT, title.trim());
                        csSend.putExtra(Intent.EXTRA_TITLE, title.trim());
                    }
                    if (headersArr != null) {
                        csSend.putExtra("headers", headersArr);
                    }
                    activity.startActivity(csSend);
                    ret.put("launched", true);
                    ret.put("packageName", packageName);
                    ret.put("usedChooser", false);
                    call.resolve(ret);
                    return;
                } catch (Exception ignoredCloudStreamSend) {
                    try {
                        Intent csDirect = new Intent(Intent.ACTION_VIEW);
                        csDirect.setClassName(packageName, "com.lagradost.cloudstream3.ui.player.DownloadedPlayerActivity");
                        csDirect.setDataAndType(streamUri, "video/*");
                        csDirect.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        if (title != null && !title.trim().isEmpty()) {
                            csDirect.putExtra("title", title.trim());
                            csDirect.putExtra(Intent.EXTRA_TITLE, title.trim());
                        }
                        if (headersArr != null) {
                            csDirect.putExtra("headers", headersArr);
                        }
                        activity.startActivity(csDirect);
                        ret.put("launched", true);
                        ret.put("packageName", packageName);
                        ret.put("usedChooser", false);
                        call.resolve(ret);
                        return;
                    } catch (Exception ignoredCloudStreamDirect) {
                        // continue to standard ACTION_VIEW fallback
                    }
                }
            }

            try {
                intent.setPackage(packageName);
                activity.startActivity(intent);
                ret.put("launched", true);
                ret.put("packageName", packageName);
                ret.put("usedChooser", false);
                call.resolve(ret);
                return;
            } catch (ActivityNotFoundException ignored) {
                intent.setPackage(null);
            } catch (Exception ex) {
                intent.setPackage(null);
            }
        }

        try {
            Intent chooser = Intent.createChooser(intent, "选择第三方播放器");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(chooser);
            ret.put("launched", true);
            ret.put("packageName", "__system_chooser__");
            ret.put("usedChooser", true);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("无法调起第三方播放器: " + ex.getMessage());
        }
    }

    @PluginMethod
    public void open(PluginCall call) {
        String url = call.getString("url", "https://example.com");
        if (!isAllowedHttpUrl(url)) {
            call.reject("Only http/https URLs are allowed");
            return;
        }
        String ua = call.getString("ua", "mobile");
        boolean forceFresh = call.getBoolean("forceFresh", false);
        boolean autoCloseOnPass = call.getBoolean("autoCloseOnPass", false);
        boolean autoCaptureHtml = call.getBoolean("autoCaptureHtml", false);
        boolean verifyOnly = call.getBoolean("verifyOnly", false);
        boolean autoCloseOnStream = call.getBoolean("autoCloseOnStream", false);
        boolean useProxy = call.getBoolean("useProxy", true);
        ProxyRouter.ensureWebViewPolicyForUrl(getContext(), url, useProxy);

        Intent intent = new Intent(getContext(), InAppBrowserActivity.class);
        intent.putExtra(InAppBrowserActivity.EXTRA_URL, url);
        intent.putExtra(InAppBrowserActivity.EXTRA_UA, ua);
        intent.putExtra(InAppBrowserActivity.EXTRA_FORCE_FRESH, forceFresh);
        intent.putExtra(InAppBrowserActivity.EXTRA_AUTO_CLOSE_ON_PASS, autoCloseOnPass);
        intent.putExtra(InAppBrowserActivity.EXTRA_AUTO_CAPTURE_HTML, autoCaptureHtml);
        intent.putExtra(InAppBrowserActivity.EXTRA_VERIFY_ONLY, verifyOnly);
        intent.putExtra(InAppBrowserActivity.EXTRA_AUTO_CLOSE_ON_STREAM, autoCloseOnStream);
        startActivityForResult(call, intent, "handleBrowserResult");
    }

    /**
     * Attempts to clear an anti-bot JS challenge silently in a hidden 1x1 WebView first.
     * Escalates to InAppBrowserActivity (with auto-close on pass) only if interactive
     * verification is detected or the silent timeout expires.
     */
    @SuppressLint("SetJavaScriptEnabled")
    @PluginMethod
    public void solveChallenge(final PluginCall call) {
        final String rawTargetUrl = call.getString("url", "");
        if (!isAllowedHttpUrl(rawTargetUrl)) {
            call.reject("Only http/https URLs are allowed");
            return;
        }
        // Always solve against the site's root homepage by default so Turnstile never loops on API/deep search URLs
        final String targetUrl = call.getBoolean("useExactUrl", false)
                ? rawTargetUrl
                : toOriginHomepage(rawTargetUrl);
        final String uaMode = call.getString("ua", "mobile");
        final boolean forceFresh = call.getBoolean("forceFresh", false);
        final boolean silentOnly = call.getBoolean("silentOnly", false);
        final int requestedMinDwell = call.getInt("minDwellMs", 0);
        final int minDwellMs = Math.max(0, Math.min(6000, requestedMinDwell));
        final int requestedTimeout = call.getInt("timeoutMs", 14000);
        final int silentTimeoutMs = Math.max(5000, Math.min(25000, requestedTimeout));
        final String chosenUa = "desktop".equalsIgnoreCase(uaMode) ? DESKTOP_UA : MOBILE_UA;
        final boolean useProxy = call.getBoolean("useProxy", true);
        ProxyRouter.ensureWebViewPolicyForUrl(getContext(), targetUrl, useProxy);

        final Activity activity = getActivity();
        if (activity == null || activity.isFinishing()) {
            JSObject ret = new JSObject();
            ret.put("solved", false);
            ret.put("reason", "activity_unavailable");
            call.resolve(ret);
            return;
        }

        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                cleanupSilentWebView();
                silentActive = true;

                final long startedAt = System.currentTimeMillis();
                final int[] stablePassCount = new int[]{0};
                final WebView wv = new WebView(activity);
                silentWebView = wv;

                WebSettings settings = wv.getSettings();
                settings.setJavaScriptEnabled(true);
                settings.setDomStorageEnabled(true);
                settings.setDatabaseEnabled(true);
                settings.setAllowFileAccess(false);
                settings.setAllowContentAccess(false);
                settings.setJavaScriptCanOpenWindowsAutomatically(false);
                settings.setUserAgentString(chosenUa);

                CookieManager.getInstance().setAcceptCookie(true);
                CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);

                wv.setAlpha(0f);
                wv.setVisibility(View.INVISIBLE);
                ViewGroup root = activity.findViewById(android.R.id.content);
                if (root != null) {
                    root.addView(wv, new FrameLayout.LayoutParams(1, 1));
                }

                wv.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                        String scheme = request.getUrl() != null ? request.getUrl().getScheme() : null;
                        return !("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme));
                    }

                    @Override
                    public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                        handler.cancel();
                    }
                });

                if (forceFresh) {
                    clearCookiesForHost(targetUrl);
                }

                wv.loadUrl(targetUrl);

                silentPollRunnable = new Runnable() {
                    @Override
                    public void run() {
                        if (!silentActive || silentWebView == null || activity.isFinishing()) {
                            return;
                        }
                        final long elapsed = System.currentTimeMillis() - startedAt;
                        final String currentUrl = wv.getUrl() != null ? wv.getUrl() : targetUrl;

                        wv.evaluateJavascript(
                                "(function(){var h=document.documentElement?document.documentElement.outerHTML:'';"
                                        + "var clean=h.replace(/data:image\\/[^\"'\\s>]+/gi,'data:img');"
                                        + "var cf=Boolean(window._cf_chl_opt||document.querySelector('script[src*=\"/cdn-cgi/challenge-platform/\"],iframe[src*=\"challenges.cloudflare.com\"],#challenge-error-text,#challenge-running,.cf-turnstile'));"
                                        + "var icf=Boolean(document.querySelector('iframe[src*=\"challenges.cloudflare.com\"],.cf-turnstile,input[name=\"cf-turnstile-response\"]'));"
                                        + "return JSON.stringify({t:document.title||'',l:h.length,s:clean.slice(0,8000),cf:cf,icf:icf});})()",
                                new ValueCallback<String>() {
                                    @Override
                                    public void onReceiveValue(String value) {
                                        if (!silentActive || silentWebView == null) return;

                                        boolean looksPassed = false;
                                        boolean interactive = false;
                                        try {
                                            if (value != null && !"null".equals(value)) {
                                                Object parsed = new JSONTokener(value).nextValue();
                                                String jsonStr = parsed instanceof String ? (String) parsed : value;
                                                JSONObject obj = new JSONObject(jsonStr);
                                                String t = obj.optString("t", "");
                                                int len = obj.optInt("l", 0);
                                                String snippet = obj.optString("s", "");
                                                boolean domCf = obj.optBoolean("cf", false);
                                                boolean domIcf = obj.optBoolean("icf", false);
                                                boolean isChal = domCf || looksLikeChallengePage(t, snippet);
                                                if (len > 300 && !isChal) {
                                                    looksPassed = true;
                                                } else if (elapsed > 2800 && (domIcf || looksLikeInteractiveChallenge(snippet))) {
                                                    interactive = true;
                                                }
                                            }
                                        } catch (Exception ignored) {
                                            // keep polling
                                        }

                                        if (looksPassed) {
                                            stablePassCount[0] += 1;
                                            String cookies = readCookiesForUrl(currentUrl);
                                            if (cookies.isEmpty()) {
                                                cookies = readCookiesForUrl(targetUrl);
                                            }
                                            // Wait for minDwellMs (so anti-adblock JS beacons finish) AND cf_clearance or 2 consecutive passing polls
                                            boolean dwellReady = elapsed >= minDwellMs;
                                            boolean cookieReady = silentOnly
                                                    ? stablePassCount[0] >= 2
                                                    : (cookies.contains("cf_clearance=") || stablePassCount[0] >= 2);
                                            if (dwellReady && cookieReady) {
                                                cleanupSilentWebView();
                                                JSObject ret = new JSObject();
                                                ret.put("solved", true);
                                                ret.put("url", currentUrl);
                                                ret.put("cookies", cookies);
                                                ret.put("userAgent", chosenUa);
                                                ret.put("mode", "silent");
                                                call.resolve(ret);
                                                return;
                                            }
                                        } else {
                                            stablePassCount[0] = 0;
                                        }

                                        if (interactive || elapsed >= silentTimeoutMs) {
                                            cleanupSilentWebView();
                                            if (silentOnly) {
                                                JSObject ret = new JSObject();
                                                ret.put("solved", false);
                                                ret.put("mode", "silent");
                                                ret.put("reason", interactive ? "interactive_required" : "silent_timeout");
                                                call.resolve(ret);
                                                return;
                                            }
                                            Intent intent = new Intent(getContext(), InAppBrowserActivity.class);
                                            intent.putExtra(InAppBrowserActivity.EXTRA_URL, targetUrl);
                                            intent.putExtra(InAppBrowserActivity.EXTRA_UA, uaMode);
                                            intent.putExtra(InAppBrowserActivity.EXTRA_AUTO_CLOSE_ON_PASS, true);
                                            intent.putExtra(InAppBrowserActivity.EXTRA_VERIFY_ONLY, true);
                                            startActivityForResult(call, intent, "handleSolveChallengeResult");
                                            return;
                                        }

                                        if (silentPollRunnable != null) {
                                            mainHandler.postDelayed(silentPollRunnable, 800L);
                                        }
                                    }
                                }
                        );
                    }
                };
                mainHandler.postDelayed(silentPollRunnable, 1200L);
            }
        });
    }

    @ActivityCallback
    private void handleSolveChallengeResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        JSObject ret = new JSObject();
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            ret.put("solved", false);
            ret.put("mode", "cancelled");
            call.resolve(ret);
            return;
        }

        Intent data = result.getData();
        String filePath = data.getStringExtra(InAppBrowserActivity.RESULT_FILE_PATH);
        if (filePath != null && !filePath.isEmpty()) {
            try {
                //noinspection ResultOfMethodCallIgnored
                new File(filePath).delete();
            } catch (Exception ignored) {
                // ignore
            }
        }
        String url = data.getStringExtra(InAppBrowserActivity.RESULT_URL);
        String cookies = data.getStringExtra(InAppBrowserActivity.RESULT_COOKIES);
        String userAgent = data.getStringExtra(InAppBrowserActivity.RESULT_USER_AGENT);

        ret.put("solved", true);
        ret.put("url", url != null ? url : "");
        ret.put("cookies", cookies != null ? cookies : "");
        ret.put("userAgent", userAgent != null ? userAgent : "");
        ret.put("mode", "interactive");
        call.resolve(ret);
    }

    @ActivityCallback
    private void handleBrowserResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.resolve(new JSObject());
            return;
        }

        Intent data = result.getData();
        String url = data.getStringExtra(InAppBrowserActivity.RESULT_URL);
        String title = data.getStringExtra(InAppBrowserActivity.RESULT_TITLE);
        String filePath = data.getStringExtra(InAppBrowserActivity.RESULT_FILE_PATH);
        String action = data.getStringExtra(InAppBrowserActivity.RESULT_ACTION);
        String cookies = data.getStringExtra(InAppBrowserActivity.RESULT_COOKIES);
        String userAgent = data.getStringExtra(InAppBrowserActivity.RESULT_USER_AGENT);
        String streamsJson = data.getStringExtra(InAppBrowserActivity.RESULT_STREAMS_JSON);

        String html = "";
        if (filePath != null && !filePath.isEmpty()) {
            File file = new File(filePath);
            if (file.exists()) {
                try {
                    FileInputStream fis = new FileInputStream(file);
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    try {
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = fis.read(buf)) != -1) {
                            bos.write(buf, 0, n);
                        }
                        html = new String(bos.toByteArray(), StandardCharsets.UTF_8);
                    } finally {
                        fis.close();
                    }
                } catch (Exception ignored) {
                    html = "";
                } finally {
                    //noinspection ResultOfMethodCallIgnored
                    file.delete();
                }
            }
        }

        JSObject ret = new JSObject();
        ret.put("url", url != null ? url : "");
        ret.put("title", title != null ? title : "");
        ret.put("html", html);
        ret.put("action", action != null ? action : "extract");
        if (cookies != null && !cookies.isEmpty()) {
            ret.put("cookies", cookies);
        }
        if (userAgent != null && !userAgent.isEmpty()) {
            ret.put("userAgent", userAgent);
        }
        if (streamsJson != null && !streamsJson.isEmpty()) {
            try {
                ret.put("capturedStreams", new JSArray(streamsJson));
            } catch (Exception ignored) {
                ret.put("capturedStreams", new JSArray());
            }
        }
        call.resolve(ret);
    }

    /**
     * Loads a URL inside a hidden 1x1 Chromium WebView using full Blink TLS and existing
     * WebView cookies, returning rendered document.documentElement.outerHTML.
     */
    @SuppressLint("SetJavaScriptEnabled")
    @PluginMethod
    public void fetchPageHtml(final PluginCall call) {
        final String targetUrl = call.getString("url", "");
        if (!isAllowedHttpUrl(targetUrl)) {
            call.reject("Only http/https URLs are allowed");
            return;
        }
        final String uaMode = call.getString("ua", "mobile");
        final String chosenUa = "desktop".equalsIgnoreCase(uaMode) ? DESKTOP_UA : MOBILE_UA;
        final String cookieHeader = call.getString("cookie", "");
        final String referer = sanitizeHeaderValue(call.getString("referer", ""));
        final int requestedTimeout = call.getInt("timeoutMs", 12000);
        final int timeoutMs = Math.max(4000, Math.min(22000, requestedTimeout));
        final boolean useProxy = call.getBoolean("useProxy", true);
        ProxyRouter.ensureWebViewPolicyForUrl(getContext(), targetUrl, useProxy);

        final Activity activity = getActivity();
        if (activity == null || activity.isFinishing()) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("url", targetUrl);
            ret.put("status", 0);
            ret.put("html", "");
            ret.put("error", "activity_unavailable");
            call.resolve(ret);
            return;
        }

        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                final AtomicBoolean settled = new AtomicBoolean(false);
                final Runnable[] pollHolder = new Runnable[1];
                final Runnable[] timeoutHolder = new Runnable[1];
                final long startedAt = System.currentTimeMillis();

                final WebView wv = new WebView(activity);
                activeHiddenWebViews.add(wv);

                WebSettings settings = wv.getSettings();
                settings.setJavaScriptEnabled(true);
                settings.setDomStorageEnabled(true);
                settings.setDatabaseEnabled(true);
                settings.setAllowFileAccess(false);
                settings.setAllowContentAccess(false);
                settings.setJavaScriptCanOpenWindowsAutomatically(false);
                settings.setBlockNetworkImage(true);
                settings.setUserAgentString(chosenUa);

                CookieManager.getInstance().setAcceptCookie(true);
                CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);
                seedMissingCookies(targetUrl, cookieHeader);

                wv.setAlpha(0f);
                wv.setVisibility(View.INVISIBLE);
                ViewGroup root = activity.findViewById(android.R.id.content);
                if (root != null) {
                    root.addView(wv, new FrameLayout.LayoutParams(1, 1));
                }

                wv.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                        String u = request.getUrl() != null ? request.getUrl().toString() : "";
                        return !isAllowedHttpUrl(u);
                    }

                    @Override
                    public void onPageFinished(WebView view, String url) {
                        super.onPageFinished(view, url);
                        if (!settled.get() && pollHolder[0] != null) {
                            mainHandler.removeCallbacks(pollHolder[0]);
                            mainHandler.postDelayed(pollHolder[0], 120L);
                        }
                    }

                    @Override
                    public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                        handler.cancel();
                    }
                });

                if (!referer.isEmpty() && isAllowedHttpUrl(referer)) {
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Referer", referer);
                    wv.loadUrl(targetUrl, headers);
                } else {
                    wv.loadUrl(targetUrl);
                }

                final ValueCallback<String> fullHtmlReader = new ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String rawHtmlVal) {
                        String html = "";
                        try {
                            if (rawHtmlVal != null && !"null".equals(rawHtmlVal)) {
                                Object parsed = new JSONTokener(rawHtmlVal).nextValue();
                                html = parsed instanceof String ? (String) parsed : rawHtmlVal;
                            }
                        } catch (Exception ignored) {
                            html = rawHtmlVal != null && !"null".equals(rawHtmlVal) ? rawHtmlVal : "";
                        }
                        if (!settled.compareAndSet(false, true)) return;
                        if (pollHolder[0] != null) mainHandler.removeCallbacks(pollHolder[0]);
                        if (timeoutHolder[0] != null) mainHandler.removeCallbacks(timeoutHolder[0]);
                        String finalUrl = wv.getUrl() != null ? wv.getUrl() : targetUrl;
                        String cookies = readCookiesForUrl(finalUrl);
                        if (cookies.isEmpty()) cookies = readCookiesForUrl(targetUrl);
                        destroyHiddenWebView(wv);
                        JSObject ret = new JSObject();
                        ret.put("ok", html.length() > 80);
                        ret.put("url", finalUrl);
                        ret.put("status", html.length() > 80 ? 200 : 500);
                        ret.put("html", html);
                        ret.put("cookies", cookies);
                        ret.put("userAgent", chosenUa);
                        ret.put("interactiveChallenge", false);
                        if (html.length() <= 80) {
                            ret.put("error", "empty_dom");
                        }
                        call.resolve(ret);
                    }
                };

                pollHolder[0] = new Runnable() {
                    @Override
                    public void run() {
                        if (settled.get() || activity.isFinishing()) {
                            return;
                        }
                        final long elapsed = System.currentTimeMillis() - startedAt;
                        final String currentUrl = wv.getUrl() != null ? wv.getUrl() : targetUrl;
                        wv.evaluateJavascript(
                                "(function(){"
                                        + "try{"
                                        + "if(!window.__sfGateClicked){"
                                        + "  var btns=document.querySelectorAll('button,a.btn,a.button,[role=\"button\"],input[type=\"button\"],input[type=\"submit\"]');"
                                        + "  for(var i=0;i<btns.length&&i<30;i++){"
                                        + "    var el=btns[i];var txt=((el.innerText||el.value||'')+' '+(el.className||'')+' '+(el.id||'')).toLowerCase();"
                                        + "    var href=(el.getAttribute&&el.getAttribute('href'))||'';"
                                        + "    if((!href||href==='#'||href.indexOf('javascript:')===0)&&/(18\\+|over\\s*18|i\\s*am\\s*18|enter\\s*site|agree|accept\\s*all|confirm\\s*age|已满\\s*18|继续访问|同意并进入)/.test(txt)&&!/(leave|exit|cancel|decline|reject|离开|退出)/.test(txt)){"
                                        + "      window.__sfGateClicked=true;try{el.click();}catch(e){}break;"
                                        + "    }"
                                        + "  }"
                                        + "}"
                                        + "}catch(e){}"
                                        + "var h=document.documentElement?document.documentElement.outerHTML:'';"
                                        + "var clean=h.replace(/data:image\\/[^\"'\\s>]+/gi,'data:img');"
                                        + "var cf=Boolean(window._cf_chl_opt||document.querySelector('script[src*=\"/cdn-cgi/challenge-platform/\"],iframe[src*=\"challenges.cloudflare.com\"],#challenge-error-text,#challenge-running,.cf-turnstile'));"
                                        + "var icf=Boolean(document.querySelector('iframe[src*=\"challenges.cloudflare.com\"],.cf-turnstile,input[name=\"cf-turnstile-response\"]'));"
                                        + "return JSON.stringify({t:document.title||'',l:h.length,s:clean.slice(0,8000),rs:document.readyState||'',cf:cf,icf:icf});})()",
                                new ValueCallback<String>() {
                                    @Override
                                    public void onReceiveValue(String value) {
                                        if (settled.get()) return;
                                        boolean looksPassed = false;
                                        boolean interactive = false;
                                        try {
                                            if (value != null && !"null".equals(value)) {
                                                Object parsed = new JSONTokener(value).nextValue();
                                                String jsonStr = parsed instanceof String ? (String) parsed : value;
                                                JSONObject obj = new JSONObject(jsonStr);
                                                String t = obj.optString("t", "");
                                                int len = obj.optInt("l", 0);
                                                String snippet = obj.optString("s", "");
                                                String rs = obj.optString("rs", "");
                                                boolean domCf = obj.optBoolean("cf", false);
                                                boolean domIcf = obj.optBoolean("icf", false);
                                                boolean isChal = domCf || looksLikeChallengePage(t, snippet);
                                                if (len > 350 && !isChal && ("complete".equals(rs) || "interactive".equals(rs) || elapsed > 900)) {
                                                    looksPassed = true;
                                                } else if (elapsed > 1800 && (domIcf || looksLikeInteractiveChallenge(snippet))) {
                                                    interactive = true;
                                                }
                                            }
                                        } catch (Exception ignored) {
                                            // keep polling
                                        }

                                        if (looksPassed) {
                                            wv.evaluateJavascript(
                                                    "(function(){return document.documentElement?document.documentElement.outerHTML:'';})()",
                                                    fullHtmlReader
                                            );
                                            return;
                                        }

                                        if (interactive) {
                                            if (!settled.compareAndSet(false, true)) return;
                                            if (pollHolder[0] != null) mainHandler.removeCallbacks(pollHolder[0]);
                                            if (timeoutHolder[0] != null) mainHandler.removeCallbacks(timeoutHolder[0]);
                                            String cookies = readCookiesForUrl(currentUrl);
                                            destroyHiddenWebView(wv);
                                            JSObject ret = new JSObject();
                                            ret.put("ok", false);
                                            ret.put("url", currentUrl);
                                            ret.put("status", 403);
                                            ret.put("html", "");
                                            ret.put("cookies", cookies);
                                            ret.put("userAgent", chosenUa);
                                            ret.put("interactiveChallenge", true);
                                            ret.put("error", "interactive_challenge");
                                            call.resolve(ret);
                                            return;
                                        }

                                        if (pollHolder[0] != null && !settled.get()) {
                                            mainHandler.postDelayed(pollHolder[0], 260L);
                                        }
                                    }
                                }
                        );
                    }
                };

                timeoutHolder[0] = new Runnable() {
                    @Override
                    public void run() {
                        if (settled.get()) return;
                        if (pollHolder[0] != null) mainHandler.removeCallbacks(pollHolder[0]);
                        final String currentUrl = wv.getUrl() != null ? wv.getUrl() : targetUrl;
                        wv.evaluateJavascript(
                                "(function(){var h=document.documentElement?document.documentElement.outerHTML:'';"
                                        + "var clean=h.replace(/data:image\\/[^\"'\\s>]+/gi,'data:img');"
                                        + "var cf=Boolean(window._cf_chl_opt||document.querySelector('script[src*=\"/cdn-cgi/challenge-platform/\"],iframe[src*=\"challenges.cloudflare.com\"],#challenge-error-text,#challenge-running,.cf-turnstile'));"
                                        + "var icf=Boolean(document.querySelector('iframe[src*=\"challenges.cloudflare.com\"],.cf-turnstile,input[name=\"cf-turnstile-response\"]'));"
                                        + "return JSON.stringify({t:document.title||'',h:h,s:clean.slice(0,8000),cf:cf,icf:icf});})()",
                                new ValueCallback<String>() {
                                    @Override
                                    public void onReceiveValue(String value) {
                                        if (!settled.compareAndSet(false, true)) return;
                                        String html = "";
                                        String t = "";
                                        String cleanSnippet = "";
                                        boolean domCf = false;
                                        boolean domIcf = false;
                                        try {
                                            if (value != null && !"null".equals(value)) {
                                                Object parsed = new JSONTokener(value).nextValue();
                                                String jsonStr = parsed instanceof String ? (String) parsed : value;
                                                JSONObject obj = new JSONObject(jsonStr);
                                                t = obj.optString("t", "");
                                                html = obj.optString("h", "");
                                                cleanSnippet = obj.optString("s", "");
                                                domCf = obj.optBoolean("cf", false);
                                                domIcf = obj.optBoolean("icf", false);
                                            }
                                        } catch (Exception ignored) {
                                            // ignore
                                        }
                                        if (cleanSnippet.isEmpty() && !html.isEmpty()) {
                                            cleanSnippet = html.replaceAll("data:image/[^\"'\\s>]+", "data:img");
                                            cleanSnippet = cleanSnippet.substring(0, Math.min(cleanSnippet.length(), 8000));
                                        }
                                        String cookies = readCookiesForUrl(currentUrl);
                                        if (cookies.isEmpty()) cookies = readCookiesForUrl(targetUrl);
                                        destroyHiddenWebView(wv);
                                        boolean isChal = domCf || looksLikeChallengePage(t, cleanSnippet);
                                        boolean ok = html.length() > 350 && !isChal;
                                        JSObject ret = new JSObject();
                                        ret.put("ok", ok);
                                        ret.put("url", currentUrl);
                                        ret.put("status", ok ? 200 : 408);
                                        ret.put("html", ok ? html : "");
                                        ret.put("cookies", cookies);
                                        ret.put("userAgent", chosenUa);
                                        ret.put("interactiveChallenge", domIcf || looksLikeInteractiveChallenge(cleanSnippet));
                                        if (!ok) {
                                            ret.put("error", isChal ? "challenge_timeout" : "timeout");
                                        }
                                        call.resolve(ret);
                                    }
                                }
                        );
                    }
                };

                mainHandler.postDelayed(pollHolder[0], 300L);
                mainHandler.postDelayed(timeoutHolder[0], timeoutMs);
            }
        });
    }

    private static String extractRegistrableDomainForSniff(String urlOrHost) {
        if (urlOrHost == null || urlOrHost.trim().isEmpty()) return "";
        String host = urlOrHost.trim().toLowerCase(Locale.ROOT);
        try {
            if (host.startsWith("http://") || host.startsWith("https://")) {
                Uri u = Uri.parse(host);
                host = u.getHost() != null ? u.getHost().toLowerCase(Locale.ROOT) : "";
            }
        } catch (Exception ignored) {
            return "";
        }
        if (host.startsWith("www.")) host = host.substring(4);
        String[] parts = host.split("\\.");
        if (parts.length <= 2) return host;
        String lastTwo = parts[parts.length - 2] + "." + parts[parts.length - 1];
        if (parts.length >= 3 && (lastTwo.equals("co.uk") || lastTwo.equals("com.cn") || lastTwo.equals("co.jp") || lastTwo.equals("com.tw") || lastTwo.equals("com.hk"))) {
            return parts[parts.length - 3] + "." + lastTwo;
        }
        return lastTwo;
    }

    private static boolean isSameRootDomainForSniff(String aUrl, String bUrl) {
        String a = extractRegistrableDomainForSniff(aUrl);
        String b = extractRegistrableDomainForSniff(bUrl);
        return !a.isEmpty() && a.equals(b);
    }

    private static boolean isSafeChallengeHostForSniff(String rawUrl) {
        try {
            Uri u = Uri.parse(rawUrl);
            String h = u.getHost() != null ? u.getHost().toLowerCase(Locale.ROOT) : "";
            return h.contains("cloudflare.com")
                    || h.contains("challenges.cloudflare")
                    || h.contains("hcaptcha.com")
                    || h.contains("recaptcha.net")
                    || h.endsWith("gstatic.com")
                    || h.contains("ddos-guard.net");
        } catch (Exception ignored) {
            return false;
        }
    }

    static void savePlayerGestureHint(Context ctx, String pageUrl, JSONObject hint) {
        if (ctx == null || hint == null) return;
        String domain = extractRegistrableDomainForSniff(pageUrl);
        if (domain.isEmpty()) return;
        try {
            double nx = hint.optDouble("nx", -1.0);
            double ny = hint.optDouble("ny", -1.0);
            if (!(nx >= 0.01 && nx <= 0.99 && ny >= 0.01 && ny <= 0.99)) return;
            JSONObject safe = new JSONObject();
            String kind = hint.optString("kind", "viewport");
            safe.put("kind", kind);
            safe.put("nx", Math.round(nx * 10000.0) / 10000.0);
            safe.put("ny", Math.round(ny * 10000.0) / 10000.0);
            double relX = hint.optDouble("relX", -1.0);
            double relY = hint.optDouble("relY", -1.0);
            if (relX >= 0.0 && relX <= 1.0 && relY >= 0.0 && relY <= 1.0) {
                safe.put("relX", Math.round(relX * 10000.0) / 10000.0);
                safe.put("relY", Math.round(relY * 10000.0) / 10000.0);
            }
            if ("iframe".equals(kind)) {
                int idx = hint.optInt("iframeIdx", -1);
                if (idx >= 0 && idx < 20) safe.put("iframeIdx", idx);
                String srcHost = hint.optString("srcHost", "").trim().toLowerCase(Locale.ROOT);
                if (!srcHost.isEmpty() && srcHost.length() <= 120) safe.put("srcHost", srcHost);
            } else if ("selector".equals(kind)) {
                String sel = hint.optString("selector", "").trim();
                if (!sel.isEmpty() && sel.length() <= 180) safe.put("selector", sel);
            }
            safe.put("updatedAt", System.currentTimeMillis());

            SharedPreferences prefs = ctx.getApplicationContext()
                    .getSharedPreferences(GESTURE_PREFS_NAME, Context.MODE_PRIVATE);
            SharedPreferences.Editor editor = prefs.edit();
            Map<String, ?> all = prefs.getAll();
            if (all != null && all.size() >= MAX_SAVED_GESTURE_HOSTS && !prefs.contains(domain)) {
                String oldestKey = null;
                long oldestTs = Long.MAX_VALUE;
                for (Map.Entry<String, ?> entry : all.entrySet()) {
                    try {
                        Object v = entry.getValue();
                        if (v instanceof String) {
                            JSONObject o = new JSONObject((String) v);
                            long ts = o.optLong("updatedAt", 0L);
                            if (ts < oldestTs) {
                                oldestTs = ts;
                                oldestKey = entry.getKey();
                            }
                        }
                    } catch (Exception ignored) {
                        oldestKey = entry.getKey();
                        break;
                    }
                }
                if (oldestKey != null) editor.remove(oldestKey);
            }
            editor.putString(domain, safe.toString()).apply();
        } catch (Exception ignored) {
            // ignore gesture save errors
        }
    }

    static JSONObject loadPlayerGestureHint(Context ctx, String pageUrl) {
        if (ctx == null) return null;
        String domain = extractRegistrableDomainForSniff(pageUrl);
        if (domain.isEmpty()) return null;
        try {
            SharedPreferences prefs = ctx.getApplicationContext()
                    .getSharedPreferences(GESTURE_PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(domain, null);
            if (raw == null || raw.isEmpty()) return null;
            return new JSONObject(raw);
        } catch (Exception ignored) {
            return null;
        }
    }

    private void dispatchRealTap(
            final WebView wv,
            final float tapX,
            final float tapY,
            final AtomicBoolean settled,
            final boolean[] tapInFlightRef
    ) {
        if (wv == null || settled.get() || tapInFlightRef[0]) return;
        tapInFlightRef[0] = true;
        final long downTime = SystemClock.uptimeMillis();
        try {
            MotionEvent down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, tapX, tapY, 0);
            down.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            wv.dispatchTouchEvent(down);
            down.recycle();
        } catch (Exception ignored) {
            tapInFlightRef[0] = false;
            return;
        }
        mainHandler.postDelayed(new Runnable() {
            @Override
            public void run() {
                try {
                    if (!settled.get()) {
                        long upTime = SystemClock.uptimeMillis();
                        if (upTime <= downTime) upTime = downTime + 1L;
                        MotionEvent up = MotionEvent.obtain(downTime, upTime, MotionEvent.ACTION_UP, tapX, tapY, 0);
                        up.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                        wv.dispatchTouchEvent(up);
                        up.recycle();
                    }
                } catch (Exception ignored) {
                    // ignore synthetic touch up errors
                } finally {
                    tapInFlightRef[0] = false;
                }
            }
        }, 65L);
    }

    /**
     * Loads a detail/player page inside a hidden Chromium WebView, intercepts network stream
     * requests (.m3u8/.mp4/.mpd/hls), neutralizes popunders/transparent ad overlays, mutes
     * media, triggers autoplay, and returns captured stream candidates compatible with BrowserSniffResult.
     */
    @SuppressLint("SetJavaScriptEnabled")
    @PluginMethod
    public void sniffPlayback(final PluginCall call) {
        final String targetUrl = call.getString("url", "");
        if (!isAllowedHttpUrl(targetUrl)) {
            call.reject("Only http/https URLs are allowed");
            return;
        }
        final String uaMode = call.getString("ua", "mobile");
        final String chosenUa = "desktop".equalsIgnoreCase(uaMode) ? DESKTOP_UA : MOBILE_UA;
        final String cookieHeader = call.getString("cookie", "");
        final String referer = sanitizeHeaderValue(call.getString("referer", ""));
        final int requestedTimeout = call.getInt("timeoutMs", 12500);
        final int timeoutMs = Math.max(5000, Math.min(20000, requestedTimeout));
        final boolean useProxy = call.getBoolean("useProxy", true);
        ProxyRouter.ensureWebViewPolicyForUrl(getContext(), targetUrl, useProxy);

        final Activity activity = getActivity();
        if (activity == null || activity.isFinishing()) {
            JSObject ret = new JSObject();
            ret.put("used", false);
            ret.put("available", false);
            ret.put("error", "activity_unavailable");
            ret.put("capturedApis", new JSArray());
            ret.put("streams", new JSArray());
            ret.put("logs", new JSArray());
            call.resolve(ret);
            return;
        }

        final JSONObject savedGestureHint = loadPlayerGestureHint(getContext(), targetUrl);
        final String savedGestureJs = savedGestureHint != null ? savedGestureHint.toString() : "null";

        final String sniffBootstrapJs =
                "(function(){"
                + "try{"
                + "if(typeof window.__sfSavedGesture==='undefined')window.__sfSavedGesture=" + savedGestureJs + ";"
                + "if(!window.__sfCapturedStreams)window.__sfCapturedStreams=[];"
                + "if(!window.__sfCapturedApis)window.__sfCapturedApis=[];"
                + "if(!window.__sfCapturedEmbeds)window.__sfCapturedEmbeds=[];"
                + "if(!window.__sfPopupShield){"
                + "  window.__sfPopupShield=true;"
                + "  var noop=function(){};"
                + "  var fakeWin=function(u){return{closed:false,close:noop,focus:noop,blur:noop,postMessage:noop,document:{write:noop,writeln:noop,close:noop,open:noop},location:{href:String(u||''),replace:noop,assign:noop}};};"
                + "  try{window.open=function(u){return fakeWin(u);};}catch(e){}"
                + "  try{Object.defineProperty(window,'open',{configurable:true,writable:true,value:function(u){return fakeWin(u);}});}catch(e){}"
                + "}"
                + "var cfDetected=Boolean(window._cf_chl_opt||document.querySelector('script[src*=\"/cdn-cgi/challenge-platform/\"],iframe[src*=\"challenges.cloudflare.com\"],#challenge-error-text,#challenge-running,.cf-turnstile,input[name=\"cf-turnstile-response\"]'));"
                + "var pat=/(?:\\.m3u8|\\.mp4|\\.mpd|\\/hls\\d*\\/|\\/v\\/eyJ|(?:playlist|master|index|chunklist)[^\\/?#]*\\.txt)(?:[\\/?#]|$)/i;"
                + "var skip=/(?:\\.(?:jpe?g|png|gif|webp|svg|ico|css|js|woff2?|ttf)(?:[?#]|$)|:\\/\\/(?:sample|preview|trailer|ads?)\\.|(?:^|[./])(?:saawsedge|stripcdn|doppiocdn|chaturbate|mmcdn|bongacams|livejasmin|camwhores|myfreecams|streamate|camsoda|flirt4free|imlive|xlovecam|xhamsterlive|exoclick|tsyndicate|juicyads|trafficjunky|popads|popcash|clickadu|adsterra|hilltopads|magsrv|realsrv|smartpop)\\.|\\/hls\\/\\d{6,}\\/master\\/|preview|trailer|thumb|sample|banner|preroll|pre-roll|vast|vpaid|adserver|ad[-_]?video|video[-_]?ad|pop[-_]?video|gif[-_]?video|floating[-_]?ad|autoplay[-_]?ad|promo[-_]?video|popunder|doubleclick|googlesyndication|analytics|\\/(?:ads?|promo|sponsors?|creatives?|campaigns?|floating)\\/|[_-](?:ad\\d*|promo|banner)\\.(?:mp4|m3u8|webm))/i;"
                + "var embedSkip=/(?:google|doubleclick|facebook|twitter|disqus|ads|analytics|recaptcha|challenges\\.cloudflare|t\\.me\\/|telegram\\.|discord\\.|exoclick|tsyndicate|juicyads|trafficjunky|popads|adsterra|hilltopads|magsrv|realsrv)/i;"
                + "var primaryPlaySel='#start,[id=\"start\"],[id*=\"start-btn\"],[class*=\"start-btn\"],[style*=\"play.png\"],[style*=\"play.svg\"],[style*=\"play.webp\"],[style*=\"play.gif\"],[data-plyr=\"play\"],.plyr__control--overlaid,.plyr__poster,.dplayer-play-icon,.dplayer-mobile-play,.art-icon-state,.art-layer-play,.clappr-play-button,.fp-play,.vjs-big-play-button,.jw-display-icon-container,.ec-play,.fed-play,.play-btn,.play-button,.btn-play,.video-play,.play-overlay,.player-cover,.video-cover,[class*=\"play-icon\"],[class*=\"play-btn\"],[class*=\"btn-play\"],[class*=\"video-play\"],[class*=\"big-play\"],[class*=\"playButton\"],[class*=\"play-layer\"],button[class*=\"play\"],a[class*=\"play\"],[data-action=\"play\"],#play,[role=\"button\"][aria-label*=\"play\" i],[role=\"button\"][aria-label*=\"播放\"],[title*=\"播放\"],button[aria-label*=\"Play\"],button[aria-label*=\"play\"],button[aria-label*=\"播放\"]';"
                + "var fallbackSourceSel='.dooplay_player_option,ul#playeroptionsul li,[id^=\"option-\"],[data-post][data-nume],ul.tabs li a,.tab-btn,[onclick*=\"play(\" i],.switch-source,.server-item,.mirror-btn,.btn-server,[data-player],[data-embed],[data-server],[data-mirror]';"
                + "var boxSel='#start,#a1,[style*=\"play.png\"],[style*=\"play.svg\"],.MacPlayer,.myui-player,.stui-player,.art-video-player,.plyr,.video-js,.dplayer,.artplayer-app,.jwplayer,[class*=\"player-wrap\"],[class*=\"video-box\"],[class*=\"video-player\"],[class*=\"player-container\"],[id*=\"player\"],video';"
                + "function fireClick(el,win){try{var w=win||window;try{if(el.scrollIntoView)el.scrollIntoView({block:'center',inline:'center'});}catch(e){}var r=el.getBoundingClientRect();var cx=r.left+Math.max(1,r.width)/2;var cy=r.top+Math.max(1,r.height)/2;['pointerdown','mousedown','pointerup','mouseup','click'].forEach(function(ev){try{if(ev.indexOf('pointer')===0&&typeof w.PointerEvent==='function'){el.dispatchEvent(new w.PointerEvent(ev,{bubbles:true,cancelable:true,clientX:cx,clientY:cy,view:w}));}else{el.dispatchEvent(new w.MouseEvent(ev,{bubbles:true,cancelable:true,clientX:cx,clientY:cy,view:w}));}}catch(e){}});try{if(typeof el.click==='function')el.click();}catch(e){}}catch(e){}}"
                + "function toNormTap(x,y,kind,label){"
                + "  var vw=Math.max(1,window.innerWidth||document.documentElement.clientWidth||360);"
                + "  var vh=Math.max(1,window.innerHeight||document.documentElement.clientHeight||640);"
                + "  var nx=Math.max(0.02,Math.min(0.98,x/vw));"
                + "  var ny=Math.max(0.02,Math.min(0.98,y/vh));"
                + "  return{nx:nx,ny:ny,kind:kind||'auto',label:label||''};"
                + "}"
                + "function scanUrlParamsForStream(rawUrl,lbl,baseHref){"
                + "  if(!rawUrl||typeof rawUrl!=='string')return;"
                + "  try{"
                + "    var u=new URL(rawUrl,baseHref||location.href);"
                + "    ['url','v','src','m3u8','mp4','play','file','stream'].forEach(function(k){"
                + "      var val=u.searchParams.get(k);if(!val)return;"
                + "      var cur=val;"
                + "      for(var p=0;p<2;p++){if(/^https?:\\/\\//i.test(cur)&&pat.test(cur)){addStream(cur,'',lbl||'WebView 参数直链','',baseHref);break;}try{var dec=decodeURIComponent(cur);if(dec===cur)break;cur=dec;}catch(e){break;}}"
                + "    });"
                + "  }catch(e){}"
                + "}"
                + "function addEmbed(u){"
                + "  if(!u||typeof u!=='string')return;"
                + "  var m=u.match(/<iframe[^>]+src=[\"']([^\"']+)[\"']/i);"
                + "  if(m&&m[1])u=m[1];"
                + "  u=u.trim();if(!u||u.indexOf('about:')===0||u.indexOf('javascript:')===0)return;"
                + "  try{u=new URL(u,location.href).href;}catch(e){return;}"
                + "  if(!/^https?:\\/\\//i.test(u)||embedSkip.test(u)||u===location.href)return;"
                + "  scanUrlParamsForStream(u,'WebView Iframe 参数直链',location.href);"
                + "  if(window.__sfCapturedEmbeds.indexOf(u)<0&&window.__sfCapturedEmbeds.length<12)window.__sfCapturedEmbeds.push(u);"
                + "}"
                + "function isLikelyAdVideoEl(el,win){"
                + "  if(!el)return false;"
                + "  try{"
                + "    var v=el.tagName==='VIDEO'?el:(el.closest&&el.closest('video'));"
                + "    var target=v||el;"
                + "    var ancLink=target.closest&&target.closest('a[href]');"
                + "    if(ancLink){var al=ancLink.getAttribute('href')||'';if(ancLink.target==='_blank'||(/^https?:\\/\\//i.test(al)&&al.indexOf(location.host)<0))return true;}"
                + "    var p=target,depth=0;"
                + "    var adClsRe=/(?:^|[-_\\s])(?:ad|ads|adv|advert|banner|promo|sponsor|float|floating|pop|popup|overlay-ad|side-?bar|widget|casino|betting|app-?dl|tg-?ad|creative)(?:$|[-_\\s\\d])/i;"
                + "    while(p&&depth<5){var idc=((p.id||'')+' '+(typeof p.className==='string'?p.className:''));if(adClsRe.test(idc))return true;p=p.parentElement;depth++;}"
                + "    if(v){"
                + "      var d=Number(v.duration);"
                + "      if(isFinite(d)&&d>0&&d<60)return true;"
                + "      var hasCtrl=v.hasAttribute('controls')||Boolean(v.closest&&v.closest('.plyr,.video-js,.dplayer,.artplayer-app,.jwplayer,.MacPlayer,.myui-player,.stui-player'));"
                + "      if(!hasCtrl&&v.hasAttribute('loop')&&(v.hasAttribute('muted')||v.muted)&&v.hasAttribute('autoplay'))return true;"
                + "      var r=v.getBoundingClientRect();if(r.width>0&&r.height>0&&(r.width<240||r.height<120)&&!hasCtrl)return true;"
                + "    }"
                + "  }catch(e){}"
                + "  return false;"
                + "}"
                + "function addStream(u,t,lbl,kind,baseHref,extraMeta){"
                + "  if(!u||typeof u!=='string')return;"
                + "  u=u.trim();if(!/^https?:\\/\\//i.test(u))return;"
                + "  if(kind!=='extm3u'&&skip.test(u))return;"
                + "  var hlsUrl=/(?:\\.m3u8|\\/hls\\d*\\/|\\/v\\/eyJ|(?:playlist|master|index|chunklist)[^\\/?#]*\\.txt)(?:[\\/?#]|$)/i.test(u);"
                + "  var dashUrl=/\\.mpd(?:[\\/?#]|$)/i.test(u);"
                + "  var st=t||(kind==='extm3u'||hlsUrl?'hls':(dashUrl?'dash':'mp4'));"
                + "  var refBase=baseHref||location.href;"
                + "  var refOrigin=location.origin;try{refOrigin=new URL(refBase).origin;}catch(e){}"
                + "  var rec={streamUrl:u,streamType:st,referer:refOrigin+'/',origin:refOrigin,serverLabel:lbl||'WebView DOM/API 捕流'};"
                + "  if(kind)rec.sniffKind=kind;"
                + "  if(extraMeta&&extraMeta.adSuspect)rec.adSuspect=true;"
                + "  if(extraMeta&&typeof extraMeta.durationSec==='number'&&isFinite(extraMeta.durationSec)&&extraMeta.durationSec>0)rec.durationSec=Math.round(extraMeta.durationSec*10)/10;"
                + "  window.__sfCapturedStreams.push(rec);"
                + "}"
                + "function looksLikeExtM3u(txt){"
                + "  if(!txt||typeof txt!=='string')return false;"
                + "  var head=txt.replace(/^\\uFEFF/,'').trimStart();"
                + "  return head.indexOf('#EXTM3U')===0;"
                + "}"
                + "function scanObj(o,d,baseHref){"
                + "  if(!o||d>4)return;"
                + "  if(typeof o==='string'){if(pat.test(o))addStream(o,'','WebView JSON 抓流','',baseHref);else if(/<iframe/i.test(o))addEmbed(o);return;}"
                + "  if(Array.isArray(o)){for(var i=0;i<o.length&&i<20;i++)scanObj(o[i],d+1,baseHref);return;}"
                + "  if(typeof o==='object'){"
                + "    var ks=Object.keys(o);"
                + "    for(var i=0;i<ks.length&&i<40;i++){"
                + "      var k=ks[i],v=o[k];"
                + "      if(typeof v==='string'&&/^(?:embed_url|embed|iframe|iframe_url|player_url)$/i.test(k)){addEmbed(v);}"
                + "      if(typeof v==='string'&&(/^https?:\\/\\//i.test(v))&&(pat.test(v)||/^(?:streaming_url|stream_url|hls|hls_url|m3u8|m3u8_url|video_url|play_url|file|src|url)$/i.test(k))){"
                + "        var isHlsHint=/m3u8|hls/i.test(k)||/(?:\\.m3u8|\\/hls\\d*\\/)/i.test(v);"
                + "        var isMp4Hint=/mp4|download|file_url/i.test(k)||/(?:\\.mp4|\\/(?:download|file)\\/)/i.test(v);"
                + "        addStream(v,isHlsHint?'hls':(isMp4Hint?'mp4':''),'WebView API JSON 抓流','',baseHref);"
                + "      }else{scanObj(v,d+1,baseHref);}"
                + "    }"
                + "  }"
                + "}"
                + "function patchWinNetwork(w,baseHref){"
                + "  if(!w||w.__sfSniffPatched)return;"
                + "  w.__sfSniffPatched=true;"
                + "  try{var origFetch=w.fetch;if(typeof origFetch==='function'){"
                + "    w.fetch=function(input,init){"
                + "      var reqUrl=typeof input==='string'?input:(input&&input.url?input.url:'');"
                + "      var m=(init&&init.method)||'GET';"
                + "      return origFetch.apply(this,arguments).then(function(resp){"
                + "        try{var ct=((resp&&resp.headers&&resp.headers.get&&resp.headers.get('content-type'))||'').toLowerCase();"
                + "        var skipBody=/^(?:video|audio|image|font)\\//i.test(ct);"
                + "        if(!skipBody){var cl=resp.clone();cl.text().then(function(txt){"
                + "          if(!txt)return;"
                + "          var absUrl=reqUrl;try{if(reqUrl)absUrl=new URL(reqUrl,baseHref||w.location.href).href;}catch(e){}"
                + "          if(looksLikeExtM3u(txt)&&absUrl){addStream(absUrl,'hls','WebView #EXTM3U 抓流','extm3u',baseHref);return;}"
                + "          if(txt.length>524288)return;"
                + "          try{var j=JSON.parse(txt);window.__sfCapturedApis.push({url:absUrl||reqUrl,method:m,keys:j&&typeof j==='object'?Object.keys(j).slice(0,12):[]});scanObj(j,0,baseHref);}catch(e){"
                + "            if(/<iframe/i.test(txt))addEmbed(txt);"
                + "            var ms=txt.match(/https?:\\/\\/[^\"'\\s<>]+?(?:\\.m3u8|\\.mp4|\\.mpd)(?:[^\"'\\s<>]*)/gi);"
                + "            if(ms)for(var i=0;i<ms.length;i++)addStream(ms[i],'','WebView Fetch 抓流','',baseHref);"
                + "          }"
                + "        }).catch(function(){});}}catch(e){}"
                + "        return resp;"
                + "      });"
                + "    };"
                + "  }}catch(e){}"
                + "  try{var origOpen=w.XMLHttpRequest.prototype.open,origSend=w.XMLHttpRequest.prototype.send;"
                + "  w.XMLHttpRequest.prototype.open=function(m,u){this.__sfMethod=m||'GET';this.__sfUrl=u||'';return origOpen.apply(this,arguments);};"
                + "  w.XMLHttpRequest.prototype.send=function(){"
                + "    var xhr=this;"
                + "    xhr.addEventListener('load',function(){"
                + "      try{if(xhr.responseType&&xhr.responseType!==''&&xhr.responseType!=='text')return;"
                + "        var txt=xhr.responseText||'';if(!txt)return;"
                + "        var rawUrl=xhr.responseURL||xhr.__sfUrl||'';"
                + "        var absUrl=rawUrl;try{if(rawUrl)absUrl=new URL(rawUrl,baseHref||w.location.href).href;}catch(e){}"
                + "        if(looksLikeExtM3u(txt)&&absUrl){addStream(absUrl,'hls','WebView #EXTM3U 抓流','extm3u',baseHref);return;}"
                + "        if(txt.length>524288)return;"
                + "        try{var j=JSON.parse(txt);window.__sfCapturedApis.push({url:absUrl||rawUrl,method:xhr.__sfMethod||'GET',keys:j&&typeof j==='object'?Object.keys(j).slice(0,12):[]});scanObj(j,0,baseHref);}catch(e){"
                + "          if(/<iframe/i.test(txt))addEmbed(txt);"
                + "          var ms=txt.match(/https?:\\/\\/[^\"'\\s<>]+?(?:\\.m3u8|\\.mp4|\\.mpd)(?:[^\"'\\s<>]*)/gi);"
                + "          if(ms)for(var i=0;i<ms.length;i++)addStream(ms[i],'','WebView XHR 抓流','',baseHref);"
                + "        }"
                + "      }catch(e){}"
                + "    });"
                + "    return origSend.apply(this,arguments);"
                + "  };}catch(e){}"
                + "  try{"
                + "    var srcDesc=Object.getOwnPropertyDescriptor(w.HTMLMediaElement.prototype,'src');"
                + "    if(srcDesc&&srcDesc.set){"
                + "      Object.defineProperty(w.HTMLMediaElement.prototype,'src',{configurable:true,get:srcDesc.get,set:function(val){"
                + "        if(typeof val==='string'&&!/^blob:/i.test(val)){try{addStream(new URL(val,baseHref||w.location.href).href,'','WebView Media.src 劫持','',baseHref);}catch(e){}}"
                + "        return srcDesc.set.call(this,val);"
                + "      }});"
                + "    }"
                + "  }catch(e){}"
                + "}"
                + "function patchWinHlsAndRuntime(w,baseHref){"
                + "  try{if(w&&!w.__sfHlsPatched&&w.Hls&&w.Hls.prototype&&typeof w.Hls.prototype.loadSource==='function'){"
                + "    w.__sfHlsPatched=true;var origHlsLoad=w.Hls.prototype.loadSource;"
                + "    w.Hls.prototype.loadSource=function(u){try{if(typeof u==='string')addStream(new URL(u,baseHref||w.location.href).href,'hls','WebView Hls.js 劫持','',baseHref);}catch(e){}return origHlsLoad.apply(this,arguments);};"
                + "  }}catch(e){}"
                + "  try{if(w.player_aaaa){window.__sfFoundPlayerAaaa=true;var pa=w.player_aaaa;if(typeof pa.url==='string'&&pa.url){var pu=pa.url,pe=Number(pa.encrypt||0);try{if(pe===1)pu=decodeURIComponent(pu);else if(pe===2)pu=decodeURIComponent(atob(pu));}catch(e){}pu=pu.replace(/\\\\\\//g,'/').trim();if(/^https?:\\/\\//i.test(pu)){if(pat.test(pu))addStream(pu,'','WebView player_aaaa 直解','',baseHref);else addEmbed(pu);}}scanObj(pa,0,baseHref);}}catch(e){}"
                + "  try{if(w.MacPlayer){var mp=w.MacPlayer.PlayUrl||w.MacPlayer.Url||'';if(typeof mp==='string'&&/^https?:\\/\\//i.test(mp)){if(pat.test(mp))addStream(mp,'','WebView MacPlayer 直解','',baseHref);else addEmbed(mp);}}}catch(e){}"
                + "  try{if(!w.__sfScriptScanned&&w.document){w.__sfScriptScanned=true;var scs=w.document.querySelectorAll('script:not([src])');for(var sci=0;sci<scs.length&&sci<24;sci++){var st=scs[sci].textContent||'';if(!st||st.length>65536)continue;if(st.indexOf('player_aaaa')>=0||st.indexOf('player_data')>=0){var pm=st.match(/(?:player_aaaa|player_data)\\s*=\\s*(\\{[\\s\\S]{0,4000}?\\})\\s*(?:;|$)/i);if(pm&&pm[1]){try{var po=JSON.parse(pm[1]);window.__sfFoundPlayerAaaa=true;var pu2=po.url||'',pe2=Number(po.encrypt||0);if(pu2){if(pe2===1)pu2=decodeURIComponent(pu2);else if(pe2===2)pu2=decodeURIComponent(atob(pu2));pu2=pu2.replace(/\\\\\\//g,'/').trim();if(/^https?:\\/\\//i.test(pu2)){if(pat.test(pu2))addStream(pu2,'','WebView script player_aaaa','',baseHref);else addEmbed(pu2);}}}catch(e){}}}var sm=st.match(/https?:\\\\?\\/\\\\?\\/[^\"'\\s<>]+?(?:\\.m3u8|\\.mpd)(?:[^\"'\\s<>]*)/gi);if(sm){for(var smi=0;smi<sm.length&&smi<8;smi++)addStream(sm[smi].replace(/\\\\\\//g,'/'),'','WebView script 直链','',baseHref);}}}}catch(e){}"
                + "  try{if(w.dp&&w.dp.video&&w.dp.video.src&&!/^blob:/i.test(w.dp.video.src))addStream(w.dp.video.src,'','WebView DPlayer 运行时','',baseHref);if(w.dp&&w.dp.options)scanObj(w.dp.options,0,baseHref);}catch(e){}"
                + "  try{if(w.art&&w.art.url&&!/^blob:/i.test(w.art.url))addStream(w.art.url,'','WebView ArtPlayer 运行时','',baseHref);}catch(e){}"
                + "  try{if(w.player&&typeof w.player==='object'){if(typeof w.player.src==='string')addStream(w.player.src,'','WebView Player 运行时','',baseHref);if(w.player.options)scanObj(w.player.options,0,baseHref);}}catch(e){}"
                + "  try{if(typeof w.jwplayer==='function'){var jp=w.jwplayer();if(jp&&typeof jp.getPlaylist==='function')scanObj(jp.getPlaylist(),0,baseHref);}}catch(e){}"
                + "  try{if(w.videojs&&typeof w.videojs.getPlayers==='function'){var vps=w.videojs.getPlayers();Object.keys(vps||{}).forEach(function(k){var p=vps[k];if(p&&typeof p.currentSrc==='function')addStream(p.currentSrc(),'','WebView Video.js 运行时','',baseHref);});}}catch(e){}"
                + "  try{if(w.performance&&typeof w.performance.getEntriesByType==='function'){var rs=w.performance.getEntriesByType('resource')||[];for(var ri=0;ri<rs.length&&ri<120;ri++){if(rs[ri]&&rs[ri].name&&pat.test(rs[ri].name))addStream(rs[ri].name,'','WebView Resource 监控','',baseHref);}}}catch(e){}"
                + "}"
                + "function cleanDocOverlays(doc,win){if(cfDetected||!doc)return;try{"
                + "  var skipRe=/turnstile|captcha|cf-|challenge|plyr|jwplayer|vjs|video-js|controls|play-btn|poster|^start$/i;"
                + "  var media=Array.prototype.slice.call(doc.querySelectorAll('video,iframe:not([src*=\"challenges.cloudflare.com\"]):not([src*=\"recaptcha\"]):not([src*=\"hcaptcha\"])'));"
                + "  var els=doc.querySelectorAll('a,div,span');"
                + "  for(var i=0;i<els.length&&i<300;i++){"
                + "    var el=els[i];if(el.dataset&&el.dataset.sfCleaned)continue;"
                + "    var idc=((el.id||'')+' '+(el.className||''));if(skipRe.test(idc))continue;"
                + "    var cs=win.getComputedStyle(el);if(cs.pointerEvents==='none'||cs.display==='none'||cs.visibility==='hidden')continue;"
                + "    if(/play\\.(?:png|svg|webp|gif)/i.test(cs.backgroundImage||''))continue;"
                + "    var z=parseInt(cs.zIndex||'0',10)||0;if((cs.position!=='fixed'&&cs.position!=='absolute')||z<1)continue;"
                + "    var r=el.getBoundingClientRect();if(r.width<100||r.height<60)continue;"
                + "    var isTrans=parseFloat(cs.opacity||'1')<=0.05||cs.backgroundColor==='rgba(0, 0, 0, 0)'||cs.backgroundColor==='transparent';"
                + "    if(!isTrans||el.querySelector('video,iframe,input,button,img,svg,canvas'))continue;"
                + "    if((el.textContent||'').replace(/\\s+/g,'').length>0)continue;"
                + "    var covers=false;"
                + "    for(var m=0;m<media.length;m++){var mr=media[m].getBoundingClientRect();if(mr.width>80&&mr.height>50&&r.left<mr.right&&r.right>mr.left&&r.top<mr.bottom&&r.bottom>mr.top){covers=true;break;}}"
                + "    var full=(r.width>=win.innerWidth*0.65&&r.height>=win.innerHeight*0.45&&z>=50);"
                + "    if(covers||full||(el.tagName==='A'&&el.target==='_blank'&&covers)){el.style.setProperty('pointer-events','none','important');el.dataset.sfCleaned='1';}"
                + "  }"
                + "}catch(e){}}"
                + "function probeDoc(doc,win,baseHref,offX,offY,allowRetryClick){"
                + "  if(!doc||!win)return;"
                + "  patchWinNetwork(win,baseHref);"
                + "  patchWinHlsAndRuntime(win,baseHref);"
                + "  try{var ms=doc.querySelectorAll('video,audio');for(var mi=0;mi<ms.length;mi++){ms[mi].muted=true;ms[mi].volume=0;ms[mi].setAttribute('muted','');ms[mi].setAttribute('playsinline','');}}catch(e){}"
                + "  cleanDocOverlays(doc,win);"
                + "  try{var ifrNodes=doc.querySelectorAll('iframe[src],iframe[data-src],iframe[data-lazy-src],iframe[data-litespeed-src],[data-embed],[data-player-url]');"
                + "  for(var ii=0;ii<ifrNodes.length&&ii<20;ii++){"
                + "    var ie=ifrNodes[ii];"
                + "    ['src','data-src','data-lazy-src','data-litespeed-src','data-embed','data-player-url'].forEach(function(a){var v=ie.getAttribute&&ie.getAttribute(a);if(v)addEmbed(v);});"
                + "  }}catch(e){}"
                + "  try{var mediaNodes=doc.querySelectorAll('video,video source,source,[data-setup],[data-file],[data-video],[data-src],[data-hls]');"
                + "  for(var i=0;i<mediaNodes.length&&i<40;i++){"
                + "    var el=mediaNodes[i];"
                + "    var elAd=isLikelyAdVideoEl(el,win);"
                + "    var elV=el.tagName==='VIDEO'?el:(el.closest&&el.closest('video'));"
                + "    var elDur=(elV&&isFinite(Number(elV.duration))&&Number(elV.duration)>0)?Number(elV.duration):0;"
                + "    ['src','data-src','data-file','data-video','data-hls','data-url'].forEach(function(a){"
                + "      var v=el.getAttribute&&el.getAttribute(a);"
                + "      if(v&&!/^blob:/i.test(v)){"
                + "        try{var abs=new URL(v,baseHref).href;if(pat.test(abs)||el.tagName==='VIDEO'||el.tagName==='SOURCE')addStream(abs,el.getAttribute('type')&&el.getAttribute('type').indexOf('mpegurl')>=0?'hls':'','WebView <video>/<source>','',baseHref,{adSuspect:elAd,durationSec:elDur});}catch(e){}"
                + "      }"
                + "    });"
                + "    var ds=el.getAttribute&&el.getAttribute('data-setup');"
                + "    if(ds&&ds.indexOf('{')>=0){try{scanObj(JSON.parse(ds),0,baseHref);}catch(e){}}"
                + "  }}catch(e){}"
                + "  if(cfDetected)return;"
                + "  var clickedThisTick=0;"
                + "  try{var playEls=doc.querySelectorAll(primaryPlaySel);"
                + "  for(var i=0;i<playEls.length&&i<20&&clickedThisTick<3;i++){"
                + "    var pe=playEls[i];"
                + "    var pCs=win.getComputedStyle(pe);if(pCs.display==='none'||pCs.visibility==='hidden')continue;"
                + "    var pTxt=((pe.textContent||'')+' '+(pe.getAttribute&&pe.getAttribute('aria-label')||'')+' '+(pe.getAttribute&&pe.getAttribute('title')||'')).toLowerCase();"
                + "    if(/trailer|preview|download|login|register|signup|share|comment|like|report|pause|暂停/i.test(pTxt))continue;"
                + "    if(!pe.__sfClicked||(allowRetryClick&&clickedThisTick===0)){"
                + "      pe.__sfClicked=true;clickedThisTick++;"
                + "      fireClick(pe,win);"
                + "      if(!window.__sfSavedLocked){try{var pr=pe.getBoundingClientRect();if(pr.width>14&&pr.height>14){window.__sfTapTarget=toNormTap(offX+pr.left+pr.width/2,offY+pr.top+pr.height/2,'dom_play','');}}catch(e){}}"
                + "    }"
                + "  }}catch(e){}"
                + "  if(clickedThisTick===0&&window.__sfClickStage>=3){"
                + "    try{var srcEls=doc.querySelectorAll(fallbackSourceSel);"
                + "    for(var si=0;si<srcEls.length&&si<12&&clickedThisTick<2;si++){"
                + "      var se=srcEls[si];var sCs=win.getComputedStyle(se);if(sCs.display==='none'||sCs.visibility==='hidden')continue;"
                + "      var sNume=(se.getAttribute&&se.getAttribute('data-nume'))||'';"
                + "      var sTxt=((se.textContent||'')+' '+(se.getAttribute&&se.getAttribute('aria-label')||'')).toLowerCase();"
                + "      if(/trailer|preview|download|login|register|signup|share|comment|like|report/i.test(sNume+' '+sTxt))continue;"
                + "      if(!se.__sfClicked){se.__sfClicked=true;clickedThisTick++;fireClick(se,win);}"
                + "    }}catch(e){}"
                + "  }"
                + "  if(clickedThisTick===0){"
                + "    try{var bgDivs=doc.querySelectorAll('div,a,button,span');for(var bi=0;bi<bgDivs.length&&bi<160;bi++){var bd=bgDivs[bi];if(bd.__sfBgClicked&&!allowRetryClick)continue;var bcs=win.getComputedStyle(bd);if(bcs.display==='none'||bcs.visibility==='hidden')continue;if(!/play\\.(?:png|svg|webp|gif)/i.test(bcs.backgroundImage||''))continue;try{if(bd.scrollIntoView)bd.scrollIntoView({block:'center',inline:'center'});}catch(e){}var br2=bd.getBoundingClientRect();if(br2.width<36||br2.height<36)continue;bd.__sfBgClicked=true;clickedThisTick++;fireClick(bd,win);window.__sfTapTarget=toNormTap(offX+br2.left+br2.width/2,offY+br2.top+br2.height/2,'bg_play','');break;}}catch(e){}"
                + "  }"
                + "  try{var rawVids=Array.prototype.slice.call(doc.querySelectorAll('video'));var realVids=[];for(var vi=0;vi<rawVids.length&&vi<12;vi++){var rv=rawVids[vi];if(isLikelyAdVideoEl(rv,win))continue;var rvr=rv.getBoundingClientRect();realVids.push({el:rv,area:Math.max(0,rvr.width)*Math.max(0,rvr.height)});}realVids.sort(function(a,b){return b.area-a.area;});for(var rvi=0;rvi<realVids.length&&rvi<3;rvi++){var vd=realVids[rvi].el;vd.muted=true;vd.volume=0;if(vd.paused&&typeof vd.play==='function'){var pr2=vd.play();if(pr2&&typeof pr2.catch==='function')pr2.catch(function(){});}if((!vd.__sfClicked||allowRetryClick)&&clickedThisTick<3){vd.__sfClicked=true;clickedThisTick++;try{if(vd.scrollIntoView)vd.scrollIntoView({block:'center',inline:'center'});var vr=vd.getBoundingClientRect();if(vr.width>120&&vr.height>80&&!window.__sfSavedLocked){window.__sfTapTarget=toNormTap(offX+vr.left+vr.width/2,offY+vr.top+vr.height/2,'video','');}fireClick(vd,win);}catch(e){}}}}catch(e){}"
                + "  if(!window.__sfTapTarget){"
                + "    var bestBox=doc.querySelector(boxSel);"
                + "    if(bestBox){"
                + "      try{if(bestBox.scrollIntoView)bestBox.scrollIntoView({block:'center',inline:'center'});var br=bestBox.getBoundingClientRect();if(br.width>120&&br.height>80){"
                + "        window.__sfTapTarget=toNormTap(offX+br.left+br.width/2,offY+br.top+br.height/2,'player_box','');"
                + "        if(clickedThisTick===0&&(!win.__sfCenterTapped||allowRetryClick)){win.__sfCenterTapped=true;fireClick(bestBox,win);}"
                + "      }}catch(e){}"
                + "    }"
                + "  }"
                + "}"
                + "function resolveSavedGestureTap(){"
                + "  var g=window.__sfSavedGesture;if(!g||cfDetected)return null;"
                + "  var rx=(typeof g.relX==='number'&&g.relX>=0&&g.relX<=1)?g.relX:0.5;"
                + "  var ry=(typeof g.relY==='number'&&g.relY>=0&&g.relY<=1)?g.relY:0.5;"
                + "  if(g.kind==='selector'&&g.selector){"
                + "    try{var el=document.querySelector(g.selector);if(el){var cs=window.getComputedStyle(el);if(cs.display!=='none'&&cs.visibility!=='hidden'){try{if(el.scrollIntoView)el.scrollIntoView({block:'center',inline:'center'});}catch(e){}var r=el.getBoundingClientRect();if(r.width>12&&r.height>12){fireClick(el,window);return toNormTap(r.left+r.width*rx,r.top+r.height*ry,'saved_selector',g.selector);}}}}catch(e){}"
                + "  }"
                + "  if(g.kind==='iframe'){"
                + "    try{var vis=[];var ifs=document.querySelectorAll('iframe');for(var i=0;i<ifs.length;i++){var fr=ifs[i];var fsrc=fr.getAttribute('src')||'';if(embedSkip.test(fsrc))continue;var r=fr.getBoundingClientRect();if(r.width>=120&&r.height>=80)vis.push({el:fr,src:fsrc,area:r.width*r.height});}"
                + "    var chosen=null;"
                + "    if(g.srcHost){for(var j=0;j<vis.length;j++){try{var h=new URL(vis[j].src,location.href).host.toLowerCase();if(h===g.srcHost||h.indexOf(g.srcHost)>=0){chosen=vis[j].el;break;}}catch(e){}}}"
                + "    if(!chosen&&typeof g.iframeIdx==='number'&&g.iframeIdx>=0&&g.iframeIdx<vis.length)chosen=vis[g.iframeIdx].el;"
                + "    if(!chosen&&vis.length>0){vis.sort(function(a,b){return b.area-a.area;});chosen=vis[0].el;}"
                + "    if(chosen){try{if(chosen.scrollIntoView)chosen.scrollIntoView({block:'center',inline:'center'});}catch(e){}var cr=chosen.getBoundingClientRect();if(cr.width>=100&&cr.height>=70){return toNormTap(cr.left+cr.width*rx,cr.top+cr.height*ry,'saved_iframe',g.srcHost||('iframe#'+(g.iframeIdx||0)));}}"
                + "    }catch(e){}"
                + "  }"
                + "  if(window.__sfClickStage>=3&&typeof g.nx==='number'&&typeof g.ny==='number'&&g.nx>0.01&&g.nx<0.99&&g.ny>0.01&&g.ny<0.99){"
                + "    return{nx:g.nx,ny:g.ny,kind:'saved_viewport',label:'viewport'};"
                + "  }"
                + "  return null;"
                + "}"
                + "if(!window.__sfClickStage)window.__sfClickStage=0;"
                + "window.__sfClickStage++;"
                + "var allowRetry=window.__sfClickStage===2||window.__sfClickStage===4||window.__sfClickStage===7||window.__sfClickStage===10;"
                + "scanUrlParamsForStream(location.href,'WebView 页面参数直链',location.href);"
                + "window.__sfHasSavedGesture=Boolean(window.__sfSavedGesture);"
                + "var savedTap=resolveSavedGestureTap();"
                + "window.__sfSavedLocked=Boolean(savedTap&&(savedTap.kind==='saved_iframe'||savedTap.kind==='saved_selector'));"
                + "if(savedTap)window.__sfTapTarget=savedTap;"
                + "probeDoc(document,window,location.href,0,0,allowRetry);"
                + "try{var allIfrs=document.querySelectorAll('iframe');var scoredIfrs=[];for(var fi=0;fi<allIfrs.length&&fi<12;fi++){var fr=allIfrs[fi];var fsrc=(fr.getAttribute('src')||fr.getAttribute('data-src')||'');if(embedSkip.test(fsrc))continue;var frRect=fr.getBoundingClientRect();var handled=false;try{if(fr.contentDocument&&fr.contentWindow){var fUrl=fr.contentWindow.location.href||fsrc||location.href;if(fUrl!=='about:blank'){probeDoc(fr.contentDocument,fr.contentWindow,fUrl,frRect.left,frRect.top,allowRetry);handled=true;}}}catch(e){}if(fsrc&&/^https?:\\/\\//i.test(fsrc))scanUrlParamsForStream(fsrc,'WebView Iframe 参数直链',location.href);if(!handled&&frRect.width>=120&&frRect.height>=80){scoredIfrs.push({el:fr,area:frRect.width*frRect.height,src:fsrc});}}if(scoredIfrs.length>0){scoredIfrs.sort(function(a,b){return b.area-a.area;});var bestFr=scoredIfrs[0];if(!window.__sfTapTarget){try{if(bestFr.el.scrollIntoView)bestFr.el.scrollIntoView({block:'center',inline:'center'});}catch(e){}var bfr=bestFr.el.getBoundingClientRect();if(bfr.width>=120&&bfr.height>=80){window.__sfTapTarget=toNormTap(bfr.left+bfr.width/2,bfr.top+bfr.height/2,'cross_origin_iframe','');}}for(var sfi=scoredIfrs.length-1;sfi>=0;sfi--){var su=scoredIfrs[sfi].src;if(su&&/^https?:\\/\\//i.test(su)){var eIdx=window.__sfCapturedEmbeds.indexOf(su);if(eIdx>0)window.__sfCapturedEmbeds.splice(eIdx,1);if(eIdx!==0)window.__sfCapturedEmbeds.unshift(su);}}}}catch(e){}"
                + "}catch(e){}"
                + "})()";

        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                final AtomicBoolean settled = new AtomicBoolean(false);
                final Runnable[] pollHolder = new Runnable[1];
                final Runnable[] timeoutHolder = new Runnable[1];
                final long startedAt = System.currentTimeMillis();
                final long[] deadlineAtRef = new long[]{startedAt + timeoutMs};
                final long[] verifiedRealStreamAt = new long[]{0L};
                final long[] fallbackUnknownStreamAt = new long[]{0L};
                final boolean[] fallbackIsMp4Ref = new boolean[]{false};
                final boolean[] hasVerifiedRealRef = new boolean[]{false};
                final int[] filteredAdClipCountRef = new int[]{0};
                final long[] firstChallengeAt = new long[]{0L};
                final boolean[] challengeDetectedRef = new boolean[]{false};
                final boolean[] embedAutoLoaded = new boolean[]{false};
                final int[] embedDrillCountRef = new int[]{0};
                final long[] lastEmbedDrillAtRef = new long[]{0L};
                final Set<String> triedEmbeds = Collections.synchronizedSet(new LinkedHashSet<String>());
                final Set<String> probedUrls = Collections.synchronizedSet(new LinkedHashSet<String>());
                final String[] activeEmbedUrlRef = new String[]{""};
                final int[] realTapCountRef = new int[]{0};
                final long[] lastRealTapAtRef = new long[]{0L};
                final boolean[] tapInFlightRef = new boolean[]{false};
                final boolean[] savedGestureLoggedRef = new boolean[]{false};

                final Map<String, JSONObject> capturedStreams = Collections.synchronizedMap(new LinkedHashMap<String, JSONObject>());
                final List<JSONObject> capturedApis = Collections.synchronizedList(new ArrayList<JSONObject>());
                final Set<String> capturedEmbeds = Collections.synchronizedSet(new LinkedHashSet<String>());
                final List<String> logs = Collections.synchronizedList(new ArrayList<String>());

                class StreamProbeRunner {
                    void schedule(final JSONObject item) {
                        if (item == null || settled.get()) return;
                        final String sUrl = item.optString("streamUrl", "");
                        if (sUrl.isEmpty() || !probedUrls.add(sUrl) || probedUrls.size() > 14) return;
                        if (item.optBoolean("adSuspect", false)) {
                            try { item.put("probeStatus", "tiny_ad_clip"); } catch (Exception ignored) {}
                            filteredAdClipCountRef[0] += 1;
                            return;
                        }
                        try { item.put("probeStatus", "pending"); } catch (Exception ignored) {}
                        final String sType = item.optString("streamType", normalizeCapturedStreamType(sUrl));
                        final String sRef = item.optString("referer", targetUrl);
                        final String sOri = item.optString("origin", "");
                        final String sUa = item.optString("userAgent", chosenUa);
                        final String sCk = readCookiesForUrl(sUrl);
                        new Thread(new Runnable() {
                            @Override
                            public void run() {
                                JSONObject meta = probeStreamMetadata(sUrl, sType, sRef, sOri, sUa, sCk, useProxy);
                                if (settled.get()) return;
                                String pStatus = meta.optString("probeStatus", "unknown");
                                try {
                                    item.put("probeStatus", pStatus);
                                    if (meta.has("contentLengthBytes")) item.put("contentLengthBytes", meta.optLong("contentLengthBytes"));
                                    if (meta.has("durationSec")) item.put("durationSec", meta.optDouble("durationSec"));
                                    if (meta.optBoolean("adSuspect", false)) item.put("adSuspect", true);
                                } catch (Exception ignored) {}
                                long now = System.currentTimeMillis();
                                boolean isTxt = Pattern.compile("\\.txt(?:[?#]|$)").matcher(sUrl.toLowerCase(Locale.ROOT)).find();
                                if ("verified_real".equals(pStatus)) {
                                    hasVerifiedRealRef[0] = true;
                                    if (!isTxt && verifiedRealStreamAt[0] == 0L) {
                                        verifiedRealStreamAt[0] = now;
                                    }
                                    long cl = meta.optLong("contentLengthBytes", 0L);
                                    double ds = meta.optDouble("durationSec", 0.0);
                                    String info = cl > 0L ? (Math.round(cl / (1024f * 1024f)) + "MB") : (ds > 0 ? Math.round(ds) + "s" : "HLS主清单");
                                    logs.add("已验证大文件/正片流（" + info + "）");
                                } else if ("tiny_ad_clip".equals(pStatus)) {
                                    filteredAdClipCountRef[0] += 1;
                                    logs.add("已自动过滤动态广告/小文件短流");
                                } else if (!isTxt && !"short_clip".equals(pStatus)) {
                                    boolean isMp4 = "mp4".equalsIgnoreCase(sType) && !sUrl.toLowerCase(Locale.ROOT).contains(".m3u8");
                                    if (fallbackUnknownStreamAt[0] == 0L || (fallbackIsMp4Ref[0] && !isMp4)) {
                                        fallbackUnknownStreamAt[0] = now;
                                        fallbackIsMp4Ref[0] = isMp4;
                                    }
                                }
                            }
                        }, "sf-stream-probe").start();
                    }
                }
                final StreamProbeRunner scheduleProbe = new StreamProbeRunner();

                final WebView wv = new WebView(activity);
                activeHiddenWebViews.add(wv);

                WebSettings settings = wv.getSettings();
                settings.setJavaScriptEnabled(true);
                settings.setDomStorageEnabled(true);
                settings.setDatabaseEnabled(true);
                settings.setUseWideViewPort(true);
                settings.setLoadWithOverviewMode(true);
                settings.setMediaPlaybackRequiresUserGesture(false);
                settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
                settings.setAllowFileAccess(false);
                settings.setAllowContentAccess(false);
                settings.setSupportMultipleWindows(true);
                settings.setJavaScriptCanOpenWindowsAutomatically(true);
                settings.setUserAgentString(chosenUa);

                CookieManager.getInstance().setAcceptCookie(true);
                CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);
                seedMissingCookies(targetUrl, cookieHeader);

                // Keep hidden WebView VISIBLE at 0.01 alpha behind the main app view so Chromium's compositor,
                // IntersectionObserver, requestAnimationFrame, and synthetic MotionEvent taps stay fully active.
                wv.setAlpha(0.01f);
                wv.setVisibility(View.VISIBLE);
                wv.setClickable(true);
                wv.setFocusable(false);
                wv.setFocusableInTouchMode(false);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN) {
                    wv.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
                }
                float density = activity.getResources().getDisplayMetrics().density;
                int wPx = Math.max(360, Math.round(360f * density));
                int hPx = Math.max(640, Math.round(640f * density));
                ViewGroup root = activity.findViewById(android.R.id.content);
                if (root != null) {
                    root.addView(wv, 0, new FrameLayout.LayoutParams(wPx, hPx));
                }

                wv.setWebChromeClient(new WebChromeClient() {
                    @Override
                    public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                        // Silently swallow popunder / ad windows during background sniffing
                        return false;
                    }
                });

                wv.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                        String u = request.getUrl() != null ? request.getUrl().toString() : "";
                        if (!isAllowedHttpUrl(u)) return true;
                        // Never block legitimate cross-origin video player iframes; only block known ad hosts
                        if (!request.isForMainFrame()) {
                            return SKIP_STREAM_PATTERN.matcher(u).find();
                        }
                        if (embedAutoLoaded[0] && !request.hasGesture() && !SKIP_STREAM_PATTERN.matcher(u).find()) {
                            return false;
                        }
                        // Keep hidden WebView locked on the video site (or active auto-drilled embed host); block cross-domain ad jumps
                        String allowedEmbed = activeEmbedUrlRef[0];
                        boolean sameSite = isSameRootDomainForSniff(targetUrl, u);
                        boolean sameEmbed = !allowedEmbed.isEmpty() && isSameRootDomainForSniff(allowedEmbed, u);
                        if (!sameSite && !sameEmbed && !isSafeChallengeHostForSniff(u)) {
                            return true;
                        }
                        return false;
                    }

                    @Override
                    public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                        handler.cancel();
                    }

                    @Override
                    public void onPageFinished(final WebView view, String loadedUrl) {
                        super.onPageFinished(view, loadedUrl);
                        if (!settled.get()) {
                            view.evaluateJavascript(sniffBootstrapJs, null);
                            mainHandler.postDelayed(new Runnable() {
                                @Override
                                public void run() {
                                    if (!settled.get()) view.evaluateJavascript(sniffBootstrapJs, null);
                                }
                            }, 350L);
                            mainHandler.postDelayed(new Runnable() {
                                @Override
                                public void run() {
                                    if (!settled.get()) view.evaluateJavascript(sniffBootstrapJs, null);
                                }
                            }, 950L);
                        }
                    }

                    @Override
                    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                        if (request != null && request.getUrl() != null) {
                            final String reqUrl = request.getUrl().toString();
                            boolean isVideoFetchDest = false;
                            Map<String, String> interceptHdrs = request.getRequestHeaders();
                            if (interceptHdrs != null) {
                                for (Map.Entry<String, String> he : interceptHdrs.entrySet()) {
                                    if (he.getKey() == null || he.getValue() == null) continue;
                                    String hk = he.getKey().toLowerCase(Locale.ROOT);
                                    String hv = he.getValue().toLowerCase(Locale.ROOT);
                                    if (("sec-fetch-dest".equals(hk) && "video".equals(hv))
                                            || ("accept".equals(hk) && hv.contains("video/"))) {
                                        isVideoFetchDest = true;
                                        break;
                                    }
                                }
                            }
                            if (isAllowedHttpUrl(reqUrl)
                                    && (STREAM_URL_PATTERN.matcher(reqUrl).find() || isVideoFetchDest)
                                    && !SKIP_STREAM_PATTERN.matcher(reqUrl).find()
                                    && capturedStreams.size() < MAX_CAPTURED_STREAMS) {
                                String reqReferer = targetUrl;
                                String reqOrigin = "";
                                Map<String, String> reqHeaders = request.getRequestHeaders();
                                if (reqHeaders != null) {
                                    for (Map.Entry<String, String> entry : reqHeaders.entrySet()) {
                                        if (entry.getKey() == null) continue;
                                        if ("referer".equalsIgnoreCase(entry.getKey()) && entry.getValue() != null) {
                                            reqReferer = sanitizeHeaderValue(entry.getValue());
                                        } else if ("origin".equalsIgnoreCase(entry.getKey()) && entry.getValue() != null) {
                                            reqOrigin = sanitizeHeaderValue(entry.getValue());
                                        }
                                    }
                                }
                                // Normalize CDN self-referer (e.g. c.surrit.com -> https://missav.ws/)
                                try {
                                    Uri streamUri = Uri.parse(reqUrl);
                                    Uri pageUri = Uri.parse(targetUrl);
                                    String streamHost = streamUri.getHost() != null ? streamUri.getHost().toLowerCase(Locale.ROOT) : "";
                                    String pageHost = pageUri.getHost() != null ? pageUri.getHost().toLowerCase(Locale.ROOT) : "";
                                    String pageOrigin = toOriginHomepage(targetUrl).replaceAll("/+$", "");
                                    if (!streamHost.isEmpty() && !pageHost.isEmpty() && !streamHost.equals(pageHost) && !pageOrigin.isEmpty()) {
                                        String refHost = "";
                                        if (!reqReferer.isEmpty()) {
                                            Uri ru = Uri.parse(reqReferer);
                                            refHost = ru.getHost() != null ? ru.getHost().toLowerCase(Locale.ROOT) : "";
                                        }
                                        if (reqReferer.isEmpty() || refHost.equals(streamHost)) {
                                            reqReferer = pageOrigin + "/";
                                        }
                                        String originHost = "";
                                        if (!reqOrigin.isEmpty()) {
                                            Uri ou = Uri.parse(reqOrigin);
                                            originHost = ou.getHost() != null ? ou.getHost().toLowerCase(Locale.ROOT) : "";
                                        }
                                        if (reqOrigin.isEmpty() || originHost.equals(streamHost)) {
                                            reqOrigin = pageOrigin;
                                        }
                                    }
                                } catch (Exception ignored) {
                                    // keep original headers if URI parsing fails
                                }
                                if (reqOrigin.isEmpty() && !reqReferer.isEmpty()) {
                                    reqOrigin = toOriginHomepage(reqReferer).replaceAll("/+$", "");
                                }
                                try {
                                    String sType = normalizeCapturedStreamType(reqUrl);
                                    JSONObject item = new JSONObject();
                                    item.put("streamUrl", reqUrl);
                                    item.put("streamType", sType);
                                    item.put("referer", reqReferer);
                                    if (!reqOrigin.isEmpty()) item.put("origin", reqOrigin);
                                    item.put("userAgent", chosenUa);
                                    item.put("serverLabel", "Android WebView 后台抓流");
                                    JSONObject existing = capturedStreams.get(reqUrl);
                                    if (existing == null) {
                                        capturedStreams.put(reqUrl, item);
                                        scheduleProbe.schedule(item);
                                    }
                                } catch (Exception ignored) {
                                    // ignore JSON record errors
                                }
                            }
                        }
                        return super.shouldInterceptRequest(view, request);
                    }
                });

                if (!referer.isEmpty() && isAllowedHttpUrl(referer)) {
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Referer", referer);
                    wv.loadUrl(targetUrl, headers);
                } else {
                    wv.loadUrl(targetUrl);
                }

                final Runnable finishSniff = new Runnable() {
                    @Override
                    public void run() {
                        if (!settled.compareAndSet(false, true)) return;
                        if (pollHolder[0] != null) mainHandler.removeCallbacks(pollHolder[0]);
                        if (timeoutHolder[0] != null) mainHandler.removeCallbacks(timeoutHolder[0]);
                        String finalUrl = wv.getUrl() != null ? wv.getUrl() : targetUrl;
                        String cookies = readCookiesForUrl(finalUrl);
                        if (cookies.isEmpty()) cookies = readCookiesForUrl(targetUrl);
                        destroyHiddenWebView(wv);

                        List<JSONObject> allCaptured = new ArrayList<>();
                        synchronized (capturedStreams) {
                            allCaptured.addAll(capturedStreams.values());
                        }
                        List<JSONObject> nonAdOnly = new ArrayList<>();
                        for (JSONObject s : allCaptured) {
                            if (!isStreamAdOrTinyClip(s)) nonAdOnly.add(s);
                        }
                        List<JSONObject> sorted = nonAdOnly.isEmpty() ? allCaptured : nonAdOnly;
                        Collections.sort(sorted, new Comparator<JSONObject>() {
                            @Override
                            public int compare(JSONObject a, JSONObject b) {
                                int rc = Integer.compare(streamCandidateRank(a), streamCandidateRank(b));
                                if (rc != 0) return rc;
                                long sb = b.optLong("contentLengthBytes", 0L) - a.optLong("contentLengthBytes", 0L);
                                if (Math.abs(sb) > 524288L) return sb > 0 ? 1 : -1;
                                double dd = b.optDouble("durationSec", 0.0) - a.optDouble("durationSec", 0.0);
                                if (Math.abs(dd) > 20.0) return dd > 0 ? 1 : -1;
                                return 0;
                            }
                        });
                        JSArray streamsArr = new JSArray();
                        for (JSONObject s : sorted) {
                            streamsArr.put(s);
                        }
                        JSArray apisArr = new JSArray();
                        synchronized (capturedApis) {
                            for (JSONObject a : capturedApis) {
                                apisArr.put(a);
                            }
                        }
                        JSArray embedsArr = new JSArray();
                        synchronized (capturedEmbeds) {
                            for (String em : capturedEmbeds) {
                                embedsArr.put(em);
                            }
                        }
                        if (challengeDetectedRef[0] && sorted.isEmpty()) {
                            logs.add("后台抓流检测到交互式人机验证，已提前结束以便一键验证后继续");
                        } else {
                            String gestureTag = savedGestureHint != null ? "有记忆手势" : "无记忆手势";
                            String adTag = filteredAdClipCountRef[0] > 0 ? (" · 已过滤广告 " + filteredAdClipCountRef[0]) : "";
                            logs.add("Android WebView 后台抓流完成：捕获 " + sorted.size() + " 条流 / " + apisArr.length() + " 个动态接口 / " + embedsArr.length() + " 个嵌入（" + gestureTag + " · 点击 " + realTapCountRef[0] + " 次" + adTag + "）");
                        }
                        JSArray logsArr = new JSArray();
                        for (String l : logs) {
                            logsArr.put(l);
                        }

                        JSObject ret = new JSObject();
                        ret.put("used", true);
                        ret.put("available", true);
                        ret.put("challengeDetected", challengeDetectedRef[0] && sorted.isEmpty());
                        ret.put("cookies", cookies);
                        ret.put("userAgent", chosenUa);
                        ret.put("streams", streamsArr);
                        ret.put("capturedApis", apisArr);
                        ret.put("embeds", embedsArr);
                        ret.put("logs", logsArr);
                        call.resolve(ret);
                    }
                };

                pollHolder[0] = new Runnable() {
                    @Override
                    public void run() {
                        if (settled.get() || activity.isFinishing()) {
                            return;
                        }
                        wv.evaluateJavascript(
                                "(function(){" + sniffBootstrapJs + ";"
                                        + "var s=window.__sfCapturedStreams||[];window.__sfCapturedStreams=[];"
                                        + "var a=window.__sfCapturedApis||[];window.__sfCapturedApis=[];"
                                        + "var e=window.__sfCapturedEmbeds||[];window.__sfCapturedEmbeds=[];"
                                        + "var tap=window.__sfTapTarget||null;window.__sfTapTarget=null;"
                                        + "var h=document.documentElement?document.documentElement.outerHTML:'';"
                                        + "var cf=Boolean(window._cf_chl_opt||document.querySelector('script[src*=\"/cdn-cgi/challenge-platform/\"],iframe[src*=\"challenges.cloudflare.com\"],#challenge-error-text,#challenge-running,.cf-turnstile,input[name=\"cf-turnstile-response\"]'));"
                                        + "return JSON.stringify({s:s,a:a,e:e,tap:tap,cf:cf,t:document.title||'',hs:h.slice(0,4000)});})()",
                                new ValueCallback<String>() {
                                    @Override
                                    public void onReceiveValue(String value) {
                                        if (settled.get()) return;
                                        try {
                                            if (value != null && !"null".equals(value)) {
                                                Object parsed = new JSONTokener(value).nextValue();
                                                String jsonStr = parsed instanceof String ? (String) parsed : value;
                                                JSONObject obj = new JSONObject(jsonStr);
                                                boolean pageCf = obj.optBoolean("cf", false)
                                                        || looksLikeChallengePage(obj.optString("t", ""), obj.optString("hs", ""));
                                                if (pageCf) {
                                                    if (firstChallengeAt[0] == 0L) {
                                                        firstChallengeAt[0] = System.currentTimeMillis();
                                                    }
                                                } else {
                                                    firstChallengeAt[0] = 0L;
                                                }
                                                JSONArray sArr = obj.optJSONArray("s");
                                                if (sArr != null) {
                                                    for (int i = 0; i < sArr.length(); i++) {
                                                        JSONObject it = sArr.optJSONObject(i);
                                                        if (it == null) continue;
                                                        String u = it.optString("streamUrl", "");
                                                        boolean isExtM3u = "extm3u".equalsIgnoreCase(it.optString("sniffKind", ""));
                                                        if (!isAllowedHttpUrl(u) || (!isExtM3u && SKIP_STREAM_PATTERN.matcher(u).find())) continue;
                                                        if (capturedStreams.size() >= MAX_CAPTURED_STREAMS) break;
                                                        if (isExtM3u) {
                                                            it.put("streamType", "hls");
                                                            logs.add("后台响应头钩子已捕获伪装 MIME / #EXTM3U 播放流");
                                                        }
                                                        if (!it.has("userAgent")) it.put("userAgent", chosenUa);
                                                        if (!activeEmbedUrlRef[0].isEmpty() && !it.has("embedUrl")) {
                                                            it.put("embedUrl", activeEmbedUrlRef[0]);
                                                        }
                                                        // Normalize CDN self-referer on JS-side captures too (e.g. c.surrit.com -> https://missav.ws/)
                                                        try {
                                                            Uri su = Uri.parse(u);
                                                            Uri pu = Uri.parse(targetUrl);
                                                            String sh = su.getHost() != null ? su.getHost().toLowerCase(Locale.ROOT) : "";
                                                            String ph = pu.getHost() != null ? pu.getHost().toLowerCase(Locale.ROOT) : "";
                                                            String pageOrigin = toOriginHomepage(targetUrl).replaceAll("/+$", "");
                                                            if (!sh.isEmpty() && !ph.isEmpty() && !sh.equals(ph) && !pageOrigin.isEmpty()) {
                                                                String rr = it.optString("referer", "");
                                                                String rh = "";
                                                                if (!rr.isEmpty()) {
                                                                    Uri ru = Uri.parse(rr);
                                                                    rh = ru.getHost() != null ? ru.getHost().toLowerCase(Locale.ROOT) : "";
                                                                }
                                                                if (rr.isEmpty() || rh.equals(sh)) {
                                                                    it.put("referer", pageOrigin + "/");
                                                                }
                                                                String ro = it.optString("origin", "");
                                                                String oh = "";
                                                                if (!ro.isEmpty()) {
                                                                    Uri ou = Uri.parse(ro);
                                                                    oh = ou.getHost() != null ? ou.getHost().toLowerCase(Locale.ROOT) : "";
                                                                }
                                                                if (ro.isEmpty() || oh.equals(sh)) {
                                                                    it.put("origin", pageOrigin);
                                                                }
                                                            }
                                                        } catch (Exception ignored) {
                                                        }
                                                        JSONObject existing = capturedStreams.get(u);
                                                        if (existing == null) {
                                                            capturedStreams.put(u, it);
                                                            scheduleProbe.schedule(it);
                                                        } else if (it.optBoolean("adSuspect", false) && !isStreamVerifiedReal(existing)) {
                                                            existing.put("adSuspect", true);
                                                            existing.put("probeStatus", "tiny_ad_clip");
                                                        }
                                                    }
                                                }
                                                JSONArray aArr = obj.optJSONArray("a");
                                                if (aArr != null) {
                                                    for (int i = 0; i < aArr.length() && capturedApis.size() < 20; i++) {
                                                        JSONObject it = aArr.optJSONObject(i);
                                                        if (it != null) capturedApis.add(it);
                                                    }
                                                }
                                                JSONArray eArr = obj.optJSONArray("e");
                                                if (eArr != null) {
                                                    for (int i = 0; i < eArr.length() && capturedEmbeds.size() < 12; i++) {
                                                        String em = eArr.optString(i, "");
                                                        if (isAllowedHttpUrl(em)) capturedEmbeds.add(em);
                                                    }
                                                }
                                                // Deliver staged real async MotionEvent taps until a VERIFIED real feature stream is captured
                                                // (dynamic ad MP4 banners NEVER stop clicking the real player below!)
                                                long tapNow = System.currentTimeMillis();
                                                if (!hasVerifiedRealRef[0]
                                                        && !pageCf
                                                        && !tapInFlightRef[0]
                                                        && realTapCountRef[0] < 6
                                                        && (tapNow - startedAt) >= 500L
                                                        && (lastRealTapAtRef[0] == 0L || (tapNow - lastRealTapAtRef[0]) >= 1200L)) {
                                                    int curW = wv.getWidth() > 0 ? wv.getWidth() : wPx;
                                                    int curH = wv.getHeight() > 0 ? wv.getHeight() : hPx;
                                                    JSONObject tapObj = obj.optJSONObject("tap");
                                                    float tapX = -1f;
                                                    float tapY = -1f;
                                                    String tapKind = "";
                                                    String tapLabel = "";
                                                    if (tapObj != null) {
                                                        double nx = tapObj.optDouble("nx", -1.0);
                                                        double ny = tapObj.optDouble("ny", -1.0);
                                                        tapKind = tapObj.optString("kind", "");
                                                        tapLabel = tapObj.optString("label", "");
                                                        if (nx >= 0.01 && nx <= 0.99 && ny >= 0.01 && ny <= 0.99) {
                                                            tapX = (float) (nx * curW);
                                                            tapY = (float) (ny * curH);
                                                        }
                                                    } else if (realTapCountRef[0] >= 1) {
                                                        tapX = curW * 0.5f;
                                                        tapY = curH * (realTapCountRef[0] % 2 == 1 ? 0.36f : 0.48f);
                                                        tapKind = "center_fallback";
                                                    }
                                                    if (tapX > 10f && tapY > 10f && tapX < (curW - 10f) && tapY < (curH - 10f)) {
                                                        dispatchRealTap(wv, tapX, tapY, settled, tapInFlightRef);
                                                        realTapCountRef[0] += 1;
                                                        lastRealTapAtRef[0] = tapNow;
                                                        if (tapKind.startsWith("saved_") && !savedGestureLoggedRef[0]) {
                                                            savedGestureLoggedRef[0] = true;
                                                            logs.add("已调用本站记忆播放手势（" + tapKind + (tapLabel.isEmpty() ? "" : ": " + tapLabel) + "）");
                                                        } else if (realTapCountRef[0] == 1) {
                                                            logs.add("已向后台播放器发送真实触摸手势（" + (tapKind.isEmpty() ? "auto" : tapKind) + " · " + Math.round(tapX * 100f / curW) + "%," + Math.round(tapY * 100f / curH) + "%）");
                                                        }
                                                    }
                                                }
                                            }
                                        } catch (Exception ignored) {
                                            // keep polling
                                        }

                                        long now = System.currentTimeMillis();
                                        if (verifiedRealStreamAt[0] > 0L && (now - verifiedRealStreamAt[0]) >= 650L) {
                                            finishSniff.run();
                                            return;
                                        }
                                        // Only fall back to an unverified stream after generous grace so real feature streams below still win
                                        long unknownGraceMs = fallbackIsMp4Ref[0] ? 5500L : 3800L;
                                        if (verifiedRealStreamAt[0] == 0L
                                                && fallbackUnknownStreamAt[0] > 0L
                                                && (now - fallbackUnknownStreamAt[0]) >= unknownGraceMs) {
                                            finishSniff.run();
                                            return;
                                        }
                                        // Give saved gesture taps enough time to trigger iframe playback before drilling away
                                        long initialDrillDelay = (savedGestureHint != null) ? 3600L : 2400L;
                                        boolean savedTapGraceMet = (savedGestureHint == null) || realTapCountRef[0] >= 2 || (now - startedAt) >= 4200L;
                                        // Multi-iframe universal embed drill-in continues even if only tiny ad clips appeared!
                                        boolean canDrillNext = embedDrillCountRef[0] == 0
                                                ? ((now - startedAt) >= initialDrillDelay && savedTapGraceMet)
                                                : (embedDrillCountRef[0] < 2 && (now - lastEmbedDrillAtRef[0]) >= 4200L);
                                        if (!hasVerifiedRealRef[0]
                                                && canDrillNext
                                                && firstChallengeAt[0] == 0L
                                                && !capturedEmbeds.isEmpty()) {
                                            String chosenEmbed = "";
                                            synchronized (capturedEmbeds) {
                                                for (String em : capturedEmbeds) {
                                                    if (isAllowedHttpUrl(em)
                                                            && !triedEmbeds.contains(em)
                                                            && Pattern.compile("(?:yaplay|parse|jx|artplayer|dplayer|ckplayer|vid=|embed|player|/e/|/v/|/play|stream|video)", Pattern.CASE_INSENSITIVE).matcher(em).find()) {
                                                        chosenEmbed = em;
                                                        break;
                                                    }
                                                }
                                                if (chosenEmbed.isEmpty() && (now - startedAt) >= 3400L) {
                                                    for (String em : capturedEmbeds) {
                                                        if (isAllowedHttpUrl(em) && !triedEmbeds.contains(em)) {
                                                            chosenEmbed = em;
                                                            break;
                                                        }
                                                    }
                                                }
                                            }
                                            if (!chosenEmbed.isEmpty()) {
                                                embedAutoLoaded[0] = true;
                                                embedDrillCountRef[0] += 1;
                                                lastEmbedDrillAtRef[0] = now;
                                                triedEmbeds.add(chosenEmbed);
                                                activeEmbedUrlRef[0] = chosenEmbed;
                                                realTapCountRef[0] = 0;
                                                lastRealTapAtRef[0] = 0L;
                                                // Ensure drilled-in player iframe always gets a fair grace window to init + click play
                                                long extendedDeadline = Math.min(startedAt + 20000L, Math.max(deadlineAtRef[0], now + 6500L));
                                                if (extendedDeadline > deadlineAtRef[0]) {
                                                    deadlineAtRef[0] = extendedDeadline;
                                                    if (timeoutHolder[0] != null) {
                                                        mainHandler.removeCallbacks(timeoutHolder[0]);
                                                        mainHandler.postDelayed(timeoutHolder[0], Math.max(500L, extendedDeadline - now));
                                                    }
                                                }
                                                logs.add("主页面未直出流，后台静默模板自动下钻播放器 #" + embedDrillCountRef[0] + "：" + chosenEmbed);
                                                Map<String, String> embedHdrs = new HashMap<>();
                                                embedHdrs.put("Referer", targetUrl);
                                                wv.loadUrl(chosenEmbed, embedHdrs);
                                            }
                                        }
                                        // Early exit if interactive CF challenge persists past 2.8s with no verified streams
                                        if (!hasVerifiedRealRef[0]
                                                && firstChallengeAt[0] > 0L
                                                && (now - firstChallengeAt[0]) >= 2800L) {
                                            challengeDetectedRef[0] = true;
                                            finishSniff.run();
                                            return;
                                        }
                                        if (now >= deadlineAtRef[0]) {
                                            finishSniff.run();
                                            return;
                                        }
                                        if (pollHolder[0] != null && !settled.get()) {
                                            mainHandler.postDelayed(pollHolder[0], 280L);
                                        }
                                    }
                                }
                        );
                    }
                };

                timeoutHolder[0] = new Runnable() {
                    @Override
                    public void run() {
                        finishSniff.run();
                    }
                };

                mainHandler.postDelayed(pollHolder[0], 300L);
                mainHandler.postDelayed(timeoutHolder[0], timeoutMs);
            }
        });
    }

    private static boolean isTrustedGitHubDownloadUrl(String rawUrl) {
        if (rawUrl == null) return false;
        try {
            URL u = new URL(rawUrl.trim());
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            String host = u.getHost();
            if (host == null) return false;
            String h = host.toLowerCase(Locale.ROOT);
            return "github.com".equals(h)
                    || h.endsWith(".github.com")
                    || h.endsWith(".githubusercontent.com");
        } catch (Exception e) {
            return false;
        }
    }

    private File getUpdatesCacheDir(boolean createIfMissing) throws Exception {
        Context ctx = getContext();
        if (ctx == null) {
            throw new Exception("应用上下文不可用");
        }
        File cacheDir = ctx.getCacheDir();
        File updatesDir = new File(cacheDir, "updates");
        if (createIfMissing && !updatesDir.exists() && !updatesDir.mkdirs()) {
            throw new Exception("无法创建更新缓存目录");
        }
        return updatesDir;
    }

    private File getUpdateApkFile() throws Exception {
        File updatesDir = getUpdatesCacheDir(true);
        File outFile = new File(updatesDir, UPDATE_APK_FILE_NAME);
        String baseCanonical = updatesDir.getCanonicalPath() + File.separator;
        String fileCanonical = outFile.getCanonicalPath();
        if (!fileCanonical.startsWith(baseCanonical)) {
            throw new Exception("无效的更新文件路径");
        }
        return outFile;
    }

    private long readCurrentVersionCode(Context ctx) {
        try {
            PackageManager pm = ctx.getPackageManager();
            PackageInfo info = pm.getPackageInfo(ctx.getPackageName(), 0);
            return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                    ? info.getLongVersionCode()
                    : info.versionCode;
        } catch (Exception ignored) {
            return -1L;
        }
    }

    private void recordInstallerLaunch() {
        lastInstallerLaunchAtMs = System.currentTimeMillis();
        try {
            Context ctx = getContext();
            if (ctx == null) return;
            SharedPreferences prefs = ctx.getSharedPreferences(UPDATE_PREFS_NAME, Context.MODE_PRIVATE);
            int nextLaunchCount = prefs.getInt(KEY_INSTALL_LAUNCH_COUNT, 0) + 1;
            long currentVersion = readCurrentVersionCode(ctx);
            SharedPreferences.Editor editor = prefs.edit()
                    .putInt(KEY_INSTALL_LAUNCH_COUNT, nextLaunchCount);
            if (currentVersion > 0L && prefs.getLong(KEY_LAST_SEEN_VERSION_CODE, -1L) <= 0L) {
                editor.putLong(KEY_LAST_SEEN_VERSION_CODE, currentVersion);
            }
            editor.apply();
        } catch (Exception ignored) {
            // keep silent
        }
    }

    private void cleanupOtherFilesInUpdatesDir(File keepFile) {
        try {
            File dir = keepFile.getParentFile();
            if (dir == null || !dir.isDirectory()) return;
            String baseCanonical = dir.getCanonicalPath() + File.separator;
            String keepName = keepFile.getName();
            File[] children = dir.listFiles();
            if (children == null) return;
            for (File child : children) {
                if (child == null || !child.isFile()) continue;
                String name = child.getName();
                if (keepName.equals(name)) continue;
                if (!name.endsWith(".apk") && !name.endsWith(".tmp") && !name.endsWith(".part")) {
                    continue;
                }
                try {
                    String childCanonical = child.getCanonicalPath();
                    if (!childCanonical.startsWith(baseCanonical)) continue;
                    //noinspection ResultOfMethodCallIgnored
                    child.delete();
                } catch (Exception ignored) {
                    // keep silent
                }
            }
        } catch (Exception ignored) {
            // keep silent
        }
    }

    private JSObject performSilentUpdateCacheCleanup(boolean force) {
        JSObject result = new JSObject();
        int deletedCount = 0;
        long freedBytes = 0L;
        boolean skipped = false;
        try {
            Context ctx = getContext();
            if (ctx == null || updateTransferInProgress.get()) {
                result.put("deletedCount", 0);
                result.put("freedBytes", 0L);
                result.put("skipped", true);
                return result;
            }
            long now = System.currentTimeMillis();
            SharedPreferences prefs = ctx.getSharedPreferences(UPDATE_PREFS_NAME, Context.MODE_PRIVATE);
            long currentVersion = readCurrentVersionCode(ctx);
            long lastSeenVersion = prefs.getLong(KEY_LAST_SEEN_VERSION_CODE, -1L);
            int completedCount = prefs.getInt(KEY_COMPLETED_INSTALL_COUNT, 0);
            int launchCount = prefs.getInt(KEY_INSTALL_LAUNCH_COUNT, 0);

            boolean versionBumped = lastSeenVersion > 0L && currentVersion > lastSeenVersion;
            if (versionBumped) {
                completedCount += 1;
            }

            SharedPreferences.Editor editor = prefs.edit();
            if (currentVersion > 0L && currentVersion != lastSeenVersion) {
                editor.putLong(KEY_LAST_SEEN_VERSION_CODE, currentVersion);
            }
            if (versionBumped) {
                editor.putInt(KEY_COMPLETED_INSTALL_COUNT, completedCount);
            }

            File updatesDir = getUpdatesCacheDir(false);
            boolean inGraceWindow = (lastInstallerLaunchAtMs > 0L)
                    && (now - lastInstallerLaunchAtMs < INSTALLER_GRACE_WINDOW_MS);

            boolean cycleDue = (completedCount >= CLEANUP_EVERY_N_INSTALLS)
                    || (launchCount >= CLEANUP_EVERY_N_INSTALLS)
                    || force;

            if (updatesDir.exists() && updatesDir.isDirectory()) {
                String baseCanonical = updatesDir.getCanonicalPath() + File.separator;
                File mainApk = new File(updatesDir, UPDATE_APK_FILE_NAME);
                boolean mainApkExpired = mainApk.exists()
                        && mainApk.isFile()
                        && (now - mainApk.lastModified() >= STALE_APK_MAX_AGE_MS);
                boolean shouldPurgeMainApk = (cycleDue || mainApkExpired) && !inGraceWindow;

                File[] children = updatesDir.listFiles();
                if (children != null) {
                    for (File child : children) {
                        if (child == null || !child.isFile()) continue;
                        String name = child.getName();
                        boolean shouldDelete = false;
                        if (UPDATE_TMP_FILE_NAME.equals(name)) {
                            shouldDelete = force || (now - child.lastModified() >= STALE_TMP_MAX_AGE_MS);
                        } else if (UPDATE_APK_FILE_NAME.equals(name)) {
                            shouldDelete = shouldPurgeMainApk;
                        } else if (name.endsWith(".tmp") || name.endsWith(".apk") || name.endsWith(".part")) {
                            shouldDelete = true;
                        }
                        if (!shouldDelete) continue;
                        try {
                            String childCanonical = child.getCanonicalPath();
                            if (!childCanonical.startsWith(baseCanonical)) continue;
                            long size = Math.max(0L, child.length());
                            if (child.delete()) {
                                deletedCount += 1;
                                freedBytes += size;
                            }
                        } catch (Exception ignored) {
                            // keep silent
                        }
                    }
                }

                if (shouldPurgeMainApk) {
                    editor.putInt(KEY_COMPLETED_INSTALL_COUNT, 0);
                    editor.putInt(KEY_INSTALL_LAUNCH_COUNT, 0);
                    editor.putLong(KEY_LAST_CLEANUP_AT_MS, now);
                } else if (cycleDue && inGraceWindow) {
                    skipped = true;
                }
            } else if (cycleDue && !inGraceWindow) {
                editor.putInt(KEY_COMPLETED_INSTALL_COUNT, 0);
                editor.putInt(KEY_INSTALL_LAUNCH_COUNT, 0);
                editor.putLong(KEY_LAST_CLEANUP_AT_MS, now);
            }

            editor.apply();
        } catch (Exception ignored) {
            skipped = true;
        }
        result.put("deletedCount", deletedCount);
        result.put("freedBytes", freedBytes);
        result.put("skipped", skipped);
        return result;
    }

    private void scheduleSilentUpdateCacheCleanup(final boolean force) {
        long now = System.currentTimeMillis();
        if (!force && (now - lastUpdateCleanupCheckAtMs < CLEANUP_MIN_CHECK_INTERVAL_MS)) {
            return;
        }
        if (updateTransferInProgress.get() || !updateCleanupRunning.compareAndSet(false, true)) {
            return;
        }
        lastUpdateCleanupCheckAtMs = now;
        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND);
                    performSilentUpdateCacheCleanup(force);
                } catch (Throwable ignored) {
                    // completely silent
                } finally {
                    updateCleanupRunning.set(false);
                }
            }
        }, "sf-update-cache-cleanup");
        worker.setDaemon(true);
        worker.start();
    }

    private static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.ROOT, "%02x", b));
        }
        return sb.toString();
    }

    private JSObject launchApkInstallerInternal(Activity activity, File apkFile) {
        JSObject ret = new JSObject();
        ret.put("downloaded", true);
        ret.put("fileName", apkFile.getName());
        if (activity == null || activity.isFinishing()) {
            ret.put("installedPromptOpened", false);
            ret.put("error", "activity_unavailable");
            return ret;
        }
        PackageManager pm = activity.getPackageManager();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !pm.canRequestPackageInstalls()) {
            Intent permIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
            permIntent.setData(Uri.parse("package:" + activity.getPackageName()));
            permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                activity.startActivity(permIntent);
            } catch (Exception ignored) {
                // ignore if settings screen unavailable
            }
            ret.put("needsPermission", true);
            ret.put("installedPromptOpened", false);
            return ret;
        }
        try {
            Uri contentUri = FileProvider.getUriForFile(
                    activity,
                    activity.getPackageName() + ".fileprovider",
                    apkFile
            );
            Intent installIntent = new Intent(Intent.ACTION_VIEW);
            installIntent.setDataAndType(contentUri, "application/vnd.android.package-archive");
            installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(installIntent);
            recordInstallerLaunch();
            ret.put("needsPermission", false);
            ret.put("installedPromptOpened", true);
            return ret;
        } catch (Exception e) {
            ret.put("installedPromptOpened", false);
            ret.put("error", e.getMessage() != null ? e.getMessage() : "拉起安装器失败");
            return ret;
        }
    }

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        try {
            Activity activity = getActivity();
            String pkg = activity != null ? activity.getPackageName() : getContext().getPackageName();
            PackageManager pm = getContext().getPackageManager();
            PackageInfo info = pm.getPackageInfo(pkg, 0);
            long versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                    ? info.getLongVersionCode()
                    : info.versionCode;
            scheduleSilentUpdateCacheCleanup(false);
            JSObject ret = new JSObject();
            ret.put("packageName", pkg);
            ret.put("versionName", info.versionName != null ? info.versionName : "0.0.0");
            ret.put("versionCode", versionCode);
            ret.put("isNative", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject(e.getMessage() != null ? e.getMessage() : "读取应用版本失败");
        }
    }

    @PluginMethod
    public void cleanupUpdateCache(final PluginCall call) {
        final boolean force = call.getBoolean("force", false);
        if (updateTransferInProgress.get() || !updateCleanupRunning.compareAndSet(false, true)) {
            JSObject skipped = new JSObject();
            skipped.put("deletedCount", 0);
            skipped.put("freedBytes", 0L);
            skipped.put("skipped", true);
            call.resolve(skipped);
            return;
        }
        lastUpdateCleanupCheckAtMs = System.currentTimeMillis();
        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                JSObject res;
                try {
                    Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND);
                    res = performSilentUpdateCacheCleanup(force);
                } catch (Throwable ignored) {
                    res = new JSObject();
                    res.put("deletedCount", 0);
                    res.put("freedBytes", 0L);
                    res.put("skipped", true);
                } finally {
                    updateCleanupRunning.set(false);
                }
                final JSObject finalRes = res;
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        call.resolve(finalRes);
                    }
                });
            }
        }, "sf-update-cache-cleanup");
        worker.setDaemon(true);
        worker.start();
    }

    @PluginMethod
    public void installDownloadedApk(PluginCall call) {
        final Activity activity = getActivity();
        try {
            File apkFile = getUpdateApkFile();
            if (!apkFile.exists() || apkFile.length() < 1024) {
                call.reject("未找到已下载的更新安装包，请重新下载");
                return;
            }
            call.resolve(launchApkInstallerInternal(activity, apkFile));
        } catch (Exception e) {
            call.reject(e.getMessage() != null ? e.getMessage() : "安装失败");
        }
    }

    @PluginMethod
    public void downloadAndInstallApk(final PluginCall call) {
        final String startUrl = call.getString("url", "");
        final String expectedShaRaw = call.getString("sha256", "");
        final String expectedSha = expectedShaRaw != null ? expectedShaRaw.trim().toLowerCase(Locale.ROOT) : "";
        if (!isTrustedGitHubDownloadUrl(startUrl)) {
            call.reject("仅允许从受信任的 GitHub HTTPS 地址下载更新包");
            return;
        }
        final Activity activity = getActivity();
        if (!updateTransferInProgress.compareAndSet(false, true)) {
            call.reject("正在下载更新包，请稍候");
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection conn = null;
                InputStream in = null;
                FileOutputStream out = null;
                File tempFile = null;
                try {
                    File finalFile = getUpdateApkFile();
                    tempFile = new File(finalFile.getParentFile(), UPDATE_TMP_FILE_NAME);
                    String currentUrl = startUrl;
                    int redirects = 0;
                    while (true) {
                        if (!isTrustedGitHubDownloadUrl(currentUrl)) {
                            throw new Exception("重定向地址不在受信任的 GitHub 域名范围内");
                        }
                        conn = ProxyRouter.openConnection(new URL(currentUrl), true);
                        conn.setInstanceFollowRedirects(false);
                        conn.setConnectTimeout(15000);
                        conn.setReadTimeout(30000);
                        conn.setRequestProperty("User-Agent", "CloudStreamForge-Updater");
                        conn.setRequestProperty("Accept", "application/octet-stream, */*");
                        int code = conn.getResponseCode();
                        if (code == HttpURLConnection.HTTP_MOVED_PERM
                                || code == HttpURLConnection.HTTP_MOVED_TEMP
                                || code == HttpURLConnection.HTTP_SEE_OTHER
                                || code == 307 || code == 308) {
                            String loc = conn.getHeaderField("Location");
                            conn.disconnect();
                            conn = null;
                            if (loc == null || loc.trim().isEmpty() || redirects >= 6) {
                                throw new Exception("更新包下载重定向异常");
                            }
                            currentUrl = new URL(new URL(currentUrl), loc.trim()).toString();
                            redirects++;
                            continue;
                        }
                        if (code < 200 || code >= 300) {
                            throw new Exception("下载失败 (HTTP " + code + ")");
                        }
                        break;
                    }

                    long parsedTotal = -1L;
                    try {
                        String clHeader = conn.getHeaderField("Content-Length");
                        if (clHeader != null && !clHeader.trim().isEmpty()) {
                            parsedTotal = Long.parseLong(clHeader.trim());
                        }
                    } catch (Exception ignored) {
                        parsedTotal = conn.getContentLength();
                    }
                    final long totalBytes = parsedTotal;
                    in = new BufferedInputStream(conn.getInputStream());
                    out = new FileOutputStream(tempFile);
                    MessageDigest digest = MessageDigest.getInstance("SHA-256");
                    byte[] buffer = new byte[16384];
                    long downloaded = 0L;
                    long lastEmitMs = 0L;
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        out.write(buffer, 0, read);
                        digest.update(buffer, 0, read);
                        downloaded += read;
                        long now = System.currentTimeMillis();
                        if (now - lastEmitMs >= 160L || (totalBytes > 0 && downloaded >= totalBytes)) {
                            lastEmitMs = now;
                            final JSObject prog = new JSObject();
                            prog.put("downloaded", downloaded);
                            prog.put("total", totalBytes);
                            prog.put("percent", totalBytes > 0 ? Math.min(100, Math.round((downloaded * 100f) / totalBytes)) : -1);
                            mainHandler.post(new Runnable() {
                                @Override
                                public void run() {
                                    notifyListeners("appUpdateProgress", prog);
                                }
                            });
                        }
                    }
                    out.flush();
                    out.close();
                    out = null;
                    in.close();
                    in = null;
                    conn.disconnect();
                    conn = null;

                    if (downloaded < 4096) {
                        throw new Exception("下载的安装包体积异常，请重试");
                    }
                    String actualSha = bytesToHex(digest.digest());
                    if (!expectedSha.isEmpty() && expectedSha.matches("^[a-f0-9]{64}$") && !expectedSha.equals(actualSha)) {
                        throw new Exception("安装包校验失败（SHA-256 不一致），已取消安装");
                    }
                    if (finalFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        finalFile.delete();
                    }
                    if (!tempFile.renameTo(finalFile)) {
                        throw new Exception("保存更新安装包失败");
                    }
                    tempFile = null;
                    cleanupOtherFilesInUpdatesDir(finalFile);

                    final File readyApk = finalFile;
                    final String verifiedSha = actualSha;
                    final long finalSize = downloaded;
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            JSObject res = launchApkInstallerInternal(activity, readyApk);
                            res.put("sha256", verifiedSha);
                            res.put("sizeBytes", finalSize);
                            call.resolve(res);
                        }
                    });
                } catch (final Exception e) {
                    if (tempFile != null && tempFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        tempFile.delete();
                    }
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            call.reject(e.getMessage() != null ? e.getMessage() : "下载更新失败");
                        }
                    });
                } finally {
                    try {
                        if (out != null) out.close();
                    } catch (Exception ignored) {
                    }
                    try {
                        if (in != null) in.close();
                    } catch (Exception ignored) {
                    }
                    if (conn != null) conn.disconnect();
                    updateTransferInProgress.set(false);
                }
            }
        }).start();
    }

    private int[] computeScreenDockRect(double cssX, double cssY, double cssW, double cssH, double cssFullH, double cssOffsetY) {
        Context ctx = getContext();
        float density = (ctx != null) ? ctx.getResources().getDisplayMetrics().density : 1f;
        int originX = 0;
        int originY = 0;
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                WebView wv = getBridge().getWebView();
                int[] loc = new int[2];
                wv.getLocationOnScreen(loc);
                originX = loc[0];
                originY = loc[1];
                density = wv.getResources().getDisplayMetrics().density;
            }
        } catch (Exception ignored) {
        }
        int sx = originX + (int) Math.round(cssX * density);
        int sy = originY + (int) Math.round(cssY * density);
        int sw = Math.max(0, (int) Math.round(cssW * density));
        int sh = Math.max(0, (int) Math.round(cssH * density));
        int sFullH = Math.max(sh, (int) Math.round(cssFullH * density));
        int sOffY = (int) Math.round(cssOffsetY * density);
        return new int[]{sx, sy, sw, sh, sFullH, sOffY};
    }

    @PluginMethod
    public void isFloatingPipRunning(PluginCall call) {
        Context ctx = getContext();
        boolean canDraw = Build.VERSION.SDK_INT < Build.VERSION_CODES.M
                || (ctx != null && Settings.canDrawOverlays(ctx));
        JSObject ret = new JSObject();
        ret.put("running", FloatingPipService.isRunning());
        ret.put("ready", FloatingPipService.isReady());
        ret.put("revealed", FloatingPipService.isRevealed());
        ret.put("mode", FloatingPipService.getMode());
        ret.put("playing", FloatingPipService.isPlayingState());
        ret.put("canDrawOverlays", canDraw);
        ret.put("muted", FloatingPipService.isMutedState());
        ret.put("positionMs", FloatingPipService.getCurrentPositionMs());
        ret.put("durationMs", FloatingPipService.getDurationMs());
        ret.put("videoWidth", FloatingPipService.getVideoWidth());
        ret.put("videoHeight", FloatingPipService.getVideoHeight());
        ret.put("usingWebViewRelay", FloatingPipService.isUsingWebViewRelay());
        String curUrl = FloatingPipService.getCurrentUrl();
        if (!curUrl.isEmpty()) {
            ret.put("url", curUrl);
        }
        String lastErr = FloatingPipService.getLastError();
        if (!lastErr.isEmpty()) {
            ret.put("error", lastErr);
        }
        ret.put("androidSdk", Build.VERSION.SDK_INT);
        ret.put("androidRelease", Build.VERSION.RELEASE != null ? Build.VERSION.RELEASE : "");
        ret.put("subtitleEnabled", FloatingPipService.isSubtitleEnabled());
        ret.put("subtitleMode", FloatingPipService.getSubtitleMode());
        ret.put("subtitleFontSize", FloatingPipService.getSubtitleFontSize());
        ret.put("subtitleEnginePref", FloatingPipService.getSubtitleEnginePref());
        ret.put("subtitleCloudProvider", FloatingPipService.getSubtitleCloudProvider());
        ret.put("subtitleActiveEngine", FloatingPipService.getSubtitleActiveEngine());
        ret.put("subtitleJa", FloatingPipService.getSubtitleJa());
        ret.put("subtitleZh", FloatingPipService.getSubtitleZh());
        ret.put("subtitleStatus", FloatingPipService.getSubtitleStatus());
        ret.put("subtitleEngine", FloatingPipService.getSubtitleEngine());
        ret.put("subtitleSeq", FloatingPipService.getSubtitleSeq());
        ret.put("subtitleSyncEnabled", FloatingPipService.isSubtitleSyncEnabled());
        ret.put("subtitleKaraokeEnabled", FloatingPipService.isSubtitleKaraokeEnabled());
        ret.put("subtitleSyncBuffering", FloatingPipService.isSubtitleSyncBuffering());
        ret.put("subtitleSyncLeadMs", FloatingPipService.getSubtitleSyncLeadMs());
        ret.put("subtitleMeasuredLatencyMs", FloatingPipService.getSubtitleMeasuredLatencyMs());
        ret.put("subtitleKaraokeProgress", FloatingPipService.getSubtitleKaraokeProgress());
        ret.put("subtitleSherpaAvailable", SherpaLocalRecognizer.isLibraryAvailable());
        ret.put("subtitleModelDownloaded", ctx != null && SherpaLocalRecognizer.isModelDownloaded(ctx));
        ret.put("subtitleModelDownloading", SherpaLocalRecognizer.isDownloading());
        ret.put("subtitleModelProgress", SherpaLocalRecognizer.getDownloadProgress());
        ret.put("subtitleModelStatus", SherpaLocalRecognizer.getDownloadStatus());
        ret.put("subtitleModelSizeBytes", ctx != null ? SherpaLocalRecognizer.getDownloadedSizeBytes(ctx) : 0L);
        call.resolve(ret);
    }

    @PluginMethod
    public void setFloatingPipSubtitle(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", false);
        String mode = call.getString("mode", FloatingPipService.getSubtitleMode());
        String fontSize = call.getString("fontSize", FloatingPipService.getSubtitleFontSize());
        String enginePref = call.getString("enginePref", FloatingPipService.getSubtitleEnginePref());
        String cloudProvider = call.getString("cloudProvider", FloatingPipService.getSubtitleCloudProvider());
        String cloudEndpoint = call.hasOption("cloudEndpoint")
                ? call.getString("cloudEndpoint", "")
                : FloatingPipService.getSubtitleCloudEndpoint();
        boolean syncEnabled = call.hasOption("syncEnabled")
                ? call.getBoolean("syncEnabled", true)
                : FloatingPipService.isSubtitleSyncEnabled();
        boolean karaokeEnabled = call.hasOption("karaokeEnabled")
                ? call.getBoolean("karaokeEnabled", true)
                : FloatingPipService.isSubtitleKaraokeEnabled();
        boolean ok = FloatingPipService.setSubtitleConfigStatic(
                enabled,
                mode,
                fontSize,
                enginePref,
                cloudProvider,
                cloudEndpoint,
                syncEnabled,
                karaokeEnabled
        );
        JSObject ret = new JSObject();
        ret.put("ok", ok);
        ret.put("enabled", FloatingPipService.isSubtitleEnabled());
        ret.put("mode", FloatingPipService.getSubtitleMode());
        ret.put("fontSize", FloatingPipService.getSubtitleFontSize());
        ret.put("enginePref", FloatingPipService.getSubtitleEnginePref());
        ret.put("cloudProvider", FloatingPipService.getSubtitleCloudProvider());
        ret.put("syncEnabled", FloatingPipService.isSubtitleSyncEnabled());
        ret.put("karaokeEnabled", FloatingPipService.isSubtitleKaraokeEnabled());
        call.resolve(ret);
    }

    @PluginMethod
    public void skipSubtitleSyncWait(PluginCall call) {
        FloatingPipService.skipSubtitleSyncWaitStatic();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void manageSubtitleModel(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("Context unavailable");
            return;
        }
        String action = call.getString("action", "status");
        if ("download".equalsIgnoreCase(action)) {
            SherpaLocalRecognizer.startModelDownload(ctx);
        } else if ("cancel".equalsIgnoreCase(action)) {
            SherpaLocalRecognizer.cancelDownload(ctx);
        } else if ("delete".equalsIgnoreCase(action)) {
            SherpaLocalRecognizer.deleteModel(ctx);
            FloatingPipService.notifySubtitleModelChangedStatic();
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("androidSdk", Build.VERSION.SDK_INT);
        ret.put("androidRelease", Build.VERSION.RELEASE != null ? Build.VERSION.RELEASE : "");
        ret.put("sherpaAvailable", SherpaLocalRecognizer.isLibraryAvailable());
        ret.put("downloaded", SherpaLocalRecognizer.isModelDownloaded(ctx));
        ret.put("downloading", SherpaLocalRecognizer.isDownloading());
        ret.put("progress", SherpaLocalRecognizer.getDownloadProgress());
        ret.put("status", SherpaLocalRecognizer.getDownloadStatus());
        ret.put("sizeBytes", SherpaLocalRecognizer.getDownloadedSizeBytes(ctx));
        call.resolve(ret);
    }

    @PluginMethod
    public void transcribeSubtitlePcm(final PluginCall call) {
        final Context ctx = getContext();
        final String pcmBase64 = call.getString("pcmBase64", "");
        final String enginePref = call.getString("enginePref", LiveSubtitleEngine.PREF_AUTO);
        final String cloudProvider = call.getString("cloudProvider", LiveSubtitleEngine.CLOUD_PROVIDER_FREE);
        final String cloudEndpoint = call.getString("cloudEndpoint", "");
        final String prevContext = call.getString("prevContext", "");
        if (pcmBase64 == null || pcmBase64.isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("ja", "");
            empty.put("zh", "");
            call.resolve(empty);
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    byte[] pcmBytes = Base64.decode(pcmBase64, Base64.DEFAULT);
                    org.json.JSONObject res = LiveSubtitleEngine.transcribeSinglePcm16Static(
                            ctx,
                            pcmBytes,
                            enginePref,
                            cloudProvider,
                            cloudEndpoint,
                            prevContext
                    );
                    JSObject ret = new JSObject();
                    ret.put("ja", res.optString("ja", ""));
                    ret.put("zh", res.optString("zh", ""));
                    ret.put("engine", res.optString("engine", ""));
                    if (res.has("error")) {
                        ret.put("error", res.optString("error", ""));
                    }
                    call.resolve(ret);
                } catch (Exception e) {
                    JSObject ret = new JSObject();
                    ret.put("ja", "");
                    ret.put("zh", "");
                    ret.put("error", "识别失败：" + (e.getMessage() != null ? e.getMessage() : "未知错误"));
                    call.resolve(ret);
                }
            }
        }, "SubtitlePcmBridge").start();
    }

    @PluginMethod
    public void revealFloatingPip(PluginCall call) {
        Context ctx = getContext();
        if (ctx != null && FloatingPipService.isRunning()) {
            boolean hasMuted = call.hasOption("muted");
            boolean mutedVal = call.getBoolean("muted", false);
            int posMs = call.hasOption("positionMs") ? Math.max(0, call.getInt("positionMs", 0)) : -1;
            if (!FloatingPipService.revealFromWarmupStatic(hasMuted, mutedVal, posMs)) {
                try {
                    Intent svc = new Intent(ctx, FloatingPipService.class);
                    svc.setAction(FloatingPipService.ACTION_REVEAL);
                    if (hasMuted) {
                        svc.putExtra(FloatingPipService.EXTRA_MUTED, mutedVal);
                    }
                    if (posMs >= 0) {
                        svc.putExtra(FloatingPipService.EXTRA_START_MS, posMs);
                    }
                    ctx.startService(svc);
                } catch (Exception ignored) {
                }
            }
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void setFloatingPipMode(PluginCall call) {
        final String mode = FloatingPipService.MODE_DOCKED.equals(call.getString("mode", ""))
                ? FloatingPipService.MODE_DOCKED
                : FloatingPipService.MODE_OVERLAY;
        final int overlayWidthDp = Math.max(0, Math.min(480, call.getInt("overlayWidthDp", 0)));
        final boolean hasRect = call.hasOption("width") && call.hasOption("height");
        final int radiusDp = Math.max(0, call.getInt("radiusDp", 0));
        final boolean visible = call.getBoolean("visible", true);

        final double cssX = hasRect ? call.getDouble("x", 0.0) : 0.0;
        final double cssY = hasRect ? call.getDouble("y", 0.0) : 0.0;
        final double cssW = hasRect ? call.getDouble("width", 0.0) : 0.0;
        final double cssH = hasRect ? call.getDouble("height", 0.0) : 0.0;
        final double cssFullH = hasRect ? call.getDouble("fullHeight", cssH) : 0.0;
        final double cssOffY = hasRect ? call.getDouble("offsetY", 0.0) : 0.0;

        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (hasRect) {
                    int[] r = computeScreenDockRect(cssX, cssY, cssW, cssH, cssFullH, cssOffY);
                    FloatingPipService.setModeStatic(mode, true, r[0], r[1], r[2], r[3], r[4], r[5], radiusDp, visible, overlayWidthDp);
                } else {
                    FloatingPipService.setModeStatic(mode, false, 0, 0, 0, 0, 0, 0, radiusDp, visible, overlayWidthDp);
                }
            }
        });
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("mode", mode);
        call.resolve(ret);
    }

    @PluginMethod
    public void updateFloatingPipBounds(PluginCall call) {
        final double cssX = call.getDouble("x", 0.0);
        final double cssY = call.getDouble("y", 0.0);
        final double cssW = call.getDouble("width", 0.0);
        final double cssH = call.getDouble("height", 0.0);
        final double cssFullH = call.getDouble("fullHeight", cssH);
        final double cssOffY = call.getDouble("offsetY", 0.0);
        final int radiusDp = Math.max(0, call.getInt("radiusDp", 0));
        final boolean visible = call.getBoolean("visible", true);

        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                int[] r = computeScreenDockRect(cssX, cssY, cssW, cssH, cssFullH, cssOffY);
                FloatingPipService.updateDockedBoundsStatic(r[0], r[1], r[2], r[3], r[4], r[5], radiusDp, visible);
            }
        });
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void controlFloatingPip(PluginCall call) {
        String action = call.getString("action", "toggle");
        long posMs = call.hasOption("positionMs") ? Math.max(0L, (long) call.getInt("positionMs", 0)) : -1L;
        boolean ok = FloatingPipService.controlPlaybackStatic(action, posMs);
        JSObject ret = new JSObject();
        ret.put("ok", ok);
        call.resolve(ret);
    }

    @PluginMethod
    public void setFloatingPipMuted(PluginCall call) {
        final boolean muted = call.getBoolean("muted", false);
        Context ctx = getContext();
        if (!FloatingPipService.setMutedStatic(muted) && ctx != null && FloatingPipService.isRunning()) {
            try {
                Intent svc = new Intent(ctx, FloatingPipService.class);
                svc.setAction(FloatingPipService.ACTION_SET_MUTED);
                svc.putExtra(FloatingPipService.EXTRA_MUTED, muted);
                ctx.startService(svc);
            } catch (Exception ignored) {
            }
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("muted", muted);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestOverlayPermission(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("Context unavailable");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(ctx)) {
            try {
                Intent intent = new Intent(
                        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + ctx.getPackageName())
                );
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(intent);
            } catch (Exception e) {
                call.reject("无法打开悬浮窗权限设置页: " + e.getMessage());
                return;
            }
        }
        JSObject ret = new JSObject();
        ret.put("canDrawOverlays", Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(ctx));
        call.resolve(ret);
    }

    @PluginMethod
    public void startFloatingPip(final PluginCall call) {
        final Context ctx = getContext();
        if (ctx == null) {
            call.reject("Context unavailable");
            return;
        }
        final String streamUrl = call.getString("url", "").trim();
        if (!isAllowedHttpUrl(streamUrl)) {
            call.reject("Only http/https stream URLs are allowed");
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(ctx)) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    Toast.makeText(ctx, "请先开启「显示在其他应用上层」权限后再点桌面悬浮", Toast.LENGTH_LONG).show();
                }
            });
            try {
                Intent permIntent = new Intent(
                        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + ctx.getPackageName())
                );
                permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(permIntent);
            } catch (Exception ignored) {
                // ignore if device lacks settings screen
            }
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("needsPermission", true);
            ret.put("canDrawOverlays", false);
            call.resolve(ret);
            return;
        }

        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                Intent svc = new Intent(ctx, FloatingPipService.class);
                svc.setAction(FloatingPipService.ACTION_START);
                svc.putExtra(FloatingPipService.EXTRA_STREAM_URL, streamUrl);
                svc.putExtra(FloatingPipService.EXTRA_STREAM_TYPE, call.getString("streamType", ""));
                svc.putExtra(FloatingPipService.EXTRA_TITLE, call.getString("title", "悬浮试播"));
                svc.putExtra(FloatingPipService.EXTRA_REFERER, call.getString("referer", ""));
                svc.putExtra(FloatingPipService.EXTRA_ORIGIN, call.getString("origin", ""));
                svc.putExtra(FloatingPipService.EXTRA_PAGE_URL, call.getString("pageUrl", ""));
                svc.putExtra(FloatingPipService.EXTRA_USER_AGENT, call.getString("userAgent", MOBILE_UA));
                svc.putExtra(FloatingPipService.EXTRA_COOKIE, call.getString("cookie", ""));
                svc.putExtra(FloatingPipService.EXTRA_MUTED, call.getBoolean("muted", false));
                svc.putExtra(FloatingPipService.EXTRA_START_MS, Math.max(0, call.getInt("startPositionMs", 0)));
                svc.putExtra(FloatingPipService.EXTRA_WIDTH_DP, Math.max(164, Math.min(480, call.getInt("widthDp", 250))));
                String reqMode = call.getString("mode", FloatingPipService.MODE_OVERLAY);
                svc.putExtra(FloatingPipService.EXTRA_MODE, reqMode);
                svc.putExtra(FloatingPipService.EXTRA_WARMUP, call.getBoolean("warmup", false));
                svc.putExtra(FloatingPipService.EXTRA_USE_PROXY, call.getBoolean("useProxy", true));

                if (call.hasOption("width") && call.hasOption("height")) {
                    double cssX = call.getDouble("x", 0.0);
                    double cssY = call.getDouble("y", 0.0);
                    double cssW = call.getDouble("width", 0.0);
                    double cssH = call.getDouble("height", 0.0);
                    double cssFullH = call.getDouble("fullHeight", cssH);
                    double cssOffY = call.getDouble("offsetY", 0.0);
                    int[] r = computeScreenDockRect(cssX, cssY, cssW, cssH, cssFullH, cssOffY);
                    svc.putExtra(FloatingPipService.EXTRA_DOCK_X, r[0]);
                    svc.putExtra(FloatingPipService.EXTRA_DOCK_Y, r[1]);
                    svc.putExtra(FloatingPipService.EXTRA_DOCK_W, r[2]);
                    svc.putExtra(FloatingPipService.EXTRA_DOCK_H, r[3]);
                    svc.putExtra(FloatingPipService.EXTRA_DOCK_FULL_H, r[4]);
                    svc.putExtra(FloatingPipService.EXTRA_DOCK_OFFSET_Y, r[5]);
                    svc.putExtra(FloatingPipService.EXTRA_DOCK_RADIUS_DP, Math.max(0, call.getInt("radiusDp", 0)));
                    svc.putExtra(FloatingPipService.EXTRA_DOCK_VISIBLE, call.getBoolean("visible", true));
                }

                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        ctx.startForegroundService(svc);
                    } else {
                        ctx.startService(svc);
                    }
                    JSObject ret = new JSObject();
                    ret.put("started", true);
                    ret.put("needsPermission", false);
                    ret.put("canDrawOverlays", true);
                    call.resolve(ret);
                } catch (Exception e) {
                    call.reject("启动屏幕悬浮窗失败: " + e.getMessage());
                }
            }
        });
    }

    @PluginMethod
    public void stopFloatingPip(PluginCall call) {
        boolean lastMuted = FloatingPipService.isMutedState();
        int lastPositionMs = FloatingPipService.getCurrentPositionMs();
        Context ctx = getContext();
        if (ctx != null) {
            try {
                Intent svc = new Intent(ctx, FloatingPipService.class);
                svc.setAction(FloatingPipService.ACTION_STOP);
                ctx.startService(svc);
            } catch (Exception ignored) {
                try {
                    ctx.stopService(new Intent(ctx, FloatingPipService.class));
                } catch (Exception ignored2) {
                }
            }
        }
        JSObject ret = new JSObject();
        ret.put("stopped", true);
        ret.put("muted", lastMuted);
        ret.put("positionMs", lastPositionMs);
        call.resolve(ret);
    }

    private WebViewStreamRelay getOrCreatePluginStreamRelay(Context ctx) {
        WebViewStreamRelay relay = pluginStreamRelay;
        if (relay != null) return relay;
        synchronized (pluginRelayLock) {
            if (pluginStreamRelay == null) {
                pluginStreamRelay = new WebViewStreamRelay(ctx.getApplicationContext());
            }
            return pluginStreamRelay;
        }
    }

    @PluginMethod
    public void webViewFetch(final PluginCall call) {
        final Context ctx = getContext();
        if (ctx == null) {
            call.reject("Context unavailable");
            return;
        }
        final String targetUrl = call.getString("url", "").trim();
        if (!isAllowedHttpUrl(targetUrl)) {
            call.reject("Only http/https URLs are allowed");
            return;
        }
        final String baseUrl = call.getString("baseUrl", "").trim();
        final String userAgent = call.getString("userAgent", MOBILE_UA);
        final String rangeHeader = call.getString("range", "");
        final String responseType = call.getString("responseType", "text");
        final int timeoutMs = Math.max(5000, Math.min(25000, call.getInt("timeoutMs", 15000)));
        final boolean wantBinary = "arraybuffer".equalsIgnoreCase(responseType)
                || "blob".equalsIgnoreCase(responseType);

        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    WebViewStreamRelay relay = getOrCreatePluginStreamRelay(ctx);
                    String reqId = relay.allocateRequestId();
                    WebViewStreamRelay.RelayResult res = relay.fetch(
                            reqId,
                            targetUrl,
                            baseUrl,
                            userAgent,
                            (rangeHeader != null && !rangeHeader.trim().isEmpty()) ? rangeHeader.trim() : null,
                            null,
                            timeoutMs
                    );
                    JSObject ret = new JSObject();
                    if (res == null) {
                        ret.put("status", 0);
                        ret.put("url", targetUrl);
                        ret.put("error", "webview_relay_null");
                        ret.put("data", "");
                        call.resolve(ret);
                        return;
                    }
                    ret.put("status", res.status);
                    ret.put("url", (res.finalUrl != null && !res.finalUrl.isEmpty()) ? res.finalUrl : targetUrl);
                    ret.put("contentType", res.contentType != null ? res.contentType : "");
                    if (res.contentRange != null && !res.contentRange.isEmpty()) {
                        ret.put("contentRange", res.contentRange);
                    }
                    if (res.acceptRanges != null && !res.acceptRanges.isEmpty()) {
                        ret.put("acceptRanges", res.acceptRanges);
                    }
                    if (res.error != null && !res.error.isEmpty()) {
                        ret.put("error", res.error);
                    }
                    byte[] body = res.body != null ? res.body : new byte[0];
                    if (wantBinary) {
                        ret.put("data", body.length > 0 ? Base64.encodeToString(body, Base64.NO_WRAP) : "");
                    } else {
                        ret.put("data", body.length > 0 ? new String(body, StandardCharsets.UTF_8) : "");
                    }
                    call.resolve(ret);
                } catch (Throwable t) {
                    call.reject(t.getMessage() != null ? t.getMessage() : "webViewFetch failed");
                }
            }
        }, "sf-plugin-wv-fetch");
        worker.setDaemon(true);
        worker.start();
    }

    @PluginMethod
    public void configureProxy(final PluginCall call) {
        final Context ctx = getContext();
        boolean enabled = call.getBoolean("enabled", false);
        String host = call.getString("host", "127.0.0.1");
        int port = call.getInt("port", 10808);
        String username = call.getString("username", "");
        String password = call.getString("password", "");
        List<String> directHosts = new ArrayList<>();
        JSArray arr = call.getArray("directHosts");
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                String h = arr.optString(i, "").trim();
                if (!h.isEmpty()) directHosts.add(h);
            }
        }
        ProxyRouter.configure(ctx, enabled, host, port, username, password, directHosts);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("enabled", ProxyRouter.isEnabled());
        ret.put("host", ProxyRouter.getHost());
        ret.put("port", ProxyRouter.getPort());
        ret.put("directHostCount", directHosts.size());
        call.resolve(ret);
    }

    @PluginMethod
    public void getProxyConfig(final PluginCall call) {
        ProxyRouter.init(getContext());
        JSObject ret = new JSObject();
        ret.put("enabled", ProxyRouter.isEnabled());
        ret.put("host", ProxyRouter.getHost());
        ret.put("port", ProxyRouter.getPort());
        ret.put("username", ProxyRouter.getUsername());
        JSArray hostsArr = new JSArray();
        for (String h : ProxyRouter.getDirectHostsCopy()) {
            hostsArr.put(h);
        }
        ret.put("directHosts", hostsArr);
        call.resolve(ret);
    }

    @PluginMethod
    public void testProxy(final PluginCall call) {
        final String host = call.getString("host", ProxyRouter.getHost());
        final int port = call.getInt("port", ProxyRouter.getPort());
        final String username = call.getString("username", "");
        final String password = call.getString("password", "");
        final int timeoutMs = Math.max(1500, Math.min(12000, call.getInt("timeoutMs", 5000)));

        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                ProxyRouter.TestResult res = ProxyRouter.testSocks5Handshake(
                        host, port, username, password, timeoutMs);
                JSObject ret = new JSObject();
                ret.put("ok", res.ok);
                ret.put("latencyMs", res.latencyMs);
                ret.put("message", res.message);
                if (res.authMethod != null) {
                    ret.put("authMethod", res.authMethod);
                }
                call.resolve(ret);
            }
        }, "sf-proxy-test");
        worker.setDaemon(true);
        worker.start();
    }

    private static void applyHttpRequestMethod(HttpURLConnection conn, String method) throws Exception {
        String upper = method != null ? method.trim().toUpperCase(Locale.ROOT) : "GET";
        try {
            conn.setRequestMethod(upper);
            return;
        } catch (java.net.ProtocolException pe) {
            if (!"PATCH".equals(upper)) {
                throw pe;
            }
        }
        // Android's HttpURLConnection rejects PATCH; mutate underlying method field (and delegate if wrapped)
        boolean patched = setHttpMethodField(conn, "PATCH");
        if (!patched) {
            conn.setRequestMethod("POST");
            conn.setRequestProperty("X-HTTP-Method-Override", "PATCH");
        }
    }

    private static boolean setHttpMethodField(Object target, String method) {
        if (target == null) return false;
        boolean updated = false;
        Class<?> cls = target.getClass();
        while (cls != null && cls != Object.class) {
            try {
                java.lang.reflect.Field f = cls.getDeclaredField("method");
                f.setAccessible(true);
                if (f.getType() == String.class) {
                    f.set(target, method);
                    updated = true;
                }
            } catch (Throwable ignored) {}
            cls = cls.getSuperclass();
        }
        try {
            java.lang.reflect.Field df = target.getClass().getDeclaredField("delegate");
            df.setAccessible(true);
            Object delegate = df.get(target);
            if (delegate != null && delegate != target) {
                if (setHttpMethodField(delegate, method)) {
                    updated = true;
                }
            }
        } catch (Throwable ignored) {}
        return updated;
    }

    @PluginMethod
    public void proxyHttpRequest(final PluginCall call) {
        ProxyRouter.init(getContext());
        final String targetUrl = call.getString("url", "").trim();
        if (!isAllowedHttpUrl(targetUrl)) {
            call.reject("Only http/https URLs are allowed");
            return;
        }
        final String method = call.getString("method", "GET").trim().toUpperCase(Locale.ROOT);
        final boolean useProxy = call.getBoolean("useProxy", true);
        final String responseType = call.getString("responseType", "text");
        final int connectTimeout = Math.max(2000, Math.min(30000, call.getInt("connectTimeout", 10000)));
        final int readTimeout = Math.max(2000, Math.min(35000, call.getInt("readTimeout", 15000)));
        final boolean followRedirects = call.getBoolean("followRedirects", true);
        final String bodyData = call.getString("data", null);
        final JSObject headersObj = call.getObject("headers");

        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection conn = null;
                try {
                    String currentUrl = targetUrl;
                    String currentMethod = method;
                    String currentBody = bodyData;
                    Map<String, String> reqHeaders = new LinkedHashMap<>();
                    if (headersObj != null) {
                        java.util.Iterator<String> keys = headersObj.keys();
                        while (keys.hasNext()) {
                            String k = keys.next();
                            String v = headersObj.optString(k, "");
                            if (k != null && !k.trim().isEmpty() && v != null) {
                                reqHeaders.put(k.trim(), sanitizeHeaderValue(v));
                            }
                        }
                    }

                    int redirects = 0;
                    int statusCode = 0;
                    while (true) {
                        URL parsed = new URL(currentUrl);
                        conn = ProxyRouter.openConnection(parsed, useProxy);
                        conn.setInstanceFollowRedirects(false);
                        conn.setConnectTimeout(connectTimeout);
                        conn.setReadTimeout(readTimeout);
                        applyHttpRequestMethod(conn, currentMethod);
                        conn.setRequestProperty("Accept-Encoding", "gzip, deflate");

                        String existingCookieKey = null;
                        String existingCookieVal = "";
                        for (Map.Entry<String, String> entry : reqHeaders.entrySet()) {
                            if ("cookie".equalsIgnoreCase(entry.getKey())) {
                                existingCookieKey = entry.getKey();
                                existingCookieVal = entry.getValue() != null ? entry.getValue() : "";
                            } else {
                                conn.setRequestProperty(entry.getKey(), entry.getValue());
                            }
                        }
                        String webViewCookies = readCookiesForUrl(currentUrl);
                        String mergedCookie = mergeCookies(webViewCookies, existingCookieVal);
                        if (mergedCookie != null && !mergedCookie.isEmpty()) {
                            conn.setRequestProperty(
                                    existingCookieKey != null ? existingCookieKey : "Cookie",
                                    mergedCookie
                            );
                        }

                        if (currentBody != null && !"GET".equals(currentMethod) && !"HEAD".equals(currentMethod)) {
                            byte[] outBytes = currentBody.getBytes(StandardCharsets.UTF_8);
                            conn.setDoOutput(true);
                            conn.setFixedLengthStreamingMode(outBytes.length);
                            OutputStream os = conn.getOutputStream();
                            try {
                                os.write(outBytes);
                                os.flush();
                            } finally {
                                os.close();
                            }
                        }

                        statusCode = conn.getResponseCode();
                        if (followRedirects
                                && (statusCode == 301 || statusCode == 302 || statusCode == 303
                                || statusCode == 307 || statusCode == 308)
                                && redirects < 6) {
                            String loc = conn.getHeaderField("Location");
                            conn.disconnect();
                            conn = null;
                            if (loc == null || loc.trim().isEmpty()) {
                                break;
                            }
                            URL nextParsed = new URL(parsed, loc.trim());
                            if (!isAllowedHttpUrl(nextParsed.toString())) {
                                break;
                            }
                            if (!parsed.getHost().equalsIgnoreCase(nextParsed.getHost())) {
                                List<String> toRemove = new ArrayList<>();
                                for (String k : reqHeaders.keySet()) {
                                    if ("authorization".equalsIgnoreCase(k) || "cookie".equalsIgnoreCase(k)) {
                                        toRemove.add(k);
                                    }
                                }
                                for (String k : toRemove) reqHeaders.remove(k);
                            }
                            if (statusCode == 303 || ((statusCode == 301 || statusCode == 302) && "POST".equals(currentMethod))) {
                                currentMethod = "GET";
                                currentBody = null;
                            }
                            currentUrl = nextParsed.toString();
                            redirects++;
                            continue;
                        }
                        break;
                    }

                    JSObject respHeaders = new JSObject();
                    Map<String, List<String>> headerFields = conn != null ? conn.getHeaderFields() : null;
                    if (headerFields != null) {
                        for (Map.Entry<String, List<String>> entry : headerFields.entrySet()) {
                            String k = entry.getKey();
                            if (k == null || entry.getValue() == null || entry.getValue().isEmpty()) continue;
                            if ("set-cookie".equalsIgnoreCase(k)) {
                                StringBuilder joined = new StringBuilder();
                                for (int i = 0; i < entry.getValue().size(); i++) {
                                    if (i > 0) joined.append(", ");
                                    joined.append(entry.getValue().get(i));
                                }
                                respHeaders.put(k, joined.toString());
                            } else {
                                respHeaders.put(k, entry.getValue().get(entry.getValue().size() - 1));
                            }
                        }
                    }

                    byte[] bodyBytes = new byte[0];
                    if (conn != null && !"HEAD".equals(currentMethod) && statusCode != 204 && statusCode != 304) {
                        InputStream rawIn = null;
                        try {
                            rawIn = (statusCode >= 200 && statusCode < 400)
                                    ? conn.getInputStream()
                                    : conn.getErrorStream();
                            if (rawIn != null) {
                                String encoding = conn.getContentEncoding();
                                InputStream decodedIn = rawIn;
                                if (encoding != null && encoding.toLowerCase(Locale.ROOT).contains("gzip")) {
                                    decodedIn = new GZIPInputStream(rawIn);
                                } else if (encoding != null && encoding.toLowerCase(Locale.ROOT).contains("deflate")) {
                                    decodedIn = new InflaterInputStream(rawIn);
                                }
                                ByteArrayOutputStream baos = new ByteArrayOutputStream(8192);
                                byte[] buf = new byte[16384];
                                int maxBytes = 8 * 1024 * 1024;
                                int total = 0;
                                int n;
                                while ((n = decodedIn.read(buf)) != -1) {
                                    if (total + n > maxBytes) {
                                        baos.write(buf, 0, Math.max(0, maxBytes - total));
                                        break;
                                    }
                                    baos.write(buf, 0, n);
                                    total += n;
                                }
                                bodyBytes = baos.toByteArray();
                                decodedIn.close();
                            }
                        } catch (Exception ignored) {
                            if (rawIn != null) {
                                try {
                                    rawIn.close();
                                } catch (Exception ignored2) {}
                            }
                        }
                    }

                    JSObject ret = new JSObject();
                    ret.put("status", statusCode);
                    ret.put("url", currentUrl);
                    ret.put("headers", respHeaders);
                    ret.put("proxied", ProxyRouter.shouldProxy(useProxy));
                    if ("arraybuffer".equalsIgnoreCase(responseType) || "blob".equalsIgnoreCase(responseType)) {
                        ret.put("data", bodyBytes.length > 0 ? Base64.encodeToString(bodyBytes, Base64.NO_WRAP) : "");
                    } else {
                        ret.put("data", bodyBytes.length > 0 ? new String(bodyBytes, StandardCharsets.UTF_8) : "");
                    }
                    call.resolve(ret);
                } catch (Throwable t) {
                    call.reject(t.getMessage() != null ? t.getMessage() : "proxyHttpRequest failed");
                } finally {
                    if (conn != null) {
                        try {
                            conn.disconnect();
                        } catch (Exception ignored) {}
                    }
                }
            }
        }, "sf-proxy-http");
        worker.setDaemon(true);
        worker.start();
    }

    /**
     * Switches native Android Activity screen orientation and optional immersive system bars:
     * - "sensor_landscape" / "landscape": SCREEN_ORIENTATION_SENSOR_LANDSCAPE (auto-flips 90/270 via gravity sensor)
     * - "portrait": SCREEN_ORIENTATION_PORTRAIT
     * - "auto": SCREEN_ORIENTATION_UNSPECIFIED (returns to natural portrait/system orientation)
     */
    @PluginMethod
    public void setScreenOrientation(final PluginCall call) {
        final String mode = call.getString("orientation", "auto");
        final boolean hasImmersive = call.hasOption("immersive");
        final boolean immersive = call.getBoolean("immersive", false);
        final Activity activity = getActivity();
        if (activity == null || activity.isFinishing()) {
            JSObject res = new JSObject();
            res.put("ok", false);
            call.resolve(res);
            return;
        }

        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    int requested = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
                    if ("sensor_landscape".equalsIgnoreCase(mode) || "landscape".equalsIgnoreCase(mode)) {
                        requested = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
                    } else if ("portrait".equalsIgnoreCase(mode) || "sensor_portrait".equalsIgnoreCase(mode)) {
                        requested = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
                    }
                    activity.setRequestedOrientation(requested);

                    if (hasImmersive) {
                        Window window = activity.getWindow();
                        if (window != null) {
                            View decorView = window.getDecorView();
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                                WindowInsetsController controller = window.getInsetsController();
                                if (controller != null) {
                                    if (immersive) {
                                        controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                                        controller.setSystemBarsBehavior(
                                                WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                                        );
                                    } else {
                                        controller.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                                    }
                                }
                            } else if (decorView != null) {
                                if (immersive) {
                                    decorView.setSystemUiVisibility(
                                            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                                    | View.SYSTEM_UI_FLAG_FULLSCREEN
                                                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                    );
                                } else {
                                    decorView.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
                                }
                            }
                        }
                    }

                    JSObject res = new JSObject();
                    res.put("ok", true);
                    res.put("orientation", mode);
                    call.resolve(res);
                } catch (Throwable t) {
                    JSObject res = new JSObject();
                    res.put("ok", false);
                    call.resolve(res);
                }
            }
        });
    }

    @Override
    protected void handleOnPause() {
        FloatingPipService.setAppVisibleStatic(false);
        super.handleOnPause();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        FloatingPipService.setAppVisibleStatic(true);
    }

    @Override
    protected void handleOnDestroy() {
        final WebViewStreamRelay relayToDestroy;
        synchronized (pluginRelayLock) {
            relayToDestroy = pluginStreamRelay;
            pluginStreamRelay = null;
        }
        if (relayToDestroy != null) {
            relayToDestroy.destroy();
        }
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                cleanupSilentWebView();
                List<WebView> snapshot;
                synchronized (activeHiddenWebViews) {
                    snapshot = new ArrayList<>(activeHiddenWebViews);
                }
                for (WebView wv : snapshot) {
                    destroyHiddenWebView(wv);
                }
            }
        });
        super.handleOnDestroy();
    }
}

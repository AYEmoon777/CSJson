package com.streamforge.cloudstream;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;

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

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private WebView silentWebView;
    private Runnable silentPollRunnable;
    private boolean silentActive = false;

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

        Intent intent = new Intent(getContext(), InAppBrowserActivity.class);
        intent.putExtra(InAppBrowserActivity.EXTRA_URL, url);
        intent.putExtra(InAppBrowserActivity.EXTRA_UA, ua);
        intent.putExtra(InAppBrowserActivity.EXTRA_FORCE_FRESH, forceFresh);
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
                                "(function(){var h=document.documentElement?document.documentElement.outerHTML:'';return JSON.stringify({t:document.title||'',l:h.length,s:h.slice(0,5500)});})()",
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
                                                boolean isChal = looksLikeChallengePage(t, snippet);
                                                if (len > 300 && !isChal) {
                                                    looksPassed = true;
                                                } else if (elapsed > 2800 && looksLikeInteractiveChallenge(snippet)) {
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

    @Override
    protected void handleOnDestroy() {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                cleanupSilentWebView();
            }
        });
        super.handleOnDestroy();
    }
}

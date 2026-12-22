package com.streamforge.cloudstream;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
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
import java.util.Locale;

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
            if (direct.contains("cf_clearance=")) {
                return direct;
            }
            if (byOrigin.contains("cf_clearance=")) {
                return byOrigin;
            }
            if (!direct.isEmpty()) {
                return direct;
            }
            if (!byOrigin.isEmpty()) {
                return byOrigin;
            }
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
    public void open(PluginCall call) {
        String url = call.getString("url", "https://example.com");
        if (!isAllowedHttpUrl(url)) {
            call.reject("Only http/https URLs are allowed");
            return;
        }
        String ua = call.getString("ua", "mobile");

        Intent intent = new Intent(getContext(), InAppBrowserActivity.class);
        intent.putExtra(InAppBrowserActivity.EXTRA_URL, url);
        intent.putExtra(InAppBrowserActivity.EXTRA_UA, ua);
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
                                            // Wait for cf_clearance OR 2 consecutive passing polls so cookies settle cleanly
                                            if (cookies.contains("cf_clearance=") || stablePassCount[0] >= 2) {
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

package com.streamforge.cloudstream;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Full-featured native Android Chromium WebView browser for CloudStream Source Forge APK.
 * Uses the phone's direct network, real cookies, adaptive mobile viewport, JS engine,
 * Cloudflare/Turnstile compatibility, live media stream interception, and 1-tap DOM HTML
 * extraction written safely to app cache (avoiding Binder 1 MB TransactionTooLargeException).
 */
public class InAppBrowserActivity extends Activity {
    public static final String EXTRA_URL = "extra_url";
    public static final String EXTRA_UA = "extra_ua";
    public static final String EXTRA_AUTO_CLOSE_ON_PASS = "extra_auto_close_on_pass";
    public static final String EXTRA_AUTO_CAPTURE_HTML = "extra_auto_capture_html";
    public static final String EXTRA_FORCE_FRESH = "extra_force_fresh";
    public static final String RESULT_URL = "result_url";
    public static final String RESULT_TITLE = "result_title";
    public static final String RESULT_FILE_PATH = "result_file_path";
    public static final String RESULT_ACTION = "result_action";
    public static final String RESULT_COOKIES = "result_cookies";
    public static final String RESULT_USER_AGENT = "result_user_agent";
    public static final String RESULT_STREAMS_JSON = "result_streams_json";

    private static final int MAX_CAPTURED_STREAMS = 25;
    private static final Pattern STREAM_URL_PATTERN = Pattern.compile(
            "(?:\\.m3u8|\\.mp4|\\.mpd|/hls\\d*/|/v/eyJ|(?:playlist|master|index|chunklist)[^/?#]*\\.txt)(?:[/?#]|$)",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern SKIP_STREAM_PATTERN = Pattern.compile(
            "(?:\\.(?:jpe?g|png|gif|webp|svg|ico|css|js|woff2?|ttf)(?:[?#]|$)|://(?:sample|preview|trailer|ads?)\\.|/thumb|/previews?|/samples?|/trailers?|/litevideo/|/freepv/|/dmc/|/short/|/clips?/|/sprite|/banner|/preroll|/pre-roll|/vast|/vpaid|/adserver|/ads?/|/teaser|/popunder|/commercial|/bumper|doubleclick|googlesyndication|analytics|[_-](?:preview|trailer|sample|ad)\\.(?:mp4|m3u8|webm))",
            Pattern.CASE_INSENSITIVE
    );

    private static final String MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
    private static final String DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    private WebView webView;
    private EditText urlInput;
    private ProgressBar progressBar;
    private TextView uaToggleBtn;
    private TextView streamBadgeView;
    private Button backBtn;
    private Button forwardBtn;
    private boolean isDesktopMode = false;
    private boolean autoCloseOnPass = false;
    private boolean autoCaptureHtml = false;
    private boolean autoCloseFinished = false;
    private final Handler challengeHandler = new Handler(Looper.getMainLooper());
    private Runnable challengePollRunnable;
    private String initialUrl = "https://example.com";
    private final Map<String, JSONObject> capturedStreams = new LinkedHashMap<>();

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

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        String extraUrl = getIntent().getStringExtra(EXTRA_URL);
        if (extraUrl != null && !extraUrl.trim().isEmpty()) {
            initialUrl = normalizeUrl(extraUrl.trim());
        }
        String extraUa = getIntent().getStringExtra(EXTRA_UA);
        isDesktopMode = "desktop".equalsIgnoreCase(extraUa);
        autoCloseOnPass = getIntent().getBooleanExtra(EXTRA_AUTO_CLOSE_ON_PASS, false);
        autoCaptureHtml = getIntent().getBooleanExtra(EXTRA_AUTO_CAPTURE_HTML, false);
        if (autoCaptureHtml) {
            autoCloseOnPass = true;
        }

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#F8FAFC"));

        // --- Top Navigation & Address Bar ---
        LinearLayout topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.VERTICAL);
        topBar.setBackgroundColor(Color.WHITE);
        topBar.setPadding(dp(8), dp(8), dp(8), dp(6));

        LinearLayout navRow = new LinearLayout(this);
        navRow.setOrientation(LinearLayout.HORIZONTAL);
        navRow.setGravity(Gravity.CENTER_VERTICAL);

        Button closeBtn = createIconBtn("✕");
        closeBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                setResult(RESULT_CANCELED);
                finish();
            }
        });
        navRow.addView(closeBtn, new LinearLayout.LayoutParams(dp(36), dp(36)));

        backBtn = createIconBtn("←");
        backBtn.setEnabled(false);
        backBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                }
            }
        });
        navRow.addView(backBtn, new LinearLayout.LayoutParams(dp(34), dp(36)));

        forwardBtn = createIconBtn("→");
        forwardBtn.setEnabled(false);
        forwardBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (webView != null && webView.canGoForward()) {
                    webView.goForward();
                }
            }
        });
        navRow.addView(forwardBtn, new LinearLayout.LayoutParams(dp(34), dp(36)));

        Button reloadBtn = createIconBtn("↻");
        reloadBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (webView != null) {
                    webView.reload();
                }
            }
        });
        navRow.addView(reloadBtn, new LinearLayout.LayoutParams(dp(34), dp(36)));

        urlInput = new EditText(this);
        urlInput.setText(initialUrl);
        urlInput.setHint("输入网址...");
        urlInput.setTextSize(13f);
        urlInput.setTextColor(Color.parseColor("#0F172A"));
        urlInput.setHintTextColor(Color.parseColor("#94A3B8"));
        urlInput.setSingleLine(true);
        urlInput.setImeOptions(EditorInfo.IME_ACTION_GO);
        urlInput.setBackground(roundedBg(Color.parseColor("#F1F5F9"), Color.parseColor("#CBD5E1"), 8));
        urlInput.setPadding(dp(10), dp(6), dp(10), dp(6));
        urlInput.setOnEditorActionListener(new TextView.OnEditorActionListener() {
            @Override
            public boolean onEditorAction(TextView v, int actionId, KeyEvent event) {
                if (actionId == EditorInfo.IME_ACTION_GO ||
                        (event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER)) {
                    navigateToInput();
                    return true;
                }
                return false;
            }
        });
        LinearLayout.LayoutParams inputParams = new LinearLayout.LayoutParams(
                0, dp(36), 1f);
        inputParams.setMargins(dp(4), 0, dp(4), 0);
        navRow.addView(urlInput, inputParams);

        Button goBtn = new Button(this);
        goBtn.setText("前往");
        goBtn.setAllCaps(false);
        goBtn.setTextSize(12f);
        goBtn.setTextColor(Color.WHITE);
        goBtn.setBackground(roundedBg(Color.parseColor("#0F172A"), Color.TRANSPARENT, 8));
        goBtn.setPadding(dp(10), 0, dp(10), 0);
        goBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                navigateToInput();
            }
        });
        navRow.addView(goBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(36)));

        topBar.addView(navRow, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Secondary compact strip: UA switch + External browser
        LinearLayout toolRow = new LinearLayout(this);
        toolRow.setOrientation(LinearLayout.HORIZONTAL);
        toolRow.setGravity(Gravity.CENTER_VERTICAL);
        toolRow.setPadding(dp(2), dp(6), dp(2), dp(2));

        uaToggleBtn = new TextView(this);
        updateUaButtonLabel();
        uaToggleBtn.setTextSize(12f);
        uaToggleBtn.setTextColor(Color.parseColor("#334155"));
        uaToggleBtn.setBackground(roundedBg(Color.parseColor("#F1F5F9"), Color.parseColor("#CBD5E1"), 6));
        uaToggleBtn.setPadding(dp(10), dp(4), dp(10), dp(4));
        uaToggleBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                isDesktopMode = !isDesktopMode;
                applyUserAgent();
                updateUaButtonLabel();
                if (webView != null) {
                    webView.reload();
                }
            }
        });
        toolRow.addView(uaToggleBtn);

        TextView clearSiteCookieBtn = new TextView(this);
        clearSiteCookieBtn.setText("清本站Cookie");
        clearSiteCookieBtn.setTextSize(12f);
        clearSiteCookieBtn.setTextColor(Color.parseColor("#B45309"));
        clearSiteCookieBtn.setBackground(roundedBg(Color.parseColor("#FFFBEB"), Color.parseColor("#FCD34D"), 6));
        clearSiteCookieBtn.setPadding(dp(8), dp(4), dp(8), dp(4));
        clearSiteCookieBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String current = webView != null && webView.getUrl() != null ? webView.getUrl() : initialUrl;
                NativeBrowserPlugin.clearCookiesForHost(current);
                Toast.makeText(InAppBrowserActivity.this, "已清除本站 Cookie，正在刷新重验", Toast.LENGTH_SHORT).show();
                if (webView != null) {
                    webView.loadUrl(current);
                }
            }
        });
        LinearLayout.LayoutParams clearParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        clearParams.setMargins(dp(6), 0, 0, 0);
        toolRow.addView(clearSiteCookieBtn, clearParams);

        streamBadgeView = new TextView(this);
        streamBadgeView.setTextSize(11f);
        streamBadgeView.setTextColor(Color.parseColor("#047857"));
        streamBadgeView.setBackground(roundedBg(Color.parseColor("#ECFDF5"), Color.parseColor("#A7F3D0"), 6));
        streamBadgeView.setPadding(dp(8), dp(3), dp(8), dp(3));
        streamBadgeView.setVisibility(View.GONE);
        LinearLayout.LayoutParams badgeParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        badgeParams.setMargins(dp(6), 0, 0, 0);
        toolRow.addView(streamBadgeView, badgeParams);

        View spacer = new View(this);
        toolRow.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1f));

        TextView externalBtn = new TextView(this);
        externalBtn.setText("系统浏览器打开 ↗");
        externalBtn.setTextSize(12f);
        externalBtn.setTextColor(Color.parseColor("#2563EB"));
        externalBtn.setPadding(dp(10), dp(4), dp(6), dp(4));
        externalBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String current = webView != null && webView.getUrl() != null ? webView.getUrl() : initialUrl;
                try {
                    Intent browserIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(current));
                    startActivity(browserIntent);
                } catch (Exception e) {
                    Toast.makeText(InAppBrowserActivity.this, "无法打开外部浏览器", Toast.LENGTH_SHORT).show();
                }
            }
        });
        toolRow.addView(externalBtn);

        topBar.addView(toolRow, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        root.addView(topBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Slim divider + loading progress bar
        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setVisibility(View.VISIBLE);
        root.addView(progressBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3)));

        if (autoCloseOnPass) {
            TextView banner = new TextView(this);
            banner.setText(autoCaptureHtml
                    ? "正在加载页面，完成后将自动回填源码并退出内置浏览器"
                    : "已打开网站首页进行人机验证，完成勾选后将自动返回并继续搜索");
            banner.setTextSize(12f);
            banner.setTextColor(Color.parseColor("#1D4ED8"));
            banner.setBackgroundColor(Color.parseColor("#EFF6FF"));
            banner.setPadding(dp(12), dp(6), dp(12), dp(6));
            root.addView(banner, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }

        // --- Full Adaptive Chromium WebView ---
        webView = new WebView(this);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        applyUserAgent();

        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                recordStreamIfMatch(request);
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri != null ? uri.getScheme() : null;
                if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                    return false;
                }
                return true;
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (url != null) {
                    urlInput.setText(url);
                }
                updateNavButtons();
                progressBar.setVisibility(View.GONE);
                if (autoCloseOnPass && !autoCloseFinished) {
                    scheduleAutoCloseCheck();
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(newProgress);
                }
            }
        });

        root.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // --- Bottom Source Extraction Bar ---
        View border = new View(this);
        border.setBackgroundColor(Color.parseColor("#E2E8F0"));
        root.addView(border, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)));

        LinearLayout bottomBar = new LinearLayout(this);
        bottomBar.setOrientation(LinearLayout.HORIZONTAL);
        bottomBar.setGravity(Gravity.CENTER_VERTICAL);
        bottomBar.setBackgroundColor(Color.WHITE);
        bottomBar.setPadding(dp(10), dp(10), dp(10), dp(10));

        Button copyBtn = createActionBtn("复制源码", Color.WHITE, Color.parseColor("#0F172A"), Color.parseColor("#CBD5E1"));
        copyBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                captureDomAndFinish("copy");
            }
        });
        LinearLayout.LayoutParams copyParams = new LinearLayout.LayoutParams(0, dp(42), 1f);
        copyParams.setMargins(0, 0, dp(6), 0);
        bottomBar.addView(copyBtn, copyParams);

        Button fillBtn = createActionBtn("回填源码", Color.WHITE, Color.parseColor("#0F172A"), Color.parseColor("#CBD5E1"));
        fillBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                captureDomAndFinish("fill");
            }
        });
        LinearLayout.LayoutParams fillParams = new LinearLayout.LayoutParams(0, dp(42), 1f);
        fillParams.setMargins(0, 0, dp(6), 0);
        bottomBar.addView(fillBtn, fillParams);

        Button extractBtn = createActionBtn("一键提取当前页", Color.parseColor("#2563EB"), Color.WHITE, Color.TRANSPARENT);
        extractBtn.setTypeface(Typeface.DEFAULT_BOLD);
        extractBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                captureDomAndFinish("extract");
            }
        });
        LinearLayout.LayoutParams extractParams = new LinearLayout.LayoutParams(0, dp(42), 1.4f);
        bottomBar.addView(extractBtn, extractParams);

        root.addView(bottomBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        setContentView(root);
        if (getIntent().getBooleanExtra(EXTRA_FORCE_FRESH, false)) {
            NativeBrowserPlugin.clearCookiesForHost(initialUrl);
        }
        webView.loadUrl(initialUrl);
        if (autoCloseOnPass) {
            scheduleAutoCloseCheck();
        }
    }

    private static boolean looksLikeChallengePage(String title, String htmlSnippet) {
        String combined = ((title != null ? title : "") + "\n" + (htmlSnippet != null ? htmlSnippet : "")).toLowerCase(Locale.ROOT);
        if (combined.contains("just a moment")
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
                || combined.contains("verify you are human")) {
            return true;
        }
        return false;
    }

    private void scheduleAutoCloseCheck() {
        if (autoCloseFinished || challengePollRunnable != null) return;
        final int[] stablePassCount = new int[]{0};
        challengePollRunnable = new Runnable() {
            @Override
            public void run() {
                if (autoCloseFinished || isFinishing() || webView == null) {
                    challengePollRunnable = null;
                    return;
                }
                final String currentUrl = webView.getUrl() != null ? webView.getUrl() : initialUrl;
                webView.evaluateJavascript(
                        "(function(){var h=document.documentElement?document.documentElement.outerHTML:'';"
                                + "var clean=h.replace(/data:image\\/[^\"'\\s>]+/gi,'data:img');"
                                + "var cf=Boolean(window._cf_chl_opt||document.querySelector('script[src*=\"/cdn-cgi/challenge-platform/\"],iframe[src*=\"challenges.cloudflare.com\"],#challenge-error-text,#challenge-running,.cf-turnstile'));"
                                + "return JSON.stringify({t:document.title||'',l:h.length,r:document.readyState||'',s:clean.slice(0,8000),cf:cf});})()",
                        new ValueCallback<String>() {
                            @Override
                            public void onReceiveValue(String value) {
                                if (autoCloseFinished || isFinishing()) return;
                                boolean looksPassed = false;
                                boolean docReady = false;
                                int htmlLen = 0;
                                try {
                                    if (value != null && !"null".equals(value)) {
                                        Object parsed = new JSONTokener(value).nextValue();
                                        String jsonStr = parsed instanceof String ? (String) parsed : value;
                                        JSONObject obj = new JSONObject(jsonStr);
                                        String t = obj.optString("t", "");
                                        htmlLen = obj.optInt("l", 0);
                                        String readyState = obj.optString("r", "");
                                        docReady = "complete".equalsIgnoreCase(readyState);
                                        String snippet = obj.optString("s", "");
                                        boolean domCf = obj.optBoolean("cf", false);
                                        int minLen = autoCaptureHtml ? 600 : 300;
                                        if (htmlLen > minLen && !domCf && !looksLikeChallengePage(t, snippet)) {
                                            looksPassed = true;
                                        }
                                    }
                                } catch (Exception ignored) {
                                    looksPassed = false;
                                }
                                if (looksPassed) {
                                    stablePassCount[0] += 1;
                                    String cookies = readCookiesForUrl(currentUrl);
                                    boolean readyToExit = autoCaptureHtml
                                            ? ((docReady && stablePassCount[0] >= 1 && htmlLen > 800) || stablePassCount[0] >= 2)
                                            : (cookies.contains("cf_clearance=") || stablePassCount[0] >= 2);
                                    if (readyToExit) {
                                        autoCloseFinished = true;
                                        challengePollRunnable = null;
                                        CookieManager.getInstance().flush();
                                        captureDomAndFinish(autoCaptureHtml ? "extract" : "challenge_solved");
                                        return;
                                    }
                                } else {
                                    stablePassCount[0] = 0;
                                }
                                challengeHandler.postDelayed(challengePollRunnable, autoCaptureHtml ? 700L : 950L);
                            }
                        }
                );
            }
        };
        challengeHandler.postDelayed(challengePollRunnable, autoCaptureHtml ? 850L : 1200L);
    }

    private Button createIconBtn(String label) {
        Button btn = new Button(this);
        btn.setText(label);
        btn.setTextSize(15f);
        btn.setTextColor(Color.parseColor("#0F172A"));
        btn.setBackgroundColor(Color.TRANSPARENT);
        btn.setPadding(0, 0, 0, 0);
        return btn;
    }

    private Button createActionBtn(String label, int bg, int fg, int stroke) {
        Button btn = new Button(this);
        btn.setText(label);
        btn.setAllCaps(false);
        btn.setTextSize(13f);
        btn.setTextColor(fg);
        btn.setBackground(roundedBg(bg, stroke, 8));
        btn.setPadding(dp(8), 0, dp(8), 0);
        return btn;
    }

    private void updateUaButtonLabel() {
        uaToggleBtn.setText(isDesktopMode ? "当前：桌面版（点此切手机版）" : "当前：手机版（点此切桌面版）");
    }

    private void applyUserAgent() {
        if (webView == null) return;
        webView.getSettings().setUserAgentString(isDesktopMode ? DESKTOP_UA : MOBILE_UA);
    }

    private void updateNavButtons() {
        if (webView == null) return;
        boolean canBack = webView.canGoBack();
        boolean canForward = webView.canGoForward();
        backBtn.setEnabled(canBack);
        backBtn.setTextColor(canBack ? Color.parseColor("#0F172A") : Color.parseColor("#CBD5E1"));
        forwardBtn.setEnabled(canForward);
        forwardBtn.setTextColor(canForward ? Color.parseColor("#0F172A") : Color.parseColor("#CBD5E1"));
    }

    private String normalizeUrl(String raw) {
        if (raw.startsWith("http://") || raw.startsWith("https://")) {
            return raw;
        }
        return "https://" + raw;
    }

    private void navigateToInput() {
        String raw = urlInput.getText() != null ? urlInput.getText().toString().trim() : "";
        if (raw.isEmpty()) return;
        String target = normalizeUrl(raw);
        hideKeyboard();
        if (webView != null) {
            webView.loadUrl(target);
        }
    }

    private void hideKeyboard() {
        InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm != null && urlInput != null) {
            imm.hideSoftInputFromWindow(urlInput.getWindowToken(), 0);
        }
    }

    private String sanitizeHeaderValue(String raw) {
        if (raw == null) return "";
        return raw.replace('\r', ' ').replace('\n', ' ').trim();
    }

    private String detectStreamType(String url) {
        String low = url.toLowerCase(Locale.ROOT);
        if (low.contains(".mpd")) return "dash";
        if (low.contains(".mp4") && !low.contains(".m3u8") && !low.contains("/hls")) return "mp4";
        return "hls";
    }

    private void recordStreamIfMatch(WebResourceRequest request) {
        if (request == null || request.getUrl() == null) return;
        String url = request.getUrl().toString();
        if (!(url.startsWith("http://") || url.startsWith("https://"))) return;
        if (SKIP_STREAM_PATTERN.matcher(url).find()) return;
        if (!STREAM_URL_PATTERN.matcher(url).find()) return;

        Map<String, String> headers = request.getRequestHeaders();
        String referer = "";
        String origin = "";
        if (headers != null) {
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                String k = entry.getKey();
                if (k == null) continue;
                if ("referer".equalsIgnoreCase(k)) {
                    referer = sanitizeHeaderValue(entry.getValue());
                } else if ("origin".equalsIgnoreCase(k)) {
                    origin = sanitizeHeaderValue(entry.getValue());
                }
            }
        }

        final int count;
        final boolean isFirst;
        synchronized (capturedStreams) {
            if (capturedStreams.containsKey(url) || capturedStreams.size() >= MAX_CAPTURED_STREAMS) {
                return;
            }
            try {
                JSONObject item = new JSONObject();
                item.put("url", url);
                if (!referer.isEmpty()) item.put("referer", referer);
                if (!origin.isEmpty()) item.put("origin", origin);
                item.put("streamType", detectStreamType(url));
                capturedStreams.put(url, item);
            } catch (Exception ignored) {
                return;
            }
            count = capturedStreams.size();
            isFirst = count == 1;
        }

        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (streamBadgeView != null) {
                    streamBadgeView.setText("已捕流 " + count);
                    streamBadgeView.setVisibility(View.VISIBLE);
                }
                if (isFirst) {
                    Toast.makeText(InAppBrowserActivity.this, "已捕获播放流，点底部按钮可一并回填", Toast.LENGTH_SHORT).show();
                }
            }
        });
    }

    private String readCookiesForUrl(String url) {
        try {
            CookieManager cm = CookieManager.getInstance();
            cm.flush();
            String direct = sanitizeHeaderValue(cm.getCookie(url));
            String byOrigin = "";
            Uri parsed = Uri.parse(url);
            if (parsed.getScheme() != null && parsed.getHost() != null) {
                String origin = parsed.getScheme() + "://" + parsed.getHost() + "/";
                byOrigin = sanitizeHeaderValue(cm.getCookie(origin));
            }
            return NativeBrowserPlugin.mergeCookies(byOrigin, direct);
        } catch (Exception ignored) {
            // ignore cookie lookup failures
        }
        return "";
    }

    private String serializeCapturedStreams() {
        List<JSONObject> list = new ArrayList<>();
        synchronized (capturedStreams) {
            list.addAll(capturedStreams.values());
        }
        // Reverse so later main-feature streams precede early pre-roll clips
        Collections.reverse(list);
        // Prefer HLS/DASH playlists ahead of standalone MP4 clips
        Collections.sort(list, new Comparator<JSONObject>() {
            private int rank(JSONObject item) {
                String t = item.optString("streamType", "hls");
                if ("hls".equalsIgnoreCase(t)) return 0;
                if ("dash".equalsIgnoreCase(t)) return 1;
                return 2;
            }
            @Override
            public int compare(JSONObject a, JSONObject b) {
                return Integer.compare(rank(a), rank(b));
            }
        });
        JSONArray arr = new JSONArray();
        for (JSONObject item : list) {
            arr.put(item);
        }
        return arr.toString();
    }

    private void captureDomAndFinish(final String action) {
        if (webView == null) return;
        final String currentUrl = webView.getUrl() != null ? webView.getUrl() : initialUrl;
        final String currentTitle = webView.getTitle() != null ? webView.getTitle() : "";
        final String currentUa = sanitizeHeaderValue(webView.getSettings().getUserAgentString());

        webView.evaluateJavascript("document.documentElement.outerHTML", new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String value) {
                String html = "";
                try {
                    if (value != null && !"null".equals(value)) {
                        Object decoded = new JSONTokener(value).nextValue();
                        if (decoded instanceof String) {
                            html = "<!doctype html>\n" + (String) decoded;
                        }
                    }
                } catch (Exception ignored) {
                    html = "";
                }

                if (html.trim().isEmpty()) {
                    Toast.makeText(InAppBrowserActivity.this, "当前页面源码为空，请等待加载完成", Toast.LENGTH_SHORT).show();
                    return;
                }

                if ("copy".equals(action)) {
                    ClipboardManager cb = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cb != null) {
                        cb.setPrimaryClip(ClipData.newPlainText("HTML Source", html));
                        Toast.makeText(InAppBrowserActivity.this, "已复制完整网页源码（" + html.length() + " 字符）", Toast.LENGTH_SHORT).show();
                    }
                    return;
                }

                try {
                    File outFile = new File(getCacheDir(), "inapp_extracted_source.html");
                    FileOutputStream fos = new FileOutputStream(outFile, false);
                    try {
                        fos.write(html.getBytes(StandardCharsets.UTF_8));
                    } finally {
                        fos.close();
                    }
                    String cookies = readCookiesForUrl(currentUrl);
                    String streamsJson = serializeCapturedStreams();
                    Intent result = new Intent();
                    result.putExtra(RESULT_URL, currentUrl);
                    result.putExtra(RESULT_TITLE, currentTitle);
                    result.putExtra(RESULT_FILE_PATH, outFile.getAbsolutePath());
                    result.putExtra(RESULT_ACTION, action);
                    result.putExtra(RESULT_COOKIES, cookies);
                    result.putExtra(RESULT_USER_AGENT, currentUa);
                    result.putExtra(RESULT_STREAMS_JSON, streamsJson);
                    setResult(RESULT_OK, result);
                    finish();
                } catch (Exception e) {
                    Toast.makeText(InAppBrowserActivity.this, "保存源码缓存失败，请重试", Toast.LENGTH_SHORT).show();
                }
            }
        });
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            setResult(RESULT_CANCELED);
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        autoCloseFinished = true;
        if (challengePollRunnable != null) {
            challengeHandler.removeCallbacks(challengePollRunnable);
            challengePollRunnable = null;
        }
        if (webView != null) {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) {
                parent.removeView(webView);
            }
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}

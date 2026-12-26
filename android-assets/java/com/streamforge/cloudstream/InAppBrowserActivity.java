package com.streamforge.cloudstream;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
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
import android.widget.HorizontalScrollView;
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
    public static final String EXTRA_VERIFY_ONLY = "extra_verify_only";
    public static final String EXTRA_AUTO_CLOSE_ON_STREAM = "extra_auto_close_on_stream";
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
            "(?:\\.(?:jpe?g|png|gif|webp|svg|ico|css|js|woff2?|ttf)(?:[?#]|$)|://(?:sample|preview|trailer|ads?)\\.|(?:^|[./])(?:(?:tencc|cc|awscc)\\d*\\.(?:dmm\\.co\\.jp|r18\\.com)|dmm\\.co\\.jp/(?:pv|litevideo|freepv)/|sample\\.mgstage\\.com|prestige-av\\.com/sample)|(?:^|[./])(?:saawsedge|stripcdn|doppiocdn|chaturbate|mmcdn|bongacams|livejasmin|camwhores|myfreecams|streamate|camsoda|flirt4free|imlive|xlovecam|xhamsterlive|exoclick|tsyndicate|juicyads|trafficjunky|popads|popcash|clickadu|adsterra|hilltopads|magsrv|realsrv|smartpop)\\.|/hls/\\d{6,}/master/|/thumb|/previews?|/samples?|/trailers?|/litevideo/|/freepv/|/pv/|/dmc/|/short/|/demo/|/clips?/|/sprite|/banners?|/preroll|/pre-roll|/vast|/vpaid|/adserver|/ad[-_]?video|/video[-_]?ad|/pop[-_]?video|/banner[-_]?video|/gif[-_]?video|/floating[-_]?ad|/autoplay[-_]?ad|/promo[-_]?video|/sponsors?/|/creatives?/|/campaigns?/|/floating/|/ads?/|/promo/|/teaser|/popunder|/commercial|/bumper|doubleclick|googlesyndication|analytics|_(?:sm|dm|mhb|dmb)_(?:w|s)\\.(?:mp4|m3u8)(?:[?#]|$)|[_-](?:preview|trailer|sample|teaser|demo|ad\\d*|promo|banner)\\.(?:mp4|m3u8|webm|ts)(?:[?#]|$))",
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
    private TextView popupBlockBtn;
    private TextView streamBadgeView;
    private Button backBtn;
    private Button forwardBtn;
    private Button verifyDoneBtn;
    private boolean isDesktopMode = false;
    private boolean blockPopups = true;
    private boolean challengeCleared = false;
    private boolean sawChallengeOnCurrentPage = false;
    private boolean allowNextManualNav = false;
    private int blockedPopupCount = 0;
    private long lastPopupToastAt = 0L;
    private boolean autoCloseOnPass = false;
    private boolean autoCaptureHtml = false;
    private boolean verifyOnly = false;
    private boolean autoCloseOnStream = false;
    private boolean autoCloseStreamScheduled = false;
    private boolean autoCloseIsFallbackMode = false;
    private boolean showedAdFilterToast = false;
    private int filteredAdCount = 0;
    private boolean autoCloseFinished = false;
    private final Handler challengeHandler = new Handler(Looper.getMainLooper());
    private Runnable challengePollRunnable;
    private Runnable challengeShieldPollRunnable;
    private Runnable overlayCleanRunnable;
    private Runnable autoCloseStreamRunnable;
    private String initialUrl = "https://example.com";
    private final Map<String, JSONObject> capturedStreams = new LinkedHashMap<>();
    private long pageStartedAtMs = 0L;
    private long challengeClearedAtMs = 0L;
    private float touchDownX = 0f;
    private float touchDownY = 0f;
    private long touchDownAtMs = 0L;
    private volatile JSONObject pendingTapHint = null;
    private volatile long pendingTapAtMs = 0L;
    private volatile String pendingTapPageUrl = "";
    private volatile boolean gestureSavedForCurrentCapture = false;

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
        verifyOnly = getIntent().getBooleanExtra(EXTRA_VERIFY_ONLY, false);
        autoCloseOnStream = getIntent().getBooleanExtra(EXTRA_AUTO_CLOSE_ON_STREAM, false);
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
                if (verifyOnly && hasAnyCapturedStream()) {
                    finishWithVerifiedSession();
                    return;
                }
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

        // Secondary compact horizontally-scrollable strip so controls never crowd on phones
        HorizontalScrollView toolScroll = new HorizontalScrollView(this);
        toolScroll.setHorizontalScrollBarEnabled(false);
        toolScroll.setFillViewport(true);

        LinearLayout toolRow = new LinearLayout(this);
        toolRow.setOrientation(LinearLayout.HORIZONTAL);
        toolRow.setGravity(Gravity.CENTER_VERTICAL);
        toolRow.setPadding(dp(2), dp(6), dp(2), dp(2));

        uaToggleBtn = new TextView(this);
        updateUaButtonLabel();
        uaToggleBtn.setTextSize(12f);
        uaToggleBtn.setTextColor(Color.parseColor("#334155"));
        uaToggleBtn.setBackground(roundedBg(Color.parseColor("#F1F5F9"), Color.parseColor("#CBD5E1"), 6));
        uaToggleBtn.setPadding(dp(8), dp(4), dp(8), dp(4));
        uaToggleBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                isDesktopMode = !isDesktopMode;
                applyUserAgent();
                updateUaButtonLabel();
                if (webView != null) {
                    allowNextManualNav = true;
                    webView.reload();
                }
            }
        });
        toolRow.addView(uaToggleBtn);

        popupBlockBtn = new TextView(this);
        updatePopupBlockButton();
        popupBlockBtn.setTextSize(12f);
        popupBlockBtn.setPadding(dp(8), dp(4), dp(8), dp(4));
        popupBlockBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                blockPopups = !blockPopups;
                updatePopupBlockButton();
                Toast.makeText(
                        InAppBrowserActivity.this,
                        blockPopups
                                ? (challengeCleared
                                        ? "已开启防弹窗广告拦截（原页点击播放不跳转）"
                                        : "已开启防弹窗拦截（验证通过后自动生效，避免影响勾选验证）")
                                : "已暂停防弹窗拦截，允许新窗口/跨站跳转",
                        Toast.LENGTH_SHORT
                ).show();
                if (blockPopups && challengeCleared && webView != null) {
                    injectPopupShield(webView, true);
                }
            }
        });
        LinearLayout.LayoutParams popupParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        popupParams.setMargins(dp(6), 0, 0, 0);
        toolRow.addView(popupBlockBtn, popupParams);

        TextView clearOverlayBtn = new TextView(this);
        clearOverlayBtn.setText("清遮罩");
        clearOverlayBtn.setTextSize(12f);
        clearOverlayBtn.setTextColor(Color.parseColor("#0369A1"));
        clearOverlayBtn.setBackground(roundedBg(Color.parseColor("#F0F9FF"), Color.parseColor("#BAE6FD"), 6));
        clearOverlayBtn.setPadding(dp(8), dp(4), dp(8), dp(4));
        clearOverlayBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (webView != null) {
                    runOverlayCleaner(webView, true);
                }
            }
        });
        LinearLayout.LayoutParams overlayParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        overlayParams.setMargins(dp(6), 0, 0, 0);
        toolRow.addView(clearOverlayBtn, overlayParams);

        TextView clearSiteCookieBtn = new TextView(this);
        clearSiteCookieBtn.setText("清Cookie");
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
                    allowNextManualNav = true;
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
        toolRow.addView(spacer, new LinearLayout.LayoutParams(dp(8), 1, 1f));

        TextView externalBtn = new TextView(this);
        externalBtn.setText("系统打开 ↗");
        externalBtn.setTextSize(12f);
        externalBtn.setTextColor(Color.parseColor("#2563EB"));
        externalBtn.setPadding(dp(8), dp(4), dp(4), dp(4));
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

        toolScroll.addView(toolRow, new HorizontalScrollView.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        topBar.addView(toolScroll, new LinearLayout.LayoutParams(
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
                    : "已打开网站进行人机验证，完成勾选后将自动返回并继续操作");
            banner.setTextSize(12f);
            banner.setTextColor(Color.parseColor("#1D4ED8"));
            banner.setBackgroundColor(Color.parseColor("#EFF6FF"));
            banner.setPadding(dp(12), dp(6), dp(12), dp(6));
            root.addView(banner, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        } else if (verifyOnly) {
            TextView banner = new TextView(this);
            banner.setText(autoCloseOnStream
                    ? "本站已提取 · 仅验证模式（已锁定提取按钮）；通过验证并点播正片后将自动返回"
                    : "本站已提取 · 仅验证模式（已锁定提取按钮，保护已锁定搜索目录与主页）");
            banner.setTextSize(12f);
            banner.setTextColor(Color.parseColor("#1E40AF"));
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
        // Enable multi-window so target="_blank" and window.open() route through onCreateWindow()
        // where our throwaway sink absorbs ad popups instead of hijacking the main video page.
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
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
                if (!("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))) {
                    return true;
                }
                if (allowNextManualNav) {
                    allowNextManualNav = false;
                    return false;
                }
                // Block gesture-triggered cross-domain main-frame ad redirects only after challenge clears
                if (isPopupShieldActive()
                        && request.isForMainFrame()
                        && request.hasGesture()) {
                    String currentUrl = view.getUrl() != null ? view.getUrl() : initialUrl;
                    String targetHost = uri.getHost();
                    if (targetHost != null
                            && !isSafeVerifyHost(targetHost)
                            && !isSameRootDomain(currentUrl, uri.toString())) {
                        recordBlockedPopup(targetHost);
                        return true;
                    }
                }
                return false;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                allowNextManualNav = false;
                pageStartedAtMs = System.currentTimeMillis();
                challengeCleared = false;
                challengeClearedAtMs = 0L;
                sawChallengeOnCurrentPage = false;
                pendingTapHint = null;
                pendingTapAtMs = 0L;
                pendingTapPageUrl = "";
                gestureSavedForCurrentCapture = false;
                cancelChallengeShieldTimers();
                updatePopupBlockButton();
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
                // Always verify page is past Cloudflare/Turnstile before enabling popup & overlay shields
                scheduleChallengeShieldCheck(view);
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

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                if (!isPopupShieldActive()) {
                    return false;
                }
                if (resultMsg == null || !(resultMsg.obj instanceof WebView.WebViewTransport)) {
                    recordBlockedPopup(null);
                    return true;
                }
                // Absorb popups/popunders in a zero-JS throwaway sink so the main video page stays put.
                final WebView sink = new WebView(view.getContext());
                WebSettings sinkSettings = sink.getSettings();
                sinkSettings.setJavaScriptEnabled(false);
                sinkSettings.setAllowFileAccess(false);
                sinkSettings.setAllowContentAccess(false);
                final boolean[] destroyed = new boolean[]{false};
                final boolean[] counted = new boolean[]{false};
                final Runnable cleanup = new Runnable() {
                    @Override
                    public void run() {
                        if (!destroyed[0]) {
                            destroyed[0] = true;
                            try {
                                sink.stopLoading();
                                sink.destroy();
                            } catch (Exception ignored) {
                                // ignore cleanup error
                            }
                        }
                    }
                };
                sink.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        if (!counted[0]) {
                            counted[0] = true;
                            Uri u = req != null ? req.getUrl() : null;
                            recordBlockedPopup(u != null ? u.getHost() : null);
                        }
                        challengeHandler.post(cleanup);
                        return true;
                    }

                    @Override
                    public void onPageStarted(WebView v, String url, Bitmap favicon) {
                        if (!counted[0]) {
                            counted[0] = true;
                            Uri u = url != null ? Uri.parse(url) : null;
                            recordBlockedPopup(u != null ? u.getHost() : null);
                        }
                        challengeHandler.post(cleanup);
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(sink);
                resultMsg.sendToTarget();
                challengeHandler.postDelayed(cleanup, 1500L);
                return true;
            }
        });

        webView.setOnTouchListener(new View.OnTouchListener() {
            @Override
            public boolean onTouch(View v, MotionEvent event) {
                if (event == null) return false;
                int action = event.getActionMasked();
                if (action == MotionEvent.ACTION_DOWN) {
                    touchDownX = event.getX();
                    touchDownY = event.getY();
                    touchDownAtMs = System.currentTimeMillis();
                } else if (action == MotionEvent.ACTION_UP) {
                    long now = System.currentTimeMillis();
                    float dx = Math.abs(event.getX() - touchDownX);
                    float dy = Math.abs(event.getY() - touchDownY);
                    int w = v.getWidth();
                    int h = v.getHeight();
                    boolean readyForTapLearn = challengeCleared
                            ? (now - challengeClearedAtMs) > 400L
                            : (!sawChallengeOnCurrentPage && pageStartedAtMs > 0L && (now - pageStartedAtMs) > 300L);
                    if (readyForTapLearn
                            && !hasFullMediaStreamCaptured()
                            && w > 60 && h > 60
                            && (now - touchDownAtMs) <= 500L
                            && dx <= dp(20) && dy <= dp(20)) {
                        double nx = Math.max(0.02, Math.min(0.98, event.getX() / (double) w));
                        double ny = Math.max(0.02, Math.min(0.98, event.getY() / (double) h));
                        String curUrl = (webView != null && webView.getUrl() != null) ? webView.getUrl() : initialUrl;
                        captureTapHintAsync(curUrl, nx, ny, now);
                    }
                }
                return false;
            }
        });

        root.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // --- Bottom Source Extraction Bar ---
        View border = new View(this);
        border.setBackgroundColor(Color.parseColor("#E2E8F0"));
        root.addView(border, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)));

        LinearLayout bottomBar = new LinearLayout(this);
        bottomBar.setOrientation(LinearLayout.VERTICAL);
        bottomBar.setBackgroundColor(Color.WHITE);
        bottomBar.setPadding(dp(10), dp(8), dp(10), dp(10));

        LinearLayout actionRow = new LinearLayout(this);
        actionRow.setOrientation(LinearLayout.HORIZONTAL);
        actionRow.setGravity(Gravity.CENTER_VERTICAL);

        if (verifyOnly) {
            Button copyBtn = createActionBtn("复制源码", Color.parseColor("#F1F5F9"), Color.parseColor("#94A3B8"), Color.parseColor("#E2E8F0"));
            copyBtn.setEnabled(false);
            copyBtn.setAlpha(0.75f);
            LinearLayout.LayoutParams copyParams = new LinearLayout.LayoutParams(0, dp(34), 1f);
            copyParams.setMargins(0, 0, dp(6), 0);
            actionRow.addView(copyBtn, copyParams);

            Button fillBtn = createActionBtn("回填源码", Color.parseColor("#F1F5F9"), Color.parseColor("#94A3B8"), Color.parseColor("#E2E8F0"));
            fillBtn.setEnabled(false);
            fillBtn.setAlpha(0.75f);
            LinearLayout.LayoutParams fillParams = new LinearLayout.LayoutParams(0, dp(34), 1f);
            fillParams.setMargins(0, 0, dp(6), 0);
            actionRow.addView(fillBtn, fillParams);

            Button extractBtn = createActionBtn("一键提取(已锁)", Color.parseColor("#E2E8F0"), Color.parseColor("#64748B"), Color.parseColor("#CBD5E1"));
            extractBtn.setEnabled(false);
            extractBtn.setAlpha(0.8f);
            LinearLayout.LayoutParams extractParams = new LinearLayout.LayoutParams(0, dp(34), 1.3f);
            actionRow.addView(extractBtn, extractParams);

            bottomBar.addView(actionRow, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            verifyDoneBtn = createActionBtn("完成验证并返回", Color.parseColor("#059669"), Color.WHITE, Color.TRANSPARENT);
            verifyDoneBtn.setTypeface(Typeface.DEFAULT_BOLD);
            verifyDoneBtn.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    finishWithVerifiedSession();
                }
            });
            LinearLayout.LayoutParams doneParams = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, dp(42));
            doneParams.setMargins(0, dp(8), 0, 0);
            bottomBar.addView(verifyDoneBtn, doneParams);
        } else {
            Button copyBtn = createActionBtn("复制源码", Color.WHITE, Color.parseColor("#0F172A"), Color.parseColor("#CBD5E1"));
            copyBtn.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    captureDomAndFinish("copy");
                }
            });
            LinearLayout.LayoutParams copyParams = new LinearLayout.LayoutParams(0, dp(42), 1f);
            copyParams.setMargins(0, 0, dp(6), 0);
            actionRow.addView(copyBtn, copyParams);

            Button fillBtn = createActionBtn("回填源码", Color.WHITE, Color.parseColor("#0F172A"), Color.parseColor("#CBD5E1"));
            fillBtn.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    captureDomAndFinish("fill");
                }
            });
            LinearLayout.LayoutParams fillParams = new LinearLayout.LayoutParams(0, dp(42), 1f);
            fillParams.setMargins(0, 0, dp(6), 0);
            actionRow.addView(fillBtn, fillParams);

            Button extractBtn = createActionBtn("一键提取当前页", Color.parseColor("#2563EB"), Color.WHITE, Color.TRANSPARENT);
            extractBtn.setTypeface(Typeface.DEFAULT_BOLD);
            extractBtn.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    captureDomAndFinish("extract");
                }
            });
            LinearLayout.LayoutParams extractParams = new LinearLayout.LayoutParams(0, dp(42), 1.4f);
            actionRow.addView(extractBtn, extractParams);

            bottomBar.addView(actionRow, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }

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
        uaToggleBtn.setText(isDesktopMode ? "桌面UA" : "手机UA");
    }

    private boolean isPopupShieldActive() {
        return blockPopups && challengeCleared;
    }

    private void cancelChallengeShieldTimers() {
        if (challengeShieldPollRunnable != null) {
            challengeHandler.removeCallbacks(challengeShieldPollRunnable);
            challengeShieldPollRunnable = null;
        }
        if (overlayCleanRunnable != null) {
            challengeHandler.removeCallbacks(overlayCleanRunnable);
            overlayCleanRunnable = null;
        }
    }

    private void scheduleChallengeShieldCheck(final WebView view) {
        if (view == null || isFinishing() || autoCloseFinished) return;
        cancelChallengeShieldTimers();
        if (challengeCleared) {
            if (blockPopups) {
                injectPopupShield(view, false);
            }
            return;
        }
        challengeShieldPollRunnable = new Runnable() {
            @Override
            public void run() {
                if (autoCloseFinished || isFinishing() || webView == null) {
                    challengeShieldPollRunnable = null;
                    return;
                }
                webView.evaluateJavascript(
                        "(function(){var h=document.documentElement?document.documentElement.outerHTML:'';"
                                + "var clean=h.replace(/data:image\\/[^\"'\\s>]+/gi,'data:img');"
                                + "var cf=Boolean(window._cf_chl_opt||document.querySelector('script[src*=\"/cdn-cgi/challenge-platform/\"],iframe[src*=\"challenges.cloudflare.com\"],#challenge-error-text,#challenge-running,.cf-turnstile,input[name=\"cf-turnstile-response\"]'));"
                                + "return JSON.stringify({t:document.title||'',l:h.length,s:clean.slice(0,8000),cf:cf});})()",
                        new ValueCallback<String>() {
                            @Override
                            public void onReceiveValue(String value) {
                                if (autoCloseFinished || isFinishing() || webView == null) {
                                    challengeShieldPollRunnable = null;
                                    return;
                                }
                                boolean cleared = false;
                                boolean isChallenge = false;
                                try {
                                    if (value != null && !"null".equals(value)) {
                                        Object parsed = new JSONTokener(value).nextValue();
                                        String jsonStr = parsed instanceof String ? (String) parsed : value;
                                        JSONObject obj = new JSONObject(jsonStr);
                                        String t = obj.optString("t", "");
                                        int htmlLen = obj.optInt("l", 0);
                                        String snippet = obj.optString("s", "");
                                        boolean domCf = obj.optBoolean("cf", false);
                                        isChallenge = domCf || looksLikeChallengePage(t, snippet);
                                        if (!isChallenge && htmlLen > 300) {
                                            cleared = true;
                                        }
                                    }
                                } catch (Exception ignored) {
                                    cleared = false;
                                }
                                if (cleared) {
                                    challengeCleared = true;
                                    challengeClearedAtMs = System.currentTimeMillis();
                                    challengeShieldPollRunnable = null;
                                    updatePopupBlockButton();
                                    if (blockPopups) {
                                        injectPopupShield(webView, false);
                                        overlayCleanRunnable = new Runnable() {
                                            @Override
                                            public void run() {
                                                overlayCleanRunnable = null;
                                                if (webView != null && isPopupShieldActive() && !isFinishing() && !autoCloseFinished) {
                                                    runOverlayCleaner(webView, false);
                                                }
                                            }
                                        };
                                        challengeHandler.postDelayed(overlayCleanRunnable, 900L);
                                        if (sawChallengeOnCurrentPage) {
                                            Toast.makeText(
                                                    InAppBrowserActivity.this,
                                                    "已通过人机验证，防弹窗拦截已自动开启",
                                                    Toast.LENGTH_SHORT
                                            ).show();
                                        }
                                    }
                                    maybeScheduleAutoCloseOnStream();
                                    return;
                                }
                                if (isChallenge) {
                                    sawChallengeOnCurrentPage = true;
                                }
                                updatePopupBlockButton();
                                if (challengeShieldPollRunnable != null) {
                                    challengeHandler.postDelayed(challengeShieldPollRunnable, 850L);
                                }
                            }
                        }
                );
            }
        };
        challengeHandler.postDelayed(challengeShieldPollRunnable, 450L);
    }

    private void updatePopupBlockButton() {
        if (popupBlockBtn == null) return;
        if (!blockPopups) {
            popupBlockBtn.setText("防弹窗:关");
            popupBlockBtn.setTextColor(Color.parseColor("#475569"));
            popupBlockBtn.setBackground(roundedBg(Color.parseColor("#F1F5F9"), Color.parseColor("#CBD5E1"), 6));
        } else if (!challengeCleared) {
            popupBlockBtn.setText("验证中·暂缓");
            popupBlockBtn.setTextColor(Color.parseColor("#B45309"));
            popupBlockBtn.setBackground(roundedBg(Color.parseColor("#FFFBEB"), Color.parseColor("#FCD34D"), 6));
        } else {
            String label = blockedPopupCount > 0 ? "防弹窗·拦" + blockedPopupCount : "防弹窗:开";
            popupBlockBtn.setText(label);
            popupBlockBtn.setTextColor(Color.parseColor("#047857"));
            popupBlockBtn.setBackground(roundedBg(Color.parseColor("#ECFDF5"), Color.parseColor("#6EE7B7"), 6));
        }
    }

    private void recordBlockedPopup(final String host) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                blockedPopupCount += 1;
                updatePopupBlockButton();
                long now = System.currentTimeMillis();
                if (now - lastPopupToastAt > 2500L) {
                    lastPopupToastAt = now;
                    String tip = (host != null && !host.isEmpty())
                            ? "已拦截广告弹窗 (" + host + ")，请继续点击播放"
                            : "已拦截广告弹窗，请继续点击播放";
                    Toast.makeText(InAppBrowserActivity.this, tip, Toast.LENGTH_SHORT).show();
                }
            }
        });
    }

    private static boolean isSafeVerifyHost(String host) {
        if (host == null || host.isEmpty()) return true;
        String h = host.toLowerCase(Locale.ROOT);
        return h.contains("cloudflare.com")
                || h.contains("challenges.cloudflare")
                || h.contains("hcaptcha.com")
                || h.contains("recaptcha.net")
                || h.endsWith("gstatic.com")
                || h.contains("ddos-guard.net");
    }

    private static String extractRegistrableDomain(String urlOrHost) {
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

    private static boolean isSameRootDomain(String currentUrl, String targetUrl) {
        String a = extractRegistrableDomain(currentUrl);
        String b = extractRegistrableDomain(targetUrl);
        return !a.isEmpty() && a.equals(b);
    }

    private void injectPopupShield(final WebView view, boolean alsoCleanOverlays) {
        if (view == null) return;
        String js = "(function(){"
                + "if(!window.__sfPopupShield){"
                + "window.__sfPopupShield=true;"
                + "var noop=function(){};"
                + "var fakeWin=function(u){return{closed:false,close:noop,focus:noop,blur:noop,postMessage:noop,document:{write:noop,writeln:noop,close:noop,open:noop},location:{href:String(u||''),replace:noop,assign:noop}};};"
                + "try{window.open=function(u){return fakeWin(u);};}catch(e){}"
                + "try{Object.defineProperty(window,'open',{configurable:true,writable:true,value:function(u){return fakeWin(u);}});}catch(e){}"
                + "}"
                + "})();";
        view.evaluateJavascript(js, null);
        if (alsoCleanOverlays) {
            runOverlayCleaner(view, false);
        }
    }

    private void runOverlayCleaner(final WebView view, final boolean showToast) {
        if (view == null) return;
        String js = "(function(){"
                + "var count=0;"
                + "var skipRe=/turnstile|captcha|cf-|challenge|plyr|jwplayer|vjs|video-js|controls|play-btn|poster/i;"
                + "var media=Array.prototype.slice.call(document.querySelectorAll('video,iframe:not([src*=\"challenges.cloudflare.com\"]):not([src*=\"recaptcha\"]):not([src*=\"hcaptcha\"])'));"
                + "var els=document.querySelectorAll('a,div,span');"
                + "for(var i=0;i<els.length;i++){"
                + "var el=els[i];"
                + "if(el.dataset&&el.dataset.sfCleaned)continue;"
                + "var idc=((el.id||'')+' '+(el.className||''));"
                + "if(skipRe.test(idc))continue;"
                + "var cs=window.getComputedStyle(el);"
                + "if(cs.pointerEvents==='none'||cs.display==='none'||cs.visibility==='hidden')continue;"
                + "var pos=cs.position;"
                + "var z=parseInt(cs.zIndex||'0',10)||0;"
                + "if((pos==='fixed'||pos==='absolute')&&z>=1){"
                + "var r=el.getBoundingClientRect();"
                + "if(r.width<120||r.height<80)continue;"
                + "var isTransparent=parseFloat(cs.opacity||'1')<=0.05||cs.backgroundColor==='rgba(0, 0, 0, 0)'||cs.backgroundColor==='transparent';"
                + "if(!isTransparent)continue;"
                + "if(el.querySelector('video,iframe,input,button,img,svg,canvas'))continue;"
                + "var txt=(el.textContent||'').replace(/\\s+/g,'');"
                + "if(txt.length>0)continue;"
                + "var coversMedia=false;"
                + "for(var m=0;m<media.length;m++){"
                + "var mr=media[m].getBoundingClientRect();"
                + "if(mr.width>100&&mr.height>60&&r.left<mr.right&&r.right>mr.left&&r.top<mr.bottom&&r.bottom>mr.top){coversMedia=true;break;}"
                + "}"
                + "var fullScreen=(r.width>=window.innerWidth*0.7&&r.height>=window.innerHeight*0.5&&z>=100);"
                + "var isBlankAdLink=(el.tagName==='A'&&el.target==='_blank'&&coversMedia);"
                + "if(coversMedia||fullScreen||isBlankAdLink){"
                + "el.style.setProperty('pointer-events','none','important');"
                + "el.dataset.sfCleaned='1';"
                + "count++;"
                + "}"
                + "}"
                + "}"
                + "return count;"
                + "})();";
        view.evaluateJavascript(js, new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String value) {
                int removed = 0;
                try {
                    if (value != null && !"null".equals(value)) {
                        removed = Integer.parseInt(value.replace("\"", "").trim());
                    }
                } catch (Exception ignored) {
                    removed = 0;
                }
                if (showToast) {
                    Toast.makeText(
                            InAppBrowserActivity.this,
                            removed > 0
                                    ? "已禁用 " + removed + " 层隐形广告遮罩，请直接点播放"
                                    : "未发现透明广告遮罩（已开启弹窗拦截）",
                            Toast.LENGTH_SHORT
                    ).show();
                } else if (removed > 0) {
                    Toast.makeText(
                            InAppBrowserActivity.this,
                            "已自动禁用 " + removed + " 层隐形广告遮罩",
                            Toast.LENGTH_SHORT
                    ).show();
                }
            }
        });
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
            allowNextManualNav = true;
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
        if (low.contains(".m3u8")
                || low.contains("/hls/")
                || low.contains("/hls1/")
                || low.contains("/hls2/")
                || low.contains("/v/eyj")
                || low.matches(".*(?:playlist|master|index|chunklist)[^/?#]*\\.txt(?:[/?#].*|$)")) {
            return "hls";
        }
        return "mp4";
    }

    private void recordStreamIfMatch(WebResourceRequest request) {
        if (request == null || request.getUrl() == null) return;
        String url = request.getUrl().toString();
        if (!(url.startsWith("http://") || url.startsWith("https://"))) return;
        if (SKIP_STREAM_PATTERN.matcher(url).find()) return;

        Map<String, String> headers = request.getRequestHeaders();
        String referer = "";
        String origin = "";
        boolean isVideoFetchDest = false;
        boolean hasByteRange = false;
        if (headers != null) {
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                String k = entry.getKey();
                if (k == null) continue;
                String v = entry.getValue();
                if ("referer".equalsIgnoreCase(k)) {
                    referer = sanitizeHeaderValue(v);
                } else if ("origin".equalsIgnoreCase(k)) {
                    origin = sanitizeHeaderValue(v);
                } else if ("sec-fetch-dest".equalsIgnoreCase(k) && v != null && "video".equalsIgnoreCase(v.trim())) {
                    isVideoFetchDest = true;
                } else if ("range".equalsIgnoreCase(k) && v != null && v.toLowerCase(Locale.ROOT).startsWith("bytes=")) {
                    hasByteRange = true;
                }
            }
        }
        String lowUrl = url.toLowerCase(Locale.ROOT);
        boolean looksLikeGenericVideoEndpoint = hasByteRange && (
                lowUrl.contains("/download")
                        || lowUrl.contains("/stream")
                        || lowUrl.contains("/video")
                        || lowUrl.contains("/media")
                        || lowUrl.contains("fid=")
                        || lowUrl.contains("file_id=")
                        || lowUrl.contains("mime=video")
        );
        if (!STREAM_URL_PATTERN.matcher(url).find() && !isVideoFetchDest && !looksLikeGenericVideoEndpoint) {
            return;
        }
        try {
            String pageUrl = (webView != null && webView.getUrl() != null) ? webView.getUrl() : initialUrl;
            Uri streamUri = Uri.parse(url);
            Uri pageUri = Uri.parse(pageUrl);
            String streamHost = streamUri.getHost() != null ? streamUri.getHost().toLowerCase(Locale.ROOT) : "";
            String pageHost = pageUri.getHost() != null ? pageUri.getHost().toLowerCase(Locale.ROOT) : "";
            String pageOrigin = (pageUri.getScheme() != null && pageUri.getAuthority() != null)
                    ? (pageUri.getScheme() + "://" + pageUri.getAuthority())
                    : "";
            if (!streamHost.isEmpty() && !pageHost.isEmpty() && !streamHost.equals(pageHost) && !pageOrigin.isEmpty()) {
                String refHost = "";
                if (!referer.isEmpty()) {
                    Uri ru = Uri.parse(referer);
                    refHost = ru.getHost() != null ? ru.getHost().toLowerCase(Locale.ROOT) : "";
                }
                if (referer.isEmpty() || refHost.equals(streamHost)) {
                    referer = pageOrigin + "/";
                }
                String originHost = "";
                if (!origin.isEmpty()) {
                    Uri ou = Uri.parse(origin);
                    originHost = ou.getHost() != null ? ou.getHost().toLowerCase(Locale.ROOT) : "";
                }
                if (origin.isEmpty() || originHost.equals(streamHost)) {
                    origin = pageOrigin;
                }
            }
        } catch (Exception ignored) {
            // keep original headers if URI parsing fails
        }

        final JSONObject capturedItem;
        final int count;
        synchronized (capturedStreams) {
            if (capturedStreams.containsKey(url) || capturedStreams.size() >= MAX_CAPTURED_STREAMS) {
                return;
            }
            try {
                capturedItem = new JSONObject();
                capturedItem.put("url", url);
                if (!referer.isEmpty()) capturedItem.put("referer", referer);
                if (!origin.isEmpty()) capturedItem.put("origin", origin);
                capturedItem.put("streamType", detectStreamType(url));
                capturedItem.put("probeStatus", "pending");
                capturedStreams.put(url, capturedItem);
            } catch (Exception ignored) {
                return;
            }
            count = capturedStreams.size();
        }

        final String probeReferer = referer;
        final String probeOrigin = origin;
        final String probeUa = isDesktopMode ? DESKTOP_UA : MOBILE_UA;
        final String probeCookie = readCookiesForUrl(url);
        new Thread(new Runnable() {
            @Override
            public void run() {
                JSONObject meta = NativeBrowserPlugin.probeStreamMetadata(
                        url,
                        capturedItem.optString("streamType", "mp4"),
                        probeReferer,
                        probeOrigin,
                        probeUa,
                        probeCookie,
                        true
                );
                String status = meta.optString("probeStatus", "unknown");
                synchronized (capturedStreams) {
                    try {
                        capturedItem.put("probeStatus", status);
                        if (meta.has("contentLengthBytes")) {
                            capturedItem.put("contentLengthBytes", meta.optLong("contentLengthBytes"));
                        }
                        if (meta.has("durationSec")) {
                            capturedItem.put("durationSec", meta.optDouble("durationSec"));
                        }
                        if (meta.optBoolean("adSuspect", false)) {
                            capturedItem.put("adSuspect", true);
                        }
                    } catch (Exception ignored) {
                    }
                }
                final boolean isTinyAd = "tiny_ad_clip".equals(status) || meta.optBoolean("adSuspect", false);
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        if (autoCloseFinished || isFinishing()) return;
                        if (isTinyAd) {
                            filteredAdCount += 1;
                        }
                        refreshStreamStatusUi();
                        maybeScheduleAutoCloseOnStream();
                        if (isTinyAd && !hasVerifiedRealStreamCaptured() && !showedAdFilterToast) {
                            showedAdFilterToast = true;
                            Toast.makeText(
                                    InAppBrowserActivity.this,
                                    "已自动过滤动态广告视频，请继续点击下方真实视频播放",
                                    Toast.LENGTH_SHORT
                            ).show();
                        }
                    }
                });
            }
        }, "sf-inapp-probe").start();

        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (autoCloseFinished || isFinishing()) return;
                refreshStreamStatusUi();
                if (count == 1 && !autoCloseOnStream) {
                    Toast.makeText(
                            InAppBrowserActivity.this,
                            verifyOnly
                                    ? "正在识别视频大小，确认正片后点底部「返回播放」"
                                    : "正在识别视频大小，点底部按钮可一并回填",
                            Toast.LENGTH_SHORT
                    ).show();
                }
            }
        });
    }

    private void refreshStreamStatusUi() {
        int realCount = 0;
        int unknownCount = 0;
        int adCount = 0;
        int pendingCount = 0;
        synchronized (capturedStreams) {
            for (JSONObject item : capturedStreams.values()) {
                String ps = item.optString("probeStatus", "pending");
                if (NativeBrowserPlugin.isStreamVerifiedReal(item)) {
                    realCount++;
                } else if (NativeBrowserPlugin.isStreamAdOrTinyClip(item)) {
                    adCount++;
                } else if ("pending".equals(ps)) {
                    pendingCount++;
                } else {
                    unknownCount++;
                }
            }
        }
        if (streamBadgeView != null) {
            if (realCount > 0) {
                streamBadgeView.setText("正片 " + realCount + (adCount > 0 ? " · 滤广" + adCount : ""));
                streamBadgeView.setVisibility(View.VISIBLE);
            } else if (unknownCount > 0) {
                streamBadgeView.setText("已捕流 " + unknownCount + (adCount > 0 ? " · 滤广" + adCount : ""));
                streamBadgeView.setVisibility(View.VISIBLE);
            } else if (pendingCount > 0) {
                streamBadgeView.setText("识别中 " + pendingCount + (adCount > 0 ? " · 滤广" + adCount : ""));
                streamBadgeView.setVisibility(View.VISIBLE);
            } else if (adCount > 0) {
                streamBadgeView.setText("已过滤广告 " + adCount);
                streamBadgeView.setVisibility(View.VISIBLE);
            }
        }
        if (verifyDoneBtn != null && !autoCloseStreamScheduled) {
            if (realCount > 0) {
                verifyDoneBtn.setText("已捕正片 " + realCount + " · 返回播放");
                verifyDoneBtn.setBackground(roundedBg(Color.parseColor("#047857"), Color.TRANSPARENT, 8));
            } else if (unknownCount > 0) {
                verifyDoneBtn.setText("已捕流 " + unknownCount + " · 返回播放");
                verifyDoneBtn.setBackground(roundedBg(Color.parseColor("#0F766E"), Color.TRANSPARENT, 8));
            } else if (adCount > 0 && pendingCount == 0) {
                verifyDoneBtn.setText("已过滤广告 " + adCount + " · 请点正片");
                verifyDoneBtn.setBackground(roundedBg(Color.parseColor("#475569"), Color.TRANSPARENT, 8));
            } else if (pendingCount > 0) {
                verifyDoneBtn.setText("正在校验视频大小...");
                verifyDoneBtn.setBackground(roundedBg(Color.parseColor("#0369A1"), Color.TRANSPARENT, 8));
            }
        }
    }

    private boolean hasAnyCapturedStream() {
        synchronized (capturedStreams) {
            return !capturedStreams.isEmpty();
        }
    }

    private boolean hasVerifiedRealStreamCaptured() {
        synchronized (capturedStreams) {
            for (JSONObject item : capturedStreams.values()) {
                if (NativeBrowserPlugin.isStreamVerifiedReal(item)) {
                    return true;
                }
            }
        }
        return false;
    }

    private boolean hasFullMediaStreamCaptured() {
        synchronized (capturedStreams) {
            for (JSONObject item : capturedStreams.values()) {
                if (NativeBrowserPlugin.isStreamAdOrTinyClip(item)) continue;
                String ps = item.optString("probeStatus", "pending");
                if ("pending".equals(ps) || "short_clip".equals(ps)) continue;
                String t = item.optString("streamType", "");
                if ("hls".equalsIgnoreCase(t)
                        || "dash".equalsIgnoreCase(t)
                        || "mp4".equalsIgnoreCase(t)) {
                    return true;
                }
            }
        }
        return false;
    }

    private boolean hasNonAdHlsOrDashUnknown() {
        synchronized (capturedStreams) {
            for (JSONObject item : capturedStreams.values()) {
                if (NativeBrowserPlugin.isStreamAdOrTinyClip(item)) continue;
                String ps = item.optString("probeStatus", "pending");
                if (!"unknown".equals(ps)) continue;
                String t = item.optString("streamType", "");
                if ("hls".equalsIgnoreCase(t) || "dash".equalsIgnoreCase(t)) {
                    return true;
                }
            }
        }
        return false;
    }

    private boolean maybeScheduleAutoCloseOnStream() {
        if (!autoCloseOnStream || autoCloseFinished) {
            return false;
        }
        if (!challengeCleared && sawChallengeOnCurrentPage) {
            return false;
        }
        boolean hasVerifiedReal = hasVerifiedRealStreamCaptured();
        boolean hasFallbackNonAd = !hasVerifiedReal && hasFullMediaStreamCaptured();
        if (!hasVerifiedReal && !hasFallbackNonAd) {
            return false;
        }
        // If we were waiting on a slow fallback timer and a real large/long feature stream just arrived,
        // upgrade immediately to the snappy 1.1s exit!
        if (autoCloseStreamScheduled && !(autoCloseIsFallbackMode && hasVerifiedReal)) {
            return false;
        }
        if (autoCloseStreamRunnable != null) {
            challengeHandler.removeCallbacks(autoCloseStreamRunnable);
            autoCloseStreamRunnable = null;
        }
        if (!gestureSavedForCurrentCapture && hasVerifiedReal) {
            maybePersistLearnedTapHint();
        }
        autoCloseStreamScheduled = true;
        autoCloseIsFallbackMode = !hasVerifiedReal;
        long delayMs = hasVerifiedReal ? 1100L : (hasNonAdHlsOrDashUnknown() ? 2800L : 4500L);
        if (verifyDoneBtn != null) {
            verifyDoneBtn.setText(hasVerifiedReal
                    ? "已验证正片 · 即将返回播放..."
                    : "已捕获流 · 等待确认正片...");
            verifyDoneBtn.setBackground(roundedBg(
                    Color.parseColor(hasVerifiedReal ? "#047857" : "#0F766E"),
                    Color.TRANSPARENT,
                    8
            ));
        }
        if (hasVerifiedReal) {
            Toast.makeText(
                    InAppBrowserActivity.this,
                    gestureSavedForCurrentCapture
                            ? "已验证正片流并记住播放位置，即将返回播放"
                            : "已验证正片流，即将自动返回播放",
                    Toast.LENGTH_SHORT
            ).show();
        }
        autoCloseStreamRunnable = new Runnable() {
            @Override
            public void run() {
                finishWithVerifiedSession();
            }
        };
        challengeHandler.postDelayed(autoCloseStreamRunnable, delayMs);
        return true;
    }

    private void captureTapHintAsync(final String pageUrl, final double nx, final double ny, final long tapAtMs) {
        if (webView == null) return;
        try {
            JSONObject fallback = new JSONObject();
            fallback.put("kind", "viewport");
            fallback.put("nx", nx);
            fallback.put("ny", ny);
            pendingTapHint = fallback;
            pendingTapAtMs = tapAtMs;
            pendingTapPageUrl = pageUrl;
        } catch (Exception ignored) {
            return;
        }
        final String js = "(function(){"
                + "try{"
                + "var vw=Math.max(1,window.innerWidth||document.documentElement.clientWidth||360);"
                + "var vh=Math.max(1,window.innerHeight||document.documentElement.clientHeight||640);"
                + "var cx=" + nx + "*vw,cy=" + ny + "*vh;"
                + "var el=document.elementFromPoint(cx,cy);if(!el)return null;"
                + "var isBadId=function(id){return !id||id.length>40||/\\d{5,}|^[0-9]|[^a-zA-Z0-9_-]/.test(id);};"
                + "var cur=el;"
                + "for(var d=0;d<6&&cur;d++){"
                + "  if(cur.tagName==='IFRAME'){"
                + "    var ir=cur.getBoundingClientRect();"
                + "    if(ir.width>=120&&ir.height>=80){"
                + "      var vis=[];var all=document.querySelectorAll('iframe');"
                + "      for(var i=0;i<all.length;i++){var ar=all[i].getBoundingClientRect();if(ar.width>=120&&ar.height>=80)vis.push(all[i]);}"
                + "      var idx=vis.indexOf(cur);var host='';"
                + "      try{var s=cur.getAttribute('src')||cur.getAttribute('data-src')||'';if(s)host=new URL(s,location.href).host.toLowerCase();}catch(e){}"
                + "      var rx=Math.max(0.05,Math.min(0.95,(cx-ir.left)/ir.width));"
                + "      var ry=Math.max(0.05,Math.min(0.95,(cy-ir.top)/ir.height));"
                + "      return JSON.stringify({kind:'iframe',iframeIdx:idx,srcHost:host,relX:rx,relY:ry,nx:" + nx + ",ny:" + ny + "});"
                + "    }"
                + "  }"
                + "  cur=cur.parentElement;"
                + "}"
                + "var tag=(el.tagName||'').toLowerCase();"
                + "if(tag==='html'||tag==='body')return null;"
                + "var r=el.getBoundingClientRect();"
                + "if(r.width<16||r.height<16)return null;"
                + "var sel='';"
                + "if(!isBadId(el.id)){sel='#'+el.id;}"
                + "else if(el.getAttribute&&el.getAttribute('data-plyr')){sel='[data-plyr=\"'+el.getAttribute('data-plyr')+'\"]';}"
                + "else if(typeof el.className==='string'&&el.className.trim()){"
                + "  var parts=el.className.trim().split(/\\s+/).filter(function(c){return c&&c.length<32&&!/^[0-9]/.test(c)&&!/[^a-zA-Z0-9_-]/.test(c)&&!/\\d{5,}/.test(c);}).slice(0,2);"
                + "  if(parts.length>0)sel=tag+'.'+parts.join('.');}"
                + "if(sel){try{if(document.querySelector(sel)!==el)sel='';}catch(e){sel='';}}"
                + "if(!sel)return null;"
                + "var erx=Math.max(0.05,Math.min(0.95,(cx-r.left)/r.width));"
                + "var ery=Math.max(0.05,Math.min(0.95,(cy-r.top)/r.height));"
                + "return JSON.stringify({kind:'selector',selector:sel,relX:erx,relY:ery,nx:" + nx + ",ny:" + ny + "});"
                + "}catch(e){return null;}"
                + "})()";
        webView.evaluateJavascript(js, new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String value) {
                try {
                    if (pendingTapAtMs != tapAtMs || value == null || "null".equals(value)) return;
                    Object parsed = new JSONTokener(value).nextValue();
                    String jsonStr = parsed instanceof String ? (String) parsed : value;
                    if (jsonStr == null || jsonStr.isEmpty() || "null".equals(jsonStr)) return;
                    JSONObject obj = new JSONObject(jsonStr);
                    pendingTapHint = obj;
                    if (hasFullMediaStreamCaptured() && !gestureSavedForCurrentCapture) {
                        maybePersistLearnedTapHint();
                    }
                } catch (Exception ignored) {
                    // keep viewport fallback
                }
            }
        });
    }

    private void maybePersistLearnedTapHint() {
        JSONObject hint = pendingTapHint;
        long tapAt = pendingTapAtMs;
        String tapUrl = pendingTapPageUrl;
        if (hint == null || gestureSavedForCurrentCapture || tapAt <= 0L) return;
        long now = System.currentTimeMillis();
        if ((now - tapAt) > 20000L) return;
        String currentUrl = (webView != null && webView.getUrl() != null) ? webView.getUrl() : initialUrl;
        if (!isSameRootDomain(tapUrl, currentUrl)) return;
        NativeBrowserPlugin.savePlayerGestureHint(InAppBrowserActivity.this, tapUrl, hint);
        gestureSavedForCurrentCapture = true;
    }

    private void finishWithVerifiedSession() {
        if (autoCloseFinished || isFinishing()) return;
        autoCloseFinished = true;
        cancelAllPendingRunnables();
        if (!gestureSavedForCurrentCapture && hasFullMediaStreamCaptured()) {
            maybePersistLearnedTapHint();
        }
        String currentUrl = (webView != null && webView.getUrl() != null) ? webView.getUrl() : initialUrl;
        String currentTitle = (webView != null && webView.getTitle() != null) ? webView.getTitle() : "";
        String currentUa = (webView != null) ? sanitizeHeaderValue(webView.getSettings().getUserAgentString()) : "";
        try {
            CookieManager.getInstance().flush();
        } catch (Exception ignored) {
            // ignore cookie flush error
        }
        String cookies = readCookiesForUrl(currentUrl);
        String streamsJson = serializeCapturedStreams();
        Intent result = new Intent();
        result.putExtra(RESULT_URL, currentUrl);
        result.putExtra(RESULT_TITLE, currentTitle);
        result.putExtra(RESULT_ACTION, "verify_done");
        result.putExtra(RESULT_COOKIES, cookies);
        result.putExtra(RESULT_USER_AGENT, currentUa);
        result.putExtra(RESULT_STREAMS_JSON, streamsJson);
        setResult(RESULT_OK, result);
        finish();
    }

    private void cancelAllPendingRunnables() {
        if (challengePollRunnable != null) {
            challengeHandler.removeCallbacks(challengePollRunnable);
            challengePollRunnable = null;
        }
        cancelChallengeShieldTimers();
        if (autoCloseStreamRunnable != null) {
            challengeHandler.removeCallbacks(autoCloseStreamRunnable);
            autoCloseStreamRunnable = null;
        }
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
        List<JSONObject> all = new ArrayList<>();
        synchronized (capturedStreams) {
            all.addAll(capturedStreams.values());
        }
        // Drop confirmed dynamic ad / tiny clips whenever at least one non-ad stream exists
        List<JSONObject> nonAd = new ArrayList<>();
        for (JSONObject item : all) {
            if (!NativeBrowserPlugin.isStreamAdOrTinyClip(item)) {
                nonAd.add(item);
            }
        }
        List<JSONObject> list = nonAd.isEmpty() ? all : nonAd;
        // Reverse so later main-feature streams precede early pre-roll clips
        Collections.reverse(list);
        // Strictly rank verified large/long feature streams ahead of unverified/short/ad clips
        Collections.sort(list, new Comparator<JSONObject>() {
            private int rank(JSONObject item) {
                int tier;
                if (NativeBrowserPlugin.isStreamVerifiedReal(item)) {
                    tier = -100;
                } else if (NativeBrowserPlugin.isStreamAdOrTinyClip(item)) {
                    tier = 1000;
                } else if ("short_clip".equals(item.optString("probeStatus", ""))) {
                    tier = 50;
                } else {
                    tier = 0;
                }
                String t = item.optString("streamType", "hls");
                int typeRank = "hls".equalsIgnoreCase(t) ? 0 : ("dash".equalsIgnoreCase(t) ? 1 : 2);
                return tier + typeRank;
            }
            @Override
            public int compare(JSONObject a, JSONObject b) {
                int rc = Integer.compare(rank(a), rank(b));
                if (rc != 0) return rc;
                long sb = b.optLong("contentLengthBytes", 0L) - a.optLong("contentLengthBytes", 0L);
                if (Math.abs(sb) > 524288L) return sb > 0 ? 1 : -1;
                double dd = b.optDouble("durationSec", 0.0) - a.optDouble("durationSec", 0.0);
                if (Math.abs(dd) > 20.0) return dd > 0 ? 1 : -1;
                return 0;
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
        if (verifyOnly && !autoCaptureHtml && ("copy".equals(action) || "fill".equals(action) || "extract".equals(action))) {
            Toast.makeText(InAppBrowserActivity.this, "本站已提取，仅验证模式下已禁用源码提取", Toast.LENGTH_SHORT).show();
            return;
        }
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
        } else if (verifyOnly && (hasAnyCapturedStream() || challengeCleared)) {
            finishWithVerifiedSession();
        } else {
            setResult(RESULT_CANCELED);
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        autoCloseFinished = true;
        cancelAllPendingRunnables();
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

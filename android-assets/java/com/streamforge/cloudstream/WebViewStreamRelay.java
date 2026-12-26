package com.streamforge.cloudstream;

import android.annotation.SuppressLint;
import android.content.Context;
import android.net.http.SslError;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.net.URL;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Headless Android Chromium WebView fetch relay.
 *
 * Executes media playlist (.m3u8) and segment (.ts/.jpeg/.mp4/.bin) fetches
 * inside Android's real Chromium Blink engine (real BoringSSL JA3/JA4 TLS,
 * HTTP/2 ALPN, Client Hints, Sec-Fetch headers, and shared CookieManager)
 * from the parent site's exact origin (e.g. https://missav.ws/), bypassing
 * Cloudflare/CDN TLS-fingerprint HTTP 403 blocks that reject Java HttpURLConnection.
 *
 * Binary transfer uses a fast zero-Base64 loopback POST to FloatingPipService's
 * 127.0.0.1 proxy when available, with an automatic chunked @JavascriptInterface
 * Base64 fallback for universal compatibility across all Android WebView builds.
 */
public class WebViewStreamRelay {
    private static final String DEFAULT_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

    private static final int MAX_RELAY_BODY_BYTES = 32 * 1024 * 1024;

    private static final String RELAY_HTML =
            "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><script>"
            + "(function(){"
            + "var hostMode={};"
            + "function getHost(u){try{return new URL(u).hostname.toLowerCase();}catch(e){return '';}}"
            + "function u8ToB64(u8){"
            + "  var CHUNK=0x8000,parts=[];"
            + "  for(var i=0;i<u8.length;i+=CHUNK){"
            + "    parts.push(String.fromCharCode.apply(null,u8.subarray(i,Math.min(i+CHUNK,u8.length))));"
            + "  }"
            + "  return btoa(parts.join(''));"
            + "}"
            + "function deliverViaBridge(reqId,status,ct,finalUrl,cr,ar,buf){"
            + "  var b=window.__sfRelayBridge;"
            + "  if(!b)return;"
            + "  var u8=new Uint8Array(buf||new ArrayBuffer(0));"
            + "  var SLICE=147456;"
            + "  for(var off=0;off<u8.length;off+=SLICE){"
            + "    b.appendChunk(reqId,u8ToB64(u8.subarray(off,Math.min(off+SLICE,u8.length))));"
            + "  }"
            + "  b.finish(reqId,status,ct||'',finalUrl||'',cr||'',ar||'','');"
            + "}"
            + "async function fetchOnce(url,mode,rangeHeader,signal){"
            + "  var opts={method:'GET',mode:'cors',redirect:'follow',cache:'no-store',signal:signal};"
            + "  if(mode===0){opts.credentials='omit';}"
            + "  else if(mode===1){opts.credentials='include';}"
            + "  else{opts.credentials='omit';opts.referrerPolicy='no-referrer';}"
            + "  var cleanRange=(rangeHeader&&!/^bytes=0-$/i.test(String(rangeHeader).trim()))?String(rangeHeader).trim():'';"
            + "  if(cleanRange){opts.headers={'Range':cleanRange};}"
            + "  try{"
            + "    return await fetch(url,opts);"
            + "  }catch(e){"
            + "    if(cleanRange){delete opts.headers;return await fetch(url,opts);}"
            + "    throw e;"
            + "  }"
            + "}"
            + "window.__sfRelayFetch=async function(reqId,url,rangeHeader,relayPostUrl,timeoutMs){"
            + "  var ctrl=(typeof AbortController!=='undefined')?new AbortController():null;"
            + "  var timer=setTimeout(function(){try{if(ctrl)ctrl.abort();}catch(e){}},Math.max(4000,timeoutMs||15000));"
            + "  try{"
            + "    var host=getHost(url);"
            + "    var preferred=(host&&typeof hostMode[host]==='number')?hostMode[host]:0;"
            + "    var order=[preferred];"
            + "    for(var m=0;m<=2;m++){if(order.indexOf(m)<0)order.push(m);}"
            + "    var resp=null,lastErr=null;"
            + "    for(var i=0;i<order.length;i++){"
            + "      var mode=order[i];"
            + "      try{"
            + "        var r=await fetchOnce(url,mode,rangeHeader,ctrl?ctrl.signal:undefined);"
            + "        if(r.status>=200&&r.status<400){"
            + "          resp=r;"
            + "          if(host)hostMode[host]=mode;"
            + "          break;"
            + "        }"
            + "        if(!resp)resp=r;"
            + "        if(r.status!==400&&r.status!==403&&r.status!==503)break;"
            + "      }catch(fe){lastErr=fe;}"
            + "    }"
            + "    if(!resp){throw lastErr||new Error('fetch_failed');}"
            + "    var status=resp.status;"
            + "    var ct=resp.headers.get('content-type')||'';"
            + "    var finalUrl=resp.url||url;"
            + "    var cr=resp.headers.get('content-range')||'';"
            + "    var ar=resp.headers.get('accept-ranges')||'';"
            + "    var cl=parseInt(resp.headers.get('content-length')||'0',10)||0;"
            + "    if(cl>33554432){throw new Error('payload_too_large_for_relay_'+cl);}"
            + "    var buf=await resp.arrayBuffer();"
            + "    var posted=false;"
            + "    if(relayPostUrl){"
            + "      try{"
            + "        var pr=await fetch(relayPostUrl,{"
            + "          method:'POST',"
            + "          mode:'cors',"
            + "          headers:{"
            + "            'Content-Type':'application/octet-stream',"
            + "            'X-SF-Status':String(status),"
            + "            'X-SF-CT':ct,"
            + "            'X-SF-Final-Url':finalUrl,"
            + "            'X-SF-CR':cr,"
            + "            'X-SF-AR':ar"
            + "          },"
            + "          body:buf"
            + "        });"
            + "        if(pr&&pr.ok)posted=true;"
            + "      }catch(pe){posted=false;}"
            + "    }"
            + "    if(!posted){deliverViaBridge(reqId,status,ct,finalUrl,cr,ar,buf);}"
            + "  }catch(err){"
            + "    var msg=(err&&err.message)?String(err.message):String(err||'relay_error');"
            + "    if(window.__sfRelayBridge){window.__sfRelayBridge.fail(reqId,msg);}"
            + "  }finally{clearTimeout(timer);}"
            + "};"
            + "})();"
            + "</script></body></html>";

    public static class RelayResult {
        public int status;
        public String contentType = "";
        public String finalUrl = "";
        public String contentRange = "";
        public String acceptRanges = "";
        public byte[] body = new byte[0];
        public String error = "";
    }

    private static class PendingRelay {
        final CountDownLatch latch = new CountDownLatch(1);
        final ByteArrayOutputStream chunkBuffer = new ByteArrayOutputStream();
        volatile RelayResult result;
    }

    private final Context appContext;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicInteger reqIdGen = new AtomicInteger(1);
    private final ConcurrentHashMap<String, PendingRelay> pendingMap = new ConcurrentHashMap<>();
    private final Object initLock = new Object();

    private volatile WebView webView;
    private volatile String currentBaseUrl = "";
    private volatile String currentUserAgent = "";
    private volatile CountDownLatch pageReadyLatch;
    private volatile boolean destroyed = false;

    public WebViewStreamRelay(Context context) {
        this.appContext = context.getApplicationContext();
    }

    public String allocateRequestId() {
        return String.valueOf(reqIdGen.getAndIncrement());
    }

    /**
     * Delivers raw binary bytes received directly from a loopback POST
     * (zero Base64 encoding/decoding overhead).
     */
    public void deliverDirectBytes(
            String reqId,
            int status,
            String contentType,
            String finalUrl,
            String contentRange,
            String acceptRanges,
            byte[] body,
            String error
    ) {
        if (reqId == null) return;
        PendingRelay pending = pendingMap.get(reqId);
        if (pending == null) return;
        RelayResult res = new RelayResult();
        res.status = status;
        res.contentType = contentType != null ? contentType : "";
        res.finalUrl = finalUrl != null ? finalUrl : "";
        res.contentRange = contentRange != null ? contentRange : "";
        res.acceptRanges = acceptRanges != null ? acceptRanges : "";
        res.body = body != null ? body : new byte[0];
        res.error = error != null ? error : "";
        pending.result = res;
        pending.latch.countDown();
    }

    /**
     * Fetches targetUrl via Chromium Blink fetch() from baseOriginUrl.
     * Must be called from a background worker thread (never the main UI thread).
     */
    public RelayResult fetch(
            final String reqId,
            final String targetUrl,
            final String baseOriginUrl,
            final String userAgent,
            final String rangeHeader,
            final String relayPostUrl,
            final int timeoutMs
    ) {
        RelayResult errRes = new RelayResult();
        if (destroyed) {
            errRes.error = "relay_destroyed";
            return errRes;
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            errRes.error = "cannot_call_on_main_thread";
            return errRes;
        }

        final String safeBase = normalizeBaseOrigin(baseOriginUrl, targetUrl);
        final String safeUa = (userAgent != null && !userAgent.trim().isEmpty())
                ? userAgent.trim()
                : DEFAULT_UA;
        final int effectiveTimeout = Math.max(5000, Math.min(25000, timeoutMs));

        if (!ensureReady(safeBase, safeUa)) {
            errRes.error = "webview_init_failed";
            return errRes;
        }

        PendingRelay pending = new PendingRelay();
        pendingMap.put(reqId, pending);
        try {
            final String jsCall = "if(window.__sfRelayFetch){window.__sfRelayFetch("
                    + JSONObject.quote(reqId) + ","
                    + JSONObject.quote(targetUrl) + ","
                    + JSONObject.quote(rangeHeader != null ? rangeHeader : "") + ","
                    + JSONObject.quote(relayPostUrl != null ? relayPostUrl : "") + ","
                    + effectiveTimeout + ");}"
                    + "else if(window.__sfRelayBridge){window.__sfRelayBridge.fail("
                    + JSONObject.quote(reqId) + ",'relay_fn_missing');}";

            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (destroyed || webView == null) {
                        PendingRelay p = pendingMap.get(reqId);
                        if (p != null) {
                            RelayResult r = new RelayResult();
                            r.error = "webview_unavailable";
                            p.result = r;
                            p.latch.countDown();
                        }
                        return;
                    }
                    try {
                        webView.evaluateJavascript(jsCall, null);
                    } catch (Throwable t) {
                        PendingRelay p = pendingMap.get(reqId);
                        if (p != null) {
                            RelayResult r = new RelayResult();
                            r.error = t.getMessage() != null ? t.getMessage() : "eval_failed";
                            p.result = r;
                            p.latch.countDown();
                        }
                    }
                }
            });

            boolean completed = pending.latch.await(effectiveTimeout + 2500L, TimeUnit.MILLISECONDS);
            if (!completed || pending.result == null) {
                errRes.error = "relay_timeout";
                return errRes;
            }
            return pending.result;
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            errRes.error = "relay_interrupted";
            return errRes;
        } finally {
            pendingMap.remove(reqId);
        }
    }

    private boolean ensureReady(final String baseUrl, final String userAgent) {
        CountDownLatch waitLatch;
        synchronized (initLock) {
            if (destroyed) return false;
            boolean needReload = (webView == null)
                    || !baseUrl.equals(currentBaseUrl)
                    || !userAgent.equals(currentUserAgent);
            if (!needReload && pageReadyLatch != null) {
                waitLatch = pageReadyLatch;
            } else {
                final CountDownLatch nextLatch = new CountDownLatch(1);
                pageReadyLatch = nextLatch;
                currentBaseUrl = baseUrl;
                currentUserAgent = userAgent;
                waitLatch = nextLatch;

                mainHandler.post(new Runnable() {
                    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
                    @Override
                    public void run() {
                        if (destroyed) {
                            nextLatch.countDown();
                            return;
                        }
                        try {
                            if (webView == null) {
                                WebView wv = new WebView(appContext);
                                WebSettings settings = wv.getSettings();
                                settings.setJavaScriptEnabled(true);
                                settings.setDomStorageEnabled(true);
                                settings.setDatabaseEnabled(true);
                                settings.setAllowFileAccess(false);
                                settings.setAllowContentAccess(false);
                                settings.setJavaScriptCanOpenWindowsAutomatically(false);
                                settings.setBlockNetworkImage(true);
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                                    settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
                                    CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);
                                }
                                CookieManager.getInstance().setAcceptCookie(true);
                                wv.addJavascriptInterface(new RelayJsBridge(), "__sfRelayBridge");
                                wv.setWebViewClient(new WebViewClient() {
                                    @Override
                                    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                                        return true;
                                    }

                                    @Override
                                    public void onPageFinished(WebView view, String url) {
                                        super.onPageFinished(view, url);
                                        CountDownLatch l = pageReadyLatch;
                                        if (l != null) l.countDown();
                                    }

                                    @Override
                                    public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                                        handler.cancel();
                                    }
                                });
                                webView = wv;
                            }
                            webView.getSettings().setUserAgentString(userAgent);
                            webView.onResume();
                            webView.resumeTimers();
                            webView.loadDataWithBaseURL(baseUrl, RELAY_HTML, "text/html", "UTF-8", null);
                        } catch (Throwable ignored) {
                            nextLatch.countDown();
                        }
                    }
                });
            }
        }

        try {
            return waitLatch.await(4500L, TimeUnit.MILLISECONDS) && !destroyed && webView != null;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    public void destroy() {
        destroyed = true;
        for (PendingRelay p : pendingMap.values()) {
            RelayResult r = new RelayResult();
            r.error = "relay_destroyed";
            p.result = r;
            p.latch.countDown();
        }
        pendingMap.clear();
        CountDownLatch l = pageReadyLatch;
        if (l != null) l.countDown();

        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (webView != null) {
                    try {
                        webView.removeJavascriptInterface("__sfRelayBridge");
                        webView.stopLoading();
                        webView.destroy();
                    } catch (Throwable ignored) {
                    }
                    webView = null;
                }
            }
        });
    }

    private static String normalizeBaseOrigin(String candidate, String fallbackUrl) {
        String picked = extractOriginWithSlash(candidate);
        if (!picked.isEmpty()) return picked;
        picked = extractOriginWithSlash(fallbackUrl);
        if (!picked.isEmpty()) return picked;
        return "https://localhost/";
    }

    private static String extractOriginWithSlash(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "";
        try {
            URL u = new URL(raw.trim());
            String proto = u.getProtocol() != null ? u.getProtocol().toLowerCase(Locale.US) : "";
            if (!"http".equals(proto) && !"https".equals(proto)) return "";
            String auth = u.getAuthority();
            if (auth == null || auth.isEmpty()) return "";
            return proto + "://" + auth + "/";
        } catch (Exception ignored) {
            return "";
        }
    }

    private class RelayJsBridge {
        @JavascriptInterface
        public void appendChunk(String reqId, String b64Chunk) {
            if (reqId == null || b64Chunk == null || b64Chunk.isEmpty()) return;
            PendingRelay pending = pendingMap.get(reqId);
            if (pending == null) return;
            try {
                byte[] decoded = Base64.decode(b64Chunk, Base64.DEFAULT);
                synchronized (pending.chunkBuffer) {
                    if (pending.chunkBuffer.size() + decoded.length <= MAX_RELAY_BODY_BYTES) {
                        pending.chunkBuffer.write(decoded);
                    }
                }
            } catch (Exception ignored) {
            }
        }

        @JavascriptInterface
        public void finish(
                String reqId,
                int status,
                String contentType,
                String finalUrl,
                String contentRange,
                String acceptRanges,
                String error
        ) {
            if (reqId == null) return;
            PendingRelay pending = pendingMap.get(reqId);
            if (pending == null) return;
            byte[] bytes;
            synchronized (pending.chunkBuffer) {
                bytes = pending.chunkBuffer.toByteArray();
                pending.chunkBuffer.reset();
            }
            RelayResult res = new RelayResult();
            res.status = status;
            res.contentType = contentType != null ? contentType : "";
            res.finalUrl = finalUrl != null ? finalUrl : "";
            res.contentRange = contentRange != null ? contentRange : "";
            res.acceptRanges = acceptRanges != null ? acceptRanges : "";
            res.body = bytes;
            res.error = error != null ? error : "";
            pending.result = res;
            pending.latch.countDown();
        }

        @JavascriptInterface
        public void fail(String reqId, String error) {
            if (reqId == null) return;
            PendingRelay pending = pendingMap.get(reqId);
            if (pending == null) return;
            RelayResult res = new RelayResult();
            res.status = 0;
            res.error = error != null ? error : "relay_failed";
            pending.result = res;
            pending.latch.countDown();
        }
    }
}

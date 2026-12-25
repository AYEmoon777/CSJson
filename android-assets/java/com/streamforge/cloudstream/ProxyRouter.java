package com.streamforge.cloudstream;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.Authenticator;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.PasswordAuthentication;
import java.net.Proxy;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.Executor;

/**
 * Centralized SOCKS5 proxy router for Android native networking:
 * - Routes HttpURLConnection calls (ExoPlayer local stream proxy, native HTTP bridge,
 *   GitHub/APK updater, Cloud ASR/translation, Sherpa model download) via SOCKS5 or default route.
 * - Configures androidx.webkit.ProxyController with bypass rules for local loopback and
 *   per-site direct-routing hosts so WebView sniffing/browsing honors split routing.
 */
public final class ProxyRouter {
    private static final String TAG = "StreamForgeProxy";
    private static final String PREFS_NAME = "streamforge_proxy_prefs_v1";
    private static final String KEY_ENABLED = "enabled";
    private static final String KEY_HOST = "host";
    private static final String KEY_PORT = "port";
    private static final String KEY_USERNAME = "username";
    private static final String KEY_PASSWORD = "password";
    private static final String KEY_DIRECT_HOSTS = "direct_hosts";

    private static volatile boolean sInitialized = false;
    private static volatile boolean sEnabled = false;
    private static volatile String sHost = "127.0.0.1";
    private static volatile int sPort = 10808;
    private static volatile String sUsername = "";
    private static volatile String sPassword = "";
    private static volatile Set<String> sDirectHosts = Collections.emptySet();
    private static volatile boolean sWebViewProxyApplied = false;

    private static final Object LOCK = new Object();

    private ProxyRouter() {}

    public static final class TestResult {
        public final boolean ok;
        public final int latencyMs;
        public final String message;
        public final String authMethod;

        public TestResult(boolean ok, int latencyMs, String message, String authMethod) {
            this.ok = ok;
            this.latencyMs = latencyMs;
            this.message = message;
            this.authMethod = authMethod;
        }
    }

    public static void init(Context context) {
        if (context == null) return;
        synchronized (LOCK) {
            if (sInitialized) return;
            SharedPreferences prefs = context.getApplicationContext()
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            sEnabled = prefs.getBoolean(KEY_ENABLED, false);
            sHost = sanitizeHost(prefs.getString(KEY_HOST, "127.0.0.1"));
            sPort = sanitizePort(prefs.getInt(KEY_PORT, 10808));
            sUsername = safeTrim(prefs.getString(KEY_USERNAME, ""), 128);
            sPassword = safeSlice(prefs.getString(KEY_PASSWORD, ""), 128);
            Set<String> stored = prefs.getStringSet(KEY_DIRECT_HOSTS, null);
            sDirectHosts = stored != null
                    ? Collections.unmodifiableSet(new HashSet<>(stored))
                    : Collections.emptySet();
            sInitialized = true;
            updateAuthenticator();
        }
        if (sEnabled) {
            applyWebViewProxyOverride(context, null, true);
        }
    }

    public static void configure(
            Context context,
            boolean enabled,
            String host,
            int port,
            String username,
            String password,
            List<String> directHosts
    ) {
        String cleanHost = sanitizeHost(host);
        int cleanPort = sanitizePort(port);
        boolean valid = isValidHost(cleanHost) && cleanPort >= 1 && cleanPort <= 65535;
        boolean finalEnabled = enabled && valid;
        String cleanUser = safeTrim(username, 128);
        String cleanPass = safeSlice(password, 128);

        Set<String> hostSet = new HashSet<>();
        if (directHosts != null) {
            for (String raw : directHosts) {
                String h = extractCleanHostname(raw);
                if (h != null && !h.isEmpty()) {
                    hostSet.add(h);
                }
            }
        }

        synchronized (LOCK) {
            sEnabled = finalEnabled;
            sHost = valid ? cleanHost : "127.0.0.1";
            sPort = valid ? cleanPort : 10808;
            sUsername = cleanUser;
            sPassword = cleanPass;
            sDirectHosts = Collections.unmodifiableSet(hostSet);
            sInitialized = true;
            updateAuthenticator();
        }

        if (context != null) {
            SharedPreferences prefs = context.getApplicationContext()
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs.edit()
                    .putBoolean(KEY_ENABLED, sEnabled)
                    .putString(KEY_HOST, sHost)
                    .putInt(KEY_PORT, sPort)
                    .putString(KEY_USERNAME, sUsername)
                    .putString(KEY_PASSWORD, sPassword)
                    .putStringSet(KEY_DIRECT_HOSTS, new HashSet<>(sDirectHosts))
                    .apply();
            applyWebViewProxyOverride(context, null, true);
        }
    }

    public static boolean isEnabled() {
        return sEnabled && isValidHost(sHost) && sPort >= 1 && sPort <= 65535;
    }

    public static String getHost() {
        return sHost;
    }

    public static int getPort() {
        return sPort;
    }

    public static String getUsername() {
        return sUsername;
    }

    public static boolean shouldProxy(boolean useProxy) {
        return isEnabled() && useProxy;
    }

    public static Proxy getJavaProxy(boolean useProxy) {
        if (!shouldProxy(useProxy)) {
            return null;
        }
        return new Proxy(Proxy.Type.SOCKS, InetSocketAddress.createUnresolved(sHost, sPort));
    }

    /**
     * Opens an HttpURLConnection using the configured SOCKS5 proxy when global proxy is enabled
     * and useProxy is true; otherwise uses the app's default network route.
     */
    public static HttpURLConnection openConnection(URL url, boolean useProxy) throws IOException {
        Proxy proxy = getJavaProxy(useProxy);
        if (proxy != null) {
            return (HttpURLConnection) url.openConnection(proxy);
        }
        return (HttpURLConnection) url.openConnection();
    }

    /**
     * Ensures WebView proxy override matches the requested URL's proxy policy before loading.
     * Always bypasses loopback (127.0.0.1 / localhost) so Capacitor UI & local stream proxy work.
     */
    public static void ensureWebViewPolicyForUrl(Context context, String targetUrl, boolean useProxy) {
        if (context == null) return;
        if (!isEnabled()) {
            if (sWebViewProxyApplied) {
                applyWebViewProxyOverride(context, null, true);
            }
            return;
        }
        String host = extractCleanHostname(targetUrl);
        applyWebViewProxyOverride(context, host, useProxy);
    }

    public static void applyWebViewProxyOverride(
            final Context context,
            final String focusHost,
            final boolean focusUseProxy
    ) {
        if (context == null) return;
        Handler mainHandler = new Handler(Looper.getMainLooper());
        Runnable task = () -> applyWebViewProxyOverrideOnMain(focusHost, focusUseProxy);
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
        } else {
            mainHandler.post(task);
        }
    }

    private static void applyWebViewProxyOverrideOnMain(String focusHost, boolean focusUseProxy) {
        try {
            Class<?> featureClass = Class.forName("androidx.webkit.WebViewFeature");
            Method isSupported = featureClass.getMethod("isFeatureSupported", String.class);
            Object supportedObj = isSupported.invoke(null, "PROXY_OVERRIDE");
            if (!(supportedObj instanceof Boolean) || !((Boolean) supportedObj)) {
                return;
            }

            Class<?> controllerClass = Class.forName("androidx.webkit.ProxyController");
            Method getInstance = controllerClass.getMethod("getInstance");
            Object controller = getInstance.invoke(null);
            if (controller == null) return;

            Executor directExecutor = Runnable::run;
            Runnable noop = () -> {};

            if (!isEnabled()) {
                Method clearMethod = controllerClass.getMethod(
                        "clearProxyOverride", Executor.class, Runnable.class);
                clearMethod.invoke(controller, directExecutor, noop);
                sWebViewProxyApplied = false;
                return;
            }

            Class<?> configClass = Class.forName("androidx.webkit.ProxyConfig");
            Class<?> builderClass = Class.forName("androidx.webkit.ProxyConfig$Builder");
            Object builder = builderClass.getDeclaredConstructor().newInstance();

            Method addProxyRule = builderClass.getMethod("addProxyRule", String.class);
            Method addBypassRule = builderClass.getMethod("addBypassRule", String.class);
            Method buildMethod = builderClass.getMethod("build");

            String formattedHost = sHost.contains(":") ? "[" + sHost + "]" : sHost;
            addProxyRule.invoke(builder, "socks5://" + formattedHost + ":" + sPort);

            // Always bypass local loopback so Capacitor WebView & FloatingPipService local proxy stay direct
            addBypassRule.invoke(builder, "127.0.0.1");
            addBypassRule.invoke(builder, "localhost");
            addBypassRule.invoke(builder, "::1");
            addBypassRule.invoke(builder, "<local>");

            Set<String> effectiveDirect = new HashSet<>(sDirectHosts);
            if (focusHost != null && !focusHost.isEmpty()) {
                if (!focusUseProxy) {
                    effectiveDirect.add(focusHost);
                } else {
                    effectiveDirect.remove(focusHost);
                }
            }

            for (String h : effectiveDirect) {
                if (h == null || h.isEmpty()) continue;
                addBypassRule.invoke(builder, h);
                if (!h.startsWith("*.")) {
                    addBypassRule.invoke(builder, "*." + h);
                }
            }

            Object config = buildMethod.invoke(builder);
            Method setOverride = controllerClass.getMethod(
                    "setProxyOverride", configClass, Executor.class, Runnable.class);
            setOverride.invoke(controller, config, directExecutor, noop);
            sWebViewProxyApplied = true;
        } catch (Throwable t) {
            Log.w(TAG, "WebView ProxyController override skipped: " + t.getMessage());
        }
    }

    /**
     * Performs a real RFC 1928 / RFC 1929 SOCKS5 handshake to verify proxy reachability and auth.
     */
    public static TestResult testSocks5Handshake(
            String rawHost,
            int rawPort,
            String rawUsername,
            String rawPassword,
            int timeoutMs
    ) {
        String host = sanitizeHost(rawHost);
        int port = sanitizePort(rawPort);
        if (!isValidHost(host)) {
            return new TestResult(false, 0, "SOCKS5 代理地址格式无效", null);
        }
        if (port < 1 || port > 65535) {
            return new TestResult(false, 0, "SOCKS5 端口必须在 1-65535 之间", null);
        }

        String user = safeTrim(rawUsername, 128);
        String pass = safeSlice(rawPassword, 128);
        boolean hasAuth = !user.isEmpty();

        long started = System.currentTimeMillis();
        Socket socket = null;
        try {
            socket = new Socket();
            socket.connect(new InetSocketAddress(host, port), Math.max(1500, timeoutMs));
            socket.setSoTimeout(Math.max(1500, timeoutMs));

            OutputStream out = socket.getOutputStream();
            InputStream in = socket.getInputStream();

            if (hasAuth) {
                out.write(new byte[]{0x05, 0x02, 0x00, 0x02});
            } else {
                out.write(new byte[]{0x05, 0x01, 0x00});
            }
            out.flush();

            byte[] reply = readExact(in, 2);
            if ((reply[0] & 0xFF) != 0x05) {
                return new TestResult(false, 0, "目标端口不是有效的 SOCKS5 代理服务", null);
            }
            int method = reply[1] & 0xFF;
            if (method == 0xFF) {
                return new TestResult(false, 0, "SOCKS5 代理拒绝认证方式（请检查用户名/密码）", null);
            }

            String authMethod = "none";
            if (method == 0x02) {
                if (!hasAuth) {
                    return new TestResult(false, 0, "该 SOCKS5 代理需要用户名和密码认证", null);
                }
                byte[] uBytes = user.getBytes(StandardCharsets.UTF_8);
                byte[] pBytes = pass.getBytes(StandardCharsets.UTF_8);
                if (uBytes.length > 255 || pBytes.length > 255) {
                    return new TestResult(false, 0, "用户名或密码长度超出 SOCKS5 协议限制", null);
                }
                byte[] authBuf = new byte[3 + uBytes.length + pBytes.length];
                authBuf[0] = 0x01;
                authBuf[1] = (byte) uBytes.length;
                System.arraycopy(uBytes, 0, authBuf, 2, uBytes.length);
                authBuf[2 + uBytes.length] = (byte) pBytes.length;
                System.arraycopy(pBytes, 0, authBuf, 3 + uBytes.length, pBytes.length);
                out.write(authBuf);
                out.flush();

                byte[] authRep = readExact(in, 2);
                if ((authRep[1] & 0xFF) != 0x00) {
                    return new TestResult(false, 0, "SOCKS5 代理用户名或密码认证失败", null);
                }
                authMethod = "userpass";
            } else if (method != 0x00) {
                return new TestResult(false, 0, "不支持的 SOCKS5 认证模式: 0x" + Integer.toHexString(method), null);
            }

            int rtt = (int) Math.max(1L, System.currentTimeMillis() - started);
            return new TestResult(
                    true,
                    rtt,
                    "SOCKS5 握手成功（" + host + ":" + port + " · " + rtt + "ms）",
                    authMethod
            );
        } catch (Exception e) {
            String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
            return new TestResult(false, 0, "无法连接 SOCKS5 代理 " + host + ":" + port + "：" + msg, null);
        } finally {
            if (socket != null) {
                try {
                    socket.close();
                } catch (Exception ignored) {}
            }
        }
    }

    private static byte[] readExact(InputStream in, int len) throws IOException {
        byte[] buf = new byte[len];
        int offset = 0;
        while (offset < len) {
            int n = in.read(buf, offset, len - offset);
            if (n < 0) {
                throw new IOException("SOCKS5 代理连接意外关闭");
            }
            offset += n;
        }
        return buf;
    }

    private static void updateAuthenticator() {
        final String u = sUsername;
        final String p = sPassword;
        if (sEnabled && u != null && !u.isEmpty()) {
            Authenticator.setDefault(new Authenticator() {
                @Override
                protected PasswordAuthentication getPasswordAuthentication() {
                    if (getRequestorType() == RequestorType.PROXY
                            || (getRequestingHost() != null && getRequestingHost().equalsIgnoreCase(sHost))) {
                        return new PasswordAuthentication(u, (p != null ? p : "").toCharArray());
                    }
                    return null;
                }
            });
        } else {
            Authenticator.setDefault(null);
        }
    }

    private static String sanitizeHost(String raw) {
        if (raw == null) return "";
        String trimmed = raw.trim();
        if (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length() > 2) {
            trimmed = trimmed.substring(1, trimmed.length() - 1);
        }
        return trimmed;
    }

    private static boolean isValidHost(String host) {
        if (host == null || host.isEmpty() || host.length() > 253) return false;
        if (host.contains("://") || host.contains("/") || host.contains(" ") || host.contains("@")) {
            return false;
        }
        String lower = host.toLowerCase(Locale.ROOT);
        if (lower.equals("169.254.169.254")
                || lower.equals("169.254.170.2")
                || lower.startsWith("169.254.")
                || lower.equals("metadata.google.internal")
                || lower.equals("metadata.goog")) {
            return false;
        }
        return true;
    }

    private static int sanitizePort(int port) {
        return (port >= 1 && port <= 65535) ? port : 0;
    }

    private static String safeTrim(String s, int maxLen) {
        if (s == null) return "";
        String t = s.trim();
        return t.length() > maxLen ? t.substring(0, maxLen) : t;
    }

    private static String safeSlice(String s, int maxLen) {
        if (s == null) return "";
        return s.length() > maxLen ? s.substring(0, maxLen) : s;
    }

    private static String extractCleanHostname(String raw) {
        if (raw == null) return null;
        String t = raw.trim().toLowerCase(Locale.ROOT);
        if (t.isEmpty()) return null;
        try {
            if (t.startsWith("http://") || t.startsWith("https://")) {
                String h = new URL(t).getHost();
                return h != null ? h.toLowerCase(Locale.ROOT) : null;
            }
            int slash = t.indexOf('/');
            if (slash > 0) t = t.substring(0, slash);
            int colon = t.indexOf(':');
            if (colon > 0) t = t.substring(0, colon);
            return isValidHost(t) ? t : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    public static List<String> getDirectHostsCopy() {
        return new ArrayList<>(sDirectHosts);
    }
}

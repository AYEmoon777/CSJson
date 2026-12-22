package com.streamforge.cloudstream;

import android.app.Activity;
import android.content.Intent;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;

/**
 * Capacitor 6 bridge plugin exposing the native Android Chromium WebView browser
 * (InAppBrowserActivity) to the web UI for full mobile browsing and 1-tap HTML extraction.
 */
@CapacitorPlugin(name = "NativeBrowser")
public class NativeBrowserPlugin extends Plugin {
    @PluginMethod
    public void open(PluginCall call) {
        String url = call.getString("url", "https://example.com");
        String ua = call.getString("ua", "mobile");

        Intent intent = new Intent(getContext(), InAppBrowserActivity.class);
        intent.putExtra(InAppBrowserActivity.EXTRA_URL, url);
        intent.putExtra(InAppBrowserActivity.EXTRA_UA, ua);
        startActivityForResult(call, intent, "handleBrowserResult");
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
}

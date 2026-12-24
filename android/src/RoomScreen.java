package com.brainstormic.companion;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Color;
import android.net.Uri;
import android.webkit.CookieManager;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * WebView-hosted mobile room client using APK-bundled Markdown/KaTeX assets
 * over a locked-down virtual origin and a strict WebMessagePort RPC bridge.
 * Pairing tokens, server addresses, and TLS pins never leave native Java/Go.
 */
final class RoomScreen extends FrameLayout {
    private static final String VIRTUAL_HOST = "appassets.androidplatform.net";
    private static final String VIRTUAL_ORIGIN = "https://" + VIRTUAL_HOST;
    private static final String ENTRY_URL = VIRTUAL_ORIGIN + "/assets/mobile.html";

    private final Activity activity;
    private final RoomClient client;
    private final Consumer<String> leave;
    private final ExecutorService pollWorker = Executors.newSingleThreadExecutor();
    private final ExecutorService actionWorker = Executors.newFixedThreadPool(2);
    private final WebView webView;
    private WebMessagePort nativePort;
    private volatile boolean closed;
    private volatile boolean paused;

    RoomScreen(Activity activity, RoomClient client, Consumer<String> leave) {
        super(activity);
        this.activity = activity;
        this.client = client;
        this.leave = leave;
        setBackgroundColor(Color.WHITE);

        webView = new WebView(activity);
        webView.setBackgroundColor(Color.WHITE);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(false);
        settings.setDatabaseEnabled(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setSupportMultipleWindows(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);

        webView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                return serveBundledAsset(r);
            }

            @Override public void onPageFinished(WebView v, String url) {
                if (!closed && ENTRY_URL.equals(url)) {
                    setupBridgeChannel();
                }
            }
        });

        addView(webView, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
        webView.loadUrl(ENTRY_URL);
    }

    private WebResourceResponse serveBundledAsset(WebResourceRequest req) {
        Uri uri = req.getUrl();
        if (uri == null
            || !"GET".equalsIgnoreCase(req.getMethod())
            || !"https".equals(uri.getScheme())
            || !VIRTUAL_HOST.equals(uri.getHost())) {
            return forbidden();
        }
        String path = uri.getPath();
        if (path == null || !path.startsWith("/assets/")) return forbidden();
        String rel = path.substring("/assets/".length());
        if (rel.isEmpty() || rel.contains("..") || rel.contains("\\") || rel.startsWith("/")) {
            return forbidden();
        }
        try {
            InputStream stream = activity.getAssets().open(rel);
            String mime = mimeType(rel);
            String encoding = mime.startsWith("text/") || mime.equals("application/json") ? "utf-8" : null;
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            headers.put("X-Content-Type-Options", "nosniff");
            return new WebResourceResponse(mime, encoding, 200, "OK", headers, stream);
        } catch (IOException e) {
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null,
                new ByteArrayInputStream(new byte[0]));
        }
    }

    private static WebResourceResponse forbidden() {
        return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", null,
            new ByteArrayInputStream(new byte[0]));
    }

    private static String mimeType(String rel) {
        if (rel.endsWith(".html")) return "text/html";
        if (rel.endsWith(".js") || rel.endsWith(".mjs")) return "text/javascript";
        if (rel.endsWith(".css")) return "text/css";
        if (rel.endsWith(".woff2")) return "font/woff2";
        if (rel.endsWith(".woff")) return "font/woff";
        if (rel.endsWith(".ttf")) return "font/ttf";
        if (rel.endsWith(".svg")) return "image/svg+xml";
        if (rel.endsWith(".png")) return "image/png";
        if (rel.endsWith(".json")) return "application/json";
        return "application/octet-stream";
    }

    private void setupBridgeChannel() {
        if (nativePort != null) {
            try { nativePort.close(); } catch (Throwable ignored) {}
            nativePort = null;
        }
        WebMessagePort[] channel = webView.createWebMessageChannel();
        nativePort = channel[0];
        nativePort.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort port, WebMessage message) {
                if (closed || message == null) return;
                handleBridgeMessage(message.getData());
            }
        });
        webView.postWebMessage(
            new WebMessage("init", new WebMessagePort[]{channel[1]}),
            Uri.parse(VIRTUAL_ORIGIN));
        postEvent("lifecycle", paused ? "paused" : "resumed");
    }

    private void postToWeb(JSONObject msg) {
        activity.runOnUiThread(() -> {
            if (closed || nativePort == null) return;
            try {
                nativePort.postMessage(new WebMessage(msg.toString()));
            } catch (Throwable ignored) {}
        });
    }

    private void postEvent(String event, String detail) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("event", event);
            obj.put("detail", detail);
        } catch (JSONException ignored) {}
        postToWeb(obj);
    }

    private void replyOk(String id, Object data) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("id", id);
            obj.put("ok", true);
            obj.put("data", data);
        } catch (JSONException ignored) {}
        postToWeb(obj);
    }

    private void replyErr(String id, String code, String error) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("id", id);
            obj.put("ok", false);
            obj.put("code", code);
            obj.put("error", error);
        } catch (JSONException ignored) {}
        postToWeb(obj);
    }

    private static String enc(String val) {
        try { return URLEncoder.encode(val, StandardCharsets.UTF_8.name()); }
        catch (Exception e) { return ""; }
    }

    private void handleBridgeMessage(String raw) {
        if (raw == null || raw.isEmpty()) return;
        final String id;
        final String action;
        final JSONObject payload;
        try {
            JSONObject req = new JSONObject(raw);
            id = req.optString("id", "");
            action = req.optString("action", "");
            JSONObject p = req.optJSONObject("payload");
            payload = p != null ? p : new JSONObject();
        } catch (JSONException e) {
            return;
        }

        if ("leave".equals(action)) {
            String reason = payload.optString("reason", "");
            activity.runOnUiThread(() -> {
                if (closed) return;
                if (reason.isEmpty()) activity.onBackPressed();
                else leave.accept(reason);
            });
            return;
        }

        if ("copyText".equals(action)) {
            String text = payload.optString("text", "");
            activity.runOnUiThread(() -> {
                if (closed) return;
                try {
                    ClipboardManager cm = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        cm.setPrimaryClip(ClipData.newPlainText("Brainstormic", text));
                        Toast.makeText(activity, "已复制", Toast.LENGTH_SHORT).show();
                    }
                } catch (Throwable ignored) {}
                replyOk(id, new JSONObject());
            });
            return;
        }

        ExecutorService lane = "getRoom".equals(action) ? pollWorker : actionWorker;
        lane.execute(() -> {
            if (closed) return;
            try {
                JSONObject data = dispatchRpc(action, payload);
                replyOk(id, data);
            } catch (RoomClient.Expired e) {
                replyErr(id, "expired", "授权已结束，请重新扫码。");
                activity.runOnUiThread(() -> {
                    if (!closed) leave.accept("授权已结束，请重新扫码。");
                });
            } catch (RoomClient.Rejected e) {
                replyErr(id, e.status == 403 ? "forbidden" : "rejected", e.getMessage());
            } catch (javax.net.ssl.SSLException e) {
                replyErr(id, "tls", "证书验证失败，请核对时间或重新扫码。");
            } catch (IOException e) {
                replyErr(id, "network", "与电脑的连接已中断，正在重试。");
            } catch (JSONException e) {
                replyErr(id, "invalid", "请求格式无效");
            }
        });
    }

    private JSONObject dispatchRpc(String action, JSONObject payload) throws IOException, JSONException {
        switch (action) {
            case "getWorkspaces":
                return client.request("/workspaces", null);
            case "listSessions": {
                String wsId = payload.optString("workspaceId", "");
                String path = wsId.isEmpty() ? "/sessions" : "/sessions?workspaceId=" + enc(wsId);
                return client.request(path, null);
            }
            case "switchSession": {
                JSONObject body = new JSONObject();
                String wsId = payload.optString("workspaceId", "");
                if (!wsId.isEmpty()) body.put("workspaceId", wsId);
                body.put("sessionId", payload.optString("sessionId", ""));
                return client.request("/sessions/switch", body.toString());
            }
            case "createSession": {
                JSONObject body = new JSONObject();
                String wsId = payload.optString("workspaceId", "");
                if (!wsId.isEmpty()) body.put("workspaceId", wsId);
                String reqId = payload.optString("requestId", "");
                if (!reqId.isEmpty()) body.put("requestId", reqId);
                return client.request("/sessions/new", body.toString());
            }
            case "getRoom": {
                StringBuilder q = new StringBuilder("/room?");
                q.append("after=").append(Math.max(0L, payload.optLong("after", 0L)));
                long before = payload.optLong("before", 0L);
                if (before > 0L) q.append("&before=").append(before);
                int limit = payload.optInt("limit", 40);
                if (limit > 0) q.append("&limit=").append(Math.min(100, limit));
                String wsId = payload.optString("workspaceId", "");
                if (!wsId.isEmpty()) q.append("&workspaceId=").append(enc(wsId));
                String sessId = payload.optString("sessionId", "");
                if (!sessId.isEmpty()) q.append("&sessionId=").append(enc(sessId));
                return client.request(q.toString(), null);
            }
            case "sendMessage": {
                JSONObject body = new JSONObject();
                body.put("text", payload.optString("text", ""));
                body.put("id", payload.optString("id", ""));
                String wsId = payload.optString("workspaceId", "");
                String sessId = payload.optString("sessionId", "");
                if (!wsId.isEmpty()) body.put("workspaceId", wsId);
                if (!sessId.isEmpty()) body.put("sessionId", sessId);
                if (payload.has("epoch")) body.put("epoch", payload.optInt("epoch", 0));
                return client.request("/send", body.toString());
            }
            case "stopTurn": {
                JSONObject body = new JSONObject();
                body.put("turn", payload.optString("turn", ""));
                String wsId = payload.optString("workspaceId", "");
                String sessId = payload.optString("sessionId", "");
                if (!wsId.isEmpty()) body.put("workspaceId", wsId);
                if (!sessId.isEmpty()) body.put("sessionId", sessId);
                if (payload.has("epoch")) body.put("epoch", payload.optInt("epoch", 0));
                return client.request("/stop", body.toString());
            }
            default:
                throw new RoomClient.Rejected(400, "不支持的操作");
        }
    }

    void resume() {
        paused = false;
        webView.onResume();
        postEvent("lifecycle", "resumed");
    }

    void pause() {
        paused = true;
        postEvent("lifecycle", "paused");
        webView.onPause();
    }

    void close() {
        closed = true;
        paused = true;
        if (nativePort != null) {
            try { nativePort.close(); } catch (Throwable ignored) {}
            nativePort = null;
        }
        pollWorker.shutdownNow();
        actionWorker.shutdownNow();
        webView.stopLoading();
        removeAllViews();
        webView.destroy();
    }
}

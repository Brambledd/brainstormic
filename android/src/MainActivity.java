package com.brainstormic.companion;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.*;
import android.widget.*;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

public final class MainActivity extends Activity {
    private static final int SCAN = 1, IMAGE = 2;
    private static final int INK = 0xff24272b, MUTED = 0xff61696e;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final ExecutorService tailnetWorker = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private FrameLayout root;
    private SharedPreferences prefs;
    private WebView room;
    private RoomScreen nativeRoom;
    private int generation;
    private LinearLayout tailnetCard;
    private Runnable tailnetPoll;
    private boolean tailnetStarting;
    private boolean pendingAutoOpenLogin;
    private String tailnetStartError = "";
    private ConnectivityManager.NetworkCallback networkCallback;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getPreferences(MODE_PRIVATE);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.WHITE);
        getWindow().setStatusBarColor(Color.WHITE);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        if (Build.VERSION.SDK_INT >= 35) {
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(root);
        TailnetBridge.refreshLanTransport(this);
        registerNetworkMonitor();
        home("");
        if (TailnetBridge.isAvailable() && TailnetBridge.hasSavedState(this)) {
            startEmbeddedTailnet(false);
        }
    }

    private void registerNetworkMonitor() {
        if (!TailnetBridge.isAvailable()) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) { syncTailnetNetworkAsync(); }
                @Override public void onLinkPropertiesChanged(Network network, LinkProperties lp) { syncTailnetNetworkAsync(); }
                @Override public void onLost(Network network) { syncTailnetNetworkAsync(); }
            };
            cm.registerDefaultNetworkCallback(networkCallback);
        } catch (Throwable ignored) {
            networkCallback = null;
        }
    }

    private void syncTailnetNetworkAsync() {
        if (!TailnetBridge.isAvailable() || isDestroyed() || tailnetWorker.isShutdown()) return;
        try {
            tailnetWorker.execute(() -> TailnetBridge.syncNetwork(getApplicationContext()));
        } catch (Throwable ignored) {}
    }

    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }

    private TextView label(LinearLayout box, String text, int size, int color, int margin) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextColor(color);
        t.setTextSize(size);
        t.setLineSpacing(dp(3), 1);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = dp(margin);
        box.addView(t, params);
        return t;
    }

    private Button button(LinearLayout box, String title, boolean primary, View.OnClickListener handler) {
        Button b = new Button(this);
        b.setText(title);
        b.setTextSize(16);
        b.setTextColor(primary ? Color.WHITE : INK);
        b.setAllCaps(false);
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(primary ? INK : 0xfff1f3f4);
        shape.setCornerRadius(dp(15));
        b.setBackground(new android.graphics.drawable.RippleDrawable(
            android.content.res.ColorStateList.valueOf(0x33888888), shape, null));
        b.setOnClickListener(handler);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        b.setMinHeight(dp(50));
        params.topMargin = dp(12);
        box.addView(b, params);
        return b;
    }

    private void stopTailnetPolling() {
        if (tailnetPoll != null) {
            mainHandler.removeCallbacks(tailnetPoll);
            tailnetPoll = null;
        }
    }

    private void clear() {
        generation++;
        stopTailnetPolling();
        tailnetCard = null;
        if (nativeRoom != null) { nativeRoom.close(); nativeRoom = null; }
        root.removeAllViews();
        if (room != null) {
            WebView old = room;
            room = null;
            old.stopLoading();
            old.destroy();
        }
    }

    private void renderTailnetCard() {
        if (tailnetCard == null || !TailnetBridge.isAvailable()) return;
        tailnetCard.removeAllViews();
        TextView head = label(tailnetCard, "跨网连接 · 内嵌 Tailscale", 14, INK, 0);
        head.setTypeface(Typeface.DEFAULT_BOLD);

        if (tailnetStarting) {
            label(tailnetCard, "正在启动内嵌 Tailscale…", 13, MUTED, 6);
            stopTailnetPolling();
            return;
        }

        JSONObject st = TailnetBridge.status();
        String state = st.optString("state", "stopped");
        String ip = st.optString("ip", "");
        String account = st.optString("account", "");
        String loginUrl = st.optString("loginUrl", "");
        String err = st.optString("error", "");
        if ("stopped".equals(state) && !tailnetStartError.isEmpty()) {
            state = "error";
            err = tailnetStartError;
        }

        if ("running".equals(state)) {
            tailnetStartError = "";
            pendingAutoOpenLogin = false;
            String desc = "已就绪 · " + ip + (account.isEmpty() ? "" : " (" + account + ")");
            label(tailnetCard, desc, 13, 0xff28634e, 6);
            button(tailnetCard, "退出 Tailscale 账号", false, v -> {
                tailnetStarting = true;
                tailnetStartError = "";
                pendingAutoOpenLogin = false;
                renderTailnetCard();
                tailnetWorker.execute(() -> {
                    TailnetBridge.syncNetwork(getApplicationContext());
                    JSONObject res = TailnetBridge.logout();
                    runOnUiThread(() -> {
                        tailnetStarting = false;
                        if ("error".equals(res.optString("state", ""))) {
                            tailnetStartError = res.optString("error", "退出失败");
                        }
                        refreshTailnetCard();
                    });
                });
            });
            stopTailnetPolling();
        } else if ("needs_login".equals(state)) {
            tailnetStartError = "";
            label(tailnetCard, loginUrl.isEmpty()
                ? "正在获取登录链接…"
                : "首次跨网需登录你的 Tailscale 账号（免安装官方 App），登录后自动返回即可。", 13, 0xff8a5a18, 6);
            if (!loginUrl.isEmpty()) {
                button(tailnetCard, "前往浏览器登录 Tailscale", true, v -> openExternalUrl(loginUrl));
                if (pendingAutoOpenLogin) {
                    pendingAutoOpenLogin = false;
                    openExternalUrl(loginUrl);
                }
            }
            scheduleTailnetPoll();
        } else if ("starting".equals(state)) {
            label(tailnetCard, "正在连接 Tailscale 协调网络…", 13, MUTED, 6);
            scheduleTailnetPoll();
        } else if ("error".equals(state)) {
            pendingAutoOpenLogin = false;
            label(tailnetCard, "连接异常：" + (err.isEmpty() ? "请检查网络后重试" : err), 13, 0xff993921, 6);
            button(tailnetCard, "重试开启内嵌跨网", false, v -> startEmbeddedTailnet(true));
            stopTailnetPolling();
        } else {
            pendingAutoOpenLogin = false;
            label(tailnetCard, "出门用 4G/5G 连电脑时开启，无需在手机另外下载 Tailscale。", 13, MUTED, 6);
            button(tailnetCard, "开启内嵌跨网连接", false, v -> startEmbeddedTailnet(true));
            stopTailnetPolling();
        }
    }

    private void scheduleTailnetPoll() {
        stopTailnetPolling();
        if (tailnetCard == null) return;
        tailnetPoll = () -> {
            tailnetPoll = null;
            refreshTailnetCard();
        };
        mainHandler.postDelayed(tailnetPoll, 800);
    }

    private void refreshTailnetCard() {
        if (tailnetCard == null || isDestroyed()) return;
        renderTailnetCard();
    }

    private void startEmbeddedTailnet(boolean autoOpenBrowser) {
        if (!TailnetBridge.isAvailable() || tailnetStarting) return;
        tailnetStarting = true;
        tailnetStartError = "";
        pendingAutoOpenLogin = autoOpenBrowser;
        renderTailnetCard();
        tailnetWorker.execute(() -> {
            JSONObject res = TailnetBridge.start(getApplicationContext());
            runOnUiThread(() -> {
                tailnetStarting = false;
                if ("error".equals(res.optString("state", ""))) {
                    tailnetStartError = res.optString("error", "启动失败");
                    pendingAutoOpenLogin = false;
                }
                refreshTailnetCard();
            });
        });
    }

    private void openExternalUrl(String url) {
        if (url == null || (!url.startsWith("https://") && !url.startsWith("http://"))) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (Exception ignored) {
            Toast.makeText(this, "无法打开浏览器，请手动访问：" + url, Toast.LENGTH_LONG).show();
        }
    }

    private void home(String message) {
        clear();
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        box.setPadding(dp(28), dp(28), dp(28), dp(28));
        scroll.addView(box);
        root.addView(scroll);
        ImageView logo = new ImageView(this);
        logo.setImageResource(getApplicationInfo().icon);
        box.addView(logo, dp(58), dp(58));
        label(box, "Brainstormic", 18, INK, 12).setTypeface(Typeface.DEFAULT_BOLD);
        String address = prefs.getString("address", null);
        String tailnetAddress = prefs.getString("tailnetAddress", null);
        label(box, address == null ? "连接你的电脑" : "回到讨论室", 28, INK, 22)
            .setTypeface(Typeface.DEFAULT_BOLD);
        if (address != null) {
            String summary = tailnetAddress != null && !tailnetAddress.equals(address)
                ? address + "  /  " + tailnetAddress
                : address;
            label(box, "上次连接  ·  " + summary, 14, MUTED, 8);
            button(box, "重新连接", true, v -> open(address));
        } else {
            label(box, "打开电脑上的讨论室，在「工作区」中选择「连接手机」，点击「生成二维码」。", 15, MUTED, 10);
        }
        if (!message.isEmpty()) label(box, message, 14, 0xff993921, 14);
        box.addView(new View(this), 1, dp(8));
        button(box, "扫码连接电脑", address == null, v -> scan());
        button(box, "从图片识别二维码", false, v -> {
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("image/*");
            startActivityForResult(i, IMAGE);
        });

        if (TailnetBridge.isAvailable()) {
            tailnetCard = new LinearLayout(this);
            tailnetCard.setOrientation(LinearLayout.VERTICAL);
            tailnetCard.setPadding(dp(16), dp(14), dp(16), dp(14));
            GradientDrawable cardBg = new GradientDrawable();
            cardBg.setColor(0xfff7f9fa);
            cardBg.setStroke(dp(1), 0xffdce2e6);
            cardBg.setCornerRadius(dp(14));
            tailnetCard.setBackground(cardBg);
            LinearLayout.LayoutParams cardParams = new LinearLayout.LayoutParams(-1, -2);
            cardParams.topMargin = dp(18);
            box.addView(tailnetCard, cardParams);
            renderTailnetCard();
        } else {
            label(box, "请只连接自己的电脑。跨网使用时，两端需接入同一个 Tailscale 私有网络。", 14, MUTED, 18);
        }

        if (address != null) button(box, "忘记这台电脑", false, v -> {
            prefs.edit().clear().apply();
            WebStorage.getInstance().deleteAllData();
            busy("正在清除登录信息…");
            CookieManager.getInstance().removeAllCookies(ok -> {
                CookieManager.getInstance().flush();
                if (!isDestroyed()) home("");
            });
        });
    }

    private void scan() {
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, SCAN);
        } else startActivityForResult(new Intent(this, Scanner.class), SCAN);
    }

    @Override public void onRequestPermissionsResult(int id, String[] names, int[] grants) {
        if (id != SCAN) return;
        if (grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) scan();
        else home("没有相机权限，可从图片识别二维码。");
    }

    private void busy(String message) {
        clear();
        TextView t = new TextView(this);
        t.setGravity(Gravity.CENTER);
        t.setText(message);
        root.addView(t);
    }

    @Override protected void onActivityResult(int id, int result, Intent data) {
        if (result == RESULT_FIRST_USER && id == SCAN) home("相机不可用，请从图片识别。");
        if (result != RESULT_OK || data == null) return;
        if (id == SCAN) confirm(data.getStringExtra("pair"));
        if (id == IMAGE && data.getData() != null) {
            busy("正在识别二维码…");
            int ticket = generation;
            worker.execute(() -> {
                String text = Scanner.image(this, data.getData());
                runOnUiThread(() -> {
                    if (ticket == generation) { home(""); confirm(text); }
                });
            });
        }
    }

    private void confirm(String raw) {
        Pairing pairing = Pairing.parse(raw);
        if (pairing == null) { home("没有识别到 Brainstormic 配对码，请使用清晰的原图。"); return; }
        StringBuilder desc = new StringBuilder();
        if (pairing.lanAddress != null) desc.append("局域网：").append(pairing.lanAddress);
        if (pairing.tailnetAddress != null) {
            if (desc.length() > 0) desc.append("\n");
            desc.append("跨网 Tailscale：").append(pairing.tailnetAddress);
        }
        desc.append(pairing.pin != null
            ? "\n\n请核对电脑上显示的地址。应用将验证电脑证书，并通过加密连接进入当前讨论室。"
            : "\n\n旧版 Web 配对使用明文 HTTP。请仅在可信局域网或 Tailscale 中使用。");
        new AlertDialog.Builder(this).setTitle("连接这台电脑？")
            .setMessage(desc.toString())
            .setNegativeButton("取消", null).setPositiveButton("连接", (d, w) -> connect(pairing)).show();
    }

    private void connect(Pairing pairing) {
        busy("正在连接电脑…");
        int ticket = generation;
        worker.execute(() -> {
            try {
                String cookie = pairing.login();
                runOnUiThread(() -> {
                    if (ticket != generation) return;
                    if (cookie == null) { home("二维码已失效，请在电脑重新生成。"); return; }
                    if (pairing.pin != null) {
                        SharedPreferences.Editor editor = prefs.edit()
                            .putString("address", pairing.address)
                            .putString("pin", pairing.pin)
                            .putString("token", cookie);
                        if (pairing.lanAddress != null) editor.putString("lanAddress", pairing.lanAddress);
                        else editor.remove("lanAddress");
                        if (pairing.tailnetAddress != null) editor.putString("tailnetAddress", pairing.tailnetAddress);
                        else editor.remove("tailnetAddress");
                        editor.putBoolean("preferTailnet", pairing.pairedViaTailnet);
                        editor.apply();
                        open(pairing.address);
                        return;
                    }
                    CookieManager jar = CookieManager.getInstance();
                    jar.removeAllCookies(removed -> {
                        if (ticket != generation) return;
                        jar.setCookie("http://" + pairing.address + "/", cookie, saved -> {
                            if (ticket != generation) return;
                            if (!saved) { home("保存登录状态失败，请重新配对。"); return; }
                            jar.flush();
                            prefs.edit().clear().putString("address", pairing.address).apply();
                            open(pairing.address);
                        });
                    });
                });
            } catch (RoomClient.Expired error) {
                runOnUiThread(() -> { if (ticket == generation) home("二维码已失效，请重新生成。"); });
            } catch (RoomClient.TailnetLoginRequired error) {
                runOnUiThread(() -> {
                    if (ticket == generation) home("局域网无法直连，请先在下方点击「开启内嵌跨网连接」登录 Tailscale 后再扫码。");
                });
            } catch (javax.net.ssl.SSLException error) {
                runOnUiThread(() -> { if (ticket == generation) home("未能验证电脑证书，请核对电脑和手机时间后重新扫码。"); });
            } catch (IOException error) {
                runOnUiThread(() -> { if (ticket == generation) home("连接失败，请检查电脑服务、网络和防火墙。"); });
            }
        });
    }

    private void open(String address) {
        clear();
        String pin = prefs.getString("pin", null);
        if (pin != null) {
            try {
                String lan = prefs.getString("lanAddress", null);
                String tailnet = prefs.getString("tailnetAddress", null);
                boolean preferTailnet = prefs.getBoolean("preferTailnet", false);
                if (lan == null && tailnet == null) lan = address;
                RoomClient client = new RoomClient(lan, tailnet, pin, prefs.getString("token", ""), preferTailnet);
                nativeRoom = new RoomScreen(this, client, this::home);
                root.addView(nativeRoom);
                nativeRoom.resume();
            } catch (IOException e) { home("无法建立加密连接，请重新扫码。"); }
            return;
        }
        room = new WebView(this);
        WebSettings settings = room.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setUserAgentString(settings.getUserAgentString() + " BrainstormicAndroid/1");
        CookieManager.getInstance().setAcceptThirdPartyCookies(room, false);
        Uri target = Uri.parse("http://" + address + "/");
        ProgressBar loading = new ProgressBar(this);
        room.setWebViewClient(new WebViewClient() {
            private boolean allowed(Uri url) {
                return target.getScheme().equals(url.getScheme()) && target.getHost().equals(url.getHost())
                    && target.getPort() == url.getPort() && url.getUserInfo() == null;
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                return !allowed(r.getUrl());
            }
            @Override public void onPageCommitVisible(WebView v, String url) {
                if (room == v) root.removeView(loading);
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                if (allowed(r.getUrl())) return null;
                return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", null, null);
            }
            @Override public void onReceivedHttpError(WebView v, WebResourceRequest r, WebResourceResponse e) {
                if (room == v && e.getStatusCode() == 401) home("授权已结束，请重新扫码。");
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (room == v && r.isForMainFrame()) home("电脑暂时无法连接，请检查网络或重试。");
            }
        });
        root.addView(room);
        root.addView(loading, new FrameLayout.LayoutParams(dp(40), dp(40), Gravity.CENTER));
        room.loadUrl(target.toString());
    }

    @Override protected void onPause() {
        stopTailnetPolling();
        if (nativeRoom != null) nativeRoom.pause();
        super.onPause();
    }
    @Override protected void onResume() {
        super.onResume();
        syncTailnetNetworkAsync();
        if (nativeRoom != null) nativeRoom.resume();
        if (tailnetCard != null) refreshTailnetCard();
    }
    @Override public void onBackPressed() {
        if (room == null && nativeRoom == null) { super.onBackPressed(); return; }
        new AlertDialog.Builder(this).setTitle("返回连接页？")
            .setMessage("电脑上的任务会继续运行。").setNegativeButton("取消", null)
            .setPositiveButton("返回", (d, w) -> home("")).show();
    }
    @Override protected void onDestroy() {
        if (networkCallback != null) {
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
                if (cm != null) cm.unregisterNetworkCallback(networkCallback);
            } catch (Throwable ignored) {}
            networkCallback = null;
        }
        clear();
        worker.shutdownNow();
        tailnetWorker.shutdownNow();
        super.onDestroy();
    }
}

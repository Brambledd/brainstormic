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
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.*;
import android.widget.*;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int SCAN = 1, IMAGE = 2;
    private static final int INK = 0xff24272b, MUTED = 0xff61696e;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private FrameLayout root;
    private SharedPreferences prefs;
    private WebView room;
    private int generation;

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
        home("");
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

    private void button(LinearLayout box, String title, boolean primary, View.OnClickListener handler) {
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
        b.setMinHeight(dp(54));
        params.topMargin = dp(12);
        box.addView(b, params);
    }

    private void clear() {
        generation++;
        root.removeAllViews();
        if (room != null) {
            WebView old = room;
            room = null;
            old.stopLoading();
            old.destroy();
        }
    }

    private void home(String message) {
        clear();
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        box.setPadding(dp(28), dp(32), dp(28), dp(32));
        scroll.addView(box);
        root.addView(scroll);
        ImageView logo = new ImageView(this);
        logo.setImageResource(getApplicationInfo().icon);
        box.addView(logo, dp(62), dp(62));
        label(box, "Brainstormic", 18, INK, 14).setTypeface(Typeface.DEFAULT_BOLD);
        String address = prefs.getString("address", null);
        label(box, address == null ? "连接你的电脑" : "回到讨论室", 30, INK, 30)
            .setTypeface(Typeface.DEFAULT_BOLD);
        if (address != null) {
            label(box, "上次连接  ·  " + address, 15, MUTED, 10);
            button(box, "重新连接", true, v -> open(address));
        } else {
            label(box, "在电脑项目目录运行下方命令，再点击电脑上的「生成配对二维码」。", 15, MUTED, 12);
            TextView command = label(box, "node start.mjs --phone", 16, INK, 12);
            command.setTypeface(Typeface.MONOSPACE);
            command.setTextIsSelectable(true);
        }
        if (!message.isEmpty()) label(box, message, 15, 0xff993921, 16);
        box.addView(new View(this), 1, dp(12));
        button(box, "扫码连接电脑", address == null, v -> scan());
        button(box, "从图片识别二维码", false, v -> {
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("image/*");
            startActivityForResult(i, IMAGE);
        });
        label(box, "请只连接自己的电脑。跨网使用时，两端需接入同一个 Tailscale 私有网络。", 14, MUTED, 20);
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
        new AlertDialog.Builder(this).setTitle("连接这台电脑？")
            .setMessage(pairing.address + "\n\n请核对电脑显示的地址。仅在可信局域网或 Tailscale 中使用，普通 HTTP 不加密。")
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
                    CookieManager jar = CookieManager.getInstance();
                    jar.removeAllCookies(removed -> {
                        if (ticket != generation) return;
                        jar.setCookie("http://" + pairing.address + "/", cookie, saved -> {
                            if (ticket != generation) return;
                            if (!saved) { home("保存登录状态失败，请重新配对。"); return; }
                            jar.flush();
                            prefs.edit().putString("address", pairing.address).apply();
                            open(pairing.address);
                        });
                    });
                });
            } catch (IOException error) {
                runOnUiThread(() -> { if (ticket == generation) home("连接失败，请检查电脑服务、网络和防火墙。"); });
            }
        });
    }

    private void open(String address) {
        clear();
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

    @Override public void onBackPressed() {
        if (room == null) { super.onBackPressed(); return; }
        new AlertDialog.Builder(this).setTitle("返回连接页？")
            .setMessage("电脑上的任务会继续运行。").setNegativeButton("取消", null)
            .setPositiveButton("返回", (d, w) -> home("")).show();
    }
    @Override protected void onDestroy() {
        clear();
        worker.shutdownNow();
        super.onDestroy();
    }
}

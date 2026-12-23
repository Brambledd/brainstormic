package com.brainstormic.companion;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.text.InputFilter;
import android.view.Gravity;
import android.view.View;
import android.widget.*;
import java.io.IOException;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The BS2 protocol has no HTML, browser cookies or desktop API access. */
final class RoomScreen extends LinearLayout {
    private static final int INK = 0xff23282c, MUTED = 0xff56636c;
    private final Activity activity;
    private final RoomClient client;
    private final Consumer<String> leave;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final TextView title, status;
    private final ScrollView scroll;
    private final LinearLayout history, live, composer;
    private final EditText editor;
    private final Button send;
    private final Runnable poll = this::refresh;
    private boolean visible, closed, pending, control;
    private long after;
    private String lastLive = "", retryText, retryId;

    RoomScreen(Activity activity, RoomClient client, Consumer<String> leave) {
        super(activity);
        this.activity = activity;
        this.client = client;
        this.leave = leave;
        setOrientation(VERTICAL);
        setPadding(dp(16), dp(12), dp(16), dp(10));
        LinearLayout bar = line();
        Button back = button("返回", false);
        back.setOnClickListener(v -> activity.onBackPressed());
        bar.addView(back);
        title = text("讨论室", 19, INK);
        title.setSingleLine();
        title.setPadding(dp(12), 0, 0, 0);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        bar.addView(title, new LayoutParams(0, -2, 1));
        addView(bar);
        status = text("正在连接电脑…", 13, MUTED);
        status.setPadding(0, dp(8), 0, dp(10));
        addView(status);
        scroll = new ScrollView(activity);
        LinearLayout contents = new LinearLayout(activity);
        contents.setOrientation(VERTICAL);
        history = new LinearLayout(activity);
        history.setOrientation(VERTICAL);
        live = new LinearLayout(activity);
        live.setOrientation(VERTICAL);
        contents.addView(history);
        contents.addView(live);
        scroll.addView(contents);
        addView(scroll, new LayoutParams(-1, 0, 1));
        composer = line();
        editor = new EditText(activity);
        editor.setHint("输入消息，@ 成员");
        editor.setTextSize(16);
        editor.setMaxLines(5);
        editor.setFilters(new InputFilter[]{new InputFilter.LengthFilter(8000)});
        editor.setPadding(dp(12), dp(12), dp(12), dp(12));
        editor.setBackground(shape(0xfff2f4f5));
        LayoutParams input = new LayoutParams(0, -2, 1);
        input.rightMargin = dp(8);
        composer.addView(editor, input);
        send = button("发送", true);
        send.setOnClickListener(v -> {
            String value = editor.getText().toString().trim();
            if (value.isEmpty()) return;
            if (!value.equals(retryText)) {
                retryText = value;
                retryId = UUID.randomUUID().toString();
            }
            submit("/send", "{\"text\":" + JSONObject.quote(value) + ",\"id\":\"" + retryId + "\"}", value);
        });
        composer.addView(send);
        composer.setVisibility(GONE);
        addView(composer);
    }

    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }
    private LinearLayout line() {
        LinearLayout row = new LinearLayout(activity);
        row.setGravity(Gravity.CENTER_VERTICAL);
        return row;
    }
    private GradientDrawable shape(int color) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(12));
        return shape;
    }
    private TextView text(String content, int size, int color) {
        TextView label = new TextView(activity);
        label.setText(content);
        label.setTextSize(size);
        label.setTextColor(color);
        label.setLineSpacing(dp(3), 1);
        return label;
    }
    private Button button(String caption, boolean primary) {
        Button b = new Button(activity);
        b.setText(caption);
        b.setMinWidth(dp(64));
        b.setMinimumWidth(dp(64));
        b.setTextColor(primary ? 0xffffffff : INK);
        b.setBackground(shape(primary ? INK : 0xffeff2f4));
        return b;
    }

    void resume() { visible = true; refresh(); }
    void pause() { visible = false; removeCallbacks(poll); }
    void close() {
        closed = true;
        pause();
        worker.shutdownNow();
    }

    private boolean reading;
    private int failures;
    private void refresh() {
        removeCallbacks(poll);
        if (!visible || closed || reading) return;
        reading = true;
        long cursor = after;
        worker.execute(() -> {
            try {
                JSONObject data = client.request("/room?after=" + cursor, null);
                activity.runOnUiThread(() -> {
                    reading = false;
                    if (closed) return;
                    failures = 0;
                    scroll.setVisibility(VISIBLE);
                    try { render(data); }
                    catch (JSONException e) { leave.accept("请更新手机和电脑上的 Brainstormic。"); return; }
                    if (visible) postDelayed(poll, live.getChildCount() > 0 ? 900 : 2200);
                });
            } catch (IOException e) {
                activity.runOnUiThread(() -> {
                    reading = false;
                    if (closed) return;
                    if (e instanceof RoomClient.Expired || e instanceof RoomClient.Rejected) {
                        leave.accept("授权已结束，请重新扫码。");
                        return;
                    }
                    scroll.setVisibility(INVISIBLE);
                    send.setEnabled(false);
                    send.setAlpha(.45f);
                    if (++failures >= 3 && editor.length() == 0) {
                        leave.accept("连接已断开。请检查网络，若已撤销授权，请重新扫码。");
                        return;
                    }
                    status.setText("与电脑的连接已中断，正在重试。若已撤销授权，请返回重新扫码。");
                    if (visible) postDelayed(poll, 4000);
                });
            }
        });
    }

    private void submit(String path, String json, String original) {
        if (pending || closed) return;
        pending = true;
        send.setEnabled(false);
        worker.execute(() -> {
            try {
                client.request(path, json);
                activity.runOnUiThread(() -> {
                    if (closed) return;
                    if (original != null) {
                        if (original.equals(editor.getText().toString().trim())) editor.setText("");
                        retryText = null;
                    }
                    pending = false;
                    refresh();
                });
            } catch (IOException e) {
                activity.runOnUiThread(() -> {
                    if (closed) return;
                    pending = false;
                    Toast.makeText(activity, e instanceof RoomClient.Rejected ? "操作未执行，请检查讨论室状态" :
                        "未收到确认，请查看消息后重试", Toast.LENGTH_LONG).show();
                    refresh();
                });
            }
        });
    }

    private void card(LinearLayout list, JSONObject item, boolean active) throws JSONException {
        LinearLayout card = new LinearLayout(activity);
        card.setOrientation(VERTICAL);
        card.setPadding(dp(14), dp(12), dp(14), dp(14));
        card.setBackground(shape(active ? 0xffeaf3f0 : 0xfff6f7f8));
        LinearLayout row = line();
        String sender = item.getString("sender");
        String caption = sender + (active ? "  ·  " + item.optString("tool", "回复中") : "");
        TextView name = text(caption, 14, active ? 0xff28634e : MUTED);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        row.addView(name, new LayoutParams(0, -2, 1));
        if (active && control) {
            String turn = item.getString("id");
            Button stop = button("停止", false);
            stop.setOnClickListener(v -> new AlertDialog.Builder(activity).setTitle("停止 " + sender + " 的当前任务？")
                .setNegativeButton("取消", null).setPositiveButton("停止", (dialog, w) ->
                    submit("/stop", "{\"turn\":" + JSONObject.quote(turn) + "}", null)).show());
            row.addView(stop);
        }
        card.addView(row);
        TextView content = text(item.optString("text", ""), 16, INK);
        content.setPadding(0, dp(6), 0, 0);
        content.setTextIsSelectable(true);
        card.addView(content);
        LayoutParams params = new LayoutParams(-1, -2);
        params.bottomMargin = dp(10);
        list.addView(card, params);
    }

    private void render(JSONObject data) throws JSONException {
        control = data.getBoolean("control");
        String mode = data.getString("mode");
        String permission = mode.equals("full") ? "全自动" : mode.equals("edit") ? "可编辑" : "只读";
        title.setText(data.getString("title"));
        JSONArray agents = data.getJSONArray("members");
        StringBuilder names = new StringBuilder();
        for (int i = 0; i < agents.length(); i++) {
            if (i > 0) names.append("、");
            names.append(agents.getString(i));
        }
        status.setMaxLines(2);
        status.setText((control ? "可操作 · 智能体" + permission : "仅查看") + "  ·  " +
            (names.length() == 0 ? "暂无成员" : names.toString()));
        composer.setVisibility(control ? VISIBLE : GONE);
        send.setAlpha(1f);
        send.setEnabled(!pending);
        boolean follow = !scroll.canScrollVertically(1);
        JSONArray messages = data.getJSONArray("messages");
        for (int i = 0; i < messages.length(); i++) {
            JSONObject item = messages.getJSONObject(i);
            card(history, item, false);
            after = item.getLong("seq");
            if (history.getChildCount() > 100) history.removeViewAt(0);
        }
        JSONArray active = data.getJSONArray("active");
        String snapshot = active.toString();
        boolean changed = !snapshot.equals(lastLive);
        if (changed) {
            lastLive = snapshot;
            live.removeAllViews();
            for (int i = 0; i < active.length(); i++) card(live, active.getJSONObject(i), true);
        }
        if (follow && (changed || messages.length() > 0))
            scroll.post(() -> scroll.scrollTo(0, scroll.getChildAt(0).getHeight()));
    }
}

package com.brainstormic.companion;

import android.content.Context;
import java.io.File;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Pure userspace Tailscale (tsnet) bridge compiled via Go c-shared + JNI.
 * Requires no Android VpnService permission and does not interfere with any
 * system VPN/proxy app on the device.
 */
final class TailnetBridge {
    private static final boolean LOADED;

    static {
        boolean ok = false;
        try {
            System.loadLibrary("brainstormic_tsnet");
            ok = true;
        } catch (UnsatisfiedLinkError ignored) {
            ok = false;
        }
        LOADED = ok;
    }

    private static native String nativeStart(String stateDir, String hostname, String controlUrl);
    private static native String nativeStatus();
    private static native String nativeLogout();
    private static native void nativeStop();
    private static native String nativeRequest(
        String address, String path, String pin, String token, String bodyJson, int timeoutMs);

    static boolean isAvailable() {
        return LOADED;
    }

    static boolean hasSavedState(Context context) {
        File dir = new File(context.getFilesDir(), "tsnet");
        if (!dir.isDirectory()) return false;
        String[] files = dir.list();
        return files != null && files.length > 0;
    }

    static JSONObject start(Context context) {
        if (!LOADED) return unavailable();
        File dir = new File(context.getFilesDir(), "tsnet");
        return parse(nativeStart(dir.getAbsolutePath(), "brainstormic-android", ""));
    }

    static JSONObject status() {
        if (!LOADED) return unavailable();
        return parse(nativeStatus());
    }

    static boolean isRunning() {
        return LOADED && "running".equals(status().optString("state"));
    }

    static JSONObject logout() {
        if (!LOADED) return unavailable();
        return parse(nativeLogout());
    }

    static void stop() {
        if (LOADED) nativeStop();
    }

    static JSONObject request(
        String address, String path, String pin, String token, String bodyJson, int timeoutMs) {
        if (!LOADED) {
            JSONObject err = new JSONObject();
            try {
                err.put("code", "network");
                err.put("error", "tailnet library unavailable");
            } catch (JSONException ignored) {}
            return err;
        }
        return parse(nativeRequest(
            address,
            path,
            pin,
            token,
            bodyJson == null ? "" : bodyJson,
            timeoutMs));
    }

    private static JSONObject unavailable() {
        JSONObject obj = new JSONObject();
        try { obj.put("state", "unavailable"); } catch (JSONException ignored) {}
        return obj;
    }

    private static JSONObject parse(String raw) {
        try {
            return new JSONObject(raw == null || raw.isEmpty() ? "{}" : raw);
        } catch (JSONException e) {
            JSONObject obj = new JSONObject();
            try {
                obj.put("state", "error");
                obj.put("error", "invalid bridge json");
            } catch (JSONException ignored) {}
            return obj;
        }
    }
}

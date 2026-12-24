package com.brainstormic.companion;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import java.io.File;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Pure userspace Tailscale (tsnet) bridge compiled via Go c-shared + JNI.
 * Requires no Android VpnService permission and does not interfere with any
 * system VPN/proxy app on the device.
 */
final class TailnetBridge {
    private static final boolean LOADED;
    private static volatile boolean lastKnownHasLan = true;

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
    private static native void nativeUpdateNetwork(String interfacesJson, String defaultIfName);
    private static native String nativeRequest(
        String address, String path, String pin, String token, String bodyJson, int timeoutMs);

    static boolean isAvailable() {
        return LOADED;
    }

    static boolean hasLanTransport() {
        return lastKnownHasLan;
    }

    static void refreshLanTransport(Context context) {
        if (context == null) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            boolean hasLan = false;
            Network[] all = cm.getAllNetworks();
            for (Network n : all) {
                NetworkCapabilities nc = cm.getNetworkCapabilities(n);
                if (nc != null && (nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                    || nc.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) {
                    hasLan = true;
                    break;
                }
            }
            lastKnownHasLan = hasLan;
        } catch (Throwable ignored) {}
    }

    static boolean hasSavedState(Context context) {
        File dir = new File(context.getFilesDir(), "tsnet");
        if (!dir.isDirectory()) return false;
        String[] files = dir.list();
        return files != null && files.length > 0;
    }

    private static String stripZone(String host) {
        if (host == null) return "";
        int pct = host.indexOf('%');
        return pct >= 0 ? host.substring(0, pct) : host;
    }

    /**
     * Collect active network interfaces via Java NetworkInterface + Android
     * ConnectivityManager and push them into Go's netmon before/during tsnet
     * execution so Android 11+ SELinux netlink restrictions never break startup.
     */
    static void syncNetwork(Context context) {
        if (!LOADED || context == null) return;
        refreshLanTransport(context);
        Map<String, JSONObject> byName = new LinkedHashMap<>();
        Map<String, Set<String>> addrsByName = new LinkedHashMap<>();
        String defaultIf = "";

        try {
            Enumeration<NetworkInterface> list = NetworkInterface.getNetworkInterfaces();
            while (list != null && list.hasMoreElements()) {
                NetworkInterface nif = list.nextElement();
                String name = nif.getName();
                if (name == null || name.isEmpty()) continue;
                JSONObject item = new JSONObject();
                item.put("name", name);
                item.put("index", nif.getIndex());
                item.put("mtu", nif.getMTU());
                item.put("up", nif.isUp());
                item.put("loopback", nif.isLoopback());
                item.put("pointToPoint", nif.isPointToPoint());
                item.put("multicast", nif.supportsMulticast());
                Set<String> addrSet = new LinkedHashSet<>();
                for (InterfaceAddress ia : nif.getInterfaceAddresses()) {
                    InetAddress addr = ia.getAddress();
                    int prefix = ia.getNetworkPrefixLength();
                    if (addr != null && prefix >= 0) {
                        String host = stripZone(addr.getHostAddress());
                        if (!host.isEmpty()) addrSet.add(host + "/" + prefix);
                    }
                }
                byName.put(name, item);
                addrsByName.put(name, addrSet);
            }
        } catch (Throwable ignored) {}

        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                Network active = cm.getActiveNetwork();
                LinkProperties lp = active != null ? cm.getLinkProperties(active) : null;
                if (lp != null) {
                    String ifName = lp.getInterfaceName();
                    if (ifName != null && !ifName.isEmpty()) {
                        defaultIf = ifName;
                        JSONObject item = byName.get(ifName);
                        Set<String> addrSet = addrsByName.get(ifName);
                        if (item == null) {
                            item = new JSONObject();
                            item.put("name", ifName);
                            item.put("index", byName.size() + 1);
                            int mtu = Build.VERSION.SDK_INT >= 29 ? lp.getMtu() : 1500;
                            item.put("mtu", mtu > 0 ? mtu : 1500);
                            item.put("up", true);
                            item.put("loopback", false);
                            item.put("pointToPoint", false);
                            item.put("multicast", true);
                            addrSet = new LinkedHashSet<>();
                            byName.put(ifName, item);
                            addrsByName.put(ifName, addrSet);
                        } else {
                            item.put("up", true);
                            if (Build.VERSION.SDK_INT >= 29 && lp.getMtu() > 0 && item.optInt("mtu", 0) <= 0) {
                                item.put("mtu", lp.getMtu());
                            }
                        }
                        for (LinkAddress la : lp.getLinkAddresses()) {
                            InetAddress addr = la.getAddress();
                            int prefix = la.getPrefixLength();
                            if (addr != null && prefix >= 0) {
                                String host = stripZone(addr.getHostAddress());
                                if (!host.isEmpty()) addrSet.add(host + "/" + prefix);
                            }
                        }
                    }
                }
            }
        } catch (Throwable ignored) {}

        JSONArray arr = new JSONArray();
        for (Map.Entry<String, JSONObject> entry : byName.entrySet()) {
            try {
                JSONObject item = entry.getValue();
                JSONArray a = new JSONArray();
                Set<String> set = addrsByName.get(entry.getKey());
                if (set != null) {
                    for (String cidr : set) a.put(cidr);
                }
                item.put("addrs", a);
                arr.put(item);
            } catch (JSONException ignored) {}
        }
        nativeUpdateNetwork(arr.toString(), defaultIf);
    }

    static JSONObject start(Context context) {
        if (!LOADED) return unavailable();
        syncNetwork(context);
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

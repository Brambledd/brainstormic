package com.brainstormic.companion;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import org.json.JSONException;
import org.json.JSONObject;

final class RoomClient {
    private final String lanAddress, tailnetAddress, pin, token;
    private final SSLSocketFactory sockets;
    private volatile boolean preferTailnet;

    static final class Expired extends IOException {}
    static final class Rejected extends IOException {}
    static final class TailnetLoginRequired extends IOException {}

    RoomClient(String address, String pin, String token) throws IOException {
        this(address, null, pin, token);
    }

    RoomClient(String lanAddress, String tailnetAddress, String pin, String token) throws IOException {
        if ((lanAddress == null || lanAddress.isEmpty()) && (tailnetAddress == null || tailnetAddress.isEmpty())) {
            throw new IOException("Missing target address");
        }
        this.lanAddress = (lanAddress != null && !lanAddress.isEmpty()) ? lanAddress : null;
        this.tailnetAddress = (tailnetAddress != null && !tailnetAddress.isEmpty()) ? tailnetAddress : null;
        this.pin = pin;
        this.token = token;
        this.preferTailnet = (this.lanAddress == null);
        if (pin == null || !pin.matches("[0-9a-f]{64}")) throw new IOException("Missing certificate pin");
        byte[] fingerprint = new byte[32];
        for (int i = 0; i < fingerprint.length; i++)
            fingerprint[i] = (byte) Integer.parseInt(pin.substring(i * 2, i * 2 + 2), 16);
        try {
            // Trust only the ephemeral leaf scanned on the PC. Keep platform
            // hostname verification enabled for the IP subjectAltName.
            X509TrustManager trust = new X509TrustManager() {
                public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException {
                    if (chain == null || chain.length != 1) throw new CertificateException("Unexpected chain");
                    X509Certificate leaf = chain[0];
                    try {
                        byte[] actual = MessageDigest.getInstance("SHA-256").digest(leaf.getEncoded());
                        if (!MessageDigest.isEqual(fingerprint, actual)) throw new CertificateException("Pin mismatch");
                        leaf.checkValidity();
                    } catch (GeneralSecurityException e) { throw new CertificateException(e); }
                }
                public void checkClientTrusted(X509Certificate[] chain, String auth) throws CertificateException {
                    throw new CertificateException("Client certificates not supported");
                }
                public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            };
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(null, new TrustManager[]{trust}, null);
            sockets = context.getSocketFactory();
        } catch (GeneralSecurityException e) { throw new IOException(e); }
    }

    private JSONObject directRequest(String target, String path, String json, int connectTimeoutMs) throws IOException {
        HttpsURLConnection conn = (HttpsURLConnection) new URL("https://" + target + path)
            .openConnection(Proxy.NO_PROXY);
        try {
            conn.setSSLSocketFactory(sockets);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(6000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            if (json != null) {
                byte[] body = json.getBytes(StandardCharsets.UTF_8);
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setFixedLengthStreamingMode(body.length);
                try (OutputStream out = conn.getOutputStream()) { out.write(body); }
            }
            int status = conn.getResponseCode();
            if (status == 401) throw new Expired();
            if (status != 200) throw new Rejected();
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream buffer = new ByteArrayOutputStream();
                byte[] chunk = new byte[8192];
                int n;
                while ((n = in.read(chunk)) != -1) {
                    if (buffer.size() + n > 8 * 1024 * 1024) throw new IOException("Response too large");
                    buffer.write(chunk, 0, n);
                }
                return new JSONObject(buffer.toString("UTF-8"));
            }
        } catch (JSONException e) { throw new IOException(e); }
        finally { conn.disconnect(); }
    }

    private JSONObject tailnetRequest(String path, String json) throws IOException {
        if (TailnetBridge.isRunning()) {
            JSONObject res = TailnetBridge.request(tailnetAddress, path, pin, token, json, 8000);
            String code = res.optString("code", "");
            if ("expired".equals(code)) throw new Expired();
            if ("rejected".equals(code)) throw new Rejected();
            if ("tls".equals(code)) throw new SSLException(res.optString("error", "TLS pin mismatch"));
            if (res.optInt("status", 0) != 200) {
                throw new IOException(res.optString("error", "Tailnet request failed"));
            }
            try {
                return new JSONObject(res.optString("body", "{}"));
            } catch (JSONException e) {
                throw new IOException(e);
            }
        }
        // Fallback: if system Tailscale VPN is installed, direct socket can reach 100.x.y.z
        try {
            return directRequest(tailnetAddress, path, json, 3500);
        } catch (Expired | Rejected | SSLException fatal) {
            throw fatal;
        } catch (IOException networkErr) {
            if (TailnetBridge.isAvailable()) {
                throw new TailnetLoginRequired();
            }
            throw networkErr;
        }
    }

    JSONObject request(String path, String json) throws IOException {
        boolean hasBoth = (lanAddress != null && tailnetAddress != null);
        if (!preferTailnet && lanAddress != null) {
            try {
                return directRequest(lanAddress, path, json, hasBoth ? 2200 : 4500);
            } catch (Expired | Rejected | SSLException fatal) {
                throw fatal;
            } catch (IOException lanErr) {
                if (tailnetAddress == null) throw lanErr;
                JSONObject res = tailnetRequest(path, json);
                preferTailnet = true;
                return res;
            }
        }
        try {
            return tailnetRequest(path, json);
        } catch (Expired | Rejected | SSLException fatal) {
            throw fatal;
        } catch (IOException tailnetErr) {
            if (lanAddress == null) throw tailnetErr;
            try {
                JSONObject res = directRequest(lanAddress, path, json, 2500);
                preferTailnet = false;
                return res;
            } catch (IOException lanErr) {
                throw tailnetErr;
            }
        }
    }
}

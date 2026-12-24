package com.brainstormic.companion;

import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class Pairing {
    // Never accept arbitrary URLs, paths, DNS names or non-canonical IP spellings.
    private static final Pattern HOST_PORT = Pattern.compile("((?:[0-9]{1,3}\\.){3}[0-9]{1,3}):([1-9][0-9]{0,4})");
    private static final Pattern HEX64 = Pattern.compile("[0-9a-f]{64}");

    final String address;
    final String lanAddress;
    final String tailnetAddress;
    final String pin;
    private final String code;
    volatile boolean pairedViaTailnet;

    private Pairing(String lanAddress, String tailnetAddress, String code, String pin) {
        this.lanAddress = lanAddress;
        this.tailnetAddress = tailnetAddress;
        this.address = lanAddress != null ? lanAddress : tailnetAddress;
        this.code = code;
        this.pin = pin;
    }

    private static String validateEndpoint(String raw, boolean requireTailnet) {
        if (raw == null || raw.isEmpty()) return null;
        Matcher m = HOST_PORT.matcher(raw);
        if (!m.matches()) return null;
        int port = Integer.parseInt(m.group(2));
        if (port < 1 || port > 65535) return null;
        String[] parts = m.group(1).split("\\.");
        for (String part : parts) {
            if (Integer.parseInt(part) > 255 || (part.length() > 1 && part.startsWith("0"))) return null;
        }
        int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
        boolean isTailnet = (a == 100 && b >= 64 && b <= 127);
        boolean isPrivate = isTailnet || a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168);
        if (requireTailnet ? !isTailnet : !isPrivate) return null;
        return m.group(1) + ":" + port;
    }

    static Pairing parse(String raw) {
        if (raw == null || raw.length() > 220) return null;
        String[] parts = raw.split("\\|", -1);
        if (parts.length == 3 && "BS1".equals(parts[0])) {
            String ep = validateEndpoint(parts[1], false);
            if (ep == null || !HEX64.matcher(parts[2]).matches()) return null;
            return new Pairing(ep, null, parts[2], null);
        }
        if (parts.length == 4 && "BS2".equals(parts[0])) {
            String ep = validateEndpoint(parts[1], false);
            if (ep == null || !HEX64.matcher(parts[2]).matches() || !HEX64.matcher(parts[3]).matches()) return null;
            return new Pairing(ep, null, parts[2], parts[3]);
        }
        if (parts.length == 5 && "BS3".equals(parts[0])) {
            String lan = parts[1].isEmpty() ? null : validateEndpoint(parts[1], false);
            if (!parts[1].isEmpty() && lan == null) return null;
            String tailnet = validateEndpoint(parts[2], true);
            if (tailnet == null || !HEX64.matcher(parts[3]).matches() || !HEX64.matcher(parts[4]).matches()) return null;
            return new Pairing(lan, tailnet, parts[3], parts[4]);
        }
        return null;
    }

    boolean hasTailnet() {
        return tailnetAddress != null;
    }

    String login() throws IOException {
        if (pin != null) {
            RoomClient client = new RoomClient(lanAddress, tailnetAddress, pin, code);
            String token = client.request("/pair", "{}").optString("token");
            if (!token.matches("[a-f0-9]{64}")) throw new IOException("Invalid pairing response");
            pairedViaTailnet = client.isPreferringTailnet();
            return token;
        }
        HttpURLConnection request = (HttpURLConnection) new URL("http://" + address + "/api/phone/login")
            .openConnection(Proxy.NO_PROXY);
        try {
            request.setInstanceFollowRedirects(false);
            request.setConnectTimeout(8000);
            request.setReadTimeout(8000);
            request.setRequestMethod("POST");
            request.setDoOutput(true);
            request.setRequestProperty("Content-Type", "application/json");
            byte[] body = ("{\"code\":\"" + code + "\"}").getBytes(StandardCharsets.US_ASCII);
            request.setFixedLengthStreamingMode(body.length);
            try (OutputStream stream = request.getOutputStream()) { stream.write(body); }
            int status = request.getResponseCode();
            if (status == 401) return null;
            String cookie = request.getHeaderField("Set-Cookie");
            if (status != 200 || cookie == null ||
                !cookie.matches("bs_[0-9a-f]{20}=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200"))
                throw new IOException("Invalid Brainstormic response");
            return cookie;
        } finally {
            request.disconnect();
        }
    }
}

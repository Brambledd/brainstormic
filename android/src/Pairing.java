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
    private static final Pattern FORMAT = Pattern.compile(
        "BS1\\|((?:[0-9]{1,3}\\.){3}[0-9]{1,3}):([1-9][0-9]{0,4})\\|([0-9a-f]{64})");
    final String address;
    private final String code;

    private Pairing(String address, String code) {
        this.address = address;
        this.code = code;
    }

    static Pairing parse(String raw) {
        if (raw == null || raw.length() > 100) return null;
        Matcher match = FORMAT.matcher(raw);
        if (!match.matches() || Integer.parseInt(match.group(2)) > 65535) return null;
        String[] parts = match.group(1).split("\\.");
        for (String part : parts) {
            if (Integer.parseInt(part) > 255 || (part.length() > 1 && part.startsWith("0"))) return null;
        }
        int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
        if (!(a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)
            || (a == 100 && b >= 64 && b <= 127))) return null;
        return new Pairing(match.group(1) + ":" + match.group(2), match.group(3));
    }

    String login() throws IOException {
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

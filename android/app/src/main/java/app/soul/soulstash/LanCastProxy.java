package app.soul.soulstash;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.util.Log;

import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.PushbackInputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Enumeration;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * On-demand, token-authenticated LAN HTTP/1.1 relay (0.0.0.0:<ephemeral-port>).
 *
 * Started ONLY during active Chromecast / DLNA playback so TVs on the same Wi-Fi
 * network can play:
 *  - Referer / Origin / cookie-gated HLS & MP4 streams
 *  - CORS-blocked CDNs
 *  - SRT subtitles converted on-the-fly to WebVTT with CORS headers
 *  - Loopback 127.0.0.1 / __soulstash_proxy__ URLs unwrapped automatically
 *
 * Every request must carry the per-session random query token (`tk=`).
 */
public class LanCastProxy {
    private static final String TAG = "LanCastProxy";
    private static final String DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
    private static final Pattern HLS_URI_ATTR = Pattern.compile("URI=\"([^\"]+)\"");

    private final Context context;
    private ServerSocket serverSocket;
    private ExecutorService pool;
    private volatile boolean running = false;
    private int port = 0;
    private volatile String token = "";
    private volatile String lanIp = "";

    public static class UnwrappedUrl {
        public final String url;
        public final String referer;
        public final String origin;
        public final boolean noRef;

        public UnwrappedUrl(String url, String referer, String origin, boolean noRef) {
            this.url = url;
            this.referer = referer;
            this.origin = origin;
            this.noRef = noRef;
        }
    }

    public LanCastProxy(Context context) {
        this.context = context.getApplicationContext();
    }

    public synchronized boolean start() {
        String ip = findLanIpv4();
        if (ip == null || ip.isEmpty()) {
            Log.w(TAG, "No Wi-Fi/LAN IPv4 found; LAN proxy cannot bind");
            return false;
        }
        this.lanIp = ip;
        if (running && serverSocket != null && !serverSocket.isClosed() && port > 0 && !token.isEmpty()) {
            return true;
        }
        try {
            byte[] raw = new byte[12];
            new SecureRandom().nextBytes(raw);
            StringBuilder hex = new StringBuilder(raw.length * 2);
            for (byte b : raw) hex.append(String.format(Locale.US, "%02x", b));
            this.token = hex.toString();

            serverSocket = new ServerSocket(0, 32, InetAddress.getByName("0.0.0.0"));
            port = serverSocket.getLocalPort();
            pool = Executors.newCachedThreadPool();
            running = true;
            pool.execute(this::acceptLoop);
            Log.i(TAG, "Started on http://" + lanIp + ":" + port + " (token active)");
            return true;
        } catch (IOException e) {
            Log.e(TAG, "Failed to start LAN cast proxy", e);
            stop();
            return false;
        }
    }

    public synchronized void stop() {
        running = false;
        token = "";
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (IOException ignored) {}
            serverSocket = null;
        }
        if (pool != null) {
            pool.shutdownNow();
            pool = null;
        }
        port = 0;
    }

    public boolean isRunning() {
        return running && port > 0 && !token.isEmpty() && !lanIp.isEmpty();
    }

    public String getLanIp() {
        String live = findLanIpv4();
        if (live != null && !live.isEmpty()) {
            lanIp = live;
        }
        return lanIp;
    }

    public String getBaseUrl() {
        String ip = getLanIp();
        return (running && port > 0 && ip != null && !ip.isEmpty()) ? ("http://" + ip + ":" + port) : "";
    }

    public boolean isOnWifiOrLan() {
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                Network active = cm.getActiveNetwork();
                if (active != null) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(active);
                    if (caps != null && (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                            || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) {
                        return true;
                    }
                }
            }
        } catch (Exception ignored) {}
        String ip = findLanIpv4();
        return ip != null && !ip.isEmpty();
    }

    public UnwrappedUrl unwrap(String rawUrl, String referer, String origin, boolean noRef) {
        if (rawUrl == null || rawUrl.isEmpty()) return new UnwrappedUrl("", referer, origin, noRef);
        try {
            Uri uri = Uri.parse(rawUrl);
            String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
            boolean isLocalProxy = "127.0.0.1".equals(host)
                || "localhost".equals(host)
                || "__soulstash_proxy__".equals(host);
            if (isLocalProxy && "/p".equals(uri.getPath())) {
                String inner = uri.getQueryParameter("u");
                boolean innerNoRef = "1".equals(uri.getQueryParameter("nr")) || noRef;
                String innerRef = innerNoRef ? "" : firstNonEmpty(uri.getQueryParameter("r"), referer);
                String innerOrigin = innerNoRef ? "" : firstNonEmpty(uri.getQueryParameter("o"), origin);
                if (inner != null && (inner.startsWith("http://") || inner.startsWith("https://"))) {
                    return new UnwrappedUrl(inner, innerRef, innerOrigin, innerNoRef);
                }
            }
        } catch (Exception ignored) {}
        return new UnwrappedUrl(rawUrl, noRef ? "" : safe(referer), noRef ? "" : safe(origin), noRef);
    }

    public String wrapUrl(String targetUrl, boolean noRef, String referer, String origin) {
        String base = getBaseUrl();
        if (base.isEmpty() || token.isEmpty()) return targetUrl;
        return buildProxyUrl(base, token, targetUrl, noRef, referer, origin);
    }

    public String wrapSubtitleUrl(String targetUrl, boolean noRef, String referer, String origin) {
        String base = getBaseUrl();
        if (base.isEmpty() || token.isEmpty()) return targetUrl;
        return buildProxyUrl(base, token, targetUrl, noRef, referer, origin) + "&sub=1";
    }

    private void acceptLoop() {
        while (running && serverSocket != null && !serverSocket.isClosed()) {
            try {
                final Socket client = serverSocket.accept();
                client.setSoTimeout(30000);
                client.setTcpNoDelay(true);
                if (pool != null && !pool.isShutdown()) {
                    pool.execute(() -> handleClient(client));
                } else {
                    client.close();
                }
            } catch (IOException e) {
                if (running) Log.w(TAG, "Accept error: " + e.getMessage());
            }
        }
    }

    private void handleClient(Socket client) {
        HttpURLConnection conn = null;
        try (Socket s = client;
             BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.US_ASCII));
             OutputStream rawOut = new BufferedOutputStream(s.getOutputStream(), 32768)) {

            String requestLine = in.readLine();
            if (requestLine == null || requestLine.isEmpty()) return;
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase(Locale.ROOT);
            String rawPath = parts[1];

            String rangeHeader = null;
            String line;
            while ((line = in.readLine()) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                    if ("range".equals(name)) rangeHeader = line.substring(colon + 1).trim();
                }
            }

            if ("OPTIONS".equals(method)) {
                String resp = "HTTP/1.1 204 No Content\r\n"
                    + "Access-Control-Allow-Origin: *\r\n"
                    + "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n"
                    + "Access-Control-Allow-Headers: Range, Origin, Accept, Content-Type\r\n"
                    + "Access-Control-Max-Age: 86400\r\n"
                    + "Connection: close\r\n\r\n";
                rawOut.write(resp.getBytes(StandardCharsets.US_ASCII));
                rawOut.flush();
                return;
            }

            Uri uri = Uri.parse("http://localhost" + rawPath);
            String reqToken = uri.getQueryParameter("tk");
            if (token.isEmpty() || reqToken == null || !constantTimeEquals(token, reqToken)) {
                writeSimpleError(rawOut, 403, "Forbidden", "Invalid cast token");
                return;
            }

            String targetUrl = uri.getQueryParameter("u");
            boolean noRef = "1".equals(uri.getQueryParameter("nr"));
            boolean forceSub = "1".equals(uri.getQueryParameter("sub"));
            String referer = noRef ? null : uri.getQueryParameter("r");
            String origin = noRef ? null : uri.getQueryParameter("o");

            if (targetUrl == null || !(targetUrl.startsWith("http://") || targetUrl.startsWith("https://"))) {
                writeSimpleError(rawOut, 400, "Bad Request", "Invalid target URL");
                return;
            }

            String upstreamMethod = "HEAD".equals(method) ? "HEAD" : "GET";
            String currentUrl = targetUrl;
            int status = 0;

            for (int hop = 0; hop < 6; hop++) {
                conn = (HttpURLConnection) new URL(currentUrl).openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(25000);
                conn.setRequestMethod(upstreamMethod);
                conn.setRequestProperty("User-Agent", DEFAULT_UA);
                conn.setRequestProperty("Accept", "*/*");
                if (!noRef && referer != null && !referer.isEmpty()) {
                    conn.setRequestProperty("Referer", referer);
                }
                if (!noRef && origin != null && !origin.isEmpty()) {
                    conn.setRequestProperty("Origin", origin);
                }
                if (!forceSub && rangeHeader != null && !rangeHeader.isEmpty()) {
                    conn.setRequestProperty("Range", rangeHeader);
                }
                status = conn.getResponseCode();
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (loc == null || loc.isEmpty()) break;
                    currentUrl = new URL(new URL(currentUrl), loc).toString();
                    continue;
                }
                break;
            }

            if (conn == null) {
                writeSimpleError(rawOut, 502, "Bad Gateway", "Upstream failed");
                return;
            }

            String contentType = conn.getContentType();
            if (contentType == null || contentType.isEmpty()) contentType = "application/octet-stream";
            String lowerTarget = currentUrl.toLowerCase(Locale.ROOT);
            String lowerMime = contentType.toLowerCase(Locale.ROOT);

            boolean looksSub = forceSub || lowerTarget.contains(".srt") || lowerTarget.contains(".vtt")
                || lowerMime.contains("subrip") || lowerMime.contains("vtt") || lowerTarget.contains("subtitle_fetch.php");
            if (looksSub && !"HEAD".equals(method) && status >= 200 && status < 400) {
                byte[] bytes = readAll(conn.getInputStream(), 2 * 1024 * 1024);
                String text = new String(bytes, StandardCharsets.UTF_8).replace("\uFEFF", "").replace("\r\n", "\n").replace("\r", "\n");
                if (!text.trim().startsWith("WEBVTT")) {
                    text = "WEBVTT\n\n" + text.replaceAll("(\\d{2}:\\d{2}:\\d{2}),(\\d{3})", "$1.$2");
                }
                byte[] vttBytes = text.getBytes(StandardCharsets.UTF_8);
                writeHeaders(rawOut, 200, "OK", "text/vtt; charset=utf-8", vttBytes.length, null, "bytes");
                rawOut.write(vttBytes);
                rawOut.flush();
                return;
            }

            boolean maybePlaylist = !"HEAD".equals(method) && status >= 200 && status < 400 && (
                lowerMime.contains("mpegurl")
                || lowerTarget.contains(".m3u8")
                || lowerTarget.contains(".m3u")
                || lowerTarget.contains(".m3v")
                || lowerTarget.contains("master.txt")
                || lowerTarget.contains("/playlist/")
                || lowerTarget.contains("workers.dev")
                || (!lowerMime.startsWith("video/") && !lowerMime.startsWith("audio/"))
            );
            InputStream activeStream = (status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream();
            if (maybePlaylist && activeStream != null) {
                PushbackInputStream pb = new PushbackInputStream(activeStream, 16);
                byte[] peek = new byte[16];
                int peeked = pb.read(peek, 0, peek.length);
                boolean isM3u = false;
                if (peeked > 0) {
                    String head = new String(peek, 0, peeked, StandardCharsets.US_ASCII).replace("\uFEFF", "").trim();
                    isM3u = head.startsWith("#EXTM3U");
                    pb.unread(peek, 0, peeked);
                }
                if (isM3u) {
                    byte[] bytes = readAll(pb, 2 * 1024 * 1024);
                    String text = new String(bytes, StandardCharsets.UTF_8);
                    String rewritten = rewriteHlsPlaylist(text, currentUrl, noRef, referer, origin);
                    bytes = rewritten.getBytes(StandardCharsets.UTF_8);
                    writeHeaders(rawOut, status, status == 206 ? "Partial Content" : "OK", "application/vnd.apple.mpegurl; charset=utf-8", bytes.length, null, "bytes");
                    rawOut.write(bytes);
                    rawOut.flush();
                    return;
                }
                activeStream = pb;
            }

            if ((lowerTarget.contains(".mp4") || lowerTarget.contains(".m4v") || lowerTarget.contains(".m3v")) && !lowerMime.startsWith("video/") && status < 400) {
                contentType = "video/mp4";
            } else if (lowerTarget.contains(".webm") && !lowerMime.startsWith("video/") && status < 400) {
                contentType = "video/webm";
            } else if (lowerTarget.contains(".mkv") && !lowerMime.startsWith("video/") && status < 400) {
                contentType = "video/x-matroska";
            }
            String contentRange = conn.getHeaderField("Content-Range");
            long contentLength = -1;
            String clStr = conn.getHeaderField("Content-Length");
            if (clStr != null) {
                try { contentLength = Long.parseLong(clStr.trim()); } catch (NumberFormatException ignored) {}
            }
            String reason = conn.getResponseMessage();
            if (reason == null || reason.isEmpty()) reason = (status == 206 ? "Partial Content" : "OK");
            writeHeaders(rawOut, status, reason, contentType, contentLength, contentRange, "bytes");

            if ("HEAD".equals(method)) {
                rawOut.flush();
                return;
            }

            InputStream inStream = activeStream;
            if (inStream != null) {
                byte[] buffer = new byte[32768];
                int read;
                while ((read = inStream.read(buffer)) != -1) {
                    rawOut.write(buffer, 0, read);
                }
                inStream.close();
            }
            rawOut.flush();
        } catch (IOException ignored) {
            // Normal when TV seeks or stops playback
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    private String rewriteHlsPlaylist(String text, String baseUrl, boolean noRef, String referer, String origin) {
        StringBuilder out = new StringBuilder(text.length() + 512);
        String[] lines = text.split("\\r?\\n");
        URL base;
        try {
            base = new URL(baseUrl);
        } catch (Exception e) {
            return text;
        }
        String localBase = getBaseUrl();
        String tk = this.token;
        for (String line : lines) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                out.append('\n');
                continue;
            }
            if (trimmed.startsWith("#")) {
                Matcher m = HLS_URI_ATTR.matcher(line);
                StringBuffer sb = new StringBuffer();
                while (m.find()) {
                    String abs = resolveAbsoluteUrl(base, m.group(1));
                    String proxied = buildProxyUrl(localBase, tk, abs, noRef, referer, origin);
                    m.appendReplacement(sb, Matcher.quoteReplacement("URI=\"" + proxied + "\""));
                }
                m.appendTail(sb);
                out.append(sb.toString()).append('\n');
            } else {
                String abs = resolveAbsoluteUrl(base, trimmed);
                out.append(buildProxyUrl(localBase, tk, abs, noRef, referer, origin)).append('\n');
            }
        }
        return out.toString();
    }

    private static byte[] readAll(InputStream inStream, int maxBytes) throws IOException {
        try {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int n;
            int total = 0;
            while ((n = inStream.read(chunk)) != -1 && total < maxBytes) {
                buf.write(chunk, 0, n);
                total += n;
            }
            return buf.toByteArray();
        } finally {
            try { inStream.close(); } catch (IOException ignored) {}
        }
    }

    private static void writeHeaders(OutputStream out, int status, String reason, String contentType, long contentLength, String contentRange, String acceptRanges) throws IOException {
        StringBuilder sb = new StringBuilder(256);
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
        sb.append("Content-Type: ").append(contentType).append("\r\n");
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n");
        sb.append("Cache-Control: no-store\r\n");
        if (acceptRanges != null) sb.append("Accept-Ranges: ").append(acceptRanges).append("\r\n");
        if (contentRange != null) sb.append("Content-Range: ").append(contentRange).append("\r\n");
        if (contentLength >= 0) sb.append("Content-Length: ").append(contentLength).append("\r\n");
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
    }

    private static void writeSimpleError(OutputStream out, int status, String reason, String body) throws IOException {
        byte[] b = body.getBytes(StandardCharsets.UTF_8);
        writeHeaders(out, status, reason, "text/plain; charset=utf-8", b.length, null, null);
        out.write(b);
        out.flush();
    }

    private static String resolveAbsoluteUrl(URL base, String ref) {
        try {
            return new URL(base, ref).toString();
        } catch (Exception e) {
            return ref;
        }
    }

    private static String buildProxyUrl(String localBase, String tk, String target, boolean noRef, String referer, String origin) {
        try {
            StringBuilder sb = new StringBuilder(localBase);
            sb.append("/p?tk=").append(URLEncoder.encode(tk, "UTF-8"));
            sb.append("&u=").append(URLEncoder.encode(target, "UTF-8"));
            if (noRef) {
                sb.append("&nr=1");
            } else {
                if (referer != null && !referer.isEmpty()) {
                    sb.append("&r=").append(URLEncoder.encode(referer, "UTF-8"));
                }
                if (origin != null && !origin.isEmpty()) {
                    sb.append("&o=").append(URLEncoder.encode(origin, "UTF-8"));
                }
            }
            return sb.toString();
        } catch (Exception e) {
            return target;
        }
    }

    private String findLanIpv4() {
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                for (Network net : cm.getAllNetworks()) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                    if (caps == null) continue;
                    if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                            && !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) continue;
                    LinkProperties lp = cm.getLinkProperties(net);
                    if (lp == null) continue;
                    for (LinkAddress la : lp.getLinkAddresses()) {
                        InetAddress addr = la.getAddress();
                        if (addr instanceof Inet4Address && !addr.isLoopbackAddress() && addr.isSiteLocalAddress()) {
                            return addr.getHostAddress();
                        }
                    }
                }
            }
        } catch (Exception ignored) {}

        try {
            String fallback = "";
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface iface = ifaces.nextElement();
                if (!iface.isUp() || iface.isLoopback()) continue;
                String name = iface.getName() == null ? "" : iface.getName().toLowerCase(Locale.ROOT);
                Enumeration<InetAddress> addrs = iface.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress() && addr.isSiteLocalAddress()) {
                        String host = addr.getHostAddress();
                        if (name.startsWith("wlan") || name.startsWith("eth") || name.startsWith("en")) {
                            return host;
                        }
                        if (fallback.isEmpty()) fallback = host;
                    }
                }
            }
            return fallback;
        } catch (Exception ignored) {
            return "";
        }
    }

    private static boolean constantTimeEquals(String a, String b) {
        if (a == null || b == null || a.length() != b.length()) return false;
        int diff = 0;
        for (int i = 0; i < a.length(); i++) {
            diff |= a.charAt(i) ^ b.charAt(i);
        }
        return diff == 0;
    }

    private static String firstNonEmpty(String a, String b) {
        if (a != null && !a.isEmpty()) return a;
        return b == null ? "" : b;
    }

    private static String safe(String s) {
        return s == null ? "" : s;
    }
}

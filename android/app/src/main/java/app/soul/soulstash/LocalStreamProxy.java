package app.soul.soulstash;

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
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * In-process multi-threaded HTTP/1.1 loopback proxy (127.0.0.1:<ephemeral-port>).
 *
 * Fixes Android Chromium WebView's broken shouldInterceptRequest 206 byte-range pipe
 * that caused MEDIA_ERR_DECODE (mp4-err-3) on large H.264 MP4s (e.g. VidBolt Atlas).
 *
 * Also unlocks:
 *  - Exact Referer/Origin header injection for protected HLS streams (nr=0)
 *  - Zero Referer/Origin stripping for strict CDNs like hakunaymatata.com (nr=1)
 *  - Recursive HLS .m3u8 playlist rewriting (#EXT-X-MEDIA, #EXT-X-KEY, #EXT-X-MAP, variants)
 *  - True concurrent Range seeking for <video>, hls.js, AND external players (MX / VLC / Next)!
 */
public class LocalStreamProxy {
    public interface ErrorLogger {
        void onProxyError(int status, boolean noRef, String url);
    }

    private static final String TAG = "LocalStreamProxy";
    private static final String DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
    private static final Pattern HLS_URI_ATTR = Pattern.compile("URI=\"([^\"]+)\"");

    private final ErrorLogger errorLogger;
    private ServerSocket serverSocket;
    private ExecutorService pool;
    private volatile boolean running = false;
    private int port = 0;

    public LocalStreamProxy(ErrorLogger errorLogger) {
        this.errorLogger = errorLogger;
    }

    public synchronized boolean start() {
        if (running && serverSocket != null && !serverSocket.isClosed()) {
            return true;
        }
        try {
            serverSocket = new ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"));
            port = serverSocket.getLocalPort();
            pool = Executors.newCachedThreadPool();
            running = true;
            pool.execute(this::acceptLoop);
            Log.i(TAG, "Started on http://127.0.0.1:" + port);
            return true;
        } catch (IOException e) {
            Log.e(TAG, "Failed to start loopback proxy", e);
            return false;
        }
    }

    public synchronized void stop() {
        running = false;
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

    public String getBaseUrl() {
        return (running && port > 0) ? ("http://127.0.0.1:" + port) : "";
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
             OutputStream rawOut = new BufferedOutputStream(s.getOutputStream(), 65536)) {

            String requestLine = in.readLine();
            if (requestLine == null || requestLine.isEmpty()) return;

            String[] reqParts = requestLine.split(" ");
            if (reqParts.length < 2) return;
            String method = reqParts[0].toUpperCase(Locale.ROOT);
            String rawPath = reqParts[1];

            String rangeHeader = null;
            String line;
            while ((line = in.readLine()) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                    if ("range".equals(name)) {
                        rangeHeader = line.substring(colon + 1).trim();
                    }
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

            Uri uri = Uri.parse("http://127.0.0.1" + rawPath);
            if ("/__frame__".equals(uri.getPath())) {
                String frameTarget = uri.getQueryParameter("u");
                if (frameTarget == null || !(frameTarget.startsWith("http://") || frameTarget.startsWith("https://"))) {
                    writeSimpleError(rawOut, 400, "Bad Request", "Invalid frame URL");
                    return;
                }
                String safeSrc = frameTarget.replace("'", "%27").replace("\"", "%22").replace("<", "").replace(">", "");
                String html = "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'></head>"
                    + "<body style='margin:0;background:#0a0a0d;overflow:hidden'>"
                    + "<iframe src='" + safeSrc + "' allow='autoplay *; encrypted-media *; picture-in-picture *' "
                    + "style='width:100vw;height:100vh;border:0;display:block'></iframe>"
                    + "</body></html>";
                byte[] hb = html.getBytes(StandardCharsets.UTF_8);
                writeHeaders(rawOut, 200, "OK", "text/html; charset=utf-8", hb.length, null, null);
                rawOut.write(hb);
                rawOut.flush();
                return;
            }
            String targetUrl = uri.getQueryParameter("u");
            boolean noRef = "1".equals(uri.getQueryParameter("nr"));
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
                conn.setUseCaches(false);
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
                if (!noRef) {
                    try {
                        String cookies = android.webkit.CookieManager.getInstance().getCookie(currentUrl);
                        if (cookies != null && !cookies.isEmpty()) {
                            conn.setRequestProperty("Cookie", cookies);
                        }
                    } catch (Exception ignored) {}
                }
                if (rangeHeader != null && !rangeHeader.isEmpty()) {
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
                writeSimpleError(rawOut, 502, "Bad Gateway", "Upstream connection failed");
                return;
            }

            if (status >= 400 && errorLogger != null) {
                errorLogger.onProxyError(status, noRef, currentUrl);
            }

            String contentType = conn.getContentType();
            if (contentType == null || contentType.isEmpty()) contentType = "application/octet-stream";
            String lowerTarget = currentUrl.toLowerCase(Locale.ROOT);
            String lowerMime = contentType.toLowerCase(Locale.ROOT);

            if (lowerTarget.contains(".vtt") && !lowerMime.contains("vtt")) {
                contentType = "text/vtt; charset=utf-8";
            } else if (lowerTarget.contains(".mp4") && !lowerMime.startsWith("video/") && status < 400) {
                contentType = "video/mp4";
            }

            // Convert SRT subtitles to WebVTT on the fly so WebView <track> & fetch parsers render them cleanly
            boolean looksSrtSub = !"HEAD".equals(method) && status >= 200 && status < 400 && (
                lowerTarget.contains(".srt")
                || lowerMime.contains("subrip")
                || lowerTarget.contains("subtitle_fetch.php")
            );
            if (looksSrtSub) {
                InputStream inStream = conn.getInputStream();
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[8192];
                int n;
                int total = 0;
                while ((n = inStream.read(chunk)) != -1 && total < 2 * 1024 * 1024) {
                    buf.write(chunk, 0, n);
                    total += n;
                }
                inStream.close();
                String text = new String(buf.toByteArray(), StandardCharsets.UTF_8).replace("\uFEFF", "").replace("\r\n", "\n").replace("\r", "\n");
                if (!text.trim().startsWith("WEBVTT")) {
                    text = "WEBVTT\n\n" + text.replaceAll("(\\d{2}:\\d{2}:\\d{2}),(\\d{3})", "$1.$2");
                }
                byte[] vttBytes = text.getBytes(StandardCharsets.UTF_8);
                writeHeaders(rawOut, status, status == 206 ? "Partial Content" : "OK", "text/vtt; charset=utf-8", vttBytes.length, null, "bytes");
                rawOut.write(vttBytes);
                rawOut.flush();
                return;
            }

            boolean isHd4uReq = !noRef && referer != null && referer.toLowerCase(Locale.ROOT).contains("hdplay4u");
            boolean looksSniffable = !"HEAD".equals(method) && status >= 200 && status < 400 && (
                lowerMime.contains("mpegurl")
                || lowerMime.contains("vtt")
                || lowerTarget.contains(".m3u8")
                || lowerTarget.contains(".vtt")
                || lowerTarget.contains("master.txt")
                || lowerTarget.contains("streamrip.fun/m/")
                || lowerTarget.contains("framextv.app/api/proxy")
                || lowerTarget.contains("/range/")
                || isHd4uReq
            );

            InputStream passStream = null;
            if (looksSniffable) {
                // Peek first 16 bytes so disguised TS segments / JPEG sprites never get buffered or truncated at 2 MB
                PushbackInputStream pbis = new PushbackInputStream(conn.getInputStream(), 16);
                byte[] peek = new byte[16];
                int pn = pbis.read(peek);
                if (pn > 0) {
                    pbis.unread(peek, 0, pn);
                }
                String head = pn > 0 ? new String(peek, 0, pn, StandardCharsets.UTF_8).replace("\uFEFF", "").trim() : "";
                boolean isHls = head.startsWith("#EXTM3U");
                boolean isVtt = head.startsWith("WEBVTT");
                if (isHls || isVtt) {
                    ByteArrayOutputStream buf = new ByteArrayOutputStream();
                    byte[] chunk = new byte[8192];
                    int n;
                    int total = 0;
                    while ((n = pbis.read(chunk)) != -1 && total < 2 * 1024 * 1024) {
                        buf.write(chunk, 0, n);
                        total += n;
                    }
                    pbis.close();
                    String text = new String(buf.toByteArray(), StandardCharsets.UTF_8);
                    byte[] bytes;
                    if (isHls) {
                        bytes = rewriteHlsPlaylist(text, currentUrl, noRef, referer, origin).getBytes(StandardCharsets.UTF_8);
                        contentType = "application/vnd.apple.mpegurl; charset=utf-8";
                    } else {
                        bytes = rewriteVttUrls(text, currentUrl, noRef, referer, origin).getBytes(StandardCharsets.UTF_8);
                        contentType = "text/vtt; charset=utf-8";
                    }
                    writeHeaders(rawOut, status, status == 206 ? "Partial Content" : "OK", contentType, bytes.length, null, "bytes");
                    rawOut.write(bytes);
                    rawOut.flush();
                    return;
                }
                // Fix disguised MIME types using magic bytes (e.g. JPEG sprites served as text/html, TS as application/javascript)
                if (pn >= 3 && (peek[0] & 0xFF) == 0xFF && (peek[1] & 0xFF) == 0xD8 && (peek[2] & 0xFF) == 0xFF) {
                    contentType = "image/jpeg";
                } else if (pn >= 4 && (peek[0] & 0xFF) == 0x89 && peek[1] == 0x50 && peek[2] == 0x4E && peek[3] == 0x47) {
                    contentType = "image/png";
                } else if (pn >= 4 && (peek[0] & 0xFF) == 0x47
                        && (lowerTarget.contains("/range/") || isHd4uReq)
                        && ((peek[1] & 0xFF) < 0x20 || ((peek[1] & 0xFF) >= 0x40 && (peek[1] & 0xFF) <= 0x5F))) {
                    contentType = "video/mp2t";
                }
                passStream = pbis;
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

            boolean cleanDrain = false;
            InputStream inStream = passStream != null
                ? passStream
                : ((status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream());
            if (inStream != null) {
                byte[] buffer = new byte[65536];
                int read;
                while ((read = inStream.read(buffer)) != -1) {
                    rawOut.write(buffer, 0, read);
                }
                inStream.close();
                cleanDrain = true;
            }
            rawOut.flush();
            if (cleanDrain) {
                conn = null; // keep underlying TLS socket pooled for subsequent HLS segments!
            }
        } catch (IOException ignored) {
            // Client closed socket (normal during seeking or track switch)
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    private void writeHeaders(OutputStream out, int status, String reason, String contentType, long contentLength, String contentRange, String acceptRanges) throws IOException {
        StringBuilder sb = new StringBuilder(256);
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
        sb.append("Content-Type: ").append(contentType).append("\r\n");
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n");
        if (acceptRanges != null) sb.append("Accept-Ranges: ").append(acceptRanges).append("\r\n");
        if (contentRange != null) sb.append("Content-Range: ").append(contentRange).append("\r\n");
        if (contentLength >= 0) sb.append("Content-Length: ").append(contentLength).append("\r\n");
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
    }

    private void writeSimpleError(OutputStream out, int status, String reason, String body) throws IOException {
        byte[] b = body.getBytes(StandardCharsets.UTF_8);
        writeHeaders(out, status, reason, "text/plain; charset=utf-8", b.length, null, null);
        out.write(b);
        out.flush();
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
                    String proxied = buildUrl(localBase, abs, noRef, referer, origin);
                    m.appendReplacement(sb, Matcher.quoteReplacement("URI=\"" + proxied + "\""));
                }
                m.appendTail(sb);
                out.append(sb.toString()).append('\n');
            } else {
                String abs = resolveAbsoluteUrl(base, trimmed);
                out.append(buildUrl(localBase, abs, noRef, referer, origin)).append('\n');
            }
        }
        return out.toString();
    }

    private String rewriteVttUrls(String text, String baseUrl, boolean noRef, String referer, String origin) {
        StringBuilder out = new StringBuilder(text.length() + 512);
        String[] lines = text.split("\\r?\\n");
        URL base;
        try {
            base = new URL(baseUrl);
        } catch (Exception e) {
            return text;
        }
        String localBase = getBaseUrl();
        boolean afterTiming = false;
        for (String line : lines) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                afterTiming = false;
                out.append('\n');
                continue;
            }
            if (trimmed.contains("-->")) {
                afterTiming = true;
                out.append(line).append('\n');
                continue;
            }
            if (afterTiming && (trimmed.startsWith("/") || trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.contains("#xywh="))) {
                int hashIdx = trimmed.indexOf('#');
                String pathPart = hashIdx >= 0 ? trimmed.substring(0, hashIdx) : trimmed;
                String fragPart = hashIdx >= 0 ? trimmed.substring(hashIdx) : "";
                String abs = resolveAbsoluteUrl(base, pathPart);
                out.append(buildUrl(localBase, abs, noRef, referer, origin)).append(fragPart).append('\n');
                afterTiming = false;
                continue;
            }
            afterTiming = false;
            out.append(line).append('\n');
        }
        return out.toString();
    }

    private static String resolveAbsoluteUrl(URL base, String ref) {
        try {
            return new URL(base, ref).toString();
        } catch (Exception e) {
            return ref;
        }
    }

    private static String buildUrl(String localBase, String target, boolean noRef, String referer, String origin) {
        try {
            StringBuilder sb = new StringBuilder(localBase);
            sb.append("/p?u=").append(URLEncoder.encode(target, "UTF-8"));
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
}

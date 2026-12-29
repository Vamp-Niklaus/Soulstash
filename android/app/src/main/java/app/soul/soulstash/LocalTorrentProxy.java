package app.soul.soulstash;

import android.content.Context;
import android.net.Uri;
import android.util.Log;

import com.getcapacitor.JSObject;

import org.libtorrent4j.AlertListener;
import org.libtorrent4j.FileStorage;
import org.libtorrent4j.Priority;
import org.libtorrent4j.SessionHandle;
import org.libtorrent4j.SessionManager;
import org.libtorrent4j.TorrentFlags;
import org.libtorrent4j.TorrentHandle;
import org.libtorrent4j.TorrentInfo;
import org.libtorrent4j.TorrentStatus;
import org.libtorrent4j.alerts.AddTorrentAlert;
import org.libtorrent4j.alerts.Alert;
import org.libtorrent4j.alerts.AlertType;
import org.libtorrent4j.alerts.MetadataReceivedAlert;

import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Embedded free P2P sequential torrent HTTP byte-range proxy powered by libtorrent4j.
 *
 * - Lazy session: zero RAM/battery/storage overhead until a user/fallback starts a torrent.
 * - Serves video bytes at http://127.0.0.1:<ephemeral-port>/torrent with HTTP 206 Range seeking.
 * - Prioritizes first + last pieces (MP4 moov atom) and a sliding sequential window ahead of reads.
 * - Deletes all temporary files & stops the session immediately on stop() / player close.
 */
public class LocalTorrentProxy {
    private static final String TAG = "LocalTorrentProxy";
    private static final int READ_WINDOW_PIECES = 12;
    private static final long PIECE_WAIT_TIMEOUT_MS = 45_000L;
    private static final int[] ALERT_TYPES = new int[]{
        AlertType.ADD_TORRENT.swig(),
        AlertType.METADATA_RECEIVED.swig()
    };

    private final Context appContext;
    private final File cacheDir;
    private final Object lock = new Object();
    private final AtomicInteger generation = new AtomicInteger(0);

    private ServerSocket serverSocket;
    private ExecutorService acceptPool;
    private ExecutorService clientPool;
    private int port = 0;

    private SessionManager session;
    private TorrentHandle activeHandle;
    private TorrentInfo activeInfo;
    private File activeFile;
    private String activeStreamUrl = "";
    private String activeState = "idle";
    private String activeError = "";
    private String activeFileName = "";
    private long activeFileSize = 0;
    private int activeFileIdx = -1;
    private int pieceLength = 0;
    private long fileOffsetInTorrent = 0;
    private int startPiece = 0;
    private int endPiece = 0;
    private boolean metadataReady = false;

    public LocalTorrentProxy(Context context) {
        this.appContext = context.getApplicationContext();
        this.cacheDir = new File(this.appContext.getCacheDir(), "soulstash_torrents");
    }

    private synchronized void ensureServerStarted() throws IOException {
        if (serverSocket != null && !serverSocket.isClosed() && port > 0) return;
        serverSocket = new ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"));
        port = serverSocket.getLocalPort();
        acceptPool = Executors.newSingleThreadExecutor();
        clientPool = Executors.newCachedThreadPool();
        final ServerSocket ss = serverSocket;
        acceptPool.submit(() -> {
            while (!ss.isClosed()) {
                try {
                    Socket sock = ss.accept();
                    sock.setTcpNoDelay(true);
                    sock.setSoTimeout(60_000);
                    clientPool.submit(() -> handleClient(sock));
                } catch (IOException ignored) {
                    break;
                }
            }
        });
        Log.i(TAG, "Torrent HTTP proxy listening on 127.0.0.1:" + port);
    }

    public JSObject startStream(String magnetUri, int preferredFileIdx) {
        JSObject out = new JSObject();
        if (magnetUri == null || !magnetUri.startsWith("magnet:?")) {
            out.put("ok", false).put("error", "Invalid magnet URI");
            return out;
        }
        final int gen = generation.incrementAndGet();
        try {
            stopSessionOnly();
            clearCacheDir();
            if (!cacheDir.exists()) cacheDir.mkdirs();
            ensureServerStarted();

            synchronized (lock) {
                activeState = "connecting";
                activeError = "";
                activeFileName = "";
                activeFileSize = 0;
                activeFileIdx = preferredFileIdx;
                metadataReady = false;
                activeHandle = null;
                activeInfo = null;
                activeFile = null;
                activeStreamUrl = "http://127.0.0.1:" + port + "/torrent?g=" + gen;
            }

            SessionManager sm = new SessionManager(false);
            sm.addListener(new AlertListener() {
                @Override
                public int[] types() {
                    return ALERT_TYPES;
                }

                @Override
                public void alert(Alert<?> alert) {
                    if (generation.get() != gen) return;
                    try {
                        if (alert.type() == AlertType.ADD_TORRENT) {
                            TorrentHandle h = ((AddTorrentAlert) alert).handle();
                            synchronized (lock) {
                                if (generation.get() == gen) {
                                    activeHandle = h;
                                    h.setFlags(TorrentFlags.SEQUENTIAL_DOWNLOAD);
                                    h.resume();
                                }
                            }
                        } else if (alert.type() == AlertType.METADATA_RECEIVED) {
                            TorrentHandle h = ((MetadataReceivedAlert) alert).handle();
                            if (h != null && h.isValid()) {
                                configureSequentialFile(gen, h, preferredFileIdx);
                            }
                        }
                    } catch (Exception e) {
                        Log.w(TAG, "Alert handler error", e);
                    }
                }
            });

            sm.start();
            synchronized (lock) {
                if (generation.get() != gen) {
                    sm.stop();
                    out.put("ok", false).put("error", "Cancelled");
                    return out;
                }
                session = sm;
            }

            // Trigger metadata fetch & sequential download asynchronously on libtorrent's session thread
            new Thread(() -> {
                try {
                    sm.download(magnetUri, cacheDir, TorrentFlags.SEQUENTIAL_DOWNLOAD);
                } catch (Exception e) {
                    if (generation.get() == gen) {
                        Log.e(TAG, "download() failed", e);
                        synchronized (lock) {
                            activeState = "error";
                            activeError = e.getMessage() != null ? e.getMessage() : "Torrent start failed";
                        }
                    }
                }
            }, "ss-torrent-start").start();

            out.put("ok", true);
            out.put("streamUrl", activeStreamUrl);
            out.put("state", "connecting");
            return out;
        } catch (Exception e) {
            Log.e(TAG, "startStream failed", e);
            synchronized (lock) {
                activeState = "error";
                activeError = e.getMessage() != null ? e.getMessage() : "Failed to start torrent engine";
            }
            out.put("ok", false).put("error", activeError);
            return out;
        }
    }

    private void configureSequentialFile(int gen, TorrentHandle h, int preferredIdx) {
        TorrentInfo ti = h.torrentFile();
        if (ti == null) return;
        FileStorage fs = ti.files();
        int numFiles = fs.numFiles();
        if (numFiles <= 0) return;

        int chosen = -1;
        if (preferredIdx >= 0 && preferredIdx < numFiles && isVideoFileName(fs.fileName(preferredIdx))) {
            chosen = preferredIdx;
        }
        if (chosen < 0) {
            long bestSize = -1;
            for (int i = 0; i < numFiles; i++) {
                String fn = fs.fileName(i);
                long sz = fs.fileSize(i);
                if (isVideoFileName(fn) && sz > bestSize) {
                    bestSize = sz;
                    chosen = i;
                }
            }
        }
        if (chosen < 0) chosen = 0;

        Priority[] priorities = new Priority[numFiles];
        for (int i = 0; i < numFiles; i++) {
            priorities[i] = (i == chosen) ? Priority.DEFAULT : Priority.IGNORE;
        }
        h.prioritizeFiles(priorities);
        h.setFlags(TorrentFlags.SEQUENTIAL_DOWNLOAD);

        int pLen = Math.max(1, ti.pieceLength());
        long offset = fs.fileOffset(chosen);
        long size = fs.fileSize(chosen);
        int sp = (int) (offset / pLen);
        int ep = size > 0 ? (int) ((offset + size - 1) / pLen) : sp;

        // Immediately prioritize first pieces + last 2 pieces (MP4 moov atom at end of file)
        for (int i = 0; i < Math.min(8, ep - sp + 1); i++) {
            h.setPieceDeadline(sp + i, i * 100);
        }
        if (ep > sp) {
            h.setPieceDeadline(ep, 0);
            if (ep - 1 > sp) h.setPieceDeadline(ep - 1, 150);
        }

        File targetFile = new File(cacheDir, fs.filePath(chosen));
        synchronized (lock) {
            if (generation.get() != gen) return;
            activeHandle = h;
            activeInfo = ti;
            activeFileIdx = chosen;
            activeFileName = fs.fileName(chosen);
            activeFileSize = size;
            activeFile = targetFile;
            pieceLength = pLen;
            fileOffsetInTorrent = offset;
            startPiece = sp;
            endPiece = ep;
            metadataReady = true;
            activeState = "buffering";
        }
        Log.i(TAG, "Torrent metadata ready: " + activeFileName + " (" + activeFileSize + " B, pieces " + sp + ".." + ep + ")");
    }

    public JSObject getStats() {
        JSObject out = new JSObject();
        synchronized (lock) {
            out.put("active", session != null);
            out.put("state", activeState);
            out.put("ready", metadataReady);
            out.put("error", activeError);
            out.put("streamUrl", activeStreamUrl);
            out.put("fileName", activeFileName);
            out.put("fileSize", activeFileSize);
            if (activeHandle != null && activeHandle.isValid()) {
                try {
                    TorrentStatus st = activeHandle.status();
                    out.put("peers", st.numPeers());
                    out.put("seeders", st.numSeeds());
                    out.put("downloadBps", st.downloadPayloadRate());
                    out.put("progress", Math.round(st.progress() * 1000.0) / 10.0);
                    if (metadataReady && activeState.equals("buffering") && st.progress() > 0.01f) {
                        activeState = "streaming";
                        out.put("state", "streaming");
                    }
                } catch (Exception ignored) {}
            } else {
                out.put("peers", 0);
                out.put("seeders", 0);
                out.put("downloadBps", 0);
                out.put("progress", 0);
            }
        }
        return out;
    }

    public void stopCurrentStream() {
        generation.incrementAndGet();
        stopSessionOnly();
        clearCacheDir();
        synchronized (lock) {
            activeState = "idle";
            activeError = "";
            activeStreamUrl = "";
            activeFileName = "";
            activeFileSize = 0;
            metadataReady = false;
            activeHandle = null;
            activeInfo = null;
            activeFile = null;
        }
    }

    public void shutdown() {
        stopCurrentStream();
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (IOException ignored) {}
        if (acceptPool != null) acceptPool.shutdownNow();
        if (clientPool != null) clientPool.shutdownNow();
    }

    private void stopSessionOnly() {
        SessionManager sm;
        TorrentHandle h;
        synchronized (lock) {
            sm = session;
            h = activeHandle;
            session = null;
            activeHandle = null;
            metadataReady = false;
        }
        if (sm != null) {
            try {
                if (h != null && h.isValid()) {
                    sm.remove(h, SessionHandle.DELETE_FILES);
                }
            } catch (Exception ignored) {}
            try {
                sm.stop();
            } catch (Exception ignored) {}
        }
    }

    private void clearCacheDir() {
        deleteRecursive(cacheDir);
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        File[] children = f.listFiles();
        if (children != null) {
            for (File c : children) deleteRecursive(c);
        }
        try { f.delete(); } catch (Exception ignored) {}
    }

    private void handleClient(Socket sock) {
        try (Socket s = sock;
             BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.US_ASCII));
             OutputStream rawOut = new BufferedOutputStream(s.getOutputStream(), 65536)) {

            String reqLine = in.readLine();
            if (reqLine == null || reqLine.isEmpty()) return;
            String[] parts = reqLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase(Locale.ROOT);
            String path = parts[1];

            String rangeHeader = null;
            String line;
            while ((line = in.readLine()) != null && !line.isEmpty()) {
                if (line.toLowerCase(Locale.ROOT).startsWith("range:")) {
                    rangeHeader = line.substring(6).trim();
                }
            }

            if ("OPTIONS".equals(method)) {
                writeHeaders(rawOut, 204, "No Content", "text/plain", 0, null);
                rawOut.flush();
                return;
            }

            Uri uri = Uri.parse("http://127.0.0.1" + path);
            if (!"/torrent".equals(uri.getPath())) {
                writeError(rawOut, 404, "Not Found", "Unknown route");
                return;
            }
            int reqGen = 0;
            try {
                String gStr = uri.getQueryParameter("g");
                if (gStr != null) reqGen = Integer.parseInt(gStr);
            } catch (NumberFormatException ignored) {}
            final int gen = reqGen > 0 ? reqGen : generation.get();

            // Wait for torrent metadata (up to 45s)
            long metaDeadline = System.currentTimeMillis() + PIECE_WAIT_TIMEOUT_MS;
            while (generation.get() == gen && System.currentTimeMillis() < metaDeadline) {
                synchronized (lock) {
                    if (metadataReady && activeFile != null && activeFileSize > 0) break;
                    if ("error".equals(activeState)) {
                        writeError(rawOut, 502, "Bad Gateway", activeError);
                        return;
                    }
                }
                Thread.sleep(200);
            }

            File file;
            long fileSize;
            String fileName;
            long fOffset;
            int pLen;
            int ep;
            TorrentHandle handle;
            synchronized (lock) {
                if (generation.get() != gen || !metadataReady || activeFile == null || activeFileSize <= 0) {
                    writeError(rawOut, 504, "Gateway Timeout", "Timed out waiting for torrent metadata");
                    return;
                }
                file = activeFile;
                fileSize = activeFileSize;
                fileName = activeFileName;
                fOffset = fileOffsetInTorrent;
                pLen = pieceLength;
                ep = endPiece;
                handle = activeHandle;
            }

            long rangeStart = 0;
            long rangeEnd = fileSize - 1;
            boolean isPartial = false;
            if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                String spec = rangeHeader.substring(6).split(",")[0].trim();
                int dash = spec.indexOf('-');
                if (dash >= 0) {
                    String a = spec.substring(0, dash).trim();
                    String b = spec.substring(dash + 1).trim();
                    try {
                        if (!a.isEmpty()) rangeStart = Long.parseLong(a);
                        if (!b.isEmpty()) rangeEnd = Long.parseLong(b);
                        else rangeEnd = fileSize - 1;
                        if (rangeStart >= fileSize) {
                            writeError(rawOut, 416, "Range Not Satisfiable", "Out of range");
                            return;
                        }
                        if (rangeEnd >= fileSize) rangeEnd = fileSize - 1;
                        isPartial = true;
                    } catch (NumberFormatException ignored) {}
                }
            }

            long contentLen = rangeEnd - rangeStart + 1;
            String mime = mimeForFileName(fileName);
            String contentRange = isPartial ? ("bytes " + rangeStart + "-" + rangeEnd + "/" + fileSize) : null;
            writeHeaders(rawOut, isPartial ? 206 : 200, isPartial ? "Partial Content" : "OK", mime, contentLen, contentRange);
            rawOut.flush();

            if ("HEAD".equals(method)) return;

            byte[] buf = new byte[65536];
            long pos = rangeStart;
            int lastPrioritized = -1;

            while (pos <= rangeEnd && generation.get() == gen && !s.isClosed()) {
                int piece = (int) ((fOffset + pos) / pLen);
                if (piece != lastPrioritized) {
                    prioritizeWindow(handle, piece, ep);
                    lastPrioritized = piece;
                }
                if (!waitForPiece(gen, handle, piece)) {
                    break;
                }
                if (!file.exists()) {
                    Thread.sleep(100);
                    continue;
                }
                long pieceEndByteInFile = Math.min(rangeEnd, ((long) (piece + 1) * pLen) - fOffset - 1);
                if (pieceEndByteInFile < pos) pieceEndByteInFile = Math.min(rangeEnd, pos + buf.length - 1);
                int toRead = (int) Math.min(buf.length, pieceEndByteInFile - pos + 1);
                try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
                    raf.seek(pos);
                    int n = raf.read(buf, 0, toRead);
                    if (n <= 0) {
                        Thread.sleep(100);
                        continue;
                    }
                    rawOut.write(buf, 0, n);
                    pos += n;
                } catch (IOException io) {
                    break;
                }
            }
            rawOut.flush();
        } catch (Exception ignored) {
            // Normal on client seek / disconnect
        }
    }

    private void prioritizeWindow(TorrentHandle handle, int piece, int lastPiece) {
        if (handle == null || !handle.isValid()) return;
        try {
            int max = Math.min(lastPiece, piece + READ_WINDOW_PIECES);
            for (int p = piece; p <= max; p++) {
                if (!handle.havePiece(p)) {
                    handle.setPieceDeadline(p, (p - piece) * 150);
                }
            }
        } catch (Exception ignored) {}
    }

    private boolean waitForPiece(int gen, TorrentHandle handle, int piece) throws InterruptedException {
        if (handle == null || !handle.isValid()) return false;
        long deadline = System.currentTimeMillis() + PIECE_WAIT_TIMEOUT_MS;
        while (generation.get() == gen && System.currentTimeMillis() < deadline) {
            try {
                if (handle.havePiece(piece)) return true;
                handle.setPieceDeadline(piece, 0);
            } catch (Exception e) {
                return false;
            }
            Thread.sleep(150);
        }
        return false;
    }

    private static boolean isVideoFileName(String name) {
        if (name == null) return false;
        String l = name.toLowerCase(Locale.ROOT);
        return l.endsWith(".mp4") || l.endsWith(".mkv") || l.endsWith(".webm")
            || l.endsWith(".avi") || l.endsWith(".mov") || l.endsWith(".m4v");
    }

    private static String mimeForFileName(String name) {
        String l = name == null ? "" : name.toLowerCase(Locale.ROOT);
        if (l.endsWith(".mp4") || l.endsWith(".m4v") || l.endsWith(".mov")) return "video/mp4";
        if (l.endsWith(".webm")) return "video/webm";
        if (l.endsWith(".mkv")) return "video/x-matroska";
        if (l.endsWith(".avi")) return "video/x-msvideo";
        return "application/octet-stream";
    }

    private void writeHeaders(OutputStream out, int status, String reason, String contentType, long contentLength, String contentRange) throws IOException {
        StringBuilder sb = new StringBuilder(256);
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
        sb.append("Content-Type: ").append(contentType).append("\r\n");
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n");
        sb.append("Accept-Ranges: bytes\r\n");
        if (contentRange != null) sb.append("Content-Range: ").append(contentRange).append("\r\n");
        if (contentLength >= 0) sb.append("Content-Length: ").append(contentLength).append("\r\n");
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
    }

    private void writeError(OutputStream out, int status, String reason, String body) throws IOException {
        byte[] b = (body == null ? "" : body).getBytes(StandardCharsets.UTF_8);
        writeHeaders(out, status, reason, "text/plain; charset=utf-8", b.length, null);
        out.write(b);
        out.flush();
    }
}

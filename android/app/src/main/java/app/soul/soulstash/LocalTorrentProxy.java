package app.soul.soulstash;

import android.content.Context;
import android.net.Uri;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

import org.libtorrent4j.AlertListener;
import org.libtorrent4j.FileStorage;
import org.libtorrent4j.Priority;
import org.libtorrent4j.SessionHandle;
import org.libtorrent4j.SessionManager;
import org.libtorrent4j.Sha1Hash;
import org.libtorrent4j.TorrentFlags;
import org.libtorrent4j.TorrentHandle;
import org.libtorrent4j.TorrentInfo;
import org.libtorrent4j.TorrentStatus;
import org.libtorrent4j.alerts.AddTorrentAlert;
import org.libtorrent4j.alerts.Alert;
import org.libtorrent4j.alerts.AlertType;
import org.libtorrent4j.alerts.FileErrorAlert;
import org.libtorrent4j.alerts.ListenFailedAlert;
import org.libtorrent4j.alerts.MetadataReceivedAlert;
import org.libtorrent4j.alerts.PieceFinishedAlert;
import org.libtorrent4j.alerts.SessionErrorAlert;
import org.libtorrent4j.alerts.TorrentErrorAlert;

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
import java.util.ArrayDeque;
import java.util.BitSet;
import java.util.Deque;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Crash-safe free P2P sequential torrent HTTP byte-range proxy powered by libtorrent4j.
 *
 * Strict SWIG/JNI safety:
 *  - NO TorrentHandle ever escapes AlertListener.alert() or lives as a field.
 *  - ONLY immutable String activeInfoHashHex is stored; every JNI lookup uses session.find(Sha1Hash.parseHex(...)).
 *  - ALL libtorrent4j JNI calls run strictly on ONE single-thread executor (torrentExec).
 *  - HTTP reads & getStats() touch ONLY pure-Java state (BitSet + volatile primitives) — zero cross-thread JNI.
 */
public class LocalTorrentProxy {
    public interface StartCallback {
        void onResult(JSObject result);
    }

    private static final String TAG = "LocalTorrentProxy";
    private static final int READ_WINDOW_PIECES = 12;
    private static final long PIECE_WAIT_TIMEOUT_MS = 45_000L;
    private static final int MAX_LOGS = 24;
    private static final int[] ALERT_TYPES = new int[]{
        AlertType.ADD_TORRENT.swig(),
        AlertType.METADATA_RECEIVED.swig(),
        AlertType.PIECE_FINISHED.swig(),
        AlertType.TORRENT_ERROR.swig(),
        AlertType.FILE_ERROR.swig(),
        AlertType.SESSION_ERROR.swig(),
        AlertType.LISTEN_FAILED.swig()
    };

    private final Context appContext;
    private final File cacheDir;
    private final Object metaLock = new Object();
    private final Object pieceLock = new Object();
    private final BitSet havePieces = new BitSet();
    private final AtomicInteger generation = new AtomicInteger(0);
    private final ExecutorService torrentExec = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "ss-torrent-exec");
        t.setDaemon(true);
        return t;
    });
    private final ScheduledExecutorService statsScheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "ss-torrent-stats");
        t.setDaemon(true);
        return t;
    });
    private final Deque<String> recentLogs = new ArrayDeque<>();

    private ServerSocket serverSocket;
    private ExecutorService acceptPool;
    private ExecutorService clientPool;
    private int port = 0;

    // Touched strictly on torrentExec
    private SessionManager session;
    private volatile String activeInfoHashHex = "";
    private boolean statsTaskStarted = false;

    // Pure-Java snapshot fields (safe to read from any thread, zero JNI!)
    private volatile boolean activeSessionFlag = false;
    private volatile boolean nativeUnavailable = false;
    private volatile String nativeUnavailableReason = "";
    private volatile String activeStreamUrl = "";
    private volatile String activeState = "idle";
    private volatile String activeError = "";
    private volatile String activeFailStage = "";
    private volatile String activeFileName = "";
    private volatile long activeFileSize = 0;
    private volatile int activeFileIdx = -1;
    private volatile String activeMediaType = "movie";
    private volatile int activeSeason = 0;
    private volatile int activeEpisode = 0;
    private volatile File activeFile = null;
    private volatile int pieceLength = 0;
    private volatile long fileOffsetInTorrent = 0;
    private volatile int startPiece = 0;
    private volatile int endPiece = 0;
    private volatile long startedAtMs = 0;
    private volatile boolean metadataReady = false;
    private volatile int cachedPeers = 0;
    private volatile int cachedSeeders = 0;
    private volatile int cachedDownloadBps = 0;
    private volatile double cachedProgress = 0;
    private volatile long lastStatsLogAtMs = 0;
    private volatile int lastSeekWindowStart = -1;

    public LocalTorrentProxy(Context context) {
        this.appContext = context.getApplicationContext();
        this.cacheDir = new File(this.appContext.getCacheDir(), "soulstash_torrents");
    }

    private void recordLog(String msg) {
        long dt = startedAtMs > 0 ? Math.max(0L, System.currentTimeMillis() - startedAtMs) : 0L;
        String entry = "[" + dt + "ms] " + (msg == null ? "" : msg);
        Log.i(TAG, entry);
        synchronized (recentLogs) {
            if (recentLogs.size() >= MAX_LOGS) recentLogs.pollFirst();
            recentLogs.addLast(entry);
        }
    }

    private JSArray snapshotLogs() {
        JSArray arr = new JSArray();
        synchronized (recentLogs) {
            for (String s : recentLogs) arr.put(s);
        }
        return arr;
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
        recordLog("http_proxy_ready:127.0.0.1:" + port);
    }

    private TorrentHandle findActiveHandle(String ihHex) {
        if (session == null || !session.isRunning() || ihHex == null || ihHex.length() < 32) return null;
        try {
            TorrentHandle h = session.find(Sha1Hash.parseHex(ihHex));
            return (h != null && h.isValid()) ? h : null;
        } catch (Throwable t) {
            return null;
        }
    }

    private void ensureStatsTicker() {
        if (statsTaskStarted) return;
        statsTaskStarted = true;
        statsScheduler.scheduleAtFixedRate(() -> {
            if (!activeSessionFlag || activeInfoHashHex.isEmpty()) return;
            torrentExec.submit(this::refreshStatsOnExec);
        }, 1000, 1000, TimeUnit.MILLISECONDS);
    }

    private void refreshStatsOnExec() {
        String ih = activeInfoHashHex;
        if (ih.isEmpty()) return;
        TorrentHandle h = findActiveHandle(ih);
        if (h == null) return;
        try {
            TorrentStatus st = h.status();
            cachedPeers = st.numPeers();
            cachedSeeders = st.numSeeds();
            cachedDownloadBps = st.downloadPayloadRate();
            cachedProgress = Math.round(st.progress() * 1000.0) / 10.0;
            if (metadataReady && "buffering".equals(activeState) && st.progress() > 0.005f) {
                activeState = "streaming";
            }
            long now = System.currentTimeMillis();
            long elapsed = startedAtMs > 0 ? Math.max(0L, now - startedAtMs) : 0L;
            if (!metadataReady && !"error".equals(activeState)) {
                if (elapsed >= 45_000L) {
                    activeState = "error";
                    activeFailStage = cachedPeers == 0 ? "no_peers" : "metadata_timeout";
                    activeError = cachedPeers == 0
                        ? "No peers found for this torrent (0 peers after 45s)"
                        : "Metadata timed out after 45s (" + cachedPeers + " peers connected)";
                    recordLog("fail:" + activeFailStage + ":" + activeError);
                    synchronized (metaLock) { metaLock.notifyAll(); }
                } else if (elapsed >= 20_000L && cachedPeers == 0) {
                    activeState = "error";
                    activeFailStage = "no_peers";
                    activeError = "No peers found for this torrent (0 peers after 20s)";
                    recordLog("fail:no_peers:" + activeError);
                    synchronized (metaLock) { metaLock.notifyAll(); }
                }
            }
            if ((now - lastStatsLogAtMs) >= 5000L && ("connecting".equals(activeState) || "buffering".equals(activeState))) {
                lastStatsLogAtMs = now;
                recordLog("stats:state=" + activeState + ":peers=" + cachedPeers + ":seeds=" + cachedSeeders + ":bps=" + cachedDownloadBps + ":pct=" + cachedProgress);
            }
        } catch (Throwable t) {
            recordLog("stats_err:" + t.getClass().getSimpleName());
        }
    }

    private SessionManager ensureSessionStarted() throws Throwable {
        if (nativeUnavailable) {
            throw new UnsatisfiedLinkError(nativeUnavailableReason);
        }
        if (session != null && session.isRunning()) {
            activeSessionFlag = true;
            return session;
        }
        recordLog("session_creating");
        try {
            final SessionManager sm = new SessionManager(false);
            sm.addListener(new AlertListener() {
                @Override
                public int[] types() {
                    return ALERT_TYPES;
                }

                @Override
                public void alert(Alert<?> alert) {
                    try {
                        final int curGen = generation.get();
                        final AlertType type = alert.type();
                        if (type == AlertType.ADD_TORRENT) {
                            AddTorrentAlert ata = (AddTorrentAlert) alert;
                            if (ata.error() != null && ata.error().isError()) {
                                String err = "add_torrent_err:" + ata.error().getMessage();
                                recordLog(err);
                                if (generation.get() == curGen) {
                                    activeState = "error";
                                    activeError = err;
                                }
                                return;
                            }
                            TorrentHandle h = ata.handle();
                            final String ihHex = (h != null && h.isValid() && h.infoHash() != null) ? h.infoHash().toHex() : "";
                            if (ihHex.isEmpty()) return;
                            recordLog("add_torrent_ok");
                            torrentExec.submit(() -> {
                                if (generation.get() != curGen) return;
                                activeInfoHashHex = ihHex;
                                TorrentHandle live = findActiveHandle(ihHex);
                                if (live != null) {
                                    try {
                                        live.setFlags(TorrentFlags.SEQUENTIAL_DOWNLOAD);
                                        live.resume();
                                    } catch (Throwable t) {
                                        recordLog("add_handle_err:" + t.getClass().getSimpleName());
                                    }
                                }
                            });
                        } else if (type == AlertType.METADATA_RECEIVED) {
                            TorrentHandle h = ((MetadataReceivedAlert) alert).handle();
                            final String ihHex = (h != null && h.isValid() && h.infoHash() != null) ? h.infoHash().toHex() : "";
                            if (ihHex.isEmpty()) return;
                            recordLog("metadata_received");
                            torrentExec.submit(() -> {
                                if (generation.get() != curGen) return;
                                activeInfoHashHex = ihHex;
                                TorrentHandle live = findActiveHandle(ihHex);
                                if (live != null) {
                                    try {
                                        configureSequentialFile(curGen, live, activeFileIdx);
                                    } catch (Throwable t) {
                                        String err = "meta_cfg_err:" + t.getClass().getSimpleName() + ":" + t.getMessage();
                                        recordLog(err);
                                        if (generation.get() == curGen) {
                                            activeState = "error";
                                            activeError = err;
                                        }
                                    }
                                }
                            });
                        } else if (type == AlertType.PIECE_FINISHED) {
                            int pieceIdx = ((PieceFinishedAlert) alert).pieceIndex();
                            synchronized (pieceLock) {
                                havePieces.set(pieceIdx);
                                pieceLock.notifyAll();
                            }
                        } else if (type == AlertType.TORRENT_ERROR) {
                            TorrentErrorAlert tea = (TorrentErrorAlert) alert;
                            String err = "torrent_err:" + (tea.error() != null ? tea.error().getMessage() : "unknown");
                            recordLog(err);
                            if (generation.get() == curGen) activeError = err;
                        } else if (type == AlertType.FILE_ERROR) {
                            FileErrorAlert fea = (FileErrorAlert) alert;
                            String err = "file_err:" + (fea.error() != null ? fea.error().getMessage() : "unknown");
                            recordLog(err);
                            if (generation.get() == curGen) activeError = err;
                        } else if (type == AlertType.SESSION_ERROR) {
                            SessionErrorAlert sea = (SessionErrorAlert) alert;
                            String err = "session_err:" + (sea.error() != null ? sea.error().getMessage() : "unknown");
                            recordLog(err);
                            if (generation.get() == curGen) activeError = err;
                        } else if (type == AlertType.LISTEN_FAILED) {
                            ListenFailedAlert lfa = (ListenFailedAlert) alert;
                            recordLog("listen_failed:" + (lfa.error() != null ? lfa.error().getMessage() : "unknown"));
                        }
                    } catch (Throwable t) {
                        recordLog("alert_err:" + t.getClass().getSimpleName());
                    }
                }
            });
            sm.start();
            session = sm;
            activeSessionFlag = true;
            ensureStatsTicker();
            recordLog("session_started");
            return sm;
        } catch (Throwable t) {
            String reason = t.getClass().getSimpleName() + ": " + (t.getMessage() != null ? t.getMessage() : "native init failed");
            if (t instanceof UnsatisfiedLinkError || t instanceof NoClassDefFoundError || t instanceof ExceptionInInitializerError) {
                nativeUnavailable = true;
                nativeUnavailableReason = reason;
            }
            recordLog("session_start_fail:" + reason);
            throw t;
        }
    }

    public void startStreamAsync(final String magnetUri, final int preferredFileIdx, final StartCallback cb) {
        startStreamAsync(magnetUri, preferredFileIdx, "movie", 0, 0, cb);
    }

    public void startStreamAsync(final String magnetUri, final int preferredFileIdx, final String mediaType, final int season, final int episode, final StartCallback cb) {
        if (magnetUri == null || !magnetUri.startsWith("magnet:?")) {
            JSObject err = new JSObject();
            err.put("ok", false).put("error", "Invalid magnet URI").put("failStage", "local_proxy_error").put("logs", snapshotLogs());
            if (cb != null) cb.onResult(err);
            return;
        }
        final int gen = generation.incrementAndGet();
        synchronized (metaLock) { metaLock.notifyAll(); }
        synchronized (pieceLock) { pieceLock.notifyAll(); }
        torrentExec.submit(() -> {
            JSObject out = new JSObject();
            try {
                synchronized (recentLogs) { recentLogs.clear(); }
                startedAtMs = System.currentTimeMillis();
                recordLog("start_requested:fileIdx=" + preferredFileIdx + ":type=" + mediaType + ":s=" + season + ":e=" + episode);

                removeActiveTorrentOnly();
                synchronized (pieceLock) {
                    havePieces.clear();
                    pieceLock.notifyAll();
                }
                clearCacheDir();
                if (!cacheDir.exists()) cacheDir.mkdirs();
                ensureServerStarted();

                synchronized (metaLock) {
                    activeState = "connecting";
                    activeError = "";
                    activeFailStage = "";
                    activeFileName = "";
                    activeFileSize = 0;
                    activeFileIdx = preferredFileIdx;
                    activeMediaType = (mediaType == null || mediaType.isEmpty()) ? "movie" : mediaType.toLowerCase(Locale.ROOT);
                    activeSeason = Math.max(0, season);
                    activeEpisode = Math.max(0, episode);
                    metadataReady = false;
                    activeFile = null;
                    cachedPeers = 0;
                    cachedSeeders = 0;
                    cachedDownloadBps = 0;
                    cachedProgress = 0;
                    lastStatsLogAtMs = 0;
                    lastSeekWindowStart = -1;
                    activeStreamUrl = "http://127.0.0.1:" + port + "/torrent?g=" + gen;
                    metaLock.notifyAll();
                }

                SessionManager sm = ensureSessionStarted();
                if (generation.get() != gen) {
                    out.put("ok", false).put("error", "Cancelled").put("logs", snapshotLogs());
                    if (cb != null) cb.onResult(out);
                    return;
                }

                sm.download(magnetUri, cacheDir, TorrentFlags.SEQUENTIAL_DOWNLOAD);
                recordLog("download_queued");

                out.put("ok", true);
                out.put("streamUrl", activeStreamUrl);
                out.put("state", "connecting");
                out.put("logs", snapshotLogs());
                if (cb != null) cb.onResult(out);
            } catch (Throwable t) {
                String msg = t.getClass().getSimpleName() + ": " + (t.getMessage() != null ? t.getMessage() : "Torrent engine failed");
                recordLog("start_fail:" + msg);
                activeState = "error";
                activeError = msg;
                synchronized (metaLock) { metaLock.notifyAll(); }
                out.put("ok", false).put("error", msg).put("logs", snapshotLogs());
                if (cb != null) cb.onResult(out);
            }
        });
    }

    private void configureSequentialFile(int gen, TorrentHandle h, int preferredIdx) {
        TorrentInfo ti = h.torrentFile();
        if (ti == null) {
            recordLog("meta_null_torrentFile");
            return;
        }
        FileStorage fs = ti.files();
        int numFiles = fs.numFiles();
        if (numFiles <= 0) {
            recordLog("meta_empty_files");
            return;
        }

        int videoCount = 0;
        for (int i = 0; i < numFiles; i++) {
            if (isVideoFileName(fs.fileName(i))) videoCount++;
        }
        if (videoCount == 0) {
            String err = "No playable video file found in torrent";
            recordLog("fail:wrong_file_picked:" + err);
            synchronized (metaLock) {
                if (generation.get() != gen) return;
                activeState = "error";
                activeFailStage = "wrong_file_picked";
                activeError = err;
                metaLock.notifyAll();
            }
            return;
        }

        boolean isSeries = ("series".equals(activeMediaType) || "tv".equals(activeMediaType)) && activeEpisode > 0;
        int chosen = -1;
        String pickReason = "";

        // 1) For multi-file series season packs, ALWAYS match the requested season & episode first!
        if (isSeries && videoCount > 1) {
            chosen = findEpisodeFileIndex(fs, numFiles, activeSeason, activeEpisode);
            if (chosen >= 0) {
                pickReason = "season_pack_s" + activeSeason + "e" + activeEpisode;
            }
        }
        // 2) Honour explicit fileIdx from Torrentio when valid (and not overruled by a season-pack mismatch)
        if (chosen < 0 && preferredIdx >= 0 && preferredIdx < numFiles && isVideoFileName(fs.fileName(preferredIdx))) {
            if (!isSeries || videoCount == 1 || matchesEpisodeLoose(fs.filePath(preferredIdx), activeSeason, activeEpisode)) {
                chosen = preferredIdx;
                pickReason = "preferred_idx";
            }
        }
        // 3) If it's a multi-file season pack and we STILL couldn't find the episode, fail explicitly!
        if (chosen < 0 && isSeries && videoCount > 1) {
            String err = "Episode S" + activeSeason + "E" + activeEpisode + " not found in season pack (" + videoCount + " video files)";
            recordLog("fail:wrong_file_picked:" + err);
            synchronized (metaLock) {
                if (generation.get() != gen) return;
                activeState = "error";
                activeFailStage = "wrong_file_picked";
                activeError = err;
                metaLock.notifyAll();
            }
            return;
        }
        // 4) Single-file torrent or movie: pick largest video file (skip tiny sample clips)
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
            pickReason = videoCount == 1 ? "single_video" : "largest_video";
        }
        if (chosen < 0) chosen = 0;

        String chosenName = fs.fileName(chosen);
        if (isUnsupportedFormatName(chosenName)) {
            String err = "Unsupported format on Android (" + chosenName + ") — pick an MP4/H.264/x264 torrent or open in VLC";
            recordLog("fail:unsupported_format:" + err);
            synchronized (metaLock) {
                if (generation.get() != gen) return;
                activeFileIdx = chosen;
                activeFileName = chosenName;
                activeState = "error";
                activeFailStage = "unsupported_format";
                activeError = err;
                metaLock.notifyAll();
            }
            return;
        }
        recordLog("meta_pick:idx=" + chosen + ":reason=" + pickReason + ":videos=" + videoCount + ":name=" + chosenName);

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

        for (int i = 0; i < Math.min(8, ep - sp + 1); i++) {
            h.setPieceDeadline(sp + i, i * 100);
        }
        if (ep > sp) {
            h.setPieceDeadline(ep, 0);
            if (ep - 1 > sp) h.setPieceDeadline(ep - 1, 150);
        }

        File targetFile = new File(cacheDir, fs.filePath(chosen));
        synchronized (metaLock) {
            if (generation.get() != gen) return;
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
            metaLock.notifyAll();
        }
        recordLog("meta_ready:" + activeFileName + ":size=" + size + ":pieces=" + sp + "-" + ep);
    }

    /** Pure-Java snapshot — zero JNI/SWIG access, impossible to SIGSEGV. */
    public JSObject getStats() {
        JSObject out = new JSObject();
        out.put("active", activeSessionFlag && !nativeUnavailable);
        out.put("state", activeState);
        out.put("ready", metadataReady);
        out.put("error", activeError);
        out.put("failStage", activeFailStage);
        out.put("pickedFileIdx", activeFileIdx);
        out.put("streamUrl", activeStreamUrl);
        out.put("fileName", activeFileName);
        out.put("fileSize", activeFileSize);
        out.put("peers", cachedPeers);
        out.put("seeders", cachedSeeders);
        out.put("downloadBps", cachedDownloadBps);
        out.put("progress", cachedProgress);
        out.put("logs", snapshotLogs());
        out.put("elapsedMs", startedAtMs > 0 ? Math.max(0L, System.currentTimeMillis() - startedAtMs) : 0L);
        return out;
    }

    public void stopCurrentStream() {
        generation.incrementAndGet();
        synchronized (metaLock) { metaLock.notifyAll(); }
        synchronized (pieceLock) { pieceLock.notifyAll(); }
        torrentExec.submit(() -> {
            try {
                removeActiveTorrentOnly();
                synchronized (pieceLock) {
                    havePieces.clear();
                    pieceLock.notifyAll();
                }
                clearCacheDir();
                synchronized (metaLock) {
                    activeState = "idle";
                    activeError = "";
                    activeFailStage = "";
                    activeStreamUrl = "";
                    activeFileName = "";
                    activeFileSize = 0;
                    metadataReady = false;
                    activeFile = null;
                    cachedPeers = 0;
                    cachedSeeders = 0;
                    cachedDownloadBps = 0;
                    cachedProgress = 0;
                    metaLock.notifyAll();
                }
                recordLog("stopped");
            } catch (Throwable t) {
                recordLog("stop_err:" + t.getClass().getSimpleName());
            }
        });
    }

    public void shutdown() {
        generation.incrementAndGet();
        activeSessionFlag = false;
        synchronized (metaLock) { metaLock.notifyAll(); }
        synchronized (pieceLock) { pieceLock.notifyAll(); }
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (IOException ignored) {}
        if (acceptPool != null) acceptPool.shutdownNow();
        if (clientPool != null) clientPool.shutdownNow();
        statsScheduler.shutdownNow();
        torrentExec.submit(() -> {
            try {
                removeActiveTorrentOnly();
                clearCacheDir();
                if (session != null) {
                    try { session.stop(); } catch (Throwable ignored) {}
                    session = null;
                }
            } catch (Throwable ignored) {}
        });
        torrentExec.shutdown();
    }

    private void removeActiveTorrentOnly() {
        String ih = activeInfoHashHex;
        activeInfoHashHex = "";
        metadataReady = false;
        if (session != null && !ih.isEmpty()) {
            TorrentHandle h = findActiveHandle(ih);
            if (h != null) {
                try {
                    session.remove(h, SessionHandle.DELETE_FILES);
                } catch (Throwable t) {
                    recordLog("remove_err:" + t.getClass().getSimpleName());
                }
            }
        }
    }

    private void prioritizeWindowAsync(final int gen, final int piece, final int lastPiece) {
        torrentExec.submit(() -> {
            if (generation.get() != gen) return;
            TorrentHandle h = findActiveHandle(activeInfoHashHex);
            if (h == null) return;
            try {
                boolean isEndCueProbe = piece >= Math.max(0, lastPiece - 4);
                int prevStart = lastSeekWindowStart;
                boolean isJumpSeek = !isEndCueProbe && prevStart >= 0 && Math.abs(piece - prevStart) > READ_WINDOW_PIECES;
                if (isJumpSeek) {
                    h.clearPieceDeadlines();
                    h.unsetFlags(TorrentFlags.SEQUENTIAL_DOWNLOAD);
                    recordLog("seek_priority:piece=" + piece + "-" + Math.min(lastPiece, piece + READ_WINDOW_PIECES));
                }
                if (!isEndCueProbe) {
                    lastSeekWindowStart = piece;
                }
                int max = Math.min(lastPiece, piece + READ_WINDOW_PIECES);
                for (int p = piece; p <= max; p++) {
                    boolean has;
                    synchronized (pieceLock) { has = havePieces.get(p); }
                    if (!has) {
                        if (isJumpSeek) {
                            h.piecePriority(p, Priority.TOP_PRIORITY);
                        }
                        h.setPieceDeadline(p, (p - piece) * 100);
                    }
                }
                if (isJumpSeek) {
                    h.setFlags(TorrentFlags.SEQUENTIAL_DOWNLOAD);
                }
            } catch (Throwable ignored) {}
        });
    }

    private boolean waitForPiece(int gen, int piece, int lastPiece) throws InterruptedException {
        long deadline = System.currentTimeMillis() + PIECE_WAIT_TIMEOUT_MS;
        prioritizeWindowAsync(gen, piece, lastPiece);
        synchronized (pieceLock) {
            while (generation.get() == gen && System.currentTimeMillis() < deadline) {
                if (havePieces.get(piece)) return true;
                long remain = deadline - System.currentTimeMillis();
                if (remain <= 0) break;
                pieceLock.wait(Math.min(remain, 500L));
            }
        }
        return false;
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
            recordLog("http_req:" + method + (rangeHeader != null ? ":" + rangeHeader : ""));

            long metaDeadline = System.currentTimeMillis() + PIECE_WAIT_TIMEOUT_MS;
            synchronized (metaLock) {
                while (generation.get() == gen && !metadataReady && !"error".equals(activeState) && System.currentTimeMillis() < metaDeadline) {
                    long remain = metaDeadline - System.currentTimeMillis();
                    if (remain <= 0) break;
                    metaLock.wait(Math.min(remain, 500L));
                }
            }

            if (generation.get() != gen || !metadataReady || activeFile == null || activeFileSize <= 0) {
                String err = activeError.isEmpty() ? "Timed out waiting for torrent metadata" : activeError;
                recordLog("http_504:" + err);
                if (generation.get() == gen && activeError.isEmpty()) activeError = err;
                writeError(rawOut, "error".equals(activeState) ? 502 : 504, "Unavailable", err);
                return;
            }

            final File file = activeFile;
            final long fileSize = activeFileSize;
            final String fileName = activeFileName;
            final long fOffset = fileOffsetInTorrent;
            final int pLen = pieceLength;
            final int ep = endPiece;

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
                    prioritizeWindowAsync(gen, piece, ep);
                    lastPrioritized = piece;
                }
                if (!waitForPiece(gen, piece, ep)) {
                    if (generation.get() != gen) {
                        recordLog("piece_wait_cancelled:" + piece);
                    } else {
                        String stage = cachedPeers == 0 ? "no_peers" : "local_proxy_error";
                        String err = cachedPeers == 0
                            ? "No peers available to download piece " + piece
                            : "Timed out downloading piece " + piece + " (" + cachedPeers + " peers, " + (cachedDownloadBps / 1024) + " KB/s)";
                        activeFailStage = stage;
                        activeError = err;
                        activeState = "error";
                        recordLog("piece_wait_timeout:" + piece + ":peers=" + cachedPeers + ":seeds=" + cachedSeeders + ":bps=" + cachedDownloadBps + ":pct=" + cachedProgress);
                    }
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
        } catch (Throwable t) {
            recordLog("http_err:" + t.getClass().getSimpleName() + ":" + t.getMessage());
        }
    }

    private static boolean isVideoFileName(String name) {
        if (name == null) return false;
        String l = name.toLowerCase(Locale.ROOT);
        return l.endsWith(".mp4") || l.endsWith(".mkv") || l.endsWith(".webm")
            || l.endsWith(".avi") || l.endsWith(".mov") || l.endsWith(".m4v");
    }

    private static boolean isUnsupportedFormatName(String name) {
        if (name == null) return false;
        String l = name.toLowerCase(Locale.ROOT);
        return l.endsWith(".avi") || l.endsWith(".wmv") || l.endsWith(".flv")
            || l.endsWith(".rmvb") || l.endsWith(".iso")
            || l.contains("xvid") || l.contains("divx");
    }

    private static int findEpisodeFileIndex(FileStorage fs, int numFiles, int season, int episode) {
        String sPad = String.format(Locale.ROOT, "%02d", Math.max(0, season));
        String ePad = String.format(Locale.ROOT, "%02d", Math.max(0, episode));
        java.util.regex.Pattern exact = java.util.regex.Pattern.compile(
            "(?i)(?:^|[^a-z0-9])s0*" + season + "[\\s._-]*e0*" + episode + "(?:[^0-9]|$)|" +
            "(?:^|[^0-9])" + season + "x0*" + episode + "(?:[^0-9]|$)"
        );
        java.util.regex.Pattern epOnly = java.util.regex.Pattern.compile(
            "(?i)(?:^|[^a-z0-9])(?:ep?|episode)[\\s._-]*0*" + episode + "(?:[^0-9]|$)|" +
            "(?:\\s-\\s|\\[)0*" + episode + "(?:\\]|\\s|\\.|v\\d|$)"
        );
        int epFallback = -1;
        for (int i = 0; i < numFiles; i++) {
            String fn = fs.fileName(i);
            if (!isVideoFileName(fn)) continue;
            String low = fn.toLowerCase(Locale.ROOT);
            if (low.contains("sample") || fs.fileSize(i) < 5_000_000L) continue;
            String path = fs.filePath(i);
            if (exact.matcher(fn).find() || exact.matcher(path).find()
                || low.contains("s" + sPad + "e" + ePad)) {
                return i;
            }
            if (epFallback < 0 && epOnly.matcher(fn).find()) {
                // Only use episode-only pattern if path doesn't explicitly belong to a DIFFERENT season
                java.util.regex.Matcher sm = java.util.regex.Pattern.compile("(?i)(?:season[\\s._-]*|\\bs)0*(\\d{1,2})(?:[^0-9]|$)").matcher(path);
                boolean otherSeason = false;
                while (sm.find()) {
                    try {
                        int foundS = Integer.parseInt(sm.group(1));
                        if (foundS > 0 && season > 0 && foundS != season) otherSeason = true;
                    } catch (NumberFormatException ignored) {}
                }
                if (!otherSeason) epFallback = i;
            }
        }
        return epFallback;
    }

    private static boolean matchesEpisodeLoose(String path, int season, int episode) {
        if (path == null) return false;
        java.util.regex.Pattern exact = java.util.regex.Pattern.compile(
            "(?i)(?:^|[^a-z0-9])s0*" + season + "[\\s._-]*e0*" + episode + "(?:[^0-9]|$)|" +
            "(?:^|[^0-9])" + season + "x0*" + episode + "(?:[^0-9]|$)|" +
            "(?:^|[^a-z0-9])(?:ep?|episode)[\\s._-]*0*" + episode + "(?:[^0-9]|$)"
        );
        return exact.matcher(path).find();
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

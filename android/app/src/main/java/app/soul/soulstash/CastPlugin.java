package app.soul.soulstash;

import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;

import androidx.mediarouter.media.MediaRouteSelector;
import androidx.mediarouter.media.MediaRouter;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.cast.CastMediaControlIntent;
import com.google.android.gms.cast.MediaInfo;
import com.google.android.gms.cast.MediaLoadOptions;
import com.google.android.gms.cast.MediaMetadata;
import com.google.android.gms.cast.MediaStatus;
import com.google.android.gms.cast.MediaTrack;
import com.google.android.gms.cast.framework.CastContext;
import com.google.android.gms.cast.framework.CastSession;
import com.google.android.gms.cast.framework.SessionManager;
import com.google.android.gms.cast.framework.SessionManagerListener;
import com.google.android.gms.cast.framework.media.RemoteMediaClient;
import com.google.android.gms.common.images.WebImage;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Unified native casting plugin for Soulstash Android:
 *  - Google Cast / Chromecast (Default Media Receiver, HLS/MP4, WebVTT subtitles)
 *  - DLNA / UPnP MediaRenderers (Samsung, LG, Sony, Fire TV, Kodi, VLC)
 *  - Token-authenticated LAN proxy relay for Referer/Origin/CORS-protected streams
 *  - Automatic 1-shot retry through LAN proxy if direct HTTPS cast fails
 *  - Android System Cast / Wireless Display settings shortcut (Miracast / YouTube mirror)
 */
@CapacitorPlugin(name = "CastPlugin")
public class CastPlugin extends Plugin {
    private static final String TAG = "CastPlugin";

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService bgPool = Executors.newCachedThreadPool();

    private LanCastProxy lanProxy;
    private DlnaController dlna;
    private CastContext castContext;
    private MediaRouter mediaRouter;
    private MediaRouteSelector routeSelector;
    private final Map<String, MediaRouter.RouteInfo> castRoutes = new HashMap<>();

    private volatile String activeProtocol = "none"; // none | chromecast | dlna
    private volatile String activeDeviceName = "";
    private volatile String activeState = "idle"; // idle | connecting | buffering | playing | paused | ended | error
    private volatile String activeTitle = "";
    private volatile String activeUrl = "";
    private volatile String activeError = "";
    private volatile double activePosition = 0;
    private volatile double activeDuration = 0;
    private volatile double activeVolume = 1.0;
    private volatile boolean activeMuted = false;

    private PendingLoad pendingLoad = null;
    private boolean retriedWithProxy = false;
    private boolean routerCallbackAdded = false;
    private boolean sessionListenerAdded = false;
    private boolean pollingRunning = false;

    private static class PendingLoad {
        final String url;
        final String title;
        final String subtitle;
        final String poster;
        final String mimeType;
        final double position;
        final String referer;
        final String origin;
        final boolean noRef;
        final boolean forceProxy;
        final List<SubItem> subtitles;

        PendingLoad(String url, String title, String subtitle, String poster, String mimeType,
                    double position, String referer, String origin, boolean noRef, boolean forceProxy,
                    List<SubItem> subtitles) {
            this.url = url;
            this.title = title;
            this.subtitle = subtitle;
            this.poster = poster;
            this.mimeType = mimeType;
            this.position = position;
            this.referer = referer;
            this.origin = origin;
            this.noRef = noRef;
            this.forceProxy = forceProxy;
            this.subtitles = subtitles;
        }
    }

    private static class SubItem {
        final String url;
        final String label;
        final String lang;

        SubItem(String url, String label, String lang) {
            this.url = url;
            this.label = label;
            this.lang = lang;
        }
    }

    @Override
    public void load() {
        super.load();
        lanProxy = new LanCastProxy(getContext());
        dlna = new DlnaController(getContext());
        mainHandler.post(this::ensureCastInitialized);
    }

    private synchronized void ensureCastInitialized() {
        if (castContext == null) {
            try {
                castContext = CastContext.getSharedInstance(getContext());
            } catch (Throwable t) {
                Log.w(TAG, "Google Cast unavailable on this device: " + t.getMessage());
            }
        }
        if (castContext != null && !sessionListenerAdded) {
            try {
                castContext.getSessionManager().addSessionManagerListener(sessionListener, CastSession.class);
                sessionListenerAdded = true;
            } catch (Throwable t) {
                Log.w(TAG, "Could not attach Cast session listener: " + t.getMessage());
            }
        }
        if (mediaRouter == null) {
            try {
                mediaRouter = MediaRouter.getInstance(getContext());
                routeSelector = new MediaRouteSelector.Builder()
                    .addControlCategory(CastMediaControlIntent.categoryForCast(
                        CastMediaControlIntent.DEFAULT_MEDIA_RECEIVER_APPLICATION_ID))
                    .build();
            } catch (Throwable t) {
                Log.w(TAG, "MediaRouter init failed: " + t.getMessage());
            }
        }
        if (mediaRouter != null && routeSelector != null && !routerCallbackAdded) {
            try {
                mediaRouter.addCallback(routeSelector, routerCallback,
                    MediaRouter.CALLBACK_FLAG_REQUEST_DISCOVERY | MediaRouter.CALLBACK_FLAG_PERFORM_ACTIVE_SCAN);
                routerCallbackAdded = true;
                snapshotCastRoutes();
            } catch (Throwable t) {
                Log.w(TAG, "MediaRouter callback failed: " + t.getMessage());
            }
        }
    }

    private final MediaRouter.Callback routerCallback = new MediaRouter.Callback() {
        @Override
        public void onRouteAdded(MediaRouter router, MediaRouter.RouteInfo route) {
            snapshotCastRoutes();
            emitDevices();
        }

        @Override
        public void onRouteChanged(MediaRouter router, MediaRouter.RouteInfo route) {
            snapshotCastRoutes();
            emitDevices();
        }

        @Override
        public void onRouteRemoved(MediaRouter router, MediaRouter.RouteInfo route) {
            snapshotCastRoutes();
            emitDevices();
        }
    };

    private final SessionManagerListener<CastSession> sessionListener = new SessionManagerListener<CastSession>() {
        @Override
        public void onSessionStarting(CastSession session) {
            activeProtocol = "chromecast";
            activeState = "connecting";
            activeError = "";
            emitState();
        }

        @Override
        public void onSessionStarted(CastSession session, String sessionId) {
            activeProtocol = "chromecast";
            activeDeviceName = session.getCastDevice() != null ? session.getCastDevice().getFriendlyName() : "Chromecast";
            activeState = "buffering";
            activeError = "";
            attachRemoteMediaListener(session);
            emitState();
            PendingLoad toLoad = pendingLoad;
            if (toLoad != null) {
                pendingLoad = null;
                retriedWithProxy = false;
                loadOnChromecast(session, toLoad);
            }
        }

        @Override
        public void onSessionStartFailed(CastSession session, int error) {
            activeState = "error";
            activeError = "Could not connect to Chromecast (" + error + ")";
            activeProtocol = "none";
            pendingLoad = null;
            emitState();
        }

        @Override
        public void onSessionEnding(CastSession session) {}

        @Override
        public void onSessionEnded(CastSession session, int error) {
            stopPolling();
            if ("chromecast".equals(activeProtocol)) {
                activeProtocol = "none";
                activeDeviceName = "";
                activeState = "idle";
                activeError = "";
                if (lanProxy != null) lanProxy.stop();
                emitState();
            }
        }

        @Override
        public void onSessionResuming(CastSession session, String sessionId) {
            activeProtocol = "chromecast";
            activeState = "connecting";
            emitState();
        }

        @Override
        public void onSessionResumed(CastSession session, boolean wasSuspended) {
            activeProtocol = "chromecast";
            activeDeviceName = session.getCastDevice() != null ? session.getCastDevice().getFriendlyName() : "Chromecast";
            attachRemoteMediaListener(session);
            syncFromChromecast(session);
            startPolling();
            emitState();
        }

        @Override
        public void onSessionResumeFailed(CastSession session, int error) {
            activeProtocol = "none";
            activeState = "idle";
            emitState();
        }

        @Override
        public void onSessionSuspended(CastSession session, int reason) {}
    };

    private final RemoteMediaClient.Callback remoteMediaCallback = new RemoteMediaClient.Callback() {
        @Override
        public void onStatusUpdated() {
            CastSession session = currentCastSession();
            if (session == null) return;
            RemoteMediaClient client = session.getRemoteMediaClient();
            if (client == null) return;
            MediaStatus ms = client.getMediaStatus();
            if (ms != null) {
                int pState = ms.getPlayerState();
                int idleReason = ms.getIdleReason();
                if (pState == MediaStatus.PLAYER_STATE_IDLE && idleReason == MediaStatus.IDLE_REASON_ERROR) {
                    if (!retriedWithProxy && activeUrl != null && !activeUrl.isEmpty() && lastAttemptLoad != null && !lastAttemptLoad.forceProxy) {
                        retriedWithProxy = true;
                        Log.i(TAG, "Direct Cast load failed; retrying via LAN proxy");
                        PendingLoad retry = new PendingLoad(
                            lastAttemptLoad.url, lastAttemptLoad.title, lastAttemptLoad.subtitle,
                            lastAttemptLoad.poster, lastAttemptLoad.mimeType, lastAttemptLoad.position,
                            lastAttemptLoad.referer, lastAttemptLoad.origin, lastAttemptLoad.noRef, true,
                            lastAttemptLoad.subtitles
                        );
                        loadOnChromecast(session, retry);
                        return;
                    }
                    activeState = "error";
                    activeError = "TV could not play this stream. Try another server or System Cast.";
                }
            }
            syncFromChromecast(session);
            emitState();
        }

        @Override
        public void onMetadataUpdated() {
            CastSession session = currentCastSession();
            if (session != null) {
                syncFromChromecast(session);
                emitState();
            }
        }
    };

    private PendingLoad lastAttemptLoad = null;

    private void attachRemoteMediaListener(CastSession session) {
        if (session == null) return;
        RemoteMediaClient client = session.getRemoteMediaClient();
        if (client != null) {
            client.unregisterCallback(remoteMediaCallback);
            client.registerCallback(remoteMediaCallback);
        }
        startPolling();
    }

    private CastSession currentCastSession() {
        try {
            return castContext != null ? castContext.getSessionManager().getCurrentCastSession() : null;
        } catch (Throwable t) {
            return null;
        }
    }

    private void snapshotCastRoutes() {
        castRoutes.clear();
        if (mediaRouter == null) return;
        for (MediaRouter.RouteInfo route : mediaRouter.getRoutes()) {
            if (route == null || route.isDefault() || !route.isEnabled()) continue;
            if (routeSelector != null && route.matchesSelector(routeSelector)) {
                castRoutes.put("cast:" + route.getId(), route);
            }
        }
    }

    @PluginMethod
    public void getState(PluginCall call) {
        mainHandler.post(() -> {
            ensureCastInitialized();
            CastSession cs = currentCastSession();
            if (cs != null && cs.isConnected()) {
                activeProtocol = "chromecast";
                activeDeviceName = cs.getCastDevice() != null ? cs.getCastDevice().getFriendlyName() : "Chromecast";
                syncFromChromecast(cs);
            }
            call.resolve(buildStateObject());
        });
    }

    @PluginMethod
    public void discoverDevices(PluginCall call) {
        mainHandler.post(() -> {
            ensureCastInitialized();
            snapshotCastRoutes();
            emitDevices();
        });
        bgPool.execute(() -> {
            List<DlnaController.Device> dlnaList = dlna.discover(2600);
            mainHandler.post(() -> {
                snapshotCastRoutes();
                JSArray arr = buildDevicesArray(dlnaList);
                JSObject ret = new JSObject();
                ret.put("devices", arr);
                ret.put("isWifi", lanProxy != null && lanProxy.isOnWifiOrLan());
                ret.put("castAvailable", castContext != null);
                notifyListeners("castDevices", ret);
                call.resolve(ret);
            });
        });
    }

    @PluginMethod
    public void connectAndCast(PluginCall call) {
        final String deviceId = call.getString("deviceId", "");
        final String protocol = call.getString("protocol", "chromecast");
        final PendingLoad req = parseLoad(call);

        if (req.url == null || req.url.isEmpty()) {
            call.reject("Missing stream URL");
            return;
        }
        lastAttemptLoad = req;
        retriedWithProxy = false;

        if ("dlna".equals(protocol)) {
            bgPool.execute(() -> {
                try {
                    DlnaController.Device dev = dlna.getDevice(deviceId);
                    if (dev == null) {
                        List<DlnaController.Device> refreshed = dlna.discover(2000);
                        for (DlnaController.Device d : refreshed) {
                            if (d.id.equals(deviceId)) { dev = d; break; }
                        }
                    }
                    if (dev == null) {
                        call.reject("DLNA TV not found. Make sure it is on the same Wi-Fi.");
                        return;
                    }
                    activeProtocol = "dlna";
                    activeDeviceName = dev.name;
                    activeState = "connecting";
                    activeTitle = req.title;
                    activeUrl = req.url;
                    activeError = "";
                    emitState();

                    String castUrl = resolveCastUrl(req, true);
                    dlna.loadAndPlay(dev, castUrl, req.title, req.mimeType, req.position);
                    activeState = "playing";
                    activePosition = req.position;
                    startPolling();
                    emitState();
                    call.resolve(buildStateObject());
                } catch (Exception e) {
                    activeState = "error";
                    activeError = "DLNA cast failed: " + e.getMessage();
                    emitState();
                    call.reject(activeError);
                }
            });
            return;
        }

        mainHandler.post(() -> {
            ensureCastInitialized();
            if (castContext == null || mediaRouter == null) {
                call.reject("Google Cast is not available on this device. Try DLNA or System Cast.");
                return;
            }
            snapshotCastRoutes();
            MediaRouter.RouteInfo route = castRoutes.get(deviceId);
            CastSession existing = currentCastSession();
            if (existing != null && existing.isConnected() && (route == null || route.isSelected())) {
                activeProtocol = "chromecast";
                activeDeviceName = existing.getCastDevice() != null ? existing.getCastDevice().getFriendlyName() : "Chromecast";
                loadOnChromecast(existing, req);
                call.resolve(buildStateObject());
                return;
            }
            if (route == null) {
                call.reject("Chromecast device not found. Refresh and try again.");
                return;
            }
            pendingLoad = req;
            activeProtocol = "chromecast";
            activeDeviceName = route.getName();
            activeState = "connecting";
            activeTitle = req.title;
            activeUrl = req.url;
            activeError = "";
            emitState();
            mediaRouter.selectRoute(route);
            call.resolve(buildStateObject());
        });
    }

    @PluginMethod
    public void castCurrentMedia(PluginCall call) {
        final PendingLoad req = parseLoad(call);
        if (req.url == null || req.url.isEmpty()) {
            call.reject("Missing stream URL");
            return;
        }
        lastAttemptLoad = req;
        retriedWithProxy = false;

        if ("dlna".equals(activeProtocol) && dlna.getActiveDevice() != null) {
            bgPool.execute(() -> {
                try {
                    String castUrl = resolveCastUrl(req, true);
                    dlna.loadAndPlay(dlna.getActiveDevice(), castUrl, req.title, req.mimeType, req.position);
                    activeTitle = req.title;
                    activeUrl = req.url;
                    activePosition = req.position;
                    activeState = "playing";
                    activeError = "";
                    emitState();
                    call.resolve(buildStateObject());
                } catch (Exception e) {
                    call.reject("DLNA switch failed: " + e.getMessage());
                }
            });
            return;
        }

        mainHandler.post(() -> {
            CastSession session = currentCastSession();
            if (session == null || !session.isConnected()) {
                call.reject("No active cast session");
                return;
            }
            loadOnChromecast(session, req);
            call.resolve(buildStateObject());
        });
    }

    private void loadOnChromecast(CastSession session, PendingLoad req) {
        bgPool.execute(() -> {
            final String finalUrl = resolveCastUrl(req, req.forceProxy);
            final String lowerFinal = finalUrl.toLowerCase(Locale.ROOT);
            final String lowerOrig = req.url != null ? req.url.toLowerCase(Locale.ROOT) : "";
            final boolean isHls = lowerFinal.contains(".m3u8") || lowerFinal.contains(".m3u")
                || lowerOrig.contains(".m3u8") || lowerOrig.contains(".m3u")
                || lowerOrig.contains("/playlist/") || lowerOrig.contains("master.txt")
                || (req.mimeType != null && req.mimeType.toLowerCase(Locale.ROOT).contains("mpegurl"));
            final String contentType = (req.mimeType != null && !req.mimeType.isEmpty())
                ? req.mimeType
                : (isHls ? "application/x-mpegURL" : "video/mp4");

            final MediaMetadata metadata = new MediaMetadata(MediaMetadata.MEDIA_TYPE_MOVIE);
            metadata.putString(MediaMetadata.KEY_TITLE, req.title.isEmpty() ? "Soulstash" : req.title);
            if (!req.subtitle.isEmpty()) metadata.putString(MediaMetadata.KEY_SUBTITLE, req.subtitle);
            if (!req.poster.isEmpty() && req.poster.startsWith("http")) {
                metadata.addImage(new WebImage(Uri.parse(req.poster)));
            }

            final List<MediaTrack> tracks = new ArrayList<>();
            long[] activeTrackIds = new long[0];
            if (req.subtitles != null && !req.subtitles.isEmpty()) {
                lanProxy.start();
                int trackId = 1;
                for (SubItem s : req.subtitles) {
                    if (s.url == null || !s.url.startsWith("http")) continue;
                    String subUrl = lanProxy.isRunning()
                        ? lanProxy.wrapSubtitleUrl(s.url, req.noRef, req.referer, req.origin)
                        : s.url;
                    MediaTrack mt = new MediaTrack.Builder(trackId, MediaTrack.TYPE_TEXT)
                        .setSubtype(MediaTrack.SUBTYPE_SUBTITLES)
                        .setName(s.label == null || s.label.isEmpty() ? "Subtitle " + trackId : s.label)
                        .setLanguage(s.lang == null || s.lang.isEmpty() ? "en" : s.lang)
                        .setContentId(subUrl)
                        .setContentType("text/vtt")
                        .build();
                    tracks.add(mt);
                    trackId++;
                    if (trackId > 12) break;
                }
            }

            MediaInfo.Builder mb = new MediaInfo.Builder(finalUrl)
                .setStreamType(MediaInfo.STREAM_TYPE_BUFFERED)
                .setContentType(contentType)
                .setMetadata(metadata);
            if (!tracks.isEmpty()) mb.setMediaTracks(tracks);
            final MediaInfo mediaInfo = mb.build();

            final long[] finalActiveTrackIds = activeTrackIds;
            mainHandler.post(() -> {
                RemoteMediaClient client = session.getRemoteMediaClient();
                if (client == null) return;
                attachRemoteMediaListener(session);
                activeTitle = req.title;
                activeUrl = req.url;
                activeState = "buffering";
                activeError = "";
                activePosition = req.position;
                emitState();
                MediaLoadOptions opts = new MediaLoadOptions.Builder()
                    .setAutoplay(true)
                    .setPlayPosition((long) (Math.max(0, req.position) * 1000L))
                    .setActiveTrackIds(finalActiveTrackIds)
                    .build();
                client.load(mediaInfo, opts);
            });
        });
    }

    private String resolveCastUrl(PendingLoad req, boolean forceProxy) {
        LanCastProxy.UnwrappedUrl unwrapped = lanProxy.unwrap(req.url, req.referer, req.origin, req.noRef);
        boolean needsHeaders = !unwrapped.noRef && (
            (unwrapped.referer != null && !unwrapped.referer.isEmpty())
            || (unwrapped.origin != null && !unwrapped.origin.isEmpty())
        );
        boolean shouldProxy = forceProxy || needsHeaders;
        if (shouldProxy && lanProxy.start()) {
            return lanProxy.wrapUrl(unwrapped.url, unwrapped.noRef, unwrapped.referer, unwrapped.origin);
        }
        return unwrapped.url;
    }

    @PluginMethod
    public void play(PluginCall call) {
        if ("dlna".equals(activeProtocol)) {
            bgPool.execute(() -> {
                try { dlna.play(); activeState = "playing"; emitState(); } catch (Exception ignored) {}
                call.resolve();
            });
            return;
        }
        mainHandler.post(() -> {
            CastSession s = currentCastSession();
            if (s != null && s.getRemoteMediaClient() != null) s.getRemoteMediaClient().play();
            call.resolve();
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        if ("dlna".equals(activeProtocol)) {
            bgPool.execute(() -> {
                try { dlna.pause(); activeState = "paused"; emitState(); } catch (Exception ignored) {}
                call.resolve();
            });
            return;
        }
        mainHandler.post(() -> {
            CastSession s = currentCastSession();
            if (s != null && s.getRemoteMediaClient() != null) s.getRemoteMediaClient().pause();
            call.resolve();
        });
    }

    @PluginMethod
    public void seek(PluginCall call) {
        final double pos = call.getDouble("position", 0.0);
        if ("dlna".equals(activeProtocol)) {
            bgPool.execute(() -> {
                try { dlna.seek(pos); activePosition = pos; emitState(); } catch (Exception ignored) {}
                call.resolve();
            });
            return;
        }
        mainHandler.post(() -> {
            CastSession s = currentCastSession();
            if (s != null && s.getRemoteMediaClient() != null) {
                s.getRemoteMediaClient().seek((long) (Math.max(0, pos) * 1000L));
            }
            activePosition = Math.max(0, pos);
            emitState();
            call.resolve();
        });
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        final double vol = Math.max(0.0, Math.min(1.0, call.getDouble("volume", 1.0)));
        activeVolume = vol;
        if ("dlna".equals(activeProtocol)) {
            bgPool.execute(() -> {
                try { dlna.setVolume((int) Math.round(vol * 100)); emitState(); } catch (Exception ignored) {}
                call.resolve();
            });
            return;
        }
        mainHandler.post(() -> {
            try {
                CastSession s = currentCastSession();
                if (s != null) s.setVolume(vol);
            } catch (Exception ignored) {}
            emitState();
            call.resolve();
        });
    }

    @PluginMethod
    public void setMuted(PluginCall call) {
        final boolean muted = Boolean.TRUE.equals(call.getBoolean("muted", false));
        activeMuted = muted;
        mainHandler.post(() -> {
            try {
                CastSession s = currentCastSession();
                if (s != null) s.setMute(muted);
            } catch (Exception ignored) {}
            emitState();
            call.resolve();
        });
    }

    @PluginMethod
    public void setActiveSubtitle(PluginCall call) {
        final int trackIndex = call.getInt("index", -1); // -1 = off, 0..N maps to trackId 1..N+1
        mainHandler.post(() -> {
            CastSession s = currentCastSession();
            if (s != null && s.getRemoteMediaClient() != null) {
                long[] ids = trackIndex >= 0 ? new long[] { trackIndex + 1L } : new long[0];
                s.getRemoteMediaClient().setActiveMediaTracks(ids);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopInternal(false);
        call.resolve(buildStateObject());
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        final double lastPos = activePosition;
        stopInternal(true);
        JSObject ret = buildStateObject();
        ret.put("lastPosition", lastPos);
        call.resolve(ret);
    }

    @PluginMethod
    public void openExternalUrl(PluginCall call) {
        final String url = call.getString("url", "");
        if (url == null || !(url.startsWith("http://") || url.startsWith("https://"))) {
            call.reject("Invalid URL");
            return;
        }
        mainHandler.post(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
                call.resolve();
            } catch (Exception e) {
                call.reject("Could not open link");
            }
        });
    }

    @PluginMethod
    public void openSystemCastSettings(PluginCall call) {
        mainHandler.post(() -> {
            String[] actions = new String[] {
                Settings.ACTION_CAST_SETTINGS,
                "android.settings.WIFI_DISPLAY_SETTINGS",
                Settings.ACTION_DISPLAY_SETTINGS,
                Settings.ACTION_SETTINGS
            };
            for (String action : actions) {
                try {
                    Intent intent = new Intent(action);
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(intent);
                    call.resolve();
                    return;
                } catch (Exception ignored) {}
            }
            call.reject("Could not open system Cast settings");
        });
    }

    private void stopInternal(boolean endSession) {
        stopPolling();
        if ("dlna".equals(activeProtocol)) {
            bgPool.execute(() -> dlna.stop());
            if (endSession) dlna.setActiveDevice(null);
        } else if ("chromecast".equals(activeProtocol)) {
            mainHandler.post(() -> {
                try {
                    CastSession s = currentCastSession();
                    if (s != null && s.getRemoteMediaClient() != null) {
                        s.getRemoteMediaClient().stop();
                    }
                    if (endSession && castContext != null) {
                        SessionManager sm = castContext.getSessionManager();
                        sm.endCurrentSession(true);
                    }
                } catch (Throwable ignored) {}
            });
        }
        if (endSession) {
            activeProtocol = "none";
            activeDeviceName = "";
            activeState = "idle";
            activeError = "";
            pendingLoad = null;
            if (lanProxy != null) lanProxy.stop();
        }
        emitState();
    }

    private void syncFromChromecast(CastSession session) {
        if (session == null) return;
        RemoteMediaClient client = session.getRemoteMediaClient();
        if (client == null) return;
        MediaStatus ms = client.getMediaStatus();
        if (ms != null) {
            int pState = ms.getPlayerState();
            if (pState == MediaStatus.PLAYER_STATE_PLAYING) activeState = "playing";
            else if (pState == MediaStatus.PLAYER_STATE_PAUSED) activeState = "paused";
            else if (pState == MediaStatus.PLAYER_STATE_BUFFERING || pState == MediaStatus.PLAYER_STATE_LOADING) activeState = "buffering";
            else if (pState == MediaStatus.PLAYER_STATE_IDLE) {
                activeState = ms.getIdleReason() == MediaStatus.IDLE_REASON_FINISHED ? "ended" : "idle";
            }
        }
        long posMs = client.getApproximateStreamPosition();
        long durMs = client.getStreamDuration();
        if (posMs >= 0) activePosition = posMs / 1000.0;
        if (durMs > 0) activeDuration = durMs / 1000.0;
        try {
            activeVolume = session.getVolume();
            activeMuted = session.isMute();
        } catch (Exception ignored) {}
    }

    private final Runnable pollRunnable = new Runnable() {
        @Override
        public void run() {
            if (!pollingRunning) return;
            if ("chromecast".equals(activeProtocol)) {
                CastSession s = currentCastSession();
                if (s != null && s.isConnected()) {
                    syncFromChromecast(s);
                    emitState();
                } else {
                    stopPolling();
                    return;
                }
            } else if ("dlna".equals(activeProtocol)) {
                bgPool.execute(() -> {
                    DlnaController.Status st = dlna.queryStatus();
                    activeState = st.state;
                    if (st.position >= 0) activePosition = st.position;
                    if (st.duration > 0) activeDuration = st.duration;
                    emitState();
                });
            } else {
                stopPolling();
                return;
            }
            mainHandler.postDelayed(this, 1000L);
        }
    };

    private void startPolling() {
        if (pollingRunning) return;
        pollingRunning = true;
        mainHandler.postDelayed(pollRunnable, 1000L);
    }

    private void stopPolling() {
        pollingRunning = false;
        mainHandler.removeCallbacks(pollRunnable);
    }

    private PendingLoad parseLoad(PluginCall call) {
        String url = call.getString("url", "");
        String title = call.getString("title", "");
        String subtitle = call.getString("subtitle", "");
        String poster = call.getString("poster", "");
        String mimeType = call.getString("mimeType", "");
        double position = call.getDouble("position", 0.0);
        String referer = call.getString("referer", "");
        String origin = call.getString("origin", "");
        boolean noRef = Boolean.TRUE.equals(call.getBoolean("noRef", false));
        boolean forceProxy = Boolean.TRUE.equals(call.getBoolean("forceProxy", false));
        List<SubItem> subs = new ArrayList<>();
        try {
            JSArray arr = call.getArray("subtitles");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.getJSONObject(i);
                    String su = o.optString("url", "");
                    if (!su.isEmpty()) {
                        subs.add(new SubItem(su, o.optString("label", "Sub"), o.optString("lang", "en")));
                    }
                }
            }
        } catch (Exception ignored) {}
        return new PendingLoad(url, title, subtitle, poster, mimeType, position, referer, origin, noRef, forceProxy, subs);
    }

    private JSObject buildStateObject() {
        JSObject o = new JSObject();
        boolean connected = !"none".equals(activeProtocol) && !activeDeviceName.isEmpty();
        o.put("available", true);
        o.put("castAvailable", castContext != null);
        o.put("connected", connected);
        o.put("protocol", activeProtocol);
        o.put("deviceName", activeDeviceName);
        o.put("state", activeState);
        o.put("title", activeTitle);
        o.put("url", activeUrl);
        o.put("error", activeError);
        o.put("position", activePosition);
        o.put("duration", activeDuration);
        o.put("volume", activeVolume);
        o.put("muted", activeMuted);
        o.put("isWifi", lanProxy != null && lanProxy.isOnWifiOrLan());
        o.put("lanIp", lanProxy != null ? lanProxy.getLanIp() : "");
        return o;
    }

    private JSArray buildDevicesArray(List<DlnaController.Device> dlnaList) {
        JSArray arr = new JSArray();
        for (Map.Entry<String, MediaRouter.RouteInfo> e : castRoutes.entrySet()) {
            MediaRouter.RouteInfo r = e.getValue();
            JSObject d = new JSObject();
            d.put("id", e.getKey());
            d.put("name", r.getName());
            d.put("subtitle", r.getDescription() != null ? r.getDescription() : "Chromecast / Google TV");
            d.put("protocol", "chromecast");
            d.put("selected", r.isSelected());
            arr.put(d);
        }
        if (dlnaList != null) {
            for (DlnaController.Device dl : dlnaList) {
                JSObject d = new JSObject();
                d.put("id", dl.id);
                d.put("name", dl.name);
                d.put("subtitle", dl.manufacturer != null && !dl.manufacturer.isEmpty() ? dl.manufacturer + " · DLNA" : "Smart TV · DLNA");
                d.put("protocol", "dlna");
                d.put("selected", dlna.getActiveDevice() != null && dl.id.equals(dlna.getActiveDevice().id));
                arr.put(d);
            }
        }
        return arr;
    }

    private void emitState() {
        notifyListeners("castState", buildStateObject());
    }

    private void emitDevices() {
        JSObject ret = new JSObject();
        ret.put("devices", buildDevicesArray(null));
        ret.put("isWifi", lanProxy != null && lanProxy.isOnWifiOrLan());
        ret.put("castAvailable", castContext != null);
        notifyListeners("castDevices", ret);
    }

    @Override
    protected void handleOnDestroy() {
        stopPolling();
        if (mediaRouter != null && routerCallbackAdded) {
            try { mediaRouter.removeCallback(routerCallback); } catch (Exception ignored) {}
            routerCallbackAdded = false;
        }
        if (castContext != null && sessionListenerAdded) {
            try { castContext.getSessionManager().removeSessionManagerListener(sessionListener, CastSession.class); } catch (Exception ignored) {}
            sessionListenerAdded = false;
        }
        if (lanProxy != null) lanProxy.stop();
        bgPool.shutdownNow();
        super.handleOnDestroy();
    }
}

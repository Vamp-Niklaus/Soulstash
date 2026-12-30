package app.soul.soulstash;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.FrameLayout;

import androidx.annotation.NonNull;
import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.ColorInfo;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.Tracks;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.CaptionStyleCompat;
import androidx.media3.ui.PlayerView;
import androidx.media3.ui.SubtitleView;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.Locale;

/**
 * Native Android Media3 ExoPlayer surface rendered BEHIND the transparent Capacitor WebView.
 * Used strictly for /torrent? streams so the existing React Kartoons UI floats over real
 * hardware-accelerated MKV/MP4 playback with native multi-audio & subtitle track switching.
 */
@OptIn(markerClass = UnstableApi.class)
@CapacitorPlugin(name = "ExoPlayer")
public class ExoPlayerPlugin extends Plugin {
    private static final String TAG = "ExoPlayerPlugin";
    private static final int MAX_RETRIES = 3;
    private static final long[] RETRY_DELAYS_MS = new long[]{1000L, 2000L, 4000L};
    private static final long TICK_MS = 250L;

    private final Handler main = new Handler(Looper.getMainLooper());
    private FrameLayout hostContainer;
    private PlayerView playerView;
    private ExoPlayer player;
    private DefaultTrackSelector trackSelector;

    private volatile int activeSessionId = 0;
    private String currentUrl = "";
    private boolean isActive = false;
    private boolean wasPlayingBeforePause = false;
    private int retryCount = 0;
    private long lastErrorPosMs = 0L;
    private JSObject lastTracksPayload = new JSObject();
    private ConnectivityManager.NetworkCallback networkCallback;

    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            if (!isActive || player == null) return;
            emitState();
            main.postDelayed(this, TICK_MS);
        }
    };

    private final Runnable retryRunnable = new Runnable() {
        @Override
        public void run() {
            if (!isActive || player == null || currentUrl.isEmpty()) return;
            Log.i(TAG, "Retrying playback session=" + activeSessionId + " attempt=" + retryCount + " pos=" + lastErrorPosMs);
            try {
                player.prepare();
                if (lastErrorPosMs > 0) player.seekTo(lastErrorPosMs);
                player.setPlayWhenReady(true);
            } catch (Throwable t) {
                emitError(activeSessionId, "retry_failed", t.getMessage(), false, true);
            }
        }
    };

    @Override
    public void load() {
        MainActivity act = (MainActivity) getActivity();
        if (act != null) {
            act.setExoPlayerPlugin(this);
        }
        registerNetworkCallback();
    }

    private void registerNetworkCallback() {
        try {
            Context ctx = getContext();
            if (ctx == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
            ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(@NonNull Network network) {
                    main.post(() -> {
                        if (!isActive || player == null || currentUrl.isEmpty()) return;
                        if (player.getPlaybackState() == Player.STATE_IDLE && player.getPlayerError() != null && retryCount < MAX_RETRIES) {
                            retryCount++;
                            player.prepare();
                            if (lastErrorPosMs > 0) player.seekTo(lastErrorPosMs);
                            emitRetry(activeSessionId, retryCount, MAX_RETRIES, "Network reconnected");
                        }
                    });
                }
            };
            cm.registerDefaultNetworkCallback(networkCallback);
        } catch (Throwable t) {
            Log.w(TAG, "NetworkCallback skipped: " + t.getMessage());
        }
    }

    private void unregisterNetworkCallback() {
        try {
            if (networkCallback == null) return;
            Context ctx = getContext();
            if (ctx == null) return;
            ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) cm.unregisterNetworkCallback(networkCallback);
        } catch (Throwable ignored) {
        } finally {
            networkCallback = null;
        }
    }

    private void ensureViewsAndPlayer() {
        Activity act = getActivity();
        WebView wv = bridge != null ? bridge.getWebView() : null;
        if (act == null || wv == null) return;

        if (hostContainer == null) {
            ViewGroup parent = (ViewGroup) wv.getParent();
            if (parent == null) return;

            hostContainer = new FrameLayout(act);
            hostContainer.setBackgroundColor(Color.BLACK);
            hostContainer.setVisibility(View.GONE);

            playerView = new PlayerView(act);
            playerView.setUseController(false);
            playerView.setBackgroundColor(Color.BLACK);
            playerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
            playerView.setKeepContentOnPlayerReset(false);

            SubtitleView subView = playerView.getSubtitleView();
            if (subView != null) {
                subView.setBottomPaddingFraction(0.11f);
                subView.setStyle(new CaptionStyleCompat(
                    Color.WHITE,
                    Color.argb(150, 0, 0, 0),
                    Color.TRANSPARENT,
                    CaptionStyleCompat.EDGE_TYPE_OUTLINE,
                    Color.BLACK,
                    null
                ));
            }

            FrameLayout.LayoutParams pvLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.CENTER
            );
            hostContainer.addView(playerView, pvLp);

            ViewGroup.LayoutParams hostLp = new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            );
            parent.addView(hostContainer, 0, hostLp);
        }

        if (player == null) {
            DefaultRenderersFactory renderersFactory = new DefaultRenderersFactory(act)
                .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER)
                .setEnableDecoderFallback(true);

            trackSelector = new DefaultTrackSelector(act);
            trackSelector.setParameters(
                trackSelector.buildUponParameters()
                    .setPreferredTextLanguage(null)
            );

            DefaultLoadControl loadControl = new DefaultLoadControl.Builder()
                .setBufferDurationsMs(15000, 45000, 1500, 3000)
                .setPrioritizeTimeOverSizeThresholds(true)
                .build();

            DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
                .setConnectTimeoutMs(15_000)
                .setReadTimeoutMs(45_000)
                .setAllowCrossProtocolRedirects(true)
                .setUserAgent("Soulstash-Media3/1.0");

            player = new ExoPlayer.Builder(act, renderersFactory)
                .setTrackSelector(trackSelector)
                .setLoadControl(loadControl)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(httpFactory))
                .build();

            player.addListener(new Player.Listener() {
                @Override
                public void onPlaybackStateChanged(int playbackState) {
                    if (!isActive) return;
                    if (playbackState == Player.STATE_READY) {
                        retryCount = 0;
                    }
                    emitState();
                }

                @Override
                public void onIsPlayingChanged(boolean isPlaying) {
                    if (!isActive) return;
                    emitState();
                }

                @Override
                public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
                    if (!isActive) return;
                    emitState();
                }

                @Override
                public void onTracksChanged(@NonNull Tracks tracks) {
                    if (!isActive) return;
                    JSObject payload = buildTracksPayload(tracks);
                    lastTracksPayload = payload;
                    notifyListeners("exoTracks", payload);
                    Log.i(TAG, "onTracksChanged session=" + activeSessionId + " payload=" + payload.toString());
                }

                @Override
                public void onPlayerError(@NonNull PlaybackException error) {
                    if (!isActive) return;
                    int sid = activeSessionId;
                    int code = error.errorCode;
                    String codeName = error.getErrorCodeName();
                    lastErrorPosMs = player != null ? Math.max(0L, player.getCurrentPosition()) : 0L;
                    boolean isFormatErr = code == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED
                        || code == PlaybackException.ERROR_CODE_DECODING_FAILED
                        || code == PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED
                        || code == PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES
                        || code == PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED
                        || code == PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED;

                    // Do NOT retry cancelled/stopped local proxy streams (HTTP 410 / 404)!
                    int httpCode = 0;
                    Throwable cause = error.getCause();
                    if (cause instanceof androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) {
                        httpCode = ((androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) cause).responseCode;
                    }
                    boolean isCancelledHttp = (httpCode == 410 || httpCode == 404);

                    Log.e(TAG, "onPlayerError session=" + sid + " code=" + codeName + " http=" + httpCode + " msg=" + error.getMessage() + " isFormatErr=" + isFormatErr);

                    if (!isFormatErr && !isCancelledHttp && retryCount < MAX_RETRIES) {
                        retryCount++;
                        long delay = RETRY_DELAYS_MS[Math.min(retryCount - 1, RETRY_DELAYS_MS.length - 1)];
                        emitRetry(sid, retryCount, MAX_RETRIES, codeName);
                        main.removeCallbacks(retryRunnable);
                        main.postDelayed(retryRunnable, delay);
                        return;
                    }
                    if (isCancelledHttp) {
                        Log.i(TAG, "Stopping retries for cancelled stream session=" + sid + " http=" + httpCode);
                        return;
                    }
                    String friendly = isFormatErr
                        ? "Unsupported format/codec on this device (" + codeName + ") — try another torrent or Open in VLC"
                        : "Playback error (" + codeName + "): " + (error.getMessage() != null ? error.getMessage() : "stream failed");
                    emitError(sid, isFormatErr ? "unsupported_format" : "playback_error", friendly, isFormatErr, true);
                    emitState();
                }
            });

            playerView.setPlayer(player);
        }
    }

    private void setWebViewTransparent(boolean transparent) {
        WebView wv = bridge != null ? bridge.getWebView() : null;
        if (wv == null) return;
        if (transparent) {
            wv.setBackgroundColor(Color.TRANSPARENT);
            wv.setLayerType(View.LAYER_TYPE_NONE, null);
        } else {
            wv.setBackgroundColor(Color.parseColor("#090A0C"));
        }
    }

    private JSObject buildTracksPayload(Tracks tracks) {
        JSObject out = new JSObject();
        out.put("sessionId", activeSessionId);

        JSArray audioArr = new JSArray();
        JSArray textArr = new JSArray();
        JSArray warnings = new JSArray();
        JSObject videoInfo = new JSObject();
        boolean anyVideoSupported = false;
        int videoTrackCount = 0;
        boolean selectedAudioUnsupported = false;
        String selectedAudioMime = "";

        int groupIdx = 0;
        for (Tracks.Group group : tracks.getGroups()) {
            int type = group.getType();
            for (int i = 0; i < group.length; i++) {
                Format f = group.getTrackFormat(i);
                boolean supported = group.isTrackSupported(i);
                boolean selected = group.isTrackSelected(i);

                if (type == C.TRACK_TYPE_VIDEO) {
                    videoTrackCount++;
                    if (supported) anyVideoSupported = true;
                    if (selected || videoTrackCount == 1) {
                        ColorInfo ci = f.colorInfo;
                        int transfer = ci != null ? ci.colorTransfer : Format.NO_VALUE;
                        int space = ci != null ? ci.colorSpace : Format.NO_VALUE;
                        boolean isHdr = transfer == C.COLOR_TRANSFER_ST2084 || transfer == C.COLOR_TRANSFER_HLG;
                        String mime = f.sampleMimeType != null ? f.sampleMimeType : "";
                        String codecs = f.codecs != null ? f.codecs : "";
                        boolean isDv = mime.toLowerCase(Locale.ROOT).contains("dolby-vision")
                            || codecs.toLowerCase(Locale.ROOT).startsWith("dvhe")
                            || codecs.toLowerCase(Locale.ROOT).startsWith("dvh1");
                        boolean isHevc10 = (mime.toLowerCase(Locale.ROOT).contains("hevc") || codecs.toLowerCase(Locale.ROOT).startsWith("hev1") || codecs.toLowerCase(Locale.ROOT).startsWith("hvc1"))
                            && (codecs.contains(".2.") || isHdr || isDv);

                        videoInfo.put("width", f.width > 0 ? f.width : 0);
                        videoInfo.put("height", f.height > 0 ? f.height : 0);
                        videoInfo.put("mimeType", mime);
                        videoInfo.put("codecs", codecs);
                        videoInfo.put("colorTransfer", transfer);
                        videoInfo.put("colorSpace", space);
                        videoInfo.put("isHdr", isHdr);
                        videoInfo.put("isDolbyVision", isDv);
                        videoInfo.put("isHevc10", isHevc10);
                        videoInfo.put("supported", supported);
                        videoInfo.put("hasDeviceDvDecoder", hasCodecForMime("video/dolby-vision"));
                        videoInfo.put("hasDeviceHevcDecoder", hasCodecForMime("video/hevc"));
                    }
                } else if (type == C.TRACK_TYPE_AUDIO) {
                    JSObject obj = new JSObject();
                    obj.put("groupIndex", groupIdx);
                    obj.put("trackIndex", i);
                    obj.put("language", f.language != null ? f.language : "und");
                    obj.put("label", buildAudioLabel(f, audioArr.length()));
                    obj.put("mimeType", f.sampleMimeType != null ? f.sampleMimeType : "");
                    obj.put("codecs", f.codecs != null ? f.codecs : "");
                    obj.put("channels", f.channelCount > 0 ? f.channelCount : 0);
                    obj.put("bitrate", f.bitrate > 0 ? f.bitrate : 0);
                    obj.put("supported", supported);
                    obj.put("selected", selected);
                    audioArr.put(obj);

                    if (selected && !supported) {
                        selectedAudioUnsupported = true;
                        selectedAudioMime = f.sampleMimeType != null ? f.sampleMimeType : (f.codecs != null ? f.codecs : "audio");
                    }
                } else if (type == C.TRACK_TYPE_TEXT) {
                    JSObject obj = new JSObject();
                    obj.put("groupIndex", groupIdx);
                    obj.put("trackIndex", i);
                    obj.put("language", f.language != null ? f.language : "und");
                    obj.put("label", f.label != null && !f.label.isEmpty() ? f.label : langDisplayName(f.language, "Subtitle " + (textArr.length() + 1)));
                    obj.put("mimeType", f.sampleMimeType != null ? f.sampleMimeType : "");
                    obj.put("supported", supported);
                    obj.put("selected", selected);
                    textArr.put(obj);
                }
            }
            groupIdx++;
        }

        // Detect Jellyfin FFmpeg audio decoder (software AC3/EAC3/DTS/TrueHD/Opus/FLAC support)
        boolean hasFfmpegAudio = false;
        try {
            Class<?> cls = Class.forName("androidx.media3.decoder.ffmpeg.FfmpegLibrary");
            Object avail = cls.getMethod("isAvailable").invoke(null);
            hasFfmpegAudio = Boolean.TRUE.equals(avail);
        } catch (Throwable t) {
            Log.w(TAG, "FfmpegLibrary check failed: " + t.getMessage());
        }

        if (videoTrackCount > 0 && !anyVideoSupported) {
            String desc = videoInfo.optBoolean("isDolbyVision", false) ? "Dolby Vision"
                : videoInfo.optBoolean("isHevc10", false) ? "10-bit HEVC"
                : videoInfo.optString("mimeType", "video codec");
            warnings.put("VIDEO_UNSUPPORTED:" + desc);
        }
        if (audioArr.length() > 0 && selectedAudioUnsupported && !hasFfmpegAudio) {
            warnings.put("Audio codec unsupported on this device (" + friendlyAudioMime(selectedAudioMime) + ")");
        } else if (audioArr.length() > 0 && !hasFfmpegAudio) {
            boolean anyAudioOk = false;
            for (int k = 0; k < audioArr.length(); k++) {
                try {
                    if (audioArr.getJSONObject(k).optBoolean("supported", false)) anyAudioOk = true;
                } catch (Exception ignored) {}
            }
            if (!anyAudioOk) {
                warnings.put("No supported audio track on this device (AC3/EAC3/DTS)");
            }
        }

        boolean ac3Ok = hasFfmpegAudio || hasCodecForMime("audio/ac3");
        boolean eac3Ok = hasFfmpegAudio || hasCodecForMime("audio/eac3");
        out.put("engine", "exoplayer");
        out.put("video", videoInfo);
        out.put("audioTracks", audioArr);
        out.put("subtitleTracks", textArr);
        out.put("warnings", warnings);
        out.put("ffmpegAudioAvailable", hasFfmpegAudio);
        out.put("deviceAc3Supported", ac3Ok);
        out.put("deviceEac3Supported", eac3Ok);
        Log.i(TAG, "tracks session=" + activeSessionId
            + " engine=exoplayer ffmpeg=" + hasFfmpegAudio
            + " ac3=" + ac3Ok + " eac3=" + eac3Ok
            + " audio=" + audioArr.length()
            + " subs=" + textArr.length()
            + " warnings=" + warnings.length());
        return out;
    }

    private static boolean hasCodecForMime(String mime) {
        if (mime == null || mime.isEmpty()) return false;
        try {
            MediaCodecList list = new MediaCodecList(MediaCodecList.ALL_CODECS);
            for (MediaCodecInfo info : list.getCodecInfos()) {
                if (info.isEncoder()) continue;
                for (String t : info.getSupportedTypes()) {
                    if (mime.equalsIgnoreCase(t)) return true;
                }
            }
        } catch (Throwable ignored) {}
        return false;
    }

    private static String friendlyAudioMime(String mime) {
        if (mime == null) return "unknown";
        String l = mime.toLowerCase(Locale.ROOT);
        if (l.contains("eac3-joc")) return "EAC3 Atmos";
        if (l.contains("eac3")) return "EAC3";
        if (l.contains("ac3")) return "AC3";
        if (l.contains("dts")) return "DTS";
        if (l.contains("true-hd") || l.contains("truehd")) return "TrueHD";
        if (l.contains("mp4a")) return "AAC";
        if (l.contains("opus")) return "Opus";
        if (l.contains("flac")) return "FLAC";
        return mime;
    }

    private static String langDisplayName(String code, String fallback) {
        if (code == null || code.isEmpty() || "und".equalsIgnoreCase(code)) return fallback;
        try {
            Locale loc = Locale.forLanguageTag(code);
            String name = loc.getDisplayLanguage(Locale.ENGLISH);
            if (name != null && !name.isEmpty() && !name.equalsIgnoreCase(code)) return name;
        } catch (Exception ignored) {}
        return code.toUpperCase(Locale.ROOT);
    }

    private static String buildAudioLabel(Format f, int idx) {
        if (f.label != null && !f.label.isEmpty() && !f.label.equalsIgnoreCase("und")) {
            return f.label;
        }
        return langDisplayName(f.language, "Track " + (idx + 1));
    }

    private void emitState() {
        if (player == null) return;
        int st = player.getPlaybackState();
        String stateStr = st == Player.STATE_BUFFERING ? "buffering"
            : st == Player.STATE_READY ? "ready"
            : st == Player.STATE_ENDED ? "ended"
            : "idle";
        JSObject obj = new JSObject();
        obj.put("sessionId", activeSessionId);
        obj.put("engine", "exoplayer");
        obj.put("state", stateStr);
        obj.put("playing", player.isPlaying());
        obj.put("playWhenReady", player.getPlayWhenReady());
        obj.put("position", Math.max(0L, player.getCurrentPosition()) / 1000.0);
        long dur = player.getDuration();
        obj.put("duration", (dur != C.TIME_UNSET && dur > 0) ? (dur / 1000.0) : 0.0);
        obj.put("buffered", Math.max(0L, player.getBufferedPosition()) / 1000.0);
        obj.put("volume", player.getVolume());
        obj.put("videoWidth", player.getVideoSize().width);
        obj.put("videoHeight", player.getVideoSize().height);
        notifyListeners("exoState", obj);
    }

    private void emitError(int sid, String stage, String msg, boolean isFormatError, boolean retriesExhausted) {
        JSObject obj = new JSObject();
        obj.put("sessionId", sid);
        obj.put("engine", "exoplayer");
        obj.put("stage", stage);
        obj.put("message", msg == null ? "Playback failed" : msg);
        obj.put("isFormatError", isFormatError);
        obj.put("retriesExhausted", retriesExhausted);
        notifyListeners("exoError", obj);
    }

    private void emitRetry(int sid, int attempt, int max, String reason) {
        JSObject obj = new JSObject();
        obj.put("sessionId", sid);
        obj.put("attempt", attempt);
        obj.put("max", max);
        obj.put("reason", reason == null ? "" : reason);
        notifyListeners("exoRetry", obj);
    }

    @PluginMethod
    public void load(PluginCall call) {
        final String url = call.getString("url", "");
        final double startAtSec = call.getDouble("startAtSec", 0.0);
        final int sessionId = call.getInt("sessionId", activeSessionId + 1);
        final String aspect = call.getString("aspect", "contain");
        if (url == null || url.isEmpty()) {
            call.reject("Missing URL");
            return;
        }
        main.post(() -> {
            try {
                main.removeCallbacks(retryRunnable);
                main.removeCallbacks(ticker);
                ensureViewsAndPlayer();
                if (player == null || hostContainer == null) {
                    call.reject("ExoPlayer unavailable");
                    return;
                }
                activeSessionId = sessionId;
                currentUrl = url;
                retryCount = 0;
                lastErrorPosMs = 0L;
                lastTracksPayload = new JSObject();
                isActive = true;

                // Stop any previous media immediately before switching
                player.stop();
                player.clearMediaItems();
                if (trackSelector != null) {
                    trackSelector.setParameters(trackSelector.buildUponParameters().clearOverrides());
                }

                applyAspectMode(aspect);
                setWebViewTransparent(true);
                hostContainer.setVisibility(View.VISIBLE);

                MediaItem item = MediaItem.fromUri(Uri.parse(url));
                player.setMediaItem(item);
                if (startAtSec >= 1.0) {
                    player.seekTo((long) (startAtSec * 1000.0));
                }
                player.setPlayWhenReady(true);
                player.prepare();
                main.post(ticker);

                Log.i(TAG, "load session=" + sessionId + " startAt=" + startAtSec + " url=" + url);
                call.resolve(new JSObject().put("ok", true).put("sessionId", sessionId));
            } catch (Throwable t) {
                Log.e(TAG, "load failed", t);
                call.reject(t.getMessage() != null ? t.getMessage() : "ExoPlayer load failed");
            }
        });
    }

    @PluginMethod
    public void play(PluginCall call) {
        main.post(() -> {
            if (player != null && isActive) {
                if (player.getPlaybackState() == Player.STATE_ENDED) player.seekTo(0);
                player.setPlayWhenReady(true);
                emitState();
            }
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        main.post(() -> {
            if (player != null && isActive) {
                player.setPlayWhenReady(false);
                emitState();
            }
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        final double sec = call.getDouble("sec", 0.0);
        main.post(() -> {
            if (player != null && isActive) {
                player.seekTo(Math.max(0L, (long) (sec * 1000.0)));
                emitState();
            }
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        final double vol = call.getDouble("volume", 1.0);
        final boolean muted = call.getBoolean("muted", false);
        main.post(() -> {
            if (player != null) {
                player.setVolume(muted ? 0f : (float) Math.max(0.0, Math.min(1.0, vol)));
            }
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void setSpeed(PluginCall call) {
        final double rate = call.getDouble("rate", 1.0);
        main.post(() -> {
            if (player != null) {
                player.setPlaybackParameters(new PlaybackParameters((float) Math.max(0.25, Math.min(3.0, rate))));
            }
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void setAspect(PluginCall call) {
        final String mode = call.getString("mode", "contain");
        main.post(() -> {
            applyAspectMode(mode);
            call.resolve(new JSObject().put("ok", true));
        });
    }

    private void applyAspectMode(String mode) {
        if (playerView == null) return;
        if ("cover".equalsIgnoreCase(mode) || "zoom".equalsIgnoreCase(mode)) {
            playerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_ZOOM);
        } else if ("fill".equalsIgnoreCase(mode) || "stretch".equalsIgnoreCase(mode)) {
            playerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FILL);
        } else {
            playerView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
        }
    }

    @PluginMethod
    public void selectAudioTrack(PluginCall call) {
        final int groupIndex = call.getInt("groupIndex", -1);
        final int trackIndex = call.getInt("trackIndex", -1);
        main.post(() -> {
            if (player == null || trackSelector == null || !isActive) {
                call.reject("Player not active");
                return;
            }
            long keepPos = player.getCurrentPosition();
            Tracks tracks = player.getCurrentTracks();
            int idx = 0;
            for (Tracks.Group group : tracks.getGroups()) {
                if (idx == groupIndex && group.getType() == C.TRACK_TYPE_AUDIO && trackIndex >= 0 && trackIndex < group.length) {
                    TrackSelectionOverride ov = new TrackSelectionOverride(group.getMediaTrackGroup(), trackIndex);
                    trackSelector.setParameters(
                        trackSelector.buildUponParameters()
                            .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
                            .addOverride(ov)
                    );
                    if (keepPos > 0) player.seekTo(keepPos);
                    Log.i(TAG, "selectAudioTrack group=" + groupIndex + " track=" + trackIndex + " posMs=" + keepPos);
                    call.resolve(new JSObject().put("ok", true).put("supported", group.isTrackSupported(trackIndex)));
                    return;
                }
                idx++;
            }
            call.reject("Audio track not found");
        });
    }

    @PluginMethod
    public void selectSubtitleTrack(PluginCall call) {
        final int groupIndex = call.getInt("groupIndex", -1);
        final int trackIndex = call.getInt("trackIndex", -1);
        main.post(() -> {
            if (player == null || trackSelector == null || !isActive) {
                call.reject("Player not active");
                return;
            }
            if (groupIndex < 0 || trackIndex < 0) {
                trackSelector.setParameters(
                    trackSelector.buildUponParameters()
                        .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                        .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                );
                call.resolve(new JSObject().put("ok", true));
                return;
            }
            Tracks tracks = player.getCurrentTracks();
            int idx = 0;
            for (Tracks.Group group : tracks.getGroups()) {
                if (idx == groupIndex && group.getType() == C.TRACK_TYPE_TEXT && trackIndex < group.length) {
                    TrackSelectionOverride ov = new TrackSelectionOverride(group.getMediaTrackGroup(), trackIndex);
                    trackSelector.setParameters(
                        trackSelector.buildUponParameters()
                            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
                            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                            .addOverride(ov)
                    );
                    call.resolve(new JSObject().put("ok", true));
                    return;
                }
                idx++;
            }
            call.reject("Subtitle track not found");
        });
    }

    @PluginMethod
    public void getTracks(PluginCall call) {
        call.resolve(lastTracksPayload);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        main.post(() -> {
            stopInternal();
            call.resolve(new JSObject().put("ok", true));
        });
    }

    public void stopInternal() {
        activeSessionId++;
        isActive = false;
        currentUrl = "";
        retryCount = 0;
        wasPlayingBeforePause = false;
        main.removeCallbacks(ticker);
        main.removeCallbacks(retryRunnable);
        if (player != null) {
            try {
                player.stop();
                player.clearMediaItems();
            } catch (Throwable ignored) {}
        }
        if (hostContainer != null) {
            hostContainer.setVisibility(View.GONE);
        }
        setWebViewTransparent(false);
    }

    public void onHostPause() {
        main.post(() -> {
            if (!isActive || player == null) return;
            wasPlayingBeforePause = player.getPlayWhenReady();
            player.setPlayWhenReady(false);
            main.removeCallbacks(ticker);
        });
    }

    public void onHostResume() {
        main.post(() -> {
            if (!isActive || player == null) return;
            if (wasPlayingBeforePause) {
                player.setPlayWhenReady(true);
            }
            main.removeCallbacks(ticker);
            main.post(ticker);
        });
    }

    public void onHostDestroy() {
        unregisterNetworkCallback();
        main.post(() -> {
            stopInternal();
            if (player != null) {
                try { player.release(); } catch (Throwable ignored) {}
                player = null;
            }
        });
    }
}

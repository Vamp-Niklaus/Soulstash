package app.soul.soulstash;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.FrameLayout;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.videolan.libvlc.LibVLC;
import org.videolan.libvlc.Media;
import org.videolan.libvlc.MediaPlayer;
import org.videolan.libvlc.util.VLCVideoLayout;

import java.util.ArrayList;

/**
 * Stremio-style embedded LibVLC fallback player behind the transparent Capacitor WebView.
 * Decodes AC3/EAC3/DTS/TrueHD, Dolby Vision tone-map fallback, HEVC 10-bit, AVI/XviD/DivX,
 * and embedded MKV/ASS/SSA subtitles completely in-app with the exact same Kartoons UI.
 */
@CapacitorPlugin(name = "LibVlcPlayer")
public class LibVlcPlugin extends Plugin {
    private static final String TAG = "LibVlcPlugin";
    private static final long TICK_MS = 250L;

    private final Handler main = new Handler(Looper.getMainLooper());
    private FrameLayout hostContainer;
    private VLCVideoLayout videoLayout;
    private LibVLC libVLC;
    private MediaPlayer mediaPlayer;

    private volatile int activeSessionId = 0;
    private boolean isActive = false;
    private boolean isPausedIntent = false;
    private boolean wasPlayingBeforePause = false;
    private long pendingStartMs = 0L;
    private boolean startSeekApplied = false;
    private JSObject lastTracksPayload = new JSObject();
    private int lastW = 0;
    private int lastH = 0;

    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            if (!isActive || mediaPlayer == null) return;
            emitState();
            main.postDelayed(this, TICK_MS);
        }
    };

    @Override
    public void load() {
        MainActivity act = (MainActivity) getActivity();
        if (act != null) {
            act.setLibVlcPlugin(this);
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

            videoLayout = new VLCVideoLayout(act);
            videoLayout.setBackgroundColor(Color.BLACK);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.CENTER
            );
            hostContainer.addView(videoLayout, lp);

            parent.addView(hostContainer, 0, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            ));
        }

        if (libVLC == null) {
            ArrayList<String> args = new ArrayList<>();
            args.add("--no-drop-late-frames");
            args.add("--no-skip-frames");
            args.add("--network-caching=2500");
            args.add("--file-caching=1500");
            args.add("--aout=audiotrack");
            args.add("--avcodec-hw=any");
            args.add("--http-reconnect");
            libVLC = new LibVLC(act, args);
        }

        if (mediaPlayer == null) {
            mediaPlayer = new MediaPlayer(libVLC);
            mediaPlayer.setEventListener(event -> {
                if (!isActive) return;
                switch (event.type) {
                    case MediaPlayer.Event.Opening:
                    case MediaPlayer.Event.Buffering:
                        if (!isPausedIntent) emitState("buffering");
                        break;
                    case MediaPlayer.Event.Playing:
                        if (pendingStartMs > 0 && !startSeekApplied) {
                            startSeekApplied = true;
                            try { mediaPlayer.setTime(pendingStartMs); } catch (Throwable ignored) {}
                        }
                        refreshTracks();
                        emitState("ready");
                        break;
                    case MediaPlayer.Event.Paused:
                        emitState("ready");
                        break;
                    case MediaPlayer.Event.ESAdded:
                    case MediaPlayer.Event.ESSelected:
                    case MediaPlayer.Event.ESDeleted:
                        refreshTracks();
                        break;
                    case MediaPlayer.Event.EndReached:
                        emitState("ended");
                        break;
                    case MediaPlayer.Event.EncounteredError:
                        Log.e(TAG, "EncounteredError session=" + activeSessionId);
                        JSObject err = new JSObject();
                        err.put("sessionId", activeSessionId);
                        err.put("stage", "vlc_playback_error");
                        err.put("message", "LibVLC could not play this stream");
                        err.put("isFormatError", false);
                        notifyListeners("vlcError", err);
                        emitState("error");
                        break;
                    default:
                        break;
                }
            });
            mediaPlayer.setVideoScale(MediaPlayer.ScaleType.SURFACE_BEST_FIT);
        }
    }

    private void setWebViewTransparent(boolean transparent) {
        WebView wv = bridge != null ? bridge.getWebView() : null;
        if (wv == null) return;
        wv.setBackgroundColor(transparent ? Color.TRANSPARENT : Color.parseColor("#090A0C"));
    }

    private void refreshTracks() {
        if (mediaPlayer == null || !isActive) return;
        try {
            JSArray audioArr = new JSArray();
            JSArray subArr = new JSArray();
            MediaPlayer.TrackDescription[] aTracks = mediaPlayer.getAudioTracks();
            int curA = mediaPlayer.getAudioTrack();
            if (aTracks != null) {
                for (MediaPlayer.TrackDescription td : aTracks) {
                    if (td == null || td.id == -1) continue;
                    JSObject o = new JSObject();
                    o.put("groupIndex", 0);
                    o.put("trackIndex", td.id);
                    o.put("language", "");
                    o.put("label", (td.name != null && !td.name.isEmpty()) ? td.name : ("Track " + (audioArr.length() + 1)));
                    o.put("mimeType", "ffmpeg");
                    o.put("channels", 0);
                    o.put("supported", true);
                    o.put("selected", td.id == curA);
                    audioArr.put(o);
                }
            }
            MediaPlayer.TrackDescription[] sTracks = mediaPlayer.getSpuTracks();
            int curS = mediaPlayer.getSpuTrack();
            if (sTracks != null) {
                for (MediaPlayer.TrackDescription td : sTracks) {
                    if (td == null || td.id == -1) continue;
                    JSObject o = new JSObject();
                    o.put("groupIndex", 1);
                    o.put("trackIndex", td.id);
                    o.put("language", "");
                    o.put("label", (td.name != null && !td.name.isEmpty()) ? td.name : ("Subtitle " + (subArr.length() + 1)));
                    o.put("mimeType", "vlc");
                    o.put("supported", true);
                    o.put("selected", td.id == curS);
                    subArr.put(o);
                }
            }
            Media.VideoTrack vt = mediaPlayer.getCurrentVideoTrack();
            JSObject vInfo = new JSObject();
            if (vt != null) {
                lastW = vt.width;
                lastH = vt.height;
                vInfo.put("width", vt.width);
                vInfo.put("height", vt.height);
                vInfo.put("codec", vt.codec != null ? vt.codec : "");
                vInfo.put("supported", true);
            }
            JSObject out = new JSObject();
            out.put("sessionId", activeSessionId);
            out.put("engine", "libvlc");
            out.put("video", vInfo);
            out.put("audioTracks", audioArr);
            out.put("subtitleTracks", subArr);
            out.put("warnings", new JSArray());
            out.put("deviceAc3Supported", true);
            out.put("deviceEac3Supported", true);
            lastTracksPayload = out;
            Log.i(TAG, "tracks session=" + activeSessionId
                + " engine=libvlc audio=" + audioArr.length()
                + " subs=" + subArr.length()
                + " size=" + lastW + "x" + lastH);
            notifyListeners("vlcTracks", out);
        } catch (Throwable t) {
            Log.w(TAG, "refreshTracks err: " + t.getMessage());
        }
    }

    private void emitState() {
        if (mediaPlayer == null) return;
        boolean playing = false;
        try { playing = mediaPlayer.isPlaying(); } catch (Throwable ignored) {}
        String st = playing ? "ready" : (isPausedIntent ? "ready" : "buffering");
        emitState(st);
    }

    private void emitState(String stateStr) {
        if (mediaPlayer == null) return;
        try {
            long timeMs = Math.max(0L, mediaPlayer.getTime());
            long lenMs = Math.max(0L, mediaPlayer.getLength());
            boolean playing = mediaPlayer.isPlaying();
            JSObject obj = new JSObject();
            obj.put("sessionId", activeSessionId);
            obj.put("engine", "libvlc");
            obj.put("state", stateStr);
            obj.put("playing", playing);
            obj.put("playWhenReady", !isPausedIntent);
            obj.put("position", timeMs / 1000.0);
            obj.put("duration", lenMs / 1000.0);
            obj.put("buffered", lenMs > 0 ? Math.min(lenMs, timeMs + 15000L) / 1000.0 : 0.0);
            obj.put("volume", mediaPlayer.getVolume() / 100.0);
            obj.put("videoWidth", lastW);
            obj.put("videoHeight", lastH);
            notifyListeners("vlcState", obj);
        } catch (Throwable ignored) {}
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
                main.removeCallbacks(ticker);
                ensureViewsAndPlayer();
                if (mediaPlayer == null || videoLayout == null || hostContainer == null) {
                    call.reject("LibVLC unavailable");
                    return;
                }
                activeSessionId = sessionId;
                isActive = true;
                isPausedIntent = false;
                pendingStartMs = startAtSec >= 1.0 ? (long) (startAtSec * 1000.0) : 0L;
                startSeekApplied = false;
                lastW = 0;
                lastH = 0;
                lastTracksPayload = new JSObject();

                try { mediaPlayer.stop(); } catch (Throwable ignored) {}
                try { mediaPlayer.detachViews(); } catch (Throwable ignored) {}
                mediaPlayer.attachViews(videoLayout, null, true, false);
                applyAspect(aspect);

                Media media = new Media(libVLC, Uri.parse(url));
                media.setHWDecoderEnabled(true, false);
                media.addOption(":network-caching=2500");
                media.addOption(":http-reconnect");
                mediaPlayer.setMedia(media);
                media.release();

                setWebViewTransparent(true);
                hostContainer.setVisibility(View.VISIBLE);
                mediaPlayer.play();
                main.post(ticker);

                Log.i(TAG, "load session=" + sessionId + " startAt=" + startAtSec + " url=" + url);
                call.resolve(new JSObject().put("ok", true).put("sessionId", sessionId));
            } catch (Throwable t) {
                Log.e(TAG, "load failed", t);
                call.reject(t.getMessage() != null ? t.getMessage() : "LibVLC load failed");
            }
        });
    }

    @PluginMethod
    public void play(PluginCall call) {
        main.post(() -> {
            if (mediaPlayer != null && isActive) {
                isPausedIntent = false;
                try { mediaPlayer.play(); } catch (Throwable ignored) {}
                emitState("ready");
            }
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        main.post(() -> {
            if (mediaPlayer != null && isActive) {
                isPausedIntent = true;
                try { mediaPlayer.pause(); } catch (Throwable ignored) {}
                emitState("ready");
            }
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        final double sec = call.getDouble("sec", 0.0);
        main.post(() -> {
            if (mediaPlayer != null && isActive) {
                try { mediaPlayer.setTime(Math.max(0L, (long) (sec * 1000.0))); } catch (Throwable ignored) {}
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
            if (mediaPlayer != null) {
                int v = muted ? 0 : (int) Math.round(Math.max(0.0, Math.min(1.0, vol)) * 100.0);
                try { mediaPlayer.setVolume(v); } catch (Throwable ignored) {}
            }
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void setSpeed(PluginCall call) {
        final double rate = call.getDouble("rate", 1.0);
        main.post(() -> {
            if (mediaPlayer != null) {
                try { mediaPlayer.setRate((float) Math.max(0.25, Math.min(3.0, rate))); } catch (Throwable ignored) {}
            }
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void setAspect(PluginCall call) {
        final String mode = call.getString("mode", "contain");
        main.post(() -> {
            applyAspect(mode);
            call.resolve(new JSObject().put("ok", true));
        });
    }

    private void applyAspect(String mode) {
        if (mediaPlayer == null) return;
        if ("cover".equalsIgnoreCase(mode) || "zoom".equalsIgnoreCase(mode)) {
            mediaPlayer.setVideoScale(MediaPlayer.ScaleType.SURFACE_FILL);
        } else if ("fill".equalsIgnoreCase(mode) || "stretch".equalsIgnoreCase(mode)) {
            mediaPlayer.setVideoScale(MediaPlayer.ScaleType.SURFACE_FIT_SCREEN);
        } else {
            mediaPlayer.setVideoScale(MediaPlayer.ScaleType.SURFACE_BEST_FIT);
        }
    }

    @PluginMethod
    public void selectAudioTrack(PluginCall call) {
        final int trackId = call.getInt("trackIndex", -1);
        main.post(() -> {
            if (mediaPlayer != null && isActive && trackId >= 0) {
                long keepMs = Math.max(0L, mediaPlayer.getTime());
                try {
                    mediaPlayer.setAudioTrack(trackId);
                    if (keepMs > 0) mediaPlayer.setTime(keepMs);
                } catch (Throwable ignored) {}
                refreshTracks();
                call.resolve(new JSObject().put("ok", true).put("supported", true));
                return;
            }
            call.reject("Audio track unavailable");
        });
    }

    @PluginMethod
    public void selectSubtitleTrack(PluginCall call) {
        final int trackId = call.getInt("trackIndex", -1);
        main.post(() -> {
            if (mediaPlayer != null && isActive) {
                try { mediaPlayer.setSpuTrack(trackId); } catch (Throwable ignored) {}
                refreshTracks();
                call.resolve(new JSObject().put("ok", true));
                return;
            }
            call.reject("Subtitle track unavailable");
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
        isPausedIntent = false;
        wasPlayingBeforePause = false;
        main.removeCallbacks(ticker);
        if (mediaPlayer != null) {
            try { mediaPlayer.stop(); } catch (Throwable ignored) {}
            try { mediaPlayer.detachViews(); } catch (Throwable ignored) {}
        }
        if (hostContainer != null) {
            hostContainer.setVisibility(View.GONE);
        }
        setWebViewTransparent(false);
    }

    public void onHostPause() {
        main.post(() -> {
            if (!isActive || mediaPlayer == null) return;
            try { wasPlayingBeforePause = mediaPlayer.isPlaying(); } catch (Throwable ignored) {}
            isPausedIntent = true;
            try { mediaPlayer.pause(); } catch (Throwable ignored) {}
            main.removeCallbacks(ticker);
        });
    }

    public void onHostResume() {
        main.post(() -> {
            if (!isActive || mediaPlayer == null) return;
            if (wasPlayingBeforePause) {
                isPausedIntent = false;
                try { mediaPlayer.play(); } catch (Throwable ignored) {}
            }
            main.removeCallbacks(ticker);
            main.post(ticker);
        });
    }

    public void onHostDestroy() {
        main.post(() -> {
            stopInternal();
            if (mediaPlayer != null) {
                try { mediaPlayer.release(); } catch (Throwable ignored) {}
                mediaPlayer = null;
            }
            if (libVLC != null) {
                try { libVLC.release(); } catch (Throwable ignored) {}
                libVLC = null;
            }
        });
    }
}

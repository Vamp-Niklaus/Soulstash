package app.soul.soulstash;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.provider.Settings;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PorterDuff;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.TextUtils;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.TextView;

import androidx.webkit.WebViewCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Locale;

/**
 * Dedicated native WebView player for YouTube IFrame API styled with Soulstash ONE UI.
 *
 * Key design choices:
 * - Separate WebView using default Android System WebView User-Agent (no desktop overrideUserAgent).
 * - No shouldInterceptRequest interception, proxy, or sniffer hooks.
 * - Uses loadDataWithBaseURL("https://<applicationId>/", ...) so YouTube sees the real app Referer/origin
 *   without changing Capacitor's hostname (preserving localStorage).
 * - Strictly non-overlapping ONE UI chrome: sleek top & bottom bars auto-hide (View.GONE) during playback
 *   so the video fills 100% of the screen cleanly. ZERO overlays are ever drawn in front of the player.
 * - Uses Soulstash's exact Kartoons/ONE UI white icon assets (assets/public/kartoons-icons/*.png).
 * - Maps Play/Pause, -10s/+10s, Seek, Volume/Mute, Speed, Quality, Next source, and Open in YouTube.
 * - Supports touch tap-to-wake (via dispatchTouchEvent, zero overlay View) and full TV D-pad navigation.
 */
@CapacitorPlugin(name = "YouTubePlayer")
public class YouTubePlayerPlugin extends Plugin {
    private static final String TAG = "YT";
    private static final int MAX_DIAG_LINES = 14;
    private static final long AUTO_HIDE_MS = 3500L;
    private static final double[] SPEEDS = new double[]{0.5, 0.75, 1.0, 1.25, 1.5, 2.0};

    private static final String ICON_PLAY = "public/kartoons-icons/1.png";
    private static final String ICON_PAUSE = "public/kartoons-icons/2.png";
    private static final String ICON_VOL_UP = "public/kartoons-icons/10.png";
    private static final String ICON_VOL_MUTE = "public/kartoons-icons/11.png";
    private static final String ICON_NEXT_EP = "public/kartoons-icons/6.png";
    private static final String ICON_EXPAND = "public/kartoons-icons/13.png";
    private static final String ICON_COMPRESS = "public/kartoons-icons/15.png";
    private static final String ICON_SETTINGS = "public/kartoons-icons/17.png";
    private static final String ICON_QUALITY = "public/kartoons-icons/18.png";
    private static final String ICON_SKIP_BACK = "public/kartoons-icons/19.png";
    private static final String ICON_SKIP_FWD = "public/kartoons-icons/20.png";
    private static final String ICON_CAPTIONS = "public/kartoons-icons/27.png";
    private static final String ICON_AUDIO = "public/kartoons-icons/29.png";

    private static final int COLOR_BG = Color.parseColor("#000000");
    private static final int COLOR_BAR = Color.parseColor("#090A0C");
    private static final int COLOR_PANEL = Color.parseColor("#14171D");
    private static final int COLOR_SURFACE = Color.parseColor("#1F232B");
    private static final int COLOR_ACCENT = Color.parseColor("#3B82F6");
    private static final int COLOR_ACCENT_SOFT = Color.parseColor("#2563EB");
    private static final int COLOR_TEXT = Color.parseColor("#FFFFFF");
    private static final int COLOR_MUTED = Color.parseColor("#A1A1AA");
    private static final int COLOR_WARN = Color.parseColor("#FCD34D");
    private static final int COLOR_BORDER = Color.parseColor("#22262E");

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Deque<String> diagLines = new ArrayDeque<>();
    private final List<QualityItem> availableQualities = new ArrayList<>();
    private final List<SourceItem> availableSources = new ArrayList<>();
    private final List<ServerItem> availableServers = new ArrayList<>();
    private boolean captionsEnabled = false;
    private final Runnable autoHideRunnable = () -> setChromeVisible(false, false);

    private LinearLayout rootLayout;
    private LinearLayout topBar;
    private LinearLayout leftCol;
    private LinearLayout rightCol;
    private LinearLayout bottomBar;
    private LinearLayout transportWrap;
    private HorizontalScrollView subScroll;
    private LinearLayout subPanel;
    private LinearLayout statusBar;
    private WebView ytWebView;

    private TextView titleView;
    private TextView timeView;
    private TextView statusTextView;
    private View playPauseBtn;
    private ImageView playPauseIcon;
    private TextView playPauseFallback;
    private View muteBtn;
    private ImageView muteIcon;
    private TextView muteFallback;
    private SeekBar seekBar;
    private SeekBar volumeBar;
    private TextView qualityLabelView;

    private String currentVideoId = "";
    private String currentTitle = "";
    private boolean hasAlternatives = false;
    private boolean hasNextEpisode = false;
    private boolean bareMode = false;
    private boolean isPlaying = false;
    private boolean isMuted = false;
    private double currentVolume = 1.0;
    private boolean userSeeking = false;
    private boolean closing = false;
    private boolean chromeVisible = true;
    private String openPanel = ""; // "", "quality", "sources", "settings", "log"
    private double currentTimeSec = 0;
    private double durationSec = 0;
    private double currentRate = 1.0;
    private String currentQuality = "auto";
    private String appUrlCached = "";
    private long downTimeMs = 0L;
    private float downX = 0f;
    private float downY = 0f;
    private long lastTapMs = 0L;
    private float lastTapX = 0f;

    private static class QualityItem {
        final String id;
        final String label;
        QualityItem(String id, String label) {
            this.id = id;
            this.label = label;
        }
    }

    private static class SourceItem {
        final String url;
        final String label;
        final boolean isCurrent;
        SourceItem(String url, String label, boolean isCurrent) {
            this.url = url;
            this.label = label;
            this.isCurrent = isCurrent;
        }
    }

    private static class ServerItem {
        final String id;
        final String label;
        final boolean isActive;
        ServerItem(String id, String label, boolean isActive) {
            this.id = id;
            this.label = label;
            this.isActive = isActive;
        }
    }

    @PluginMethod
    public void open(PluginCall call) {
        final String videoId = sanitizeVideoId(call.getString("videoId", ""));
        final String title = call.getString("title", "YouTube");
        final boolean autoPlay = Boolean.TRUE.equals(call.getBoolean("autoPlay", true));
        final int startAt = Math.max(0, call.getInt("startAt", 0));
        final boolean alts = Boolean.TRUE.equals(call.getBoolean("hasAlternatives", false));
        final boolean nextEp = Boolean.TRUE.equals(call.getBoolean("hasNextEpisode", false));
        final JSArray rawSources = call.getArray("sources");
        final JSArray rawServers = call.getArray("servers");

        if (videoId.isEmpty()) {
            call.reject("Missing videoId");
            return;
        }

        mainHandler.post(() -> {
            Activity activity = getActivity();
            if (activity == null || activity.isFinishing()) {
                call.reject("Activity unavailable");
                return;
            }
            destroyPlayerInternal(null, false);
            closing = false;
            currentVideoId = videoId;
            currentTitle = (title == null || title.trim().isEmpty()) ? "YouTube" : title.trim();
            hasAlternatives = alts;
            hasNextEpisode = nextEp;
            bareMode = false;
            isPlaying = autoPlay;
            isMuted = false;
            captionsEnabled = false;
            currentVolume = 1.0;
            currentTimeSec = startAt;
            durationSec = 0;
            currentRate = 1.0;
            currentQuality = "auto";
            openPanel = "";
            chromeVisible = true;
            availableQualities.clear();
            parseSourcesAndServers(rawSources, rawServers);
            diagLines.clear();

            if (activity instanceof MainActivity) {
                ((MainActivity) activity).setPlayerImmersive(true);
            }

            buildAndAttachUi(activity, videoId, autoPlay, startAt);
            scheduleAutoHide();
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void updateMeta(PluginCall call) {
        final JSArray rawSources = call.getArray("sources");
        final JSArray rawServers = call.getArray("servers");
        mainHandler.post(() -> {
            parseSourcesAndServers(rawSources, rawServers);
            if ("sources".equals(openPanel) || "servers".equals(openPanel)) {
                renderSubPanel();
            }
            call.resolve(new JSObject().put("ok", true));
        });
    }

    private void parseSourcesAndServers(JSArray rawSources, JSArray rawServers) {
        if (rawSources != null) {
            availableSources.clear();
            try {
                for (int i = 0; i < rawSources.length(); i++) {
                    JSONObject s = rawSources.optJSONObject(i);
                    if (s == null) continue;
                    String u = s.optString("url", "");
                    String l = s.optString("label", "Source");
                    boolean cur = s.optBoolean("current", false);
                    if (!u.isEmpty()) availableSources.add(new SourceItem(u, l, cur));
                }
            } catch (Exception ignored) {}
            for (SourceItem si : availableSources) {
                if (!si.isCurrent) { hasAlternatives = true; break; }
            }
        }
        if (rawServers != null) {
            availableServers.clear();
            try {
                for (int i = 0; i < rawServers.length(); i++) {
                    JSONObject sv = rawServers.optJSONObject(i);
                    if (sv == null) continue;
                    String id = sv.optString("id", "");
                    String l = sv.optString("label", "Server");
                    boolean act = sv.optBoolean("active", false);
                    if (!id.isEmpty()) availableServers.add(new ServerItem(id, l, act));
                }
            } catch (Exception ignored) {}
        }
    }

    @PluginMethod
    public void close(PluginCall call) {
        mainHandler.post(() -> {
            destroyPlayerInternal(null, false);
            call.resolve(new JSObject().put("ok", true));
        });
    }

    @PluginMethod
    public void play(PluginCall call) {
        execPlayerJs("window.__ssYt && window.__ssYt.play();");
        call.resolve();
    }

    @PluginMethod
    public void pause(PluginCall call) {
        execPlayerJs("window.__ssYt && window.__ssYt.pause();");
        call.resolve();
    }

    @PluginMethod
    public void seek(PluginCall call) {
        double time = Math.max(0, call.getDouble("time", 0.0));
        execPlayerJs("window.__ssYt && window.__ssYt.seek(" + time + ");");
        call.resolve();
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        double val = Math.max(0.0, Math.min(1.0, call.getDouble("value", 1.0)));
        execPlayerJs("window.__ssYt && window.__ssYt.volume(" + val + ");");
        call.resolve();
    }

    @PluginMethod
    public void setMute(PluginCall call) {
        boolean muted = Boolean.TRUE.equals(call.getBoolean("muted", false));
        isMuted = muted;
        mainHandler.post(this::updateMuteIcon);
        execPlayerJs("window.__ssYt && window.__ssYt.mute(" + (muted ? "true" : "false") + ");");
        call.resolve();
    }

    @PluginMethod
    public void setPlaybackRate(PluginCall call) {
        double rate = Math.max(0.25, Math.min(2.0, call.getDouble("rate", 1.0)));
        currentRate = rate;
        execPlayerJs("window.__ssYt && window.__ssYt.rate(" + rate + ");");
        call.resolve();
    }

    @PluginMethod
    public void setQuality(PluginCall call) {
        String q = call.getString("quality", "auto");
        if (q == null || q.isEmpty()) q = "auto";
        String safeQ = q.replaceAll("[^A-Za-z0-9_-]", "");
        currentQuality = safeQ;
        execPlayerJs("window.__ssYt && window.__ssYt.quality('" + safeQ + "');");
        mainHandler.post(() -> {
            if ("quality".equals(openPanel)) renderSubPanel();
        });
        call.resolve();
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String vid = sanitizeVideoId(call.getString("videoId", currentVideoId));
        if (vid.isEmpty()) {
            call.reject("Missing videoId");
            return;
        }
        openYouTubeExternal(vid);
        call.resolve();
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        mainHandler.post(() -> {
            if (ytWebView != null) {
                try {
                    ytWebView.evaluateJavascript("window.__ssYt && window.__ssYt.pause();", null);
                    ytWebView.onPause();
                } catch (Exception ignored) {}
            }
        });
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        mainHandler.post(() -> {
            if (ytWebView != null) {
                try {
                    ytWebView.onResume();
                } catch (Exception ignored) {}
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        mainHandler.post(() -> destroyPlayerInternal(null, false));
        super.handleOnDestroy();
    }

    private void buildAndAttachUi(Activity activity, String videoId, boolean autoPlay, int startAt) {
        final Context ctx = activity;

        rootLayout = new LinearLayout(ctx) {
            @Override
            public boolean dispatchTouchEvent(MotionEvent ev) {
                if (ev != null) {
                    int action = ev.getActionMasked();
                    if (action == MotionEvent.ACTION_DOWN) {
                        downTimeMs = SystemClock.uptimeMillis();
                        downX = ev.getRawX();
                        downY = ev.getRawY();
                        if (chromeVisible) {
                            scheduleAutoHide();
                        }
                    } else if (action == MotionEvent.ACTION_UP) {
                        long dt = SystemClock.uptimeMillis() - downTimeMs;
                        float dx = Math.abs(ev.getRawX() - downX);
                        float dy = Math.abs(ev.getRawY() - downY);
                        boolean isTap = dt < 280 && dx < dp(ctx, 18) && dy < dp(ctx, 18);
                        if (isTap && isTouchInsideVideoBand(ev.getRawY())) {
                            // Always cancel ytWebView's pending ACTION_DOWN so consuming ACTION_UP never leaves
                            // YouTube stuck in "Hold for 2x" touch mode!
                            MotionEvent cancel = MotionEvent.obtain(
                                    ev.getDownTime(), ev.getEventTime(), MotionEvent.ACTION_CANCEL,
                                    ev.getX(), ev.getY(), 0);
                            super.dispatchTouchEvent(cancel);
                            cancel.recycle();

                            long now = SystemClock.uptimeMillis();
                            float w = Math.max(1f, getWidth());
                            float rawX = ev.getRawX();
                            boolean inLeft = rawX < w * 0.33f;
                            boolean inRight = rawX > w * 0.67f;
                            if (now - lastTapMs < 300 && Math.abs(rawX - lastTapX) < w * 0.25f) {
                                // Double-tap left/right third seeks -10s / +10s
                                lastTapMs = 0L;
                                if (inLeft) {
                                    seekRelative(-10);
                                    setChromeVisible(true, true);
                                    return true;
                                } else if (inRight) {
                                    seekRelative(10);
                                    setChromeVisible(true, true);
                                    return true;
                                }
                            }
                            lastTapMs = now;
                            lastTapX = rawX;
                            if (!openPanel.isEmpty()) {
                                openPanel = "";
                                renderSubPanel();
                                scheduleAutoHide();
                            } else if (!chromeVisible) {
                                // First tap wakes controls immediately
                                setChromeVisible(true, true);
                            } else if (!inLeft && !inRight) {
                                // Tap center third while controls are visible toggles Play/Pause immediately
                                togglePlayPause();
                                setChromeVisible(true, isPlaying);
                            } else {
                                // Tap left/right third hides controls to full screen
                                setChromeVisible(false, false);
                            }
                            return true;
                        }
                    }
                }
                return super.dispatchTouchEvent(ev);
            }

            @Override
            public boolean dispatchKeyEvent(KeyEvent event) {
                int code = event.getKeyCode();
                if (event.getAction() == KeyEvent.ACTION_UP) {
                    if (code == KeyEvent.KEYCODE_BACK) {
                        if (!openPanel.isEmpty()) {
                            openPanel = "";
                            renderSubPanel();
                            scheduleAutoHide();
                            return true;
                        }
                        if (chromeVisible && isPlaying && (statusBar == null || statusBar.getVisibility() != View.VISIBLE)) {
                            setChromeVisible(false, false);
                            return true;
                        }
                        destroyPlayerInternal("back", true);
                        return true;
                    }
                }
                if (event.getAction() == KeyEvent.ACTION_DOWN) {
                    if (!chromeVisible) {
                        if (code == KeyEvent.KEYCODE_DPAD_LEFT) {
                            seekRelative(-10);
                            setChromeVisible(true, true);
                            return true;
                        }
                        if (code == KeyEvent.KEYCODE_DPAD_RIGHT) {
                            seekRelative(10);
                            setChromeVisible(true, true);
                            return true;
                        }
                        if (code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                                || code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE) {
                            togglePlayPause();
                            setChromeVisible(true, isPlaying);
                            if (playPauseBtn != null) playPauseBtn.requestFocus();
                            return true;
                        }
                        if (code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN) {
                            setChromeVisible(true, true);
                            if (playPauseBtn != null) playPauseBtn.requestFocus();
                            return true;
                        }
                    } else {
                        scheduleAutoHide();
                    }
                }
                return super.dispatchKeyEvent(event);
            }
        };
        rootLayout.setOrientation(LinearLayout.VERTICAL);
        rootLayout.setBackgroundColor(COLOR_BG);
        rootLayout.setClickable(true);
        rootLayout.setFocusable(true);
        rootLayout.setFocusableInTouchMode(true);
        rootLayout.setFitsSystemWindows(false);

        // ============================================================
        // 1. TOP BAR — fixed 48dp height (INVISIBLE when hidden so video NEVER jumps)
        // ============================================================
        topBar = new LinearLayout(ctx);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setBackgroundColor(COLOR_BG);
        topBar.setPadding(dp(ctx, 10), 0, dp(ctx, 10), 0);

        TextView backBtn = makeTextIconBtn(ctx, "←", 20, 40);
        backBtn.setContentDescription("Back");
        backBtn.setOnClickListener(v -> destroyPlayerInternal("back", true));
        topBar.addView(backBtn, marginLp(0, 0, dp(ctx, 6), 0));

        titleView = new TextView(ctx);
        titleView.setTextColor(COLOR_TEXT);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        titleView.setText(formatTitle());
        topBar.addView(titleView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        // EXACT ONE UI top bar order matching DirectVideoControls Row 0:
        // Subtitles (27.png), Audio (29.png), Quality 4K (18.png), Servers (vector), Sources (vector), Settings (17.png)
        View ccBtn = makeImageIconBtn(ctx, ICON_CAPTIONS, "CC", 38, 21, null, null);
        ccBtn.setContentDescription("Subtitles");
        ccBtn.setOnClickListener(v -> togglePanel("captions"));
        topBar.addView(ccBtn, marginLp(dp(ctx, 2), 0, dp(ctx, 1), 0));

        View audioBtn = makeImageIconBtn(ctx, ICON_AUDIO, "♪", 38, 21, null, null);
        audioBtn.setContentDescription("Audio");
        audioBtn.setOnClickListener(v -> togglePanel("audio"));
        topBar.addView(audioBtn, marginLp(dp(ctx, 1), 0, dp(ctx, 1), 0));

        View qualityBtn = makeImageIconBtn(ctx, ICON_QUALITY, "4K", 38, 21, null, null);
        qualityBtn.setContentDescription("Quality");
        qualityBtn.setOnClickListener(v -> togglePanel("quality"));
        topBar.addView(qualityBtn, marginLp(dp(ctx, 1), 0, dp(ctx, 1), 0));

        View srvBtn = makeVectorIconBtn(ctx, "servers", 38, 19);
        srvBtn.setContentDescription("Servers");
        srvBtn.setOnClickListener(v -> togglePanel("servers"));
        topBar.addView(srvBtn, marginLp(dp(ctx, 1), 0, dp(ctx, 1), 0));

        View srcBtn = makeVectorIconBtn(ctx, "sources", 38, 19);
        srcBtn.setContentDescription("Sources");
        srcBtn.setOnClickListener(v -> togglePanel("sources"));
        topBar.addView(srcBtn, marginLp(dp(ctx, 1), 0, dp(ctx, 1), 0));

        View castBtn = makeVectorIconBtn(ctx, "cast", 38, 19);
        castBtn.setContentDescription("Cast to TV");
        castBtn.setOnClickListener(v -> openYouTubeCastMenu(ctx));
        topBar.addView(castBtn, marginLp(dp(ctx, 1), 0, dp(ctx, 1), 0));

        View settingsBtn = makeImageIconBtn(ctx, ICON_SETTINGS, "⚙", 38, 21, null, null);
        settingsBtn.setContentDescription("Settings");
        settingsBtn.setOnClickListener(v -> togglePanel("settings"));
        topBar.addView(settingsBtn, marginLp(dp(ctx, 1), 0, 0, 0));

        rootLayout.addView(topBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(ctx, 48)));

        // ============================================================
        // 2. MIDDLE BAND — FULL WIDTH pure YouTube WebView (no left/right side columns!)
        //    Double-tap left/right seeks ±10s; center tap toggles Play/Pause.
        // ============================================================
        leftCol = null;
        rightCol = null;

        FrameLayout playerFrame = new FrameLayout(ctx);
        playerFrame.setBackgroundColor(COLOR_BG);
        playerFrame.setMinimumWidth(dp(ctx, 220));
        playerFrame.setMinimumHeight(dp(ctx, 220));

        boolean isDebuggable = (ctx.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        if (isDebuggable) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        ytWebView = new WebView(ctx);
        ytWebView.setBackgroundColor(COLOR_BG);
        ytWebView.setFocusable(false);
        WebSettings ws = ytWebView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);
        ws.setDatabaseEnabled(true);
        ws.setSupportMultipleWindows(false);
        ws.setJavaScriptCanOpenWindowsAutomatically(false);
        // Keep default Android System WebView UA and zero shouldInterceptRequest hooks!

        boolean thirdPartyCookies = false;
        try {
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.setAcceptThirdPartyCookies(ytWebView, true);
            thirdPartyCookies = cm.acceptThirdPartyCookies(ytWebView);
        } catch (Exception e) {
            recordDiag("cookie", "err " + e.getMessage(), true);
        }

        PackageInfo wvPkg = null;
        try {
            wvPkg = WebViewCompat.getCurrentWebViewPackage(ctx);
        } catch (Exception ignored) {}
        String wvInfo = wvPkg == null ? "?" : (wvPkg.packageName + " " + wvPkg.versionName);
        appUrlCached = "https://" + ctx.getPackageName().toLowerCase(Locale.ROOT);
        recordDiag("webview", "WebView " + wvInfo + " | 3pCookies=" + thirdPartyCookies + " | origin=" + appUrlCached, true);

        ytWebView.setWebChromeClient(new WebChromeClient() {
            @Override
            public Bitmap getDefaultVideoPoster() {
                return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                if (m != null) {
                    String msg = m.message() + " @" + m.sourceId() + ":" + m.lineNumber();
                    Log.d(TAG, msg);
                    recordDiag("console", msg, false);
                }
                return true;
            }
        });
        ytWebView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url != null && (url.contains("youtube.com/watch") || url.contains("youtu.be/"))) {
                    openYouTubeExternal(currentVideoId);
                    return true;
                }
                return false;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request == null || error == null) return;
                String line = "net " + error.getErrorCode() + " " + error.getDescription() + " " + shortenUrl(request.getUrl().toString());
                Log.d(TAG, line);
                recordDiag("net", line, isImportantYtUrl(request.getUrl().toString()));
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (request == null || response == null) return;
                String url = request.getUrl().toString();
                String line = "http " + response.getStatusCode() + " " + shortenUrl(url);
                Log.d(TAG, line);
                recordDiag("http", line, isImportantYtUrl(url) || response.getStatusCode() >= 400);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                boolean crash = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && detail != null && detail.didCrash();
                String line = "renderer gone, crash=" + crash;
                Log.d(TAG, line);
                recordDiag("renderer", line, true);
                mainHandler.post(() -> {
                    if (view.getParent() instanceof ViewGroup) {
                        ((ViewGroup) view.getParent()).removeView(view);
                    }
                    try { view.destroy(); } catch (Exception ignored) {}
                    if (ytWebView == view) ytWebView = null;
                    showErrorInBottomBar("WebView renderer stopped (crash=" + crash + ").");
                });
                return true;
            }
        });
        ytWebView.addJavascriptInterface(new YtBridge(), "SSYT");

        playerFrame.addView(ytWebView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        rootLayout.addView(playerFrame, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // ============================================================
        // 3. BOTTOM BAR — fixed 64dp height (INVISIBLE when hidden so video NEVER jumps)
        //    Swaps between transport, submenu (Sources/Settings/Log), and error row at same 64dp!
        // ============================================================
        bottomBar = new LinearLayout(ctx);
        bottomBar.setOrientation(LinearLayout.VERTICAL);
        bottomBar.setGravity(Gravity.CENTER_VERTICAL);
        bottomBar.setBackgroundColor(COLOR_BG);
        bottomBar.setPadding(dp(ctx, 10), dp(ctx, 2), dp(ctx, 10), dp(ctx, 4));

        // Submenu panel (Sources / Settings / Log) — swaps inside fixed 64dp bottomBar
        subScroll = new HorizontalScrollView(ctx);
        subScroll.setHorizontalScrollBarEnabled(false);
        subScroll.setFillViewport(true);
        subScroll.setVisibility(View.GONE);
        subPanel = new LinearLayout(ctx);
        subPanel.setOrientation(LinearLayout.HORIZONTAL);
        subPanel.setGravity(Gravity.CENTER_VERTICAL);
        subPanel.setBackgroundColor(COLOR_PANEL);
        subPanel.setPadding(dp(ctx, 8), dp(ctx, 6), dp(ctx, 8), dp(ctx, 6));
        subScroll.addView(subPanel, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT));
        bottomBar.addView(subScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Error row — swaps inside fixed 64dp bottomBar on error
        statusBar = new LinearLayout(ctx);
        statusBar.setOrientation(LinearLayout.HORIZONTAL);
        statusBar.setGravity(Gravity.CENTER_VERTICAL);
        statusBar.setPadding(dp(ctx, 4), 0, dp(ctx, 4), 0);
        statusBar.setVisibility(View.GONE);

        statusTextView = new TextView(ctx);
        statusTextView.setTextColor(COLOR_WARN);
        statusTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        statusTextView.setSingleLine(true);
        statusTextView.setEllipsize(TextUtils.TruncateAt.END);
        statusBar.addView(statusTextView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView errOpenYt = makeAccentChip(ctx, "Open in YouTube");
        errOpenYt.setOnClickListener(v -> openYouTubeExternal(currentVideoId));
        statusBar.addView(errOpenYt, marginLp(dp(ctx, 6), 0, dp(ctx, 4), 0));

        if (hasAlternatives) {
            TextView errNext = makeChip(ctx, "Next source", false);
            errNext.setOnClickListener(v -> emitSwitchSource());
            statusBar.addView(errNext);
        }
        bottomBar.addView(statusBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Normal transport wrap: SeekBar (#3B82F6) + Play/Pause, time, Mute, Volume, Next
        transportWrap = new LinearLayout(ctx);
        transportWrap.setOrientation(LinearLayout.VERTICAL);
        transportWrap.setGravity(Gravity.CENTER_VERTICAL);

        // Crisp ONE UI SeekBar (#3B82F6)
        seekBar = new SeekBar(ctx);
        seekBar.setMax(1000);
        seekBar.setProgressTintList(ColorStateList.valueOf(COLOR_ACCENT));
        seekBar.setThumbTintList(ColorStateList.valueOf(COLOR_ACCENT));
        seekBar.setProgressBackgroundTintList(ColorStateList.valueOf(Color.parseColor("#4DFFFFFF")));
        seekBar.setFocusable(true);
        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar sb, int progress, boolean fromUser) {
                if (fromUser && durationSec > 0 && timeView != null) {
                    double target = (progress / 1000.0) * durationSec;
                    timeView.setText(formatTime(target) + " / " + formatTime(durationSec));
                    scheduleAutoHide();
                }
            }
            @Override
            public void onStartTrackingTouch(SeekBar sb) {
                userSeeking = true;
                mainHandler.removeCallbacks(autoHideRunnable);
            }
            @Override
            public void onStopTrackingTouch(SeekBar sb) {
                userSeeking = false;
                if (durationSec > 0) {
                    double target = (sb.getProgress() / 1000.0) * durationSec;
                    currentTimeSec = target;
                    execPlayerJs("window.__ssYt && window.__ssYt.seek(" + target + ");");
                }
                scheduleAutoHide();
            }
        });
        transportWrap.addView(seekBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(ctx, 20)));

        // ONE UI Transport row (transparent Kartoons white icons, no pill backgrounds)
        LinearLayout transport = new LinearLayout(ctx);
        transport.setOrientation(LinearLayout.HORIZONTAL);
        transport.setGravity(Gravity.CENTER_VERTICAL);

        final ImageView[] ppIv = new ImageView[1];
        final TextView[] ppFb = new TextView[1];
        playPauseBtn = makeImageIconBtn(ctx, autoPlay ? ICON_PAUSE : ICON_PLAY, autoPlay ? "❚❚" : "▶", 38, 22, ppIv, ppFb);
        playPauseIcon = ppIv[0];
        playPauseFallback = ppFb[0];
        playPauseBtn.setContentDescription("Play or Pause");
        playPauseBtn.setOnClickListener(v -> { togglePlayPause(); scheduleAutoHide(); });
        transport.addView(playPauseBtn, marginLp(0, 0, dp(ctx, 8), 0));

        timeView = new TextView(ctx);
        timeView.setTextColor(COLOR_TEXT);
        timeView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        timeView.setTypeface(Typeface.MONOSPACE);
        timeView.setText(formatTime(startAt) + " / 00:00");
        transport.addView(timeView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        final ImageView[] mIv = new ImageView[1];
        final TextView[] mFb = new TextView[1];
        muteBtn = makeImageIconBtn(ctx, ICON_VOL_UP, "♪", 36, 20, mIv, mFb);
        muteIcon = mIv[0];
        muteFallback = mFb[0];
        muteBtn.setContentDescription("Mute or Unmute");
        muteBtn.setOnClickListener(v -> {
            isMuted = !isMuted;
            updateMuteIcon();
            execPlayerJs("window.__ssYt && window.__ssYt.mute(" + (isMuted ? "true" : "false") + ");");
            if (volumeBar != null) volumeBar.setProgress(isMuted ? 0 : (int) Math.round(currentVolume * 100));
            scheduleAutoHide();
        });
        transport.addView(muteBtn, marginLp(dp(ctx, 4), 0, dp(ctx, 2), 0));

        // Compact ONE UI volume slider
        volumeBar = new SeekBar(ctx);
        volumeBar.setMax(100);
        volumeBar.setProgress(100);
        volumeBar.setProgressTintList(ColorStateList.valueOf(COLOR_TEXT));
        volumeBar.setThumbTintList(ColorStateList.valueOf(COLOR_TEXT));
        volumeBar.setProgressBackgroundTintList(ColorStateList.valueOf(Color.parseColor("#4DFFFFFF")));
        volumeBar.setFocusable(true);
        volumeBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar sb, int progress, boolean fromUser) {
                if (!fromUser) return;
                currentVolume = Math.max(0.0, Math.min(1.0, progress / 100.0));
                isMuted = progress <= 0;
                updateMuteIcon();
                execPlayerJs("window.__ssYt && window.__ssYt.volume(" + currentVolume + ");");
                execPlayerJs("window.__ssYt && window.__ssYt.mute(" + (isMuted ? "true" : "false") + ");");
                scheduleAutoHide();
            }
            @Override public void onStartTrackingTouch(SeekBar sb) { mainHandler.removeCallbacks(autoHideRunnable); }
            @Override public void onStopTrackingTouch(SeekBar sb) { scheduleAutoHide(); }
        });
        transport.addView(volumeBar, marginLpSize(dp(ctx, 68), dp(ctx, 20), 0, 0, dp(ctx, 6), 0));

        // Next episode button (6.png + "Next") matching DirectVideoControls
        if (hasNextEpisode) {
            LinearLayout nextWrap = new LinearLayout(ctx);
            nextWrap.setOrientation(LinearLayout.HORIZONTAL);
            nextWrap.setGravity(Gravity.CENTER_VERTICAL);
            nextWrap.setPadding(dp(ctx, 10), dp(ctx, 4), dp(ctx, 10), dp(ctx, 4));
            nextWrap.setBackground(makeFocusableBg(ctx, COLOR_SURFACE, Color.parseColor("#33FFFFFF")));
            nextWrap.setClickable(true);
            nextWrap.setFocusable(true);
            nextWrap.setContentDescription("Next episode");
            ImageView nIv = new ImageView(ctx);
            nIv.setScaleType(ImageView.ScaleType.FIT_CENTER);
            nIv.setColorFilter(COLOR_TEXT, PorterDuff.Mode.SRC_IN);
            Bitmap nBmp = loadAssetBitmap(ctx, ICON_NEXT_EP);
            if (nBmp != null) {
                nIv.setImageBitmap(nBmp);
                nextWrap.addView(nIv, marginLpSize(dp(ctx, 14), dp(ctx, 14), 0, 0, dp(ctx, 4), 0));
            }
            TextView nTxt = new TextView(ctx);
            nTxt.setText("Next");
            nTxt.setTextColor(COLOR_TEXT);
            nTxt.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            nTxt.setTypeface(Typeface.DEFAULT_BOLD);
            nextWrap.addView(nTxt);
            nextWrap.setOnClickListener(v -> emitNextEpisode());
            transport.addView(nextWrap, marginLp(0, 0, dp(ctx, 6), 0));
        }

        // Hide chrome icon (15.png)
        View hideBarsBtn = makeImageIconBtn(ctx, ICON_COMPRESS, "⤢", 36, 18, null, null);
        hideBarsBtn.setContentDescription("Hide controls");
        hideBarsBtn.setOnClickListener(v -> setChromeVisible(false, false));
        transport.addView(hideBarsBtn);

        transportWrap.addView(transport, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(ctx, 36)));
        bottomBar.addView(transportWrap, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        rootLayout.addView(bottomBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(ctx, 64)));

        ViewGroup content = activity.findViewById(android.R.id.content);
        if (content != null) {
            content.addView(rootLayout, new ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        rootLayout.requestFocus();

        loadCurrentMode(autoPlay, startAt);
    }

    private boolean isTouchInsideVideoBand(float rawY) {
        if (ytWebView == null) return false;
        int[] loc = new int[2];
        ytWebView.getLocationOnScreen(loc);
        float top = loc[1];
        float bottom = top + ytWebView.getHeight();
        return rawY >= top && rawY <= bottom;
    }

    private void setChromeVisible(boolean show, boolean allowAutoHide) {
        chromeVisible = show;
        // Collapse bars with View.GONE when hidden so the YouTube video expands to fit 100% of the screen!
        // (While visible, all submenus swap inside the fixed 64dp bottomBar so tapping buttons never jumps.)
        int vis = show ? View.VISIBLE : View.GONE;
        if (topBar != null) topBar.setVisibility(vis);
        if (bottomBar != null) bottomBar.setVisibility(vis);
        mainHandler.removeCallbacks(autoHideRunnable);
        if (show && allowAutoHide && isPlaying && openPanel.isEmpty()
                && (statusBar == null || statusBar.getVisibility() != View.VISIBLE)) {
            mainHandler.postDelayed(autoHideRunnable, AUTO_HIDE_MS);
        }
    }

    private void scheduleAutoHide() {
        mainHandler.removeCallbacks(autoHideRunnable);
        if (chromeVisible && isPlaying && openPanel.isEmpty()
                && (statusBar == null || statusBar.getVisibility() != View.VISIBLE)) {
            mainHandler.postDelayed(autoHideRunnable, AUTO_HIDE_MS);
        }
    }

    private void togglePanel(String name) {
        openPanel = name.equals(openPanel) ? "" : name;
        setChromeVisible(true, openPanel.isEmpty());
        renderSubPanel();
    }

    private void renderSubPanel() {
        if (subPanel == null) return;
        Context ctx = subPanel.getContext();
        subPanel.removeAllViews();
        boolean hasError = statusBar != null && statusBar.getVisibility() == View.VISIBLE;
        if (openPanel.isEmpty()) {
            if (subScroll != null) subScroll.setVisibility(View.GONE);
            if (transportWrap != null) transportWrap.setVisibility(hasError ? View.GONE : View.VISIBLE);
            return;
        }
        if (transportWrap != null) transportWrap.setVisibility(View.GONE);
        if (statusBar != null) statusBar.setVisibility(View.GONE);
        if (subScroll != null) subScroll.setVisibility(View.VISIBLE);
        subPanel.setVisibility(View.VISIBLE);

        // Close button inside fixed 64dp bottom bar submenu
        TextView closePanelBtn = makeTextIconBtn(ctx, "✕", 14, 32);
        closePanelBtn.setContentDescription("Close menu");
        closePanelBtn.setOnClickListener(v -> {
            openPanel = "";
            renderSubPanel();
            scheduleAutoHide();
        });
        subPanel.addView(closePanelBtn, marginLp(0, 0, dp(ctx, 8), 0));

        if ("captions".equals(openPanel)) {
            TextView lbl = makePanelLabel(ctx, "CAPTIONS");
            subPanel.addView(lbl, marginLp(0, 0, dp(ctx, 8), 0));
            TextView offChip = makeChip(ctx, "Off", !captionsEnabled);
            offChip.setOnClickListener(v -> {
                captionsEnabled = false;
                execPlayerJs("window.__ssYt && window.__ssYt.captions(false);");
                renderSubPanel();
            });
            subPanel.addView(offChip, marginLp(0, 0, dp(ctx, 6), 0));
            TextView onChip = makeChip(ctx, "YouTube CC", captionsEnabled);
            onChip.setOnClickListener(v -> {
                captionsEnabled = true;
                execPlayerJs("window.__ssYt && window.__ssYt.captions(true);");
                renderSubPanel();
            });
            subPanel.addView(onChip, marginLp(0, 0, dp(ctx, 6), 0));
        } else if ("audio".equals(openPanel)) {
            TextView lbl = makePanelLabel(ctx, "AUDIO");
            subPanel.addView(lbl, marginLp(0, 0, dp(ctx, 8), 0));
            subPanel.addView(makeChip(ctx, "Default (YouTube)", true), marginLp(0, 0, dp(ctx, 8), 0));
            if (!availableServers.isEmpty()) {
                TextView switchHint = makeChip(ctx, "More languages in Servers →", false);
                switchHint.setOnClickListener(v -> togglePanel("servers"));
                subPanel.addView(switchHint, marginLp(0, 0, dp(ctx, 6), 0));
            }
        } else if ("quality".equals(openPanel)) {
            TextView lbl = makePanelLabel(ctx, "QUALITY");
            subPanel.addView(lbl, marginLp(0, 0, dp(ctx, 8), 0));
            if (availableQualities.isEmpty()) {
                subPanel.addView(makeChip(ctx, "Auto", true));
            } else {
                for (QualityItem qi : availableQualities) {
                    boolean active = qi.id.equals(currentQuality);
                    TextView chip = makeChip(ctx, qi.label, active);
                    chip.setOnClickListener(v -> {
                        currentQuality = qi.id;
                        updateQualityLabel();
                        execPlayerJs("window.__ssYt && window.__ssYt.quality('" + qi.id + "');");
                        openPanel = "";
                        renderSubPanel();
                        scheduleAutoHide();
                    });
                    subPanel.addView(chip, marginLp(0, 0, dp(ctx, 6), 0));
                }
            }
        } else if ("servers".equals(openPanel)) {
            TextView lbl = makePanelLabel(ctx, "SERVERS");
            subPanel.addView(lbl, marginLp(0, 0, dp(ctx, 8), 0));
            if (availableServers.isEmpty()) {
                TextView empty = new TextView(ctx);
                empty.setText("YouTube (Current) — scanning other servers…");
                empty.setTextColor(COLOR_MUTED);
                empty.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
                subPanel.addView(empty, marginLp(0, 0, dp(ctx, 8), 0));
            } else {
                for (ServerItem sv : availableServers) {
                    TextView chip = makeChip(ctx, sv.label, sv.isActive);
                    chip.setOnClickListener(v -> {
                        if (sv.isActive) {
                            openPanel = "";
                            renderSubPanel();
                            scheduleAutoHide();
                        } else {
                            emitSelectServer(sv.id);
                        }
                    });
                    subPanel.addView(chip, marginLp(0, 0, dp(ctx, 6), 0));
                }
            }
        } else if ("sources".equals(openPanel)) {
            TextView lbl = makePanelLabel(ctx, "SOURCES");
            subPanel.addView(lbl, marginLp(0, 0, dp(ctx, 8), 0));
            if (availableSources.isEmpty()) {
                TextView cur = makeChip(ctx, "YouTube (Current)", true);
                subPanel.addView(cur, marginLp(0, 0, dp(ctx, 6), 0));
            } else {
                for (SourceItem si : availableSources) {
                    TextView chip = makeChip(ctx, si.label, si.isCurrent);
                    chip.setOnClickListener(v -> {
                        if (si.isCurrent) {
                            openPanel = "";
                            renderSubPanel();
                            scheduleAutoHide();
                        } else {
                            emitSelectSourceUrl(si.url);
                        }
                    });
                    subPanel.addView(chip, marginLp(0, 0, dp(ctx, 6), 0));
                }
            }
        } else if ("settings".equals(openPanel)) {
            TextView lbl = makePanelLabel(ctx, "SPEED");
            subPanel.addView(lbl, marginLp(0, 0, dp(ctx, 6), 0));
            for (double spd : SPEEDS) {
                boolean active = Math.abs(currentRate - spd) < 0.01;
                String sTxt = (spd == Math.floor(spd)) ? ((int) spd + "x") : (spd + "x");
                TextView chip = makeChip(ctx, sTxt, active);
                chip.setOnClickListener(v -> {
                    currentRate = spd;
                    execPlayerJs("window.__ssYt && window.__ssYt.rate(" + spd + ");");
                    renderSubPanel();
                });
                subPanel.addView(chip, marginLp(0, 0, dp(ctx, 4), 0));
            }
            TextView ytChip = makeChip(ctx, "YouTube ↗", false);
            ytChip.setOnClickListener(v -> openYouTubeExternal(currentVideoId));
            subPanel.addView(ytChip, marginLp(dp(ctx, 6), 0, dp(ctx, 4), 0));
        } else if ("log".equals(openPanel)) {
            TextView logText = new TextView(ctx);
            logText.setTextColor(COLOR_MUTED);
            logText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10);
            logText.setTypeface(Typeface.MONOSPACE);
            logText.setMaxLines(8);
            StringBuilder sb = new StringBuilder();
            for (String line : diagLines) {
                if (sb.length() > 0) sb.append('\n');
                sb.append(line);
            }
            logText.setText(sb.toString());
            subPanel.addView(logText, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        }
    }

    private void showErrorInBottomBar(String msg) {
        openPanel = "";
        if (subScroll != null) subScroll.setVisibility(View.GONE);
        if (transportWrap != null) transportWrap.setVisibility(View.GONE);
        if (statusTextView != null) statusTextView.setText(msg);
        if (statusBar != null) statusBar.setVisibility(View.VISIBLE);
        setChromeVisible(true, false);
    }

    private void togglePlayPause() {
        if (isPlaying) {
            isPlaying = false;
            execPlayerJs("window.__ssYt && window.__ssYt.pause();");
        } else {
            isPlaying = true;
            execPlayerJs("window.__ssYt && window.__ssYt.play();");
        }
        updateTimeAndSeekUi();
    }

    private void toggleBareMode() {
        bareMode = !bareMode;
        openPanel = "";
        renderSubPanel();
        if (statusBar != null) statusBar.setVisibility(View.GONE);
        recordDiag("mode", bareMode ? "switched to bare controls=1" : "switched to ONE UI controls=0", true);
        loadCurrentMode(true, (int) Math.max(0, Math.floor(currentTimeSec)));
    }

    private void loadCurrentMode(boolean autoPlay, int startAt) {
        if (ytWebView == null || appUrlCached.isEmpty()) return;
        String html = bareMode
                ? buildBareTestHtml(currentVideoId, appUrlCached, startAt)
                : buildPlayerHtml(currentVideoId, appUrlCached, autoPlay, startAt);
        ytWebView.loadDataWithBaseURL(appUrlCached + "/", html, "text/html", "utf-8", null);
    }

    private void recordDiag(String kind, String msg, boolean emitToJs) {
        String raw = msg == null ? "" : msg.trim();
        final String safeMsg = raw.length() > 360 ? raw.substring(0, 360) + "..." : raw;
        final String line = "[" + kind + "] " + safeMsg;
        Log.d(TAG, line);
        mainHandler.post(() -> {
            while (diagLines.size() >= MAX_DIAG_LINES) diagLines.removeFirst();
            diagLines.addLast(line);
            if ("log".equals(openPanel)) renderSubPanel();
            if (emitToJs) {
                JSObject ev = new JSObject();
                ev.put("type", "diag");
                ev.put("kind", kind);
                ev.put("message", safeMsg);
                notifyListeners("ytEvent", ev);
            }
        });
    }

    private void emitSwitchSource() {
        JSObject data = new JSObject();
        data.put("type", "switchSource");
        data.put("currentTime", currentTimeSec);
        notifyListeners("ytEvent", data);
        destroyPlayerInternal("switch", false);
    }

    private void emitSelectSourceUrl(String url) {
        JSObject data = new JSObject();
        data.put("type", "selectSource");
        data.put("url", url);
        data.put("currentTime", currentTimeSec);
        notifyListeners("ytEvent", data);
        destroyPlayerInternal("selectSource", false);
    }

    private void emitSelectServer(String serverId) {
        JSObject data = new JSObject();
        data.put("type", "selectServer");
        data.put("serverId", serverId);
        data.put("currentTime", currentTimeSec);
        notifyListeners("ytEvent", data);
        destroyPlayerInternal("selectServer", false);
    }

    private void emitNextEpisode() {
        JSObject data = new JSObject();
        data.put("type", "nextEpisode");
        data.put("currentTime", currentTimeSec);
        notifyListeners("ytEvent", data);
        destroyPlayerInternal("nextEpisode", false);
    }

    private void updateQualityLabel() {
        if (qualityLabelView == null) return;
        String lbl = "Auto";
        for (QualityItem qi : availableQualities) {
            if (qi.id.equals(currentQuality)) {
                lbl = qi.label;
                break;
            }
        }
        qualityLabelView.setText(lbl);
    }

    private void destroyPlayerInternal(String closeReason, boolean emitClosed) {
        if (closing && closeReason == null) return;
        closing = true;
        mainHandler.removeCallbacks(autoHideRunnable);
        double lastTime = currentTimeSec;

        if (ytWebView != null) {
            try {
                ytWebView.removeJavascriptInterface("SSYT");
                ytWebView.stopLoading();
                ytWebView.loadUrl("about:blank");
                ViewGroup p = (ViewGroup) ytWebView.getParent();
                if (p != null) p.removeView(ytWebView);
                ytWebView.destroy();
            } catch (Exception ignored) {}
            ytWebView = null;
        }
        if (rootLayout != null) {
            try {
                ViewGroup p = (ViewGroup) rootLayout.getParent();
                if (p != null) p.removeView(rootLayout);
            } catch (Exception ignored) {}
            rootLayout = null;
        }
        topBar = null;
        leftCol = null;
        rightCol = null;
        bottomBar = null;
        transportWrap = null;
        subScroll = null;
        subPanel = null;
        statusBar = null;
        titleView = null;
        timeView = null;
        statusTextView = null;
        playPauseBtn = null;
        playPauseIcon = null;
        playPauseFallback = null;
        muteBtn = null;
        muteIcon = null;
        muteFallback = null;
        seekBar = null;
        volumeBar = null;
        qualityLabelView = null;

        if (emitClosed) {
            JSObject data = new JSObject();
            data.put("type", "closed");
            data.put("reason", closeReason == null ? "back" : closeReason);
            data.put("currentTime", lastTime);
            notifyListeners("ytEvent", data);
        }
    }

    private void seekRelative(double delta) {
        double next = Math.max(0, currentTimeSec + delta);
        if (durationSec > 0) next = Math.min(durationSec, next);
        currentTimeSec = next;
        execPlayerJs("window.__ssYt && window.__ssYt.seek(" + next + ");");
        updateTimeAndSeekUi();
    }

    private void execPlayerJs(String js) {
        mainHandler.post(() -> {
            if (ytWebView != null) {
                try { ytWebView.evaluateJavascript(js, null); } catch (Exception ignored) {}
            }
        });
    }

    private void openYouTubeExternal(String videoId) {
        try {
            Activity activity = getActivity();
            if (activity == null) return;
            Intent intent = new Intent(Intent.ACTION_VIEW,
                    Uri.parse("https://www.youtube.com/watch?v=" + sanitizeVideoId(videoId)));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(intent);
        } catch (Exception ignored) {}
    }

    private String formatTitle() {
        String mode = bareMode ? " [Bare]" : "";
        return (isPlaying ? "Playing" : "Paused") + " | " + currentTitle + mode;
    }

    private void updatePlayPauseIcon() {
        if (playPauseIcon != null) {
            Bitmap bmp = loadAssetBitmap(playPauseIcon.getContext(), isPlaying ? ICON_PAUSE : ICON_PLAY);
            if (bmp != null) {
                playPauseIcon.setImageBitmap(bmp);
                playPauseIcon.setVisibility(View.VISIBLE);
                if (playPauseFallback != null) playPauseFallback.setVisibility(View.GONE);
                return;
            }
        }
        if (playPauseFallback != null) {
            playPauseFallback.setText(isPlaying ? "❚❚" : "▶");
            playPauseFallback.setVisibility(View.VISIBLE);
        }
    }

    private void updateMuteIcon() {
        if (muteIcon != null) {
            Bitmap bmp = loadAssetBitmap(muteIcon.getContext(), isMuted ? ICON_VOL_MUTE : ICON_VOL_UP);
            if (bmp != null) {
                muteIcon.setImageBitmap(bmp);
                muteIcon.setVisibility(View.VISIBLE);
                if (muteFallback != null) muteFallback.setVisibility(View.GONE);
                return;
            }
        }
        if (muteFallback != null) {
            muteFallback.setText(isMuted ? "✕" : "♪");
            muteFallback.setVisibility(View.VISIBLE);
        }
    }

    private void updateTimeAndSeekUi() {
        if (timeView != null) {
            timeView.setText(formatTime(currentTimeSec) + " / " + formatTime(durationSec));
        }
        if (seekBar != null && !userSeeking) {
            int progress = durationSec > 0
                    ? (int) Math.max(0, Math.min(1000, Math.round((currentTimeSec / durationSec) * 1000.0)))
                    : 0;
            seekBar.setProgress(progress);
        }
        updatePlayPauseIcon();
        if (titleView != null) {
            titleView.setText(formatTitle());
        }
    }

    private class YtBridge {
        @JavascriptInterface
        public void postMessage(String rawJson) {
            if (rawJson == null || rawJson.isEmpty()) return;
            mainHandler.post(() -> {
                if (closing || rootLayout == null) return;
                try {
                    JSONObject obj = new JSONObject(rawJson);
                    String type = obj.optString("type", "");
                    JSObject ev = new JSObject();
                    ev.put("type", type);

                    if ("ready".equals(type)) {
                        double dur = obj.optDouble("duration", 0);
                        if (dur > 0) durationSec = dur;
                        ev.put("duration", durationSec);
                        recordDiag("ready", "dur=" + Math.round(durationSec) + "s ref=" + obj.optString("referrer", ""), true);
                        if (statusBar != null) statusBar.setVisibility(View.GONE);
                        if (transportWrap != null && openPanel.isEmpty()) transportWrap.setVisibility(View.VISIBLE);
                        updateTimeAndSeekUi();
                        scheduleAutoHide();
                    } else if ("state".equals(type)) {
                        String st = obj.optString("state", "");
                        double ct = obj.optDouble("currentTime", currentTimeSec);
                        double dur = obj.optDouble("duration", durationSec);
                        if (ct >= 0) currentTimeSec = ct;
                        if (dur > 0) durationSec = dur;
                        if ("playing".equals(st)) {
                            isPlaying = true;
                            if (statusBar != null) statusBar.setVisibility(View.GONE);
                            if (transportWrap != null && openPanel.isEmpty()) transportWrap.setVisibility(View.VISIBLE);
                            scheduleAutoHide();
                        } else if ("paused".equals(st) || "ended".equals(st)) {
                            isPlaying = false;
                            setChromeVisible(true, false);
                        }
                        ev.put("state", st);
                        ev.put("currentTime", currentTimeSec);
                        ev.put("duration", durationSec);
                        updateTimeAndSeekUi();
                    } else if ("time".equals(type)) {
                        double ct = obj.optDouble("currentTime", currentTimeSec);
                        double dur = obj.optDouble("duration", durationSec);
                        int ps = obj.optInt("state", -1);
                        if (ct >= 0) currentTimeSec = ct;
                        if (dur > 0) durationSec = dur;
                        if (ps == 1 && !isPlaying) {
                            isPlaying = true;
                            if (statusBar != null) statusBar.setVisibility(View.GONE);
                            scheduleAutoHide();
                        }
                        ev.put("currentTime", currentTimeSec);
                        ev.put("duration", durationSec);
                        ev.put("state", ps);
                        updateTimeAndSeekUi();
                    } else if ("qualities".equals(type)) {
                        String cur = obj.optString("current", "auto");
                        JSONArray arr = obj.optJSONArray("levels");
                        availableQualities.clear();
                        JSArray jsLevels = new JSArray();
                        if (arr != null) {
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject l = arr.optJSONObject(i);
                                if (l == null) continue;
                                String id = l.optString("id", "auto");
                                String label = l.optString("label", id);
                                availableQualities.add(new QualityItem(id, label));
                                jsLevels.put(new JSObject().put("id", id).put("label", label));
                            }
                        }
                        currentQuality = cur;
                        updateQualityLabel();
                        ev.put("current", cur);
                        ev.put("levels", jsLevels);
                        if ("quality".equals(openPanel)) renderSubPanel();
                    } else if ("error".equals(type)) {
                        String code = String.valueOf(obj.opt("code"));
                        double ct = obj.optDouble("currentTime", currentTimeSec);
                        isPlaying = false;
                        ev.put("code", code);
                        ev.put("currentTime", ct);
                        recordDiag("error", "code=" + code + " t=" + String.format(Locale.US, "%.1f", ct) + "s ref=" + obj.optString("referrer", "") + " src=" + shortenUrl(obj.optString("iframeSrc", "")), true);
                        showErrorInBottomBar("YouTube stopped (" + code + ") at " + formatTime(ct));
                        updateTimeAndSeekUi();
                    }
                    notifyListeners("ytEvent", ev);
                } catch (Exception ignored) {}
            });
        }
    }

    private static String buildPlayerHtml(String videoId, String appUrl, boolean autoPlay, int startAt) {
        String safeVid = sanitizeVideoId(videoId);
        String safeOrigin = appUrl.replace("'", "");
        return "<!doctype html>\n"
                + "<html><head>\n"
                + "<meta charset=\"utf-8\">\n"
                + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no\">\n"
                + "<meta name=\"referrer\" content=\"strict-origin-when-cross-origin\">\n"
                + "<style>html,body,#p{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style>\n"
                + "</head><body>\n"
                + "<div id=\"p\"></div>\n"
                + "<script>\n"
                + "var player=null,ready=false,lastCt=-1,lastDur=-1,lastPs=-99,lastQ='';\n"
                + "window.__ssTargetRate=1;\n"
                + "var QL={auto:'Auto',highres:'4K+',hd2160:'2160p',hd1440:'1440p',hd1080:'1080p',hd720:'720p',large:'480p',medium:'360p',small:'240p',tiny:'144p'};\n"
                + "function emit(obj){try{if(window.SSYT&&window.SSYT.postMessage)window.SSYT.postMessage(JSON.stringify(obj));}catch(e){}}\n"
                + "function getSrc(){try{var f=player&&player.getIframe&&player.getIframe();return f?f.src:'';}catch(e){return '';}}\n"
                + "function enforceRate(){try{if(player&&player.getPlaybackRate&&Math.abs(Number(player.getPlaybackRate())-window.__ssTargetRate)>0.01){player.setPlaybackRate(window.__ssTargetRate);}}catch(e){}}\n"
                + "function syncQ(){try{if(!player||!player.getAvailableQualityLevels)return;var lv=player.getAvailableQualityLevels()||[];if(!lv.length)return;var cur=String(player.getPlaybackQuality()||'auto');var m=['auto'].concat(lv.filter(function(q){return q&&q!=='auto';}));var k=m.join(',')+'|'+cur;if(k===lastQ)return;lastQ=k;emit({type:'qualities',current:cur,levels:m.map(function(q){return {id:q,label:QL[q]||q};})});}catch(e){}}\n"
                + "window.__ssYt={\n"
                + "  play:function(){try{player&&player.playVideo();enforceRate();}catch(e){}},\n"
                + "  pause:function(){try{player&&player.pauseVideo();}catch(e){}},\n"
                + "  seek:function(t){try{player&&player.seekTo(Math.max(0,Number(t)||0),true);}catch(e){}},\n"
                + "  volume:function(v){try{player&&player.setVolume(Math.max(0,Math.min(100,Math.round((Number(v)||0)*100))));}catch(e){}},\n"
                + "  mute:function(m){try{if(m)player&&player.mute();else player&&player.unMute();}catch(e){}},\n"
                + "  rate:function(r){try{var next=Number(r)||1;window.__ssTargetRate=next;player&&player.setPlaybackRate(next);}catch(e){}},\n"
                + "  captions:function(on){try{if(!player)return;if(on){player.loadModule&&player.loadModule('captions');player.loadModule&&player.loadModule('cc');}else{player.unloadModule&&player.unloadModule('captions');player.unloadModule&&player.unloadModule('cc');}}catch(e){}},\n"
                + "  quality:function(q){try{if(!player)return;if(q==='auto')player.setPlaybackQuality('default');else{if(player.setPlaybackQualityRange)player.setPlaybackQualityRange(q,q);player.setPlaybackQuality(q);}setTimeout(syncQ,250);}catch(e){}}\n"
                + "};\n"
                + "function onYouTubeIframeAPIReady(){\n"
                + "  player=new YT.Player('p',{\n"
                + "    width:'100%',height:'100%',videoId:'" + safeVid + "',\n"
                + "    playerVars:{autoplay:" + (autoPlay ? 1 : 0) + ",controls:0,playsinline:1,rel:0,modestbranding:1,iv_load_policy:3,start:" + startAt + ",origin:'" + safeOrigin + "'},\n"
                + "    events:{\n"
                + "      onReady:function(e){ready=true;var d=Number(e.target.getDuration()||0);lastDur=d;enforceRate();emit({type:'ready',duration:d,referrer:document.referrer||'',iframeSrc:getSrc()});syncQ();if(" + (autoPlay ? "true" : "false") + ")try{e.target.playVideo();}catch(x){}},\n"
                + "      onPlaybackRateChange:function(){enforceRate();},\n"
                + "      onPlaybackQualityChange:function(){syncQ();},\n"
                + "      onStateChange:function(e){var s=e.data;if(s===1){enforceRate();syncQ();emit({type:'state',state:'playing',duration:Number(player.getDuration()||0),currentTime:Number(player.getCurrentTime()||0)});}else if(s===2){emit({type:'state',state:'paused',currentTime:Number(player.getCurrentTime()||0)});}else if(s===3){emit({type:'state',state:'buffering'});}else if(s===0){emit({type:'state',state:'ended'});}},\n"
                + "      onError:function(e){var ct=0;try{ct=Number(player.getCurrentTime()||0);}catch(x){}emit({type:'error',code:e&&e.data,currentTime:ct,referrer:document.referrer||'',iframeSrc:getSrc()});}\n"
                + "    }\n"
                + "  });\n"
                + "  setInterval(function(){if(!ready||!player)return;try{var ct=Number(player.getCurrentTime()||0);var d=Number(player.getDuration()||0);var ps=Number(player.getPlayerState());if(ps===1)enforceRate();if(ps!==lastPs||Math.abs(ct-lastCt)>=0.4||(d>0&&Math.abs(d-lastDur)>0.5)){lastPs=ps;lastCt=ct;lastDur=d;emit({type:'time',currentTime:ct,duration:d,state:ps});}}catch(e){}},500);\n"
                + "}\n"
                + "</script>\n"
                + "<script src=\"https://www.youtube.com/iframe_api\" onerror=\"emit({type:'error',code:'api_load_failed',currentTime:0,referrer:document.referrer||'',iframeSrc:''})\"></script>\n"
                + "</body></html>";
    }

    private static String buildBareTestHtml(String videoId, String appUrl, int startAt) {
        String safeVid = sanitizeVideoId(videoId);
        String safeOrigin = appUrl.replace("'", "");
        return "<!doctype html>\n"
                + "<html><head>\n"
                + "<meta charset=\"utf-8\">\n"
                + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n"
                + "<meta name=\"referrer\" content=\"strict-origin-when-cross-origin\">\n"
                + "<style>html,body,#p{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style>\n"
                + "</head><body>\n"
                + "<div id=\"p\"></div>\n"
                + "<script>\n"
                + "var player=null;\n"
                + "function emit(obj){try{if(window.SSYT&&window.SSYT.postMessage)window.SSYT.postMessage(JSON.stringify(obj));}catch(e){}}\n"
                + "function getSrc(){try{var f=player&&player.getIframe&&player.getIframe();return f?f.src:'';}catch(e){return '';}}\n"
                + "function onYouTubeIframeAPIReady(){\n"
                + "  player=new YT.Player('p',{\n"
                + "    width:'100%',height:'100%',videoId:'" + safeVid + "',\n"
                + "    playerVars:{controls:1,playsinline:1,start:" + startAt + ",origin:'" + safeOrigin + "'},\n"
                + "    events:{\n"
                + "      onReady:function(e){emit({type:'ready',duration:Number(e.target.getDuration()||0),referrer:document.referrer||'',iframeSrc:getSrc()});},\n"
                + "      onError:function(e){var ct=0;try{ct=Number(player.getCurrentTime()||0);}catch(x){}emit({type:'error',code:e&&e.data,currentTime:ct,referrer:document.referrer||'',iframeSrc:getSrc()});}\n"
                + "    }\n"
                + "  });\n"
                + "}\n"
                + "</script>\n"
                + "<script src=\"https://www.youtube.com/iframe_api\" onerror=\"emit({type:'error',code:'api_load_failed',currentTime:0,referrer:document.referrer||'',iframeSrc:''})\"></script>\n"
                + "</body></html>";
    }

    private static Bitmap loadAssetBitmap(Context ctx, String path) {
        try (InputStream is = ctx.getAssets().open(path)) {
            return BitmapFactory.decodeStream(is);
        } catch (Exception e) {
            Log.e(TAG, "icon failed to load: " + path, e);
            return null;
        }
    }

    private void openYouTubeCastMenu(final Context ctx) {
        final String[] options = new String[] {
            "Open in YouTube App (Cast to TV)",
            "Screen Mirror (System Cast / Miracast)"
        };
        try {
            new AlertDialog.Builder(ctx)
                .setTitle("Cast YouTube")
                .setItems(options, (dialog, which) -> {
                    if (which == 0) {
                        String vid = currentVideoId;
                        if (vid != null && !vid.isEmpty()) {
                            try {
                                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse("https://www.youtube.com/watch?v=" + Uri.encode(vid)));
                                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                ctx.startActivity(i);
                            } catch (Exception ignored) {}
                        }
                    } else {
                        String[] actions = new String[] {
                            Settings.ACTION_CAST_SETTINGS,
                            "android.settings.WIFI_DISPLAY_SETTINGS",
                            Settings.ACTION_DISPLAY_SETTINGS,
                            Settings.ACTION_SETTINGS
                        };
                        for (String action : actions) {
                            try {
                                Intent i = new Intent(action);
                                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                ctx.startActivity(i);
                                return;
                            } catch (Exception ignored) {}
                        }
                    }
                })
                .setNegativeButton("Cancel", null)
                .show();
        } catch (Exception ignored) {}
    }

    private static View makeVectorIconBtn(Context ctx, final String kind, int boxDp, final int iconDp) {
        FrameLayout wrap = new FrameLayout(ctx);
        int box = dp(ctx, boxDp);
        wrap.setMinimumWidth(box);
        wrap.setMinimumHeight(box);
        wrap.setLayoutParams(new LinearLayout.LayoutParams(box, box));
        wrap.setBackground(makeFocusableRoundBg(ctx, Color.TRANSPARENT, Color.parseColor("#33FFFFFF")));
        wrap.setClickable(true);
        wrap.setFocusable(true);

        View icon = new View(ctx) {
            private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            private final Path path = new Path();

            @Override
            protected void onDraw(Canvas canvas) {
                super.onDraw(canvas);
                float w = getWidth();
                float h = getHeight();
                if (w <= 0 || h <= 0) return;
                paint.setColor(COLOR_TEXT);
                if ("cast".equals(kind)) {
                    paint.setStyle(Paint.Style.STROKE);
                    paint.setStrokeWidth(Math.max(2f, h * 0.09f));
                    paint.setStrokeCap(Paint.Cap.ROUND);
                    paint.setStrokeJoin(Paint.Join.ROUND);
                    float p = w * 0.08f;
                    // TV outline with open bottom-left corner
                    path.reset();
                    path.moveTo(p, h * 0.36f);
                    path.lineTo(p, h * 0.16f);
                    path.lineTo(w - p, h * 0.16f);
                    path.lineTo(w - p, h * 0.84f);
                    path.lineTo(w * 0.56f, h * 0.84f);
                    canvas.drawPath(path, paint);
                    // Cast arcs
                    canvas.drawArc(p - w * 0.22f, h * 0.58f, p + w * 0.22f, h * 1.02f, -90f, 90f, false, paint);
                    canvas.drawArc(p - w * 0.40f, h * 0.40f, p + w * 0.40f, h * 1.20f, -90f, 90f, false, paint);
                    paint.setStyle(Paint.Style.FILL);
                    canvas.drawCircle(p + w * 0.04f, h * 0.80f, Math.max(2f, h * 0.06f), paint);
                } else if ("servers".equals(kind)) {
                    // Stacked server rack icon (matches FontAwesome fa-server)
                    paint.setStyle(Paint.Style.STROKE);
                    paint.setStrokeWidth(Math.max(2f, h * 0.1f));
                    float padX = w * 0.08f;
                    float gap = h * 0.12f;
                    float boxH = (h - gap * 3f) / 2f;
                    canvas.drawRoundRect(padX, gap, w - padX, gap + boxH, h * 0.1f, h * 0.1f, paint);
                    canvas.drawRoundRect(padX, gap * 2f + boxH, w - padX, gap * 2f + boxH * 2f, h * 0.1f, h * 0.1f, paint);
                    paint.setStyle(Paint.Style.FILL);
                    float dotR = Math.max(1.8f, h * 0.055f);
                    canvas.drawCircle(w * 0.72f, gap + boxH / 2f, dotR, paint);
                    canvas.drawCircle(w * 0.72f, gap * 2f + boxH * 1.5f, dotR, paint);
                } else {
                    // Stacked layers icon (matches FontAwesome fa-layer-group)
                    paint.setStyle(Paint.Style.STROKE);
                    paint.setStrokeWidth(Math.max(2f, h * 0.1f));
                    paint.setStrokeJoin(Paint.Join.ROUND);
                    paint.setStrokeCap(Paint.Cap.ROUND);
                    path.reset();
                    path.moveTo(w * 0.5f, h * 0.12f);
                    path.lineTo(w * 0.90f, h * 0.34f);
                    path.lineTo(w * 0.5f, h * 0.54f);
                    path.lineTo(w * 0.10f, h * 0.34f);
                    path.close();
                    canvas.drawPath(path, paint);
                    path.reset();
                    path.moveTo(w * 0.12f, h * 0.56f);
                    path.lineTo(w * 0.5f, h * 0.74f);
                    path.lineTo(w * 0.88f, h * 0.56f);
                    canvas.drawPath(path, paint);
                    path.reset();
                    path.moveTo(w * 0.12f, h * 0.74f);
                    path.lineTo(w * 0.5f, h * 0.90f);
                    path.lineTo(w * 0.88f, h * 0.74f);
                    canvas.drawPath(path, paint);
                }
            }
        };
        int sz = dp(ctx, iconDp);
        wrap.addView(icon, new FrameLayout.LayoutParams(sz, sz, Gravity.CENTER));
        return wrap;
    }

    private static View makeImageIconBtn(
            Context ctx,
            String assetPath,
            String fallbackGlyph,
            int boxDp,
            int iconDp,
            ImageView[] outIv,
            TextView[] outFb
    ) {
        FrameLayout wrap = new FrameLayout(ctx);
        int box = dp(ctx, boxDp);
        wrap.setMinimumWidth(box);
        wrap.setMinimumHeight(box);
        wrap.setLayoutParams(new LinearLayout.LayoutParams(box, box));
        wrap.setBackground(makeFocusableRoundBg(ctx, Color.TRANSPARENT, Color.parseColor("#33FFFFFF")));
        wrap.setClickable(true);
        wrap.setFocusable(true);

        ImageView iv = new ImageView(ctx);
        iv.setScaleType(ImageView.ScaleType.FIT_CENTER);
        iv.setColorFilter(COLOR_TEXT, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams ilp = new FrameLayout.LayoutParams(dp(ctx, iconDp), dp(ctx, iconDp), Gravity.CENTER);

        TextView fb = new TextView(ctx);
        fb.setText(fallbackGlyph);
        fb.setTextColor(COLOR_TEXT);
        fb.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        fb.setTypeface(Typeface.DEFAULT_BOLD);
        fb.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams flp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER);

        Bitmap bmp = loadAssetBitmap(ctx, assetPath);
        if (bmp != null) {
            iv.setImageBitmap(bmp);
            iv.setVisibility(View.VISIBLE);
            fb.setVisibility(View.GONE);
        } else {
            iv.setVisibility(View.GONE);
            fb.setVisibility(View.VISIBLE);
        }

        wrap.addView(iv, ilp);
        wrap.addView(fb, flp);
        if (outIv != null && outIv.length > 0) outIv[0] = iv;
        if (outFb != null && outFb.length > 0) outFb[0] = fb;
        return wrap;
    }

    private static TextView makeTextIconBtn(Context ctx, String text, int sp, int boxDp) {
        TextView btn = new TextView(ctx);
        btn.setText(text);
        btn.setTextColor(COLOR_TEXT);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setGravity(Gravity.CENTER);
        int box = dp(ctx, boxDp);
        btn.setMinimumWidth(box);
        btn.setMinimumHeight(box);
        btn.setBackground(makeFocusableRoundBg(ctx, Color.TRANSPARENT, Color.parseColor("#33FFFFFF")));
        btn.setClickable(true);
        btn.setFocusable(true);
        return btn;
    }

    private static TextView makePanelLabel(Context ctx, String text) {
        TextView tv = new TextView(ctx);
        tv.setText(text);
        tv.setTextColor(COLOR_MUTED);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        return tv;
    }

    private static TextView makeChip(Context ctx, String text, boolean active) {
        TextView btn = new TextView(ctx);
        btn.setText(text);
        btn.setTextColor(COLOR_TEXT);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setGravity(Gravity.CENTER);
        btn.setPadding(dp(ctx, 10), dp(ctx, 4), dp(ctx, 10), dp(ctx, 4));
        btn.setBackground(makeFocusableBg(ctx, active ? COLOR_ACCENT : COLOR_SURFACE, active ? COLOR_ACCENT_SOFT : Color.parseColor("#33FFFFFF")));
        btn.setClickable(true);
        btn.setFocusable(true);
        return btn;
    }

    private static TextView makeAccentChip(Context ctx, String text) {
        return makeChip(ctx, text, true);
    }

    private static boolean isImportantYtUrl(String url) {
        if (url == null) return false;
        String l = url.toLowerCase(Locale.ROOT);
        return l.contains("googlevideo.com") || l.contains("youtube.com/embed") || l.contains("iframe_api") || l.contains("player_api");
    }

    private static String shortenUrl(String url) {
        if (url == null) return "";
        if (url.length() <= 140) return url;
        return url.substring(0, 140) + "...";
    }

    private static String sanitizeVideoId(String raw) {
        if (raw == null) return "";
        return raw.replaceAll("[^A-Za-z0-9_-]", "");
    }

    private static String formatTime(double seconds) {
        long s = (seconds > 0 && !Double.isNaN(seconds) && !Double.isInfinite(seconds)) ? (long) seconds : 0L;
        long h = s / 3600L;
        long m = (s % 3600L) / 60L;
        long sec = s % 60L;
        if (h > 0) return String.format(Locale.US, "%d:%02d:%02d", h, m, sec);
        return String.format(Locale.US, "%02d:%02d", m, sec);
    }

    private static int dp(Context ctx, int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, ctx.getResources().getDisplayMetrics()));
    }

    private static LinearLayout.LayoutParams marginLp(int l, int t, int r, int b) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMargins(l, t, r, b);
        return lp;
    }

    private static LinearLayout.LayoutParams marginLpSize(int w, int h, int l, int t, int r, int b) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(w, h);
        lp.setMargins(l, t, r, b);
        return lp;
    }

    private static LinearLayout.LayoutParams marginLpMatch(int l, int t, int r, int b) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.setMargins(l, t, r, b);
        return lp;
    }

    private static View makeDivider(Context ctx) {
        View v = new View(ctx);
        v.setBackgroundColor(COLOR_BORDER);
        v.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 1));
        return v;
    }

    private static StateListDrawable makeFocusableRoundBg(Context ctx, int normalColor, int focusedColor) {
        GradientDrawable normal = new GradientDrawable();
        normal.setShape(GradientDrawable.OVAL);
        normal.setColor(normalColor);

        GradientDrawable focused = new GradientDrawable();
        focused.setShape(GradientDrawable.OVAL);
        focused.setColor(focusedColor);
        focused.setStroke(dp(ctx, 2), COLOR_ACCENT);

        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_focused}, focused);
        states.addState(new int[]{android.R.attr.state_pressed}, focused);
        states.addState(new int[]{}, normal);
        return states;
    }

    private static StateListDrawable makeFocusableBg(Context ctx, int normalColor, int focusedColor) {
        GradientDrawable normal = new GradientDrawable();
        normal.setColor(normalColor);
        normal.setCornerRadius(dp(ctx, 14));

        GradientDrawable focused = new GradientDrawable();
        focused.setColor(focusedColor);
        focused.setCornerRadius(dp(ctx, 14));
        focused.setStroke(dp(ctx, 1), COLOR_TEXT);

        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_focused}, focused);
        states.addState(new int[]{android.R.attr.state_pressed}, focused);
        states.addState(new int[]{}, normal);
        return states;
    }
}

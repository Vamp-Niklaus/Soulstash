package app.soul.soulstash;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.TextView;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Dedicated native WebView player for YouTube IFrame API.
 *
 * Key design choices:
 * - Separate WebView using default Android System WebView User-Agent (no desktop overrideUserAgent).
 * - No shouldInterceptRequest interception, proxy, or sniffer hooks.
 * - Uses loadDataWithBaseURL("https://<applicationId>/", ...) so YouTube sees the real app Referer/origin
 *   without changing Capacitor's hostname (preserving localStorage).
 * - Strictly non-overlapping ONE UI chrome: top bar above and bottom bar below the WebView.
 *   ZERO views, controls, spinners, or error cards are ever drawn on top of the YouTube player.
 */
@CapacitorPlugin(name = "YouTubePlayer")
public class YouTubePlayerPlugin extends Plugin {
    private static final int COLOR_BG = Color.parseColor("#000000");
    private static final int COLOR_BAR = Color.parseColor("#090A0C");
    private static final int COLOR_SURFACE = Color.parseColor("#1A1D24");
    private static final int COLOR_SURFACE_FOCUS = Color.parseColor("#2563EB");
    private static final int COLOR_ACCENT = Color.parseColor("#3B82F6");
    private static final int COLOR_TEXT = Color.parseColor("#FFFFFF");
    private static final int COLOR_MUTED = Color.parseColor("#A1A1AA");
    private static final int COLOR_WARN = Color.parseColor("#FCD34D");
    private static final int COLOR_BORDER = Color.parseColor("#272A32");

    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private LinearLayout rootLayout;
    private WebView ytWebView;
    private TextView titleView;
    private TextView qualityBtn;
    private TextView playPauseBtn;
    private TextView timeView;
    private TextView muteBtn;
    private TextView nextSourceBtn;
    private TextView statusTextView;
    private LinearLayout statusBar;
    private LinearLayout qualityStrip;
    private SeekBar seekBar;

    private String currentVideoId = "";
    private String currentTitle = "";
    private boolean hasAlternatives = false;
    private boolean isPlaying = false;
    private boolean isMuted = false;
    private boolean userSeeking = false;
    private boolean closing = false;
    private double currentTimeSec = 0;
    private double durationSec = 0;
    private String currentQuality = "auto";
    private final List<QualityItem> availableQualities = new ArrayList<>();

    private static class QualityItem {
        final String id;
        final String label;
        QualityItem(String id, String label) {
            this.id = id;
            this.label = label;
        }
    }

    @PluginMethod
    public void open(PluginCall call) {
        final String videoId = sanitizeVideoId(call.getString("videoId", ""));
        final String title = call.getString("title", "YouTube");
        final boolean autoPlay = Boolean.TRUE.equals(call.getBoolean("autoPlay", true));
        final int startAt = Math.max(0, call.getInt("startAt", 0));
        final boolean alts = Boolean.TRUE.equals(call.getBoolean("hasAlternatives", false));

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
            isPlaying = autoPlay;
            isMuted = false;
            currentTimeSec = startAt;
            durationSec = 0;
            currentQuality = "auto";
            availableQualities.clear();

            buildAndAttachUi(activity, videoId, autoPlay, startAt);
            call.resolve(new JSObject().put("ok", true));
        });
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
        mainHandler.post(this::updateMuteLabel);
        execPlayerJs("window.__ssYt && window.__ssYt.mute(" + (muted ? "true" : "false") + ");");
        call.resolve();
    }

    @PluginMethod
    public void setPlaybackRate(PluginCall call) {
        double rate = Math.max(0.25, Math.min(2.0, call.getDouble("rate", 1.0)));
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
        mainHandler.post(this::renderQualityControls);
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
        if (ytWebView != null) {
            execPlayerJs("window.__ssYt && window.__ssYt.pause();");
        }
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
            public boolean dispatchKeyEvent(KeyEvent event) {
                if (event.getKeyCode() == KeyEvent.KEYCODE_BACK && event.getAction() == KeyEvent.ACTION_UP) {
                    if (qualityStrip != null && qualityStrip.getVisibility() == View.VISIBLE) {
                        qualityStrip.setVisibility(View.GONE);
                        return true;
                    }
                    destroyPlayerInternal("back", true);
                    return true;
                }
                return super.dispatchKeyEvent(event);
            }
        };
        rootLayout.setOrientation(LinearLayout.VERTICAL);
        rootLayout.setBackgroundColor(COLOR_BG);
        rootLayout.setClickable(true);
        rootLayout.setFocusable(true);
        rootLayout.setFocusableInTouchMode(true);
        rootLayout.setFitsSystemWindows(true);

        // ============================================================
        // 1. TOP BAR — strictly ABOVE the YouTube WebView (no overlap)
        // ============================================================
        LinearLayout topBar = new LinearLayout(ctx);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setBackgroundColor(COLOR_BAR);
        topBar.setPadding(dp(ctx, 10), dp(ctx, 6), dp(ctx, 10), dp(ctx, 6));

        TextView backBtn = makePillButton(ctx, "←", true);
        backBtn.setContentDescription("Back");
        backBtn.setOnClickListener(v -> destroyPlayerInternal("back", true));
        topBar.addView(backBtn, marginLp(dp(ctx, 0), 0, dp(ctx, 8), 0));

        titleView = new TextView(ctx);
        titleView.setTextColor(COLOR_TEXT);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        titleView.setText(formatTitle());
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        topBar.addView(titleView, titleLp);

        qualityBtn = makePillButton(ctx, "Auto", false);
        qualityBtn.setContentDescription("Quality");
        qualityBtn.setOnClickListener(v -> {
            if (qualityStrip != null) {
                boolean show = qualityStrip.getVisibility() != View.VISIBLE;
                qualityStrip.setVisibility(show ? View.VISIBLE : View.GONE);
                if (show) renderQualityControls();
            }
        });
        topBar.addView(qualityBtn, marginLp(dp(ctx, 6), 0, dp(ctx, 6), 0));

        TextView openYtTopBtn = makePillButton(ctx, "YouTube ↗", false);
        openYtTopBtn.setContentDescription("Open in YouTube");
        openYtTopBtn.setOnClickListener(v -> openYouTubeExternal(currentVideoId));
        topBar.addView(openYtTopBtn);

        rootLayout.addView(topBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        rootLayout.addView(makeDivider(ctx));

        // ============================================================
        // 2. MIDDLE BAND — PURE YouTube WebView (ZERO overlays!)
        // ============================================================
        FrameLayout playerFrame = new FrameLayout(ctx);
        playerFrame.setBackgroundColor(COLOR_BG);

        ytWebView = new WebView(ctx);
        ytWebView.setBackgroundColor(COLOR_BG);
        WebSettings ws = ytWebView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);
        ws.setDatabaseEnabled(true);
        ws.setSupportMultipleWindows(false);
        ws.setJavaScriptCanOpenWindowsAutomatically(false);
        // Intentionally DO NOT call ws.setUserAgentString(...) — keep default Android System WebView UA!
        // Intentionally DO NOT set shouldInterceptRequest(...) — keep requests untouched!

        ytWebView.setWebChromeClient(new WebChromeClient() {
            @Override
            public Bitmap getDefaultVideoPoster() {
                return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage msg) {
                return super.onConsoleMessage(msg);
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
        });
        ytWebView.addJavascriptInterface(new YtBridge(), "SSYT");

        playerFrame.addView(ytWebView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        rootLayout.addView(playerFrame, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // ============================================================
        // 3. BOTTOM BAR — strictly BELOW the YouTube WebView (no overlap)
        // ============================================================
        rootLayout.addView(makeDivider(ctx));
        LinearLayout bottomBar = new LinearLayout(ctx);
        bottomBar.setOrientation(LinearLayout.VERTICAL);
        bottomBar.setBackgroundColor(COLOR_BAR);
        bottomBar.setPadding(dp(ctx, 10), dp(ctx, 4), dp(ctx, 10), dp(ctx, 8));

        // Inline quality strip (only visible inside bottom bar, NEVER over video)
        qualityStrip = new LinearLayout(ctx);
        qualityStrip.setOrientation(LinearLayout.HORIZONTAL);
        qualityStrip.setGravity(Gravity.CENTER_VERTICAL);
        qualityStrip.setPadding(0, dp(ctx, 4), 0, dp(ctx, 6));
        qualityStrip.setVisibility(View.GONE);
        bottomBar.addView(qualityStrip, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Inline status / error row (only visible inside bottom bar, NEVER over video)
        statusBar = new LinearLayout(ctx);
        statusBar.setOrientation(LinearLayout.HORIZONTAL);
        statusBar.setGravity(Gravity.CENTER_VERTICAL);
        statusBar.setPadding(dp(ctx, 2), dp(ctx, 2), dp(ctx, 2), dp(ctx, 6));
        statusBar.setVisibility(View.GONE);

        statusTextView = new TextView(ctx);
        statusTextView.setTextColor(COLOR_WARN);
        statusTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        statusTextView.setSingleLine(true);
        statusTextView.setEllipsize(TextUtils.TruncateAt.END);
        statusBar.addView(statusTextView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView errOpenYt = makeAccentButton(ctx, "Open in YouTube");
        errOpenYt.setOnClickListener(v -> openYouTubeExternal(currentVideoId));
        statusBar.addView(errOpenYt, marginLp(dp(ctx, 6), 0, dp(ctx, 4), 0));

        if (hasAlternatives) {
            TextView errNextSrc = makePillButton(ctx, "Try next source", false);
            errNextSrc.setOnClickListener(v -> emitSwitchSource());
            statusBar.addView(errNextSrc);
        }
        bottomBar.addView(statusBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // ONE UI SeekBar (#3B82F6)
        seekBar = new SeekBar(ctx);
        seekBar.setMax(1000);
        seekBar.setProgressTintList(ColorStateList.valueOf(COLOR_ACCENT));
        seekBar.setThumbTintList(ColorStateList.valueOf(COLOR_ACCENT));
        seekBar.setProgressBackgroundTintList(ColorStateList.valueOf(Color.parseColor("#4DFFFFFF")));
        seekBar.setFocusable(true);
        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar sb, int progress, boolean fromUser) {
                if (fromUser && durationSec > 0) {
                    double target = (progress / 1000.0) * durationSec;
                    timeView.setText(formatTime(target) + " / " + formatTime(durationSec));
                }
            }
            @Override
            public void onStartTrackingTouch(SeekBar sb) {
                userSeeking = true;
            }
            @Override
            public void onStopTrackingTouch(SeekBar sb) {
                userSeeking = false;
                if (durationSec > 0) {
                    double target = (sb.getProgress() / 1000.0) * durationSec;
                    currentTimeSec = target;
                    execPlayerJs("window.__ssYt && window.__ssYt.seek(" + target + ");");
                }
            }
        });
        bottomBar.addView(seekBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(ctx, 26)));

        // Transport row
        LinearLayout transport = new LinearLayout(ctx);
        transport.setOrientation(LinearLayout.HORIZONTAL);
        transport.setGravity(Gravity.CENTER_VERTICAL);

        TextView rewindBtn = makePillButton(ctx, "-10s", false);
        rewindBtn.setOnClickListener(v -> seekRelative(-10));
        transport.addView(rewindBtn, marginLp(0, 0, dp(ctx, 6), 0));

        playPauseBtn = makeAccentButton(ctx, autoPlay ? "Pause" : "Play");
        playPauseBtn.setOnClickListener(v -> {
            if (isPlaying) execPlayerJs("window.__ssYt && window.__ssYt.pause();");
            else execPlayerJs("window.__ssYt && window.__ssYt.play();");
        });
        transport.addView(playPauseBtn, marginLp(0, 0, dp(ctx, 6), 0));

        TextView fwdBtn = makePillButton(ctx, "+10s", false);
        fwdBtn.setOnClickListener(v -> seekRelative(10));
        transport.addView(fwdBtn, marginLp(0, 0, dp(ctx, 10), 0));

        timeView = new TextView(ctx);
        timeView.setTextColor(COLOR_TEXT);
        timeView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        timeView.setTypeface(Typeface.MONOSPACE);
        timeView.setText(formatTime(startAt) + " / 00:00");
        transport.addView(timeView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        muteBtn = makePillButton(ctx, "Sound", false);
        muteBtn.setOnClickListener(v -> {
            isMuted = !isMuted;
            updateMuteLabel();
            execPlayerJs("window.__ssYt && window.__ssYt.mute(" + (isMuted ? "true" : "false") + ");");
        });
        transport.addView(muteBtn, marginLp(dp(ctx, 6), 0, dp(ctx, 6), 0));

        if (hasAlternatives) {
            nextSourceBtn = makePillButton(ctx, "Next source", false);
            nextSourceBtn.setOnClickListener(v -> emitSwitchSource());
            transport.addView(nextSourceBtn);
        }

        bottomBar.addView(transport, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        rootLayout.addView(bottomBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Attach to Activity content view
        ViewGroup content = activity.findViewById(android.R.id.content);
        if (content != null) {
            content.addView(rootLayout, new ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        rootLayout.requestFocus();

        // Load official YouTube IFrame API with real Android package identity as Referer/origin
        String appUrl = "https://" + ctx.getPackageName().toLowerCase(Locale.ROOT);
        String html = buildPlayerHtml(videoId, appUrl, autoPlay, startAt);
        ytWebView.loadDataWithBaseURL(appUrl + "/", html, "text/html", "utf-8", null);
    }

    private void emitSwitchSource() {
        JSObject data = new JSObject();
        data.put("type", "switchSource");
        data.put("currentTime", currentTimeSec);
        notifyListeners("ytEvent", data);
        destroyPlayerInternal("switch", false);
    }

    private void destroyPlayerInternal(String closeReason, boolean emitClosed) {
        if (closing && closeReason == null) return;
        closing = true;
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
        titleView = null;
        qualityBtn = null;
        playPauseBtn = null;
        timeView = null;
        muteBtn = null;
        nextSourceBtn = null;
        statusTextView = null;
        statusBar = null;
        qualityStrip = null;
        seekBar = null;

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
                try {
                    ytWebView.evaluateJavascript(js, null);
                } catch (Exception ignored) {}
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
        return (isPlaying ? "Playing" : "Paused") + " | " + currentTitle;
    }

    private void updateMuteLabel() {
        if (muteBtn != null) {
            muteBtn.setText(isMuted ? "Muted" : "Sound");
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
        if (playPauseBtn != null) {
            playPauseBtn.setText(isPlaying ? "Pause" : "Play");
        }
        if (titleView != null) {
            titleView.setText(formatTitle());
        }
    }

    private void renderQualityControls() {
        if (qualityBtn != null) {
            String lbl = "Auto";
            for (QualityItem qi : availableQualities) {
                if (qi.id.equals(currentQuality)) {
                    lbl = qi.label;
                    break;
                }
            }
            qualityBtn.setText(lbl);
        }
        if (qualityStrip == null) return;
        Context ctx = qualityStrip.getContext();
        qualityStrip.removeAllViews();
        if (availableQualities.isEmpty()) {
            TextView empty = new TextView(ctx);
            empty.setText("Quality: Auto");
            empty.setTextColor(COLOR_MUTED);
            empty.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            qualityStrip.addView(empty);
            return;
        }
        for (QualityItem qi : availableQualities) {
            boolean active = qi.id.equals(currentQuality);
            TextView chip = active ? makeAccentButton(ctx, qi.label) : makePillButton(ctx, qi.label, false);
            chip.setOnClickListener(v -> {
                currentQuality = qi.id;
                execPlayerJs("window.__ssYt && window.__ssYt.quality('" + qi.id + "');");
                qualityStrip.setVisibility(View.GONE);
                renderQualityControls();
            });
            qualityStrip.addView(chip, marginLp(0, 0, dp(ctx, 6), 0));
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
                        if (statusBar != null) statusBar.setVisibility(View.GONE);
                        updateTimeAndSeekUi();
                    } else if ("state".equals(type)) {
                        String st = obj.optString("state", "");
                        double ct = obj.optDouble("currentTime", currentTimeSec);
                        double dur = obj.optDouble("duration", durationSec);
                        if (ct >= 0) currentTimeSec = ct;
                        if (dur > 0) durationSec = dur;
                        if ("playing".equals(st)) {
                            isPlaying = true;
                            if (statusBar != null) statusBar.setVisibility(View.GONE);
                        } else if ("paused".equals(st) || "ended".equals(st)) {
                            isPlaying = false;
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
                        if (ps == 1) {
                            isPlaying = true;
                            if (statusBar != null) statusBar.setVisibility(View.GONE);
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
                        ev.put("current", cur);
                        ev.put("levels", jsLevels);
                        renderQualityControls();
                    } else if ("error".equals(type)) {
                        String code = String.valueOf(obj.opt("code"));
                        isPlaying = false;
                        ev.put("code", code);
                        if (statusTextView != null) {
                            statusTextView.setText("YouTube playback stopped (" + code + ").");
                        }
                        if (statusBar != null) {
                            statusBar.setVisibility(View.VISIBLE);
                        }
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
                + "var player=null,ready=false,lastCt=-1,lastDur=-1,lastQ='';\n"
                + "var QL={auto:'Auto',highres:'4K+',hd2160:'2160p',hd1440:'1440p',hd1080:'1080p',hd720:'720p',large:'480p',medium:'360p',small:'240p',tiny:'144p'};\n"
                + "function emit(obj){try{if(window.SSYT&&window.SSYT.postMessage)window.SSYT.postMessage(JSON.stringify(obj));}catch(e){}}\n"
                + "function syncQ(){try{if(!player||!player.getAvailableQualityLevels)return;var lv=player.getAvailableQualityLevels()||[];if(!lv.length)return;var cur=String(player.getPlaybackQuality()||'auto');var m=['auto'].concat(lv.filter(function(q){return q&&q!=='auto';}));var k=m.join(',')+'|'+cur;if(k===lastQ)return;lastQ=k;emit({type:'qualities',current:cur,levels:m.map(function(q){return {id:q,label:QL[q]||q};})});}catch(e){}}\n"
                + "function noCC(){try{player.unloadModule&&player.unloadModule('captions');player.unloadModule&&player.unloadModule('cc');player.setOption&&player.setOption('captions','track',{});}catch(e){}}\n"
                + "window.__ssYt={\n"
                + "  play:function(){try{player&&player.playVideo();}catch(e){}},\n"
                + "  pause:function(){try{player&&player.pauseVideo();}catch(e){}},\n"
                + "  seek:function(t){try{player&&player.seekTo(Math.max(0,Number(t)||0),true);}catch(e){}},\n"
                + "  volume:function(v){try{player&&player.setVolume(Math.max(0,Math.min(100,Math.round((Number(v)||0)*100))));}catch(e){}},\n"
                + "  mute:function(m){try{if(m)player&&player.mute();else player&&player.unMute();}catch(e){}},\n"
                + "  rate:function(r){try{player&&player.setPlaybackRate(Number(r)||1);}catch(e){}},\n"
                + "  quality:function(q){try{if(!player)return;if(q==='auto')player.setPlaybackQuality('default');else{if(player.setPlaybackQualityRange)player.setPlaybackQualityRange(q,q);player.setPlaybackQuality(q);}setTimeout(syncQ,200);}catch(e){}}\n"
                + "};\n"
                + "function onYouTubeIframeAPIReady(){\n"
                + "  player=new YT.Player('p',{\n"
                + "    width:'100%',height:'100%',videoId:'" + safeVid + "',\n"
                + "    playerVars:{autoplay:" + (autoPlay ? 1 : 0) + ",controls:0,disablekb:1,fs:0,modestbranding:1,rel:0,playsinline:1,iv_load_policy:3,cc_load_policy:0,start:" + startAt + ",origin:'" + safeOrigin + "'},\n"
                + "    events:{\n"
                + "      onReady:function(e){ready=true;noCC();var d=Number(e.target.getDuration()||0);lastDur=d;emit({type:'ready',duration:d});syncQ();if(" + (autoPlay ? "true" : "false") + ")try{e.target.playVideo();}catch(x){}},\n"
                + "      onPlaybackQualityChange:function(){syncQ();},\n"
                + "      onStateChange:function(e){var s=e.data;if(s===1){noCC();syncQ();emit({type:'state',state:'playing',duration:Number(player.getDuration()||0),currentTime:Number(player.getCurrentTime()||0)});}else if(s===2){emit({type:'state',state:'paused',currentTime:Number(player.getCurrentTime()||0)});}else if(s===3){emit({type:'state',state:'buffering'});}else if(s===0){emit({type:'state',state:'ended'});}},\n"
                + "      onError:function(e){emit({type:'error',code:e&&e.data});}\n"
                + "    }\n"
                + "  });\n"
                + "  setInterval(function(){if(!ready||!player)return;try{var ct=Number(player.getCurrentTime()||0);var d=Number(player.getDuration()||0);var ps=Number(player.getPlayerState());if(Math.abs(ct-lastCt)>0.1||(d>0&&Math.abs(d-lastDur)>0.1)){lastCt=ct;lastDur=d;emit({type:'time',currentTime:ct,duration:d,state:ps});}if(ps===1||!lastQ)syncQ();}catch(e){}},300);\n"
                + "}\n"
                + "</script>\n"
                + "<script src=\"https://www.youtube.com/iframe_api\" onerror=\"emit({type:'error',code:'api_load_failed'})\"></script>\n"
                + "</body></html>";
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

    private static View makeDivider(Context ctx) {
        View v = new View(ctx);
        v.setBackgroundColor(COLOR_BORDER);
        v.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 1));
        return v;
    }

    private static TextView makePillButton(Context ctx, String text, boolean iconSize) {
        TextView btn = new TextView(ctx);
        btn.setText(text);
        btn.setTextColor(COLOR_TEXT);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, iconSize ? 15 : 12);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setGravity(Gravity.CENTER);
        btn.setPadding(dp(ctx, iconSize ? 11 : 10), dp(ctx, 5), dp(ctx, iconSize ? 11 : 10), dp(ctx, 5));
        btn.setBackground(makeFocusableBg(ctx, COLOR_SURFACE, COLOR_SURFACE_FOCUS));
        btn.setClickable(true);
        btn.setFocusable(true);
        return btn;
    }

    private static TextView makeAccentButton(Context ctx, String text) {
        TextView btn = new TextView(ctx);
        btn.setText(text);
        btn.setTextColor(COLOR_TEXT);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setGravity(Gravity.CENTER);
        btn.setPadding(dp(ctx, 12), dp(ctx, 5), dp(ctx, 12), dp(ctx, 5));
        btn.setBackground(makeFocusableBg(ctx, COLOR_ACCENT, Color.parseColor("#60A5FA")));
        btn.setClickable(true);
        btn.setFocusable(true);
        return btn;
    }

    private static StateListDrawable makeFocusableBg(Context ctx, int normalColor, int focusedColor) {
        GradientDrawable normal = new GradientDrawable();
        normal.setColor(normalColor);
        normal.setCornerRadius(dp(ctx, 16));

        GradientDrawable focused = new GradientDrawable();
        focused.setColor(focusedColor);
        focused.setCornerRadius(dp(ctx, 16));
        focused.setStroke(dp(ctx, 1), COLOR_TEXT);

        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_focused}, focused);
        states.addState(new int[]{android.R.attr.state_pressed}, focused);
        states.addState(new int[]{}, normal);
        return states;
    }
}

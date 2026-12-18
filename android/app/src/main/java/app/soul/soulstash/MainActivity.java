package app.soul.soulstash;

import android.os.Build;
import android.graphics.Color;
import android.os.Bundle;
import android.content.pm.ActivityInfo;
import android.provider.Settings;
import android.view.OrientationEventListener;
import android.view.Surface;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.content.Intent;
import android.net.Uri;
import android.view.KeyEvent;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.JSObject;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Locale;
import java.util.Map;

public class MainActivity extends BridgeActivity {
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private float currentScale = 1.0f;
    private boolean playerImmersive = false;
    private OrientationEventListener orientationListener;
    private volatile boolean devSnifferEnabled = false;
    private static final int MAX_DEV_SNIFFER_EVENTS = 600;
    private final Deque<JSObject> devSnifferEvents = new ArrayDeque<>();

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Register plugin BEFORE super.onCreate
        registerPlugin(ZoomPlugin.class);
        registerPlugin(NativeTapPlugin.class);
        registerPlugin(ApkUpdaterPlugin.class);
        registerPlugin(LbChallengePlugin.class);
        registerPlugin(DevSnifferPlugin.class);

        super.onCreate(savedInstanceState);

        Window window = getWindow();

        // Notch/cutout support
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.getAttributes().layoutInDisplayCutoutMode =
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }

        // Status bar (time / battery / network) is always visible on a dark background; only the
        // navigation bar is hidden (swipe to reveal it).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false);
        }
        applySystemBars();
        watchDeviceRotation();

        // Back button - navigate web history instead of closing app
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = bridge.getWebView();
                if (webView != null) {
                    webView.evaluateJavascript(
                        "(function(){var event=new CustomEvent('soulstash:native-back',{cancelable:true});return window.dispatchEvent(event);})()",
                        handled -> {
                            if ("false".equals(handled)) return;
                            if (webView.canGoBack()) {
                                webView.goBack();
                            } else {
                                setEnabled(false);
                                getOnBackPressedDispatcher().onBackPressed();
                            }
                        }
                    );
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                }
            }
        });
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() == KeyEvent.KEYCODE_BACK && event.getAction() == KeyEvent.ACTION_UP) {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                this.bridge.getWebView().post(new Runnable() {
                    @Override
                    public void run() {
                        bridge.getWebView().evaluateJavascript(
                            "(function(){var event=new CustomEvent('soulstash:native-back',{cancelable:true});return window.dispatchEvent(event);})()",
                            handled -> {
                                if ("false".equals(handled)) {
                                    // Event was consumed/handled by SPA player back handler
                                    return;
                                }
                                if (bridge.getWebView().canGoBack()) {
                                    bridge.getWebView().goBack();
                                } else {
                                    getOnBackPressedDispatcher().onBackPressed();
                                }
                            }
                        );
                    }
                });
                return true;
            }
        }
        return super.dispatchKeyEvent(event);
    }

    // Called from ZoomPlugin to update scale
    public void setFullscreenScale(float scale) {
        currentScale = scale;
        runOnUiThread(() -> {
            if (customView != null) {
                customView.setScaleX(scale);
                customView.setScaleY(scale);
            }
        });
    }

    // Called from ZoomPlugin to hide/restore status and navigation bars during player playback
    public void setPlayerImmersive(boolean immersive) {
        playerImmersive = immersive;
        runOnUiThread(this::applySystemBars);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        // Re-apply on every focus gain (after dialogs, keyboard, app switching) so the bars never drift.
        if (hasFocus && customView == null) {
            applySystemBars();
        }
    }

    private void applySystemBars() {
        Window window = getWindow();
        int barColor = Color.parseColor("#090A0C");
        window.setStatusBarColor(barColor);
        window.setNavigationBarColor(barColor);
        window.getDecorView().setBackgroundColor(barColor);

        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setAppearanceLightStatusBars(false);
        controller.setAppearanceLightNavigationBars(false);
        if (playerImmersive) {
            controller.hide(WindowInsetsCompat.Type.statusBars() | WindowInsetsCompat.Type.navigationBars());
            controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        } else {
            // Leave the system bars available. Android draws its own rotate chip there when the
            // phone is turned while rotation lock is on. Hiding the navigation bar suppresses it.
            controller.show(WindowInsetsCompat.Type.statusBars() | WindowInsetsCompat.Type.navigationBars());
            controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_BARS_BY_TOUCH);
        }
    }

    // Tell Android the device was turned. The system shows its own rotate button; this app does not.
    private void watchDeviceRotation() {
        orientationListener = new OrientationEventListener(this) {
            @Override
            public void onOrientationChanged(int orientation) {
                if (playerImmersive || customView != null || orientation == ORIENTATION_UNKNOWN) return;
                int autoRotate = 0;
                try {
                    autoRotate = Settings.System.getInt(getContentResolver(), Settings.System.ACCELEROMETER_ROTATION);
                } catch (Settings.SettingNotFoundException ignored) {
                    return;
                }
                if (autoRotate != 0) return;
                int display = getWindowManager().getDefaultDisplay().getRotation();
                boolean deviceLandscape = (orientation > 45 && orientation < 135) || (orientation > 225 && orientation < 315);
                boolean screenLandscape = display == Surface.ROTATION_90 || display == Surface.ROTATION_270;
                if (deviceLandscape != screenLandscape) {
                    setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_FULL_USER);
                }
            }
        };
        if (orientationListener.canDetectOrientation()) orientationListener.enable();
    }

    @Override
    public void onResume() {
        super.onResume();
        if (orientationListener != null && orientationListener.canDetectOrientation()) orientationListener.enable();
    }

    @Override
    public void onPause() {
        if (orientationListener != null) orientationListener.disable();
        super.onPause();
    }

    @Override
    public void onStart() {
        super.onStart();
        if (this.bridge != null && this.bridge.getWebView() != null) {
            // Popups must reach onCreateWindow (blocked below), and scripts may not open windows on their own.
            android.webkit.WebSettings webSettings = this.bridge.getWebView().getSettings();
            webSettings.setSupportMultipleWindows(true);
            webSettings.setJavaScriptCanOpenWindowsAutomatically(false);

            // Handle iframe fullscreen (Android native) by extending Capacitor's BridgeWebChromeClient
            this.bridge.getWebView().setWebChromeClient(new BridgeWebChromeClient(this.bridge) {
                @Override
                public void onShowCustomView(View view, CustomViewCallback callback) {
                    customView = view;
                    customViewCallback = callback;

                    // Apply current scale
                    view.setScaleX(currentScale);
                    view.setScaleY(currentScale);

                    // Hide system bars in fullscreen
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        WindowInsetsController controller = getWindow().getInsetsController();
                        if (controller != null) {
                            controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                            controller.setSystemBarsBehavior(
                                WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                            );
                        }
                    }

                    // Add fullscreen view to window
                    ViewGroup decorView = (ViewGroup) getWindow().getDecorView();
                    view.setLayoutParams(new ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    ));
                    decorView.addView(view);
                }

                @Override
                public void onHideCustomView() {
                    if (customView != null) {
                        ViewGroup decorView = (ViewGroup) getWindow().getDecorView();
                        decorView.removeView(customView);
                        customView = null;
                    }
                    if (customViewCallback != null) {
                        customViewCallback.onCustomViewHidden();
                        customViewCallback = null;
                    }
                    // Leaving video fullscreen: bring the status bar back.
                    applySystemBars();
                }

                @Override
                public android.graphics.Bitmap getDefaultVideoPoster() {
                    // Prevent Android WebView from displaying the giant default play button poster
                    return android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888);
                }

                @Override
                public boolean onConsoleMessage(ConsoleMessage consoleMessage) {
                    if (devSnifferEnabled && consoleMessage != null) {
                        JSObject event = new JSObject();
                        event.put("kind", "console");
                        event.put("ts", System.currentTimeMillis());
                        event.put("level", consoleMessage.messageLevel() != null ? consoleMessage.messageLevel().name() : "LOG");
                        event.put("message", truncateDevValue(consoleMessage.message(), 800));
                        event.put("sourceId", truncateDevValue(consoleMessage.sourceId(), 300));
                        event.put("lineNumber", consoleMessage.lineNumber());
                        recordDevSnifferEvent(event);
                    }
                    return super.onConsoleMessage(consoleMessage);
                }

                @Override
                public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, android.os.Message resultMsg) {
                    // Embedded players open popups and new tabs for ads and external links. Never create the
                    // window, so nothing is handed to Capacitor (which would open the browser).
                    android.util.Log.w("MainActivity", "Blocked popup window request");
                    return false;
                }
            });

            // Downloads: only the app's own hosts may hand a file to Android. Anything else (for example a
            // download started by an ad inside an embedded player) is dropped, so no open-with prompt appears.
            this.bridge.getWebView().setDownloadListener((downloadUrl, userAgent, contentDisposition, mimetype, contentLength) -> {
                if (!isTrustedDownloadHost(downloadUrl)) {
                    android.util.Log.w("MainActivity", "Blocked download from " + downloadUrl);
                    return;
                }
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(downloadUrl));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                } catch (Exception e) {
                    android.util.Log.e("MainActivity", "Download intent error", e);
                }
            });

            // URL navigation: nothing is ever opened outside the app.
            //  - Main frame: only the app's own pages load. Any other URL is dropped (no browser, no chooser).
            //  - Embedded frames (players): http/https pages load inside the frame itself, including redirects
            //    and link clicks. Other schemes (intent:, market:, mailto:, tel:, app deep links) are dropped.
            this.bridge.getWebView().setWebViewClient(new BridgeWebViewClient(this.bridge) {
                @Override
                public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    if (devSnifferEnabled && request != null && request.getUrl() != null) {
                        recordDevNetworkRequest(request);
                    }
                    return super.shouldInterceptRequest(view, request);
                }

                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    Uri uri = request.getUrl();
                    String url = uri.toString();

                    if (request.isForMainFrame()) {
                        if (isAppUrl(url)) {
                            return super.shouldOverrideUrlLoading(view, request);
                        }
                        android.util.Log.w("MainActivity", "Blocked main-frame navigation to " + url);
                        return true;
                    }

                    String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
                    if (scheme.equals("http") || scheme.equals("https") || scheme.equals("about")
                            || scheme.equals("blob") || scheme.equals("data")) {
                        return false;
                    }
                    android.util.Log.w("MainActivity", "Blocked frame navigation to " + url);
                    return true;
                }

                @Override
                public boolean shouldOverrideUrlLoading(WebView view, String url) {
                    // Only used by very old WebViews that give no frame information: stay inside the app.
                    if (isAppUrl(url)) {
                        return super.shouldOverrideUrlLoading(view, url);
                    }
                    android.util.Log.w("MainActivity", "Blocked navigation to " + url);
                    return true;
                }
            });
        }
    }

    public void setDevSnifferEnabled(boolean enabled) {
        this.devSnifferEnabled = enabled;
        if (!enabled) {
            clearDevSnifferEvents();
        }
    }

    public List<JSObject> getDevSnifferEvents(boolean drain) {
        synchronized (devSnifferEvents) {
            List<JSObject> out = new ArrayList<>(devSnifferEvents);
            if (drain) {
                devSnifferEvents.clear();
            }
            return out;
        }
    }

    public void clearDevSnifferEvents() {
        synchronized (devSnifferEvents) {
            devSnifferEvents.clear();
        }
    }

    private void recordDevSnifferEvent(JSObject event) {
        synchronized (devSnifferEvents) {
            while (devSnifferEvents.size() >= MAX_DEV_SNIFFER_EVENTS) {
                devSnifferEvents.removeFirst();
            }
            devSnifferEvents.addLast(event);
        }
    }

    private void recordDevNetworkRequest(WebResourceRequest request) {
        String url = request.getUrl().toString();
        String lower = url.toLowerCase(Locale.ROOT);
        // Skip noisy app-local static assets and images/fonts so the buffer focuses on streams, subtitles, and API calls.
        if (lower.startsWith("data:") || lower.startsWith("blob:")
                || lower.startsWith("https://image.tmdb.org/")
                || lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg")
                || lower.endsWith(".webp") || lower.endsWith(".gif") || lower.endsWith(".svg")
                || lower.endsWith(".woff") || lower.endsWith(".woff2") || lower.endsWith(".ttf")
                || lower.endsWith(".css")) {
            return;
        }
        String tag = classifyDevUrl(lower);
        JSObject event = new JSObject();
        event.put("kind", "network");
        event.put("ts", System.currentTimeMillis());
        event.put("method", request.getMethod() != null ? request.getMethod() : "GET");
        event.put("url", truncateDevValue(url, 1200));
        event.put("isMainFrame", request.isForMainFrame());
        event.put("tag", tag);

        Map<String, String> headers = request.getRequestHeaders();
        if (headers != null && !headers.isEmpty()) {
            JSObject capturedHeaders = new JSObject();
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                String k = entry.getKey() == null ? "" : entry.getKey().toLowerCase(Locale.ROOT);
                if (k.equals("referer") || k.equals("origin") || k.equals("accept") || k.equals("range") || k.equals("content-type")) {
                    capturedHeaders.put(k, truncateDevValue(entry.getValue(), 400));
                }
            }
            if (capturedHeaders.length() > 0) {
                event.put("headers", capturedHeaders);
            }
        }
        recordDevSnifferEvent(event);
    }

    private static String classifyDevUrl(String lowerUrl) {
        if (lowerUrl.contains(".m3u8") || lowerUrl.contains(".mpd") || lowerUrl.contains("master.txt") || lowerUrl.contains("/playlist")) {
            return "manifest";
        }
        if (lowerUrl.contains(".vtt") || lowerUrl.contains(".srt") || lowerUrl.contains(".ass") || lowerUrl.contains("subtitle") || lowerUrl.contains("caption")) {
            return "subtitle";
        }
        if (lowerUrl.contains(".mp4") || lowerUrl.contains(".mkv") || lowerUrl.contains(".webm") || lowerUrl.contains(".m4s") || lowerUrl.contains(".ts?")) {
            return "media";
        }
        if (lowerUrl.contains("/api/") || lowerUrl.contains("graphql") || lowerUrl.contains(".json") || lowerUrl.contains("source") || lowerUrl.contains("stream") || lowerUrl.contains("server")) {
            return "api";
        }
        if (lowerUrl.endsWith(".js") || lowerUrl.contains(".js?")) {
            return "script";
        }
        return "other";
    }

    private static String truncateDevValue(String value, int maxLen) {
        if (value == null) return "";
        if (value.length() <= maxLen) return value;
        return value.substring(0, maxLen) + "...";
    }

    // Pages that belong to the app itself. Everything else is never opened outside the app.
    private static boolean isAppUrl(String url) {
        return url.startsWith("http://localhost") ||
               url.startsWith("https://localhost") ||
               url.startsWith("capacitor://localhost") ||
               url.startsWith("https://soulstash.onrender.com") ||
               url.startsWith("content://") ||
               url.startsWith("file://");
    }

    // Hosts allowed to hand a downloaded file to Android (app updates and the app's own servers).
    private static boolean isTrustedDownloadHost(String url) {
        try {
            String host = Uri.parse(url).getHost();
            if (host == null) return false;
            host = host.toLowerCase();
            return host.equals("localhost")
                || host.equals("soulstash.onrender.com")
                || host.equals("soulstash-backend.onrender.com")
                || host.equals("github.com")
                || host.endsWith(".githubusercontent.com");
        } catch (Exception e) {
            return false;
        }
    }
}

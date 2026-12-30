package app.soul.soulstash;

import android.content.ContentValues;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.os.Environment;
import android.graphics.Color;
import android.os.Bundle;
import android.os.SystemClock;
import android.content.pm.ActivityInfo;
import android.provider.MediaStore;
import android.provider.Settings;
import android.view.MotionEvent;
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
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Date;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class MainActivity extends BridgeActivity {
    private static final String PROXY_HOST = "__soulstash_proxy__";
    private static final String COREDUMP_FILE = "soulstash_coredumps.jsonl";
    private static final long MAX_COREDUMP_BYTES = 5L * 1024L * 1024L;
    private static final Pattern HLS_URI_ATTR = Pattern.compile("URI=\"([^\"]+)\"");
    private static final String DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private float currentScale = 1.0f;
    private boolean playerImmersive = false;
    private long lastTouchWakeMs = 0L;
    private OrientationEventListener orientationListener;
    private volatile boolean devSnifferEnabled = true;
    private static final int MAX_DEV_SNIFFER_EVENTS = 300;
    private final Deque<JSObject> devSnifferEvents = new ArrayDeque<>();
    private final Set<String> seenDevUrls = new HashSet<>();
    private final Object dumpFileLock = new Object();
    private LocalStreamProxy localStreamProxy;
    private LocalTorrentProxy localTorrentProxy;
    private ExoPlayerPlugin exoPlayerPlugin;
    private LibVlcPlugin libVlcPlugin;
    private HeadlessExtractor headlessExtractor;
    // Extra lazy-initialized worker slots for true parallel multi-source extraction (slots 1..2).
    // Slot 0 (headlessExtractor) remains dedicated to Strategy A / VidBolt on the bridge WebView.
    private final HeadlessExtractor[] workerExtractors = new HeadlessExtractor[2];

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Register plugin BEFORE super.onCreate
        registerPlugin(ZoomPlugin.class);
        registerPlugin(NativeTapPlugin.class);
        registerPlugin(ApkUpdaterPlugin.class);
        registerPlugin(LbChallengePlugin.class);
        registerPlugin(DevSnifferPlugin.class);
        registerPlugin(YouTubePlayerPlugin.class);
        registerPlugin(CastPlugin.class);
        registerPlugin(ExoPlayerPlugin.class);
        registerPlugin(LibVlcPlugin.class);

        super.onCreate(savedInstanceState);
        startLocalStreamProxy();
        clearStaleWebCacheOnAppUpdate();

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

        // Back button - exit native fullscreen first, then ask SPA player, then web history.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (customView != null) {
                    WebView wv = bridge != null ? bridge.getWebView() : null;
                    if (wv != null && wv.getWebChromeClient() != null) {
                        wv.getWebChromeClient().onHideCustomView();
                    }
                    return;
                }
                WebView webView = bridge != null ? bridge.getWebView() : null;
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
                                setEnabled(true);
                            }
                        }
                    );
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    setEnabled(true);
                }
            }
        });
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() == KeyEvent.KEYCODE_BACK && event.getAction() == KeyEvent.ACTION_UP) {
            if (customView != null) {
                WebView wv = this.bridge != null ? this.bridge.getWebView() : null;
                if (wv != null && wv.getWebChromeClient() != null) {
                    runOnUiThread(() -> wv.getWebChromeClient().onHideCustomView());
                }
                return true;
            }
            if (this.bridge != null && this.bridge.getWebView() != null) {
                this.bridge.getWebView().post(() ->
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
                                finish();
                            }
                        }
                    )
                );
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
        if (exoPlayerPlugin != null) exoPlayerPlugin.onHostResume();
        if (libVlcPlugin != null) libVlcPlugin.onHostResume();
    }

    @Override
    public void onPause() {
        if (orientationListener != null) orientationListener.disable();
        if (exoPlayerPlugin != null) exoPlayerPlugin.onHostPause();
        if (libVlcPlugin != null) libVlcPlugin.onHostPause();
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
            // WP3 Strategy A: register document-start script + WebMessageListener once on the bridge WebView
            // so VidBolt extraction runs directly inside the app's own working VidBolt <iframe>.
            getHeadlessExtractor().registerOnBridgeWebView(this.bridge.getWebView());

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
                    if (request != null && request.getUrl() != null) {
                        Uri uri = request.getUrl();
                        if (PROXY_HOST.equalsIgnoreCase(uri.getHost())) {
                            return handleStreamProxyRequest(request, uri);
                        }
                        if (devSnifferEnabled) {
                            recordDevNetworkRequest(request);
                        }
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

    private void startLocalStreamProxy() {
        if (localStreamProxy == null) {
            localStreamProxy = new LocalStreamProxy((status, noRef, url) -> {
                JSObject errEv = new JSObject();
                errEv.put("kind", "console");
                errEv.put("ts", System.currentTimeMillis());
                errEv.put("level", "error");
                errEv.put("message", "LOCAL_PROXY HTTP " + status + " (nr=" + noRef + ") " + truncateDevValue(url, 220));
                recordDevSnifferEvent(errEv);
            });
        }
        localStreamProxy.start();
    }

    public String getLocalProxyBaseUrl() {
        if (localStreamProxy == null) startLocalStreamProxy();
        return localStreamProxy != null ? localStreamProxy.getBaseUrl() : "";
    }

    public HeadlessExtractor getHeadlessExtractor() {
        if (headlessExtractor == null) {
            headlessExtractor = new HeadlessExtractor(this);
            headlessExtractor.setLiveListener(this::emitExtractorLiveEvent);
        }
        return headlessExtractor;
    }

    public synchronized HeadlessExtractor getExtractorForSlot(int slot) {
        if (slot <= 0) return getHeadlessExtractor();
        int idx = Math.min(slot - 1, workerExtractors.length - 1);
        if (workerExtractors[idx] == null) {
            workerExtractors[idx] = new HeadlessExtractor(this);
            workerExtractors[idx].setLiveListener(this::emitExtractorLiveEvent);
        }
        return workerExtractors[idx];
    }

    public void cancelAllExtractors(String reason) {
        if (headlessExtractor != null) {
            headlessExtractor.cancel(reason);
        }
        for (HeadlessExtractor worker : workerExtractors) {
            if (worker != null) {
                worker.cancel(reason);
            }
        }
    }

    public void setExtractorPreviewVisible(boolean visible) {
        getHeadlessExtractor().setPreviewVisible(this, visible);
    }

    private void emitExtractorLiveEvent(JSObject event) {
        runOnUiThread(() -> {
            if (this.bridge == null || this.bridge.getWebView() == null) return;
            try {
                String json = event.toString();
                String js = "window.dispatchEvent(new CustomEvent('soulstash:extractor-live',{detail:" + json + "}));";
                this.bridge.getWebView().evaluateJavascript(js, null);
            } catch (Exception ignored) {}
        });
    }

    public boolean launchExternalVideoPlayer(String url, String title, String mimeType, String preferPackage) {
        try {
            String type = (mimeType == null || mimeType.isEmpty()) ? "video/*" : mimeType;
            // If VLC (or another requested player) is installed, launch it directly for 4K/HDR/AC3/EAC3/DTS decoding
            if (preferPackage != null && !preferPackage.isEmpty()) {
                try {
                    getPackageManager().getPackageInfo(preferPackage, 0);
                    Intent direct = new Intent(Intent.ACTION_VIEW);
                    direct.setPackage(preferPackage);
                    direct.setDataAndType(Uri.parse(url), type);
                    direct.putExtra("title", title);
                    direct.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(direct);
                    return true;
                } catch (Exception ignored) {
                    // Fall through to chooser if preferred player isn't installed
                }
            }
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(Uri.parse(url), type);
            intent.putExtra("title", title);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            Intent chooser = Intent.createChooser(intent, "Open with VLC / MX / Next Player");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(chooser);
            return true;
        } catch (Exception e) {
            android.util.Log.w("MainActivity", "External player launch failed", e);
            return false;
        }
    }

    @Override
    public void onDestroy() {
        if (headlessExtractor != null) {
            headlessExtractor.destroy();
        }
        for (int i = 0; i < workerExtractors.length; i++) {
            if (workerExtractors[i] != null) {
                workerExtractors[i].destroy();
                workerExtractors[i] = null;
            }
        }
        if (localStreamProxy != null) {
            localStreamProxy.stop();
        }
        if (localTorrentProxy != null) {
            localTorrentProxy.shutdown();
            localTorrentProxy = null;
        }
        if (exoPlayerPlugin != null) {
            exoPlayerPlugin.onHostDestroy();
            exoPlayerPlugin = null;
        }
        if (libVlcPlugin != null) {
            libVlcPlugin.onHostDestroy();
            libVlcPlugin = null;
        }
        super.onDestroy();
    }

    public void setExoPlayerPlugin(ExoPlayerPlugin plugin) {
        this.exoPlayerPlugin = plugin;
    }

    public void setLibVlcPlugin(LibVlcPlugin plugin) {
        this.libVlcPlugin = plugin;
    }

    public synchronized LocalTorrentProxy getLocalTorrentProxy() {
        if (localTorrentProxy == null) {
            localTorrentProxy = new LocalTorrentProxy(this);
        }
        return localTorrentProxy;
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
                seenDevUrls.clear();
            }
            return out;
        }
    }

    public void clearDevSnifferEvents() {
        synchronized (devSnifferEvents) {
            devSnifferEvents.clear();
            seenDevUrls.clear();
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

    private void clearStaleWebCacheOnAppUpdate() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            long currentCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;
            SharedPreferences prefs = getSharedPreferences("soulstash_beta_prefs", MODE_PRIVATE);
            long savedCode = prefs.getLong("last_version_code", -1L);
            if (savedCode != currentCode) {
                // 1) Delete stale files in app cacheDir (keep torrent scratch dir safe if recreated)
                deleteCacheChildren(getCacheDir(), "soulstash_torrents");
                // 2) Clear WebView HTTP cache + Service Worker + CacheStorage so updated JS/CSS load immediately
                if (this.bridge != null && this.bridge.getWebView() != null) {
                    final WebView wv = this.bridge.getWebView();
                    wv.clearCache(true);
                    wv.post(() -> wv.evaluateJavascript(
                        "(function(){try{" +
                        "if(window.caches&&caches.keys){caches.keys().then(function(ks){ks.forEach(function(k){caches.delete(k);});});}" +
                        "if(navigator.serviceWorker&&navigator.serviceWorker.getRegistrations){navigator.serviceWorker.getRegistrations().then(function(rs){rs.forEach(function(r){r.unregister();});});}" +
                        "}catch(e){}})();",
                        null
                    ));
                }
                prefs.edit().putLong("last_version_code", currentCode).apply();
                android.util.Log.i("MainActivity", "Cleared stale WebView/SW/disk caches for versionCode " + currentCode + " (prev=" + savedCode + ")");
            }
        } catch (Exception e) {
            android.util.Log.w("MainActivity", "Cache clear on update skipped", e);
        }
    }

    private static void deleteCacheChildren(File dir, String skipName) {
        if (dir == null || !dir.exists()) return;
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File c : children) {
            if (skipName != null && skipName.equals(c.getName())) continue;
            if (c.isDirectory()) deleteCacheChildren(c, null);
            try { c.delete(); } catch (Exception ignored) {}
        }
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent event) {
        if (playerImmersive && event != null && event.getActionMasked() == MotionEvent.ACTION_DOWN) {
            long now = SystemClock.uptimeMillis();
            if (now - lastTouchWakeMs >= 300L) {
                lastTouchWakeMs = now;
                if (this.bridge != null && this.bridge.getWebView() != null) {
                    final WebView wv = this.bridge.getWebView();
                    wv.post(() -> wv.evaluateJavascript(
                        "window.dispatchEvent(new Event('soulstash:native-touch'));",
                        null
                    ));
                }
            }
        }
        return super.dispatchTouchEvent(event);
    }

    private WebResourceResponse handleStreamProxyRequest(WebResourceRequest request, Uri proxyUri) {
        if ("OPTIONS".equalsIgnoreCase(request.getMethod())) {
            Map<String, String> cors = new HashMap<>();
            cors.put("Access-Control-Allow-Origin", "*");
            cors.put("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
            cors.put("Access-Control-Allow-Headers", "Range, Origin, Accept, Content-Type");
            cors.put("Access-Control-Max-Age", "86400");
            return new WebResourceResponse("text/plain", "UTF-8", 204, "No Content", cors, new ByteArrayInputStream(new byte[0]));
        }

        String targetUrl = proxyUri.getQueryParameter("u");
        boolean noReferer = "1".equals(proxyUri.getQueryParameter("nr"));
        String referer = noReferer ? null : proxyUri.getQueryParameter("r");
        String origin = noReferer ? null : proxyUri.getQueryParameter("o");
        if (targetUrl == null || targetUrl.isEmpty() || !(targetUrl.startsWith("http://") || targetUrl.startsWith("https://"))) {
            return makeProxyError(400, "Invalid proxy target URL");
        }

        HttpURLConnection conn = null;
        try {
            String currentUrl = targetUrl;
            int status = 0;
            String reqMethod = "HEAD".equalsIgnoreCase(request.getMethod()) ? "HEAD" : "GET";
            for (int hop = 0; hop < 6; hop++) {
                conn = (HttpURLConnection) new URL(currentUrl).openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(20000);
                conn.setRequestMethod(reqMethod);
                conn.setRequestProperty("User-Agent", DEFAULT_UA);
                conn.setRequestProperty("Accept", "*/*");
                if (!noReferer && referer != null && !referer.isEmpty()) {
                    conn.setRequestProperty("Referer", referer);
                }
                if (!noReferer && origin != null && !origin.isEmpty()) {
                    conn.setRequestProperty("Origin", origin);
                }
                Map<String, String> reqHeaders = request.getRequestHeaders();
                if (reqHeaders != null) {
                    String range = reqHeaders.get("Range");
                    if (range == null) range = reqHeaders.get("range");
                    if (range != null && !range.isEmpty()) {
                        conn.setRequestProperty("Range", range);
                    }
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

            if (conn == null) return makeProxyError(502, "No connection");

            String contentType = conn.getContentType();
            String mime = "application/octet-stream";
            String charset = null;
            if (contentType != null && !contentType.isEmpty()) {
                String[] parts = contentType.split(";");
                mime = parts[0].trim();
                for (int i = 1; i < parts.length; i++) {
                    String p = parts[i].trim().toLowerCase(Locale.ROOT);
                    if (p.startsWith("charset=")) {
                        charset = parts[i].trim().substring(8).trim();
                    }
                }
            }

            Map<String, String> respHeaders = new HashMap<>();
            respHeaders.put("Access-Control-Allow-Origin", "*");
            respHeaders.put("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
            respHeaders.put("Accept-Ranges", "bytes");
            String contentRange = conn.getHeaderField("Content-Range");
            if (contentRange != null) respHeaders.put("Content-Range", contentRange);
            String cacheControl = conn.getHeaderField("Cache-Control");
            if (cacheControl != null) respHeaders.put("Cache-Control", cacheControl);

            InputStream rawIn = (status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream();
            if (rawIn == null) rawIn = new ByteArrayInputStream(new byte[0]);

            String lowerTarget = currentUrl.toLowerCase(Locale.ROOT);
            String lowerMime = mime.toLowerCase(Locale.ROOT);
            boolean looksPlaylist = lowerMime.contains("mpegurl")
                || lowerTarget.contains(".m3u8")
                || lowerTarget.contains("master.txt")
                || (lowerTarget.contains("/v/main/") && !lowerTarget.endsWith(".ts") && !lowerTarget.endsWith(".m4s") && !lowerTarget.endsWith(".vtt"));

            if (looksPlaylist && status >= 200 && status < 400) {
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[8192];
                int n;
                int total = 0;
                while ((n = rawIn.read(chunk)) != -1 && total < 2 * 1024 * 1024) {
                    buf.write(chunk, 0, n);
                    total += n;
                }
                rawIn.close();
                conn.disconnect();
                byte[] bytes = buf.toByteArray();
                String text = new String(bytes, StandardCharsets.UTF_8);
                if (text.trim().startsWith("#EXTM3U")) {
                    String rewritten = rewriteHlsPlaylist(text, currentUrl, referer, origin);
                    byte[] outBytes = rewritten.getBytes(StandardCharsets.UTF_8);
                    respHeaders.put("Content-Length", String.valueOf(outBytes.length));
                    return new WebResourceResponse(
                        "application/vnd.apple.mpegurl",
                        "UTF-8",
                        status,
                        status == 200 ? "OK" : "Partial Content",
                        respHeaders,
                        new ByteArrayInputStream(outBytes)
                    );
                }
                respHeaders.put("Content-Length", String.valueOf(bytes.length));
                return new WebResourceResponse(mime, charset, status, "OK", respHeaders, new ByteArrayInputStream(bytes));
            }

            if (status >= 400) {
                JSObject errEv = new JSObject();
                errEv.put("kind", "console");
                errEv.put("ts", System.currentTimeMillis());
                errEv.put("level", "error");
                errEv.put("message", "PROXY HTTP " + status + " (nr=" + noReferer + ") " + truncateDevValue(currentUrl, 220));
                recordDevSnifferEvent(errEv);
            }

            if (lowerTarget.contains(".vtt") && !lowerMime.contains("vtt")) {
                mime = "text/vtt";
                charset = "UTF-8";
            } else if (lowerTarget.contains(".mp4") && !lowerMime.startsWith("video/") && status < 400) {
                mime = "video/mp4";
            }
            String contentLength = conn.getHeaderField("Content-Length");
            if (contentLength != null) respHeaders.put("Content-Length", contentLength);
            String reason = conn.getResponseMessage();
            if (reason == null || reason.isEmpty()) reason = (status == 200 ? "OK" : "Response");
            return new WebResourceResponse(mime, charset, status, reason, respHeaders, rawIn);
        } catch (Exception e) {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
            android.util.Log.w("MainActivity", "Stream proxy error for " + targetUrl + ": " + e.getMessage());
            return makeProxyError(502, "Proxy fetch error: " + e.getMessage());
        }
    }

    private WebResourceResponse makeProxyError(int code, String msg) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        byte[] body = (msg == null ? "Proxy error" : msg).getBytes(StandardCharsets.UTF_8);
        return new WebResourceResponse("text/plain", "UTF-8", code, "Error", headers, new ByteArrayInputStream(body));
    }

    private String rewriteHlsPlaylist(String text, String baseUrl, String referer, String origin) {
        StringBuilder out = new StringBuilder(text.length() + 512);
        String[] lines = text.split("\\r?\\n");
        URL base;
        try {
            base = new URL(baseUrl);
        } catch (Exception e) {
            return text;
        }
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
                    String rawRef = m.group(1);
                    String abs = resolveAbsoluteUrl(base, rawRef);
                    String proxied = buildProxyUrl(abs, referer, origin);
                    m.appendReplacement(sb, Matcher.quoteReplacement("URI=\"" + proxied + "\""));
                }
                m.appendTail(sb);
                out.append(sb.toString()).append('\n');
            } else {
                String abs = resolveAbsoluteUrl(base, trimmed);
                out.append(buildProxyUrl(abs, referer, origin)).append('\n');
            }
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

    private static String buildProxyUrl(String target, String referer, String origin) {
        try {
            StringBuilder sb = new StringBuilder("https://");
            sb.append(PROXY_HOST).append("/?u=").append(URLEncoder.encode(target, "UTF-8"));
            if (referer != null && !referer.isEmpty()) {
                sb.append("&r=").append(URLEncoder.encode(referer, "UTF-8"));
            }
            if (origin != null && !origin.isEmpty()) {
                sb.append("&o=").append(URLEncoder.encode(origin, "UTF-8"));
            }
            return sb.toString();
        } catch (Exception e) {
            return target;
        }
    }

    public JSObject appendCoreDumpLine(String jsonLine) {
        JSObject res = new JSObject();
        synchronized (dumpFileLock) {
            try {
                File f = new File(getFilesDir(), COREDUMP_FILE);
                if (f.exists() && f.length() > MAX_COREDUMP_BYTES) {
                    // Trim oldest half so local dump storage stays bounded
                    byte[] all = readFileBytes(f);
                    int start = Math.max(0, all.length / 2);
                    int nl = start;
                    while (nl < all.length && all[nl] != '\n') nl++;
                    if (nl < all.length) nl++;
                    try (FileOutputStream fos = new FileOutputStream(f, false)) {
                        fos.write(all, nl, all.length - nl);
                    }
                }
                try (FileOutputStream fos = new FileOutputStream(f, true)) {
                    fos.write((jsonLine.trim() + "\n").getBytes(StandardCharsets.UTF_8));
                }
                res.put("ok", true);
                res.put("bytes", f.length());
            } catch (Exception e) {
                res.put("ok", false);
                res.put("error", e.getMessage());
            }
        }
        return res;
    }

    public JSObject getCoreDumpFileInfo() {
        JSObject res = new JSObject();
        synchronized (dumpFileLock) {
            File f = new File(getFilesDir(), COREDUMP_FILE);
            if (!f.exists()) {
                res.put("bytes", 0L);
                res.put("count", 0);
                return res;
            }
            int lines = 0;
            try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
                while (br.readLine() != null) lines++;
            } catch (Exception ignored) {}
            res.put("bytes", f.length());
            res.put("count", lines);
        }
        return res;
    }

    public JSObject exportAndClearCoreDumps() {
        JSObject res = new JSObject();
        synchronized (dumpFileLock) {
            try {
                File f = new File(getFilesDir(), COREDUMP_FILE);
                if (!f.exists() || f.length() == 0) {
                    res.put("ok", false);
                    res.put("error", "No coredump logs saved yet");
                    return res;
                }
                byte[] data = readFileBytes(f);
                int count = 0;
                for (byte b : data) if (b == '\n') count++;
                if (count == 0 && data.length > 0) count = 1;

                String stamp = new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(new Date());
                String fileName = "Soulstash_Beta_Coredump_" + stamp + ".jsonl";
                String savedPath;

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
                    values.put(MediaStore.Downloads.MIME_TYPE, "application/json");
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new Exception("Could not create Downloads entry");
                    try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                        if (out == null) throw new Exception("Could not open Downloads stream");
                        out.write(data);
                    }
                    savedPath = "Downloads/" + fileName;
                } else {
                    File dlDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    if (!dlDir.exists()) dlDir.mkdirs();
                    File outFile = new File(dlDir, fileName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(data);
                    }
                    savedPath = outFile.getAbsolutePath();
                }

                // Cut: delete internal file after successful export
                f.delete();
                res.put("ok", true);
                res.put("savedPath", savedPath);
                res.put("fileName", fileName);
                res.put("bytes", data.length);
                res.put("count", count);
            } catch (Exception e) {
                res.put("ok", false);
                res.put("error", e.getMessage());
            }
        }
        return res;
    }

    public void clearCoreDumpFile() {
        synchronized (dumpFileLock) {
            File f = new File(getFilesDir(), COREDUMP_FILE);
            if (f.exists()) f.delete();
        }
    }

    private static byte[] readFileBytes(File f) throws Exception {
        try (FileInputStream fis = new FileInputStream(f); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = fis.read(buf)) != -1) bos.write(buf, 0, n);
            return bos.toByteArray();
        }
    }

    private void recordDevNetworkRequest(WebResourceRequest request) {
        String url = request.getUrl().toString();
        String lower = url.toLowerCase(Locale.ROOT);
        // Strict player-only filtering & noise exclusion so MongoDB and local dumps stay small
        if (lower.startsWith("data:") || lower.startsWith("blob:")
                || lower.contains(PROXY_HOST)
                || lower.startsWith("http://127.0.0.1:")
                || lower.contains("soulstash-light-backend")
                || lower.contains("soulstash-backend")
                || lower.contains("tmdb-proxy")
                || lower.contains("graphql.anilist.co")
                || lower.contains("image.tmdb.org")
                || lower.contains("api.themoviedb.org")
                || lower.contains("fonts.googleapis.com")
                || lower.contains("fonts.gstatic.com")
                || lower.contains("google-analytics.com")
                || lower.contains("doubleclick.net")
                || lower.contains("cloudflareinsights.com")
                || lower.contains("bingr.st")
                || lower.contains("whos.amung.us")
                || lower.contains("thumbs.vtt")
                || lower.contains("/thumbs/")
                || lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg")
                || lower.endsWith(".webp") || lower.endsWith(".gif") || lower.endsWith(".svg")
                || lower.endsWith(".woff") || lower.endsWith(".woff2") || lower.endsWith(".ttf")
                || lower.endsWith(".css") || lower.endsWith(".ico")
                || lower.endsWith(".ts") || lower.contains(".ts?")
                || lower.endsWith(".m4s") || lower.contains(".m4s?")
                || lower.endsWith(".cmfv") || lower.endsWith(".cmfa")) {
            return;
        }
        String tag = classifyDevUrl(lower);
        // Only keep manifests, subtitles, API/server discovery calls, and top-level player frames
        if ("other".equals(tag) || "script".equals(tag)) {
            return;
        }
        // Deduplicate by URL without volatile cache-bust query when identical base path exists
        String dedupeKey = url;
        int qIdx = dedupeKey.indexOf('?');
        if (qIdx > 0 && "media".equals(tag)) {
            dedupeKey = dedupeKey.substring(0, qIdx);
        }
        synchronized (devSnifferEvents) {
            if (seenDevUrls.contains(dedupeKey)) {
                return;
            }
            seenDevUrls.add(dedupeKey);
        }

        JSObject event = new JSObject();
        event.put("kind", "network");
        event.put("ts", System.currentTimeMillis());
        event.put("method", request.getMethod() != null ? request.getMethod() : "GET");
        event.put("url", truncateDevValue(url, 900));
        event.put("isMainFrame", request.isForMainFrame());
        event.put("tag", tag);

        Map<String, String> headers = request.getRequestHeaders();
        if (headers != null && !headers.isEmpty()) {
            JSObject capturedHeaders = new JSObject();
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                String k = entry.getKey() == null ? "" : entry.getKey().toLowerCase(Locale.ROOT);
                if (k.equals("referer") || k.equals("origin") || k.equals("content-type")) {
                    capturedHeaders.put(k, truncateDevValue(entry.getValue(), 300));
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

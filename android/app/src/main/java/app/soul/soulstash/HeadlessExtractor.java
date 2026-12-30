package app.soul.soulstash;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import java.lang.ref.WeakReference;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Headless top-level / iframe Android WebView extractor with:
 *   1) WebViewCompat.addDocumentStartJavaScript + addWebMessageListener for VidBolt
 *      (runs inside a real unsandboxed iframe with same-origin x-vb-token & real browser headers;
 *      zero bare-Java 404s, zero window.top wipe, early finish right after all servers resolve).
 *   2) Generic DFS DOM button scanner & auto-clicker for non-VidBolt providers
 *      (opens server/settings/quality menus and clicks child servers one-by-one).
 *   3) Real-time live event streaming & optional corner WebView preview for Tester Mode (Live).
 */
public class HeadlessExtractor {
    public interface Callback {
        void onComplete(JSObject result);
    }

    public interface LiveListener {
        void onLiveEvent(JSObject event);
    }

    private static final String TAG = "HeadlessExtractor";
    private static final String DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
    private static final Pattern V_MAIN_SUB_PATTERN = Pattern.compile("^(https?://[^?]+?/v/main/)(?:video|audio|subs)/", Pattern.CASE_INSENSITIVE);
    private static final Set<String> VIDBOLT_ORIGINS = new HashSet<>(Arrays.asList(
        "https://vidbolt.xyz",
        "https://vidbolt.st",
        "https://vidbolt.pro"
    ));
    private static final Set<String> HDPLAY4U_ORIGINS = new HashSet<>(Arrays.asList(
        "https://hdplay4u.net",
        "https://www.hdplay4u.net"
    ));

    private final Context context;
    private final WeakReference<Activity> activityRef;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicInteger generation = new AtomicInteger(0);

    private WebView webView;
    private FrameLayout previewWrapper;
    private TextView previewBadge;
    private boolean docStartRegistered = false;
    private boolean hd4uDocStartRegistered = false;
    private boolean bridgeVbRegistered = false;
    private boolean bridgeVbSupported = false;
    private volatile boolean vbFallbackStarted = false;
    private volatile boolean vbSawBase = false;
    private volatile long activeFreshUntil = 0L;
    private volatile String vbLastFramePath = "";
    private volatile long vbLastMsgMs = 0L;
    private final List<JSONObject> vbBufferedMsgs = new ArrayList<>();
    private final List<JSObject> capturedServerOutcomes = new ArrayList<>();
    private Runnable vbFallbackRunnable;
    private boolean previewVisible = false;
    private LiveListener liveListener;

    private volatile boolean active = false;
    private volatile boolean jobUsedWebView = false;
    private volatile int activeGen = 0;
    private volatile String activeProvider = "";
    private volatile String activeUrl = "";
    private volatile long startedAt = 0L;
    private volatile int activeTimeoutMs = 15000;
    private volatile long firstMediaMs = -1L;
    private volatile boolean sawPageError = false;
    private volatile boolean sawChallenge = false;
    private volatile int lastHttpErrorCode = 0;
    private volatile String lastMainFrameError = "";
    private volatile int dfsClicks = 0;
    private Callback activeCallback;
    private Runnable timeoutRunnable;
    private Runnable injectRunnable;
    private Runnable streamFinishRunnable;

    private final List<JSObject> capturedStreams = new ArrayList<>();
    private final List<JSObject> capturedSubtitles = new ArrayList<>();
    private final List<JSObject> capturedThumbs = new ArrayList<>();
    private final List<JSObject> capturedApis = new ArrayList<>();
    private final List<JSObject> capturedRequests = new ArrayList<>();
    private final List<JSObject> capturedTimeline = new ArrayList<>();
    private final List<String> capturedLogs = new ArrayList<>();
    private final Set<String> seenKeys = new HashSet<>();
    private final Object lock = new Object();

    public HeadlessExtractor(Context context) {
        this.activityRef = context instanceof Activity ? new WeakReference<>((Activity) context) : new WeakReference<>(null);
        this.context = context instanceof Activity ? context : context.getApplicationContext();
    }

    public void setLiveListener(LiveListener listener) {
        this.liveListener = listener;
    }

    private void emitLive(String kind, String provider, String message) {
        LiveListener l = this.liveListener;
        if (l == null) return;
        JSObject ev = new JSObject();
        ev.put("kind", kind);
        ev.put("provider", provider == null ? activeProvider : provider);
        ev.put("message", message == null ? "" : (message.length() > 360 ? message.substring(0, 360) : message));
        ev.put("ts", System.currentTimeMillis());
        ev.put("elapsedMs", startedAt > 0 ? System.currentTimeMillis() - startedAt : 0);
        ev.put("streamCount", capturedStreams.size());
        ev.put("dfsClicks", dfsClicks);
        try {
            l.onLiveEvent(ev);
        } catch (Exception ignored) {}
    }

    private void logLine(String msg) {
        if (msg == null) return;
        String clean = redactSecrets(msg);
        if (clean.length() > 300) clean = clean.substring(0, 300);
        synchronized (lock) {
            if (capturedLogs.size() < 80) capturedLogs.add(clean);
        }
        String low = clean.toLowerCase(Locale.ROOT);
        if (low.contains("just a moment") || low.contains("cf-challenge") || low.contains("turnstile") || low.contains("captcha") || low.contains("attention required")) {
            sawChallenge = true;
        }
        String kind = clean.startsWith("dfs_click") ? "click"
            : clean.contains("http=4") || clean.contains("http=5") || clean.contains("err=") || clean.startsWith("vb_fail") ? "error"
            : clean.startsWith("vb_srv:") ? "server"
            : "log";
        emitLive(kind, activeProvider, clean);
    }

    private void recordTimeline(String event, String detail) {
        long elapsed = startedAt > 0 ? Math.max(0L, System.currentTimeMillis() - startedAt) : 0L;
        JSObject item = new JSObject();
        item.put("t", elapsed);
        item.put("ev", event == null ? "event" : event);
        if (detail != null && !detail.isEmpty()) {
            item.put("detail", shorten(redactSecrets(detail), 160));
        }
        synchronized (lock) {
            if (capturedTimeline.size() < 40) capturedTimeline.add(item);
        }
    }

    private void recordRequestDecision(String url, String kind, String decision, String reason, int status) {
        if (url == null || url.isEmpty()) return;
        String redacted = shorten(redactUrl(url), 220);
        synchronized (lock) {
            if (capturedRequests.size() >= 40) return;
            if (!seenKeys.add("req:" + decision + ":" + redacted)) return;
            JSObject obj = new JSObject();
            obj.put("url", redacted);
            obj.put("kind", kind);
            obj.put("decision", decision);
            if (reason != null && !reason.isEmpty()) obj.put("reason", reason);
            if (status > 0) obj.put("status", status);
            obj.put("t", startedAt > 0 ? Math.max(0L, System.currentTimeMillis() - startedAt) : 0L);
            capturedRequests.add(obj);
        }
    }

    private static String redactUrl(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        return raw.replaceAll("(?i)([?&](?:token|sig|signature|key|api_key|auth|authorization|cookie|cookies|hdnts|policy|expires|x-vb-token)=)[^&]+", "$1[REDACTED]");
    }

    private static String redactSecrets(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        String out = redactUrl(raw);
        out = out.replaceAll("(?i)(cookie|authorization|set-cookie)\\s*[:=]\\s*[^;\\s,]+", "$1=[REDACTED]");
        return out;
    }

    private String getNetworkType() {
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return "unknown";
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M) {
                android.net.Network nw = cm.getActiveNetwork();
                if (nw == null) return "none";
                android.net.NetworkCapabilities caps = cm.getNetworkCapabilities(nw);
                if (caps == null) return "unknown";
                if (caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)) return "wifi";
                if (caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR)) return "cellular";
                if (caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET)) return "ethernet";
                return "other";
            }
        } catch (Exception ignored) {}
        return "unknown";
    }

    private String getWebViewVersion() {
        try {
            android.content.pm.PackageInfo pkg = WebViewCompat.getCurrentWebViewPackage(context);
            if (pkg != null && pkg.versionName != null) return pkg.versionName;
        } catch (Exception ignored) {}
        return "unknown";
    }

    private String classifyFailStage(String note) {
        if ("source_mismatch".equals(note)) return "type_mismatch";
        if ("init_failed".equals(note)) return "init_failed";
        if (sawChallenge) return "blocked_by_challenge";
        if (lastHttpErrorCode == 403) return "manifest_http_403";
        if (lastHttpErrorCode == 404) return "manifest_http_404";
        if (lastHttpErrorCode == 429) return "manifest_http_429";
        if (lastHttpErrorCode >= 500) return "manifest_http_5xx";
        if (sawPageError && firstMediaMs < 0) return "page_load_failed";
        if (firstMediaMs < 0) return "no_media_request";
        if ("timeout".equals(note)) return "extraction_timeout";
        return note == null || note.isEmpty() ? "no_media_request" : note;
    }

    public void setPreviewVisible(Activity activity, boolean visible) {
        mainHandler.post(() -> {
            previewVisible = visible;
            Activity act = activity != null ? activity : activityRef.get();
            try {
                ensureWebView();
            } catch (Exception e) {
                emitLive("error", activeProvider, "preview_init_err:" + e.getMessage());
                return;
            }
            if (webView == null) return;
            webView.getSettings().setLoadsImagesAutomatically(true);
            webView.getSettings().setBlockNetworkImage(false);
            webView.onResume();
            webView.resumeTimers();
            applyWebViewAttachment(act, visible);
            emitLive("log", activeProvider, visible ? "preview_shown" : "preview_hidden");
        });
    }

    /**
     * Keeps the extractor WebView ALWAYS attached to android.R.id.content with real layout bounds:
     *   - Hidden:  640x360 px INVISIBLE (Chromium lays out, measures buttons & runs iframes normally!)
     *   - Preview: 280x160 dp VISIBLE corner window with blue border & dark badge
     */
    private void applyWebViewAttachment(Activity activity, boolean visible) {
        if (webView == null) return;
        Activity act = activity != null ? activity : activityRef.get();
        if (act == null || act.isFinishing()) return;
        ViewGroup content = act.findViewById(android.R.id.content);
        if (content == null) return;

        if (previewWrapper == null) {
            previewWrapper = new FrameLayout(act);
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(Color.parseColor("#0A0A0D"));
            bg.setCornerRadius(dp(act, 10));
            bg.setStroke(dp(act, 2), Color.parseColor("#CC3B82F6"));
            previewWrapper.setBackground(bg);
            previewWrapper.setPadding(dp(act, 2), dp(act, 2), dp(act, 2), dp(act, 2));
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.LOLLIPOP) {
                previewWrapper.setElevation(dp(act, 16));
                previewWrapper.setClipToOutline(true);
            }
        }

        if (previewBadge == null) {
            previewBadge = new TextView(act);
            previewBadge.setText("WV LIVE");
            previewBadge.setTextColor(Color.parseColor("#93C5FD"));
            previewBadge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9);
            previewBadge.setBackgroundColor(Color.parseColor("#CC0A0A0D"));
            previewBadge.setPadding(dp(act, 5), dp(act, 2), dp(act, 5), dp(act, 2));
        }

        ViewParent oldWvParent = webView.getParent();
        if (oldWvParent instanceof ViewGroup && oldWvParent != previewWrapper) {
            ((ViewGroup) oldWvParent).removeView(webView);
        }
        if (webView.getParent() == null) {
            previewWrapper.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            ));
        }
        if (previewBadge.getParent() == null) {
            FrameLayout.LayoutParams blp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            );
            blp.gravity = Gravity.TOP | Gravity.START;
            previewWrapper.addView(previewBadge, blp);
        }

        ViewParent oldWrapParent = previewWrapper.getParent();
        if (oldWrapParent instanceof ViewGroup && oldWrapParent != content) {
            ((ViewGroup) oldWrapParent).removeView(previewWrapper);
        }

        FrameLayout.LayoutParams lp;
        if (visible) {
            lp = new FrameLayout.LayoutParams(dp(act, 260), dp(act, 150));
            lp.gravity = Gravity.BOTTOM | Gravity.START;
            lp.setMargins(dp(act, 12), 0, 0, dp(act, 64));
            previewWrapper.setVisibility(View.VISIBLE);
            previewWrapper.setClickable(true);
            previewBadge.setVisibility(View.VISIBLE);
            webView.setVisibility(View.VISIBLE);
        } else {
            // Keep laid out with a real viewport so nested iframes load & getBoundingClientRect works
            lp = new FrameLayout.LayoutParams(640, 360);
            lp.gravity = Gravity.TOP | Gravity.START;
            previewWrapper.setVisibility(View.INVISIBLE);
            previewWrapper.setClickable(false);
            previewBadge.setVisibility(View.GONE);
            webView.setVisibility(View.INVISIBLE);
        }

        if (previewWrapper.getParent() == null) {
            content.addView(previewWrapper, lp);
        } else {
            previewWrapper.setLayoutParams(lp);
        }
        if (visible) {
            previewWrapper.bringToFront();
            previewBadge.bringToFront();
        }
    }

    private void detachPreview() {
        if (previewWrapper != null) {
            ViewParent p = previewWrapper.getParent();
            if (p instanceof ViewGroup) {
                ((ViewGroup) p).removeView(previewWrapper);
            }
            previewWrapper.removeAllViews();
        }
    }

    private static int dp(Context ctx, int value) {
        return Math.round(TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value,
            ctx.getResources().getDisplayMetrics()
        ));
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void ensureWebView() {
        if (webView != null) {
            applyWebViewAttachment(activityRef.get(), previewVisible);
            return;
        }
        Context wvCtx = activityRef.get() != null ? activityRef.get() : context;
        webView = new WebView(wvCtx);
        webView.setBackgroundColor(Color.parseColor("#0A0A0D"));
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUserAgentString(DEFAULT_UA);
        s.setLoadsImagesAutomatically(true);
        s.setBlockNetworkImage(false);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        webView.addJavascriptInterface(new ExtractorBridge(), "SoulstashExtractor");
        registerHardMuteDocumentStart();
        registerVidBoltDocumentStartHooks();
        registerHdplay4uDocumentStartHooks();

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage cm) {
                if (active && cm != null && cm.message() != null) {
                    String lvl = cm.messageLevel() != null ? cm.messageLevel().name() : "LOG";
                    if ("ERROR".equals(lvl) || "WARNING".equals(lvl)) {
                        logLine("js_" + lvl.toLowerCase(Locale.ROOT) + ":" + shorten(cm.message(), 140));
                    }
                }
                return true;
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (active && request != null && request.getUrl() != null) {
                    recordIntercepted(request);
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request == null || request.getUrl() == null) return true;
                String scheme = request.getUrl().getScheme();
                if (scheme == null) return true;
                String ls = scheme.toLowerCase(Locale.ROOT);
                return !("http".equals(ls) || "https".equals(ls) || "about".equals(ls));
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!active || request == null) return;
                String u = request.getUrl() != null ? request.getUrl().toString() : "";
                String lu = u.toLowerCase(Locale.ROOT);
                // Filter out known ad/analytics tracker noise so real stream errors stand out
                if (!request.isForMainFrame() && (
                    lu.contains("cloudflareinsights") || lu.contains("mc.yandex") || lu.contains("clarity.ms")
                    || lu.contains("google-analytics") || lu.contains("intellipopup") || lu.contains("whos.amung.us")
                    || lu.contains("tagivi.com") || lu.contains("usrpubtrck") || lu.contains("yamaexchange")
                    || lu.contains("veniammiscast") || lu.contains("dfnljvxvovsrp") || lu.contains("adeadissechl")
                    || lu.contains("mehnjhabsx") || lu.contains("d3mr7y154d2qg5"))) {
                    return;
                }
                String desc = (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M && error != null)
                    ? (error.getErrorCode() + ":" + error.getDescription()) : "err";
                boolean isEmbedHostError = request.isForMainFrame()
                    || (!activeUrl.isEmpty() && u.startsWith(originOf(activeUrl)) && (u.contains("/embed") || u.contains("/movie/") || u.contains("/tv/") || u.contains("/watch/") || u.contains("/series/")));
                if (isEmbedHostError) {
                    sawPageError = true;
                    lastMainFrameError = desc;
                }
                recordTimeline(isEmbedHostError ? "page_error" : "subreq_error", desc + " " + u);
                recordRequestDecision(u, isEmbedHostError ? "document" : "subresource", "error", desc, 0);
                logLine("wv_err:main=" + request.isForMainFrame() + ":" + desc + ":" + shorten(u, 90));
                if (isEmbedHostError && (desc.contains("ERR_CONNECTION_RESET") || desc.contains("ERR_CONNECTION_REFUSED") || desc.contains("ERR_NAME_NOT_RESOLVED"))) {
                    final int errGen = activeGen;
                    mainHandler.post(() -> finishJob(errGen, false, "page_load_failed"));
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
                if (!active || request == null || errorResponse == null) return;
                String u = request.getUrl() != null ? request.getUrl().toString() : "";
                int code = errorResponse.getStatusCode();
                if (code >= 400 && !u.endsWith(".ico") && !u.endsWith(".png")) {
                    if (request.isForMainFrame() || u.contains(".m3u8") || u.contains(".mp4") || u.contains("/api/")) {
                        lastHttpErrorCode = code;
                    }
                    recordTimeline("http_error", code + " main=" + request.isForMainFrame() + " " + u);
                    recordRequestDecision(u, request.isForMainFrame() ? "document" : "api_or_media", "error", "http_" + code, code);
                    logLine("wv_http:" + code + ":main=" + request.isForMainFrame() + ":" + shorten(u, 90));
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                if (active && error != null) {
                    logLine("wv_ssl_err:" + error.getPrimaryError() + ":" + shorten(error.getUrl(), 80));
                }
                handler.cancel();
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                logLine("wv_renderer_gone");
                webView = null;
                docStartRegistered = false;
                hd4uDocStartRegistered = false;
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (!active || url == null || "about:blank".equals(url)) return;
                recordTimeline("page_start", url);
                emitLive("log", activeProvider, "page_start:" + shorten(url, 90));
                ensureSilenceJs(activeGen);
                if (activeProvider.contains("vidbolt")) return; // doc-start hook handles VidBolt inside the iframe
                String earlyHook = "(function(){"
                    + "if(window.__ssHooked) return; window.__ssHooked=1;"
                    + "window.__ssDefaultResolveDone=false; window.__ssDiscoveredServers=[];"
                    + "function srvFromUrl(u){"
                    + "  var pm=u.match(/[?&]provider=([^&]+)/i); if(pm&&pm[1]) return decodeURIComponent(pm[1]);"
                    + "  var wm=u.match(/wecollege\\.net\\/([^/]+)\\/sources/i); if(wm&&wm[1]) return wm[1];"
                    + "  return '';"
                    + "}"
                    + "var apiRe=/\\/api\\/(resolve|source|sources|b\\/)|wecollege\\.net\\/[^/]+\\/sources/i;"
                    + "var _f=window.fetch;"
                    + "window.fetch=function(u,opts){"
                    + "  var us=typeof u==='string'?u:(u&&u.url)||'';"
                    + "  if(apiRe.test(us)){"
                    + "    try{ var hk=opts&&opts.headers?Object.keys(opts.headers instanceof Headers?Object.fromEntries(opts.headers.entries()):opts.headers).join(','):''; if(window.SoulstashExtractor) SoulstashExtractor.onLog('hook_req:'+us.slice(0,110)+'|hdrs='+hk); }catch(e){}"
                    + "  }"
                    + "  return _f.apply(this,arguments).then(function(r){"
                    + "    if(apiRe.test(us)){"
                    + "      if(window.SoulstashExtractor) SoulstashExtractor.onLog('hook_res:'+us.slice(0,95)+'|http='+r.status);"
                    + "      if(r.ok && /\\/api\\/resolve/i.test(us)) window.__ssDefaultResolveDone=true;"
                    + "      r.clone().json().then(function(j){"
                    + "        var srv=srvFromUrl(us)||((j&&typeof j.provider==='string')?j.provider:'')||((j&&typeof j.sourceId==='string')?j.sourceId:'');"
                    + "        if(j && typeof j==='object'){"
                    + "          if(window.SoulstashExtractor) try{ SoulstashExtractor.onLog('hook_keys:'+srv+':'+Object.keys(j).join(',').slice(0,100)); }catch(e){}"
                    + "          if(Array.isArray(j.servers)) window.__ssDiscoveredServers=j.servers.map(function(s){return typeof s==='string'?s:(s&&(s.id||s.value||s.name))||'';}).filter(Boolean);"
                    + "        }"
                    + "        if(window.__ssCollect) window.__ssCollect(j,srv,'','',0);"
                    + "      }).catch(function(){});"
                    + "    }"
                    + "    return r;"
                    + "  });"
                    + "};"
                    + "})();";
                try { view.evaluateJavascript(earlyHook, null); } catch (Exception ignored) {}
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (!active || url == null || "about:blank".equals(url)) return;
                recordTimeline("page_finish", url);
                emitLive("log", activeProvider, "page_done:" + shorten(url, 90));
                if (activeProvider.contains("vidbolt")) {
                    // Check if the iframe element actually exists and what its src/size are
                    view.evaluateJavascript(
                        "(function(){var f=document.querySelector('iframe');return f?('iframe:'+f.offsetWidth+'x'+f.offsetHeight+':'+f.src):'no_iframe';})()",
                        val -> emitLive("log", activeProvider, "wrap_check:" + val)
                    );
                    return;
                }
                scheduleExtractionScript(activeGen, url);
            }
        });
        applyWebViewAttachment(activityRef.get(), previewVisible);
    }

    /**
     * Injects directly into nested VidBolt iframes with real browser headers, cookies,
     * and same-origin x-vb-token access — bypassing window.top wipe and bare-Java 404s.
     */
    private void registerVidBoltDocumentStartHooks() {
        if (docStartRegistered || webView == null) return;
        boolean hasDocStart = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT);
        boolean hasMsgListener = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER);
        if (!hasDocStart || !hasMsgListener) {
            Log.w(TAG, "WebView lacks DOCUMENT_START_SCRIPT or WEB_MESSAGE_LISTENER");
            return;
        }
        try {
            WebViewCompat.addWebMessageListener(
                webView,
                "SoulstashVbBridge",
                VIDBOLT_ORIGINS,
                (WebView view, WebMessageCompat message, Uri sourceOrigin, boolean isMainFrame, JavaScriptReplyProxy replyProxy) -> {
                    if (!active || !activeProvider.contains("vidbolt")) return;
                    String raw = message.getData();
                    if (raw == null || raw.isEmpty()) return;
                    handleVidBoltBridgeMessage(raw);
                }
            );

            String docStartJs =
                "(function(){"
                + "if(window.__ssVbDocStarted) return;"
                + "if(!/\\/(movie|tv|anime)\\//i.test(location.pathname)) return;"
                + "window.__ssVbDocStarted=1;"
                + "function send(obj){try{if(window.SoulstashVbBridge) window.SoulstashVbBridge.postMessage(JSON.stringify(obj));}catch(e){}}"
                + "function collect(obj,srv,lg,ql,d){"
                + "  if(!obj||d>7) return;"
                + "  if(typeof obj==='string'){"
                + "    if(/^https?:\\/\\//i.test(obj)){"
                + "      if(/\\.m3u8|master\\.txt|\\.mp4|\\.mpd/i.test(obj)&&!/init\\.mp4|thumbs/i.test(obj)) send({type:'stream',url:obj,server:srv,lang:lg,quality:ql});"
                + "      else if(/\\.vtt|\\.srt/i.test(obj)&&!/thumbs/i.test(obj)) send({type:'sub',url:obj,label:lg||srv});"
                + "    } return;"
                + "  }"
                + "  if(Array.isArray(obj)){ for(var i=0;i<obj.length;i++) collect(obj[i],srv,lg,ql,d+1); return; }"
                + "  if(typeof obj==='object'){"
                + "    var nLg=obj.language||obj.lang||lg||'';"
                + "    var nQl=obj.quality||obj.resolution||ql||'';"
                + "    var cand=obj.url||obj.file||obj.src;"
                + "    if(typeof cand==='string'&&/^https?:\\/\\//i.test(cand)){"
                + "      if(/\\.vtt|\\.srt/i.test(cand)) send({type:'sub',url:cand,label:String(nLg||srv)});"
                + "      else send({type:'stream',url:cand,server:srv,lang:String(nLg||''),quality:String(nQl||'')});"
                + "    }"
                + "    Object.keys(obj).forEach(function(k){ collect(obj[k],srv,nLg,nQl,d+1); });"
                + "  }"
                + "}"
                + "function muteMedia(){"
                + "  try{document.querySelectorAll('video,audio').forEach(function(el){el.muted=true;el.volume=0;el.autoplay=false;});}catch(e){}"
                + "}"
                + "var wait=function(ms){return new Promise(function(r){setTimeout(r,ms);});};"
                + "(async function(){"
                + "  send({type:'log',msg:'vb_docstart:'+location.href.slice(0,110)+'|top='+(window===window.top)});"
                + "  for(var i=0;i<60 && !(window.__VB__ && window.__vbTok);i++){ muteMedia(); await wait(100); }"
                + "  var vb=window.__VB__, tok=window.__vbTok;"
                + "  if(!vb||!tok){"
                + "    send({type:'vb_fail',hasVB:!!vb,hasTok:!!tok,title:(document.title||'').slice(0,50),url:location.href.slice(0,110)});"
                + "    return;"
                + "  }"
                + "  var srvs=Array.isArray(vb.servers)?vb.servers:[];"
                + "  var sIds=srvs.map(function(s){return (typeof s==='string'?s:(s&&s.id)||'');}).filter(Boolean);"
                + "  var t=vb.title||{};"
                + "  var baseQ='type='+encodeURIComponent(t.type||'movie')+'&id='+encodeURIComponent(t.id||'');"
                + "  if(t.season||t.s) baseQ+='&s='+encodeURIComponent(t.season||t.s);"
                + "  if(t.episode||t.e) baseQ+='&e='+encodeURIComponent(t.episode||t.e);"
                + "  if(location.search){"
                + "    var sp=new URLSearchParams(location.search);"
                + "    ['audio','lang'].forEach(function(k){ if(sp.get(k)) baseQ+='&'+k+'='+encodeURIComponent(sp.get(k)); });"
                + "  }"
                + "  send({type:'log',msg:'vb_boot:srvs='+sIds.join(',')+'|tok=true|q='+baseQ});"
                + "  var okCount=0;"
                + "  for(var idx=0;idx<srvs.length;idx++){"
                + "    muteMedia();"
                + "    var s=srvs[idx];"
                + "    var sid=(typeof s==='string'?s:(s&&(s.id||s.value)))||'';"
                + "    var sname=(s&&s.name)||sid;"
                + "    if(!sid) continue;"
                + "    try{"
                + "      var r=await fetch('/api/resolve?'+baseQ+'&hevc=0&only='+encodeURIComponent(sid),{headers:{'x-vb-token':tok},credentials:'include'});"
                + "      var txt=await r.text();"
                + "      if(r.ok){"
                + "        var j={}; try{j=JSON.parse(txt);}catch(pe){}"
                + "        var hasStream=!!(j&&(j.stream||(Array.isArray(j.sources)&&j.sources.length)));"
                + "        if(hasStream) okCount++;"
                + "        send({type:'log',msg:'vb_srv:'+sid+':http='+r.status+':ok='+hasStream+':keys='+Object.keys(j||{}).join(',').slice(0,80)});"
                + "        collect(j.stream||j,sname||sid,'','',0);"
                + "      } else {"
                + "        send({type:'log',msg:'vb_srv:'+sid+':http='+r.status+':body='+txt.replace(/\\s+/g,' ').slice(0,160)});"
                + "      }"
                + "    }catch(e){"
                + "      send({type:'log',msg:'vb_srv:'+sid+':err='+String(e&&e.message||e).slice(0,140)});"
                + "    }"
                + "    if(idx<srvs.length-1) await wait(550);"
                + "  }"
                + "  send({type:'vb_done',okCount:okCount,total:srvs.length});"
                + "})();"
                + "})();";

            WebViewCompat.addDocumentStartJavaScript(webView, docStartJs, VIDBOLT_ORIGINS);
            docStartRegistered = true;
            Log.i(TAG, "Registered VidBolt addDocumentStartJavaScript + WebMessageListener");
        } catch (Exception e) {
            Log.w(TAG, "Failed registering doc-start script", e);
        }
    }

    /**
     * Runs directly INSIDE the cross-origin hdplay4u.net iframe at document-start.
     * Hooks Hls.prototype.loadSource, window.fetch, and polls window.__PA_PLAY__ / __PA_UNSEAL__
     * so sealed HDPlay4u streams are captured immediately with zero cross-origin restriction.
     */
    private void registerHdplay4uDocumentStartHooks() {
        if (hd4uDocStartRegistered || webView == null) return;
        try {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
                || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                return;
            }
            WebViewCompat.addWebMessageListener(
                webView,
                "SoulstashHD4U",
                HDPLAY4U_ORIGINS,
                (view, message, sourceOrigin, isMainFrame, replyProxy) -> {
                    if (!active || message == null || message.getData() == null) return;
                    if (!activeProvider.contains("hdplay4u")) return;
                    handleHdplay4uBridgeMessage(message.getData());
                }
            );
            String js = "(function(){"
                + "if(window.__ssHd4uInstalled) return; window.__ssHd4uInstalled=1;"
                + "function send(o){try{if(window.SoulstashHD4U)window.SoulstashHD4U.postMessage(JSON.stringify(o));}catch(e){}}"
                + "var sent={};"
                + "function emitStream(u,srv,force){"
                + "  var s=String(u||''); if(!s||!/^https?:\\/\\//i.test(s)) return;"
                + "  if(!force && (!/\\.m3u8|\\.mp4|\\.mpd|master\\.txt/i.test(s)||/init\\.mp4|thumbs/i.test(s))) return;"
                + "  if(sent[s]) return; sent[s]=1;"
                + "  send({type:'stream',url:s,server:srv||'HDPlay4u'});"
                + "}"
                + "function tryUnseal(v){"
                + "  var s=String(v||''); if(!s) return '';"
                + "  if(/^https?:\\/\\//i.test(s)) return s;"
                + "  if(typeof window.__PA_UNSEAL__==='function'){try{var u=String(window.__PA_UNSEAL__(s)||'');if(/^https?:\\/\\//i.test(u))return u;}catch(e){}}"
                + "  return '';"
                + "}"
                + "try{"
                + "  var _of=window.fetch;"
                + "  if(_of){window.fetch=function(u){try{var us=typeof u==='string'?u:(u&&u.url)||'';emitStream(us,'HDPlay4u');}catch(e){}return _of.apply(this,arguments);};}"
                + "}catch(e){}"
                + "var hookHlsTries=0;"
                + "function hookHls(){"
                + "  try{"
                + "    if(window.Hls&&window.Hls.prototype&&!window.Hls.prototype.__ssHd4uHooked){"
                + "      window.Hls.prototype.__ssHd4uHooked=1;"
                + "      var orig=window.Hls.prototype.loadSource;"
                + "      window.Hls.prototype.loadSource=function(src){"
                + "        emitStream(src,'HDPlay4u');"
                + "        return orig.apply(this,arguments);"
                + "      };"
                + "      send({type:'log',msg:'hd4u_hls_hooked'});"
                + "      return;"
                + "    }"
                + "  }catch(e){}"
                + "  if(hookHlsTries++<30) setTimeout(hookHls,250);"
                + "}"
                + "hookHls();"
                + "var tries=0;"
                + "function poll(){"
                + "  if(tries++>20||sent.__done) return;"
                + "  try{"
                + "    var p=window.__PA_PLAY__;"
                + "    if(p&&p.item){"
                + "      var vu=tryUnseal(p.item.video_url);"
                + "      if(vu&&!sent[vu]){ send({type:'log',msg:'hd4u_vu:'+vu.slice(0,140)}); emitStream(vu,'HDPlay4u',true); sent.__done=1; }"
                + "      else if(!vu&&tries===2){ send({type:'log',msg:'hd4u_item_keys:'+Object.keys(p.item).join(',').slice(0,120)+'|vu_raw='+String(p.item.video_url||'').slice(0,60)}); }"
                + "      if(p.item.thumbs_url&&!sent['th:'+p.item.thumbs_url]){ sent['th:'+p.item.thumbs_url]=1; send({type:'thumb',url:String(p.item.thumbs_url)}); }"
                + "    }"
                + "    if(p&&Array.isArray(p.streams)){"
                + "      for(var i=0;i<p.streams.length;i++){"
                + "        var st=p.streams[i];"
                + "        var rawMu=st&&(st.m3u8_url||st.url||st.src||st.m3u8_path||'');"
                + "        var mu=tryUnseal(rawMu);"
                + "        if(mu&&!sent[mu]){ send({type:'log',msg:'hd4u_st'+i+':'+mu.slice(0,140)}); emitStream(mu,'HDPlay4u',true); sent.__done=1; }"
                + "      }"
                + "    }"
                + "    var btn=document.querySelector('.pa-play,.play-btn,[aria-label*=\"Play\" i],button[class*=\"play\" i]');"
                + "    if(btn&&tries===3){try{btn.click();send({type:'log',msg:'hd4u_clicked_play'});}catch(e){}}"
                + "  }catch(e){send({type:'log',msg:'hd4u_err:'+String(e&&e.message||e).slice(0,120)});}"
                + "  setTimeout(poll,600);"
                + "}"
                + "setTimeout(poll,400);"
                + "send({type:'log',msg:'hd4u_docstart_ready:'+location.pathname});"
                + "})();";
            WebViewCompat.addDocumentStartJavaScript(webView, js, HDPLAY4U_ORIGINS);
            hd4uDocStartRegistered = true;
            Log.i(TAG, "Registered HDPlay4u addDocumentStartJavaScript + WebMessageListener");
        } catch (Exception e) {
            Log.w(TAG, "Failed registering HDPlay4u doc-start script", e);
        }
    }

    private void handleHdplay4uBridgeMessage(String raw) {
        try {
            JSONObject msg = new JSONObject(raw);
            String type = msg.optString("type", "");
            if ("log".equals(type)) {
                logLine(msg.optString("msg", ""));
            } else if ("thumb".equals(type)) {
                String tu = msg.optString("url", "");
                if (!TextUtils.isEmpty(tu) && tu.startsWith("http")) {
                    synchronized (lock) {
                        if (seenKeys.add("thumb:" + tu) && capturedThumbs.size() < 8) {
                            JSObject th = new JSObject();
                            th.put("url", tu);
                            th.put("referer", "https://hdplay4u.net/");
                            th.put("origin", "https://hdplay4u.net");
                            capturedThumbs.add(th);
                        }
                    }
                    logLine("hd4u_thumb_saved:" + shorten(tu, 90));
                }
            } else if ("stream".equals(type)) {
                String u = msg.optString("url", "");
                String srv = msg.optString("server", "HDPlay4u");
                if (!TextUtils.isEmpty(u)) {
                    if (firstMediaMs < 0 && startedAt > 0) {
                        firstMediaMs = Math.max(0L, System.currentTimeMillis() - startedAt);
                        recordTimeline("first_media_req", u);
                    }
                    recordRequestDecision(u, "media", "accepted", "hd4u_unsealed", 0);
                    addSingleStream(u, srv, "", "", "https://hdplay4u.net/", "https://hdplay4u.net", u.contains("master") || u.contains("/range/"));
                }
            }
        } catch (Exception ignored) {}
    }

    private void handleVidBoltBridgeMessage(String raw) {
        try {
            JSONObject msg = new JSONObject(raw);
            String type = msg.optString("type");
            if ("log".equals(type)) {
                logLine(msg.optString("msg"));
            } else if ("stream".equals(type)) {
                String url = msg.optString("url");
                String srv = msg.optString("server");
                String lg = msg.optString("lang");
                String ql = msg.optString("quality");
                String baseOrigin = originOf(activeUrl);
                addStream(url, srv, lg, ql, baseOrigin.isEmpty() ? "" : (baseOrigin + "/"), baseOrigin);
            } else if ("sub".equals(type)) {
                addSubtitle(msg.optString("url"), msg.optString("label"), "", "");
            } else if ("vb_fail".equals(type)) {
                String detail = "vb_fail:hasVB=" + msg.optBoolean("hasVB")
                    + ":hasTok=" + msg.optBoolean("hasTok")
                    + ":title=" + msg.optString("title")
                    + ":url=" + msg.optString("url");
                logLine(detail);
                final int gen = activeGen;
                mainHandler.post(() -> finishJob(gen, false, "vb_fail"));
            } else if ("vb_done".equals(type)) {
                int okCount = msg.optInt("okCount", 0);
                int total = msg.optInt("total", 0);
                logLine("vb_done:ok=" + okCount + "/" + total);
                final int gen = activeGen;
                final boolean hasStreams = !capturedStreams.isEmpty();
                mainHandler.postDelayed(() -> {
                    if (active && activeGen == gen) {
                        finishJob(gen, hasStreams, hasStreams ? "vb_done" : "vb_no_stream");
                    }
                }, 250);
            }
        } catch (Exception e) {
            logLine("vb_bridge_err=" + e.getMessage());
        }
    }

    /**
     * WP3 Strategy A: Register document-start injection + WebMessageListener ONCE on the
     * app's own Capacitor bridge WebView. Runs directly inside the visible VidBolt <iframe>
     * with real Chromium TLS, cookies, Referer & fresh x-vb-token.
     */
    public void registerOnBridgeWebView(WebView bridgeWebView) {
        if (bridgeVbRegistered || bridgeWebView == null) return;
        bridgeVbRegistered = true;
        boolean hasDocStart = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT);
        boolean hasMsgListener = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER);
        if (!hasDocStart || !hasMsgListener) {
            bridgeVbSupported = false;
            Log.w(TAG, "vb_inject_unsupported:docStart=" + hasDocStart + ":msgListener=" + hasMsgListener);
            emitLive("error", "vidbolt", "vb_inject_unsupported:docStart=" + hasDocStart + ":msgListener=" + hasMsgListener);
            return;
        }
        try {
            WebViewCompat.addWebMessageListener(
                bridgeWebView,
                "SoulstashVB",
                VIDBOLT_ORIGINS,
                (WebView view, WebMessageCompat message, Uri sourceOrigin, boolean isMainFrame, JavaScriptReplyProxy replyProxy) -> {
                    String raw = message.getData();
                    if (raw == null || raw.isEmpty()) return;
                    mainHandler.post(() -> handleStrategyAVbMessage(raw, sourceOrigin != null ? sourceOrigin.toString() : ""));
                }
            );

            String script =
                "(function(){"
                + "if(window.__ssVB) return; window.__ssVB=1;"
                + "var send=function(o){try{o.framePath=location.pathname;window.SoulstashVB.postMessage(JSON.stringify(o));}catch(e){}};"
                + "var wait=function(ms){return new Promise(function(r){setTimeout(r,ms);});};"
                + "window.addEventListener('message',function(ev){try{if(ev.data&&ev.data.type==='ss-probe-silent'){window.__ssSilent=true;document.querySelectorAll('video,audio').forEach(function(m){try{m.muted=true;m.volume=0;m.pause();}catch(e){}});try{if(window.__ssOrigPlay===undefined&&HTMLMediaElement&&HTMLMediaElement.prototype){window.__ssOrigPlay=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){if(window.__ssSilent){try{this.muted=true;this.volume=0;this.pause();}catch(e){}return Promise.resolve();}return window.__ssOrigPlay.apply(this,arguments);};}}catch(e){}}}catch(e){}});"
                + "document.addEventListener('play',function(ev){try{if(window.__ssSilent&&ev.target&&ev.target.pause){ev.target.muted=true;ev.target.volume=0;ev.target.pause();}}catch(e){}},true);"
                + "document.addEventListener('volumechange',function(ev){try{if(window.__ssSilent&&ev.target){ev.target.muted=true;ev.target.volume=0;}}catch(e){}},true);"
                + "var base=null; var of=window.fetch;"
                + "window.fetch=function(input,init){"
                + "  try{"
                + "    var u=typeof input==='string'?input:(input&&input.url);"
                + "    if(u&&u.indexOf('/api/resolve')>-1&&u.indexOf('only=')<0&&!base){"
                + "      var h={}; var ih=(init&&init.headers)||{};"
                + "      if(ih.forEach) ih.forEach(function(v,k){h[k]=v;}); else for(var k in ih) h[k]=ih[k];"
                + "      base={url:u,headers:h};"
                + "      send({type:'vb_base',url:u,headerNames:Object.keys(h)});"
                + "    }"
                + "  }catch(e){}"
                + "  return of.apply(this,arguments);"
                + "};"
                + "(async function run(){"
                + "  send({type:'vb_inject_ok',url:location.origin+location.pathname});"
                + "  for(var i=0;i<80&&!(window.__VB__&&window.__vbTok&&base);i++) await wait(100);"
                + "  var vb=window.__VB__;"
                + "  if(!vb||!base){send({type:'vb_fail',reason:'no_page_data',hasVB:!!vb,hasTok:!!window.__vbTok,hasBase:!!base});return;}"
                + "  var out=[]; var srvs=Array.isArray(vb.servers)?vb.servers:[];"
                + "  for(var idx=0;idx<srvs.length;idx++){"
                + "    var s=srvs[idx]; if(!s||!s.id) continue;"
                + "    var sep=base.url.indexOf('?')>-1?'&':'?';"
                + "    var target=base.url+sep+'only='+encodeURIComponent(s.id);"
                + "    var rec={id:s.id,name:s.name||s.id,attempt:1};"
                + "    for(var att=1;att<=2;att++){"
                + "      rec.attempt=att;"
                + "      var t0=Date.now(); var ac=new AbortController(); var to=setTimeout(function(){ac.abort();},7500);"
                + "      try{"
                + "        var r=await of.call(window,target,{headers:base.headers,signal:ac.signal});"
                + "        rec.http=r.status; rec.ms=Date.now()-t0; rec.retryAfter=r.headers.get('retry-after')||'';"
                + "        var txt=await r.text(); rec.bytes=txt.length;"
                + "        if(r.ok){"
                + "          try{"
                + "            var j=JSON.parse(txt);"
                + "            rec.keys=Object.keys(j);"
                + "            rec.streamKeys=j.stream?Object.keys(j.stream):[];"
                + "            rec.sourceCount=(j.stream&&j.stream.sources&&j.stream.sources.length)||0;"
                + "            rec.json=txt.length<260000?j:null;"
                + "            rec.bodyHead=txt.slice(0,220);"
                + "          }catch(e){rec.parseError=String(e);rec.bodyHead=txt.slice(0,220);}"
                + "          break;"
                + "        } else {"
                + "          rec.bodyHead=txt.slice(0,200);"
                + "          if(r.status===429&&att<2){var ra=parseInt(r.headers.get('retry-after')||'0',10);await wait(ra>0?Math.min(ra*1000,4000):1800);continue;}"
                + "          if(r.status>=500&&att<2){await wait(1200);continue;}"
                + "          break;"
                + "        }"
                + "      }catch(e){"
                + "        rec.ms=Date.now()-t0; rec.error=String(e&&e.name||e);"
                + "        if(rec.error==='AbortError') break;"
                + "        if(att<2){await wait(1200);continue;}"
                + "      }finally{clearTimeout(to);}"
                + "    }"
                + "    out.push(rec);"
                + "    send({type:'vb_srv',rec:rec});"
                + "    if(rec.http===429){send({type:'vb_rate_limited',serverId:s.id,retryAfter:rec.retryAfter||''});break;}"
                + "    if(idx<srvs.length-1) await wait(650);"
                + "  }"
                + "  send({type:'vb_done',title:vb.title||null,servers:out});"
                + "})();"
                + "})();";

            WebViewCompat.addDocumentStartJavaScript(bridgeWebView, script, VIDBOLT_ORIGINS);
            bridgeVbSupported = true;
            Log.i(TAG, "Registered Strategy A SoulstashVB on bridge WebView");
        } catch (Exception e) {
            bridgeVbSupported = false;
            Log.w(TAG, "vb_inject_unsupported:err=" + e.getMessage(), e);
        }
    }

    private void handleStrategyAVbMessage(String raw, String sourceOrigin) {
        try {
            JSONObject msg = new JSONObject(raw);
            String type = msg.optString("type");
            String framePath = msg.optString("framePath", "");
            long now = System.currentTimeMillis();

            // Buffer messages arriving before extract() starts so nothing from the visible iframe is lost
            if (!active || !activeProvider.contains("vidbolt")) {
                if (now - vbLastMsgMs > 15000 || (!framePath.isEmpty() && !framePath.equals(vbLastFramePath))) {
                    vbBufferedMsgs.clear();
                }
                vbLastFramePath = framePath;
                vbLastMsgMs = now;
                if (vbBufferedMsgs.size() < 40) vbBufferedMsgs.add(msg);
                return;
            }

            // Ignore stale frame messages if active URL points to a different title/episode
            String activePath = "";
            try { activePath = Uri.parse(activeUrl).getPath(); } catch (Exception ignored) {}
            if (!framePath.isEmpty() && activePath != null && !activePath.isEmpty() && !activePath.equals(framePath)) {
                return;
            }
            processStrategyAVbMsgForActiveJob(activeGen, msg, sourceOrigin);
        } catch (Exception e) {
            logLine("vb_bridge_parse_err:" + e.getMessage());
        }
    }

    private void processStrategyAVbMsgForActiveJob(int gen, JSONObject msg, String sourceOrigin) {
        if (!active || activeGen != gen) {
            emitLive("log", "vidbolt", "vb_abort:gen_changed:gen=" + gen);
            return;
        }
        String type = msg.optString("type");
        String baseOrigin = (sourceOrigin != null && !sourceOrigin.isEmpty()) ? originOf(sourceOrigin) : originOf(activeUrl);
        if (baseOrigin.isEmpty()) baseOrigin = "https://vidbolt.xyz";

        if ("vb_inject_ok".equals(type)) {
            logLine("vb_inject_ok:" + msg.optString("url"));
            return;
        }
        if ("vb_base".equals(type)) {
            vbSawBase = true;
            if (vbFallbackRunnable != null) {
                mainHandler.removeCallbacks(vbFallbackRunnable);
                vbFallbackRunnable = null;
            }
            JSONArray hNames = msg.optJSONArray("headerNames");
            String hStr = hNames != null ? hNames.toString() : "[]";
            logLine("vb_base:" + shorten(msg.optString("url"), 110) + ":hdrs=" + hStr);
            return;
        }
        if ("vb_rate_limited".equals(type)) {
            logLine("vb_rate_limited:" + msg.optString("serverId"));
            return;
        }
        if ("vb_fail".equals(type)) {
            logLine("vb_fail:reason=" + msg.optString("reason")
                + ":hasVB=" + msg.optBoolean("hasVB")
                + ":hasTok=" + msg.optBoolean("hasTok")
                + ":hasBase=" + msg.optBoolean("hasBase"));
            triggerVidBoltStrategyB(gen, "strategy_a_" + msg.optString("reason"));
            return;
        }
        if ("vb_srv".equals(type)) {
            JSONObject rec = msg.optJSONObject("rec");
            if (rec == null) return;
            String sid = rec.optString("id", "unknown");
            synchronized (lock) {
                for (JSObject prev : capturedServerOutcomes) {
                    if (sid.equals(prev.optString("serverId")) && "ok".equals(prev.optString("status"))) {
                        return;
                    }
                }
            }
            String sname = rec.optString("name", sid);
            int att = rec.optInt("attempt", 1);
            int http = rec.optInt("http", 0);
            long ms = rec.optLong("ms", 0);
            int bytes = rec.optInt("bytes", 0);
            int srcCount = rec.optInt("sourceCount", 0);
            String err = rec.optString("error", "");
            JSONArray keysArr = rec.optJSONArray("keys");
            String keysStr = keysArr != null ? keysArr.toString().replace("\"", "") : "";

            String outcome;
            if (!err.isEmpty()) outcome = err.toLowerCase(Locale.ROOT).contains("abort") ? "timeout" : "error";
            else if (http == 403 || http == 429) outcome = "blocked";
            else if (http == 200 && srcCount > 0) outcome = "ok";
            else if (http == 200) outcome = "empty";
            else outcome = "error";

            String httpDisp = http > 0 ? String.valueOf(http) : (err.isEmpty() ? "err" : err);
            logLine("vidbolt:" + sid + ":a" + att + ":http=" + httpDisp + ":ms=" + ms + ":bytes=" + bytes + ":keys=" + keysStr + ":sources=" + srcCount + ":outcome=" + outcome);

            JSObject soJs = new JSObject();
            soJs.put("sourceId", "vidbolt");
            soJs.put("serverId", sid);
            soJs.put("serverName", sname);
            soJs.put("status", outcome);
            soJs.put("http", http);
            soJs.put("ms", ms);
            soJs.put("bytes", bytes);
            soJs.put("sources", srcCount);
            soJs.put("lastError", "ok".equals(outcome) || "empty".equals(outcome) ? "" : ("http-" + httpDisp));
            synchronized (lock) {
                capturedServerOutcomes.add(soJs);
            }

            if ("ok".equals(outcome)) {
                JSONObject j = rec.optJSONObject("json");
                JSONObject streamObj = j != null ? j.optJSONObject("stream") : null;
                if (streamObj != null) {
                    long freshUntil = streamObj.optLong("freshUntil", 0L);
                    activeFreshUntil = freshUntil;
                    JSArray batchStreams = new JSArray();
                    JSONArray sources = streamObj.optJSONArray("sources");
                    if (sources != null) {
                        for (int si = 0; si < sources.length(); si++) {
                            JSONObject src = sources.optJSONObject(si);
                            if (src == null) continue;
                            String su = src.optString("url");
                            String sq = src.optString("quality", "");
                            String sl = src.isNull("language") ? "" : src.optString("language", "");
                            if (sl.contains(",")) sl = "";
                            if (su != null && su.startsWith("http")) {
                                addStream(su, sname, sl, sq, baseOrigin + "/", baseOrigin);
                                JSObject bs = new JSObject();
                                bs.put("url", su);
                                bs.put("serverLabel", sname);
                                bs.put("language", sl);
                                bs.put("quality", sq);
                                String sProto = su.toLowerCase(Locale.ROOT).contains(".mpd") ? "dash"
                                    : su.toLowerCase(Locale.ROOT).contains(".mp4") ? "mp4" : "hls";
                                bs.put("protocol", sProto);
                                bs.put("noReferer", "mp4".equals(sProto) && su.toLowerCase(Locale.ROOT).contains("hakunaymatata"));
                                bs.put("referer", baseOrigin + "/");
                                bs.put("origin", baseOrigin);
                                if (freshUntil > 0L) bs.put("freshUntil", freshUntil);
                                batchStreams.put(bs);
                            }
                        }
                    }
                    activeFreshUntil = 0L;
                    if (batchStreams.length() > 0 && liveListener != null) {
                        JSObject ev = new JSObject();
                        ev.put("kind", "vb_srv_streams");
                        ev.put("provider", "vidbolt");
                        ev.put("sourceUrl", activeUrl);
                        ev.put("serverId", sid);
                        ev.put("serverName", sname);
                        ev.put("freshUntil", freshUntil);
                        ev.put("streams", batchStreams);
                        ev.put("message", "progressive:" + sid + ":" + batchStreams.length());
                        ev.put("ts", System.currentTimeMillis());
                        ev.put("elapsedMs", startedAt > 0 ? System.currentTimeMillis() - startedAt : 0);
                        ev.put("streamCount", capturedStreams.size());
                        try { liveListener.onLiveEvent(ev); } catch (Exception ignored) {}
                    }
                    JSONArray subs = streamObj.optJSONArray("subtitles");
                    if (subs != null) {
                        for (int subi = 0; subi < subs.length(); subi++) {
                            JSONObject sub = subs.optJSONObject(subi);
                            if (sub == null) continue;
                            String subUrl = sub.optString("url");
                            String subLabel = sub.optString("label", sub.optString("language", sname));
                            if (subUrl != null && subUrl.startsWith("http")) {
                                addSubtitle(subUrl, subLabel, baseOrigin + "/", baseOrigin);
                            }
                        }
                    }
                }
            } else if (!"empty".equals(outcome)) {
                String bodyHead = rec.optString("bodyHead", "");
                if (!bodyHead.isEmpty()) logLine("vidbolt:" + sid + ":body=" + shorten(bodyHead.replaceAll("\\s+", " "), 140));
            }
            return;
        }
        if ("vb_done".equals(type)) {
            int okC = 0, emptyC = 0, blockedC = 0;
            synchronized (lock) {
                for (JSObject o : capturedServerOutcomes) {
                    String st = o.optString("status");
                    if ("ok".equals(st)) okC++;
                    else if ("empty".equals(st)) emptyC++;
                    else if ("blocked".equals(st)) blockedC++;
                }
            }
            logLine("vb_done:ok=" + okC + ":empty=" + emptyC + ":blocked=" + blockedC);
            if (vbFallbackRunnable != null) {
                mainHandler.removeCallbacks(vbFallbackRunnable);
                vbFallbackRunnable = null;
            }
            boolean hasStreams = !capturedStreams.isEmpty();
            finishJob(gen, hasStreams, hasStreams ? "vb_inject_done" : "vb_empty");
        }
    }

    private void triggerVidBoltStrategyB(int gen, String why) {
        if (!active || activeGen != gen || vbFallbackStarted) return;
        vbFallbackStarted = true;
        if (vbFallbackRunnable != null) {
            mainHandler.removeCallbacks(vbFallbackRunnable);
            vbFallbackRunnable = null;
        }
        logLine("vb_fallback_strategy_b:" + why);
        extractVidBoltDirect(gen, activeUrl, "", "", 0, 0);
    }

    public void extract(String provider, String url, String mediaType, String tmdbId, int season, int episode, int timeoutMs, Callback callback) {
        final int gen = generation.incrementAndGet();
        final int clampedTimeout = Math.max(5000, Math.min(timeoutMs > 0 ? timeoutMs : 15000, 42000));

        mainHandler.post(() -> {
            cancelInternal(false, false, "new_generation");
            try {
                ensureWebView();
                if (webView != null) {
                    webView.onResume();
                    webView.resumeTimers();
                    applyWebViewAttachment(activityRef.get(), previewVisible);
                }
            } catch (Exception e) {
                JSObject err = new JSObject();
                err.put("ok", false);
                err.put("provider", provider);
                err.put("note", "init_failed");
                err.put("error", "WebView init failed: " + e.getMessage());
                err.put("streams", new JSArray());
                err.put("subtitles", new JSArray());
                callback.onComplete(err);
                return;
            }

            synchronized (lock) {
                capturedStreams.clear();
                capturedSubtitles.clear();
                capturedThumbs.clear();
                capturedApis.clear();
                capturedRequests.clear();
                capturedTimeline.clear();
                capturedLogs.clear();
                capturedServerOutcomes.clear();
                seenKeys.clear();
            }
            vbFallbackStarted = false;
            vbSawBase = false;
            activeFreshUntil = 0L;
            dfsClicks = 0;
            activeTimeoutMs = clampedTimeout;
            firstMediaMs = -1L;
            sawPageError = false;
            sawChallenge = false;
            lastHttpErrorCode = 0;
            lastMainFrameError = "";
            active = true;
            jobUsedWebView = false;
            activeGen = gen;
            activeProvider = provider == null ? "" : provider.toLowerCase(Locale.ROOT);
            activeUrl = url == null ? "" : url;
            try {
                String newPath = Uri.parse(activeUrl).getPath();
                if (newPath != null && !newPath.isEmpty() && !newPath.equals(vbLastFramePath)) {
                    vbBufferedMsgs.clear();
                    vbLastFramePath = "";
                }
            } catch (Exception ignored) {}
            startedAt = System.currentTimeMillis();
            activeCallback = callback;
            recordTimeline("extract_start", activeProvider + " timeout=" + clampedTimeout + "ms");

            emitLive("start", activeProvider, "start:" + shorten(activeUrl, 90));

            timeoutRunnable = () -> {
                if (activeGen == gen && active) {
                    if (webView != null) {
                        String diagJs = "(function(){try{"
                            + "var cn=(document.cookie||'').split(';').map(function(s){return s.trim().split('=')[0];}).filter(Boolean).join(',');"
                            + "SoulstashExtractor.onLog('timeout_diag:title='+(document.title||'').slice(0,50)+'|rs='+document.readyState+'|cookies='+cn+'|url='+location.href.slice(0,90));"
                            + "}catch(e){}})();";
                        try { webView.evaluateJavascript(diagJs, null); } catch (Exception ignored) {}
                    }
                    mainHandler.postDelayed(() -> finishJob(gen, !capturedStreams.isEmpty(), "timeout"), 250);
                }
            };
            mainHandler.postDelayed(timeoutRunnable, clampedTimeout);

            Log.i(TAG, "Starting extraction gen=" + gen + " provider=" + activeProvider + " url=" + activeUrl);
            try {
                // Guard: refuse to run when URL path type does not match title mediaType (prevents /anime/ on movie)
                String checkPath = "";
                try { checkPath = Uri.parse(activeUrl).getPath(); } catch (Exception ignored) {}
                String cp = checkPath == null ? "" : checkPath.toLowerCase(Locale.ROOT);
                String mt = mediaType == null ? "" : mediaType.toLowerCase(Locale.ROOT);
                boolean typeMismatch = ("movie".equals(mt) && (cp.contains("/anime/") || cp.contains("/tv/")))
                    || (("tv".equals(mt) || "series".equals(mt)) && cp.contains("/movie/"));
                if (typeMismatch) {
                    logLine("source_mismatch:mediaType=" + mt + ":url=" + shorten(activeUrl, 120));
                    finishJob(gen, false, "source_mismatch");
                    return;
                }
                if (activeProvider.contains("vidbolt")) {
                    jobUsedWebView = false;
                    if (!bridgeVbSupported) {
                        logLine("vb_inject_unsupported");
                        triggerVidBoltStrategyB(gen, "inject_unsupported");
                        return;
                    }
                    // Drain any buffered Strategy A messages already sent by the visible iframe!
                    String activePath = "";
                    try { activePath = Uri.parse(activeUrl).getPath(); } catch (Exception ignored) {}
                    List<JSONObject> replay = new ArrayList<>();
                    if (System.currentTimeMillis() - vbLastMsgMs < 20000
                        && (vbLastFramePath.isEmpty() || activePath == null || activePath.isEmpty() || activePath.equals(vbLastFramePath))) {
                        replay.addAll(vbBufferedMsgs);
                    }
                    vbBufferedMsgs.clear();
                    for (JSONObject m : replay) {
                        if (!active || activeGen != gen) return;
                        processStrategyAVbMsgForActiveJob(gen, m, originOf(activeUrl));
                    }
                    // If replay didn't already finish the job, fall back to Strategy B fast when there is no
                    // fresh visible VidBolt iframe (instead of idling 8s); keep 8s grace only if one is active.
                    if (active && activeGen == gen && !vbSawBase && !vbFallbackStarted) {
                        boolean hasFreshVisibleVb = System.currentTimeMillis() - vbLastMsgMs < 20000 && !vbLastFramePath.isEmpty();
                        long waitMs = hasFreshVisibleVb ? 8000L : 1500L;
                        vbFallbackRunnable = () -> {
                            if (active && activeGen == gen && !vbSawBase) {
                                triggerVidBoltStrategyB(gen, hasFreshVisibleVb ? "no_base_8s" : "no_visible_vb_1.5s");
                            }
                        };
                        mainHandler.postDelayed(vbFallbackRunnable, waitMs);
                    }
                } else if (activeProvider.contains("vidrift")
                    || activeProvider.contains("vidout")
                    || activeProvider.contains("vidly")
                    || activeProvider.contains("filmu")
                    || activeProvider.contains("framextv")
                    || activeProvider.contains("vidfast")
                    || activeProvider.contains("vidsrc_pm")
                    || activeProvider.contains("hdplay4u")) {
                    // VidRift returns 403, VidOut redirects top-level to google.com, Vidly redirects to /embed-only,
                    // and VidFast/VidSrcPM/HDPlay4u require iframe headers;
                    // (Note: 2embed throws cross-origin SecurityError inside iframe wrapper, so load it top-level!)
                    // load inside a real <iframe> so Chromium sends Sec-Fetch-Dest: iframe + valid Referer.
                    jobUsedWebView = true;
                    String iframeSrc = activeUrl;
                    if (activeProvider.contains("hdplay4u")) {
                        // HDPlay4u requires embed=1 and defaults autoplay=false; without autoplay=1&muted=1
                        // player.js never calls hls.loadSource() inside a headless WebView.
                        String sep = iframeSrc.contains("?") ? "&" : "?";
                        if (!iframeSrc.contains("embed=")) {
                            iframeSrc += sep + "embed=1";
                            sep = "&";
                        }
                        if (!iframeSrc.contains("autoplay=")) {
                            iframeSrc += sep + "autoplay=1";
                            sep = "&";
                        }
                        if (!iframeSrc.contains("muted=")) {
                            iframeSrc += sep + "muted=1";
                        }
                    }
                    String safeSrc = iframeSrc.replace("'", "%27").replace("\"", "%22").replace("<", "").replace(">", "");
                    String frameHtml = "<!doctype html><html><head><meta charset='utf-8'></head>"
                        + "<body style='margin:0;background:#0a0a0d;overflow:hidden'>"
                        + "<iframe src='" + safeSrc + "' allow='autoplay *; encrypted-media *; picture-in-picture *' "
                        + "style='width:100vw;height:100vh;border:0;display:block'></iframe></body></html>";
                    webView.loadDataWithBaseURL("https://soulstash.onrender.com/", frameHtml, "text/html", "utf-8", null);
                } else {
                    jobUsedWebView = true;
                    webView.loadUrl(activeUrl);
                }
            } catch (Exception e) {
                finishJob(gen, false, "loadUrl_err:" + e.getMessage());
            }
        });
    }

    private static final Pattern VB_SERVERS_JSON = Pattern.compile("window\\.__VB__\\s*=\\s*(\\{.*?\\});", Pattern.DOTALL);
    private static final Pattern VB_TOK_PATTERN = Pattern.compile("window\\.__vbTok\\s*=\\s*[\"']([^\"']+)[\"']");

    private void extractVidBoltDirect(int gen, String targetUrl, String mediaType, String tmdbId, int season, int episode) {
        new Thread(() -> {
            String baseOrigin = originOf(targetUrl);
            if (baseOrigin.isEmpty()) baseOrigin = "https://vidbolt.xyz";
            final String fOrigin = baseOrigin;

            String html = "";
            int htmlCode = 0;
            long hStart = System.currentTimeMillis();
            java.net.HttpURLConnection conn = null;
            try {
                conn = (java.net.HttpURLConnection) new java.net.URL(targetUrl).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(10000);
                conn.setRequestProperty("User-Agent", DEFAULT_UA);
                conn.setRequestProperty("Referer", "https://soulstash.onrender.com/");
                conn.setRequestProperty("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
                conn.setRequestProperty("Sec-Fetch-Dest", "iframe");
                conn.setRequestProperty("Sec-Fetch-Mode", "navigate");
                conn.setRequestProperty("Sec-Fetch-Site", "cross-site");
                logLine("vb_fetch_start:" + shorten(targetUrl, 120) + ":hdrs=[User-Agent,Referer,Accept,Sec-Fetch-Dest,Sec-Fetch-Mode,Sec-Fetch-Site]");
                htmlCode = conn.getResponseCode();
                java.io.InputStream is = (htmlCode >= 200 && htmlCode < 400) ? conn.getInputStream() : conn.getErrorStream();
                if (is != null) {
                    java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = is.read(buf)) != -1 && bos.size() < 512 * 1024) bos.write(buf, 0, n);
                    is.close();
                    html = bos.toString("UTF-8");
                }
            } catch (Exception e) {
                logLine("vb_html_err:" + e.getMessage());
            } finally {
                if (conn != null) try { conn.disconnect(); } catch (Exception ignored) {}
            }

            if (!active || activeGen != gen) {
                emitLive("log", "vidbolt", "vb_abort:gen_changed:gen=" + gen);
                return;
            }

            long hMs = System.currentTimeMillis() - hStart;
            if (htmlCode == 403 || htmlCode == 404) {
                logLine("vb_html:http=" + htmlCode + ":ms=" + hMs + ":bytes=" + html.length() + ":body=" + shorten(html.replaceAll("\\s+", " "), 200));
                final int fCode = htmlCode;
                mainHandler.post(() -> finishJob(gen, false, "failed:blocked:" + fCode));
                return;
            }

            String tok = "";
            Matcher tm = VB_TOK_PATTERN.matcher(html);
            if (tm.find()) tok = tm.group(1);

            List<String> serverIds = new ArrayList<>();
            List<String> serverNames = new ArrayList<>();
            String baseQuery = "";
            Matcher sm = VB_SERVERS_JSON.matcher(html);
            if (sm.find()) {
                try {
                    JSONObject vb = new JSONObject(sm.group(1));
                    JSONObject tObj = vb.optJSONObject("title");
                    if (tObj != null && !tObj.optString("id").isEmpty()) {
                        String tType = tObj.optString("type", "movie");
                        String tId = tObj.optString("id");
                        StringBuilder qb = new StringBuilder();
                        qb.append("type=").append(java.net.URLEncoder.encode(tType, "UTF-8"));
                        qb.append("&id=").append(java.net.URLEncoder.encode(tId, "UTF-8"));
                        String tIdType = tObj.optString("idType", "");
                        if (!tIdType.isEmpty()) qb.append("&idType=").append(java.net.URLEncoder.encode(tIdType, "UTF-8"));
                        String tSeason = tObj.optString("season", "");
                        String tEpisode = tObj.optString("episode", "");
                        if (!tSeason.isEmpty() && !"0".equals(tSeason)) qb.append("&season=").append(java.net.URLEncoder.encode(tSeason, "UTF-8"));
                        if (!tEpisode.isEmpty() && !"0".equals(tEpisode)) qb.append("&episode=").append(java.net.URLEncoder.encode(tEpisode, "UTF-8"));
                        baseQuery = qb.toString();
                    }
                    JSONArray arr = vb.optJSONArray("servers");
                    if (arr != null) {
                        for (int i = 0; i < arr.length(); i++) {
                            JSONObject o = arr.optJSONObject(i);
                            String sid = o != null ? o.optString("id") : arr.optString(i);
                            String sname = o != null ? o.optString("name", sid) : sid;
                            if (sid != null && !sid.isEmpty()) {
                                serverIds.add(sid);
                                serverNames.add(sname.isEmpty() ? sid : sname);
                            }
                        }
                    }
                } catch (Exception e) {
                    logLine("vb_parse_err:" + e.getMessage());
                }
            }

            logLine("vb_html:http=" + htmlCode + ":ms=" + hMs + ":bytes=" + html.length() + ":tok=" + (!tok.isEmpty()) + ":srvs=" + TextUtils.join(",", serverIds) + ":q=" + baseQuery);

            if (tok.isEmpty() || serverIds.isEmpty() || baseQuery.isEmpty()) {
                logLine("vb_html_body:" + shorten(html.replaceAll("\\s+", " "), 200));
                final int fHtmlCode = htmlCode;
                mainHandler.post(() -> finishJob(gen, false, "vb_html_" + fHtmlCode));
                return;
            }

            int okServers = 0;
            int emptyServers = 0;
            int blockedServers = 0;
            for (int i = 0; i < serverIds.size(); i++) {
                if (!active || activeGen != gen) {
                    emitLive("log", "vidbolt", "vb_abort:gen_changed:gen=" + gen);
                    return;
                }
                String sid = serverIds.get(i);
                String sname = serverNames.get(i);
                String apiUrl = fOrigin + "/api/resolve?" + baseQuery + "&hevc=0&only=" + sid;
                long sStart = System.currentTimeMillis();
                int code = 0;
                int bodyBytes = 0;
                int addedCount = 0;
                String keysStr = "";
                String outcome = "error";
                String body = "";
                java.net.HttpURLConnection sc = null;
                try {
                    sc = (java.net.HttpURLConnection) new java.net.URL(apiUrl).openConnection();
                    sc.setInstanceFollowRedirects(true);
                    sc.setConnectTimeout(6000);
                    sc.setReadTimeout(8000);
                    sc.setRequestProperty("User-Agent", DEFAULT_UA);
                    sc.setRequestProperty("Referer", targetUrl);
                    sc.setRequestProperty("x-vb-token", tok);
                    sc.setRequestProperty("Accept", "*/*");
                    sc.setRequestProperty("Sec-Fetch-Dest", "empty");
                    sc.setRequestProperty("Sec-Fetch-Mode", "cors");
                    sc.setRequestProperty("Sec-Fetch-Site", "same-origin");
                    if (i == 0) {
                        logLine("vb_resolve_first:" + shorten(apiUrl, 120) + ":hdrs=[User-Agent,Referer,x-vb-token,Accept,Sec-Fetch-Dest,Sec-Fetch-Mode,Sec-Fetch-Site]");
                    }
                    code = sc.getResponseCode();
                    java.io.InputStream is = (code >= 200 && code < 400) ? sc.getInputStream() : sc.getErrorStream();
                    if (is != null) {
                        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = is.read(buf)) != -1 && bos.size() < 256 * 1024) bos.write(buf, 0, n);
                        is.close();
                        body = bos.toString("UTF-8");
                        bodyBytes = body.length();
                    }
                    if (code == 200 && !body.isEmpty()) {
                        JSONObject j = new JSONObject(body);
                        List<String> kList = new ArrayList<>();
                        java.util.Iterator<String> it = j.keys();
                        while (it.hasNext() && kList.size() < 10) kList.add(it.next());
                        keysStr = TextUtils.join(",", kList);
                        JSONObject streamObj = j.optJSONObject("stream");
                        if (streamObj != null) {
                            JSONArray sources = streamObj.optJSONArray("sources");
                            if (sources != null) {
                                for (int si = 0; si < sources.length(); si++) {
                                    JSONObject src = sources.optJSONObject(si);
                                    if (src == null) continue;
                                    String su = src.optString("url");
                                    String sq = src.optString("quality", "");
                                    String sl = src.isNull("language") ? "" : src.optString("language", "");
                                    if (sl.contains(",")) sl = ""; // multi-audio HLS manifest provides exact tracks via #EXT-X-MEDIA
                                    if (su != null && su.startsWith("http")) {
                                        addStream(su, sname, sl, sq, fOrigin + "/", fOrigin);
                                        addedCount++;
                                    }
                                }
                            }
                            JSONArray subs = streamObj.optJSONArray("subtitles");
                            if (subs != null) {
                                for (int subi = 0; subi < subs.length(); subi++) {
                                    JSONObject sub = subs.optJSONObject(subi);
                                    if (sub == null) continue;
                                    String subUrl = sub.optString("url");
                                    String subLabel = sub.optString("label", sub.optString("language", sname));
                                    if (subUrl != null && subUrl.startsWith("http")) {
                                        addSubtitle(subUrl, subLabel, fOrigin + "/", fOrigin);
                                    }
                                }
                            }
                        }
                        if (addedCount > 0) {
                            outcome = "ok";
                            okServers++;
                        } else {
                            outcome = "empty";
                            emptyServers++;
                        }
                    } else if (code == 403 || code == 429) {
                        outcome = "blocked";
                        blockedServers++;
                    } else {
                        outcome = "error";
                    }
                } catch (java.net.SocketTimeoutException te) {
                    outcome = "timeout";
                } catch (Exception e) {
                    outcome = "error";
                    body = String.valueOf(e.getMessage());
                } finally {
                    if (sc != null) try { sc.disconnect(); } catch (Exception ignored) {}
                }

                long sMs = System.currentTimeMillis() - sStart;
                String httpDisp = code > 0 ? String.valueOf(code) : outcome;
                logLine("vidbolt:" + sid + ":a1:http=" + httpDisp + ":ms=" + sMs + ":bytes=" + bodyBytes + ":keys=" + keysStr + ":sources=" + addedCount + ":outcome=" + outcome);
                if (!"ok".equals(outcome) && !"empty".equals(outcome) && !body.isEmpty()) {
                    logLine("vidbolt:" + sid + ":body=" + shorten(body.replaceAll("\\s+", " "), 200));
                }

                JSObject soJs = new JSObject();
                soJs.put("sourceId", "vidbolt");
                soJs.put("serverId", sid);
                soJs.put("serverName", sname);
                soJs.put("status", outcome);
                soJs.put("http", code);
                soJs.put("ms", sMs);
                soJs.put("bytes", bodyBytes);
                soJs.put("sources", addedCount);
                soJs.put("lastError", ("ok".equals(outcome) || "empty".equals(outcome)) ? "" : ("http-" + httpDisp));
                synchronized (lock) {
                    capturedServerOutcomes.add(soJs);
                }

                if (code == 429) {
                    logLine("vb_rate_limited:" + sid);
                    break;
                }
                if (i < serverIds.size() - 1) {
                    try { Thread.sleep(600); } catch (InterruptedException ignored) {}
                }
            }

            logLine("vb_done:ok=" + okServers + ":empty=" + emptyServers + ":blocked=" + blockedServers);
            mainHandler.post(() -> finishJob(gen, !capturedStreams.isEmpty(), !capturedStreams.isEmpty() ? "vb_direct_ok" : "vb_empty"));
        }).start();
    }

    public void cancel() {
        cancel("native_cancel");
    }

    public void cancel(String reason) {
        final String r = (reason == null || reason.isEmpty()) ? "unknown" : reason;
        generation.incrementAndGet();
        mainHandler.post(() -> cancelInternal(true, true, r));
    }

    public void destroy() {
        generation.incrementAndGet();
        mainHandler.post(() -> {
            cancelInternal(true, true, "destroy");
            detachPreview();
            if (webView != null) {
                try {
                    webView.loadUrl("about:blank");
                    webView.destroy();
                } catch (Exception ignored) {}
                webView = null;
            }
        });
    }

    private void cancelInternal(boolean invokeCallback, boolean loadBlank, String reason) {
        if (timeoutRunnable != null) {
            mainHandler.removeCallbacks(timeoutRunnable);
            timeoutRunnable = null;
        }
        if (vbFallbackRunnable != null) {
            mainHandler.removeCallbacks(vbFallbackRunnable);
            vbFallbackRunnable = null;
        }
        if (injectRunnable != null) {
            mainHandler.removeCallbacks(injectRunnable);
            injectRunnable = null;
        }
        if (streamFinishRunnable != null) {
            mainHandler.removeCallbacks(streamFinishRunnable);
            streamFinishRunnable = null;
        }
        boolean wasActive = active;
        int prevGen = activeGen;
        String prevProv = activeProvider;
        Callback prev = activeCallback;
        active = false;
        activeCallback = null;
        if (wasActive || !"new_generation".equals(reason)) {
            emitLive("log", prevProv, "cancelled:gen=" + prevGen + ":wasActive=" + wasActive + ":provider=" + prevProv + ":reason=" + reason);
        }
        if (webView != null && jobUsedWebView) {
            try {
                webView.evaluateJavascript("try{document.querySelectorAll('video,audio').forEach(function(m){m.muted=true;m.volume=0;m.pause();m.src='';});}catch(e){}", null);
                webView.stopLoading();
                if (loadBlank) webView.loadUrl("about:blank");
            } catch (Exception ignored) {}
        }
        if (invokeCallback && prev != null) {
            prev.onComplete(buildResult(false, "cancelled:" + reason));
        }
    }

    private void finishJob(int gen, boolean ok, String note) {
        if (!active || activeGen != gen) return;
        if (timeoutRunnable != null) {
            mainHandler.removeCallbacks(timeoutRunnable);
            timeoutRunnable = null;
        }
        if (vbFallbackRunnable != null) {
            mainHandler.removeCallbacks(vbFallbackRunnable);
            vbFallbackRunnable = null;
        }
        if (injectRunnable != null) {
            mainHandler.removeCallbacks(injectRunnable);
            injectRunnable = null;
        }
        if (streamFinishRunnable != null) {
            mainHandler.removeCallbacks(streamFinishRunnable);
            streamFinishRunnable = null;
        }
        Callback cb = activeCallback;
        String finishedProvider = activeProvider;
        active = false;
        activeCallback = null;
        JSObject res = buildResult(ok, note);
        emitLive(ok ? "done" : "error", finishedProvider, "finish:note=" + note + ":ok=" + ok + ":streams=" + capturedStreams.size() + ":clicks=" + dfsClicks);
        if (webView != null && jobUsedWebView) {
            try {
                webView.evaluateJavascript("try{document.querySelectorAll('video,audio').forEach(function(m){m.muted=true;m.volume=0;m.pause();m.src='';});}catch(e){}", null);
                webView.stopLoading();
                webView.loadUrl("about:blank");
            } catch (Exception ignored) {}
        }
        Log.i(TAG, "Finished gen=" + gen + " provider=" + finishedProvider + " ok=" + ok + " streams=" + capturedStreams.size() + " note=" + note + " ms=" + (System.currentTimeMillis() - startedAt));
        if (cb != null) cb.onComplete(res);
    }

    private JSObject buildResult(boolean ok, String note) {
        JSObject res = new JSObject();
        res.put("ok", ok);
        res.put("provider", activeProvider);
        res.put("url", redactUrl(activeUrl));
        res.put("note", note == null ? "" : note);
        res.put("failStage", ok ? "" : classifyFailStage(note));
        res.put("timeoutMs", activeTimeoutMs);
        res.put("firstMediaMs", firstMediaMs);
        res.put("networkType", getNetworkType());
        res.put("webviewVersion", getWebViewVersion());
        if (!lastMainFrameError.isEmpty()) res.put("mainFrameError", lastMainFrameError);
        if (lastHttpErrorCode > 0) res.put("lastHttpStatus", lastHttpErrorCode);
        res.put("dfsClicks", dfsClicks);
        res.put("elapsedMs", System.currentTimeMillis() - startedAt);
        JSArray streamsArr = new JSArray();
        JSArray subsArr = new JSArray();
        JSArray thumbsArr = new JSArray();
        JSArray apisArr = new JSArray();
        JSArray reqsArr = new JSArray();
        JSArray timelineArr = new JSArray();
        JSArray logsArr = new JSArray();
        JSArray outcomesArr = new JSArray();
        synchronized (lock) {
            for (JSObject s : capturedStreams) streamsArr.put(s);
            for (JSObject sub : capturedSubtitles) subsArr.put(sub);
            for (JSObject th : capturedThumbs) thumbsArr.put(th);
            for (JSObject a : capturedApis) apisArr.put(a);
            for (JSObject rq : capturedRequests) reqsArr.put(rq);
            for (JSObject tl : capturedTimeline) timelineArr.put(tl);
            for (String lg : capturedLogs) logsArr.put(lg);
            for (JSObject o : capturedServerOutcomes) outcomesArr.put(o);
        }
        res.put("streams", streamsArr);
        res.put("subtitles", subsArr);
        res.put("thumbs", thumbsArr);
        res.put("apis", apisArr);
        res.put("networkEvents", reqsArr);
        res.put("timeline", timelineArr);
        res.put("logs", logsArr);
        res.put("serverOutcomes", outcomesArr);
        return res;
    }

    private void registerHardMuteDocumentStart() {
        if (webView == null) return;
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                WebViewCompat.addDocumentStartJavaScript(
                    webView,
                    buildHardMuteJs(),
                    new HashSet<>(Arrays.asList("*"))
                );
            }
        } catch (Exception ignored) {}
    }

    private String buildHardMuteJs() {
        return "(function(){"
            + "if(window.__ssHardMuted) return; window.__ssHardMuted=1;"
            + "function silence(el){try{el.muted=true;el.defaultMuted=true;el.volume=0;el.autoplay=false;if(el.pause&&!el.paused)el.pause();}catch(e){}}"
            + "try{"
            + "  var mp=HTMLMediaElement&&HTMLMediaElement.prototype;"
            + "  if(mp){"
            + "    try{Object.defineProperty(mp,'muted',{get:function(){return true;},set:function(){},configurable:true});}catch(e){}"
            + "    try{Object.defineProperty(mp,'volume',{get:function(){return 0;},set:function(){},configurable:true});}catch(e){}"
            + "    try{mp.play=function(){silence(this);return Promise.resolve();};}catch(e){}"
            + "  }"
            + "}catch(e){}"
            + "try{"
            + "  var AC=window.AudioContext||window.webkitAudioContext;"
            + "  if(AC&&AC.prototype){"
            + "    AC.prototype.resume=function(){return Promise.resolve();};"
            + "    var origAC=AC;"
            + "    var WrappedAC=function(){var ctx=new origAC();try{ctx.suspend();}catch(e){}return ctx;};"
            + "    WrappedAC.prototype=origAC.prototype;"
            + "    window.AudioContext=WrappedAC;"
            + "    if(window.webkitAudioContext) window.webkitAudioContext=WrappedAC;"
            + "  }"
            + "}catch(e){}"
            + "['play','playing','loadedmetadata','volumechange'].forEach(function(ev){"
            + "  try{document.addEventListener(ev,function(e){if(e&&e.target&&e.target.tagName&&/^(VIDEO|AUDIO)$/i.test(e.target.tagName))silence(e.target);},true);}catch(err){}"
            + "});"
            + "try{new MutationObserver(function(){document.querySelectorAll('video,audio').forEach(silence);}).observe(document.documentElement||document,{childList:true,subtree:true});}catch(e){}"
            + "setInterval(function(){try{document.querySelectorAll('video,audio').forEach(silence);}catch(e){}},400);"
            + "})();";
    }

    private void ensureSilenceJs(int gen) {
        if (webView == null || !active || activeGen != gen) return;
        try { webView.evaluateJavascript(buildHardMuteJs(), null); } catch (Exception ignored) {}
    }

    private void scheduleExtractionScript(int gen, String loadedUrl) {
        if (activeProvider.contains("vidbolt")) return;
        ensureSilenceJs(gen);
        if (injectRunnable != null) mainHandler.removeCallbacks(injectRunnable);
        injectRunnable = () -> {
            if (!active || activeGen != gen || webView == null) return;
            String js = buildProviderJs(activeProvider, loadedUrl);
            if (js != null && !js.isEmpty()) {
                try { webView.evaluateJavascript(js, null); } catch (Exception ignored) {}
            }
        };
        mainHandler.postDelayed(injectRunnable, 900);
    }

    /**
     * Generic DFS button clicker for non-VidBolt players:
     * scans visible server/quality/cloud/gear buttons, clicks them in DFS order,
     * discovers newly opened menu options and clicks those too, logging every action live!
     */
    private String buildDfsClickerJs() {
        return "function runDfsClicker(){"
            + "if(window.__ssDfsRunning) return; window.__ssDfsRunning=1;"
            + "var clicked=new WeakSet(); var stack=[]; var clicks=0; var MAX_CLICKS=10; var MAX_DEPTH=2;"
            + "var ALLOW=/server|source|provider|mirror|cloud|quality & server|setting|gear|cog|host|stream|switch|orion|atlas|comet|quantum|vega|stray|bigbang|alpha|beta|gamma|omega|titan|lyra|nova|nexus|zephyr|cinematic|theatrical|miami|reno|vegas|chicago|nashville|boise|vidora|vidprime|hdplay|silverwave|variant/i;"
            + "var DENY=/close|dismiss|cancel|back|exit|share|download|cast|airplay|pip|picture|fullscreen|mute|volume|unmute|seek|rewind|forward|skip|pause|play\\b|sponsor|donate|discord|telegram|twitter|reddit|login|sign|report|ad\\b|cookie|accept|all settings|audio default|subtitles off|^(auto|1080p|720p|480p|360p|4k)$/i;"
            + "function isVisible(el){"
            + "  try{ var r=el.getBoundingClientRect(); if(r.width<14||r.height<14) return false;"
            + "  var cs=getComputedStyle(el); if(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity)<0.05) return false; return true; }catch(e){return false;}"
            + "}"
            + "function labelOf(el){"
            + "  var t=(el.getAttribute&&((el.getAttribute('aria-label')||'')+' '+(el.getAttribute('title')||'')))||'';"
            + "  var tx=(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim();"
            + "  var cls=String(el.className||'').slice(0,40);"
            + "  return (tx||t||cls||'btn').slice(0,42);"
            + "}"
            + "function scan(depth){"
            + "  var els=Array.from(document.querySelectorAll('button,[role=button],[role=menuitem],[role=option],[role=tab],li,a[href=\"#\"],[class*=server],[class*=source],[class*=quality],[class*=setting],[class*=gear],[class*=cloud]'));"
            + "  var added=0;"
            + "  for(var i=els.length-1;i>=0;i--){"
            + "    var el=els[i]; if(!el||clicked.has(el)||!isVisible(el)) continue;"
            + "    var lbl=labelOf(el); var cls=String(el.className||'');"
            + "    var hay=lbl+' '+cls+' '+String(el.getAttribute&&el.getAttribute('data-testid')||'');"
            + "    if(DENY.test(lbl)) continue;"
            + "    if(!ALLOW.test(hay)) continue;"
            + "    if(stack.some(function(x){return x.el===el;})) continue;"
            + "    stack.push({el:el,depth:depth,label:lbl}); added++;"
            + "  }"
            + "  return added;"
            + "}"
            + "var init=scan(0);"
            + "SoulstashExtractor.onLog('dfs_start:candidates='+init);"
            + "if(!init){ setTimeout(function(){ var n2=scan(0); SoulstashExtractor.onLog('dfs_retry_scan:'+n2); if(!n2){ SoulstashExtractor.onLog('dfs_waiting_network'); return; } step(); }, 1800); return; }"
            + "function step(){"
            + "  if(clicks>=MAX_CLICKS || !stack.length){ SoulstashExtractor.onLog('dfs_done:clicks='+clicks); SoulstashExtractor.onDone('dfs_done'); return; }"
            + "  var node=stack.pop();"
            + "  if(!node||!node.el||clicked.has(node.el)||!isVisible(node.el)){ setTimeout(step, 80); return; }"
            + "  clicked.add(node.el); clicks++;"
            + "  try{"
            + "    SoulstashExtractor.onLog('dfs_click:d'+node.depth+':'+node.label);"
            + "    node.el.click();"
            + "  }catch(e){ SoulstashExtractor.onLog('dfs_err:'+node.label+':'+(e&&e.message||e)); }"
            + "  setTimeout(function(){"
            + "    var extra=(node.depth<MAX_DEPTH)?scan(node.depth+1):0;"
            + "    if(extra>0) SoulstashExtractor.onLog('dfs_new:'+extra+':from='+node.label);"
            + "    setTimeout(step, 350);"
            + "  }, 600);"
            + "}"
            + "step();"
            + "}";
    }

    private String buildProviderJs(String provider, String loadedUrl) {
        String commonWait =
            "var tries=0;"
            + "function waitCF(cb){"
            + "  var t=(document.title||'').toLowerCase();"
            + "  if((t.indexOf('just a moment')>=0||t.indexOf('attention required')>=0||t.indexOf('cloudflare')>=0)&&tries<12){"
            + "    tries++; setTimeout(function(){waitCF(cb);},500); return;"
            + "  }"
            + "  cb();"
            + "}"
            + "function collectUrls(obj, serverName, langHint, qualHint, depth){"
            + "  if(!obj||depth>7) return;"
            + "  if(typeof obj==='string'){"
            + "    if(/^https?:\\/\\//i.test(obj)){"
            + "      if(/\\.m3u8|master\\.txt|\\.mpd|\\.mp4/i.test(obj)&&!/init\\.mp4|thumbs/i.test(obj)){"
            + "        SoulstashExtractor.onStream(obj, serverName||'', langHint||'', qualHint||'');"
            + "      } else if(/\\.vtt|\\.srt/i.test(obj)&&!/thumbs/i.test(obj)){"
            + "        SoulstashExtractor.onSubtitle(obj, langHint||serverName||'');"
            + "      }"
            + "    }"
            + "    return;"
            + "  }"
            + "  if(Array.isArray(obj)){ for(var i=0;i<obj.length;i++) collectUrls(obj[i], serverName, langHint, qualHint, depth+1); return; }"
            + "  if(typeof obj==='object'){"
            + "    var isLangName=function(v){ return /^(english|hindi|tamil|telugu|malayalam|kannada|spanish|french|german|portuguese|italian|russian|japanese|korean|chinese|arabic|indonesian|thai|turkish|polish|hungarian|bengali|marathi|punjabi|gujarati|urdu|filipino|vietnamese|original|dubbed|subbed)/i.test(String(v||'')); };"
            + "    var rawSrv=obj.server||obj.provider||obj.source||'';"
            + "    var rawName=obj.name||obj.label||'';"
            + "    var srv=rawSrv||(rawName&&!isLangName(rawName)?rawName:'')||serverName||'';"
            + "    var lg=obj.language||obj.lang||(rawName&&isLangName(rawName)?rawName:'')||langHint||'';"
            + "    var ql=obj.quality||obj.resolution||obj.height||qualHint||'';"
            + "    if(obj.url||obj.file||obj.src||obj.stream){"
            + "      var cand=obj.url||obj.file||obj.src||obj.stream;"
            + "      if(typeof cand==='string'&&/^https?:\\/\\//i.test(cand)){"
            + "        if(/\\.vtt|\\.srt/i.test(cand)) SoulstashExtractor.onSubtitle(cand, lg||srv);"
            + "        else SoulstashExtractor.onStream(cand, srv, String(lg||''), String(ql||''));"
            + "      }"
            + "    }"
            + "    var keys=Object.keys(obj);"
            + "    for(var k=0;k<keys.length;k++){ collectUrls(obj[keys[k]], srv, lg, ql, depth+1); }"
            + "  }"
            + "}";

        if (provider.contains("hdplay4u")) {
            return "(function(){" + commonWait + buildDfsClickerJs()
                + "var tries=0; var done=false;"
                + "function tryUnseal(v){"
                + "  var s=String(v||''); if(!s) return '';"
                + "  if(/^https?:\\/\\//i.test(s)) return s;"
                + "  if(typeof window.__PA_UNSEAL__==='function'){ try{ var u=String(window.__PA_UNSEAL__(s)||''); if(/^https?:\\/\\//i.test(u)) return u; }catch(e){} }"
                + "  return '';"
                + "}"
                + "function poll(){"
                + "  if(done||tries++>14) return;"
                + "  try{"
                + "    var p=window.__PA_PLAY__;"
                + "    if(p&&p.item){"
                + "      var vu=tryUnseal(p.item.video_url);"
                + "      if(vu&&/\\.m3u8|\\.mp4|\\.mpd/i.test(vu)){"
                + "        SoulstashExtractor.onStream(vu,'HDPlay4u','','');"
                + "        done=true; return;"
                + "      }"
                + "    }"
                + "    if(p&&Array.isArray(p.streams)){"
                + "      for(var i=0;i<p.streams.length;i++){"
                + "        var st=p.streams[i];"
                + "        var mu=tryUnseal(st&&(st.m3u8_url||st.url||st.src));"
                + "        if(mu&&/\\.m3u8|\\.mp4|\\.mpd/i.test(mu)){"
                + "          SoulstashExtractor.onStream(mu,'HDPlay4u','','');"
                + "          done=true; return;"
                + "        }"
                + "      }"
                + "    }"
                + "    var vids=document.querySelectorAll('video');"
                + "    for(var j=0;j<vids.length;j++){"
                + "      var cs=vids[j].currentSrc||vids[j].src||'';"
                + "      if(/^https?:\\/\\//i.test(cs)&&/\\.m3u8|\\.mp4|\\.mpd/i.test(cs)){"
                + "        SoulstashExtractor.onStream(cs,'HDPlay4u','','');"
                + "        done=true; return;"
                + "      }"
                + "      try{ vids[j].muted=true; vids[j].play&&vids[j].play().catch(function(){}); }catch(e){}"
                + "    }"
                + "    var btn=document.querySelector('.pa-play,.play-btn,[aria-label*=\"Play\" i],button[class*=\"play\" i]');"
                + "    if(btn&&tries===2){ try{ btn.click(); }catch(e){} }"
                + "  }catch(e){ SoulstashExtractor.onLog('hdplay4u_poll_err:'+e.message); }"
                + "  setTimeout(poll,700);"
                + "}"
                + "setTimeout(poll,500);"
                + "})();";
        }

        if (provider.contains("vidrift")) {
            return "(function(){" + commonWait + buildDfsClickerJs()
                + "window.__ssCollect=collectUrls;"
                + "var capturedToken=''; var seenProv={};"
                + "var origFetch=window.fetch;"
                + "window.fetch=function(u,opts){"
                + "  try{"
                + "    var us=typeof u==='string'?u:(u&&u.url)||'';"
                + "    var tm=us.match(/[?&]token=([^&]+)/); if(tm) capturedToken=tm[1];"
                + "    if(us.indexOf('/api/source/')>=0){"
                + "      var pm=(us.match(/[?&]provider=([^&]+)/)||[])[1]||'vidrift';"
                + "      return origFetch.apply(this,arguments).then(function(r){"
                + "        SoulstashExtractor.onLog('vidrift:'+pm+':http='+r.status);"
                + "        r.clone().json().then(function(j){ collectUrls(j, pm, '', '', 0); }).catch(function(){});"
                + "        return r;"
                + "      });"
                + "    }"
                + "  }catch(e){}"
                + "  return origFetch.apply(this,arguments);"
                + "};"
                + "window.addEventListener('message',function(ev){"
                + "  try{"
                + "    var d=ev.data; if(!d||d.type!=='vidrift:providers'||!Array.isArray(d.providers)) return;"
                + "    SoulstashExtractor.onLog('vidrift:providers='+d.providers.map(function(p){return p.label||p.value;}).join(','));"
                + "    if(!capturedToken) return;"
                + "    var m=location.pathname.match(/\\/embed\\/(movie|tv)\\/(\\d+)/i); if(!m) return;"
                + "    d.providers.forEach(function(p){"
                + "      var pv=p&&p.value; if(!pv||seenProv[pv]) return; seenProv[pv]=1;"
                + "      fetch('/api/source/'+m[1]+'/'+m[2]+'?token='+capturedToken+'&provider='+encodeURIComponent(pv)+'&parent=',{credentials:'include'})"
                + "        .then(function(r){ SoulstashExtractor.onLog('vidrift:probe:'+pv+':http='+r.status); return r.ok ? r.json() : null; })"
                + "        .then(function(j){ if(j) collectUrls(j, p.label||pv, '', '', 0); })"
                + "        .catch(function(){});"
                + "    });"
                + "  }catch(e){}"
                + "});"
                + "waitCF(function(){ setTimeout(runDfsClicker, 1400); });"
                + "})();";
        }

        // Generic JSON/fetch interceptor + DFS DOM button clicker for Vidly, Filmu, VidNest, vidfast, Cineverse, VidLink
        return "(function(){" + commonWait + buildDfsClickerJs()
            + "window.__ssCollect=collectUrls;"
            + "if(!window.__ssHooked){"
            + "  var origFetch=window.fetch;"
            + "  window.fetch=function(u,opts){"
            + "    var us=typeof u==='string'?u:(u&&u.url)||'';"
            + "    return origFetch.apply(this,arguments).then(function(r){"
            + "      try{"
            + "        if(/\\/api\\/(source|sources|resolve|b\\/)/i.test(us)){"
            + "          SoulstashExtractor.onLog('api:'+us.slice(0,120)+':http='+r.status);"
            + "          r.clone().json().then(function(j){ collectUrls(j, '', '', '', 0); }).catch(function(){});"
            + "        }"
            + "      }catch(e){}"
            + "      return r;"
            + "    });"
            + "  };"
            + "}"
            + "waitCF(function(){ setTimeout(runDfsClicker, 1200); });"
            + "})();";
    }

    private void recordIntercepted(WebResourceRequest request) {
        String url = request.getUrl().toString();
        String lower = url.toLowerCase(Locale.ROOT);
        if (lower.startsWith("data:") || lower.startsWith("blob:")
            || lower.startsWith("http://127.0.0.1:")) {
            return;
        }
        if (lower.endsWith(".js") || lower.contains(".js?")
            || lower.endsWith(".css") || lower.contains(".css?")
            || lower.endsWith(".png") || lower.contains(".png?")
            || lower.endsWith(".jpg") || lower.contains(".jpg?")
            || lower.endsWith(".jpeg") || lower.contains(".jpeg?")
            || lower.endsWith(".gif") || lower.contains(".gif?")
            || lower.endsWith(".ico") || lower.contains(".ico?")
            || lower.endsWith(".webp") || lower.contains(".webp?")
            || lower.endsWith(".svg") || lower.contains(".svg?")
            || lower.endsWith(".woff2") || lower.endsWith(".woff")
            || lower.endsWith(".ts") || lower.contains(".ts?")
            || lower.endsWith(".m4s") || lower.contains(".m4s?")
            || lower.contains("init.mp4") || lower.contains("init-")
            || lower.contains("google-analytics") || lower.contains("cloudflareinsights")) {
            return;
        }
        Map<String, String> headers = request.getRequestHeaders();
        String ref = headers != null ? (headers.get("Referer") != null ? headers.get("Referer") : headers.get("referer")) : "";
        String orig = headers != null ? (headers.get("Origin") != null ? headers.get("Origin") : headers.get("origin")) : "";
        String accept = headers != null ? (headers.get("Accept") != null ? headers.get("Accept") : headers.get("accept")) : "";
        String acceptLow = accept == null ? "" : accept.toLowerCase(Locale.ROOT);

        if (lower.contains("thumbs.vtt") || (lower.contains("/thumbs/") && lower.endsWith(".vtt"))) {
            synchronized (lock) {
                if (seenKeys.add("thumb:" + url) && capturedThumbs.size() < 8) {
                    JSObject th = new JSObject();
                    th.put("url", url);
                    th.put("referer", ref == null ? "" : ref);
                    th.put("origin", orig == null ? "" : orig);
                    capturedThumbs.add(th);
                }
            }
            recordRequestDecision(url, "thumb_vtt", "accepted", "thumb_track", 0);
            return;
        }
        if (lower.contains("/thumbs/")) {
            recordRequestDecision(url, "thumb", "rejected", "non_vtt_thumb", 0);
            return;
        }

        boolean looksLikeStream = lower.contains(".m3u8")
            || lower.contains("master.txt")
            || lower.contains(".mpd")
            || (lower.contains(".mp4") && !lower.contains("init"))
            || acceptLow.contains("mpegurl")
            || acceptLow.contains("dash+xml")
            || (lower.contains("framextv.app/api/proxy") && lower.contains("url="))
            || lower.matches(".*(?:/master|/playlist|/manifest|/hls/|/m3u8)(?:\\?|$|/|[._-]).*");

        if (looksLikeStream) {
            if (firstMediaMs < 0 && startedAt > 0) {
                firstMediaMs = Math.max(0L, System.currentTimeMillis() - startedAt);
                recordTimeline("first_media_req", url);
            }
            recordRequestDecision(url, "media", "accepted", "stream_match", 0);
            addStream(url, "", "", "", ref, orig);
        } else if (lower.contains(".vtt") || lower.contains(".srt") || lower.contains(".ass")) {
            recordRequestDecision(url, "subtitle", "accepted", "sub_ext", 0);
            addSubtitle(url, "", ref, orig);
        } else if (lower.contains("/api/resolve") || lower.contains("/api/source") || lower.contains("/api/")) {
            recordRequestDecision(url, "api", "observed", "api_call", 0);
            synchronized (lock) {
                if (seenKeys.add("api:" + url)) {
                    JSObject a = new JSObject();
                    a.put("url", redactUrl(url));
                    capturedApis.add(a);
                    emitLive("log", activeProvider, "api_req:" + shorten(url, 95));
                }
            }
        } else if ((lower.contains("vidbolt.") || lower.contains("vidrift.") || lower.contains("vidly.")
            || lower.contains("vidnest.") || lower.contains("vidfast.") || lower.contains("vidsrc.")
            || lower.contains("2embed.") || lower.contains("hdplay4u.") || lower.contains("framextv."))
            && (lower.contains("/movie/") || lower.contains("/tv/") || lower.contains("/anime/") || lower.contains("/embed"))) {
            recordTimeline("iframe", url);
            recordRequestDecision(url, "iframe", "observed", "nested_iframe", 0);
            synchronized (lock) {
                if (seenKeys.add("frame:" + url)) {
                    emitLive("log", activeProvider, "iframe_req:" + shorten(url, 95));
                }
            }
        } else if (lower.contains("video") || lower.contains("stream") || lower.contains("play") || lower.contains("embed")) {
            recordRequestDecision(url, "candidate", "rejected", "no_media_ext_or_mime", 0);
        }
    }

    private void addStream(String url, String serverLabel, String language, String quality, String referer, String origin) {
        if (url == null || !url.startsWith("http")) return;
        String lower = url.toLowerCase(Locale.ROOT);
        if (lower.contains("/thumbs/") || lower.contains("thumbs.vtt") || lower.contains("init.mp4") || lower.contains("init-")) return;
        if (lower.startsWith("https://img.") && !lower.contains("img1.hscow.com")) return;

        if (lower.contains(".m3u8")) {
            Matcher m = V_MAIN_SUB_PATTERN.matcher(url);
            if (m.find()) {
                String master = m.group(1) + "master.m3u8";
                addSingleStream(master, serverLabel, language, quality, referer, origin, true);
            }
        }
        if (lower.contains("/v/main/audio/") || lower.contains("/v/main/subs/") || lower.contains("/v/main/video/")) {
            return;
        }
        addSingleStream(url, serverLabel, language, quality, referer, origin, false);
    }

    private void addSingleStream(String url, String serverLabel, String language, String quality, String referer, String origin, boolean isMaster) {
        String key;
        try {
            Uri u = Uri.parse(url);
            key = u.getScheme() + "://" + u.getHost() + u.getPath();
        } catch (Exception e) {
            key = url.split("\\?")[0];
        }
        String proto = url.toLowerCase(Locale.ROOT).contains(".mpd") ? "dash"
            : url.toLowerCase(Locale.ROOT).contains(".mp4") ? "mp4" : "hls";
        boolean noRef = "mp4".equals(proto) && url.toLowerCase(Locale.ROOT).contains("hakunaymatata");
        boolean added = false;
        synchronized (lock) {
            if (seenKeys.add("stream:" + key)) {
                JSObject obj = new JSObject();
                obj.put("url", url);
                obj.put("serverLabel", serverLabel == null ? "" : serverLabel);
                obj.put("language", language == null ? "" : language);
                obj.put("quality", quality == null ? "" : quality);
                obj.put("protocol", proto);
                obj.put("isMaster", isMaster || url.toLowerCase(Locale.ROOT).contains("master"));
                obj.put("noReferer", noRef);
                obj.put("referer", noRef ? "" : (referer != null ? referer : ""));
                obj.put("origin", noRef ? "" : (origin != null ? origin : ""));
                if (activeFreshUntil > 0L) obj.put("freshUntil", activeFreshUntil);
                capturedStreams.add(obj);
                added = true;
            }
        }
        if (added) {
            emitLive("stream", activeProvider, "stream:" + (TextUtils.isEmpty(serverLabel) ? proto : serverLabel) + (TextUtils.isEmpty(language) ? "" : (" [" + language + "]")) + " " + shorten(url, 80));
            // For non-VidBolt iframe providers (Vidly, Filmu, FrameXTV, VidRift, etc.),
            // finish cleanly 3.5s after the first real stream arrives instead of waiting for full timeout!
            if (active && !activeProvider.contains("vidbolt") && streamFinishRunnable == null && !"dash".equals(proto)) {
                final int gen = activeGen;
                streamFinishRunnable = () -> {
                    if (active && activeGen == gen && !capturedStreams.isEmpty()) {
                        finishJob(gen, true, "stream_captured");
                    }
                };
                mainHandler.postDelayed(streamFinishRunnable, 3500L);
            }
        }
    }

    private void addSubtitle(String url, String label, String referer, String origin) {
        if (url == null || !url.startsWith("http")) return;
        String lu = url.toLowerCase(Locale.ROOT);
        if (lu.contains("thumb") || lu.contains("sprite") || lu.contains("storyboard") || lu.contains("trickplay") || lu.contains("preview") || lu.contains(".bif")) {
            return;
        }
        synchronized (lock) {
            if (!seenKeys.add("sub:" + url)) return;
            JSObject sub = new JSObject();
            sub.put("url", url);
            sub.put("label", label == null ? "" : label);
            sub.put("referer", referer == null ? "" : referer);
            sub.put("origin", origin == null ? "" : origin);
            capturedSubtitles.add(sub);
        }
    }

    private static String originOf(String url) {
        try {
            Uri u = Uri.parse(url);
            if (u.getScheme() != null && u.getHost() != null) return u.getScheme() + "://" + u.getHost();
        } catch (Exception ignored) {}
        return "";
    }

    private static String shorten(String s, int max) {
        if (s == null) return "";
        return s.length() > max ? s.substring(0, max) : s;
    }

    private class ExtractorBridge {
        @JavascriptInterface
        public void onStream(String url, String label, String lang, String quality) {
            if (!active) return;
            String baseOrigin = originOf(activeUrl);
            addStream(url, label, lang, quality, baseOrigin.isEmpty() ? "" : (baseOrigin + "/"), baseOrigin);
        }

        @JavascriptInterface
        public void onSubtitle(String url, String label) {
            if (!active) return;
            addSubtitle(url, label, "", "");
        }

        @JavascriptInterface
        public void onLog(String msg) {
            if (!active || msg == null) return;
            if (msg.startsWith("dfs_click:")) dfsClicks++;
            logLine(msg);
        }

        @JavascriptInterface
        public void onDone(String note) {
            final int gen = activeGen;
            // If we already captured streams, finish quickly after a short tail;
            // if none arrived yet (e.g. Cineverse just clicked HDPlay4u iframe), keep sniffing up to 5s!
            final long delayMs = capturedStreams.isEmpty() ? 5000L : 800L;
            mainHandler.postDelayed(() -> {
                if (active && activeGen == gen) {
                    if (capturedStreams.isEmpty() && !"timeout".equals(note) && (System.currentTimeMillis() - startedAt) < 12000L) {
                        // Still within timeout window and waiting on async iframe/API sniff
                        return;
                    }
                    finishJob(gen, !capturedStreams.isEmpty(), note);
                }
            }, delayMs);
        }
    }
}

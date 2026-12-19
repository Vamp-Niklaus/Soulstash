package app.soul.soulstash;

import android.annotation.SuppressLint;
import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Headless top-level Android WebView extractor (Cloudstream / Aniyomi pattern).
 *
 * Unlike a cross-origin <iframe> inside Capacitor's main WebView, loading the provider URL
 * as the TOP-LEVEL document of a separate invisible WebView:
 *   1) Passes Cloudflare / TLS fingerprinting / cookies naturally
 *   2) Eliminates Same-Origin Policy restrictions so evaluateJavascript() can call
 *      provider resolver APIs directly (e.g. VidBolt's /api/resolve?only=orion|atlas|comet|quantum
 *      or VidRift's /api/source/...&provider=...)
 *   3) Captures every HLS/DASH/MP4/VTT URL & Referer via shouldInterceptRequest
 *   4) Mutes all audio/video elements and blocks popups/redirects
 */
public class HeadlessExtractor {
    public interface Callback {
        void onComplete(JSObject result);
    }

    private static final String TAG = "HeadlessExtractor";
    private static final String DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
    private static final Pattern V_MAIN_SUB_PATTERN = Pattern.compile("^(https?://[^?]+?/v/main/)(?:video|audio|subs)/", Pattern.CASE_INSENSITIVE);

    private final Context context;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicInteger generation = new AtomicInteger(0);

    private WebView webView;
    private volatile boolean active = false;
    private volatile int activeGen = 0;
    private volatile String activeProvider = "";
    private volatile String activeUrl = "";
    private volatile long startedAt = 0L;
    private Callback activeCallback;
    private Runnable timeoutRunnable;
    private Runnable injectRunnable;

    private final List<JSObject> capturedStreams = new ArrayList<>();
    private final List<JSObject> capturedSubtitles = new ArrayList<>();
    private final List<JSObject> capturedApis = new ArrayList<>();
    private final List<String> capturedLogs = new ArrayList<>();
    private final Set<String> seenKeys = new HashSet<>();
    private final Object lock = new Object();

    public HeadlessExtractor(Context context) {
        this.context = context.getApplicationContext();
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void ensureWebView() {
        if (webView != null) return;
        webView = new WebView(context);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUserAgentString(DEFAULT_UA);
        s.setLoadsImagesAutomatically(false);
        s.setBlockNetworkImage(true);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        webView.addJavascriptInterface(new ExtractorBridge(), "SoulstashExtractor");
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
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (!active || url == null || "about:blank".equals(url)) return;
                // Hook fetch early so we capture the page's OWN default /api/resolve or /api/source call & headers!
                String earlyHook = "(function(){"
                    + "if(window.__ssHooked) return; window.__ssHooked=1;"
                    + "window.__ssDefaultResolveDone=false; window.__ssDiscoveredServers=[];"
                    + "var _f=window.fetch;"
                    + "window.fetch=function(u,opts){"
                    + "  var us=typeof u==='string'?u:(u&&u.url)||'';"
                    + "  if(/\\/api\\/(resolve|source|sources|b\\/)/i.test(us)){"
                    + "    try{ var hk=opts&&opts.headers?Object.keys(opts.headers instanceof Headers?Object.fromEntries(opts.headers.entries()):opts.headers).join(','):''; if(window.SoulstashExtractor) SoulstashExtractor.onLog('hook_req:'+us.slice(0,100)+'|hdrs='+hk); }catch(e){}"
                    + "  }"
                    + "  return _f.apply(this,arguments).then(function(r){"
                    + "    if(/\\/api\\/(resolve|source|sources|b\\/)/i.test(us)){"
                    + "      if(window.SoulstashExtractor) SoulstashExtractor.onLog('hook_res:'+us.slice(0,90)+'|http='+r.status);"
                    + "      if(r.ok && /\\/api\\/resolve/i.test(us)) window.__ssDefaultResolveDone=true;"
                    + "      r.clone().json().then(function(j){"
                    + "        if(j && typeof j==='object'){"
                    + "          if(window.SoulstashExtractor) try{ SoulstashExtractor.onLog('hook_keys:'+Object.keys(j).join(',').slice(0,120)); }catch(e){}"
                    + "          if(Array.isArray(j.servers)) window.__ssDiscoveredServers=j.servers.map(function(s){return typeof s==='string'?s:(s&&(s.id||s.value||s.name))||'';}).filter(Boolean);"
                    + "        }"
                    + "        if(window.__ssCollect) window.__ssCollect(j,'','','',0);"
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
                final int gen = activeGen;
                scheduleExtractionScript(gen, url);
            }
        });
    }

    // Small helper removed — silence handled purely in JS MutationObserver below.
    private void ensureSilenceJs(int gen) {
        if (webView == null || !active || activeGen != gen) return;
        String muteJs = "(function(){"
            + "function m(el){try{el.muted=true;el.volume=0;el.autoplay=false;}catch(e){}}"
            + "document.querySelectorAll('video,audio').forEach(m);"
            + "try{new MutationObserver(function(){document.querySelectorAll('video,audio').forEach(m);})"
            + ".observe(document.documentElement||document,{childList:true,subtree:true});}catch(e){}"
            + "})();";
        try { webView.evaluateJavascript(muteJs, null); } catch (Exception ignored) {}
    }

    public void extract(String provider, String url, String mediaType, String tmdbId, int season, int episode, int timeoutMs, Callback callback) {
        final int gen = generation.incrementAndGet();
        final int clampedTimeout = Math.max(4000, Math.min(timeoutMs > 0 ? timeoutMs : 12000, 20000));

        mainHandler.post(() -> {
            cancelInternal(false);
            try {
                ensureWebView();
            } catch (Exception e) {
                JSObject err = new JSObject();
                err.put("ok", false);
                err.put("provider", provider);
                err.put("error", "WebView init failed: " + e.getMessage());
                err.put("streams", new JSArray());
                err.put("subtitles", new JSArray());
                callback.onComplete(err);
                return;
            }

            synchronized (lock) {
                capturedStreams.clear();
                capturedSubtitles.clear();
                capturedApis.clear();
                capturedLogs.clear();
                seenKeys.clear();
            }
            active = true;
            activeGen = gen;
            activeProvider = provider == null ? "" : provider.toLowerCase(Locale.ROOT);
            activeUrl = url == null ? "" : url;
            startedAt = System.currentTimeMillis();
            activeCallback = callback;

            timeoutRunnable = () -> {
                if (activeGen == gen && active) {
                    // Capture rich diagnostics before tearing down (fixes empty logs: [] on timeouts!)
                    if (webView != null) {
                        String diagJs = "(function(){try{"
                            + "var cn=(document.cookie||'').split(';').map(function(s){return s.trim().split('=')[0];}).filter(Boolean).join(',');"
                            + "SoulstashExtractor.onLog('timeout_diag:title='+(document.title||'').slice(0,50)+'|rs='+document.readyState+'|cookies='+cn+'|url='+location.href.slice(0,90));"
                            + "}catch(e){}})();";
                        try { webView.evaluateJavascript(diagJs, null); } catch (Exception ignored) {}
                    }
                    mainHandler.postDelayed(() -> finishJob(gen, true, "timeout"), 250);
                }
            };
            mainHandler.postDelayed(timeoutRunnable, clampedTimeout);

            Log.i(TAG, "Starting extraction gen=" + gen + " provider=" + activeProvider + " url=" + activeUrl);
            try {
                if (activeProvider.contains("vidbolt")) {
                    // VidBolt checks `window.top !== window` in its inline boot script and wipes the page
                    // if loaded top-level (per VidBoltProvider.kt). Fetch its raw HTML with iframe Referer,
                    // extract dynamic window.__VB__.servers + window.__vbTok, then run /api/resolve inside
                    // a tiny zero-UI shell on VidBolt's own origin (no boot wipe, zero 403!).
                    startVidBoltMinimalExtract(gen, activeUrl, mediaType, tmdbId, season, episode);
                } else {
                    webView.loadUrl(activeUrl);
                }
            } catch (Exception e) {
                finishJob(gen, false, "loadUrl error: " + e.getMessage());
            }
        });
    }

    private static final Pattern VB_SERVERS_JSON = Pattern.compile("window\\.__VB__\\s*=\\s*(\\{.*?\\});", Pattern.DOTALL);
    private static final Pattern VB_TOK_PATTERN = Pattern.compile("window\\.__vbTok\\s*=\\s*\"([^\"]+)\"");

    private void startVidBoltMinimalExtract(int gen, String targetUrl, String mediaType, String tmdbId, int season, int episode) {
        new Thread(() -> {
            String baseOrigin = "https://vidbolt.xyz";
            try {
                Uri parsed = Uri.parse(targetUrl);
                if (parsed.getScheme() != null && parsed.getHost() != null) {
                    baseOrigin = parsed.getScheme() + "://" + parsed.getHost();
                }
            } catch (Exception ignored) {}

            String html = "";
            int httpCode = 0;
            java.net.HttpURLConnection conn = null;
            try {
                conn = (java.net.HttpURLConnection) new java.net.URL(targetUrl).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(7000);
                conn.setReadTimeout(9000);
                conn.setRequestProperty("User-Agent", DEFAULT_UA);
                conn.setRequestProperty("Referer", "https://soulstash.app/");
                conn.setRequestProperty("Accept", "text/html,application/xhtml+xml");
                httpCode = conn.getResponseCode();
                java.io.InputStream is = (httpCode >= 200 && httpCode < 400) ? conn.getInputStream() : conn.getErrorStream();
                if (is != null) {
                    java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = is.read(buf)) != -1 && bos.size() < 512 * 1024) bos.write(buf, 0, n);
                    is.close();
                    html = bos.toString("UTF-8");
                }
            } catch (Exception e) {
                logLine("vb_html_err=" + e.getMessage());
            } finally {
                if (conn != null) try { conn.disconnect(); } catch (Exception ignored) {}
            }

            String tok = "";
            Matcher tm = VB_TOK_PATTERN.matcher(html);
            if (tm.find()) tok = tm.group(1);

            List<String> serverIds = new ArrayList<>();
            String vbQuery = "";
            Matcher sm = VB_SERVERS_JSON.matcher(html);
            if (sm.find()) {
                try {
                    JSONObject vb = new JSONObject(sm.group(1));
                    JSONObject tObj = vb.optJSONObject("title");
                    if (tObj != null && !tObj.optString("id").isEmpty()) {
                        vbQuery = "type=" + java.net.URLEncoder.encode(tObj.optString("type", "movie"), "UTF-8")
                            + "&id=" + java.net.URLEncoder.encode(tObj.optString("id"), "UTF-8");
                        if (tObj.has("season") && tObj.optInt("season") > 0) vbQuery += "&s=" + tObj.optInt("season");
                        if (tObj.has("episode") && tObj.optInt("episode") > 0) vbQuery += "&e=" + tObj.optInt("episode");
                        vbQuery += "&hevc=0";
                    }
                    JSONArray arr = vb.optJSONArray("servers");
                    if (arr != null) {
                        for (int i = 0; i < arr.length(); i++) {
                            JSONObject o = arr.optJSONObject(i);
                            String sid = o != null ? o.optString("id") : arr.optString(i);
                            if (sid != null && !sid.isEmpty()) serverIds.add(sid);
                        }
                    }
                } catch (Exception ignored) {}
            }

            final String fOrigin = baseOrigin;
            final String fTok = tok;
            final String fVbQuery = vbQuery;
            final int fHttp = httpCode;
            logLine("vb_html:http=" + fHttp + ":tok=" + (!fTok.isEmpty()) + ":srvs=" + android.text.TextUtils.join(",", serverIds));

            mainHandler.post(() -> {
                if (!active || activeGen != gen || webView == null) return;
                if (!fTok.isEmpty() && !serverIds.isEmpty()) {
                    // Build clean zero-UI shell on VidBolt's exact origin with dynamic server list + x-vb-token!
                    JSONArray srvArr = new JSONArray(serverIds);
                    String query = !fVbQuery.isEmpty() ? fVbQuery : (
                        "type=" + ("tv".equalsIgnoreCase(mediaType) ? "tv" : "movie")
                        + "&id=" + tmdbId
                        + (season > 0 && episode > 0 ? ("&s=" + season + "&e=" + episode) : "")
                        + "&hevc=0"
                    );
                    String shell = "<!doctype html><html><body><script>"
                        + "var __TOK=" + JSONObject.quote(fTok) + ";"
                        + "var __SRVS=" + srvArr.toString() + ";"
                        + "var __Q=" + JSONObject.quote(query) + ";"
                        + "function collect(obj,srv,lg,ql,d){"
                        + "  if(!obj||d>7) return;"
                        + "  if(typeof obj==='string'){ if(/^https?:\\/\\//i.test(obj)){ if(/\\.m3u8|master\\.txt|\\.mp4|\\.mpd/i.test(obj)&&!/init\\.mp4|thumbs/i.test(obj)) SoulstashExtractor.onStream(obj,srv,lg,ql); else if(/\\.vtt|\\.srt/i.test(obj)&&!/thumbs/i.test(obj)) SoulstashExtractor.onSubtitle(obj,lg||srv); } return; }"
                        + "  if(Array.isArray(obj)){ for(var i=0;i<obj.length;i++) collect(obj[i],srv,lg,ql,d+1); return; }"
                        + "  if(typeof obj==='object'){"
                        + "    var nLg=obj.language||obj.lang||lg||'';"
                        + "    var nQl=obj.quality||obj.resolution||ql||'';"
                        + "    var cand=obj.url||obj.file||obj.src;"
                        + "    if(typeof cand==='string'&&/^https?:\\/\\//i.test(cand)){"
                        + "      if(/\\.vtt|\\.srt/i.test(cand)) SoulstashExtractor.onSubtitle(cand,String(nLg||srv));"
                        + "      else SoulstashExtractor.onStream(cand,srv,String(nLg||''),String(nQl||''));"
                        + "    }"
                        + "    Object.keys(obj).forEach(function(k){ collect(obj[k],srv,nLg,nQl,d+1); });"
                        + "  }"
                        + "}"
                        + "var idx=0;"
                        + "function next(){"
                        + "  if(idx>=__SRVS.length){ SoulstashExtractor.onDone('vb-shell-done'); return; }"
                        + "  var srv=__SRVS[idx++];"
                        + "  fetch('/api/resolve?'+__Q+'&only='+encodeURIComponent(srv),{headers:{'x-vb-token':__TOK},credentials:'include'})"
                        + "    .then(function(r){ SoulstashExtractor.onLog('vb:'+srv+':http='+r.status); return r.ok?r.json():null; })"
                        + "    .then(function(j){ if(j){ collect(j.stream||j,srv,'','',0); } })"
                        + "    .catch(function(e){ SoulstashExtractor.onLog('vb:'+srv+':err='+(e&&e.message||e)); })"
                        + "    .finally(function(){ setTimeout(next, 550); });"
                        + "}"
                        + "next();"
                        + "</script></body></html>";
                    webView.loadDataWithBaseURL(fOrigin + "/", shell, "text/html", "UTF-8", null);
                } else {
                    // Fallback: wrap VidBolt in an unsandboxed iframe (satisfies window.top !== window)
                    logLine("vb_fallback_iframe_wrap");
                    String wrap = "<!doctype html><body style='margin:0;background:#000'>"
                        + "<iframe src='" + targetUrl + "' allow='autoplay *; encrypted-media *' style='width:100vw;height:100vh;border:0'></iframe>"
                        + "</body>";
                    webView.loadDataWithBaseURL("https://soulstash.app/", wrap, "text/html", "UTF-8", null);
                }
            });
        }).start();
    }

    private void logLine(String msg) {
        synchronized (lock) {
            if (capturedLogs.size() < 40) capturedLogs.add(msg.length() > 260 ? msg.substring(0, 260) : msg);
        }
    }

    public void cancel() {
        generation.incrementAndGet();
        mainHandler.post(() -> cancelInternal(true));
    }

    public void destroy() {
        generation.incrementAndGet();
        mainHandler.post(() -> {
            cancelInternal(true);
            if (webView != null) {
                try {
                    webView.loadUrl("about:blank");
                    webView.destroy();
                } catch (Exception ignored) {}
                webView = null;
            }
        });
    }

    private void cancelInternal(boolean invokeCallback) {
        if (timeoutRunnable != null) {
            mainHandler.removeCallbacks(timeoutRunnable);
            timeoutRunnable = null;
        }
        if (injectRunnable != null) {
            mainHandler.removeCallbacks(injectRunnable);
            injectRunnable = null;
        }
        Callback prev = activeCallback;
        active = false;
        activeCallback = null;
        if (webView != null) {
            try {
                webView.stopLoading();
                webView.loadUrl("about:blank");
            } catch (Exception ignored) {}
        }
        if (invokeCallback && prev != null) {
            JSObject res = buildResult(false, "cancelled");
            prev.onComplete(res);
        }
    }

    private void finishJob(int gen, boolean ok, String note) {
        if (!active || activeGen != gen) return;
        if (timeoutRunnable != null) {
            mainHandler.removeCallbacks(timeoutRunnable);
            timeoutRunnable = null;
        }
        if (injectRunnable != null) {
            mainHandler.removeCallbacks(injectRunnable);
            injectRunnable = null;
        }
        Callback cb = activeCallback;
        active = false;
        activeCallback = null;
        JSObject res = buildResult(ok, note);
        if (webView != null) {
            try {
                webView.stopLoading();
                webView.loadUrl("about:blank");
            } catch (Exception ignored) {}
        }
        Log.i(TAG, "Finished gen=" + gen + " provider=" + activeProvider + " streams=" + capturedStreams.size() + " note=" + note + " ms=" + (System.currentTimeMillis() - startedAt));
        if (cb != null) cb.onComplete(res);
    }

    private JSObject buildResult(boolean ok, String note) {
        JSObject res = new JSObject();
        res.put("ok", ok);
        res.put("provider", activeProvider);
        res.put("url", activeUrl);
        res.put("note", note == null ? "" : note);
        res.put("elapsedMs", System.currentTimeMillis() - startedAt);
        JSArray streamsArr = new JSArray();
        JSArray subsArr = new JSArray();
        JSArray apisArr = new JSArray();
        JSArray logsArr = new JSArray();
        synchronized (lock) {
            for (JSObject s : capturedStreams) streamsArr.put(s);
            for (JSObject sub : capturedSubtitles) subsArr.put(sub);
            for (JSObject a : capturedApis) apisArr.put(a);
            for (String lg : capturedLogs) logsArr.put(lg);
        }
        res.put("streams", streamsArr);
        res.put("subtitles", subsArr);
        res.put("apis", apisArr);
        res.put("logs", logsArr);
        return res;
    }

    private void scheduleExtractionScript(int gen, String loadedUrl) {
        // VidBolt runs its own zero-UI window.__VB__ + x-vb-token shell (or iframe wrap fallback)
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
        mainHandler.postDelayed(injectRunnable, 800);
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

        if (provider.contains("vidbolt")) {
            return "(function(){" + commonWait
                + "window.__ssCollect=collectUrls;"
                + "var waited=0;"
                + "function waitReady(cb){"
                + "  var t=(document.title||'').toLowerCase();"
                + "  var cfBlock=(t.indexOf('just a moment')>=0||t.indexOf('attention required')>=0||t.indexOf('cloudflare')>=0);"
                + "  var hasClearance=(document.cookie||'').indexOf('cf_clearance')>=0;"
                + "  if((cfBlock || (!window.__ssDefaultResolveDone && !hasClearance && waited<8)) && waited<14){"
                + "    waited++; setTimeout(function(){ waitReady(cb); }, 550); return;"
                + "  }"
                + "  SoulstashExtractor.onLog('vidbolt:ready:waited='+waited+':cf='+hasClearance+':def='+window.__ssDefaultResolveDone);"
                + "  cb();"
                + "}"
                + "waitReady(function(){"
                + "  var m=location.pathname.match(/\\/(movie|tv)\\/(\\d+)(?:\\/(\\d+)\\/(\\d+))?/i);"
                + "  if(!m){ SoulstashExtractor.onLog('vidbolt:no-path-match:'+location.pathname); SoulstashExtractor.onDone('vidbolt-no-match'); return; }"
                + "  var type=m[1].toLowerCase()==='tv'?'tv':'movie';"
                + "  var id=m[2];"
                + "  var qs='type='+type+'&id='+id+(m[3]?'&s='+m[3]+'&e='+m[4]:'');"
                + "  var discovered=(window.__ssDiscoveredServers||[]).filter(Boolean);"
                + "  var base=['atlas','orion','comet','quantum'];"
                + "  var seen={}; var servers=[];"
                + "  discovered.concat(base).forEach(function(s){ var k=String(s).toLowerCase(); if(!seen[k]){ seen[k]=1; servers.push(k); } });"
                + "  SoulstashExtractor.onLog('vidbolt:queue='+servers.join(','));"
                + "  var idx=0;"
                + "  function nextServer(){"
                + "    if(idx>=servers.length){ SoulstashExtractor.onDone('vidbolt-seq-done'); return; }"
                + "    var srv=servers[idx++];"
                + "    tryServer(srv, 1);"
                + "  }"
                + "  function tryServer(srv, attempt){"
                + "    fetch('/api/resolve?'+qs+'&only='+encodeURIComponent(srv),{credentials:'include'})"
                + "      .then(function(r){"
                + "        var ra=r.headers.get('retry-after');"
                + "        SoulstashExtractor.onLog('vidbolt:'+srv+':a'+attempt+':http='+r.status+(ra?':ra='+ra:''));"
                + "        if(r.status===403||r.status===429){"
                + "          if(attempt<2){"
                + "            var waitMs=(ra&&!isNaN(Number(ra))?Math.min(Number(ra)*1000,4500):(r.status===429?3500:1800))+Math.floor(Math.random()*450);"
                + "            setTimeout(function(){ tryServer(srv, attempt+1); }, waitMs);"
                + "            return { __retry: true };"
                + "          }"
                + "          return null;"
                + "        }"
                + "        return r.ok ? r.json() : null;"
                + "      })"
                + "      .then(function(j){"
                + "        if(j && j.__retry) return;"
                + "        if(j){"
                + "          try{ SoulstashExtractor.onLog('vidbolt:'+srv+':keys='+Object.keys(j).join(',').slice(0,80)); }catch(e){}"
                + "          collectUrls(j, srv, '', '', 0);"
                + "        }"
                + "        setTimeout(nextServer, 1200 + Math.floor(Math.random()*400));"
                + "      })"
                + "      .catch(function(e){"
                + "        SoulstashExtractor.onLog('vidbolt:'+srv+':a'+attempt+':err='+(e&&e.message||e));"
                + "        setTimeout(nextServer, 1000);"
                + "      });"
                + "  }"
                + "  nextServer();"
                + "});"
                + "})();";
        }

        if (provider.contains("vidrift")) {
            return "(function(){" + commonWait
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
                + "})();";
        }

        // Generic JSON/fetch interceptor for Vidly, Filmu, VidNest, vidfast, Cineverse, VidLink
        return "(function(){" + commonWait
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
            + "})();";
    }

    private void recordIntercepted(WebResourceRequest request) {
        String url = request.getUrl().toString();
        String lower = url.toLowerCase(Locale.ROOT);
        if (lower.startsWith("data:") || lower.startsWith("blob:")
            || lower.startsWith("http://127.0.0.1:")
            || lower.endsWith(".js") || lower.contains(".js?")
            || lower.endsWith(".css") || lower.endsWith(".png")
            || lower.endsWith(".jpg") || lower.endsWith(".webp")
            || lower.endsWith(".svg") || lower.endsWith(".woff2")
            || lower.endsWith(".ts") || lower.contains(".ts?")
            || lower.endsWith(".m4s") || lower.contains(".m4s?")
            || lower.contains("init.mp4") || lower.contains("init-")
            || lower.contains("thumbs.vtt") || lower.contains("/thumbs/")
            || lower.contains("google-analytics") || lower.contains("cloudflareinsights")) {
            return;
        }
        Map<String, String> headers = request.getRequestHeaders();
        String ref = headers != null ? (headers.get("Referer") != null ? headers.get("Referer") : headers.get("referer")) : "";
        String orig = headers != null ? (headers.get("Origin") != null ? headers.get("Origin") : headers.get("origin")) : "";

        if (lower.contains(".m3u8") || lower.contains("master.txt") || lower.contains(".mpd")
            || (lower.contains(".mp4") && !lower.contains("init"))) {
            addStream(url, "", "", "", ref, orig);
        } else if (lower.contains(".vtt") || lower.contains(".srt") || lower.contains(".ass")) {
            addSubtitle(url, "", ref, orig);
        } else if (lower.contains("/api/resolve") || lower.contains("/api/source")) {
            synchronized (lock) {
                if (seenKeys.add("api:" + url)) {
                    JSObject a = new JSObject();
                    a.put("url", url);
                    capturedApis.add(a);
                }
            }
        }
    }

    private void addStream(String url, String serverLabel, String language, String quality, String referer, String origin) {
        if (url == null || !url.startsWith("http")) return;
        String lower = url.toLowerCase(Locale.ROOT);
        if (lower.contains("/thumbs/") || lower.contains("thumbs.vtt") || lower.contains("init.mp4") || lower.contains("init-")) return;
        // Skip img.* segment CDNs except img1.hscow.com
        if (lower.startsWith("https://img.") && !lower.contains("img1.hscow.com")) return;

        // Synthesize .../v/main/master.m3u8 from ANY sub-playlist URL!
        if (lower.contains(".m3u8")) {
            Matcher m = V_MAIN_SUB_PATTERN.matcher(url);
            if (m.find()) {
                String master = m.group(1) + "master.m3u8";
                addSingleStream(master, serverLabel, language, quality, referer, origin, true);
            }
        }
        // Skip individual video/audio/subs sub-playlists if we already know it's part of /v/main/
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
        synchronized (lock) {
            if (!seenKeys.add("stream:" + key)) return;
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
            capturedStreams.add(obj);
        }
    }

    private void addSubtitle(String url, String label, String referer, String origin) {
        if (url == null || !url.startsWith("http")) return;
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

    private class ExtractorBridge {
        @JavascriptInterface
        public void onStream(String url, String label, String lang, String quality) {
            if (!active) return;
            String baseOrigin = "";
            try {
                Uri u = Uri.parse(activeUrl);
                baseOrigin = u.getScheme() + "://" + u.getHost();
            } catch (Exception ignored) {}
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
            synchronized (lock) {
                if (capturedLogs.size() < 40) capturedLogs.add(msg.length() > 260 ? msg.substring(0, 260) : msg);
            }
        }

        @JavascriptInterface
        public void onDone(String note) {
            final int gen = activeGen;
            mainHandler.postDelayed(() -> {
                if (active && activeGen == gen) {
                    finishJob(gen, true, note);
                }
            }, 600);
        }
    }
}

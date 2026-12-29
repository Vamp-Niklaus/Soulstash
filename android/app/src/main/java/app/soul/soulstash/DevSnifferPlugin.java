package app.soul.soulstash;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.List;

@CapacitorPlugin(name = "DevSniffer")
public class DevSnifferPlugin extends Plugin {

    @PluginMethod
    public void setEnabled(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        MainActivity activity = (MainActivity) getActivity();
        if (activity != null) {
            activity.setDevSnifferEnabled(enabled);
        }
        call.resolve(new JSObject().put("enabled", enabled));
    }

    @PluginMethod
    public void getLogs(PluginCall call) {
        boolean drain = Boolean.TRUE.equals(call.getBoolean("drain", true));
        MainActivity activity = (MainActivity) getActivity();
        JSArray events = new JSArray();
        if (activity != null) {
            List<JSObject> list = activity.getDevSnifferEvents(drain);
            for (JSObject item : list) {
                events.put(item);
            }
        }
        call.resolve(new JSObject().put("events", events));
    }

    @PluginMethod
    public void clearLogs(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        if (activity != null) {
            activity.clearDevSnifferEvents();
        }
        call.resolve();
    }

    @PluginMethod
    public void appendDumpToFile(PluginCall call) {
        String payload = call.getString("payload", "");
        MainActivity activity = (MainActivity) getActivity();
        if (activity == null || payload == null || payload.isEmpty()) {
            call.resolve(new JSObject().put("ok", false));
            return;
        }
        JSObject result = activity.appendCoreDumpLine(payload);
        call.resolve(result);
    }

    @PluginMethod
    public void getDumpFileInfo(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        if (activity == null) {
            call.resolve(new JSObject().put("bytes", 0).put("count", 0));
            return;
        }
        call.resolve(activity.getCoreDumpFileInfo());
    }

    @PluginMethod
    public void exportAndClearDumps(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        if (activity == null) {
            call.reject("Activity unavailable");
            return;
        }
        JSObject result = activity.exportAndClearCoreDumps();
        if (result.optBoolean("ok", false)) {
            call.resolve(result);
        } else {
            call.reject(result.optString("error", "Export failed"));
        }
    }

    @PluginMethod
    public void clearDumpFile(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        if (activity != null) {
            activity.clearCoreDumpFile();
        }
        call.resolve(new JSObject().put("ok", true));
    }

    @PluginMethod
    public void getProxyBase(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        String base = activity != null ? activity.getLocalProxyBaseUrl() : "";
        call.resolve(new JSObject().put("baseUrl", base));
    }

    @PluginMethod
    public void openExternalPlayer(PluginCall call) {
        String url = call.getString("url", "");
        String title = call.getString("title", "Soulstash Stream");
        String mimeType = call.getString("mimeType", "video/*");
        String preferPackage = call.getString("preferPackage", "");
        MainActivity activity = (MainActivity) getActivity();
        if (activity == null || url == null || url.isEmpty()) {
            call.reject("Missing stream URL");
            return;
        }
        boolean ok = activity.launchExternalVideoPlayer(url, title, mimeType, preferPackage);
        if (ok) call.resolve(new JSObject().put("ok", true));
        else call.reject("No external player app found");
    }

    @PluginMethod
    public void extractStreams(PluginCall call) {
        String provider = call.getString("provider", "");
        String url = call.getString("url", "");
        String mediaType = call.getString("mediaType", "movie");
        String tmdbId = call.getString("tmdbId", "");
        int season = call.getInt("season", 0);
        int episode = call.getInt("episode", 0);
        int timeoutMs = call.getInt("timeoutMs", 12000);
        int slot = call.getInt("slot", 0);
        MainActivity activity = (MainActivity) getActivity();
        if (activity == null || url == null || url.isEmpty()) {
            call.reject("Missing provider URL");
            return;
        }
        activity.getExtractorForSlot(slot).extract(provider, url, mediaType, tmdbId, season, episode, timeoutMs, call::resolve);
    }

    @PluginMethod
    public void cancelExtract(PluginCall call) {
        String reason = call.getString("reason", "plugin_cancel");
        int slot = call.getInt("slot", -1);
        MainActivity activity = (MainActivity) getActivity();
        if (activity != null) {
            if (slot < 0) activity.cancelAllExtractors(reason);
            else activity.getExtractorForSlot(slot).cancel(reason);
        }
        call.resolve(new JSObject().put("ok", true));
    }

    @PluginMethod
    public void setExtractorPreview(PluginCall call) {
        boolean visible = Boolean.TRUE.equals(call.getBoolean("visible", false));
        MainActivity activity = (MainActivity) getActivity();
        if (activity != null) {
            activity.setExtractorPreviewVisible(visible);
        }
        call.resolve(new JSObject().put("visible", visible));
    }

    @PluginMethod
    public void startTorrentStream(PluginCall call) {
        String magnetUri = call.getString("magnetUri", "");
        int fileIdx = call.getInt("fileIdx", -1);
        String mediaType = call.getString("mediaType", "movie");
        int season = call.getInt("season", 0);
        int episode = call.getInt("episode", 0);
        MainActivity activity = (MainActivity) getActivity();
        if (activity == null || magnetUri == null || magnetUri.isEmpty()) {
            call.reject("Missing magnet URI");
            return;
        }
        try {
            activity.getLocalTorrentProxy().startStreamAsync(magnetUri, fileIdx, mediaType, season, episode, (result) -> {
                if (result.optBoolean("ok", false)) call.resolve(result);
                else call.reject(result.optString("error", "Torrent start failed"));
            });
        } catch (Throwable t) {
            call.reject(t.getClass().getSimpleName() + ": " + (t.getMessage() != null ? t.getMessage() : "Torrent init error"));
        }
    }

    @PluginMethod
    public void stopTorrentStream(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        if (activity != null) {
            activity.getLocalTorrentProxy().stopCurrentStream();
        }
        call.resolve(new JSObject().put("ok", true));
    }

    @PluginMethod
    public void getTorrentStats(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        if (activity == null) {
            call.resolve(new JSObject().put("active", false).put("state", "idle"));
            return;
        }
        call.resolve(activity.getLocalTorrentProxy().getStats());
    }
}

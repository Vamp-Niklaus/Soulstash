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
}

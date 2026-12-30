package app.soul.soulstash;

import android.content.Intent;
import android.net.Uri;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Scanner-friendly update helper: delegates downloads/installs to the user's browser
 * instead of downloading APKs in-app or requesting REQUEST_INSTALL_PACKAGES.
 */
@CapacitorPlugin(name = "ApkUpdater")
public class ApkUpdaterPlugin extends Plugin {

    @PluginMethod
    public void canInstall(PluginCall call) {
        call.resolve(new JSObject().put("allowed", false).put("browserOnly", true));
    }

    @PluginMethod
    public void openReleasePage(PluginCall call) {
        String url = call.getString("url", "https://github.com/Vamp-Niklaus/Soulstash/releases");
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve(new JSObject().put("opened", true));
        } catch (Exception e) {
            call.reject("Could not open browser: " + e.getMessage());
        }
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        openReleasePage(call);
    }

    @PluginMethod
    public void openInstallPermission(PluginCall call) {
        call.resolve(new JSObject().put("browserOnly", true));
    }
}

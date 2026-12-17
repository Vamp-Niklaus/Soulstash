package app.soul.soulstash;

import android.app.Activity;
import android.content.Context;
import android.media.AudioManager;
import android.provider.Settings;
import android.view.Window;
import android.view.WindowManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "ZoomPlugin")
public class ZoomPlugin extends Plugin {

    @PluginMethod
    public void setScale(PluginCall call) {
        float scale = call.getFloat("scale", 1.15f);
        ((MainActivity) getActivity()).setFullscreenScale(scale);
        call.resolve();
    }

    @PluginMethod
    public void setImmersive(PluginCall call) {
        boolean immersive = Boolean.TRUE.equals(call.getBoolean("immersive", false));
        ((MainActivity) getActivity()).setPlayerImmersive(immersive);
        call.resolve();
    }

    @PluginMethod
    public void getVolume(PluginCall call) {
        AudioManager audio = audio();
        if (audio == null) {
            call.resolve(new JSObject().put("value", 1));
            return;
        }
        int max = Math.max(1, audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC));
        int current = audio.getStreamVolume(AudioManager.STREAM_MUSIC);
        call.resolve(new JSObject().put("value", current / (double) max));
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        AudioManager audio = audio();
        if (audio == null) {
            call.resolve();
            return;
        }
        int max = Math.max(1, audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC));
        float value = call.getFloat("value", 0.5f);
        int next = Math.round(Math.max(0f, Math.min(1f, value)) * max);
        audio.setStreamVolume(AudioManager.STREAM_MUSIC, next, 0);
        call.resolve(new JSObject().put("value", next / (double) max));
    }

    @PluginMethod
    public void getBrightness(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve(new JSObject().put("value", 0.5));
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                Window window = activity.getWindow();
                float current = window == null ? -1f : window.getAttributes().screenBrightness;
                if (current < 0) current = systemBrightness();
                call.resolve(new JSObject().put("value", (double) current));
            } catch (RuntimeException e) {
                call.resolve(new JSObject().put("value", 0.5));
            }
        });
    }

    @PluginMethod
    public void setBrightness(PluginCall call) {
        Float raw = call.getFloat("value", -1f);
        float value = raw == null || raw.isNaN() ? -1f : raw;
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve();
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                Window window = activity.getWindow();
                if (window == null) return;
                WindowManager.LayoutParams params = window.getAttributes();
                if (value < 0) params.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
                else params.screenBrightness = Math.max(0.02f, Math.min(1f, value));
                window.setAttributes(params);
            } catch (RuntimeException ignored) {
                // A brightness change must never take the player down.
            }
        });
        call.resolve();
    }

    private float systemBrightness() {
        try {
            int raw = Settings.System.getInt(getContext().getContentResolver(), Settings.System.SCREEN_BRIGHTNESS);
            return Math.max(0f, Math.min(1f, raw / 255f));
        } catch (Exception e) {
            return 0.5f;
        }
    }

    private AudioManager audio() {
        return (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
    }
}

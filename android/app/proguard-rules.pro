# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

-keepclassmembers class app.soul.soulstash.YouTubePlayerPlugin$YtBridge {
    @android.webkit.JavascriptInterface <methods>;
}

-keep class app.soul.soulstash.CastOptionsProvider { *; }
-keep class com.google.android.gms.cast.** { *; }
-keep class org.libtorrent4j.** { *; }
-keep class androidx.media3.** { *; }
-keep class org.jellyfin.media3.** { *; }
-keep class org.videolan.** { *; }
-keep class app.soul.soulstash.ExoPlayerPlugin { *; }
-keep class app.soul.soulstash.LibVlcPlugin { *; }

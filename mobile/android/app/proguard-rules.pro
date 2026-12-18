# Seyru Release R8 / ProGuard rules
-keep class app.seyru.mobile.bridge.** { *; }
-keep class org.signal.libsignal.** { *; }
-assumenosideeffects class android.util.Log {
    public static boolean isLoggable(java.lang.String, int);
    public static int v(...);
    public static int d(...);
    public static int i(...);
}

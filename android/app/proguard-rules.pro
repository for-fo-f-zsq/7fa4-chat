# 当前未启用 R8/minify；保留规则给后续开启时用。
# JNI 入口由 Rust 侧按固定类名调用，禁止裁剪/重命名。
-keep class com.forfof.chat7fa4.NativeBridge { *; }
-keep class com.forfof.chat7fa4.NativeEngine { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# 保持 WebView JavascriptInterface 注解和方法，防止混淆被移除
-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

-keep class com.stuphoto.app.** { *; }

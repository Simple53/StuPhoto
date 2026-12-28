package com.stuphoto.app;

import android.annotation.SuppressLint;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.Settings;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends AppCompatActivity {

    private WebView mWebView;
    private ValueCallback<Uri[]> mUploadCallback;
    private static final int FILE_CHOOSER_REQUEST_CODE = 1001;
    private static final int INSTALL_PERM_REQUEST_CODE = 1002;
    private long mLastBackPressTime = 0;
    private final AtomicBoolean mIsDownloadingApk = new AtomicBoolean(false);
    private File mPendingInstallApkFile = null;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        mWebView = new WebView(this);
        setContentView(mWebView);

        WebSettings settings = mWebView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(false);

        // 注入原生 JS 桥接：版本号、每日自动缓存本地文件读写、应用内 APK 更新下载安装
        mWebView.addJavascriptInterface(new Object() {
            @android.webkit.JavascriptInterface
            public String getAppVersion() {
                try {
                    return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
                } catch (Exception e) {
                    return "0.0.1";
                }
            }

            @android.webkit.JavascriptInterface
            public void openDownloadUrl(String url) {
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                } catch (Exception e) {
                    runOnUiThread(() -> Toast.makeText(MainActivity.this, "打开链接失败: " + e.getMessage(), Toast.LENGTH_SHORT).show());
                }
            }

            @android.webkit.JavascriptInterface
            public String saveDailyBackupFile(String jsonContent, String dateStr) {
                if (jsonContent == null || jsonContent.trim().isEmpty()) {
                    return "ERR:empty";
                }
                try {
                    File baseDir = getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS);
                    if (baseDir == null) baseDir = getFilesDir();
                    if (!baseDir.exists()) baseDir.mkdirs();

                    File target = new File(baseDir, "StuPhoto_daily_backup.json");
                    File tmp = new File(baseDir, "StuPhoto_daily_backup.json.tmp");
                    try (FileOutputStream fos = new FileOutputStream(tmp, false)) {
                        fos.write(jsonContent.getBytes(StandardCharsets.UTF_8));
                        fos.flush();
                    }
                    if (target.exists()) target.delete();
                    if (!tmp.renameTo(target)) {
                        try (FileOutputStream fos = new FileOutputStream(target, false)) {
                            fos.write(jsonContent.getBytes(StandardCharsets.UTF_8));
                            fos.flush();
                        }
                        if (tmp.exists()) tmp.delete();
                    }
                    return "OK:" + target.getAbsolutePath();
                } catch (Exception e) {
                    return "ERR:" + (e.getMessage() != null ? e.getMessage() : "io_error");
                }
            }

            @android.webkit.JavascriptInterface
            public String readDailyBackupFile() {
                try {
                    File baseDir = getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS);
                    if (baseDir == null) baseDir = getFilesDir();
                    File target = new File(baseDir, "StuPhoto_daily_backup.json");
                    if (!target.exists() || !target.isFile()) return "";
                    try (FileInputStream fis = new FileInputStream(target);
                         ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = fis.read(buf)) != -1) {
                            bos.write(buf, 0, n);
                        }
                        return bos.toString("UTF-8");
                    }
                } catch (Exception e) {
                    return "";
                }
            }

            @android.webkit.JavascriptInterface
            public String getDailyBackupMeta() {
                try {
                    File baseDir = getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS);
                    if (baseDir == null) baseDir = getFilesDir();
                    File target = new File(baseDir, "StuPhoto_daily_backup.json");
                    JSONObject obj = new JSONObject();
                    obj.put("exists", target.exists() && target.isFile());
                    obj.put("path", target.getAbsolutePath());
                    obj.put("size", target.exists() ? target.length() : 0);
                    obj.put("lastModified", target.exists() ? target.lastModified() : 0);
                    return obj.toString();
                } catch (Exception e) {
                    return "{}";
                }
            }

            @android.webkit.JavascriptInterface
            public boolean supportsInAppUpdate() {
                return true;
            }

            @android.webkit.JavascriptInterface
            public boolean supportsNativeLeaveSync() {
                return true;
            }

            @android.webkit.JavascriptInterface
            public void checkSchoolLoginStatus() {
                EmapSyncHelper.checkStatusAsync(json -> notifyJsCallback("onNativeLeaveStatus", json));
            }

            @android.webkit.JavascriptInterface
            public void openSchoolLoginDialog(String entryUrl) {
                EmapSyncHelper.showLoginDialog(MainActivity.this, entryUrl, () ->
                        EmapSyncHelper.checkStatusAsync(json -> notifyJsCallback("onNativeLeaveLoginDone", json))
                );
            }

            @android.webkit.JavascriptInterface
            public void syncSchoolLeavesNative(String studentIdsJson, int days) {
                EmapSyncHelper.syncAllLeavesAsync(studentIdsJson, days, json ->
                        notifyJsCallback("onNativeLeaveSyncResult", json)
                );
            }

            @android.webkit.JavascriptInterface
            public void clearSchoolSession() {
                EmapSyncHelper.clearCookies(() ->
                        notifyJsCallback("onNativeLeaveStatus", "{\"ok\":true,\"online\":true,\"loggedIn\":false,\"mode\":\"android-native\"}")
                );
            }

            @android.webkit.JavascriptInterface
            public void downloadAndInstallApk(String urlStr, String version) {
                if (urlStr == null || urlStr.trim().isEmpty()) {
                    notifyUpdateProgress(-1, "下载地址为空");
                    return;
                }
                if (!mIsDownloadingApk.compareAndSet(false, true)) {
                    runOnUiThread(() -> Toast.makeText(MainActivity.this, "正在下载更新包，请稍候...", Toast.LENGTH_SHORT).show());
                    return;
                }
                final String safeVer = (version == null || version.trim().isEmpty())
                        ? "latest"
                        : version.trim().replaceAll("[^a-zA-Z0-9._-]", "");
                new Thread(() -> {
                    HttpURLConnection conn = null;
                    File tmpFile = null;
                    try {
                        notifyUpdateProgress(0, "正在连接更新服务器...");
                        String currentUrl = urlStr.trim();
                        int redirects = 0;
                        while (redirects < 6) {
                            URL u = new URL(currentUrl);
                            conn = (HttpURLConnection) u.openConnection();
                            conn.setInstanceFollowRedirects(false);
                            conn.setConnectTimeout(15000);
                            conn.setReadTimeout(30000);
                            conn.setRequestProperty("User-Agent", "StuPhoto-Android-Updater");
                            int code = conn.getResponseCode();
                            if (code == HttpURLConnection.HTTP_MOVED_PERM
                                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                                    || code == HttpURLConnection.HTTP_SEE_OTHER
                                    || code == 307 || code == 308) {
                                String loc = conn.getHeaderField("Location");
                                conn.disconnect();
                                if (loc == null || loc.isEmpty()) {
                                    throw new Exception("重定向地址为空 (HTTP " + code + ")");
                                }
                                currentUrl = new URL(u, loc).toString();
                                redirects++;
                                continue;
                            }
                            if (code < 200 || code >= 300) {
                                conn.disconnect();
                                throw new Exception("服务器返回异常状态码 HTTP " + code);
                            }
                            break;
                        }
                        if (redirects >= 6 || conn == null) {
                            throw new Exception("下载链接重定向次数过多");
                        }

                        long totalBytes = conn.getContentLengthLong();
                        File baseDir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                        if (baseDir == null) baseDir = getCacheDir();
                        if (!baseDir.exists()) baseDir.mkdirs();

                        File outFile = new File(baseDir, "StuPhoto-v" + safeVer + ".apk");
                        tmpFile = new File(baseDir, "StuPhoto-v" + safeVer + ".apk.tmp");
                        if (tmpFile.exists()) tmpFile.delete();

                        try (InputStream in = new BufferedInputStream(conn.getInputStream());
                             FileOutputStream out = new FileOutputStream(tmpFile)) {
                            byte[] buf = new byte[16384];
                            long downloaded = 0;
                            int lastPercent = -1;
                            int n;
                            while ((n = in.read(buf)) != -1) {
                                out.write(buf, 0, n);
                                downloaded += n;
                                if (totalBytes > 0) {
                                    int pct = (int) Math.min(99, (downloaded * 100L) / totalBytes);
                                    if (pct != lastPercent) {
                                        lastPercent = pct;
                                        double mbDone = downloaded / (1024.0 * 1024.0);
                                        double mbTotal = totalBytes / (1024.0 * 1024.0);
                                        notifyUpdateProgress(pct, String.format("正在下载安装包... %d%% (%.1f / %.1f MB)", pct, mbDone, mbTotal));
                                    }
                                } else if (downloaded % (256 * 1024) < 16384) {
                                    double mbDone = downloaded / (1024.0 * 1024.0);
                                    notifyUpdateProgress(50, String.format("正在下载安装包... 已下载 %.1f MB", mbDone));
                                }
                            }
                            out.flush();
                        } finally {
                            conn.disconnect();
                        }

                        if (!tmpFile.exists() || tmpFile.length() < 102400) {
                            throw new Exception("下载文件不完整，请切换通道重试");
                        }
                        if (outFile.exists()) outFile.delete();
                        if (!tmpFile.renameTo(outFile)) {
                            throw new Exception("保存安装包失败");
                        }

                        notifyUpdateProgress(100, "下载完成，正在调起安装程序...");
                        final File readyApk = outFile;
                        runOnUiThread(() -> installApkFile(readyApk));
                    } catch (Exception e) {
                        if (tmpFile != null && tmpFile.exists()) tmpFile.delete();
                        notifyUpdateProgress(-1, "下载失败: " + (e.getMessage() != null ? e.getMessage() : "网络连接失败"));
                    } finally {
                        mIsDownloadingApk.set(false);
                    }
                }).start();
            }
        }, "AndroidApp");

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        mWebView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.startsWith("https://appassets.androidplatform.net/") || url.startsWith("file:///")) {
                    return false;
                }
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    startActivity(intent);
                    return true;
                } catch (Exception e) {
                    return true;
                }
            }
        });

        mWebView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                if (mUploadCallback != null) mUploadCallback.onReceiveValue(null);
                mUploadCallback = filePathCallback;

                Intent intent = fileChooserParams.createIntent();
                if (fileChooserParams.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                }
                try {
                    startActivityForResult(intent, FILE_CHOOSER_REQUEST_CODE);
                } catch (Exception e) {
                    mUploadCallback = null;
                    return false;
                }
                return true;
            }
        });

        mWebView.loadUrl("https://appassets.androidplatform.net/assets/web/index.html");

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (mWebView.canGoBack()) {
                    mWebView.goBack();
                } else {
                    long now = System.currentTimeMillis();
                    if (now - mLastBackPressTime < 2000) {
                        finish();
                    } else {
                        mLastBackPressTime = now;
                        Toast.makeText(MainActivity.this, "再按一次退出学情考核助手", Toast.LENGTH_SHORT).show();
                    }
                }
            }
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, @Nullable Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == INSTALL_PERM_REQUEST_CODE) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && getPackageManager().canRequestPackageInstalls()) {
                if (mPendingInstallApkFile != null && mPendingInstallApkFile.exists()) {
                    File pending = mPendingInstallApkFile;
                    mPendingInstallApkFile = null;
                    installApkFile(pending);
                }
            } else {
                notifyUpdateProgress(-1, "未授予安装未知应用权限，请在系统设置中允许后重试");
            }
            return;
        }
        if (requestCode == FILE_CHOOSER_REQUEST_CODE) {
            if (mUploadCallback == null) return;
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                } else if (data.getClipData() != null) {
                    int count = data.getClipData().getItemCount();
                    results = new Uri[count];
                    for (int i = 0; i < count; i++) {
                        results[i] = data.getClipData().getItemAt(i).getUri();
                    }
                }
            }
            mUploadCallback.onReceiveValue(results);
            mUploadCallback = null;
        }
    }

    private void notifyUpdateProgress(int percent, String status) {
        runOnUiThread(() -> {
            if (mWebView != null) {
                String safeMsg = JSONObject.quote(status != null ? status : "");
                mWebView.evaluateJavascript("if (typeof window.onApkDownloadProgress === 'function') window.onApkDownloadProgress(" + percent + ", " + safeMsg + ");", null);
            }
        });
    }

    private void notifyJsCallback(String fnName, String jsonPayload) {
        runOnUiThread(() -> {
            if (mWebView != null) {
                String safeJson = JSONObject.quote(jsonPayload != null ? jsonPayload : "{}");
                mWebView.evaluateJavascript("if (typeof window." + fnName + " === 'function') window." + fnName + "(" + safeJson + ");", null);
            }
        });
    }

    private void installApkFile(File apkFile) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
                mPendingInstallApkFile = apkFile;
                Toast.makeText(this, "请先允许学情考核助手安装未知来源应用，授权后将自动安装", Toast.LENGTH_LONG).show();
                Intent permIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName()));
                startActivityForResult(permIntent, INSTALL_PERM_REQUEST_CODE);
                return;
            }
            Uri apkUri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apkFile);
            Intent installIntent = new Intent(Intent.ACTION_VIEW);
            installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(installIntent);
        } catch (Exception e) {
            notifyUpdateProgress(-1, "调起系统安装器失败: " + e.getMessage());
            Toast.makeText(this, "调起安装器失败: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }
}

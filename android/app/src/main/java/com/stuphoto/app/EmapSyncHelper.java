package com.stuphoto.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.Dialog;
import android.graphics.Color;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * Android 原生校方 EMAP 请销假登录与直连同步引擎
 * - 绕过浏览器 CORS 限制，手机端独立运行，无需电脑或本地服务
 * - 通过系统 WebView + CookieManager 持久化登录态，支持一键清除
 * - 后台 4 线程并发请求请假审核 / 销假审核 / 查询统计三大接口
 */
public class EmapSyncHelper {

    public static final String EMAP_ORIGIN = "https://ehallapp.nnu.edu.cn";
    public static final String EMAP_APP_NAME = "lwNjnuStuLeaveManagement";
    public static final String DEFAULT_ENTRY_URL =
            EMAP_ORIGIN + "/qljfw/sys/" + EMAP_APP_NAME + "/index.do#/review";

    public interface Callback {
        void onResult(String jsonResult);
    }

    private static String getEmapCookie() {
        CookieManager cm = CookieManager.getInstance();
        String c1 = cm.getCookie(EMAP_ORIGIN + "/qljfw/");
        String c2 = cm.getCookie(EMAP_ORIGIN);
        if (c1 != null && !c1.trim().isEmpty()) return c1;
        return c2 != null ? c2 : "";
    }

    public static void clearCookies(Runnable onDone) {
        CookieManager cm = CookieManager.getInstance();
        cm.removeAllCookies(value -> {
            cm.flush();
            if (onDone != null) onDone.run();
        });
    }

    private static JSONObject postEmapForm(String path, Map<String, String> params, String cookie) throws Exception {
        if (cookie == null || cookie.trim().isEmpty()) {
            throw new SecurityException("LOGIN_REQUIRED");
        }
        StringBuilder body = new StringBuilder();
        boolean first = true;
        for (Map.Entry<String, String> e : params.entrySet()) {
            if (!first) body.append('&');
            first = false;
            body.append(URLEncoder.encode(e.getKey(), "UTF-8"))
                .append('=')
                .append(URLEncoder.encode(e.getValue() != null ? e.getValue() : "", "UTF-8"));
        }

        HttpURLConnection conn = null;
        try {
            URL url = new URL(EMAP_ORIGIN + path);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(25000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8");
            conn.setRequestProperty("X-Requested-With", "XMLHttpRequest");
            conn.setRequestProperty("Accept", "application/json, text/javascript, */*; q=0.01");
            conn.setRequestProperty("Origin", EMAP_ORIGIN);
            conn.setRequestProperty("Referer", EMAP_ORIGIN + "/qljfw/sys/" + EMAP_APP_NAME + "/index.do");
            conn.setRequestProperty("Cookie", cookie);

            byte[] outBytes = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(outBytes);
                os.flush();
            }

            int code = conn.getResponseCode();
            String finalUrl = conn.getURL() != null ? conn.getURL().toString() : "";
            String ctype = conn.getContentType() != null ? conn.getContentType().toLowerCase(Locale.US) : "";
            if (code == 401 || code == 403 || finalUrl.contains("authserver") || !ctype.contains("json")) {
                throw new SecurityException("LOGIN_REQUIRED");
            }
            if (code < 200 || code >= 300) {
                throw new Exception("校方接口返回 HTTP " + code);
            }

            InputStream is = conn.getInputStream();
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }
            return new JSONObject(sb.toString());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static boolean probeLoggedInSync() {
        try {
            String cookie = getEmapCookie();
            if (cookie.isEmpty()) return false;
            Map<String, String> params = new LinkedHashMap<>();
            params.put("taskType", "NOTEND");
            params.put("appName", EMAP_APP_NAME);
            params.put("module", "modules");
            params.put("page", "review");
            params.put("action", "getReviewData");
            params.put("*order", "-CREATED_AT");
            params.put("pageSize", "1");
            params.put("pageNumber", "1");
            JSONObject res = postEmapForm("/qljfw/sys/emapflow/*default/index/queryUserTasks.do", params, cookie);
            return "0".equals(res.optString("code"));
        } catch (Exception e) {
            return false;
        }
    }

    public static void checkStatusAsync(Callback cb) {
        new Thread(() -> {
            JSONObject out = new JSONObject();
            try {
                boolean logged = probeLoggedInSync();
                out.put("ok", true);
                out.put("online", true);
                out.put("loggedIn", logged);
                out.put("mode", "android-native");
            } catch (Exception e) {
                try {
                    out.put("ok", false);
                    out.put("loggedIn", false);
                    out.put("error", e.getMessage());
                } catch (Exception ignored) {}
            }
            cb.onResult(out.toString());
        }).start();
    }

    private static List<JSONObject> fetchPaginated(
            String path, Map<String, String> baseParams, String dataKey, String cookie, int maxPages) throws Exception {
        List<JSONObject> all = new ArrayList<>();
        int pageSize = 100;
        for (int p = 1; p <= maxPages; p++) {
            Map<String, String> params = new LinkedHashMap<>(baseParams);
            params.put("pageSize", String.valueOf(pageSize));
            params.put("pageNumber", String.valueOf(p));
            JSONObject res = postEmapForm(path, params, cookie);
            if (!"0".equals(res.optString("code"))) break;
            JSONObject datas = res.optJSONObject("datas");
            JSONObject block = datas != null ? datas.optJSONObject(dataKey) : null;
            JSONArray rows = block != null ? block.optJSONArray("rows") : null;
            if (rows == null || rows.length() == 0) break;
            for (int i = 0; i < rows.length(); i++) {
                JSONObject r = rows.optJSONObject(i);
                if (r != null) all.add(r);
            }
            int totalSize = block.optInt("totalSize", all.size());
            if (all.size() >= totalSize || rows.length() < pageSize) break;
        }
        return all;
    }

    private static String normalizeStatus(String rawLabel, String route, String flowStatus, String leaveStatusDisplay) {
        String s = rawLabel != null ? rawLabel.trim() : "";
        boolean isReturnRoute = "#/reviewxj".equals(route);
        if (s.contains("已销假")) return "已销假";
        if (s.contains("待销假")) return "待销假";
        if (s.contains("已驳回") || s.contains("未通过") || s.contains("已退回")
                || s.contains("已撤回") || s.contains("已追回") || s.contains("追回") || s.contains("驳回")) {
            return "已驳回";
        }
        if (s.contains("请假中") || s.contains("已离校")) return "请假中";
        if (isReturnRoute && ("1".equals(flowStatus) || s.contains("审核中") || s.contains("待办"))) {
            return "待销假";
        }
        if (s.contains("审核中") || s.contains("待审批") || s.contains("待审核") || s.contains("待办")) {
            return "待审批";
        }
        if (s.contains("已完成") || s.contains("已结束") || s.contains("已批准")
                || s.contains("已通过") || s.contains("审核通过") || "通过".equals(s)) {
            return "是".equals(leaveStatusDisplay != null ? leaveStatusDisplay.trim() : "") ? "已销假" : "已批准";
        }
        if ("是".equals(leaveStatusDisplay != null ? leaveStatusDisplay.trim() : "")) return "已销假";
        return s.isEmpty() ? "校方状态未知" : s;
    }

    private static JSONObject normalizeRow(JSONObject row, String route) throws Exception {
        String rawLabel = row.optString("FLOWSTATUSNAME", "").trim();
        if (rawLabel.isEmpty()) rawLabel = row.optString("FLOWSTATUS_DISPLAY", "").trim();
        if (rawLabel.isEmpty()) rawLabel = row.optString("TASKSTATUSNAME", "").trim();
        if ("草稿".equals(rawLabel)) return null;

        String stuNum = row.optString("XSBH", "").trim();
        if (stuNum.isEmpty()) stuNum = row.optString("USER_ID", "").trim();
        if (stuNum.isEmpty()) return null;

        String status = normalizeStatus(
                rawLabel,
                route,
                row.optString("FLOWSTATUS", ""),
                row.optString("LEAVE_STATUS_DISPLAY", "")
        );
        String dest = row.optString("OUT_PLACE", "").trim();
        if (dest.isEmpty()) dest = row.optString("DESTINATION", "").trim();
        if (dest.isEmpty()) {
            StringBuilder d = new StringBuilder();
            String[] dKeys = {"DES_PROVINCE_DISPLAY", "DES_CITY_DISPLAY", "DES_COUNTY_DISPLAY", "DES_DEATIL"};
            for (String k : dKeys) {
                String v = row.optString(k, "").trim();
                if (!v.isEmpty()) d.append(v);
            }
            dest = d.toString();
        }
        String leaveType = row.optString("LEAVE_TYPE_DISPLAY", "").trim();
        if (leaveType.isEmpty()) leaveType = row.optString("LEAVE_TYPE", "").trim();
        if (leaveType.isEmpty()) leaveType = "事假";

        String wid = row.optString("WID", "").trim();
        if (wid.isEmpty()) wid = "emap_" + stuNum + "_" + row.optString("LEAVE_TIME", "");

        JSONObject out = new JSONObject();
        out.put("id", wid);
        out.put("studentNumber", stuNum);
        out.put("studentName", row.optString("USER_NAME", "").trim());
        out.put("status", status);
        out.put("leaveType", leaveType);
        out.put("startAt", row.optString("LEAVE_TIME", "").trim());
        out.put("endAt", row.optString("RETURN_TIME", "").trim());
        out.put("destination", dest);
        out.put("summary", row.optString("REASON", "").trim());
        out.put("source", "emap-android");
        return out;
    }

    public static void syncAllLeavesAsync(String studentIdsJson, int days, Callback cb) {
        new Thread(() -> {
            JSONObject resp = new JSONObject();
            ExecutorService pool = Executors.newFixedThreadPool(4);
            try {
                long t0 = System.currentTimeMillis();
                String cookie = getEmapCookie();
                if (!probeLoggedInSync()) {
                    resp.put("ok", false);
                    resp.put("code", "LOGIN_REQUIRED");
                    resp.put("error", "尚未登录校方请销假系统，请先点击「打开校方登录」");
                    cb.onResult(resp.toString());
                    return;
                }

                List<String> cleanIds = new ArrayList<>();
                if (studentIdsJson != null && !studentIdsJson.trim().isEmpty()) {
                    JSONArray arr = new JSONArray(studentIdsJson);
                    for (int i = 0; i < arr.length(); i++) {
                        String id = arr.optString(i, "").trim();
                        if (!id.isEmpty()) cleanIds.add(id);
                    }
                }
                int safeDays = Math.max(7, Math.min(days > 0 ? days : 90, 365));
                String since = new SimpleDateFormat("yyyy-MM-dd", Locale.US)
                        .format(new Date(System.currentTimeMillis() - safeDays * 86400000L));

                Future<List<JSONObject>> fReview = pool.submit(() -> {
                    Map<String, String> p = new LinkedHashMap<>();
                    p.put("taskType", "NOTEND");
                    p.put("appName", EMAP_APP_NAME);
                    p.put("module", "modules");
                    p.put("page", "review");
                    p.put("action", "getReviewData");
                    p.put("*order", "-CREATED_AT");
                    return fetchPaginated("/qljfw/sys/emapflow/*default/index/queryUserTasks.do", p, "queryUserTasks", cookie, 5);
                });

                Future<List<JSONObject>> fReturn = pool.submit(() -> {
                    Map<String, String> p = new LinkedHashMap<>();
                    p.put("taskType", "NOTEND");
                    p.put("nodeId", "usertask1,usertask2,usertask3,usertask4");
                    p.put("appName", EMAP_APP_NAME);
                    p.put("module", "modules");
                    p.put("page", "reviewxj");
                    p.put("action", "getCancelReviewData");
                    p.put("*order", "-CREATED_AT");
                    return fetchPaginated("/qljfw/sys/emapflow/*default/index/queryUserTasks.do", p, "queryUserTasks", cookie, 5);
                });

                List<Future<List<JSONObject>>> fQueries = new ArrayList<>();
                if (!cleanIds.isEmpty()) {
                    for (int i = 0; i < cleanIds.size(); i += 50) {
                        final List<String> batch = cleanIds.subList(i, Math.min(i + 50, cleanIds.size()));
                        fQueries.add(pool.submit(() -> {
                            StringBuilder joined = new StringBuilder();
                            for (int j = 0; j < batch.size(); j++) {
                                if (j > 0) joined.append(',');
                                joined.append(batch.get(j));
                            }
                            JSONArray qs = new JSONArray();
                            qs.put(new JSONObject()
                                    .put("name", "USER_ID").put("caption", "学号")
                                    .put("linkOpt", "AND").put("builderList", "cbl_m_List")
                                    .put("builder", "m_value_equal").put("value", joined.toString()));
                            qs.put(new JSONObject()
                                    .put("name", "RETURN_TIME").put("caption", "返校时间")
                                    .put("linkOpt", "AND").put("builderList", "cbl_Other")
                                    .put("builder", "moreEqual").put("value", since));
                            Map<String, String> p = new LinkedHashMap<>();
                            p.put("taskType", "ALL_TASK");
                            p.put("nodeId", "");
                            p.put("appName", EMAP_APP_NAME);
                            p.put("page", "query");
                            p.put("action", "getQueryData");
                            p.put("*order", "-CREATED_AT");
                            p.put("querySetting", qs.toString());
                            return fetchPaginated("/qljfw/sys/emapflow/*default/index/queryObserveUserTasks.do", p, "queryObserveUserTasks", cookie, 3);
                        }));
                    }
                } else {
                    fQueries.add(pool.submit(() -> {
                        JSONArray qs = new JSONArray();
                        qs.put(new JSONObject()
                                .put("name", "RETURN_TIME").put("caption", "返校时间")
                                .put("linkOpt", "AND").put("builderList", "cbl_Other")
                                .put("builder", "moreEqual").put("value", since));
                        Map<String, String> p = new LinkedHashMap<>();
                        p.put("taskType", "ALL_TASK");
                        p.put("nodeId", "");
                        p.put("appName", EMAP_APP_NAME);
                        p.put("page", "query");
                        p.put("action", "getQueryData");
                        p.put("*order", "-CREATED_AT");
                        p.put("querySetting", qs.toString());
                        return fetchPaginated("/qljfw/sys/emapflow/*default/index/queryObserveUserTasks.do", p, "queryObserveUserTasks", cookie, 3);
                    }));
                }

                List<JSONObject> reviewRows = fReview.get();
                List<JSONObject> returnRows = fReturn.get();
                List<JSONObject> queryRows = new ArrayList<>();
                for (Future<List<JSONObject>> fq : fQueries) {
                    queryRows.addAll(fq.get());
                }

                Map<String, JSONObject> merged = new LinkedHashMap<>();
                for (JSONObject r : queryRows) {
                    JSONObject norm = normalizeRow(r, "#/query");
                    if (norm != null) merged.put(norm.getString("id"), norm);
                }
                for (JSONObject r : reviewRows) {
                    JSONObject norm = normalizeRow(r, "#/review");
                    if (norm != null) merged.put(norm.getString("id"), norm);
                }
                for (JSONObject r : returnRows) {
                    JSONObject norm = normalizeRow(r, "#/reviewxj");
                    if (norm != null) merged.put(norm.getString("id"), norm);
                }

                List<JSONObject> sorted = new ArrayList<>(merged.values());
                Collections.sort(sorted, (a, b) -> b.optString("startAt", "").compareTo(a.optString("startAt", "")));
                JSONArray recordsArr = new JSONArray();
                for (JSONObject item : sorted) recordsArr.put(item);

                JSONObject meta = new JSONObject();
                meta.put("reviewCount", reviewRows.size());
                meta.put("returnCount", returnRows.size());
                meta.put("queryCount", queryRows.size());
                meta.put("totalMerged", recordsArr.length());
                meta.put("elapsedSec", (System.currentTimeMillis() - t0) / 1000.0);
                meta.put("syncedAt", new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date()));

                JSONObject data = new JSONObject();
                data.put("records", recordsArr);
                data.put("meta", meta);

                resp.put("ok", true);
                resp.put("data", data);
            } catch (Exception e) {
                try {
                    Throwable cause = e.getCause() != null ? e.getCause() : e;
                    boolean needLogin = cause instanceof SecurityException || "LOGIN_REQUIRED".equals(cause.getMessage());
                    resp.put("ok", false);
                    if (needLogin) {
                        resp.put("code", "LOGIN_REQUIRED");
                        resp.put("error", "校方登录已过期，请重新打开校方登录");
                    } else {
                        resp.put("error", cause.getMessage() != null ? cause.getMessage() : "同步失败");
                    }
                } catch (Exception ignored) {}
            } finally {
                pool.shutdownNow();
            }
            cb.onResult(resp.toString());
        }).start();
    }

    @SuppressLint("SetJavaScriptEnabled")
    public static void showLoginDialog(Activity activity, String entryUrl, Runnable onLoginSuccess) {
        final String targetUrl = (entryUrl != null && entryUrl.startsWith("https://"))
                ? entryUrl.trim() : DEFAULT_ENTRY_URL;

        activity.runOnUiThread(() -> {
            Dialog dialog = new Dialog(activity, android.R.style.Theme_DeviceDefault_Light_NoActionBar);
            dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

            LinearLayout root = new LinearLayout(activity);
            root.setOrientation(LinearLayout.VERTICAL);
            root.setBackgroundColor(Color.WHITE);

            LinearLayout topBar = new LinearLayout(activity);
            topBar.setOrientation(LinearLayout.HORIZONTAL);
            topBar.setGravity(Gravity.CENTER_VERTICAL);
            topBar.setBackgroundColor(Color.parseColor("#1D4ED8"));
            int pad = (int) (12 * activity.getResources().getDisplayMetrics().density);
            topBar.setPadding(pad, pad, pad, pad);

            TextView title = new TextView(activity);
            title.setText("校方请销假统一身份认证（登录后自动返回）");
            title.setTextColor(Color.WHITE);
            title.setTextSize(14);
            LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            topBar.addView(title, titleLp);

            Button closeBtn = new Button(activity);
            closeBtn.setText("完成/关闭");
            closeBtn.setTextColor(Color.WHITE);
            closeBtn.setBackgroundColor(Color.TRANSPARENT);
            closeBtn.setOnClickListener(v -> {
                CookieManager.getInstance().flush();
                dialog.dismiss();
                if (onLoginSuccess != null) onLoginSuccess.run();
            });
            topBar.addView(closeBtn);

            WebView loginWeb = new WebView(activity);
            WebSettings ws = loginWeb.getSettings();
            ws.setJavaScriptEnabled(true);
            ws.setDomStorageEnabled(true);
            ws.setDatabaseEnabled(true);
            ws.setUseWideViewPort(true);
            ws.setLoadWithOverviewMode(true);
            ws.setSupportZoom(true);
            ws.setBuiltInZoomControls(true);
            ws.setDisplayZoomControls(false);

            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.setAcceptThirdPartyCookies(loginWeb, true);

            final boolean[] notified = {false};
            loginWeb.setWebViewClient(new WebViewClient() {
                @Override
                public void onPageFinished(WebView view, String url) {
                    super.onPageFinished(view, url);
                    cm.flush();
                    if (!notified[0] && url != null && url.contains(EMAP_ORIGIN) && url.contains(EMAP_APP_NAME)) {
                        String ck = getEmapCookie();
                        if (ck.contains("_WEU")) {
                            notified[0] = true;
                            dialog.dismiss();
                            if (onLoginSuccess != null) onLoginSuccess.run();
                        }
                    }
                }
            });
            loginWeb.setWebChromeClient(new WebChromeClient());

            root.addView(topBar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            root.addView(loginWeb, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

            dialog.setContentView(root);
            dialog.setOnDismissListener(d -> {
                try {
                    loginWeb.stopLoading();
                    loginWeb.destroy();
                } catch (Exception ignored) {}
            });
            dialog.show();
            // 无 Referer 直接加载校方入口，杜绝 #E2140100001 Illegal refferer
            loginWeb.loadUrl(targetUrl);
        });
    }
}

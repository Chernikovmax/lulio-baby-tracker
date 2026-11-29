package ru.babytracker.timernotification;

import android.app.NotificationManager;
import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.Locale;
import org.json.JSONException;
import org.json.JSONObject;

public final class FamilySyncJobService extends JobService {
    private static final String ORIGIN = "https://localhost";
    private static final String PAGE_URL = ORIGIN + "/__lulio_family_sync__";
    private static final String PREFERENCES = "CapacitorStorage";
    private static final String SYNC_CONFIG = "baby-tracker.sync.v1";
    private static final String DIARY = "baby-tracker.v1";
    private static final long TIMEOUT_MILLIS = 2L * 60L * 1000L;
    private static final String CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: blob: https:; font-src 'self' data: https:; connect-src 'self' https:; " +
        "worker-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-src 'none'; frame-ancestors 'none'";
    private static volatile FamilySyncJobService activeService;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean finished;
    private JobParameters parameters;
    private WebView webView;
    private Runnable timeout;

    static void stopRunning() {
        FamilySyncJobService running = activeService;
        if (running == null) return;
        if (Looper.myLooper() == Looper.getMainLooper()) running.finish();
        else running.handler.post(running::finish);
    }

    @Override
    public boolean onStartJob(JobParameters jobParameters) {
        if (jobParameters.getJobId() != FamilySyncScheduler.JOB_ID || TimerNotificationPlugin.isActivityVisible()) return false;
        finished = false;
        parameters = jobParameters;
        activeService = this;
        try {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                cleanup();
                return false;
            }
            webView = new WebView(getApplicationContext());
            configureWebView(webView);
            WebViewCompat.addWebMessageListener(webView, "LulioFamilySync", Collections.singleton(ORIGIN), this::onMessage);
            webView.setWebViewClient(new SyncWebViewClient());
            timeout = this::finish;
            handler.postDelayed(timeout, TIMEOUT_MILLIS);
            webView.loadUrl(PAGE_URL);
            return true;
        } catch (RuntimeException error) {
            finished = true;
            cleanup();
            return false;
        }
    }

    @Override
    public boolean onStopJob(JobParameters jobParameters) {
        finished = true;
        cleanup();
        return false;
    }

    private void configureWebView(WebView view) {
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setBlockNetworkLoads(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        view.setBackgroundColor(android.graphics.Color.TRANSPARENT);
    }

    private void onMessage(WebView view, WebMessageCompat message, Uri sourceOrigin, boolean isMainFrame, JavaScriptReplyProxy reply) {
        if (!isMainFrame || sourceOrigin == null || !ORIGIN.equals(sourceOrigin.toString()) ||
            finished || TimerNotificationPlugin.isActivityVisible()) return;
        JSONObject response;
        boolean complete = false;
        boolean failed = false;
        try {
            JSONObject request = new JSONObject(message.getData());
            int id = request.getInt("id");
            String operation = request.getString("operation");
            response = new JSONObject().put("id", id);
            switch (operation) {
                case "readConfig":
                    response.put("value", nullableValue(storage().getString(SYNC_CONFIG, null)));
                    break;
                case "readDiary":
                    response.put("value", nullableValue(storage().getString(DIARY, null)));
                    break;
                case "writeDiary": {
                    Object value = request.opt("value");
                    if (!(value instanceof String)) throw new IllegalArgumentException("Diary value must be a string");
                    new PreparationReminder(this).invalidate();
                    if (!storage().edit().putString(DIARY, (String) value).commit()) throw new IllegalStateException("Diary write failed");
                    response.put("value", JSONObject.NULL);
                    break;
                }
                case "updateTimers":
                    updateTimers(request.getJSONObject("value"));
                    response.put("value", JSONObject.NULL);
                    break;
                case "preparationStatus":
                    response.put("value", new PreparationReminder(this).status());
                    break;
                case "preparationReconcile": {
                    JSONObject args = request.getJSONObject("value");
                    Object rawPlan = args.opt("plan");
                    JSONObject plan = rawPlan instanceof JSONObject ? (JSONObject) rawPlan : null;
                    response.put("value", new PreparationReminder(this).reconcile(
                        args.getLong("generation"), plan, args.isNull("blockedKey") ? null : args.getString("blockedKey")));
                    break;
                }
                case "finish":
                    response.put("value", JSONObject.NULL);
                    complete = true;
                    break;
                default:
                    throw new IllegalArgumentException("Unsupported operation");
            }
        } catch (Exception error) {
            response = errorResponse(message.getData());
            failed = true;
        }
        try {
            reply.postMessage(response.toString());
        } catch (RuntimeException ignored) {
            finish();
            return;
        }
        if (complete || failed) finish();
    }

    private JSONObject errorResponse(String data) {
        JSONObject response = new JSONObject();
        try {
            response.put("id", new JSONObject(data).optInt("id", -1));
            response.put("error", "Family sync operation failed");
        } catch (JSONException ignored) {
            try { response.put("id", -1).put("error", "Invalid family sync request"); }
            catch (JSONException impossible) { throw new IllegalStateException(impossible); }
        }
        return response;
    }

    private Object nullableValue(String value) {
        return value == null ? JSONObject.NULL : value;
    }

    private SharedPreferences storage() {
        return getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE);
    }

    private void updateTimers(JSONObject state) throws JSONException {
        NotificationManager manager = getSystemService(NotificationManager.class);
        boolean permitted = manager.areNotificationsEnabled();
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            android.app.NotificationChannel channel = manager.getNotificationChannel("baby-tracker-live-timers");
            permitted = permitted && channel != null && channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
        }
        if (!permitted) {
            manager.cancel("baby-tracker-live-timers", 1);
            manager.cancel("baby-tracker-live-timers", 2);
            return;
        }
        TimerNotificationRenderer.show(this, manager, "baby-tracker-live-timers", 1, state.optJSONObject("sleepWake"));
        TimerNotificationRenderer.show(this, manager, "baby-tracker-live-timers", 2, state.optJSONObject("breastfeeding"));
    }

    private void finish() {
        if (finished) return;
        finished = true;
        JobParameters running = parameters;
        cleanup();
        if (running != null) jobFinished(running, false);
    }

    private void cleanup() {
        parameters = null;
        if (timeout != null) handler.removeCallbacks(timeout);
        WebView current = webView;
        webView = null;
        if (current != null) {
            current.stopLoading();
            current.setWebViewClient(null);
            current.destroy();
        }
        if (activeService == this) {
            activeService = null;
        }
    }

    private final class SyncWebViewClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!"https".equals(uri.getScheme()) || !"localhost".equals(uri.getHost()) || (uri.getPort() != -1 && uri.getPort() != 443)) return null;
            if (!"GET".equals(request.getMethod())) return blocked();
            return asset(uri.getPath());
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return true;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
            if (request.isForMainFrame()) finish();
        }
        @Override
        public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
            finish();
            return true;
        }
    }

    private WebResourceResponse asset(String requestPath) {
        if (requestPath == null || requestPath.isEmpty() || requestPath.indexOf('\\') >= 0 || requestPath.indexOf('%') >= 0) return blocked();
        boolean page = "/__lulio_family_sync__".equals(requestPath);
        String relative = page ? "index.html" : requestPath.startsWith("/") ? requestPath.substring(1) : requestPath;
        if (relative.isEmpty() || relative.startsWith("/") || relative.contains("..") || relative.indexOf(':') >= 0) return blocked();
        try {
            InputStream input = getAssets().open("public/" + relative);
            String mime = mimeType(relative);
            if (page) {
                return new WebResourceResponse("text/html", "UTF-8", 200, "OK",
                    Collections.singletonMap("Content-Security-Policy", CSP), input);
            }
            return new WebResourceResponse(mime, null, 200, "OK", Collections.emptyMap(), input);
        } catch (IOException error) {
            return blocked();
        }
    }

    private WebResourceResponse blocked() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }


    private String mimeType(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".js")) return "text/javascript";
        if (lower.endsWith(".mjs")) return "text/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".html")) return "text/html";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".woff")) return "font/woff";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".ico")) return "image/x-icon";
        return "application/octet-stream";
    }
}

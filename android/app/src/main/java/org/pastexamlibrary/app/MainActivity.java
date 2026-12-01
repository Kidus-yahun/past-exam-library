package org.pastexamlibrary.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends AppCompatActivity {

    private static final String DEFAULT_PRIMARY_URL = "https://catholic-past-exam-library.past-exam-library.workers.dev/";
    private static final String REMOTE_CONFIG_URL = "https://raw.githubusercontent.com/Kidus-yahun/past-exam-library/main/app-config.json";
    private static final String PREFS_NAME = "pel_app_config";
    private static final String KEY_CONFIG_JSON = "remote_config_json";

    private final List<String> candidateUrls = new ArrayList<>(Arrays.asList(
            DEFAULT_PRIMARY_URL
    ));
    private final List<String> allowedHosts = new ArrayList<>(Arrays.asList(
            "catholic-past-exam-library.past-exam-library.workers.dev",
            "past-exam-library.vercel.app"
    ));

    private int currentCandidateIndex = 0;
    private String currentAppUrl = DEFAULT_PRIMARY_URL;
    private boolean pageLoadHadError = false;
    private boolean triedCacheFallback = false;
    private final ExecutorService networkExecutor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private WebView webView;
    private ProgressBar progressBar;
    private LinearLayout offlineContainer;
    private Button btnRetry;

    private ValueCallback<Uri[]> filePathCallback;
    private ActivityResultLauncher<Intent> fileChooserLauncher;
    private ActivityResultLauncher<String> requestPermissionLauncher;
    private PendingDownload pendingDownload;

    private static class PendingDownload {
        String url;
        String userAgent;
        String contentDisposition;
        String mimetype;

        PendingDownload(String url, String userAgent, String contentDisposition, String mimetype) {
            this.url = url;
            this.userAgent = userAgent;
            this.contentDisposition = contentDisposition;
            this.mimetype = mimetype;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        initViews();
        applyCachedConfig();
        setupFileChoosers();
        setupWebView();
        setupBackNavigation();
        refreshRemoteConfig();

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            loadAppUrl();
        }
    }

    private void initViews() {
        webView = findViewById(R.id.webview);
        progressBar = findViewById(R.id.progress_bar);
        offlineContainer = findViewById(R.id.offline_container);
        btnRetry = findViewById(R.id.btn_retry);

        btnRetry.setOnClickListener(v -> {
            pageLoadHadError = false;
            triedCacheFallback = false;
            webView.getSettings().setCacheMode(WebSettings.LOAD_DEFAULT);
            offlineContainer.setVisibility(View.GONE);
            webView.setVisibility(View.VISIBLE);
            currentCandidateIndex = 0;
            loadAppUrl();
        });
    }

    private void setupFileChoosers() {
        fileChooserLauncher = registerForActivityResult(
                new ActivityResultContracts.StartActivityForResult(),
                result -> {
                    if (filePathCallback != null) {
                        Uri[] results = null;
                        if (result.getResultCode() == RESULT_OK && result.getData() != null) {
                            if (result.getData().getClipData() != null) {
                                int count = result.getData().getClipData().getItemCount();
                                results = new Uri[count];
                                for (int i = 0; i < count; i++) {
                                    results[i] = result.getData().getClipData().getItemAt(i).getUri();
                                }
                            } else if (result.getData().getData() != null) {
                                results = new Uri[]{result.getData().getData()};
                            }
                        }
                        filePathCallback.onReceiveValue(results);
                        filePathCallback = null;
                    }
                }
        );

        requestPermissionLauncher = registerForActivityResult(
                new ActivityResultContracts.RequestPermission(),
                isGranted -> {
                    if (isGranted && pendingDownload != null) {
                        executeDownload(pendingDownload.url, pendingDownload.userAgent,
                                pendingDownload.contentDisposition, pendingDownload.mimetype);
                        pendingDownload = null;
                    } else if (!isGranted) {
                        Toast.makeText(this, "Storage permission is needed to save exam PDFs", Toast.LENGTH_LONG).show();
                    }
                }
        );
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void setupWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        // Append custom user agent identifier so web app recognizes native APK
        String defaultUA = settings.getUserAgentString();
        settings.setUserAgentString(defaultUA + " PastExamLibraryAndroid/1.0");

        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        // Samsung One UI & Android WebView scrolling optimizations
        webView.setOverScrollMode(View.OVER_SCROLL_IF_CONTENT_SCROLLS);
        webView.setVerticalScrollBarEnabled(true);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setScrollBarStyle(View.SCROLLBARS_INSIDE_OVERLAY);
        webView.setNestedScrollingEnabled(true);

        webView.setWebViewClient(new AppWebViewClient());
        webView.setWebChromeClient(new AppWebChromeClient());
        webView.setDownloadListener(new AppDownloadListener());
    }

    private void applyCachedConfig() {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
            String cached = prefs.getString(KEY_CONFIG_JSON, null);
            if (cached != null) {
                parseConfigJson(cached);
            }
        } catch (Exception ignored) {
        }
    }

    private void refreshRemoteConfig() {
        networkExecutor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(REMOTE_CONFIG_URL);
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(4000);
                conn.setUseCaches(false);
                conn.setRequestMethod("GET");
                if (conn.getResponseCode() == 200) {
                    StringBuilder sb = new StringBuilder();
                    try (BufferedReader reader = new BufferedReader(
                            new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = reader.readLine()) != null) {
                            sb.append(line);
                        }
                    }
                    String rawJson = sb.toString();
                    getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                            .edit()
                            .putString(KEY_CONFIG_JSON, rawJson)
                            .apply();
                    mainHandler.post(() -> {
                        String prevPrimary = candidateUrls.isEmpty() ? "" : candidateUrls.get(0);
                        parseConfigJson(rawJson);
                        if (currentCandidateIndex >= candidateUrls.size()) {
                            currentCandidateIndex = 0;
                        }
                        String newPrimary = candidateUrls.isEmpty() ? "" : candidateUrls.get(0);
                        if (!newPrimary.isEmpty() && (!newPrimary.equals(prevPrimary) || offlineContainer.getVisibility() == View.VISIBLE)) {
                            currentCandidateIndex = 0;
                            triedCacheFallback = false;
                            pageLoadHadError = false;
                            webView.getSettings().setCacheMode(WebSettings.LOAD_DEFAULT);
                            offlineContainer.setVisibility(View.GONE);
                            webView.setVisibility(View.VISIBLE);
                            loadAppUrl();
                        }
                    });
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    private void parseConfigJson(String rawJson) {
        try {
            JSONObject obj = new JSONObject(rawJson);
            String primary = obj.optString("primaryUrl", "").trim();
            JSONArray fallbacks = obj.optJSONArray("fallbackUrls");
            JSONArray hosts = obj.optJSONArray("allowedHosts");

            if (!primary.isEmpty()) {
                List<String> updatedUrls = new ArrayList<>();
                updatedUrls.add(primary);
                if (fallbacks != null) {
                    for (int i = 0; i < fallbacks.length(); i++) {
                        String u = fallbacks.optString(i, "").trim();
                        if (!u.isEmpty() && !updatedUrls.contains(u)) {
                            updatedUrls.add(u);
                        }
                    }
                }
                candidateUrls.clear();
                candidateUrls.addAll(updatedUrls);
            }

            if (hosts != null && hosts.length() > 0) {
                List<String> updatedHosts = new ArrayList<>();
                for (int i = 0; i < hosts.length(); i++) {
                    String h = hosts.optString(i, "").trim();
                    if (!h.isEmpty()) updatedHosts.add(h);
                }
                if (!updatedHosts.isEmpty()) {
                    allowedHosts.clear();
                    allowedHosts.addAll(updatedHosts);
                }
            }
        } catch (Exception ignored) {
        }
    }

    private void loadAppUrl() {
        if (currentCandidateIndex < 0 || currentCandidateIndex >= candidateUrls.size()) {
            currentCandidateIndex = 0;
        }
        currentAppUrl = candidateUrls.get(currentCandidateIndex);
        pageLoadHadError = false;
        webView.loadUrl(currentAppUrl);
    }

    private boolean urlsEquivalent(String a, String b) {
        if (a == null || b == null) return false;
        String normA = a.endsWith("/") ? a.substring(0, a.length() - 1) : a;
        String normB = b.endsWith("/") ? b.substring(0, b.length() - 1) : b;
        return normA.equalsIgnoreCase(normB);
    }

    private boolean isAllowedAppHost(String host) {
        if (host == null) return false;
        for (String allowed : allowedHosts) {
            if (host.equalsIgnoreCase(allowed) || host.contains(allowed)) {
                return true;
            }
        }
        return host.contains("jsdelivr.net") || host.contains("github");
    }

    private void tryNextFallbackOrShowOffline() {
        if (currentCandidateIndex + 1 < candidateUrls.size()) {
            currentCandidateIndex++;
            triedCacheFallback = false;
            webView.getSettings().setCacheMode(WebSettings.LOAD_DEFAULT);
            loadAppUrl();
        } else if (!triedCacheFallback && !candidateUrls.isEmpty()) {
            // Try loading previously cached PWA assets/pages when network fails or is too slow
            triedCacheFallback = true;
            currentCandidateIndex = 0;
            currentAppUrl = candidateUrls.get(0);
            pageLoadHadError = false;
            webView.getSettings().setCacheMode(WebSettings.LOAD_CACHE_ONLY);
            webView.loadUrl(currentAppUrl);
        } else {
            webView.getSettings().setCacheMode(WebSettings.LOAD_DEFAULT);
            webView.setVisibility(View.GONE);
            offlineContainer.setVisibility(View.VISIBLE);
            webView.loadUrl("about:blank");
        }
    }

    private void setupBackNavigation() {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (offlineContainer.getVisibility() != View.VISIBLE && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                }
            }
        });
    }

    private class AppWebViewClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            return handleUri(uri);
        }

        @Override
        @SuppressWarnings("deprecation")
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            return handleUri(Uri.parse(url));
        }

        private boolean handleUri(Uri uri) {
            String scheme = uri.getScheme();
            String host = uri.getHost();

            if (scheme == null) return false;

            // Handle deep link protocols: Telegram, WhatsApp, phone, email, market
            if (scheme.equals("tg") || scheme.equals("whatsapp") || scheme.equals("tel") ||
                scheme.equals("mailto") || scheme.equals("sms") || scheme.equals("market")) {
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                    startActivity(intent);
                    return true;
                } catch (ActivityNotFoundException e) {
                    Toast.makeText(MainActivity.this, "No app available to open this link", Toast.LENGTH_SHORT).show();
                    return true;
                }
            }

            // Open external domains (e.g. Telegram channel t.me/...) in external browser/app
            if (host != null && !isAllowedAppHost(host)) {
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                    startActivity(intent);
                    return true;
                } catch (Exception ignored) {}
            }

            // If it's a direct PDF link, trigger download
            String path = uri.getPath();
            if (path != null && path.toLowerCase().endsWith(".pdf")) {
                executeDownload(uri.toString(), webView.getSettings().getUserAgentString(), null, "application/pdf");
                return true;
            }

            return false;
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if ("about:blank".equals(url)) return;
            pageLoadHadError = false;
            progressBar.setVisibility(View.VISIBLE);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            progressBar.setVisibility(View.GONE);
            webView.getSettings().setCacheMode(WebSettings.LOAD_DEFAULT);
            if ("about:blank".equals(url) || pageLoadHadError) {
                return;
            }
            triedCacheFallback = false;
            offlineContainer.setVisibility(View.GONE);
            webView.setVisibility(View.VISIBLE);
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) {
                String reqUrl = request.getUrl() != null ? request.getUrl().toString() : "";
                if ("about:blank".equals(reqUrl)) return;
                pageLoadHadError = true;
                progressBar.setVisibility(View.GONE);
                tryNextFallbackOrShowOffline();
            }
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
            if (request.isForMainFrame() && errorResponse.getStatusCode() >= 402) {
                String reqUrl = request.getUrl() != null ? request.getUrl().toString() : "";
                if (urlsEquivalent(reqUrl, currentAppUrl) || errorResponse.getStatusCode() == 402 || errorResponse.getStatusCode() >= 500) {
                    pageLoadHadError = true;
                    progressBar.setVisibility(View.GONE);
                    tryNextFallbackOrShowOffline();
                }
            }
        }
    }

    private class AppWebChromeClient extends WebChromeClient {
        @Override
        public void onProgressChanged(WebView view, int newProgress) {
            if (newProgress < 100) {
                progressBar.setVisibility(View.VISIBLE);
                progressBar.setProgress(newProgress);
            } else {
                progressBar.setVisibility(View.GONE);
            }
        }

        @Override
        public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback,
                                         FileChooserParams fileChooserParams) {
            if (MainActivity.this.filePathCallback != null) {
                MainActivity.this.filePathCallback.onReceiveValue(null);
            }
            MainActivity.this.filePathCallback = filePathCallback;

            Intent intent = fileChooserParams.createIntent();
            try {
                fileChooserLauncher.launch(intent);
            } catch (ActivityNotFoundException e) {
                MainActivity.this.filePathCallback = null;
                Toast.makeText(MainActivity.this, "Cannot open file chooser", Toast.LENGTH_SHORT).show();
                return false;
            }
            return true;
        }
    }

    private class AppDownloadListener implements DownloadListener {
        @Override
        public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
            // Check storage permission on Android 9 or lower
            if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P) {
                if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                        != PackageManager.PERMISSION_GRANTED) {
                    pendingDownload = new PendingDownload(url, userAgent, contentDisposition, mimetype);
                    requestPermissionLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE);
                    return;
                }
            }
            executeDownload(url, userAgent, contentDisposition, mimetype);
        }
    }

    private void executeDownload(String url, String userAgent, String contentDisposition, String mimetype) {
        try {
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));

            String fileName = URLUtil.guessFileName(url, contentDisposition, mimetype);
            if (!fileName.toLowerCase().endsWith(".pdf") && (mimetype != null && mimetype.contains("pdf"))) {
                fileName += ".pdf";
            }

            request.setMimeType(mimetype != null ? mimetype : "application/pdf");

            // Cookies for authenticated sessions
            String cookies = CookieManager.getInstance().getCookie(url);
            request.addRequestHeader("cookie", cookies);
            request.addRequestHeader("User-Agent", userAgent);

            request.setDescription("Past Exam Library: " + fileName);
            request.setTitle(fileName);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);

            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm != null) {
                dm.enqueue(request);
                Toast.makeText(this, "Downloading " + fileName + " to Downloads", Toast.LENGTH_SHORT).show();
            }
        } catch (Exception e) {
            Toast.makeText(this, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onSaveInstanceState(@NonNull Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    @Override
    protected void onDestroy() {
        networkExecutor.shutdownNow();
        super.onDestroy();
    }
}

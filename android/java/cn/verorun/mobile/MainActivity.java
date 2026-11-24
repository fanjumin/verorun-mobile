package cn.verorun.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.view.KeyEvent;
import android.view.ViewGroup;
import android.webkit.ConsoleMessage;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * 移动端原生壳：一个 WebView 指向实例的 /m/（PWA）。
 *
 * 为什么是 WebView 而不是 TWA：
 *   TWA 需要 androidx.browser + 每个域名根放 /.well-known/assetlinks.json，
 *   多实例/多品牌时要为每个域名各维护一份；WebView 壳零外部依赖，
 *   包名/图标/名称/地址全部由构建参数注入，一套模板可出多个品牌的包。
 *
 * 壳只做四件事，业务全在 PWA 里（改前端不用重新发版）：
 *   1. 加载 HOME_URL，域内跳转留在壳内、外链交给系统浏览器；
 *   2. 实现 <input type="file"> 的选文件回调（上传产物/附件必需）；
 *   3. 授权麦克风（语音输入必需）；
 *   4. 加载失败/404 时给可重试的说明页，而不是一张白屏。
 *
 * HOME_URL / HOME_HOST 由 build.py 在编译前替换（见 BUILD_MARK）。
 */
public class MainActivity extends Activity {

    // BUILD_MARK: 构建时替换下面几行（值来自品牌包 brand.json）
    private static final String HOME_URL = "https://agent.example.com/m/";
    private static final String HOME_HOST = "agent.example.com";
    private static final String THEME_BG = "#101418";
    private static final String THEME_ON = "#FFFFFF";
    private static final String THEME_PRIMARY = "#2F6FEB";

    private static final int REQ_FILE = 1001;
    private static final int REQ_MIC = 1002;
    /** logcat 标签：现场排障 `adb logcat -s VeroRunShell` 直接看页面报错。 */
    private static final String TAG = "VeroRunShell";
    /**
     * WebView 远程调试（CDP）。**默认关闭**，仅构建时由品牌包
     * `"webview_debug": true` 打开（联调 / 自动化用）。
     * 生产包必须保持 false：开了等于允许 adb 注入任意 JS。
     */
    private static final String WEBVIEW_DEBUG = "false";

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);

        web = new WebView(this);
        // 远程调试只给联调包开（见 WEBVIEW_DEBUG），生产壳不开口子
        if ("true".equals(WEBVIEW_DEBUG)) {
            WebView.setWebContentsDebuggingEnabled(true);
            Log.w(TAG, "WebView debugging ENABLED (build flag webview_debug)");
        }
        // 深色底：WebView 首帧之前的空隙是 Activity 背景，两者必须同色，
        // 否则从启动画面切到页面会闪一下白
        int brandBg = Color.parseColor(THEME_BG);
        web.setBackgroundColor(brandBg);
        if (getWindow() != null) {
            getWindow().setStatusBarColor(brandBg);
            getWindow().setNavigationBarColor(brandBg);
        }
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        // 语音识别要能自动播放/采集，不要求用户手势
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        // 品牌页面都是深色底，禁止 WebView 再做「算法暗化」二次反转。
        // API 33+ 该开关已废弃（改由页面 color-scheme 决定），页面侧已声明，故此处
        // 只对 Android 10~12 生效，取不到就算了，不影响功能。
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                s.setForceDark(WebSettings.FORCE_DARK_OFF);
            } catch (Throwable ignored) {
                // 新版本已移除该开关：忽略
            }
        }

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                return handleUrl(r.getUrl());
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame()) {
                    Log.w(TAG, "main frame error: " + e.getErrorCode() + " " + e.getDescription()
                            + " url=" + r.getUrl());
                    showNotice(getString(R.string.notice_offline_title),
                            getString(R.string.notice_offline_detail));
                } else {
                    Log.w(TAG, "subresource error: " + e.getErrorCode() + " " + r.getUrl());
                }
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                Log.i(TAG, "page finished: " + url);
            }

            @Override
            public void onReceivedHttpError(WebView v, WebResourceRequest r,
                                            WebResourceResponse resp) {
                if (r.isForMainFrame() && resp != null && resp.getStatusCode() == 404) {
                    showNotice(getString(R.string.notice_missing_title),
                            getString(R.string.notice_missing_detail));
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            // 页面的 console 转发到 logcat：现场出问题时 adb logcat 就能定位，
            // 不用连电脑做远程调试。只打 warn/error，避免刷屏。
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                if (!"true".equals(WEBVIEW_DEBUG)) {
                    return false;         // 生产包不接管，避免日志里留下页面内容
                }
                String line = "console." + m.messageLevel() + ": " + m.message()
                        + " @" + m.sourceId() + ":" + m.lineNumber();
                if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    Log.e(TAG, line);
                } else {
                    Log.w(TAG, line);
                }
                return true;              // 已处理，不再走默认输出
            }

            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb,
                                             FileChooserParams params) {
                if (fileCallback != null) {
                    fileCallback.onReceiveValue(null);
                }
                fileCallback = cb;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(
                            Intent.createChooser(pick, "选择文件"), REQ_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }

            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        boolean wantsAudio = false;
                        for (String res : request.getResources()) {
                            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                                wantsAudio = true;
                            }
                        }
                        if (!wantsAudio) {
                            request.deny();
                            return;
                        }
                        if (Build.VERSION.SDK_INT >= 23
                                && checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                                != PackageManager.PERMISSION_GRANTED) {
                            requestPermissions(
                                    new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
                            request.deny();
                            return;
                        }
                        request.grant(request.getResources());
                    }
                });
            }
        });

        // 产物下载：交给系统浏览器（壳内下载没有进度条也没有通知）
        web.setDownloadListener(new android.webkit.DownloadListener() {
            @Override
            public void onDownloadStart(String url, String ua, String cd,
                                        String mime, long len) {
                openExternal(Uri.parse(url));
            }
        });

        // 麦克风权限**不**在这里申请：本页可能只是「未部署 / 连不上」提示，
        // 一上来就弹录音授权既不合理也不可信。改为 WebView 真正要录音时
        // 才申请（见 onPermissionRequest）。

        setContentView(web, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (state != null) {
            web.restoreState(state);
        } else {
            web.loadUrl(HOME_URL);
        }
    }

    /** 域内留在壳里，跨域交给系统浏览器（避免把外部登录页困在无地址栏的壳里）。 */
    private boolean handleUrl(Uri u) {
        String host = u.getHost();
        if (host != null && (host.equals(HOME_HOST) || host.endsWith("." + HOME_HOST))) {
            return false;
        }
        openExternal(u);
        return true;
    }

    private void openExternal(Uri u) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, u));
        } catch (Exception ignored) {
            // 没有浏览器可接管时留在原页，不崩
        }
    }

    /** 失败页：说明 + 重试按钮（用 data URL 渲染，不依赖网络）。 */
    private void showNotice(String title, String detail) {
        // 必须声明 color-scheme：本页是深色底，若不声明，WebView 会当成
        // 「浅色页面」做算法暗化，把米白文字反转成暗灰 —— 实测在 Android 12
        // 浅色系统下整页文字几乎不可读。声明 dark 即告诉 WebView 不要反转。
        String html = "<!doctype html>"
                + "<meta name=viewport content='width=device-width,initial-scale=1'>"
                + "<meta name=color-scheme content='dark'>"
                + "<style>body{font-family:-apple-system,system-ui,sans-serif;margin:0;padding:48px 24px;"
                + "color:" + THEME_ON + ";background:" + THEME_BG + ";text-align:center}"
                + "h1{font-size:18px;margin:0 0 12px}p{font-size:14px;line-height:1.6;"
                + "opacity:.72;margin:0 0 28px}"
                + "button{font:inherit;font-size:15px;padding:11px 26px;border:0;border-radius:999px;"
                + "background:" + THEME_PRIMARY + ";color:" + THEME_ON + "}</style>"
                + "<h1>" + title + "</h1><p>" + detail + "</p>"
                + "<button onclick=\"location.href='" + HOME_URL + "'\">"
                + getString(R.string.notice_retry) + "</button>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req == REQ_FILE) {
            if (fileCallback != null) {
                Uri[] out = null;
                if (res == RESULT_OK && data != null) {
                    if (data.getClipData() != null) {
                        int n = data.getClipData().getItemCount();
                        out = new Uri[n];
                        for (int i = 0; i < n; i++) {
                            out[i] = data.getClipData().getItemAt(i).getUri();
                        }
                    } else if (data.getData() != null) {
                        out = new Uri[]{data.getData()};
                    }
                }
                fileCallback.onReceiveValue(out);
                fileCallback = null;
            }
            return;
        }
        super.onActivityResult(req, res, data);
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] grants) {
        super.onRequestPermissionsResult(req, perms, grants);
        // 授权变化后让页面自己重试即可（PWA 会在按钮点击时再次 getUserMedia）
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (web != null) {
            web.saveState(out);
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && web != null && web.canGoBack()) {
            web.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }
}

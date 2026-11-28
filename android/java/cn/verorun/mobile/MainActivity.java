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
    /**
     * ASR 资源内置开关（brand.json 的 asr.builtin，由 build.py 注入）。
     * "true" 时拦截 HOME_HOST 的 /m/asr/<file>，assets 里有同名文件就地返回
     * （断网可用、首次零下载）；未命中返回 null 放行走网络（内核下发，天然回落）。
     */
    private static final String ASR_BUILTIN = "false";

    private static final int REQ_FILE = 1001;
    /** WebView 采集类运行时权限（RECORD_AUDIO / CAMERA）共用一个请求码。 */
    private static final int REQ_MEDIA = 1002;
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
    /** WebView 挂起的采集权限请求：系统授权框的结果回来后回填 grant/deny。 */
    private PermissionRequest pendingMedia;
    /** 防止「永久拒绝 → 自动跳设置」在返回后循环触发。 */
    private boolean settingsJumped;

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
        // 壳环境标记（只读、无 IPC 面）：页面据此知道「混合内容已在壳层放行」，
        // 配对扫码可以选择局域网 http 基址 —— 普通浏览器看不到这个标记，行为不变。
        s.setUserAgentString(s.getUserAgentString() + " VeroRunShell/1.0");
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        // 语音识别要能自动播放/采集，不要求用户手势
        s.setMediaPlaybackRequiresUserGesture(false);
        // 壳首屏是 https（中转域名），但配对码里的直连地址是局域网
        // http://192.168.x.x:8081 —— 与 Manifest 的 usesCleartextTraffic=true
        // 同一设计意图。NEVER_ALLOW 会把配对请求静默拦掉（扫了码也连不上）。
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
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

            /**
             * ASR 资源内置（方案 mobile-asr-builtin-plan-20261124 §A）：
             * fetch/XHR 与文档请求一视同仁地在发往网络之前经过这里。
             * 只拦截 HOME_HOST 域下的 /m/asr/<单段文件名>，按名字精确匹配
             * assets/asr/ 里的内置文件；模型文件名自带版本号，内核换新模型后
             * 拦截不命中自动回落网络下载——内置是保底，网络是更新。
             */
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v,
                                                              WebResourceRequest r) {
                if (!"true".equals(ASR_BUILTIN)) {
                    return null;
                }
                Uri u = r.getUrl();
                if (u == null || !HOME_HOST.equals(u.getHost())) {
                    return null;
                }
                java.util.List<String> seg = u.getPathSegments();  // /m/asr/<file>
                if (seg.size() != 3 || !"m".equals(seg.get(0)) || !"asr".equals(seg.get(1))) {
                    return null;
                }
                String name = seg.get(2);
                // 只放行单段普通文件名：拒绝路径穿越与隐藏文件
                if (name == null || name.isEmpty()
                        || name.contains("/") || name.contains("\\")
                        || name.startsWith(".")) {
                    return null;
                }
                try {
                    java.io.InputStream in = getAssets().open("asr/" + name);
                    String mime = name.endsWith(".js") ? "application/javascript"
                            : name.endsWith(".gz") ? "application/gzip"
                            : "application/octet-stream";
                    WebResourceResponse resp = new WebResourceResponse(mime, null, in);
                    // 平台 API 签名就是 Map<String,String>（不是 List）
                    java.util.Map<String, String> headers = new java.util.HashMap<>();
                    headers.put("Cache-Control", "public, max-age=604800");
                    resp.setResponseHeaders(headers);
                    Log.i(TAG, "asr builtin hit: " + name);
                    return resp;                       // 命中：assets 直供，不碰网络
                } catch (Exception e) {
                    return null;                       // 未命中：放行走网络（天然回落）
                }
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame()) {
                    Log.w(TAG, "main frame error: " + e.getErrorCode() + " " + e.getDescription()
                            + " url=" + r.getUrl());
                    // 细节只进 logcat；界面只给「正在连接」，并自动重连。
                    showConnectingPage();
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
                    Log.w(TAG, "main frame 404: " + r.getUrl());
                    showMissingPage();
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
                        // 语音输入要音频采集，扫码配对要相机采集——两种都放行，
                        // 其余（地理位置等）一律拒绝。
                        java.util.List<String> missing = new java.util.ArrayList<>();
                        for (String res : request.getResources()) {
                            boolean wanted;
                            String perm;
                            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                                wanted = true;
                                perm = Manifest.permission.RECORD_AUDIO;
                            } else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) {
                                wanted = true;
                                perm = Manifest.permission.CAMERA;
                            } else {
                                continue;
                            }
                            if (Build.VERSION.SDK_INT >= 23
                                    && checkSelfPermission(perm)
                                            != PackageManager.PERMISSION_GRANTED
                                    && !missing.contains(perm)) {
                                missing.add(perm);
                            }
                        }
                        if (missing.isEmpty()) {
                            request.grant(request.getResources());
                            return;
                        }
                        // 缺哪个运行时权限就申请哪个（可能音频+相机一起缺）。
                        // 关键：**不能先 deny()**。deny 会让本次 getUserMedia 立即
                        // 失败（页面报「摄像头未授权」），而且如果用户曾勾过
                        // 「不再询问」，requestPermissions 会瞬间返回拒绝、
                        // 弹都不弹——用户就永远卡在未授权提示上。
                        // 正确做法：把请求挂起，等系统授权结果回来再回填
                        // grant/deny（见 onRequestPermissionsResult）。
                        pendingMedia = request;
                        if (Build.VERSION.SDK_INT >= 23) {
                            requestPermissions(
                                    missing.toArray(new String[0]), REQ_MEDIA);
                        } else {
                            request.deny();
                        }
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

    /**
     * 连接中页：桌面端没起来时的唯一界面。
     *
     * 2026-11-25 用户裁决：**不允许**把错误界面暴露给用户，尤其是带
     * 端口号、「404」、「未部署」这类字的页面 —— 用户看不懂，也做不了什么。
     *
     * 桌面端冷启动要 30 秒到数分钟（PG 恢复 + 插件加载），这个窗口里
     * 打开 App 是常态。所以这里先静默自动重连（4 秒一次，最多 6 次），
     * 连上了用户直接就进界面、根本不知道刚才失败过；6 次仍不行才换成人话说明
     * + 重试按钮。整页没有任何错误码、异常原文或技术名词。
     */
    private void showConnectingPage() {
        String html = buildNoticeHtml(
                getString(R.string.notice_connecting_title),
                getString(R.string.notice_connecting_detail),
                getString(R.string.notice_still_offline),
                getString(R.string.notice_retry),
                6);
        web.loadDataWithBaseURL(HOME_URL, html, "text/html", "utf-8", null);
    }

    /** 页面本身没有发布（404）：等也没用，直接给说明 + 重试。 */
    private void showMissingPage() {
        String html = buildNoticeHtml(
                getString(R.string.notice_missing_title),
                getString(R.string.notice_missing_detail),
                null,
                getString(R.string.notice_retry),
                0);
        web.loadDataWithBaseURL(HOME_URL, html, "text/html", "utf-8", null);
    }

    /**
     * @param slowDetail 非空时：自动重连若干次仍失败，改用这句更可操作的说明
     * @param autoTries  自动重连次数，0 = 不自动重连（404 这种等也没用）
     */
    private String buildNoticeHtml(String title, String detail, String slowDetail,
                                   String retryLabel, int autoTries) {
        // 必须声明 color-scheme：本页是深色底，若不声明，WebView 会当成
        // 「浅色页面」做算法暗化，把米白文字反转成暗灰 —— 实测在 Android 12
        // 浅色系统下整页文字几乎不可读。声明 dark 即告诉 WebView 不要反转。
        StringBuilder sb = new StringBuilder();
        sb.append("<!doctype html>")
          .append("<meta name=viewport content='width=device-width,initial-scale=1'>")
          .append("<meta name=color-scheme content='dark'>")
          .append("<style>body{font-family:-apple-system,system-ui,sans-serif;margin:0;padding:48px 24px;")
          .append("color:").append(THEME_ON).append(";background:").append(THEME_BG).append(";text-align:center}")
          .append("h1{font-size:18px;font-weight:600;margin:0 0 12px}")
          .append("p{font-size:14px;line-height:1.7;opacity:.72;margin:0 0 28px}")
          .append(".dot{width:26px;height:26px;margin:0 auto 22px;border-radius:50%;")
          .append("border:2px solid rgba(255,255,255,.18);border-top-color:").append(THEME_PRIMARY)
          .append(";animation:s .9s linear infinite}")
          .append("@keyframes s{to{transform:rotate(360deg)}}")
          .append("button{display:none;font:inherit;font-size:15px;padding:11px 26px;border:0;")
          .append("border-radius:999px;background:").append(THEME_PRIMARY).append(";color:")
          .append(THEME_ON).append("}</style>")
          .append("<div class=dot></div>")
          .append("<h1 id=t>").append(esc(title)).append("</h1>")
          .append("<p id=d>").append(esc(detail)).append("</p>")
          .append("<button id=b onclick=\"location.replace('").append(esc(HOME_URL))
          .append("')\">").append(esc(retryLabel)).append("</button>");

        if (autoTries > 0) {
            // 自动重连：连上就整页替换，用户看不到这页；超时才把说明和按钮亮出来
            sb.append("<script>(function(){var n=0,max=").append(autoTries).append(";")
              .append("var slow=").append(jsStr(slowDetail == null ? "" : slowDetail)).append(";")
              .append("function go(){n++;if(n>max){if(slow){document.getElementById('d').textContent=slow;}")
              .append("document.getElementById('b').style.display='inline-block';return;}")
              .append("setTimeout(function(){location.replace(").append(jsStr(HOME_URL)).append(");},4000);}")
              .append("go();})();</script>");
        } else {
            sb.append("<script>document.getElementById('b').style.display='inline-block';</script>");
        }
        return sb.toString();
    }

    /** HTML 文本转义：文案来自品牌包，仍按不可信处理。 */
    private static String esc(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                .replace("\"", "&quot;").replace("'", "&#39;");
    }

    /** JS 单引号字符串字面量：只用于 URL 与短文案。 */
    private static String jsStr(String s) {
        if (s == null) return "''";
        return "'" + s.replace("\\", "\\\\").replace("'", "\\'")
                .replace("\n", " ").replace("\r", " ") + "'";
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
        if (req != REQ_MEDIA) return;
        PermissionRequest pending = pendingMedia;
        pendingMedia = null;
        if (pending == null) return;

        boolean allGranted = true;
        boolean permanentlyDenied = false;
        for (int i = 0; i < perms.length; i++) {
            boolean granted = grants != null && i < grants.length
                    && grants[i] == PackageManager.PERMISSION_GRANTED;
            if (granted) continue;
            allGranted = false;
            // 「不再询问」的判定：拒绝且 shouldShowRequestPermissionRationale
            // 为 false（授权框已不会再次出现）——此时只能引导去系统设置。
            if (Build.VERSION.SDK_INT >= 23
                    && !shouldShowRequestPermissionRationale(perms[i])) {
                permanentlyDenied = true;
            }
        }

        if (allGranted) {
            pending.grant(pending.getResources());
            return;
        }
        pending.deny();
        // 永久拒绝（例如旧版测试时勾过「不再询问」，覆盖安装会保留）：
        // 自动跳到本应用系统设置页，用户打开相机/麦克风开关后回来重试即可。
        // settingsJumped 防止用户在设置页反复开关时循环弹跳。
        if (permanentlyDenied && !settingsJumped) {
            settingsJumped = true;
            try {
                startActivity(new Intent(
                        android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.fromParts("package", getPackageName(), null)));
            } catch (Exception ignored) {
                // 个别 ROM 不支持该 action，保持静默
            }
        }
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

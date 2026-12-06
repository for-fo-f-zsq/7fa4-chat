package com.forfof.chat7fa4

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.util.Log
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.content.ContextCompat

/**
 * WebView 配置与导航守卫（docs/android-design.md §6/§7）：
 *  - 只加载本机 core HTTP origin；
 *  - 站外链接交给系统浏览器，禁止 file:// / content:// / javascript: 顶层导航；
 *  - mixed content 禁止（core 是 http，但页面不应引用 https 之外的混合资源）；
 *  - 支持 <input type=file>（走 FileGateway 的 chooser 回调）。
 */
object WebViewHost {
    private const val TAG = "7FA4"

    fun isLocalOrigin(url: String?, port: Int): Boolean {
        if (url == null) return false
        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return false
        val scheme = uri.scheme ?: return false
        if (scheme != "http" && scheme != "https") return false
        val host = uri.host ?: return false
        return (host == "127.0.0.1" || host == "localhost" || host == "::1") &&
            (port <= 0 || uri.port == port || uri.port <= 0)
    }

    @SuppressLint("SetJavaScriptEnabled")
    fun configure(
        webView: WebView,
        port: Int,
        onExternal: (String) -> Unit,
        onFileChooser: ((Boolean, android.webkit.ValueCallback<Array<Uri>>) -> Unit)? = null,
    ) {
        val settings: WebSettings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.allowFileAccessFromFileURLs = false
        settings.allowUniversalAccessFromFileURLs = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.mediaPlaybackRequiresUserGesture = false
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.setSupportMultipleWindows(false)
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.userAgentString = settings.userAgentString + " 7FA4ChatAndroid/${BuildConfig.VERSION_NAME}"
        webView.isVerticalScrollBarEnabled = false
        webView.isHorizontalScrollBarEnabled = false
        webView.overScrollMode = WebView.OVER_SCROLL_NEVER
        webView.setBackgroundColor(android.graphics.Color.WHITE)
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                // 子框架放行：工具宿主页（tool-window.html）用 iframe 加载工具 origin（另一个 127.0.0.1 端口），
                // 只对顶层导航做「站外打开」拦截，否则工具 iframe 会被当成外链丢给浏览器。
                if (!request.isForMainFrame) return false
                val url = request.url.toString()
                return if (isLocalOrigin(url, port)) {
                    false
                } else {
                    openExternal(url, onExternal)
                    true
                }
            }

            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                return if (isLocalOrigin(url, port)) {
                    false
                } else {
                    openExternal(url, onExternal)
                    true
                }
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                Log.i(TAG, "WebView load: $url")
            }

            override fun onPageFinished(view: WebView, url: String?) {
                Log.i(TAG, "WebView finished: $url")
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(msg: android.webkit.ConsoleMessage): Boolean {
                Log.d(TAG, "[web] ${msg.message()} (${msg.sourceId()}:${msg.lineNumber()})")
                return true
            }

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: android.webkit.ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams,
            ): Boolean {
                val handler = onFileChooser ?: return false
                val multiple = fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                handler(multiple, filePathCallback)
                return true
            }
        }
    }

    /** 统一站外打开策略：http/https/mailto 才允许，file/content 拒绝。 */
    fun openExternal(url: String, onExternal: (String) -> Unit): Boolean {
        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return false
        return when (uri.scheme?.lowercase()) {
            "http", "https", "mailto" -> {
                try {
                    onExternal(url)
                    true
                } catch (t: Throwable) {
                    Log.w(TAG, "open external failed: ${t.message}")
                    false
                }
            }
            else -> {
                Log.w(TAG, "blocked external scheme: ${uri.scheme} url=$url")
                false
            }
        }
    }

    fun launchBrowser(context: Context, url: String) {
        try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ContextCompat.startActivity(context, intent, null)
        } catch (e: ActivityNotFoundException) {
            Log.w(TAG, "no activity for $url")
        }
    }
}

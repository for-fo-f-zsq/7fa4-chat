package com.forfof.chat7fa4

import android.graphics.Color
import android.os.Bundle
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 工具页（第二 WebView）：每个工具单实例、由 [ToolWindowManager] 按 toolId 复用
 * （docs/android-design.md §5.2/§6）。工具页同样通过 127.0.0.1 加载 core 的工具 HTTP
 * origin，RPC/SSE 走 core，不经 JS bridge。
 */
class ToolActivity : ComponentActivity(), ShellHost {

    companion object {
        const val EXTRA_PAYLOAD = "payload"
        private const val TAG = "7FA4"
        private const val TOP_BAR_DP = 48
        private const val KEY_TOOL_ID = "toolId"
    }

    private lateinit var root: FrameLayout
    private lateinit var titleView: TextView
    private var webView: WebView? = null
    private var toolId: String = ""

    @Volatile
    private var focused: Boolean = false

    @Volatile
    private var dirty: Boolean = false

    private lateinit var fileGateway: FileGateway
    private lateinit var shareGateway: ShareGateway
    private lateinit var clipboardGateway: ClipboardGateway
    private lateinit var cameraGateway: CameraGateway
    private lateinit var updateInstaller: UpdateInstaller

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).isAppearanceLightStatusBars = false

        val payload = intent.optPayload()
        toolId = savedInstanceState?.getString(KEY_TOOL_ID)
            ?: payload?.optString("id", "")?.also { existing ->
                if (existing.isNotEmpty()) intent.putExtra(KEY_TOOL_ID, existing)
            }
            ?: ""
        if (toolId.isNotEmpty()) ToolWindowManager.register(toolId, this)

        fileGateway = FileGateway(this)
        shareGateway = ShareGateway(this)
        clipboardGateway = ClipboardGateway(this)
        cameraGateway = CameraGateway(this)
        updateInstaller = UpdateInstaller(this)

        root = FrameLayout(this).apply { setBackgroundColor(Color.WHITE) }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        column.addView(buildTopBar())
        root.addView(column)
        setContentView(root)
        InsetsGateway.installOn(root)

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() = dispatchBack()
            },
        )

        if (savedInstanceState == null) {
            Thread {
                val port = try {
                    NativeEngine.ensureStarted(this)
                } catch (t: Throwable) {
                    Log.e(TAG, "nativeStart failed", t)
                    0
                }
                runOnUiThread {
                    if (!isFinishing) {
                        if (port > 0) showTool(payload) else showError("内核启动失败（端口 0）")
                    }
                }
            }.start()
        } else if (NativeEngine.port > 0) {
            showTool(payload)
        } else {
            showError("内核尚未启动")
        }
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        intent.optPayload()?.let { payload ->
            payload.optString("id", "").takeIf { it.isNotEmpty() && it != toolId }?.let { newId ->
                if (toolId.isNotEmpty()) ToolWindowManager.unregister(toolId, this)
                toolId = newId
                intent.putExtra(KEY_TOOL_ID, newId)
                ToolWindowManager.register(toolId, this)
            }
            webView?.let { showTool(payload) }
        }
    }

    private fun buildTopBar(): View {
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#FFF6F7F9"))
            setPadding(dp(12), dp(4), dp(8), dp(4))
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(TOP_BAR_DP))
        }
        titleView = TextView(this).apply {
            text = ""
            textSize = 16f
            setTextColor(Color.parseColor("#FF111111"))
            maxLines = 1
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT).apply { weight = 1f }
        }
        val close = Button(this).apply {
            text = "关闭"
            isAllCaps = false
            setOnClickListener { dispatchBack() }
        }
        bar.addView(titleView)
        bar.addView(close)
        return bar
    }

    private fun showTool(payload: JSONObject?) {
        val p = payload ?: JSONObject()
        // 工具宿主页（tool-window.html）与主页面同源（同一个 127.0.0.1 端口），
        // 它会用 iframe 加载工具 origin 的页面并给工具发 tool:init（v1 桥）。
        // 直接加载工具 URL 会缺少宿主桥，窗口里只会看到一个裸页面。
        val port = NativeEngine.port
        if (port <= 0) {
            showError("内核尚未启动")
            return
        }
        val toolUrl = p.optString("url", "")
        if (toolUrl.isEmpty()) {
            showError("工具地址无效，请在工具管理里重新安装")
            return
        }
        val toolId = p.optString("id", "")
        titleView.text = p.optString("title", "").ifEmpty {
            p.optString("name", "").ifEmpty { "工具" }
        }
        if (p.has("dirty")) dirty = p.optBoolean("dirty", false)

        val query = buildString {
            append("?toolId=").append(encode(toolId))
            append("&name=").append(encode(p.optString("name", "")))
            append("&url=").append(encode(toolUrl))
            p.optString("version", "").takeIf { it.isNotEmpty() }?.let { append("&version=").append(encode(it)) }
            p.optJSONObject("event")?.let { append("&event=").append(encode(it.toString())) }
            p.optString("action", "").takeIf { it.isNotEmpty() }?.let { append("&action=").append(encode(it)) }
            append("&platform=android")
        }
        val wv = webView ?: WebView(this).also { w ->
            webView = w
            WebViewHost.configure(
                w,
                port,
                onExternal = { url -> WebViewHost.launchBrowser(this, url) },
                onFileChooser = { _, cb -> cb.onReceiveValue(null) },
            )
            root.addView(
                w,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                ).apply { topMargin = dp(TOP_BAR_DP) },
            )
        }
        wv.loadUrl("http://127.0.0.1:$port/tool-window.html$query")
    }

    private fun showError(message: String) {
        titleView.text = message
        Log.w(TAG, "tool window error: $message")
    }

    /** 返回键：先让页面处理（工具可弹「未保存」确认）；页面不处理则直接关闭。 */
    private fun dispatchBack() {
        val wv = webView
        if (wv == null) {
            finish()
            return
        }
        wv.evaluateJavascript(JsEvents.toolCloseRequest()) { result ->
            if (result != "true") finish()
        }
    }

    // ---------------------------------------------------------------- ToolWindowManager 入口

    fun applyInit(init: JSONObject?) {
        runOnUiThread {
            init ?: return@runOnUiThread
            init.optString("title", "").takeIf { it.isNotEmpty() }?.let { titleView.text = it }
            if (init.has("dirty")) dirty = init.optBoolean("dirty", false)
        }
    }

    fun setToolTitle(title: String) {
        runOnUiThread { titleView.text = title }
    }

    fun setToolDirty(value: Boolean) {
        dirty = value
    }

    fun deliverEvent(event: JSONObject) {
        runOnUiThread {
            webView?.evaluateJavascript(JsEvents.toolEvent(event.toString()), null)
        }
    }

    fun bringToFrontCompat() {
        runOnUiThread {
            try {
                startActivity(
                    android.content.Intent(this, ToolActivity::class.java)
                        .addFlags(android.content.Intent.FLAG_ACTIVITY_REORDER_TO_FRONT),
                )
            } catch (t: Throwable) {
                Log.w(TAG, "bringToFront failed: ${t.message}")
            }
        }
    }

    // ---------------------------------------------------------------- 生命周期

    override fun onResume() {
        super.onResume()
        Bridge.host = this
        focused = true
        webView?.onResume()
    }

    override fun onPause() {
        focused = false
        webView?.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        if (Bridge.host === this) Bridge.host = null
        if (!isChangingConfigurations) ToolWindowManager.unregister(toolId, this)
        webView?.apply {
            loadUrl("about:blank")
            destroy()
        }
        webView = null
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        focused = hasFocus
    }

    // ---------------------------------------------------------------- ShellHost（工具页只有文件/相机/窗口语义）

    override val shellActivity: android.app.Activity get() = this

    override fun pickFiles(payload: JSONObject, image: Boolean): JSONObject {
        return when (val result = fileGateway.pick(payload, image)) {
            null -> JSONObject().put("canceled", true)
            is org.json.JSONArray -> JSONObject().put("files", result)
            else -> result as JSONObject
        }
    }

    override fun saveDocument(payload: JSONObject): JSONObject {
        val b64 = PayloadUtil.base64Of(payload)
            ?: throw BridgeException("invalid_args", "缺少 base64 数据")
        val bytes = PayloadUtil.decodeBase64(b64)
        val name = PayloadUtil.suggestedName(payload)
        return fileGateway.saveBytes(name, PayloadUtil.mimeOf(payload, name), bytes)
    }

    override fun downloadUrl(payload: JSONObject): JSONObject {
        if (payload.optString("url", "").isEmpty()) throw BridgeException("invalid_args", "download-url 缺少 url")
        return fileGateway.downloadUrl(payload)
    }

    override fun shareImage(payload: JSONObject): JSONObject = shareGateway.shareImage(payload)

    override fun clipboardWriteText(payload: JSONObject): JSONObject = clipboardGateway.writeText(payload)

    override fun clipboardWriteImage(payload: JSONObject): JSONObject = clipboardGateway.writeImage(payload)

    override fun openExternal(payload: JSONObject): JSONObject {
        val url = payload.optString("url", "")
        if (url.startsWith("http://") || url.startsWith("https://")) {
            runOnUiThread { WebViewHost.launchBrowser(this, url) }
            return JSONObject().put("success", true)
        }
        throw BridgeException.unsupported("只允许 http/https 外链")
    }

    override fun notifyMessage(payload: JSONObject): JSONObject {
        val inner = payload.optJSONObject("payload") ?: payload
        return Notifier.postMessage(this, inner)
    }

    override fun launchCamera(payload: JSONObject): JSONObject? = cameraGateway.capture(payload)

    override fun cancelCamera(): JSONObject {
        cameraGateway.cancel()
        return JSONObject().put("success", true)
    }

    override fun windowState(): JSONObject {
        val metrics = resources.displayMetrics
        val wv = webView
        val width = if (wv != null && wv.width > 0) wv.width else metrics.widthPixels
        val height = if (wv != null && wv.height > 0) wv.height else metrics.heightPixels
        return InsetsGateway.applyTo(
            JSONObject()
                .put("visible", !isFinishing && !isDestroyed)
                .put("focused", focused)
                .put("minimized", false)
                .put("width", (width / metrics.density + 0.5f).toInt())
                .put("height", (height / metrics.density + 0.5f).toInt())
                .put("density", metrics.density.toDouble())
                .put("platform", "android")
                .put("title", titleView.text.toString())
                .put("dirty", dirty),
        )
    }

    override fun windowMinimize(): JSONObject {
        runOnUiThread { moveTaskToBack(true) }
        return JSONObject().put("success", true)
    }

    override fun windowMaximize(): JSONObject = JSONObject().put("maximized", false)

    override fun windowClose(): JSONObject {
        runOnUiThread { finish() }
        return JSONObject().put("success", true)
    }

    override fun isMaximized(): Boolean = false

    override fun badges(count: Int): JSONObject = BadgeGateway.setCount(this, count)

    override fun checkUpdate(): JSONObject = updateInstaller.check()

    override fun downloadUpdate(url: String): JSONObject = updateInstaller.download(url)

    override fun installUpdate(path: String): JSONObject = updateInstaller.install(path)

    override fun updateStatus(): JSONObject = updateInstaller.status()

    override fun appInfo(): JSONObject = JSONObject()
        .put("version", BuildConfig.VERSION_NAME)
        .put("versionCode", BuildConfig.VERSION_CODE)
        .put("platform", "android")
        .put("osVersion", android.os.Build.VERSION.RELEASE)
        .put("locale", java.util.Locale.getDefault().toString().replace('_', '-'))
        .put("appOrigin", NativeEngine.origin() ?: "")
        .put("toolOrigin", NativeEngine.toolOrigin() ?: "")
        .put("tool", toolId)

    override fun evalJsSync(js: String, timeoutMs: Long): String? {
        val wv = webView ?: return null
        val latch = CountDownLatch(1)
        var out: String? = null
        wv.post {
            try {
                wv.evaluateJavascript(js) { r ->
                    out = r
                    latch.countDown()
                }
            } catch (t: Throwable) {
                latch.countDown()
            }
        }
        latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        return out
    }

    override fun deliverToolEvent(event: JSONObject) {
        deliverEvent(event)
    }

    // ---------------------------------------------------------------- 工具

    private fun android.content.Intent.optPayload(): JSONObject? = try {
        getStringExtra(EXTRA_PAYLOAD)?.let { JSONObject(it) }
    } catch (t: Throwable) {
        null
    }

    private fun encode(value: String): String = try {
        java.net.URLEncoder.encode(value, "UTF-8")
    } catch (t: Throwable) {
        value
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density + 0.5f).toInt()
}

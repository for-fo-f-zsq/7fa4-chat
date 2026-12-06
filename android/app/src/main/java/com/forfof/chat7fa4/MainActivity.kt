package com.forfof.chat7fa4

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.widget.FrameLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.forfof.chat7fa4.logic.BridgeArgs
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 主界面：edge-to-edge WebView 加载 `http://127.0.0.1:<port>/`（docs/android-design.md §6）。
 * RPC 走 core 的 HTTP/SSE，不经 JS bridge；本类只实现壳能力（ShellHost）与窗口/返回键语义。
 */
class MainActivity : ComponentActivity(), ShellHost {

    companion object {
        const val EXTRA_CHAT_TYPE = "chatType"
        const val EXTRA_TARGET_ID = "targetId"
        private const val TAG = "7FA4"
    }

    private lateinit var root: FrameLayout
    private lateinit var fileGateway: FileGateway
    private lateinit var shareGateway: ShareGateway
    private lateinit var clipboardGateway: ClipboardGateway
    private lateinit var cameraGateway: CameraGateway
    private lateinit var updateInstaller: UpdateInstaller

    private var webView: android.webkit.WebView? = null
    private var loading: ProgressBar? = null
    private var errorText: TextView? = null

    @Volatile
    private var loadedPort: Int = 0

    @Volatile
    private var focused: Boolean = false

    @Volatile
    private var customTabsChooserCallback: ValueCallback<Array<Uri>>? = null

    private lateinit var chooserLauncher: ActivityResultLauncher<Intent>

    private var backInFlight = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        root = FrameLayout(this).apply { setBackgroundColor(Color.WHITE) }
        loading = ProgressBar(this).apply {
            layoutParams = FrameLayout.LayoutParams(dp(36), dp(36), Gravity.CENTER)
        }
        errorText = TextView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER,
            ).apply { marginStart = dp(24); marginEnd = dp(24) }
            textSize = 14f
            setTextColor(Color.DKGRAY)
            visibility = View.GONE
        }
        root.addView(errorText)
        root.addView(loading)
        setContentView(root)
        InsetsGateway.installOn(root)

        fileGateway = FileGateway(this)
        shareGateway = ShareGateway(this)
        clipboardGateway = ClipboardGateway(this)
        cameraGateway = CameraGateway(this)
        updateInstaller = UpdateInstaller(this)

        chooserLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
            val cb = customTabsChooserCallback
            customTabsChooserCallback = null
            if (cb == null) return@registerForActivityResult
            if (res.resultCode != Activity.RESULT_OK) {
                cb.onReceiveValue(null)
                return@registerForActivityResult
            }
            val uris = ArrayList<Uri>()
            res.data?.clipData?.let { clip ->
                for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri)
            }
            res.data?.data?.let { uris.add(it) }
            cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
        }

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() = dispatchBack()
            },
        )

        if (savedInstanceState == null) SyncService.start(this)
        startEngine()
        handleIntent(intent)
    }

    // ---------------------------------------------------------------- 引擎/WebView

    private fun startEngine() {
        if (NativeEngine.port > 0) {
            loadApp(NativeEngine.port)
            return
        }
        errorText?.visibility = View.GONE
        loading?.visibility = View.VISIBLE
        Thread {
            val port = try {
                NativeEngine.ensureStarted(this)
            } catch (t: Throwable) {
                Log.e(TAG, "nativeStart failed", t)
                0
            }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (port > 0) loadApp(port) else showError("内核启动失败（端口 0）。请查看 logcat 与 files/logs/crash.log，然后重试。")
            }
        }.start()
    }

    private fun loadApp(port: Int) {
        if (loadedPort == port && webView != null) return
        loadedPort = port
        val wv = webView ?: android.webkit.WebView(this).also { wv ->
            webView = wv
            WebViewHost.configure(
                wv,
                port,
                onExternal = { url -> WebViewHost.launchBrowser(this, url) },
                onFileChooser = { _, cb -> launchFileChooser(cb) },
            )
            root.addView(
                wv,
                0,
                FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
            )
        }
        loading?.visibility = View.GONE
        errorText?.visibility = View.GONE
        wv.loadUrl("http://127.0.0.1:$port/")
    }

    private fun showError(message: String) {
        loading?.visibility = View.GONE
        errorText?.apply {
            text = message + "\n\n点击屏幕重试"
            visibility = View.VISIBLE
            setOnClickListener { startEngine() }
        }
    }

    private fun launchFileChooser(cb: ValueCallback<Array<Uri>>) {
        customTabsChooserCallback = cb
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
        }
        try {
            chooserLauncher.launch(intent)
        } catch (t: Throwable) {
            customTabsChooserCallback = null
            cb.onReceiveValue(null)
        }
    }

    // ---------------------------------------------------------------- 生命周期

    override fun onResume() {
        super.onResume()
        Bridge.host = this
        Bridge.mainHost = this
        focused = true
        webView?.onResume()
        evaluate(JsEvents.lifecycle("resumed"))
        if (NativeEngine.port > 0) loadApp(NativeEngine.port) else if (webView == null) startEngine()
    }

    override fun onPause() {
        focused = false
        webView?.onPause()
        evaluate(JsEvents.lifecycle("paused"))
        super.onPause()
    }

    override fun onDestroy() {
        if (Bridge.host === this) Bridge.host = null
        if (Bridge.mainHost === this) Bridge.mainHost = null
        webView?.apply {
            loadUrl("about:blank")
            destroy()
        }
        webView = null
        cameraGateway.cancel()
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        focused = hasFocus
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        val i = intent ?: return
        val chatType = i.getStringExtra(EXTRA_CHAT_TYPE) ?: return
        if (chatType.isEmpty() && i.getStringExtra(EXTRA_TARGET_ID).isNullOrEmpty()) return
        val targetId = i.getStringExtra(EXTRA_TARGET_ID) ?: ""
        evaluate(JsEvents.notifClick(chatType, targetId))
        Thread {
            NativeBridge.rpc(
                "__notif-click",
                JSONObject().put("chatType", chatType).put("targetId", targetId),
            )
        }.start()
    }

    private var lastBackAt = 0L

    private fun dispatchBack() {
        val wv = webView
        if (wv == null) {
            finish()
            return
        }
        if (backInFlight) return
        backInFlight = true
        wv.evaluateJavascript(JsEvents.back()) { result ->
            backInFlight = false
            if (result != "true") {
                val now = System.currentTimeMillis()
                if (now - lastBackAt < 2000) {
                    finish()
                } else {
                    lastBackAt = now
                    // 聊天应用：返回链交给页面；页面不处理时退到后台保留同步进程
                    moveTaskToBack(true)
                }
            }
        }
    }

    // ---------------------------------------------------------------- ShellHost

    override val shellActivity: Activity get() = this

    override fun pickFiles(payload: JSONObject, image: Boolean): JSONObject {
        val result = fileGateway.pick(payload, image)
        return when (result) {
            null -> JSONObject().put("canceled", true)
            is org.json.JSONArray -> JSONObject().put("files", result) // 多选：交给 Rust 展开
            else -> result as JSONObject
        }
    }

    override fun saveDocument(payload: JSONObject): JSONObject {
        val b64 = PayloadUtil.base64Of(payload) ?: throw BridgeException.unsupported(
            "Android 端保存需要前端提供 base64 数据（export-markdown-png 请先转 PNG）",
        )
        val bytes = PayloadUtil.decodeBase64(b64)
        val name = PayloadUtil.suggestedName(payload)
        return fileGateway.saveBytes(name, PayloadUtil.mimeOf(payload, name), bytes)
    }

    override fun downloadUrl(payload: JSONObject): JSONObject = fileGateway.downloadUrl(payload)

    override fun shareImage(payload: JSONObject): JSONObject = shareGateway.shareImage(payload)

    override fun clipboardWriteText(payload: JSONObject): JSONObject = clipboardGateway.writeText(payload)

    override fun clipboardWriteImage(payload: JSONObject): JSONObject = clipboardGateway.writeImage(payload)

    override fun openExternal(payload: JSONObject): JSONObject {
        val url = payload.optString("url", "")
        if (url.isEmpty()) throw BridgeException("invalid_args", "open-external 缺少 url")
        val uri = Uri.parse(url)
        val scheme = uri.scheme?.lowercase() ?: ""
        if (scheme != "http" && scheme != "https" && scheme != "mailto") {
            throw BridgeException.unsupported("只允许 http/https/mailto 外链")
        }
        runOnUiThread {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (t: Throwable) {
                Log.w(TAG, "open-external failed: ${t.message}")
            }
        }
        return JSONObject().put("success", true)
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
        val wv = webView
        val metrics = resources.displayMetrics
        val width = if (wv != null && wv.width > 0) wv.width else metrics.widthPixels
        val height = if (wv != null && wv.height > 0) wv.height else metrics.heightPixels
        val density = metrics.density
        val state = JSONObject()
            .put("visible", !isFinishing && !isDestroyed)
            .put("focused", focused)
            .put("minimized", isFinishing || isDestroyed)
            .put("width", (width / density + 0.5f).toInt())
            .put("height", (height / density + 0.5f).toInt())
            .put("density", density.toDouble())
            .put("platform", "android")
        return InsetsGateway.applyTo(state)
    }

    override fun windowMinimize(): JSONObject {
        runOnUiThread { moveTaskToBack(true) }
        return JSONObject().put("success", true)
    }

    override fun windowMaximize(): JSONObject {
        // Android 窗口由系统管理，无最大化语义；返回稳定状态避免前端分支报错。
        return JSONObject().put("maximized", false)
    }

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

    override fun appInfo(): JSONObject {
        val lang = java.util.Locale.getDefault()
        return JSONObject()
            .put("version", BuildConfig.VERSION_NAME)
            .put("versionCode", BuildConfig.VERSION_CODE)
            .put("platform", "android")
            .put("osVersion", Build.VERSION.RELEASE)
            .put("sdkInt", Build.VERSION.SDK_INT)
            .put("locale", lang.toString().replace('_', '-'))
            .put("dataDir", filesDir.absolutePath)
            .put("appOrigin", NativeEngine.origin() ?: "")
            .put("toolOrigin", NativeEngine.toolOrigin() ?: "")
            .put("debug", BuildConfig.DEBUG)
    }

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
                Log.w(TAG, "evalJsSync failed: ${t.message}")
                latch.countDown()
            }
        }
        latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        return out
    }

    override fun deliverToolEvent(event: JSONObject) {
        evaluate(JsEvents.toolEvent(event.toString()))
    }

    // ---------------------------------------------------------------- 工具

    private fun evaluate(js: String) {
        val wv = webView ?: return
        wv.post {
            try {
                wv.evaluateJavascript(js, null)
            } catch (t: Throwable) {
                Log.w(TAG, "evaluate failed: ${t.message}")
            }
        }
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density + 0.5f).toInt()
}

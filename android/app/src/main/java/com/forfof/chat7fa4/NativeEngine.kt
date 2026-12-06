package com.forfof.chat7fa4

import android.content.Context
import android.content.res.AssetManager
import android.util.Log
import java.io.File
import java.io.FileOutputStream

/**
 * 原生库加载、dist 资源解压、端口管理（进程内单例）。
 *
 * 启动顺序（docs/android-design.md §7）：
 *   SyncService/MainActivity 后台线程 → ensureStarted()
 *     → System.loadLibrary("chat7fa4_core")
 *     → AssetDist.ensure()（assets/dist → filesDir/dist，首次 ~29MB）
 *     → NativeBridge.nativeStart(filesDir, filesDir/dist)
 *     → 返回端口 → WebView loadUrl("http://127.0.0.1:<port>/")
 */
object NativeEngine {
    private const val TAG = "7FA4"
    private val lock = Any()
    private var libraryLoaded = false

    @Volatile
    var port: Int = 0
        private set

    /** core 的 tool 端口（同一进程内 app/tool 两个 listener；以 nativeRpc 的 __origins 为准）。 */
    @Volatile
    var toolPort: Int = 0
        private set

    /**
     * 启动（幂等、线程安全）。返回 app 端口；<=0 表示失败。
     * 允许在主线程调用但会阻塞 1–3s，调用方应放后台线程。
     */
    fun ensureStarted(context: Context): Int {
        synchronized(lock) {
            if (port > 0) return port
            val app = context.applicationContext
            if (!libraryLoaded) {
                System.loadLibrary("chat7fa4_core")
                libraryLoaded = true
            }
            val base = app.filesDir
            // 与桌面一致的布局：data_dir = filesDir/7fa4（data.db、local-port 等），
            // dist 单独解压到 filesDir/dist（docs/android-design.md §7）。
            val dataDir = File(base, "7fa4").apply { mkdirs() }
            val dist = File(base, "dist")
            val started = System.nanoTime()
            AssetDist.ensure(app.assets, dist)
            val p = NativeBridge.nativeStart(dataDir.absolutePath, dist.absolutePath)
            port = if (p > 0) p else 0
            toolPort = readToolPort(dataDir)
            Log.i(TAG, "nativeStart port=$port toolPort=$toolPort (${(System.nanoTime() - started) / 1_000_000}ms)")
            return port
        }
    }

    /** 优雅退出：停 core、清端口（SyncService onDestroy / 停止按钮）。 */
    fun shutdown() {
        synchronized(lock) {
            if (port <= 0) return
            try {
                NativeBridge.nativeShutdown()
            } catch (t: Throwable) {
                Log.w(TAG, "nativeShutdown failed: ${t.message}")
            }
            port = 0
            toolPort = 0
        }
    }

    fun origin(): String? = if (port > 0) "http://127.0.0.1:$port" else null

    fun toolOrigin(): String? = if (toolPort > 0) "http://127.0.0.1:$toolPort" else null

    /** core 在 data_dir 下写 local-port / local-port-tools（docs/android-design.md §3）。 */
    private fun readToolPort(base: File): Int {
        val f = File(base, "local-port-tools")
        return try {
            if (f.isFile) f.readText().trim().toIntOrNull() ?: 0 else 0
        } catch (_: Throwable) {
            0
        }
    }
}

/**
 * assets/dist → filesDir/dist。前端产物由 android/scripts/build.mjs 拷贝进 assets/dist。
 * 用版本戳避免每次冷启动都解压 29MB；版本变化时整体替换。
 */
object AssetDist {
    private const val TAG = "7FA4"
    private const val STAMP = ".asset-stamp"

    fun ensure(assets: AssetManager, dest: File): Boolean {
        val stamp = File(dest, STAMP)
        val want = buildStamp(assets)
        val index = File(dest, "index.html")
        if (index.isFile && stamp.isFile && runCatching { stamp.readText() }.getOrNull() == want) {
            return true
        }
        val tmp = File(dest.absolutePath + ".tmp")
        tmp.deleteRecursively()
        tmp.mkdirs()
        val ok = try {
            copyAssetDir(assets, "dist", tmp)
            tmp.isDirectory
        } catch (t: Throwable) {
            Log.e(TAG, "extract assets/dist failed: ${t.message}")
            false
        }
        if (!ok) {
            tmp.deleteRecursively()
            return false
        }
        File(tmp, STAMP).writeText(want)
        dest.deleteRecursively()
        val moved = tmp.renameTo(dest)
        if (!moved) {
            // rename 失败（少见）时退化为直接拷贝到目标
            dest.mkdirs()
            tmp.copyRecursively(dest, overwrite = true)
            tmp.deleteRecursively()
        }
        Log.i(TAG, "assets/dist extracted -> ${dest.absolutePath} (stamp=$want)")
        return File(dest, "index.html").isFile
    }

    /**
     * 版本戳 = 版本号 + 前端入口内容指纹。
     *
     * 只按 VERSION_NAME/VERSION_CODE 做戳时，同一版本号反复构建（debug 自测最常见）会一直复用
     * 旧的 files/dist，导致「新包已装、界面还是旧前端」。
     *
     * 只取 index.html 也不够：tool-window.html / site-notice.html 是独立入口，只改工具窗时
     * index.html 的哈希不变，旧工具窗入口就会一直留在手机上（表现为「修了但问题不变」）。
     * 所以把全部入口 HTML 一起做指纹——入口变了，它引用的哈希 bundle 名也就变了。
     */
    private val STAMP_ENTRIES = arrayOf("dist/index.html", "dist/tool-window.html", "dist/site-notice.html")

    private fun buildStamp(assets: AssetManager): String {
        val version = BuildConfig.VERSION_NAME + ":" + BuildConfig.VERSION_CODE
        val fingerprint = runCatching {
            val digest = java.security.MessageDigest.getInstance("SHA-256")
            for (entry in STAMP_ENTRIES) {
                val input = runCatching { assets.open(entry) }.getOrNull() ?: continue
                input.use { stream ->
                    val buffer = ByteArray(8192)
                    while (true) {
                        val n = stream.read(buffer)
                        if (n <= 0) break
                        digest.update(buffer, 0, n)
                    }
                }
                digest.update(byteArrayOf(0))
            }
            digest.digest().take(8).joinToString("") { "%02x".format(it) }
        }.getOrNull()
        return if (fingerprint.isNullOrEmpty()) version else "$version:$fingerprint"
    }

    private fun copyAssetDir(assets: AssetManager, dirPath: String, dest: File) {
        val children = assets.list(dirPath)
        if (children == null || children.isEmpty()) {
            // 文件：直接复制；空目录 assets.open 会抛 FileNotFoundException，按目录处理
            try {
                assets.open(dirPath).use { input ->
                    dest.parentFile?.mkdirs()
                    FileOutputStream(dest).use { out -> input.copyTo(out) }
                }
            } catch (_: java.io.FileNotFoundException) {
                dest.mkdirs()
            }
            return
        }
        dest.mkdirs()
        for (name in children) {
            copyAssetDir(assets, "$dirPath/$name", File(dest, name))
        }
    }
}

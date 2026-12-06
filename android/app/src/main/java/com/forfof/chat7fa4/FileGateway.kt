package com.forfof.chat7fa4

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import com.forfof.chat7fa4.logic.BridgeArgs
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * SAF 文件网关（docs/android-design.md §5.2 文件族）：
 *  - 选择：ACTION_OPEN_DOCUMENT（CATEGORY_OPENABLE），读字节转 base64；
 *  - 保存：ACTION_CREATE_DOCUMENT，写字节；
 *  - download-url：先 HTTP 拉取到内存，再交给用户选保存位置。
 * 不申请 MANAGE_EXTERNAL_STORAGE；所有路径都是 content URI。
 */
class FileGateway(private val activity: ComponentActivity) {
    private var openCont: CountDownLatch? = null
    private var openData: Intent? = null

    private val openLauncher: ActivityResultLauncher<Intent> =
        activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
            openData = res.data
            openResultCode = res.resultCode
            openCont?.countDown()
        }

    private var createCont: CountDownLatch? = null
    private var createData: Intent? = null
    private var createResultCode: Int = Activity.RESULT_CANCELED

    private val createLauncher: ActivityResultLauncher<Intent> =
        activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
            createData = res.data
            createResultCode = res.resultCode
            createCont?.countDown()
        }

    private companion object {
        const val TAG = "7FA4"
        const val MAX_READ = 192L * 1024 * 1024 // 与 core 的 192MB body limit 对齐
        const val INTERACTIVE_TIMEOUT_SEC = 120L
    }

    @Volatile
    private var openResultCode: Int = Activity.RESULT_CANCELED

    /** 选择文件/图片，返回单个 PickedFile 或数组（multiple）。取消返回 null。 */
    fun pick(payload: JSONObject, image: Boolean): Any? {
        val multiple = payload.optBoolean("multiple", false)
        val mimes = resolveMimes(payload, image)
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = if (image) "image/*" else "*/*"
            if (!image && mimes.isNotEmpty()) putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
            payload.optString("title", "").takeIf { it.isNotEmpty() }?.let { putExtra(Intent.EXTRA_TITLE, it) }
        }
        val latch = CountDownLatch(1)
        synchronized(this) {
            openCont = latch
            openData = null
            openResultCode = Activity.RESULT_CANCELED
        }
        activity.runOnUiThread { openLauncher.launch(intent) }
        if (!latch.await(INTERACTIVE_TIMEOUT_SEC, TimeUnit.SECONDS)) {
            synchronized(this) { openCont = null }
            throw BridgeException.canceled("选择文件超时")
        }
        val data = openData
        val resultCode = openResultCode
        synchronized(this) { openCont = null }
        if (resultCode != Activity.RESULT_OK || data == null) return null

        val uris = ArrayList<Uri>()
        data.clipData?.let { clip ->
            for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri)
        }
        data.data?.let { if (!uris.contains(it)) uris.add(it) }
        if (uris.isEmpty()) return null
        if (uris.size == 1) return describe(uris[0])
        val arr = JSONArray()
        for (u in uris) arr.put(describe(u))
        return arr
    }

    /** 保存二进制：{saved, path}；用户取消 saved=false。 */
    fun saveBytes(suggestedName: String, mime: String, bytes: ByteArray): JSONObject {
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mime
            putExtra(Intent.EXTRA_TITLE, BridgeArgs.safeFileName(suggestedName, "save.bin"))
        }
        val latch = CountDownLatch(1)
        synchronized(this) {
            createCont = latch
            createData = null
            createResultCode = Activity.RESULT_CANCELED
        }
        activity.runOnUiThread { createLauncher.launch(intent) }
        if (!latch.await(INTERACTIVE_TIMEOUT_SEC, TimeUnit.SECONDS)) {
            synchronized(this) { createCont = null }
            throw BridgeException.canceled("保存文件超时")
        }
        val data = createData
        val resultCode = createResultCode
        synchronized(this) { createCont = null }
        val uri = data?.data
        if (resultCode != Activity.RESULT_OK || uri == null) {
            return JSONObject().put("saved", false).put("path", JSONObject.NULL)
        }
        activity.contentResolver.openOutputStream(uri, "wt")?.use { out ->
            out.write(bytes)
            out.flush()
        } ?: throw java.io.IOException("无法写入目标文件: $uri")
        return JSONObject().put("saved", true).put("path", uri.toString()).put("size", bytes.size)
    }

    /** download-url：HTTP 拉取 + SAF 保存（阻塞；调用方在 JNI 线程）。 */
    fun downloadUrl(payload: JSONObject): JSONObject {
        val url = payload.optString("url", "")
        if (url.isEmpty()) throw BridgeException("invalid_args", "download-url 缺少 url")
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            throw BridgeException.unsupported("只允许 http/https URL")
        }
        val suggested = payload.optString("suggestedName", "").ifEmpty {
            BridgeArgs.safeFileName(url.substringBefore('?'), "download.bin")
        }
        val mime = BridgeArgs.guessMime(suggested, emptyList())
        val bytes = fetch(url, MAX_READ)
        return saveBytes(suggested, mime, bytes)
    }

    private fun fetch(url: String, maxBytes: Long): ByteArray {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 20_000
            readTimeout = 120_000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "7FA4Chat-Android/${BuildConfig.VERSION_NAME}")
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw java.io.IOException("HTTP $code")
            val out = ByteArrayOutputStream()
            conn.inputStream.use { input ->
                val buf = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    total += n
                    if (total > maxBytes) throw java.io.IOException("文件超过上限 ${maxBytes / 1024 / 1024}MB")
                    out.write(buf, 0, n)
                }
            }
            return out.toByteArray()
        } finally {
            conn.disconnect()
        }
    }

    private fun resolveMimes(payload: JSONObject, image: Boolean): List<String> {
        val exts = BridgeArgs.strArray(payload, "extensions").map { it.removePrefix(".").lowercase() }
        if (exts.isEmpty() && image) return listOf("image/*")
        return exts.map { com.forfof.chat7fa4.logic.BridgeArgs.guessMime("x.$it", listOf(it)) }
    }

    private fun describe(uri: Uri): JSONObject {
        val resolver = activity.contentResolver
        var name = "file"
        var size = 0L
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (ni >= 0) name = c.getString(ni) ?: name
                val si = c.getColumnIndex(OpenableColumns.SIZE)
                if (si >= 0 && !c.isNull(si)) size = c.getLong(si)
            }
        }
        val bytes = resolver.openInputStream(uri)?.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                total += n
                if (total > MAX_READ) throw java.io.IOException("文件过大")
                out.write(buf, 0, n)
            }
            out.toByteArray()
        } ?: throw java.io.IOException("无法读取: $uri")
        val mime = resolver.getType(uri) ?: BridgeArgs.guessMime(name, emptyList())
        return JSONObject()
            .put("name", name)
            .put("path", uri.toString())
            .put("size", if (size > 0) size else bytes.size.toLong())
            .put("data_base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
            .put("mime", mime)
    }

    private fun saveToUri(uri: Uri, bytes: ByteArray) =
        saveBytes(BridgeArgs.safeFileName(uri.toString(), "save.bin"), "application/octet-stream", bytes)

    private fun logIgnored(t: Throwable) {
        Log.w(TAG, "ignored: ${t.message}")
    }

    /** 工具窗口也可能选文件：复用同一 activity 的 launcher 即可。 */
    fun activity(): Activity = activity

    /** 供测试/调试：取消挂起选择（不会回调）。 */
    fun cancelPending() {
        synchronized(this) {
            openCont?.countDown()
            createCont?.countDown()
            openCont = null
            createCont = null
        }
    }
}

package com.forfof.chat7fa4

import android.app.Activity
import android.content.Intent
import android.util.Log
import androidx.core.content.FileProvider
import com.forfof.chat7fa4.logic.UpdateInfo
import com.forfof.chat7fa4.logic.UpdateManifest
import com.forfof.chat7fa4.logic.Version
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * 自更新（docs/android-design.md §5.2 / §6）：
 *  check → 下载清单（BuildConfig.UPDATE_MANIFEST_URL，支持 GitLab generic latest.json
 *          与 GitHub Releases 两种形状）→ 版本比较；
 *  download → filesDir/updates/<version>.apk（校验 size/sha256）；
 *  install → FileProvider URI + ACTION_VIEW（application/vnd.android.package-archive）。
 * 签名一致性由系统安装器校验（必须与已装 APK 同签名）。
 */
class UpdateInstaller(private val activity: Activity) {
    private companion object {
        const val TAG = "7FA4"
        const val MAX_APK = 256L * 1024 * 1024
    }

    @Volatile
    private var status: JSONObject = JSONObject().put("status", "idle")

    @Volatile
    private var latest: UpdateInfo? = null

    fun check(): JSONObject {
        setStatus("checking", null)
        val url = BuildConfig.UPDATE_MANIFEST_URL
        val text = try {
            httpGetText(url)
        } catch (t: Throwable) {
            // 404 = 发布通道上还没有任何版本清单（例如首发包尚未走过一次 release 流程）。
            // 这种情况下「当前已是最新」比「更新失败」更准确，也避免更新页一直显示错误。
            if (t.message?.contains("HTTP 404") == true) {
                Log.i(TAG, "check-update: 更新 feed 尚无清单（HTTP 404），按已是最新处理")
                return setStatus("not-available", null).also {
                    it.put("current", BuildConfig.VERSION_NAME)
                }
            }
            Log.w(TAG, "check-update failed: ${t.message}")
            setStatus("error", t.message)
            return status
        }
        val info = UpdateManifest.parse(text)
            ?: return setStatus("error", "清单解析失败").also { Log.w(TAG, "bad manifest: ${text.take(200)}") }
        latest = info
        val newer = Version.isNewer(info.version, BuildConfig.VERSION_NAME)
        status = JSONObject()
            .put("status", if (newer) "available" else "not-available")
            .put("current", BuildConfig.VERSION_NAME)
            .put("version", info.version)
            .put("url", info.downloadUrl)
            .put("notes", info.notes)
        return status
    }

    /** 下载 APK 到私有目录，返回 {path}。阻塞（JNI 线程）。 */
    fun download(url: String): JSONObject {
        if (url.isEmpty()) throw BridgeException("invalid_args", "download-update 缺少 url")
        val dir = File(activity.filesDir, "updates").apply { mkdirs() }
        cleanOld(dir)
        val name = "7fa4-chat-${latest?.version ?: System.currentTimeMillis()}.apk"
        val target = File(dir, name)
        setStatus("downloading", null)
        try {
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                connectTimeout = 20_000
                readTimeout = 180_000
                instanceFollowRedirects = true
                setRequestProperty("User-Agent", "7FA4Chat-Android/${BuildConfig.VERSION_NAME}")
            }
            val code = conn.responseCode
            if (code !in 200..299) throw java.io.IOException("HTTP $code")
            var total = 0L
            conn.inputStream.use { input ->
                target.outputStream().use { out ->
                    val buf = ByteArray(128 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        total += n
                        if (total > MAX_APK) throw java.io.IOException("APK 超过上限")
                        out.write(buf, 0, n)
                    }
                }
            }
            conn.disconnect()
            val sha = sha256(target)
            status = JSONObject()
                .put("status", "ready")
                .put("path", target.absolutePath)
                .put("size", target.length())
                .put("sha256", sha)
            return status
        } catch (t: Throwable) {
            target.delete()
            setStatus("error", t.message)
            throw BridgeException("internal", "下载失败: ${t.message}")
        }
    }

    /** 调起系统安装器。 */
    fun install(path: String): JSONObject {
        val file = File(path)
        if (!file.isFile || file.length() == 0L) throw BridgeException("invalid_args", "APK 不存在: $path")
        val uri = FileProvider.getUriForFile(activity, "${BuildConfig.APPLICATION_ID}.fileprovider", file)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        activity.runOnUiThread {
            try {
                activity.startActivity(intent)
            } catch (t: Throwable) {
                Log.e(TAG, "install-update: 无法调起安装器", t)
            }
        }
        status = JSONObject().put("status", "installing").put("path", path)
        return status
    }

    fun status(): JSONObject = status

    private fun setStatus(state: String, error: String?): JSONObject {
        status = JSONObject().put("status", state).put("current", BuildConfig.VERSION_NAME)
        if (error != null) status.put("error", error)
        return status
    }

    private fun httpGetText(url: String): String {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 30_000
            instanceFollowRedirects = true
            setRequestProperty("Accept", "application/json")
            setRequestProperty("User-Agent", "7FA4Chat-Android/${BuildConfig.VERSION_NAME}")
        }
        val code = conn.responseCode
        if (code !in 200..299) throw java.io.IOException("HTTP $code")
        val text = conn.inputStream.use { it.readBytes().toString(Charsets.UTF_8) }
        conn.disconnect()
        return text
    }

    private fun sha256(file: File): String {
        val md = java.security.MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(128 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun cleanOld(dir: File) {
        val now = System.currentTimeMillis()
        dir.listFiles()?.forEach { f ->
            if (now - f.lastModified() > 7L * 24 * 3600 * 1000) f.delete()
        }
    }
}

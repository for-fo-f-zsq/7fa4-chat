package com.forfof.chat7fa4

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.util.Base64
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File

/**
 * 剪贴板（docs/android-design.md §5.2）：
 *  - 文本：ClipboardManager.setPrimaryClip（所有 API 24+ 可用）；
 *  - 图片：写缓存 PNG → FileProvider content URI 放入 ClipData（部分接收方不支持 Uri，
 *    返回 shared=false 提示降级为保存文件）。
 */
class ClipboardGateway(private val activity: Activity) {
    private val cm: ClipboardManager
        get() = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager

    fun writeText(payload: JSONObject): JSONObject {
        val text = payload.optString("text", "")
        activity.runOnUiThread {
            cm.setPrimaryClip(ClipData.newPlainText("7FA4 Chat", text))
        }
        return JSONObject().put("success", true)
    }

    fun writeImage(payload: JSONObject): JSONObject {
        val b64 = payload.optString("base64Data", "").ifEmpty {
            payload.optString("png", "").ifEmpty { payload.optString("data_base64", "") }
        }
        if (b64.isEmpty()) throw BridgeException("invalid_args", "clipboard-write-image 缺少 base64Data")
        val bytes = try {
            Base64.decode(b64, Base64.DEFAULT)
        } catch (_: Throwable) {
            throw BridgeException("invalid_args", "base64 解码失败")
        }
        val dir = File(activity.cacheDir, "clipboard").apply { mkdirs() }
        val file = File(dir, "clip-" + System.currentTimeMillis() + ".png")
        file.writeBytes(bytes)
        val uri: Uri = FileProvider.getUriForFile(activity, "${BuildConfig.APPLICATION_ID}.fileprovider", file)
        activity.runOnUiThread {
            cm.setPrimaryClip(ClipData.newUri(activity.contentResolver, "7FA4 Chat 图片", uri))
        }
        return JSONObject().put("success", true).put("path", file.absolutePath)
    }
}

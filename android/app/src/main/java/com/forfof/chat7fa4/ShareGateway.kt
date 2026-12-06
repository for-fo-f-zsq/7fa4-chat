package com.forfof.chat7fa4

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.util.Base64
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File

/** 分享图片（ACTION_SEND + FileProvider），docs/android-design.md §5.2。 */
class ShareGateway(private val activity: Activity) {

    fun shareImage(payload: JSONObject): JSONObject {
        val png = decodePng(payload) ?: throw BridgeException("invalid_args", "share-image 缺少图片数据")
        val name = payload.optString("filename", "").ifEmpty {
            "7fa4-share-" + System.currentTimeMillis() + ".png"
        }
        val dir = File(activity.cacheDir, "share").apply { mkdirs() }
        val file = File(dir, com.forfof.chat7fa4.logic.BridgeArgs.safeFileName(name, "share.png"))
        file.writeBytes(png)
        val uri: Uri = FileProvider.getUriForFile(activity, "${BuildConfig.APPLICATION_ID}.fileprovider", file)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "image/png"
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_TITLE, payload.optString("title", ""))
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        activity.runOnUiThread {
            activity.startActivity(Intent.createChooser(send, "分享图片").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
        return JSONObject().put("shared", true).put("path", file.absolutePath)
    }

    private fun decodePng(payload: JSONObject): ByteArray? {
        val b64 = payload.optString("png", "").ifEmpty {
            payload.optString("data_base64", "").ifEmpty { payload.optString("base64Data", "") }
        }
        if (b64.isEmpty()) return null
        return try {
            Base64.decode(b64, Base64.DEFAULT)
        } catch (_: Throwable) {
            null
        }
    }
}

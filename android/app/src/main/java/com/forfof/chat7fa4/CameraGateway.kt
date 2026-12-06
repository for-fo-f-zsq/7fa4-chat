package com.forfof.chat7fa4

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 相机（docs/android-design.md §5.2）：ACTION_IMAGE_CAPTURE + FileProvider 临时 URI，
 * 取消返回 null（Rust 侧 -> Ok(None)）。相机 App 不可用时抛 unsupported。
 */
class CameraGateway(private val activity: ComponentActivity) {
    private var pending: CountDownLatch? = null
    private var resultCode: Int = Activity.RESULT_CANCELED
    private var outputFile: File? = null

    private val launcher: ActivityResultLauncher<Intent> =
        activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
            resultCode = res.resultCode
            pending?.countDown()
        }

    fun capture(payload: JSONObject): JSONObject? {
        val dir = File(activity.cacheDir, "camera").apply { mkdirs() }
        val file = File(dir, "shot-" + System.currentTimeMillis() + ".jpg")
        outputFile = file
        val uri: Uri = FileProvider.getUriForFile(activity, "${BuildConfig.APPLICATION_ID}.fileprovider", file)
        val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
            putExtra(MediaStore.EXTRA_OUTPUT, uri)
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val latch = CountDownLatch(1)
        synchronized(this) {
            pending = latch
            resultCode = Activity.RESULT_CANCELED
        }
        activity.runOnUiThread {
            try {
                launcher.launch(intent)
            } catch (t: Throwable) {
                synchronized(this) { pending = null }
                pending = null
                latch.countDown()
            }
        }
        if (!latch.await(120, TimeUnit.SECONDS)) {
            synchronized(this) { pending = null }
            throw BridgeException.canceled("相机超时")
        }
        synchronized(this) { pending = null }
        if (resultCode != Activity.RESULT_OK) {
            file.delete()
            return null
        }
        if (!file.isFile || file.length() == 0L) {
            file.delete()
            return null
        }
        val bytes = file.readBytes()
        val out = JSONObject()
            .put("name", file.name)
            .put("path", uri.toString())
            .put("size", bytes.size.toLong())
            .put("data_base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
            .put("mime", "image/jpeg")
        file.delete()
        return out
    }

    fun cancel() {
        synchronized(this) {
            pending?.countDown()
            pending = null
        }
        outputFile?.delete()
        outputFile = null
    }
}

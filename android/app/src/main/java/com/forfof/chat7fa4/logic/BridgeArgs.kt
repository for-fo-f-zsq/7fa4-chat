package com.forfof.chat7fa4.logic

import org.json.JSONObject

/**
 * shellCall 参数解析（纯 JVM）：Kotlin 侧所有反射入口只依赖 JSON 字符串，
 * 不在解析层触碰 Android framework，便于单测。
 */
object BridgeArgs {
    fun parse(json: String?): JSONObject = try {
        JSONObject(json ?: "{}")
    } catch (_: Throwable) {
        JSONObject()
    }

    fun str(o: JSONObject, key: String, def: String = ""): String =
        o.optString(key, def).ifEmpty { def }

    fun bool(o: JSONObject, key: String, def: Boolean = false): Boolean = o.optBoolean(key, def)

    fun int(o: JSONObject, key: String, def: Int = 0): Int = o.optInt(key, def)

    fun long(o: JSONObject, key: String, def: Long = 0L): Long = o.optLong(key, def)

    /** 取出字符串数组（`extensions: ["png","jpg"]`）。 */
    fun strArray(o: JSONObject, key: String): List<String> {
        val arr = o.optJSONArray(key) ?: return emptyList()
        val out = ArrayList<String>(arr.length())
        for (i in 0 until arr.length()) {
            val s = arr.optString(i, "")
            if (s.isNotEmpty()) out.add(s)
        }
        return out
    }

    /** 去掉 Windows/Unix 路径里的目录部分，得到安全文件名。 */
    fun safeFileName(raw: String, fallback: String = "download"): String {
        val base = raw.replace('\\', '/').substringAfterLast('/').trim()
        val cleaned = base.replace(Regex("[\\u0000-\\u001f<>:\"|?*]"), "_")
        return if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") fallback else cleaned
    }

    /** MIME 猜测（extensions 优先，其次文件名后缀）。 */
    fun guessMime(name: String, extensions: List<String>): String {
        val lower = name.lowercase()
        val ext = when {
            extensions.isNotEmpty() -> extensions.first().removePrefix(".").lowercase()
            else -> lower.substringAfterLast('.', "")
        }
        return when (ext) {
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "gif" -> "image/gif"
            "webp" -> "image/webp"
            "pdf" -> "application/pdf"
            "json" -> "application/json"
            "md", "markdown" -> "text/markdown"
            "txt" -> "text/plain"
            "zip" -> "application/zip"
            "apk" -> "application/vnd.android.package-archive"
            else -> "application/octet-stream"
        }
    }
}

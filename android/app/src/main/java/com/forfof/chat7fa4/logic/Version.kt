package com.forfof.chat7fa4.logic

import org.json.JSONObject

/**
 * 版本比较（纯 JVM，单测覆盖）。
 *
 * 支持 `4.0.3`、`v4.0.3`、`4.0.3-beta.2`、`4.0` 等常见形式：
 *  - 前导 `v`/`V` 忽略；
 *  - 用 `.` 分段，逐段按数值比较（非数字段回退字符串比较）；
 *  - 预发布后缀（`-` 之后）视为低于同版本正式版（`4.0.3-beta < 4.0.3`）；
 *  - 段数不足时补 0（`4.0` == `4.0.0`）。
 */
object Version {
    fun compare(a: String, b: String): Int {
        val (ac, apre) = split(a)
        val (bc, bpre) = split(b)
        val n = maxOf(ac.size, bc.size)
        for (i in 0 until n) {
            val x = ac.getOrElse(i) { 0 }
            val y = bc.getOrElse(i) { 0 }
            if (x != y) return if (x < y) -1 else 1
        }
        return when {
            apre == null && bpre == null -> 0
            apre == null -> 1
            bpre == null -> -1
            else -> apre.compareTo(bpre).let { if (it == 0) 0 else if (it < 0) -1 else 1 }
        }
    }

    fun isNewer(candidate: String, current: String): Boolean = compare(candidate, current) > 0

    private fun split(raw: String): Pair<List<Long>, String?> {
        var s = raw.trim()
        if (s.startsWith("v") || s.startsWith("V")) s = s.substring(1)
        val dash = s.indexOf('-')
        val core = if (dash >= 0) s.substring(0, dash) else s
        val pre = if (dash >= 0) s.substring(dash + 1) else null
        val parts = core.split('.').map { p ->
            p.toLongOrNull() ?: p.takeWhile { it.isDigit() }.toLongOrNull() ?: 0L
        }
        return parts to pre
    }

    /** 从 GitHub Releases API 的 tag_name / name 里取版本号。 */
    fun fromTag(tag: String): String {
        var s = tag.trim()
        if (s.startsWith("v") || s.startsWith("V")) s = s.substring(1)
        val dash = s.indexOf('-')
        return if (dash > 0) s.substring(0, dash) else s
    }
}

/** update-status 源头（core 只透传，Android 侧维护）。 */
data class UpdateInfo(
    val version: String,
    val downloadUrl: String,
    val notes: String,
)

/**
 * 解析更新清单，兼容两种格式：
 *  1. GitHub Releases API `releases/latest`：`{tag_name, body, assets:[{name,browser_download_url}]}`；
 *  2. 自托管 latest.json（GitLab 886 等）：`{version, url, notes?/notesUrl?, sha256?, size?}`。
 */
object UpdateManifest {
    fun parse(json: String): UpdateInfo? = try {
        val o = JSONObject(json)
        parseGithub(o) ?: parseFlat(o)
    } catch (_: Throwable) {
        null
    }

    private fun parseGithub(o: JSONObject): UpdateInfo? {
        val tag = o.optString("tag_name", "")
        if (tag.isEmpty()) return null
        val version = Version.fromTag(tag)
        val assets = o.optJSONArray("assets")
        var url = ""
        if (assets != null) {
            for (i in 0 until assets.length()) {
                val a = assets.optJSONObject(i) ?: continue
                val name = a.optString("name", "")
                if (name.endsWith(".apk", ignoreCase = true)) {
                    url = a.optString("browser_download_url", "")
                    break
                }
            }
        }
        if (version.isEmpty() || url.isEmpty()) return null
        return UpdateInfo(version, url, o.optString("body", ""))
    }

    private fun parseFlat(o: JSONObject): UpdateInfo? {
        val version = o.optString("version", "").let {
            if (it.isEmpty()) Version.fromTag(o.optString("tag_name", "")) else Version.fromTag(it)
        }
        val url = o.optString("url", "").ifEmpty {
            o.optString("downloadUrl", "").ifEmpty {
                o.optString("apkUrl", "").ifEmpty { o.optString("browser_download_url", "") }
            }
        }
        if (version.isEmpty() || url.isEmpty()) return null
        val notes = o.optString("notes", "").ifEmpty {
            o.optString("notesUrl", "").ifEmpty { o.optString("body", "") }
        }
        return UpdateInfo(version, url, notes)
    }
}

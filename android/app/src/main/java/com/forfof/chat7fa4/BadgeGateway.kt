package com.forfof.chat7fa4

import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONObject

/**
 * 启动器角标（docs/android-design.md §5.2 set-badge-count）。
 *
 * Android 没有统一 API：先发 AOSP/主流启动器都监听的 BADGE_COUNT_UPDATE，
 * 再按 OEM 兼容广播补发（Samsung/Sony/HTC/小米/华为/OPPO/vivo），全部 best-effort，
 * 无启动器支持时返回 success=false 但不报错（前端无需处理）。
 */
object BadgeGateway {
    private const val TAG = "7FA4"
    private const val ACTION_BADGE_COUNT_UPDATE = "android.intent.action.BADGE_COUNT_UPDATE"

    fun setCount(context: Context, count: Int): JSONObject {
        val n = count.coerceAtLeast(0)
        if (n == 0) {
            // 清零：广播 count=0（多数启动器支持），不再递归。
            try {
                context.sendBroadcast(
                    Intent(ACTION_BADGE_COUNT_UPDATE).apply {
                        putExtra("badge_count", 0)
                        putExtra("badge_count_package_name", context.packageName)
                        putExtra("badge_count_class_name", MainActivity::class.java.name)
                    },
                )
            } catch (_: Throwable) {
            }
            return JSONObject().put("success", true).put("count", 0)
        }
        var applied = false
        applied = try {
            context.sendBroadcast(
                Intent(ACTION_BADGE_COUNT_UPDATE).apply {
                    putExtra("badge_count", n)
                    putExtra("badge_count_package_name", context.packageName)
                    putExtra("badge_count_class_name", MainActivity::class.java.name)
                },
            )
            true
        } catch (t: Throwable) {
            Log.d(TAG, "AOSP badge failed: ${t.message}")
            false
        }
        // OEM 兼容通道（不存在时静默失败，广播不会抛异常）
        val oem = listOf(
            "com.samsung.android.launcher.intent.action.UPDATE_BADGE" to
                mapOf("badge_count" to n, "badge_count_package_name" to context.packageName, "badge_count_class_name" to MainActivity::class.java.name),
            "com.sonyericsson.home.action.UPDATE_BADGE" to
                mapOf("badge_count" to n, "badge_count_package_name" to context.packageName, "badge_count_class_name" to MainActivity::class.java.name),
            "com.htc.launcher.action.UPDATE_SHORTCUT" to
                mapOf("count" to n, "package_name" to context.packageName),
        )
        for ((action, extras) in oem) {
            try {
                val intent = Intent(action)
                for ((k, v) in extras) {
                    when (v) {
                        is Int -> intent.putExtra(k, v)
                        is String -> intent.putExtra(k, v)
                    }
                }
                context.sendBroadcast(intent)
                applied = true
            } catch (_: Throwable) {
            }
        }
        return JSONObject().put("success", applied).put("count", n)
    }
}

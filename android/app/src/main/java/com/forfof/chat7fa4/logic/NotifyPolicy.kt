package com.forfof.chat7fa4.logic

import org.json.JSONObject

/**
 * 通知策略（纯 JVM）：把 core 传来的 notify payload 映射成渠道/重要性/标题/正文。
 *
 * payload 兼容桌面 `notify` 的两种形状：
 *  - `{title, body}`（系统通知）
 *  - `{sender, content, chatType, targetId, snippet}`（消息通知）
 */
data class NotifyDecision(
    val channelId: String,
    val importance: Int,
    val title: String,
    val body: String,
    /** true 表示静默（低优先级渠道，不响铃/不震动）。 */
    val silent: Boolean,
)

object NotifyPolicy {
    const val CHANNEL_MESSAGES = "messages"
    const val CHANNEL_SYNC = "sync"

    fun decide(payload: JSONObject): NotifyDecision {
        val sender = payload.optString("sender", "")
        val content = payload.optString("content", "")
        val title = payload.optString("title", "").ifEmpty { sender }
        val body = payload.optString("body", "").ifEmpty { content }
        val silent = payload.optBoolean("silent", false)
        return if (silent) {
            NotifyDecision(
                channelId = CHANNEL_SYNC,
                importance = 2, // IMPORTANCE_LOW
                title = title.ifEmpty { "7FA4 Chat" },
                body = body,
                silent = true,
            )
        } else {
            NotifyDecision(
                channelId = CHANNEL_MESSAGES,
                importance = 4, // IMPORTANCE_HIGH
                title = title.ifEmpty { "7FA4 Chat" },
                body = body.ifEmpty { "新消息" },
                silent = false,
            )
        }
    }

    /**
     * 通知点击回传给 core 的 payload：只保留路由字段，不带正文（正文可能敏感）。
     */
    fun clickPayload(payload: JSONObject): JSONObject {
        val out = JSONObject()
        out.put("chatType", payload.optString("chatType", ""))
        out.put("targetId", payload.optString("targetId", ""))
        return out
    }

    /** Windows 上 title 为空时用 sender；Android 渠道 id 只允许 [a-z0-9_]。 */
    fun sanitizeChannelId(id: String): String {
        val cleaned = id.lowercase().filter { it.isLetterOrDigit() || it == '_' }
        return if (cleaned.isEmpty()) CHANNEL_MESSAGES else cleaned
    }
}

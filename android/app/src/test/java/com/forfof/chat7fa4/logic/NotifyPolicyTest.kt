package com.forfof.chat7fa4.logic

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 纯 JVM 单测：通知渠道/标题/正文/敏感字段裁剪（不依赖 Android framework）。 */
class NotifyPolicyTest {

    @Test
    fun messagePayloadUsesMessagesChannel() {
        val payload = JSONObject()
            .put("sender", "小明")
            .put("content", "在吗")
            .put("chatType", "private")
            .put("targetId", "42")
        val d = NotifyPolicy.decide(payload)
        assertEquals(NotifyPolicy.CHANNEL_MESSAGES, d.channelId)
        assertEquals(4, d.importance)
        assertEquals("小明", d.title)
        assertEquals("在吗", d.body)
        assertFalse(d.silent)
    }

    @Test
    fun systemTitleBodyPayload() {
        val payload = JSONObject().put("title", "更新完成").put("body", "已是最新版本")
        val d = NotifyPolicy.decide(payload)
        assertEquals("更新完成", d.title)
        assertEquals("已是最新版本", d.body)
        assertFalse(d.silent)
    }

    @Test
    fun silentPayloadUsesSyncChannel() {
        val d = NotifyPolicy.decide(JSONObject().put("title", "后台同步").put("silent", true))
        assertEquals(NotifyPolicy.CHANNEL_SYNC, d.channelId)
        assertEquals(2, d.importance)
        assertTrue(d.silent)
    }

    @Test
    fun emptyPayloadHasFallbacks() {
        val d = NotifyPolicy.decide(JSONObject())
        assertEquals("7FA4 Chat", d.title)
        assertEquals("新消息", d.body)
    }

    @Test
    fun clickPayloadKeepsOnlyRoutingFields() {
        val payload = JSONObject()
            .put("sender", "小明")
            .put("content", "私密内容")
            .put("chatType", "group")
            .put("targetId", "7")
        val click = NotifyPolicy.clickPayload(payload)
        assertEquals("group", click.optString("chatType"))
        assertEquals("7", click.optString("targetId"))
        assertFalse(click.has("content"))
        assertFalse(click.has("sender"))
    }

    @Test
    fun channelIdSanitized() {
        assertEquals("messages", NotifyPolicy.sanitizeChannelId("Messages!"))
        assertEquals("sync", NotifyPolicy.sanitizeChannelId("SYNC"))
        assertEquals("messages", NotifyPolicy.sanitizeChannelId(""))
    }
}

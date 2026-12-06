package com.forfof.chat7fa4

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.util.Log
import android.webkit.ValueCallback
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap

/**
 * 工具窗口管理（docs/android-design.md §5.2/§6）。
 *
 * Android 端一个工具 = 一个 ToolActivity（独立任务，NEW_TASK|MULTIPLE_TASK），
 * 以 toolId 做单实例复用；close/title/dirty/confirm 都按 toolId 路由。
 * 工具页仍是 HTTP origin 的第二个 WebView（core 的 /__tools/<id>/），
 * 工具初始化数据在 open 时缓存，供 get_tool_window_init 返回。
 */
object ToolWindowManager {
    private const val TAG = "7FA4"

    private val live = ConcurrentHashMap<String, WeakReference<ToolActivity>>()
    private val inits = ConcurrentHashMap<String, JSONObject>()

    fun register(toolId: String, activity: ToolActivity) {
        live[toolId] = WeakReference(activity)
    }

    fun unregister(toolId: String, activity: ToolActivity) {
        val ref = live[toolId]
        if (ref?.get() === activity) live.remove(toolId)
    }

    fun activity(toolId: String): ToolActivity? = live[toolId]?.get()

    /** HostShell.open_tool_window → 启动/复用 ToolActivity。payload 原样透传（含 url）。 */
    fun openTool(context: Context, payload: JSONObject): JSONObject {
        val toolId = payload.optString("id", payload.optString("toolId", ""))
        if (toolId.isEmpty()) throw BridgeException("invalid_args", "open-tool-window 缺少 id")
        inits[toolId] = JSONObject(payload.toString())
        val existing = activity(toolId)
        if (existing != null) {
            existing.applyInit(payload)
            existing.bringToFrontCompat()
            return JSONObject().put("success", true).put("reused", true).put("toolId", toolId)
        }
        val intent = Intent(context, ToolActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
            putExtra(ToolActivity.EXTRA_PAYLOAD, payload.toString())
        }
        try {
            context.startActivity(intent)
        } catch (t: Throwable) {
            Log.e(TAG, "open tool window failed: ${t.message}")
            throw BridgeException("internal", "无法打开工具窗口: ${t.message}")
        }
        return JSONObject().put("success", true).put("reused", false).put("toolId", toolId)
    }

    fun close(toolId: String): JSONObject {
        val act = activity(toolId)
        if (act == null) {
            inits.remove(toolId)
            return JSONObject().put("success", true).put("closed", false)
        }
        act.runOnUiThread { act.finish() }
        return JSONObject().put("success", true).put("closed", true)
    }

    fun setTitle(toolId: String, title: String) {
        activity(toolId)?.setToolTitle(title)
    }

    fun setDirty(toolId: String, dirty: Boolean) {
        activity(toolId)?.setToolDirty(dirty)
    }

    /** allow=true → 关闭；false → 保留（工具内部继续处理脏数据）。 */
    fun confirmClose(toolId: String, allow: Boolean): JSONObject {
        val act = activity(toolId)
        if (allow) {
            act?.finish()
            return JSONObject().put("success", true).put("closed", true)
        }
        return JSONObject().put("success", true).put("closed", false)
    }

    fun getInit(payload: JSONObject): JSONObject {
        val toolId = payload.optString("toolId", payload.optString("id", ""))
        return inits[toolId] ?: JSONObject()
    }

    /** 工具页要求把图片发到主聊天窗口：转成主 WebView 的自定义事件。 */
    fun sendImage(payload: JSONObject): JSONObject {
        val host = Bridge.mainHost ?: Bridge.host
        if (host == null) throw BridgeException("unavailable", "主界面未就绪")
        host.deliverToolEvent(JSONObject().put("type", "send-image").put("payload", payload))
        return JSONObject().put("success", true)
    }

    /** 工具页请求用户列表：向主 WebView 同步询问（5s 超时）。 */
    fun requestUsers(): JSONObject {
        val host = Bridge.mainHost ?: Bridge.host ?: return JSONObject().put("users", org.json.JSONArray())
        val raw = host.evalJsSync(
            "(function(){try{return JSON.stringify((window.__7fa4ToolUsers&&window.__7fa4ToolUsers())||[])}catch(e){return '[]'}})()",
            5_000,
        )
        return try {
            JSONObject().put("users", org.json.JSONArray(unescapeJsString(raw)))
        } catch (_: Throwable) {
            JSONObject().put("users", org.json.JSONArray())
        }
    }

    fun resolveUsers(payload: JSONObject): JSONObject {
        val toolId = payload.optString("toolId", payload.optString("id", ""))
        val act = activity(toolId) ?: return JSONObject().put("success", false)
        act.deliverEvent(JSONObject().put("type", "tool-users-res").put("payload", payload))
        return JSONObject().put("success", true)
    }

    /** evaluateJavascript 返回的是 JSON 字符串字面量（带引号），这里解出内部字符串。 */
    private fun unescapeJsString(raw: String?): String {
        if (raw.isNullOrEmpty() || raw == "null") return "[]"
        return try {
            JSONObject("{\"v\":$raw}").optString("v", "[]")
        } catch (_: Throwable) {
            raw.trim('"')
        }
    }
}

/** 通知/工具事件的 JS 注入格式（前端可监听 CustomEvent 或全局钩子）。 */
object JsEvents {
    fun notifClick(chatType: String, targetId: String): String = """
        (function(){try{
          var d={chatType:${quote(chatType)},targetId:${quote(targetId)}};
          if(window.__7fa4AndroidNotifClick){try{window.__7fa4AndroidNotifClick(d)}catch(e){}}
          try{window.dispatchEvent(new CustomEvent('7fa4:notif-click',{detail:d}))}catch(e){}
        }catch(e){}})()
    """.trimIndent()

    fun lifecycle(state: String): String = """
        (function(){try{
          if(window.__7fa4AndroidLifecycle){try{window.__7fa4AndroidLifecycle(${quote(state)})}catch(e){}}
          try{window.dispatchEvent(new CustomEvent('7fa4:lifecycle',{detail:{state:${quote(state)}}}))}catch(e){}
        }catch(e){}})()
    """.trimIndent()

    fun toolEvent(json: String): String = """
        (function(){try{
          var d=$json;
          if(window.__7fa4ToolEvent){try{window.__7fa4ToolEvent(d)}catch(e){}}
          try{window.dispatchEvent(new CustomEvent('7fa4:tool-event',{detail:d}))}catch(e){}
        }catch(e){}})()
    """.trimIndent()

    fun back(): String = """
        (function(){try{
          if(window.__7fa4AndroidBack){return !!window.__7fa4AndroidBack()}
          return false
        }catch(e){return false}})()
    """.trimIndent()

    fun toolCloseRequest(): String = """
        (function(){try{
          if(window.__7fa4ToolCloseRequest){return !!window.__7fa4ToolCloseRequest()}
          return false
        }catch(e){return false}})()
    """.trimIndent()

    fun quote(s: String): String = buildString {
        append('"')
        for (c in s) {
            when (c) {
                '"' -> append("\\\"")
                '\\' -> append("\\\\")
                '\n' -> append("\\n")
                '\r' -> append("\\r")
                '\t' -> append("\\t")
                else -> if (c.code < 0x20) append("\\u%04x".format(c.code)) else append(c)
            }
        }
        append('"')
    }
}

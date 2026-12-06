package com.forfof.chat7fa4

import android.app.Activity
import android.content.Context
import android.util.Log
import org.json.JSONObject

/** shellCall 统一 envelope（与 Rust AndroidShell 的解析一一对应）。 */
object Envelope {
    fun ok(data: Any? = null): String = JSONObject()
        .put("ok", true)
        .put("data", data ?: JSONObject.NULL)
        .toString()

    fun error(code: String, message: String): String = JSONObject()
        .put("ok", false)
        .put(
            "error",
            JSONObject().put("code", code).put("message", message),
        )
        .toString()
}

/** 壳方法失败：code ∈ canceled / unsupported / denied / invalid_args / not_found / internal。 */
class BridgeException(val code: String, message: String) : Exception(message) {
    companion object {
        fun canceled(message: String = "用户取消") = BridgeException("canceled", message)
        fun unsupported(message: String) = BridgeException("unsupported", message)
    }
}

/** 主界面实现；ToolActivity 也可复用（通过 ToolWindowManager 转发）。 */
interface ShellHost {
    val shellActivity: Activity

    fun pickFiles(payload: JSONObject, image: Boolean): JSONObject
    fun saveDocument(payload: JSONObject): JSONObject
    fun downloadUrl(payload: JSONObject): JSONObject
    fun shareImage(payload: JSONObject): JSONObject
    fun clipboardWriteText(payload: JSONObject): JSONObject
    fun clipboardWriteImage(payload: JSONObject): JSONObject
    fun openExternal(payload: JSONObject): JSONObject
    fun notifyMessage(payload: JSONObject): JSONObject
    fun launchCamera(payload: JSONObject): JSONObject?
    fun cancelCamera(): JSONObject
    fun windowState(): JSONObject
    fun windowMinimize(): JSONObject
    fun windowMaximize(): JSONObject
    fun windowClose(): JSONObject
    fun isMaximized(): Boolean
    fun badges(count: Int): JSONObject
    fun checkUpdate(): JSONObject
    fun downloadUpdate(url: String): JSONObject
    fun installUpdate(path: String): JSONObject
    fun updateStatus(): JSONObject
    fun appInfo(): JSONObject
    fun evalJsSync(js: String, timeoutMs: Long): String?
    fun deliverToolEvent(event: JSONObject)
}

/**
 * shellCall 分发（Rust ↔ Kotlin 契约）。方法名与 docs/android-design.md §5.2 一致。
 * 这里只做参数归一化和异常映射，具体平台 API 在 ShellHost/各 Gateway 中。
 */
object Bridge {
    private const val TAG = "7FA4"

    /** 前台 Activity（主界面或工具窗，onResume 时更新）；窗口/文件等交互跟随它。 */
    @Volatile
    var host: ShellHost? = null

    /**
     * 主界面（MainActivity）。工具窗在前台时 [host] 指向 ToolActivity，但通知/剪贴板/
     * 工具图回传等全局能力必须回到主界面，故单独保留主界面引用（onDestroy 时清理）。
     */
    @Volatile
    var mainHost: ShellHost? = null

    private fun globalHost(): ShellHost? = mainHost ?: host

    fun dispatch(name: String, payloadJson: String): String {
        val p = BridgeArgsAccess.parse(payloadJson)
        return try {
            when (name) {
                // ---- 文件 ----
                "select-file" -> Envelope.ok(requireHost().pickFiles(p, image = false))
                "select-image" -> Envelope.ok(requireHost().pickFiles(p, image = true))
                "import-data" -> Envelope.ok(requireHost().pickFiles(p, image = false))
                "save-file-to" -> Envelope.ok(requireHost().saveDocument(p))
                "download-file" -> Envelope.ok(requireHost().saveDocument(p))
                "export-markdown-png" -> Envelope.ok(requireHost().saveDocument(p))
                "download-url" -> Envelope.ok(requireHost().downloadUrl(p))
                "share-image" -> Envelope.ok(requireHost().shareImage(p))
                // ---- 剪贴板/外链 ----
                "clipboard-write-text" -> Envelope.ok(requireHost().clipboardWriteText(p))
                "clipboard-write-image" -> Envelope.ok(requireHost().clipboardWriteImage(p))
                "open-external" -> Envelope.ok(requireHost().openExternal(p))
                // ---- 通知 ----
                "notify" -> Envelope.ok(notifyGlobal(p))
                "on-notif-click" -> Envelope.ok(JSONObject())
                "set-badge-count" -> Envelope.ok(
                    globalHost()?.badges(p.optInt("count", 0))
                        ?: BadgeGateway.setCount(App.ctx(), p.optInt("count", 0)),
                )
                // ---- 窗口 ----
                "window-minimize" -> Envelope.ok(requireHost().windowMinimize())
                "window-maximize" -> Envelope.ok(requireHost().windowMaximize())
                "window-close" -> Envelope.ok(requireHost().windowClose())
                "window-is-maximized" -> Envelope.ok(JSONObject().put("maximized", requireHost().isMaximized()))
                "get-window-state" -> Envelope.ok(requireHost().windowState())
                // ---- 工具窗口 ----
                "open-tool-window" -> Envelope.ok(ToolWindowManager.openTool(requireContext(), p))
                "close-tool-window" -> Envelope.ok(ToolWindowManager.close(p.optString("toolId", p.optString("id", ""))))
                "set-tool-window-title" -> {
                    ToolWindowManager.setTitle(p.optString("toolId", p.optString("id", "")), p.optString("title", ""))
                    Envelope.ok(JSONObject())
                }
                "set-tool-window-dirty" -> {
                    ToolWindowManager.setDirty(
                        p.optString("toolId", p.optString("id", "")),
                        p.optBoolean("dirty", false),
                    )
                    Envelope.ok(JSONObject())
                }
                "confirm-tool-window-close" -> Envelope.ok(
                    ToolWindowManager.confirmClose(
                        p.optString("toolId", p.optString("id", "")),
                        p.optBoolean("allow", false),
                    ),
                )
                "get-tool-window-init" -> Envelope.ok(ToolWindowManager.getInit(p))
                "send-tool-image" -> Envelope.ok(ToolWindowManager.sendImage(p))
                "request-tool-users" -> Envelope.ok(ToolWindowManager.requestUsers())
                "resolve-tool-users" -> Envelope.ok(ToolWindowManager.resolveUsers(p))
                // ---- 相机 ----
                "launch-camera" -> Envelope.ok(requireHost().launchCamera(p))
                "cancel-camera" -> Envelope.ok(requireHost().cancelCamera())
                // ---- 更新 ----
                "check-update" -> Envelope.ok(requireHost().checkUpdate())
                "download-update" -> Envelope.ok(requireHost().downloadUpdate(p.optString("url", "")))
                "install-update" -> Envelope.ok(requireHost().installUpdate(p.optString("path", "")))
                "update-status" -> Envelope.ok(requireHost().updateStatus())
                // ---- 应用信息/Insets ----
                "app-info" -> Envelope.ok(requireHost().appInfo())
                "get-insets" -> Envelope.ok(requireHost().windowState())
                "lifecycle" -> {
                    // 前端可感知前后台；失败不影响主流程
                    Envelope.ok(JSONObject())
                }
                else -> throw BridgeException("not_found", "unsupported shell method: $name")
            }
        } catch (e: BridgeException) {
            Envelope.error(e.code, e.message ?: e.code)
        } catch (t: Throwable) {
            Log.e(TAG, "shellCall($name) crashed", t)
            Envelope.error("internal", t.message ?: t.javaClass.simpleName)
        }
    }

    /** 通知全局可用：主界面在前台用其实现；Activity 都被回收时退回 Application 上下文。 */
    private fun notifyGlobal(payload: JSONObject): JSONObject {
        globalHost()?.let { return it.notifyMessage(payload) }
        val inner = payload.optJSONObject("payload") ?: payload
        return Notifier.postMessage(App.ctx(), inner)
    }

    private fun requireHost(): ShellHost = host ?: throw BridgeException(
        "unavailable",
        "主界面未就绪（Activity 未 attach 或已销毁）",
    )

    private fun requireContext(): Context = requireHost().shellActivity.applicationContext
}

/** Bridge 分发的参数解析入口（独立出来便于单测替换）。 */
object BridgeArgsAccess {
    fun parse(json: String?): JSONObject = com.forfof.chat7fa4.logic.BridgeArgs.parse(json)
}

/** shellCall 参数里的通用字段提取（主界面与工具页共用）。 */
internal object PayloadUtil {
    /** Rust 的 SaveRequest/SaveImageRequest 可能带 base64Data / data_base64 / png 等键。 */
    fun base64Of(payload: JSONObject): String? {
        for (key in arrayOf("base64Data", "data_base64", "data", "png")) {
            val v = payload.optString(key, "")
            if (v.isNotEmpty()) return v
        }
        return null
    }

    fun suggestedName(payload: JSONObject): String {
        val raw = payload.optString("suggestedName", "").ifEmpty {
            payload.optString("default_name", "").ifEmpty {
                payload.optString("filePath", "")
            }
        }
        return com.forfof.chat7fa4.logic.BridgeArgs.safeFileName(raw, "7fa4-save.bin")
    }

    fun mimeOf(payload: JSONObject, name: String): String =
        payload.optString("mime", "").ifEmpty {
            com.forfof.chat7fa4.logic.BridgeArgs.guessMime(name, emptyList())
        }

    fun decodeBase64(b64: String): ByteArray = try {
        android.util.Base64.decode(b64, android.util.Base64.DEFAULT)
    } catch (_: Throwable) {
        throw BridgeException("invalid_args", "base64 解码失败")
    }
}

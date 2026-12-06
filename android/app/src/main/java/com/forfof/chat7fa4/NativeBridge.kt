package com.forfof.chat7fa4

import android.util.Log
import org.json.JSONObject

/**
 * JNI 契约（docs/android-design.md §5.3）。
 *
 * 正向（Kotlin → Rust，同步）：
 *   nativeStart(dataDir, distDir) -> 端口（0=失败）
 *   nativeRpc(method, argsJson)  -> 与 HTTP /__rpc 相同的 JSON（{"ok":true,...} 或 {"ok":false,"error":{...}}）
 *   nativeShutdown()
 *
 * 反向（Rust → Kotlin，同步）：Rust 的 AndroidShell 通过 JNI 调 [shellCall]，
 * 由 [Bridge] 分发到各 Gateway，返回统一 envelope：
 *   {"ok":true,"data":<value>} | {"ok":false,"error":{"code":"...","message":"..."}}
 * 超时由 Rust 侧 CountDownLatch（15s/交互 120s）负责；Kotlin 侧不重复超时。
 */
object NativeBridge {
    @JvmStatic
    external fun nativeStart(dataDir: String, distDir: String): Int

    @JvmStatic
    external fun nativeRpc(method: String, argsJson: String): String

    @JvmStatic
    external fun nativeShutdown()

    /** 预留：SSE 已覆盖事件推送，Android 未使用；保留符号方便 core 侧统一。 */
    @JvmStatic
    external fun nativePollEvent(): String

    /**
     * Rust AndroidShell 的唯一入口。name 与用 snake/kebab 命名的壳方法一致，见 [Bridge.dispatch]。
     * 该方法运行在 Rust attach 的 JNI 线程（非主线程），可以阻塞等待用户交互。
     */
    @JvmStatic
    fun shellCall(name: String, payloadJson: String): String = Bridge.dispatch(name, payloadJson)

    /**
     * 从 Kotlin 主动发一条 RPC（通知点击、生命周期等内部通道）。
     * 必须在后台线程调用（nativeRpc 内部可能回调 shellCall，不能占用主线程）。
     */
    fun rpc(method: String, args: JSONObject): String = try {
        nativeRpc(method, args.toString())
    } catch (t: Throwable) {
        Log.w(App.TAG, "nativeRpc($method) failed: ${t.message}")
        Envelope.error("internal", t.message ?: "rpc failed")
    }
}

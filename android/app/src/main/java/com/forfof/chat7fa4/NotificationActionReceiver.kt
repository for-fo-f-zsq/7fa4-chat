package com.forfof.chat7fa4

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONObject

/**
 * 通知动作（“停止同步”等）与通知点击的兜底入口。
 * 点击通知本身由 PendingIntent.getActivity 直达 MainActivity（onNewIntent），
 * 这里只处理明确动作广播。
 */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ACTION_STOP_SYNC -> {
                SyncService.stop(context)
                Notifier.cancelAll(context)
            }
            ACTION_NOTIF_CLICK -> {
                val payload = JSONObject().apply {
                    put("chatType", intent.getStringExtra(EXTRA_CHAT_TYPE) ?: "")
                    put("targetId", intent.getStringExtra(EXTRA_TARGET_ID) ?: "")
                }
                // 事件回传 core（core 内部 __notif-click 会 publish 到 SSE bus）
                val pending = goAsync()
                Thread {
                    try {
                        if (NativeEngine.port > 0) NativeBridge.rpc("__notif-click", payload)
                    } catch (t: Throwable) {
                        Log.w(App.TAG, "notif-click failed: ${t.message}")
                    } finally {
                        pending.finish()
                    }
                }.start()
            }
            else -> Log.w(App.TAG, "unknown notification action: ${intent.action}")
        }
    }

    companion object {
        const val ACTION_STOP_SYNC = "com.forfof.chat7fa4.STOP_SYNC"
        const val ACTION_NOTIF_CLICK = "com.forfof.chat7fa4.NOTIF_CLICK"
        const val EXTRA_CHAT_TYPE = "chatType"
        const val EXTRA_TARGET_ID = "targetId"
    }
}

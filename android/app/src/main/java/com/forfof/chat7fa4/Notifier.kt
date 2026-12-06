package com.forfof.chat7fa4

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.forfof.chat7fa4.logic.NotifyPolicy
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger

/**
 * 通知（docs/android-design.md §5.2/§6）：渠道 messages（高）/sync（低），
 * 点击回到 MainActivity 并带 chatType/targetId（onNewIntent → nativeRpc("__notif-click")）。
 */
object Notifier {
    const val ID_SYNC = 0x7FA4

    private val messageIds = AtomicInteger(1000)
    private var channelsReady = false

    fun init(context: Context) {
        if (channelsReady) return
        channelsReady = true
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val messages = NotificationChannel(
                NotifyPolicy.CHANNEL_MESSAGES,
                context.getString(R.string.messages_channel_name),
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = context.getString(R.string.messages_channel_desc)
                enableVibration(true)
                enableLights(true)
            }
            val sync = NotificationChannel(
                NotifyPolicy.CHANNEL_SYNC,
                context.getString(R.string.sync_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = context.getString(R.string.sync_channel_desc)
                setShowBadge(false)
                enableVibration(false)
            }
            nm.createNotificationChannels(listOf(messages, sync))
        }
    }

    /** 前台服务常驻通知。 */
    fun syncNotification(context: Context): Notification {
        init(context)
        val open = PendingIntent.getActivity(
            context,
            ID_SYNC,
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            pendingFlags(),
        )
        val stop = PendingIntent.getBroadcast(
            context,
            ID_SYNC + 1,
            Intent(context, NotificationActionReceiver::class.java)
                .setAction(NotificationActionReceiver.ACTION_STOP_SYNC),
            pendingFlags(),
        )
        return NotificationCompat.Builder(context, NotifyPolicy.CHANNEL_SYNC)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle(context.getString(R.string.sync_notification_title))
            .setContentText(context.getString(R.string.sync_notification_text))
            .setOngoing(true)
            .setShowWhen(false)
            .setSilent(true)
            .setContentIntent(open)
            .addAction(0, context.getString(R.string.stop_sync), stop)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    /** core 的 notify 壳方法：payload 见 logic.NotifyPolicy。 */
    fun postMessage(context: Context, raw: JSONObject): JSONObject {
        init(context)
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            // 用户拒绝通知权限：静默失败（与桌面关闭通知一致），不影响主流程
            return JSONObject().put("success", false).put("denied", true)
        }
        val decision = NotifyPolicy.decide(raw)
        val click = NotifyPolicy.clickPayload(raw)
        val intent = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(MainActivity.EXTRA_CHAT_TYPE, click.optString("chatType", ""))
            putExtra(MainActivity.EXTRA_TARGET_ID, click.optString("targetId", ""))
        }
        val id = messageIds.incrementAndGet()
        val pi = PendingIntent.getActivity(context, id, intent, pendingFlags())
        val builder = NotificationCompat.Builder(context, decision.channelId)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(decision.title)
            .setContentText(decision.body)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        if (decision.silent) builder.setSilent(true)
        val manager = NotificationManagerCompat.from(context)
        return try {
            manager.notify(id, builder.build())
            JSONObject().put("success", true).put("id", id)
        } catch (t: SecurityException) {
            JSONObject().put("success", false).put("message", t.message ?: "notify denied")
        }
    }

    fun cancelAll(context: Context) {
        NotificationManagerCompat.from(context).cancelAll()
    }

    private fun pendingFlags(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
}

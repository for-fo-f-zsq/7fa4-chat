package com.forfof.chat7fa4

import android.app.Notification
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * 前台服务（dataSync）：进程常驻、启动 nativeStart、持有常驻通知。
 * 退出：通知“停止”按钮 → ACTION_STOP → nativeShutdown + stopSelf。
 * WebView 可能被系统回收，但 Rust 逻辑与 SSE 连接都在本服务的进程里继续跑。
 */
class SyncService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        Notifier.init(this)
        try {
            wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "7fa4:sync")
                .apply { setReferenceCounted(false); acquire(10 * 60 * 1000L) }
        } catch (t: Throwable) {
            Log.w(App.TAG, "wakeLock failed: ${t.message}")
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelfSafely()
            return START_NOT_STICKY
        }
        startForegroundCompat()
        // nativeStart 需要读 29MB assets + 建 db，放后台线程，避免 ANR 时间窗。
        Thread {
            try {
                NativeEngine.ensureStarted(this)
            } catch (t: Throwable) {
                Log.e(App.TAG, "nativeStart in SyncService failed", t)
            }
        }.start()
        return START_STICKY
    }

    override fun onDestroy() {
        NativeEngine.shutdown()
        try {
            wakeLock?.release()
        } catch (_: Throwable) {
        }
        wakeLock = null
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun startForegroundCompat() {
        val notification: Notification = Notifier.syncNotification(this)
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                ServiceCompat.startForeground(
                    this,
                    Notifier.ID_SYNC,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            } else {
                ServiceCompat.startForeground(this, Notifier.ID_SYNC, notification, 0)
            }
        } catch (t: Throwable) {
            Log.e(App.TAG, "startForeground failed: ${t.message}")
        }
    }

    private fun stopSelfSafely() {
        try {
            NativeEngine.shutdown()
        } finally {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    companion object {
        const val ACTION_STOP = "com.forfof.chat7fa4.STOP"

        fun start(context: Context) {
            try {
                ContextCompat.startForegroundService(context, Intent(context, SyncService::class.java))
            } catch (t: Throwable) {
                Log.e(App.TAG, "start SyncService failed: ${t.message}")
            }
        }

        fun stop(context: Context) {
            try {
                context.startService(Intent(context, SyncService::class.java).setAction(ACTION_STOP))
            } catch (t: Throwable) {
                Log.w(App.TAG, "stop SyncService failed: ${t.message}")
            }
        }
    }
}

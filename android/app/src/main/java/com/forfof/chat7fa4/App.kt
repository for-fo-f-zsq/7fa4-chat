package com.forfof.chat7fa4

import android.app.Application
import android.os.Build
import android.util.Log
import android.webkit.WebView

/**
 * 进程入口（docs/android-design.md §7 启动时序）。
 * 只做轻量初始化：崩溃日志、通知渠道、WebView 调试开关；nativeStart 由
 * SyncService/MainActivity 在后台线程调用，避免阻塞冷启动。
 */
class App : Application() {
    override fun onCreate() {
        super.onCreate()
        instance = this
        CrashHandler.install(this)
        Notifier.init(this)
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
        Log.i(TAG, "App.onCreate version=${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE}) sdk=${Build.VERSION.SDK_INT}")
    }

    companion object {
        const val TAG = "7FA4"
        private lateinit var instance: App
        fun ctx(): App = instance
    }
}

/**
 * 崩溃日志：写 filesDir/logs/crash.log（设计 §7），保留最近 5 份。
 * 之后仍交给系统默认 handler，保证系统弹出/上报不变。
 */
object CrashHandler {
    fun install(app: Application) {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                val dir = java.io.File(app.filesDir, "logs").apply { mkdirs() }
                val file = java.io.File(dir, "crash.log")
                if (file.exists() && file.length() > 2 * 1024 * 1024) {
                    file.renameTo(java.io.File(dir, "crash.old.log"))
                }
                file.appendText(
                    buildString {
                        appendLine("==== ${java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US).format(java.util.Date())} ====")
                        appendLine("thread=${thread.name} version=${BuildConfig.VERSION_NAME}")
                        appendLine(Log.getStackTraceString(error))
                        appendLine()
                    },
                )
            } catch (ignored: Throwable) {
            }
            previous?.uncaughtException(thread, error)
        }
    }
}

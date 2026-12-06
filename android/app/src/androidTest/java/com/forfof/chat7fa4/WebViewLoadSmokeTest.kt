package com.forfof.chat7fa4

import android.app.Instrumentation
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.FileInputStream

/**
 * 冒烟测试（需真机 + 已构建 libchat7fa4_core.so）：MainActivity 能显示窗口并加载本地 origin。
 *
 * 实现说明：MIUI 会拦截 instrumentation 从后台拉起 Activity（ActivityScenario.launch 因此
 * 会一直等待直到超时），所以这里通过 UiAutomation 以 shell 身份 `am start`，再断言窗口与
 * 壳日志（logcat 只能读本应用日志，tag=7FA4）。
 *
 * 运行：./gradlew connectedDebugAndroidTest
 */
@RunWith(AndroidJUnit4::class)
class WebViewLoadSmokeTest {

    private val inst: Instrumentation
        get() = InstrumentationRegistry.getInstrumentation()

    private val pkg: String
        get() = inst.targetContext.packageName

    @Test(timeout = 120_000)
    fun mainActivityShowsWebViewAndLoadsLocalOrigin() {
        // 先确保内核启动（Activity 的 onCreate 也会兜底触发，这里提前做让日志更确定）。
        val port = NativeEngine.ensureStarted(inst.targetContext)
        assertTrue("nativeStart 应返回有效端口，实际 $port", port in 1..65535)

        val startOut = shell("am start -W -n $pkg/com.forfof.chat7fa4.MainActivity")
        assertTrue(
            "am start 应成功，实际输出:\n$startOut",
            startOut.contains("Status: ok") || startOut.contains("Warning: Activity not started"),
        )

        // 1) 窗口显示：Activity 的 decorView 成为活动窗口，且属于本应用包名。
        val windowDeadline = System.currentTimeMillis() + 60_000
        var shown = false
        while (System.currentTimeMillis() < windowDeadline) {
            val root = inst.uiAutomation.rootInActiveWindow
            if (root != null && root.packageName == pkg) {
                shown = true
                break
            }
            Thread.sleep(300)
        }
        assertTrue("MainActivity 窗口应在 60s 内显示（当前包名 $pkg）", shown)

        // 2) 壳日志：nativeStart 返回端口 + WebView 加载完成 HTTP 本地 origin。
        val logDeadline = System.currentTimeMillis() + 45_000
        var logs = ""
        while (System.currentTimeMillis() < logDeadline) {
            logs = shell("logcat -d -s 7FA4:V")
            if (logs.contains("WebView finished: http://127.0.0.1:")) break
            Thread.sleep(500)
        }
        assertTrue("日志应包含 nativeStart 端口，实际:\n$logs", logs.contains("nativeStart port=$port"))
        assertTrue(
            "日志应包含 WebView 加载完成 http://127.0.0.1:<port>/，实际:\n$logs",
            logs.contains("WebView finished: http://127.0.0.1:"),
        )
    }

    /** 通过 UiAutomation 执行 shell 命令（shell uid，绕开后台 Activity 启动限制）。 */
    private fun shell(command: String): String {
        val pfd = inst.uiAutomation.executeShellCommand(command)
        return try {
            FileInputStream(pfd.fileDescriptor).use { input ->
                input.readBytes().toString(Charsets.UTF_8)
            }
        } finally {
            pfd.close()
        }
    }
}

package com.forfof.chat7fa4

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 冒烟测试骨架（需真机/模拟器 + 已构建 libchat7fa4_core.so）：
 * nativeStart 必须返回 > 0 的本地端口，且工具端口与主端口不同。
 *
 * 运行：./gradlew connectedDebugAndroidTest
 */
@RunWith(AndroidJUnit4::class)
class NativeStartSmokeTest {

    @Test(timeout = 90_000)
    fun engineStartsAndBindsLoopbackPort() {
        val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
        val port = NativeEngine.ensureStarted(context)
        assertTrue("nativeStart 应返回有效端口，实际 $port", port in 1..65535)

        // 端口文件落盘（data_dir/local-port），供下次复用。
        val portFile = java.io.File(context.filesDir, "7fa4/local-port")
        assertTrue("端口文件应存在: $portFile", portFile.isFile)

        // 主端口 HTTP 可达（/__health 在 core 的 axum 里注册）。
        val code = try {
            val conn = (java.net.URL("http://127.0.0.1:$port/__health").openConnection() as java.net.HttpURLConnection)
            conn.connectTimeout = 3000
            conn.readTimeout = 3000
            conn.requestMethod = "GET"
            conn.responseCode
        } catch (e: Throwable) {
            -1
        }
        assertTrue("health 请求应返回 HTTP 200，实际 $code", code == 200)
    }
}

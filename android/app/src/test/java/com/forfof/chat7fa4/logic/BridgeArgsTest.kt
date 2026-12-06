package com.forfof.chat7fa4.logic

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 纯 JVM 单测：shellCall 参数解析（JSON 由 Rust 侧序列化，Kotlin 侧必须容错）。 */
class BridgeArgsTest {

    @Test
    fun parsesValidJson() {
        val o = BridgeArgs.parse("""{"a":1,"b":"x","c":true}""")
        assertEquals(1, o.optInt("a"))
        assertEquals("x", o.optString("b"))
        assertTrue(o.optBoolean("c"))
    }

    @Test
    fun invalidJsonFallsBackToEmptyObject() {
        assertEquals(0, BridgeArgs.parse("not-json").length())
        assertEquals(0, BridgeArgs.parse(null).length())
        assertEquals(0, BridgeArgs.parse("").length())
    }

    @Test
    fun typedAccessors() {
        val o = BridgeArgs.parse("""{"s":"hi","n":7,"big":9007199254740993,"flag":true,"ext":["png","jpg"]}""")
        assertEquals("hi", BridgeArgs.str(o, "s"))
        assertEquals("fallback", BridgeArgs.str(o, "missing", "fallback"))
        assertEquals(7, BridgeArgs.int(o, "n"))
        assertEquals(9007199254740993L, BridgeArgs.long(o, "big"))
        assertTrue(BridgeArgs.bool(o, "flag"))
        assertFalse(BridgeArgs.bool(o, "missing"))
        assertEquals(listOf("png", "jpg"), BridgeArgs.strArray(o, "ext"))
        assertTrue(BridgeArgs.strArray(o, "missing").isEmpty())
    }

    @Test
    fun safeFileNameStripsDirectoriesAndSanitizes() {
        assertEquals("a.txt", BridgeArgs.safeFileName("C:\\temp\\a.txt"))
        assertEquals("a.txt", BridgeArgs.safeFileName("/tmp/a.txt"))
        assertEquals("a_b.txt", BridgeArgs.safeFileName("a:b.txt"))
        assertEquals("download", BridgeArgs.safeFileName(".."))
        assertEquals("download", BridgeArgs.safeFileName("  "))
    }

    @Test
    fun guessMimeByExtension() {
        assertEquals("image/png", BridgeArgs.guessMime("x.png", emptyList()))
        assertEquals("image/jpeg", BridgeArgs.guessMime("x.JPG", emptyList()))
        assertEquals("application/pdf", BridgeArgs.guessMime("doc", listOf(".pdf")))
        assertEquals("text/markdown", BridgeArgs.guessMime("notes.md", emptyList()))
        assertEquals("application/octet-stream", BridgeArgs.guessMime("blob", emptyList()))
    }

    @Test
    fun multiplePickFilesShapesWork() {
        // Rust 侧接受单对象或 {"files":[...]}，这里固化 Kotlin 侧的多选包装形状。
        val arr = JSONArray().put(JSONObject().put("name", "a.png")).put(JSONObject().put("name", "b.png"))
        val wrapped = JSONObject().put("files", arr)
        assertEquals(2, wrapped.getJSONArray("files").length())
        assertEquals("a.png", wrapped.getJSONArray("files").getJSONObject(0).getString("name"))
    }
}

package com.forfof.chat7fa4.logic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 纯 JVM 单测：Insets 物理 px → CSS px 换算与合并。 */
class InsetsMathTest {

    @Test
    fun convertsPhysicalToCss() {
        assertEquals(24, InsetsMath.toCss(66, 2.75f))
        assertEquals(0, InsetsMath.toCss(0, 2.75f))
        assertEquals(0, InsetsMath.toCss(-10, 2.75f))
        assertEquals(0, InsetsMath.toCss(100, 0f))
    }

    @Test
    fun fromPhysicalAllEdges() {
        val insets = InsetsMath.fromPhysical(66, 132, 66, 99, 3f)
        assertEquals(Insets(22, 44, 22, 33), insets)
        assertFalse(insets.isEmpty())
    }

    @Test
    fun emptyInsets() {
        assertTrue(Insets(0, 0, 0, 0).isEmpty())
        assertEquals("{\"left\":0,\"top\":0,\"right\":0,\"bottom\":0}", Insets(0, 0, 0, 0).toCss())
    }

    @Test
    fun imeHeight() {
        assertEquals(300, InsetsMath.imeHeightCss(2400, 1800, 2f))
        assertEquals(0, InsetsMath.imeHeightCss(1800, 2400, 2f))
    }

    @Test
    fun mergeTakesMaxPerEdge() {
        val a = Insets(10, 20, 0, 5)
        val b = Insets(0, 50, 30, 5)
        assertEquals(Insets(10, 50, 30, 5), InsetsMath.max(a, b))
    }
}

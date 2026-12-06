package com.forfof.chat7fa4

import android.view.View
import androidx.core.view.WindowInsetsCompat
import com.forfof.chat7fa4.logic.Insets
import com.forfof.chat7fa4.logic.InsetsMath
import org.json.JSONObject

/**
 * Insets/安全区（docs/android-design.md §5.2 window-state）。
 * MainActivity 在 setOnApplyWindowInsetsListener 里调用 [update]，window-state 读取快照。
 * 单位：CSS px（物理 px / density，四舍五入）。
 */
object InsetsGateway {
    @Volatile
    private var insets: Insets = Insets()

    @Volatile
    private var imeHeight: Int = 0

    fun update(insetsCompat: WindowInsetsCompat, density: Float) {
        val bars = insetsCompat.getInsets(WindowInsetsCompat.Type.systemBars())
        val cutout = insetsCompat.getInsets(WindowInsetsCompat.Type.displayCutout())
        val merged = InsetsMath.max(
            InsetsMath.fromPhysical(bars.left, bars.top, bars.right, bars.bottom, density),
            InsetsMath.fromPhysical(cutout.left, cutout.top, cutout.right, cutout.bottom, density),
        )
        insets = merged
        val ime = insetsCompat.getInsets(WindowInsetsCompat.Type.ime())
        imeHeight = InsetsMath.toCss(ime.bottom, density)
    }

    fun clear() {
        insets = Insets()
        imeHeight = 0
    }

    /** 合并进 window-state JSON（字段名与前端 CSS safe-area 对齐）。 */
    fun applyTo(state: JSONObject): JSONObject {
        val i = insets
        state.put(
            "insets",
            JSONObject()
                .put("left", i.left)
                .put("top", i.top)
                .put("right", i.right)
                .put("bottom", i.bottom),
        )
        state.put(
            "safeArea",
            JSONObject()
                .put("top", i.top)
                .put("right", i.right)
                .put("bottom", i.bottom)
                .put("left", i.left),
        )
        state.put("imeHeight", imeHeight)
        state.put("orientation", if (i.left > i.right) "landscape" else "portrait")
        return state
    }

    fun installOn(view: View) {
        val density = view.resources.displayMetrics.density
        view.setOnApplyWindowInsetsListener { _, rawInsets ->
            update(WindowInsetsCompat.toWindowInsetsCompat(rawInsets, view), density)
            rawInsets
        }
        view.requestApplyInsets()
    }
}

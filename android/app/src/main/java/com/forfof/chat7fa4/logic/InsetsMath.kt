package com.forfof.chat7fa4.logic

/**
 * Insets / 安全区计算（纯 JVM）。
 *
 * 单位统一为 CSS px（WebView devicePixelRatio 后的逻辑像素）：Android WindowInsets
 * 是物理 px，必须除以 density 再交给前端（docs/android-design.md §5.2 window-state）。
 */
data class Insets(
    val left: Int = 0,
    val top: Int = 0,
    val right: Int = 0,
    val bottom: Int = 0,
) {
    fun isEmpty(): Boolean = left == 0 && top == 0 && right == 0 && bottom == 0
    fun toCss(): String = "{\"left\":$left,\"top\":$top,\"right\":$right,\"bottom\":$bottom}"
}

object InsetsMath {
    /** 物理 px → CSS px（四舍五入，负值归零）。 */
    fun toCss(physical: Int, density: Float): Int {
        if (physical <= 0 || density <= 0f) return 0
        return (physical / density + 0.5f).toInt()
    }

    fun fromPhysical(left: Int, top: Int, right: Int, bottom: Int, density: Float): Insets =
        Insets(
            left = toCss(left, density),
            top = toCss(top, density),
            right = toCss(right, density),
            bottom = toCss(bottom, density),
        )

    /**
     * IME（软键盘）可见高度：max(0, screenH - visibleFrameBottom)。
     * WebView 用 adjustResize 时窗口已缩小，这里保留给需要"避让键盘"的前端逻辑。
     */
    fun imeHeightCss(screenBottom: Int, visibleBottom: Int, density: Float): Int =
        toCss((screenBottom - visibleBottom).coerceAtLeast(0), density)

    /** 取两者逐边最大（systemBars 与 displayCutout 合并）。 */
    fun max(a: Insets, b: Insets): Insets = Insets(
        left = maxOf(a.left, b.left),
        top = maxOf(a.top, b.top),
        right = maxOf(a.right, b.right),
        bottom = maxOf(a.bottom, b.bottom),
    )
}

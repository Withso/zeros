package build.zeros.design

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The Zeros mark. [weave] is how far each row has moved to the right, in tiles, and is read only while drawing. */
@Composable
public fun ZerosMark(
    modifier: Modifier = Modifier,
    size: Dp = ZerosMark.size,
    weave: (row: Int) -> Float = { 0f },
) {
    Canvas(modifier.size(size)) { drawMark(weave) }
}

private fun DrawScope.drawMark(weave: (row: Int) -> Float) {
    val brush = Brush.linearGradient(ZerosMark.colors, end = Offset(size.minDimension, size.minDimension))
    with(Weave) { drawRows(ZerosMark.rows, brush, weave) }
}

public object ZerosMark {
    /** The size of the mark on the system's splash screen. */
    public val size: Dp = 96.dp
    internal val rows = listOf("#.##", "..#.", ".#..", "##.#")
    internal val colors = listOf(Color.White, Color(0xFFE8E8E8))
}

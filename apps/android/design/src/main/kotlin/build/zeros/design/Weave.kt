package build.zeros.design

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipRect

/** The 4 by 4 grid of the mark. The Mac app moves its rows in the same steps. */
internal object Weave {
    const val SIZE = 4

    /** Four steps bring a row back to where it began. */
    const val STEPS = 4
    private val easing: Easing = CubicBezierEasing(.55f, 0f, .25f, 1f)

    /** How many tiles a row has moved [time] after it began, when each step starts [every] and takes [step]. */
    fun shift(
        time: Float,
        every: Float,
        step: Float,
    ): Float {
        if (time <= 0) return 0f
        val done = (time / every).toInt()
        if (done >= STEPS) return STEPS.toFloat()
        return done + easing.transform(((time - done * every) / step).coerceAtMost(1f))
    }

    /** Draws [rows] with each one moved to the right by [shift] tiles. What leaves on one side comes in on the other. */
    fun DrawScope.drawRows(
        rows: List<String>,
        brush: Brush,
        shift: (row: Int) -> Float,
    ) {
        val tile = size.minDimension / SIZE
        clipRect(right = tile * SIZE, bottom = tile * SIZE) {
            rows.forEachIndexed { y, row ->
                val moved = shift(y).mod(SIZE.toFloat())
                for (run in runs(row)) {
                    drawRect(
                        brush = brush,
                        topLeft = Offset((run.first - SIZE + moved) * tile, y * tile),
                        size = Size(run.count() * tile, tile),
                    )
                }
            }
        }
    }

    /** The row twice, once for each side. Tiles that touch are one, so no seam shows between them while they move. */
    private fun runs(row: String): List<IntRange> = Regex("#+").findAll(row + row).map { it.range }.toList()
}

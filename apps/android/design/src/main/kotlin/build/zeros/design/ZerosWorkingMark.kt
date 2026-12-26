package build.zeros.design

import androidx.compose.animation.core.withInfiniteAnimationFrameMillis
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.currentCoroutineContext

/** An agent at work, as in the Mac's sidebar. It stands still when the phone's animations are off. */
@Composable
public fun ZerosWorkingMark(
    /** Gives the tiles their first places. */
    seed: String,
    modifier: Modifier = Modifier,
    size: Dp = 16.dp,
    color: Color = ZerosColors.fg2,
) {
    val motion = remember(seed) { PuzzleMotion(seed) }
    LaunchedEffect(motion) { motion.run() }
    Canvas(modifier.size(size)) { with(motion) { drawTiles(color) } }
}

private class PuzzleMotion(
    seed: String,
) {
    private class Glide(
        val from: Int,
        val start: Double,
    )

    private val board = PuzzleBoard(seed)
    private var cells = board.cells
    private val glides = mutableMapOf<Int, Glide>()

    /** Changes only while a tile moves, so a still mark isn't drawn again. */
    private var now by mutableDoubleStateOf(0.0)

    suspend fun run() {
        if (currentCoroutineContext()[MotionDurationScale]?.scaleFactor == 0f) return
        board.start(now)
        var last: Long? = null
        var time = now
        while (true) {
            withInfiniteAnimationFrameMillis { frame ->
                // After a pause it goes on where it was.
                time += (frame - (last ?: frame)).coerceAtMost(LONGEST_FRAME)
                last = frame
                val wasMoving = glides.isNotEmpty()
                glides.values.removeAll { time - it.start >= GLIDE }
                for (move in board.step(time)) glides[move.tile] = Glide(move.from, time)
                cells = board.cells
                if (wasMoving || glides.isNotEmpty()) now = time
            }
        }
    }

    fun DrawScope.drawTiles(color: Color) {
        val unit = size.minDimension / PuzzleBoard.SIDE
        // A hair more than a tile, so no seam shows between two that touch.
        val tile = Size(unit * 1.02f, unit * 1.02f)
        val time = now
        cells.forEachIndexed { index, cell ->
            val glide = glides[index]
            val done = if (glide == null) 1f else Weave.easing.transform(((time - glide.start) / GLIDE).toFloat())
            val from = place(glide?.from ?: cell)
            drawRect(color, (from + (place(cell) - from) * done) * unit, tile)
        }
    }

    private fun place(cell: Int) = Offset((cell % PuzzleBoard.SIDE).toFloat(), (cell / PuzzleBoard.SIDE).toFloat())

    private companion object {
        const val GLIDE = 240.0
        const val LONGEST_FRAME = 50L
    }
}

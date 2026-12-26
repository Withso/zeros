package build.zeros.design

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

private val RUN = listOf("##.#", ".##.", "#.##", "##..")
private const val TURN = 1_520
private const val STEP = 140f
private const val ROW = 95

/** The small loader of the Mac app. It stands still when the phone's animations are off. */
@Composable
public fun ZerosLoader(
    modifier: Modifier = Modifier,
    size: Dp = 20.dp,
    color: Color = ZerosColors.fg2,
) {
    val time by rememberInfiniteTransition().animateFloat(
        initialValue = 0f,
        targetValue = TURN.toFloat(),
        animationSpec = infiniteRepeatable(tween(TURN, easing = LinearEasing)),
    )
    ZerosLoader({ time }, modifier, size, color)
}

/** The loader as it is [time] milliseconds after it began. */
@Composable
internal fun ZerosLoader(
    time: () -> Float,
    modifier: Modifier = Modifier,
    size: Dp = 20.dp,
    color: Color = ZerosColors.fg2,
) {
    Canvas(modifier.size(size)) {
        with(Weave) {
            drawRows(RUN, SolidColor(color)) { row ->
                shift((time() - row * ROW).mod(TURN.toFloat()), TURN / Weave.STEPS.toFloat(), STEP)
            }
        }
    }
}

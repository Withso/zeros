package build.zeros.design

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer

/** A light that passes over the word while something runs, as on the Mac. Without animations the word is just quiet. */
@Composable
public fun Modifier.zerosShimmer(): Modifier {
    val progress by rememberInfiniteTransition().animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(PASS, easing = LinearEasing)),
    )
    return graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }.drawWithContent {
        drawContent()
        val middle = size.width * (FIRST + (LAST - FIRST) * progress)
        val light =
            Brush.horizontalGradient(
                .4f to ZerosColors.fg3,
                .5f to ZerosColors.fg1,
                .6f to ZerosColors.fg3,
                startX = middle - size.width * REACH,
                endX = middle + size.width * REACH,
            )
        drawRect(light, blendMode = BlendMode.SrcIn)
    }
}

private const val PASS = 2_000

// In widths of the word: where the middle of the light starts and ends, and how far it reaches to each side.
private const val FIRST = -.55f
private const val LAST = 1.55f
private const val REACH = 1.25f

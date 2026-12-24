package build.zeros.home

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosColors

/** The shapes of the list, while nothing is known of it yet. */
@Composable
internal fun HomeSkeleton(modifier: Modifier = Modifier) {
    val label = stringResource(R.string.home_loading)
    val pulse =
        rememberInfiniteTransition().animateFloat(
            initialValue = .55f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(tween(PULSE / 2, easing = EASE), RepeatMode.Reverse),
        )
    Column(
        modifier
            .clipToBounds()
            .wrapContentHeight(Alignment.Top, unbounded = true)
            .graphicsLayer { alpha = pulse.value }
            .clearAndSetSemantics { contentDescription = label },
    ) {
        for ((heading, rows) in GROUPS) {
            HeadingShape(heading, isFirst = heading == GROUPS.first().first)
            for ((name, details) in rows) RowShape(name, details)
        }
    }
}

@Composable
private fun HeadingShape(
    width: Dp,
    isFirst: Boolean,
) {
    Row(
        Modifier.padding(start = 16.dp, top = if (isFirst) 0.dp else 8.dp, end = 16.dp).height(48.dp),
        Arrangement.spacedBy(16.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.width(24.dp), Alignment.Center) { Shape(20.dp, 20.dp, 6.dp) }
        Shape(width, 11.dp)
    }
}

@Composable
private fun RowShape(
    name: Dp,
    details: Dp,
) {
    Row(
        Modifier.padding(horizontal = 16.dp).height(64.dp),
        Arrangement.spacedBy(16.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.size(24.dp, 44.dp).padding(top = 8.dp), Alignment.TopCenter) { Shape(8.dp, 8.dp, 4.dp) }
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Shape(name, 13.dp)
            Shape(details, 10.dp)
        }
    }
}

@Composable
private fun Shape(
    width: Dp,
    height: Dp,
    radius: Dp = 5.dp,
) {
    Box(Modifier.size(width, height).background(ZerosColors.border1, RoundedCornerShape(radius)))
}

/** The widths of each heading and of the two lines of its rows. */
private val GROUPS =
    listOf(
        96.dp to listOf(168.dp to 92.dp, 140.dp to 72.dp, 186.dp to 60.dp),
        48.dp to listOf(154.dp to 84.dp, 204.dp to 96.dp),
        64.dp to listOf(132.dp to 88.dp),
    )

private const val PULSE = 1_600
private val EASE = CubicBezierEasing(.42f, 0f, .58f, 1f)

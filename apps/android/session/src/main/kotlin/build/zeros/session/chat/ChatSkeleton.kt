package build.zeros.session.chat

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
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
import build.zeros.session.R
import kotlinx.coroutines.delay

/** The shapes of a chat that has never been on this phone. They stand still, and only come if it takes a moment. */
@Composable
internal fun ChatSkeleton(modifier: Modifier = Modifier) {
    var isLate by remember { mutableStateOf(false) }
    val alpha = remember { Animatable(0f) }
    LaunchedEffect(alpha) {
        delay(MOMENT)
        isLate = true
        alpha.animateTo(1f, tween(APPEAR))
    }
    if (!isLate) return
    val label = stringResource(R.string.chat_loading)
    Column(
        modifier
            .fillMaxWidth()
            .clipToBounds()
            .wrapContentHeight(Alignment.Top, unbounded = true)
            .graphicsLayer { this.alpha = alpha.value }
            .clearAndSetSemantics { contentDescription = label }
            .padding(start = 16.dp, top = 4.dp, end = 16.dp),
    ) {
        BubbleShape(228.dp, 38.dp)
        LineShapes(listOf(96.dp, 348.dp, 364.dp, 312.dp), above = 22.dp)
        LineShapes(listOf(356.dp, 338.dp, 190.dp), above = 28.dp)
        Box(Modifier.height(24.dp))
        BubbleShape(264.dp, 56.dp)
        LineShapes(listOf(112.dp, 352.dp, 330.dp, 238.dp), above = 22.dp)
    }
}

@Composable
private fun ColumnScope.BubbleShape(
    width: Dp,
    height: Dp,
) {
    Box(Modifier.align(Alignment.End).size(width, height).background(ZerosColors.bg2, RoundedCornerShape(18.dp)))
}

@Composable
private fun LineShapes(
    widths: List<Dp>,
    above: Dp,
) {
    Column(Modifier.padding(top = above), Arrangement.spacedBy(12.dp)) {
        for (width in widths) {
            Box(Modifier.size(width, 12.dp).background(ZerosColors.bg2, RoundedCornerShape(6.dp)))
        }
    }
}

private const val MOMENT = 300L
private const val APPEAR = 150

package build.zeros.design

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.material3.pulltorefresh.PullToRefreshState
import androidx.compose.material3.pulltorefresh.pullToRefresh
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

/**
 * Pulled down, the list moves away from what is above it, and the loader stands in the space between them. The loader
 * moves with the finger, and by itself while the list [isRefreshing].
 */
@Composable
public fun ZerosRefresh(
    isRefreshing: Boolean,
    onRefresh: () -> Unit,
    /** What the loader is, for people who don't see it. */
    label: String,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val state = remember { RefreshState() }
    val haptics = LocalHapticFeedback.current
    val isBusy by rememberUpdatedState(isRefreshing)
    LaunchedEffect(state) {
        snapshotFlow { state.distanceFraction >= 1 }.collect { isFar ->
            if (isFar && !isBusy) haptics.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate)
        }
    }
    Column(modifier.pullToRefresh(isRefreshing, state, threshold = THRESHOLD, onRefresh = onRefresh)) {
        Box(
            Modifier
                .fillMaxWidth()
                .layout { measurable, constraints ->
                    val space = (SPACE.toPx() * state.distanceFraction).toInt()
                    val placeable = measurable.measure(constraints.copy(minHeight = space, maxHeight = space))
                    layout(placeable.width, space) { placeable.place(0, 0) }
                }.clipToBounds()
                .wrapContentHeight(unbounded = true),
            contentAlignment = Alignment.Center,
        ) {
            if (isRefreshing) {
                ZerosLoader(
                    Modifier.semantics {
                        contentDescription = label
                        liveRegion = LiveRegionMode.Polite
                    },
                )
            } else {
                ZerosLoader(
                    time = { state.distanceFraction * PULLED_TURN },
                    modifier = Modifier.graphicsLayer { alpha = (state.distanceFraction * 2 - 1).coerceIn(0f, 1f) },
                )
            }
        }
        content()
    }
}

private class RefreshState : PullToRefreshState {
    private val fraction = Animatable(0f)

    override val distanceFraction: Float get() = fraction.value
    override val isAnimating: Boolean get() = fraction.isRunning

    override suspend fun animateToThreshold() {
        fraction.animateTo(1f, tween(CLOSING))
    }

    override suspend fun animateToHidden() {
        fraction.animateTo(0f, tween(CLOSING))
    }

    override suspend fun snapTo(targetValue: Float) {
        fraction.snapTo(targetValue)
    }
}

/** The finger moves twice as far. */
private val THRESHOLD = 40.dp
private val SPACE = 56.dp
private const val CLOSING = 300

/** How far the loader's rows move until the finger is far enough, in its milliseconds. */
private const val PULLED_TURN = 760f

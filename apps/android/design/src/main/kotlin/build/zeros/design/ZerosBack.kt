package build.zeros.design

import androidx.activity.BackEventCompat
import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * One screen, and what Back leads to. While a finger swipes back, the screen shrinks and [behind] already shows below
 * it, and a finger that turns round leaves everything as it was. A press of the Back button leads there at once.
 */
@Composable
public fun <T : Any> ZerosBack(
    current: T,
    /** Nothing leaves Back to the system. */
    behind: T?,
    onBack: () -> Unit,
    /** Off while something else on screen takes Back. */
    isEnabled: Boolean = true,
    content: @Composable (T) -> Unit,
) {
    BackLayers(
        current = current,
        behind = behind,
        isEnabled = isEnabled && behind != null,
        onBack = onBack,
        front = { swipe -> screenInFront(swipe) },
        content = content,
    )
}

/** Shows [current], with [front] on it while a finger swipes back, and below it [behind], if there is anything. */
@Composable
internal fun <T : Any> BackLayers(
    current: T,
    behind: T?,
    isEnabled: Boolean,
    onBack: () -> Unit,
    front: Modifier.(BackSwipe<T>) -> Modifier,
    alignment: Alignment = Alignment.TopStart,
    content: @Composable (T) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val swipe = remember(scope) { BackSwipe<T>(scope) }
    PredictiveBackHandler(isEnabled) { events ->
        // A press of the button comes without any events to follow.
        var hasMoved = false
        try {
            events.collect { event ->
                hasMoved = true
                swipe.move(event)
            }
        } catch (cancelled: CancellationException) {
            if (hasMoved) swipe.turnRound()
            throw cancelled
        }
        if (hasMoved) swipe.leave(current)
        onBack()
    }

    val left = swipe.left
    val top = left ?: current
    val below = if (left != null) current else behind.takeIf { swipe.isRunning }
    Box(contentAlignment = alignment) {
        // Each layer goes by its key, so what lies below stays as it is when it becomes the current one.
        for (layer in listOfNotNull(below, top).distinct()) {
            key(layer) {
                Box(
                    Modifier
                        .then(if (swipe.isRunning && layer == top) Modifier.front(swipe) else Modifier)
                        .then(if (layer == current) Modifier else Modifier.clearAndSetSemantics {}),
                ) { content(layer) }
            }
        }
    }
}

/** A swipe back, from the first touch until what it left is gone. */
internal class BackSwipe<T : Any>(
    private val scope: CoroutineScope,
) {
    private val finger = Animatable(0f)
    private val end = Animatable(0f)

    var isRunning: Boolean by mutableStateOf(false)
        private set

    /** What the person went back from, while it fades. */
    var left: T? by mutableStateOf(null)
        private set

    /** Where the finger started: -1 for the left edge of the screen, 1 for the right one, 0 without a finger. */
    var edge: Int = 0
        private set

    /** How far the finger is, from 0 to 1. */
    val progress: Float get() = finger.value

    /** How much of what the person left is gone, from 0 to 1. */
    val fade: Float get() = end.value

    suspend fun move(event: BackEventCompat) {
        left = null
        edge =
            when (event.swipeEdge) {
                BackEventCompat.EDGE_LEFT -> -1
                BackEventCompat.EDGE_RIGHT -> 1
                else -> 0
            }
        end.snapTo(0f)
        finger.snapTo(EASE.transform(event.progress))
        isRunning = true
    }

    fun turnRound() {
        finish { finger.animateTo(0f, tween(RETURN)) }
    }

    fun leave(current: T) {
        left = current
        finish { end.animateTo(1f, tween(FADE)) }
    }

    /** The next swipe stops the animation, so what follows it here never touches that swipe. */
    private fun finish(animate: suspend () -> Unit) {
        scope.launch {
            animate()
            isRunning = false
            left = null
        }
    }
}

/** A whole screen moves away from the edge that the finger came from, and its corners become round. */
private fun Modifier.screenInFront(swipe: BackSwipe<*>): Modifier =
    graphicsLayer {
        val scale = 1f - .1f * swipe.progress
        scaleX = scale
        scaleY = scale
        translationX = -swipe.edge * swipe.progress * (size.width * .05f - 8.dp.toPx())
        alpha = 1f - swipe.fade
        shape = RoundedCornerShape(CORNER * swipe.progress)
        clip = true
    }.background(ZerosColors.bg1)
        .drawWithContent {
            drawContent()
            // Both screens have the same ground, so only a line tells where the upper one ends.
            drawRoundRect(
                ZerosColors.border3,
                cornerRadius = CornerRadius(CORNER.toPx() * swipe.progress),
                style = Stroke(2.dp.toPx()),
            )
        }

/** Google's curve for this: a lot at first, less and less towards the end. */
private val EASE = CubicBezierEasing(.1f, .1f, 0f, 1f)
private val CORNER = 28.dp
private const val RETURN = 200
private const val FADE = 120

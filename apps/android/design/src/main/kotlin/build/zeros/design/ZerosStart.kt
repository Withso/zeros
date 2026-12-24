package build.zeros.design

import android.view.HapticFeedbackConstants
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.EaseOut
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalView
import kotlinx.coroutines.currentCoroutineContext

/**
 * The start of the app: the mark of the splash screen weaves once as in the Mac app, and fades away over [content],
 * which is there from the first frame. The mark waits for [isReady]. With [keepsMark], [content] has the mark at the same
 * place, so it stays still. Without [plays] at first, there is only [content].
 * It learns when the cover is gone.
 */
@Composable
public fun ZerosStart(
    plays: Boolean,
    isReady: Boolean,
    keepsMark: Boolean,
    content: @Composable (isOver: Boolean) -> Unit,
) {
    var isOver by remember { mutableStateOf(!plays) }
    val opened = remember { mutableFloatStateOf(0f) }
    Box(Modifier.fillMaxSize().background(ZerosColors.bg1)) {
        Box(
            Modifier.fillMaxSize().graphicsLayer {
                if (isOver || keepsMark) return@graphicsLayer
                val scale = StartTimes.contentScale(opened.floatValue)
                scaleX = scale
                scaleY = scale
            },
        ) { content(isOver) }
        if (!isOver) StartCover(isReady, keepsMark, opened::floatValue::set, opened::floatValue::get) { isOver = true }
    }
}

@Composable
private fun StartCover(
    isReady: Boolean,
    keepsMark: Boolean,
    setOpened: (Float) -> Unit,
    opened: () -> Float,
    onEnd: () -> Unit,
) {
    val ready by rememberUpdatedState(isReady)
    val view = LocalView.current
    val time = remember { mutableFloatStateOf(0f) }
    var isSkipped by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        // Zero when the person turned animations off.
        val isStill = currentCoroutineContext()[MotionDurationScale]?.scaleFactor == 0f
        val began = withFrameMillis { it }
        while (!isStill && !isSkipped && time.floatValue < StartTimes.LOCKED) {
            time.floatValue = withFrameMillis { (it - began).toFloat() }
        }
        time.floatValue = StartTimes.LOCKED
        if (!isStill && !isSkipped) view.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
        var hold = withFrameMillis { it }
        while (!ready || (!isSkipped && !isStill && withFrameMillis { it } - hold < StartTimes.HOLD)) {
            withFrameMillis { }
        }
        hold = withFrameMillis { it }
        while (opened() < StartTimes.OPEN) setOpened(withFrameMillis { (it - hold).toFloat() })
        onEnd()
    }
    Box(
        modifier =
            Modifier
                .fillMaxSize()
                .graphicsLayer { alpha = StartTimes.coverAlpha(opened()) }
                .background(ZerosColors.bg1)
                .pointerInput(Unit) { detectTapGestures { isSkipped = true } },
        contentAlignment = Alignment.Center,
    ) {
        ZerosMark(
            modifier =
                Modifier.graphicsLayer {
                    val scale = if (keepsMark) 1f else StartTimes.markScale(opened())
                    scaleX = scale
                    scaleY = scale
                },
            weave = { row -> StartTimes.weave(time.floatValue, row) },
        )
    }
}

/** All in milliseconds. */
internal object StartTimes {
    private const val STILL = 400f
    private const val ROW = 52f
    private const val EVERY = 132f
    private const val STEP = 104f
    const val LOCKED: Float = STILL + 3 * ROW + 3 * EVERY + STEP
    const val HOLD: Float = 100f
    private const val FADE = 180f
    const val OPEN: Float = 240f
    private val open = CubicBezierEasing(.2f, .7f, .2f, 1f)

    /** The rows go in turns to the right and to the left. */
    fun weave(
        time: Float,
        row: Int,
    ): Float = Weave.shift(time - STILL - row * ROW, EVERY, STEP) * if (row % 2 == 0) 1 else -1

    private fun faded(opened: Float) = EaseOut.transform((opened / FADE).coerceAtMost(1f))

    fun coverAlpha(opened: Float): Float = 1 - faded(opened)

    fun markScale(opened: Float): Float = 1 + .04f * faded(opened)

    fun contentScale(opened: Float): Float = .985f + .015f * open.transform((opened / OPEN).coerceAtMost(1f))
}

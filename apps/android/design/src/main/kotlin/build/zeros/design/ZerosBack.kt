package build.zeros.design

import androidx.activity.BackEventCompat
import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationVector1D
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import androidx.navigationevent.NavigationEvent
import androidx.navigationevent.NavigationEventDispatcher
import androidx.navigationevent.NavigationEventHandler
import androidx.navigationevent.NavigationEventInfo
import androidx.navigationevent.compose.LocalNavigationEventDispatcherOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch

/**
 * One screen, and what Back leads to. While a finger swipes back, the screen shrinks and [behind] already shows below
 * it, and a finger that turns round leaves everything as it was. A press of the Back button leads there at once, or as
 * Android moves from one screen to another, where [isMoving].
 */
@Composable
public fun <T : Any> ZerosBack(
    current: T,
    /** Nothing leaves Back to the system. */
    behind: T?,
    onBack: () -> Unit,
    /** Off while something else on screen takes Back. */
    isEnabled: Boolean = true,
    /** The screen can be seen through, so [behind] is always there. */
    isClear: Boolean = false,
    /** Every change moves, also the way to [current]. Not for places beside each other, as in the menu at the bottom. */
    isMoving: Boolean = false,
    content: @Composable (T) -> Unit,
) {
    val moves = if (isMoving) remember { ScreenMoves(current) } else null
    BackLayers(
        current = current,
        behind = behind,
        moves = moves,
        isEnabled = isEnabled && behind != null,
        isClear = isClear,
        onBack = onBack,
        front = { swipe -> screenInFront(swipe) },
        // What the finger holds is the brighter one.
        shade = if (isClear) 1f else SHADE,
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
    isClear: Boolean = false,
    alignment: Alignment = Alignment.TopStart,
    moves: ScreenMoves<T>? = null,
    /** How bright [behind] is as long as the swipe goes on. */
    shade: Float = 1f,
    /** The keyboard stays below it. Android would close that first. */
    isOverKeyboard: Boolean = false,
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
    if (isOverKeyboard) BackBeforeTheKeyboard(swipe, current, isEnabled, onBack)

    val left = swipe.left
    val move = moves?.follow(current, behind, isShown = left != null || swipe.isRunning)
    if (move != null) LaunchedEffect(move) { moves.run(move) }
    val top = left ?: move?.takeIf { it.isBack && !it.isFaded }?.from ?: current
    val below =
        when {
            left != null -> current
            swipe.isRunning -> behind
            move != null -> if (move.isBack) current else move.from
            else -> behind.takeIf { isClear }
        }
    Box(contentAlignment = alignment) {
        // Each layer goes by its key, so what lies below stays as it is when it becomes the current one.
        for (layer in listOfNotNull(below, top).distinct()) {
            key(layer) {
                val motion =
                    when {
                        swipe.isRunning -> if (layer == top) Modifier.front(swipe) else Modifier.shaded(swipe, shade)
                        move != null -> Modifier.moved(move, isUpper = move.isUpper(layer))
                        else -> Modifier
                    }
                Box(if (layer == current) motion else motion.outOfReach()) { content(layer) }
            }
        }
    }
}

/**
 * As in Android's own menus. A [PredictiveBackHandler] always stands behind the keyboard, and does the rest. A keyboard
 * that comes later belongs to something over the menu, such as the choice of a chat for what another app shares.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun <T : Any> BackBeforeTheKeyboard(
    swipe: BackSwipe<T>,
    current: T,
    isEnabled: Boolean,
    onBack: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val handler = remember(swipe, scope) { FirstBack(swipe, scope) }
    var hasStayed by remember(isEnabled) { mutableStateOf(true) }
    if (!WindowInsets.isImeVisible) hasStayed = false
    SideEffect {
        handler.current = current
        handler.onBack = onBack
    }
    BeforeTheKeyboard(handler, isEnabled && hasStayed)
}

/** Back before a keyboard that takes it although nobody can see it. */
@Composable
public fun ZerosBackBeforeKeyboard(
    isEnabled: Boolean,
    onBack: () -> Unit,
) {
    val now by rememberUpdatedState(onBack)
    val handler =
        remember {
            object : NavigationEventHandler<NavigationEventInfo>(NavigationEventInfo.None, isBackEnabled = false) {
                override fun onBackCompleted() = now()
            }
        }
    BeforeTheKeyboard(handler, isEnabled)
}

@Composable
private fun BeforeTheKeyboard(
    handler: NavigationEventHandler<*>,
    isEnabled: Boolean,
) {
    val dispatcher = LocalNavigationEventDispatcherOwner.current?.navigationEventDispatcher ?: return
    SideEffect { handler.isBackEnabled = isEnabled }
    DisposableEffect(dispatcher, handler) {
        dispatcher.addHandler(handler, NavigationEventDispatcher.PRIORITY_OVERLAY)
        onDispose { handler.remove() }
    }
}

private class FirstBack<T : Any>(
    private val swipe: BackSwipe<T>,
    private val scope: CoroutineScope,
) : NavigationEventHandler<NavigationEventInfo>(NavigationEventInfo.None, isBackEnabled = false) {
    var current: T? = null
    var onBack: () -> Unit = {}

    /** A press of the button comes without. */
    private var hasMoved = false

    override fun onBackStarted(event: NavigationEvent) {
        hasMoved = false
    }

    override fun onBackProgressed(event: NavigationEvent) {
        hasMoved = true
        // At once, so the end of the swipe never overtakes it.
        scope.launch(start = CoroutineStart.UNDISPATCHED) { swipe.move(BackEventCompat(event)) }
    }

    override fun onBackCancelled() {
        if (hasMoved) swipe.turnRound()
        hasMoved = false
    }

    override fun onBackCompleted() {
        if (hasMoved) current?.let(swipe::leave)
        hasMoved = false
        onBack()
    }
}

/** What moves when another screen takes the place of one. */
internal class ScreenMove<T : Any>(
    val from: T,
    val isBack: Boolean,
) {
    /** In milliseconds since it began. */
    val time: Animatable<Float, AnimationVector1D> = Animatable(0f)

    /** The one that leaves lies on what it leads to, and a new one lies on the one before. */
    fun isUpper(layer: T): Boolean = (layer == from) == isBack

    /** Nothing is left to see of the upper screen that goes away. */
    val isFaded: Boolean by derivedStateOf { isBack && time.value >= LEAVE_AFTER + MOVE_FADE }
}

/** Nobody means a screen that is on its way out or still below, not even where the one above it takes no touches. */
private fun Modifier.outOfReach(): Modifier =
    clearAndSetSemantics {}.pointerInput(Unit) {
        awaitPointerEventScope {
            while (true) awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() }
        }
    }

/** Notices when the current screen is another one, except after a swipe, which has shown the way itself. */
internal class ScreenMoves<T : Any>(
    first: T,
) {
    private var shown = first
    private var move: ScreenMove<T>? by mutableStateOf(null)

    fun follow(
        current: T,
        behind: T?,
        isShown: Boolean,
    ): ScreenMove<T>? {
        if (current != shown) {
            move = if (isShown) null else ScreenMove(shown, isBack = behind != shown)
            shown = current
        }
        return move
    }

    suspend fun run(move: ScreenMove<T>) {
        move.time.animateTo(MOVE.toFloat(), tween(MOVE, easing = LinearEasing))
        if (this.move == move) this.move = null
    }
}

/** The motion that Android itself has between two screens: both go a tenth of the way, and the upper one fades. */
private fun Modifier.moved(
    move: ScreenMove<*>,
    isUpper: Boolean,
): Modifier =
    graphicsLayer {
        val time = move.time.value
        val way = MOVE_EASE.transform(time / MOVE)
        // How far this screen is from its place: 0 is on it, 1 the whole way beside it.
        val distance = if (isUpper != move.isBack) 1f - way else way
        translationX = (if (isUpper) 1f else -1f) * distance * size.width * WAY
        if (isUpper) {
            alpha =
                if (move.isBack) {
                    1f - ((time - LEAVE_AFTER) / MOVE_FADE).coerceIn(0f, 1f)
                } else {
                    ((time - ENTER_AFTER) / MOVE_FADE).coerceIn(0f, 1f)
                }
        }
    }.drawBehind {
        // Its ground reaches further to the side, so nothing of the lower screen shows beside it.
        drawRect(ZerosColors.bg1, Offset(-size.width * WAY, 0f), Size(size.width * (1f + WAY), size.height))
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

/** What lies below is darker, until what the person left fades. */
private fun Modifier.shaded(
    swipe: BackSwipe<*>,
    shade: Float,
): Modifier = if (shade == 1f) this else graphicsLayer { alpha = shade + (1f - shade) * swipe.fade }

/** Google's curve for this: a lot at first, less and less towards the end. */
private val EASE = CubicBezierEasing(.1f, .1f, 0f, 1f)
private val CORNER = 28.dp
private const val SHADE = .55f
private const val RETURN = 200
private const val FADE = 120

/** All of it in milliseconds, from Android's own `activity_open_enter` and `activity_close_exit`. */
private const val MOVE = 450
private const val MOVE_FADE = 83f
private const val ENTER_AFTER = 50
private const val LEAVE_AFTER = 35

/** As a share of the screen. */
private const val WAY = .1f

/** Android's `fast_out_extra_slow_in`: two curves that meet after a sixth of the time, at two fifths of the way. */
private val MOVE_EASE =
    Easing { time ->
        if (time < MEET_TIME) {
            MEET_WAY * TO_MEET.transform(time / MEET_TIME)
        } else {
            MEET_WAY + (1f - MEET_WAY) * FROM_MEET.transform((time - MEET_TIME) / (1f - MEET_TIME))
        }
    }
private val TO_MEET = CubicBezierEasing(.3f, 0f, .8f, .15f)
private val FROM_MEET = CubicBezierEasing(.05f, .7f, .1f, 1f)
private const val MEET_TIME = 1f / 6f
private const val MEET_WAY = .4f

package build.zeros.session.chat

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.rememberScrollable2DState
import androidx.compose.foundation.gestures.scrollable2D
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.ScrollAxisRange
import androidx.compose.ui.semantics.horizontalScrollAxisRange
import androidx.compose.ui.semantics.scrollBy
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.verticalScrollAxisRange
import androidx.compose.ui.unit.Constraints
import kotlin.math.ceil

/**
 * Lines that may be longer and more than the screen has room for. One finger moves them in every direction, and two
 * make them larger. Only the lines on the screen are laid out, so every line has to be as wide as the longest one.
 */
@Composable
internal fun MovingPane(
    modifier: Modifier = Modifier,
    /** The line at the top. */
    first: Int = 0,
    contentPadding: PaddingValues = PaddingValues(),
    lines: LazyListScope.() -> Unit,
) {
    val list = rememberLazyListState(maxOf(first, 0))
    val view = rememberSaveable(list, saver = PaneView.saver(list)) { PaneView(list) }
    val finger = rememberScrollable2DState { view.move(it) }
    LeftToRight {
        Box(
            modifier
                .fillMaxSize()
                .clipToBounds()
                .semantics {
                    horizontalScrollAxisRange = ScrollAxisRange({ view.left }, { view.farthest })
                    verticalScrollAxisRange = ScrollAxisRange({ view.top }, { view.top + if (view.isAtEnd) 0f else 1f })
                    scrollBy { x, y -> view.move(Offset(-x, -y)) != Offset.Zero }
                }.scrollable2D(finger)
                .pointerInput(view) { detectTwoFingers(view::enlarge) },
        ) {
            LazyColumn(
                // It stays as small as the part of it that can be seen, and only its picture grows.
                Modifier.layout { measurable, constraints ->
                    val zoom = view.zoom
                    val width = constraints.maxWidth / zoom
                    val pane =
                        measurable.measure(
                            Constraints(
                                minWidth = width.toInt(),
                                maxHeight = ceil(constraints.maxHeight / zoom).toInt(),
                            ),
                        )
                    view.measured(pane.width.toFloat(), constraints.maxWidth.toFloat())
                    layout(constraints.maxWidth, constraints.maxHeight) {
                        pane.placeWithLayer(0, 0) {
                            scaleX = zoom
                            scaleY = zoom
                            translationX = -view.left * zoom
                            transformOrigin = TransformOrigin(0f, 0f)
                        }
                    }
                },
                state = list,
                contentPadding = contentPadding,
                userScrollEnabled = false,
                content = lines,
            )
        }
    }
}

/** Which part of the lines the screen shows, in the size that the lines have without any zoom. */
@Stable
private class PaneView(
    private val list: LazyListState,
    zoom: Float = 1f,
    left: Float = 0f,
) {
    var zoom by mutableFloatStateOf(zoom)
        private set

    private var place by mutableFloatStateOf(left)
    private var content by mutableFloatStateOf(0f)
    private var screen by mutableFloatStateOf(0f)

    val farthest: Float get() = (content - screen / zoom).coerceAtLeast(0f)
    val left: Float get() = place.coerceAtMost(farthest)
    val top: Float get() = list.firstVisibleItemIndex + list.firstVisibleItemScrollOffset / LINE
    val isAtEnd: Boolean get() = !list.canScrollForward

    fun measured(
        content: Float,
        screen: Float,
    ) {
        this.content = content
        this.screen = screen
    }

    /** Follows a finger, and says how far that was possible. */
    fun move(by: Offset): Offset {
        val before = left
        place = (before - by.x / zoom).coerceIn(0f, farthest)
        val down = list.dispatchRawDelta(-by.y / zoom)
        return Offset((before - place) * zoom, -down * zoom)
    }

    /** What lies between the fingers stays there. */
    fun enlarge(
        middle: Offset,
        by: Float,
        move: Offset,
    ) {
        val before = zoom
        zoom = (before * by).coerceIn(1f, LARGEST)
        move(move - (middle / before - middle / zoom) * zoom)
    }

    companion object {
        fun saver(list: LazyListState) =
            listSaver<PaneView, Float>({ listOf(it.zoom, it.left) }) { (zoom, left) -> PaneView(list, zoom, left) }

        const val LARGEST = 4f

        /** Larger than any line, so that the place never seems to go back. */
        const val LINE = 100_000f
    }
}

/** What two fingers do: around which point, how much larger, and where they move. One finger is left to others. */
internal suspend fun PointerInputScope.detectTwoFingers(onChange: (middle: Offset, by: Float, move: Offset) -> Unit) {
    awaitEachGesture {
        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        do {
            val event = awaitPointerEvent(PointerEventPass.Initial)
            if (event.changes.count { it.pressed } > 1) {
                val middle = event.calculateCentroid(useCurrent = false)
                if (middle.isSpecified) onChange(middle, event.calculateZoom(), event.calculatePan())
                for (change in event.changes) change.consume()
            }
        } while (event.changes.any { it.pressed })
    }
}

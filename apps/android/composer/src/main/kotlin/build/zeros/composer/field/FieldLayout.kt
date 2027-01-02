package build.zeros.composer.field

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.util.lerp
import build.zeros.design.ZerosType

/** How far the field is on its way. Both go from 0 to 1. */
internal class FieldWay(
    /** From the one line at rest to open. */
    val open: () -> Float,
    /** From open to the whole height. */
    val tall: () -> Float,
)

/** What stands where in the open field. On a page of its own it has more room around the words than below a chat. */
internal class FieldRoom(
    val corner: Dp,
    /** From the edge to the words. */
    val side: Dp,
    val above: Dp,
    /** Above words that stand below a tile. */
    val belowTiles: Dp,
    val below: Dp,
    /** From the edge to the first and to the last button. */
    val edge: Dp,
    val plus: Dp,
    val microphone: Dp,
) {
    companion object {
        val InChat =
            FieldRoom(
                corner = 22.dp,
                side = 16.dp,
                above = 12.dp,
                belowTiles = 12.dp,
                below = 6.dp,
                edge = 0.dp,
                plus = 44.dp,
                microphone = 40.dp,
            )
        val OnPage =
            FieldRoom(
                corner = 28.dp,
                side = 19.dp,
                above = 16.dp,
                belowTiles = 13.dp,
                below = 9.dp,
                edge = 4.dp,
                plus = 46.dp,
                microphone = 42.dp,
            )
    }
}

/**
 * The places of the field. At rest the words stand between + and the microphone. Open, they have a line of their own and
 * the buttons a row below them. Every part stays the same one all the time, so the cursor isn't lost on the way. What is
 * there only when the field is open has to be there on the [way], too.
 */
@Composable
internal fun FieldLayout(
    way: FieldWay,
    place: FieldRoom,
    isTall: Boolean,
    /** Whether the [restLine] says something. */
    isWritten: Boolean,
    hasStop: Boolean,
    /** Whether [send] is there at rest, too. */
    isSendAtRest: Boolean,
    showMicrophone: Boolean,
    showSend: Boolean,
    head: @Composable () -> Unit,
    tiles: @Composable () -> Unit,
    words: @Composable () -> Unit,
    /** What stands for the words at rest. */
    restLine: @Composable () -> Unit,
    grow: @Composable () -> Unit,
    plus: @Composable () -> Unit,
    controls: @Composable () -> Unit,
    microphone: @Composable () -> Unit,
    stop: @Composable () -> Unit,
    send: @Composable () -> Unit,
    modifier: Modifier = Modifier,
) {
    val parts =
        listOf<@Composable () -> Unit>(
            { Column { head() } },
            tiles,
            words,
            restLine,
            grow,
            plus,
            controls,
            microphone,
            stop,
            send,
        )
    // How high the words were before the field took the whole height.
    val lowWords = remember { mutableIntStateOf(0) }
    Layout(
        contents =
            parts.map { part ->
                { Box(propagateMinConstraints = true) { part() } }
            },
        modifier,
    ) { found, room ->
        val all = found.map { it.single() }
        val open = way.open()
        val (headPart, tilesPart, wordsPart, linePart, growPart) = all
        val (plusPart, controlsPart, micPart, stopPart, sendPart) = all.drop(PARTS_ABOVE)
        val edge = 1.dp.roundToPx()
        val width = room.maxWidth - 2 * edge
        val free = Constraints(maxWidth = width)

        fun buttonsAt(progress: Float) = Buttons(this, place, progress, hasStop, isSendAtRest, showMicrophone, showSend)
        val buttons = buttonsAt(open)
        val plusPlace = plusPart.measure(buttons.of(buttons.plus))
        val micPlace = micPart.measure(buttons.of(buttons.microphone))
        val stopPlace = stopPart.measure(buttons.of(buttons.stop))
        val sendPlace = sendPart.measure(free)

        val line = 24.sp.roundToPx()
        val restHeight = maxOf(48.dp.roundToPx(), line + 2 * PADDING.roundToPx())
        val restStart = edge + Buttons.PLUS_AT_REST.roundToPx()
        val restRoom = maxOf(width - Buttons.PLUS_AT_REST.roundToPx() - buttonsAt(0f).end, 0)
        val linePlace = linePart.measure(Constraints.fixed(restRoom, line))

        /** From the end, one after the other. */
        fun Placeable.PlacementScope.placeEnd(
            middle: Int,
            sendAlpha: Float,
        ) {
            val last = room.maxWidth - edge - buttons.edge
            var end = last - buttons.behind
            sendPlace.placeRelativeWithLayer(
                // It has its place at once, and only the others make room for it.
                last - sendPlace.width,
                middle - sendPlace.height / 2,
            ) { alpha = sendAlpha }
            end -= buttons.send
            for (part in listOf(stopPlace, micPlace)) {
                end -= part.width
                part.placeRelative(end, middle - part.height / 2)
            }
        }

        if (open == 0f) {
            val text = wordsPart.measure(Constraints(minWidth = restRoom, maxWidth = restRoom, maxHeight = line))
            return@Layout layout(room.maxWidth, restHeight) {
                plusPlace.placeRelative(edge, (restHeight - plusPlace.height) / 2)
                text.placeRelative(restStart, (restHeight - text.height) / 2)
                linePlace.placeRelative(restStart, (restHeight - text.height) / 2)
                placeEnd(restHeight / 2, if (isSendAtRest) 1f else 0f)
            }
        }

        val top = listOf(headPart, tilesPart).map { it.measure(free) }
        val growPlace = growPart.measure(free)
        val controlsStart = (place.edge + place.plus).roundToPx()
        val rowRoom = width - controlsStart - buttonsAt(1f).end
        val controlsPlace = controlsPart.measure(Constraints(maxWidth = maxOf(rowRoom, 0)))
        // Larger words keep the room above and below them, and the buttons keep their size.
        val rowHeight =
            maxOf(
                48.dp.roundToPx(),
                controlsPlace.height,
                ZerosType.small.lineHeight.roundToPx() + 2 * PADDING.roundToPx(),
            )

        val side = place.side.roundToPx()
        val textWidth = width - side - if (growPlace.width > 0) growPlace.width else side
        val above = (if (top.last().height > 0) place.belowTiles else place.above).roundToPx()
        val below = place.below.roundToPx()
        val taken = 2 * edge + top.sumOf { it.height } + above + below + rowHeight
        val textRoom = if (room.hasBoundedHeight) maxOf(room.maxHeight - taken, line) else Constraints.Infinity
        val tall = if (textRoom == Constraints.Infinity) 0f else way.tall()
        val text =
            wordsPart.measure(
                if (isTall && textRoom != Constraints.Infinity) {
                    Constraints.fixed(textWidth, lerp(minOf(lowWords.intValue, textRoom), textRoom, tall))
                } else {
                    Constraints(minWidth = textWidth, maxWidth = textWidth, maxHeight = textRoom)
                },
            )
        if (!isTall) lowWords.intValue = text.height
        val textHeight = if (isTall || tall == 0f) text.height else lerp(text.height, textRoom, tall)
        val height = lerp(restHeight, taken + textHeight, open)
        layout(room.maxWidth, height) {
            // The words leave their place before others come there.
            val late = ((open - COMES_AT) / (1 - COMES_AT)).coerceIn(0f, 1f)
            var y = edge
            for (part in top) {
                part.placeRelativeWithLayer(edge, y) { alpha = late }
                y += part.height
            }
            growPlace.placeRelativeWithLayer(
                room.maxWidth - edge - growPlace.width - 1.dp.roundToPx(),
                y + 1.dp.roundToPx(),
            ) { alpha = late }
            val textStart = lerp(restStart, edge + side, open)
            val textTop = lerp((restHeight - line) / 2, y + above, open)
            val middle = height - lerp(restHeight / 2, edge + rowHeight / 2, open)
            if (open == 1f || !isWritten) {
                text.placeRelative(textStart, textTop)
            } else {
                // The first line is there all the time, and the others come where the row has left.
                val shown = maxOf(line, middle - rowHeight / 2 - textTop)
                text.placeRelativeWithLayer(textStart, textTop) {
                    alpha = open
                    shape = Upper(shown)
                    clip = true
                }
            }
            if (open < 1f) linePlace.placeRelativeWithLayer(textStart, textTop) { alpha = 1 - open }

            plusPlace.placeRelative(edge + buttons.edge, middle - plusPlace.height / 2)
            controlsPlace.placeRelativeWithLayer(
                edge + controlsStart,
                middle - controlsPlace.height / 2,
            ) { alpha = late }
            placeEnd(middle, if (isSendAtRest) 1f else late)
        }
    }
}

/** How wide the buttons are on the way. They stand a little closer when the field is open. */
private class Buttons(
    private val scope: MeasureScope,
    place: FieldRoom,
    private val open: Float,
    hasStop: Boolean,
    isSendAtRest: Boolean,
    showMicrophone: Boolean,
    showSend: Boolean,
) {
    val edge = between(0.dp, place.edge)
    val plus = between(PLUS_AT_REST, place.plus)
    val microphone = if (showMicrophone) between(44.dp, place.microphone) else 0
    val stop = if (hasStop) between(44.dp, 42.dp) else 0
    val send = if (showSend) between(if (isSendAtRest) SEND else 0.dp, SEND) else 0

    /** The microphone alone leaves 2 more. */
    val behind = between(if (isSendAtRest) 0.dp else 2.dp, 0.dp)
    val end = microphone + stop + send + behind + edge

    fun of(width: Int) = Constraints(minWidth = width, maxWidth = width)

    private fun between(
        atRest: Dp,
        whenOpen: Dp,
    ) = with(scope) { lerp(atRest, whenOpen, open).roundToPx() }

    companion object {
        val PLUS_AT_REST = 46.dp
        private val SEND = 44.dp
    }
}

/** The upper part of something, so [height] of it can be seen. */
private class Upper(
    private val height: Int,
) : Shape {
    override fun createOutline(
        size: Size,
        layoutDirection: LayoutDirection,
        density: Density,
    ) = Outline.Rectangle(Rect(0f, 0f, size.width, minOf(size.height, height.toFloat())))
}

private const val PARTS_ABOVE = 5
private val PADDING = 12.dp

/** How far the field is open when its other parts begin to show. */
private const val COMES_AT = .3f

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

/**
 * The places of the field. At rest the words stand between + and the microphone. Open, they have a line of their own and
 * the buttons a row below them. Every part stays the same one all the time, so the cursor isn't lost on the way. What is
 * there only when the field is open has to be there on the [way], too.
 */
@Composable
internal fun FieldLayout(
    way: FieldWay,
    isTall: Boolean,
    /** Whether the [restLine] says something. */
    isWritten: Boolean,
    hasStop: Boolean,
    /** Whether [send] is there at rest, too. */
    isSendAtRest: Boolean,
    /** Whether the row has no room for the mode. */
    onNarrow: (Boolean) -> Unit,
    head: @Composable () -> Unit,
    tiles: @Composable () -> Unit,
    words: @Composable () -> Unit,
    /** What stands for the words at rest. */
    restLine: @Composable () -> Unit,
    grow: @Composable () -> Unit,
    plus: @Composable () -> Unit,
    agent: @Composable () -> Unit,
    mode: @Composable () -> Unit,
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
            agent,
            mode,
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
        val (plusPart, agentPart, modePart, micPart, stopPart) = all.drop(PARTS_ABOVE)
        val sendPart = all.last()
        val edge = 1.dp.roundToPx()
        val width = room.maxWidth - 2 * edge
        val free = Constraints(maxWidth = width)
        val buttons = Buttons(this, open, hasStop, isSendAtRest)
        val plusPlace = plusPart.measure(buttons.of(buttons.plus))
        val micPlace = micPart.measure(buttons.of(buttons.microphone))
        val stopPlace = stopPart.measure(buttons.of(buttons.stop))
        val sendPlace = sendPart.measure(free)

        val line = 24.sp.roundToPx()
        val restHeight = maxOf(48.dp.roundToPx(), line + 2 * PADDING.roundToPx())
        val restStart = edge + Buttons.PLUS_AT_REST.roundToPx()
        val restRoom = maxOf(width - Buttons.PLUS_AT_REST.roundToPx() - Buttons(this, 0f, hasStop, isSendAtRest).end, 0)
        val linePlace = linePart.measure(Constraints.fixed(restRoom, line))

        /** From the end, one after the other. */
        fun Placeable.PlacementScope.placeEnd(
            middle: Int,
            sendAlpha: Float,
        ) {
            var end = room.maxWidth - edge - buttons.behind
            sendPlace.placeRelativeWithLayer(
                // It has its place at once, and only the others make room for it.
                room.maxWidth - edge - sendPlace.width,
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
        val rowRoom = width - Buttons.PLUS_OPEN.roundToPx() - Buttons(this, 1f, hasStop, isSendAtRest).end
        val modeWidth = modePart.maxIntrinsicWidth(Constraints.Infinity)
        val isNarrow = agentPart.maxIntrinsicWidth(Constraints.Infinity) + modeWidth > rowRoom
        val stack = isNarrow && modeWidth > 0 && fontScale > 1f
        onNarrow(isNarrow && modeWidth > 0 && !stack)
        val modePlace =
            when {
                stack -> modePart.measure(Constraints(maxWidth = rowRoom.coerceAtLeast(0)))
                isNarrow -> null
                else -> modePart.measure(free)
            }
        val beside = if (stack) 0 else modePlace?.width ?: 0
        val agentPlace = agentPart.measure(Constraints(maxWidth = maxOf(rowRoom - beside, 0)))
        // Larger words keep the room above and below them, and the buttons keep their size.
        val rowHeight =
            maxOf(
                48.dp.roundToPx(),
                agentPlace.height + if (stack) checkNotNull(modePlace).height else 0,
                ZerosType.small.lineHeight.roundToPx() + 2 * PADDING.roundToPx(),
            )

        val side = 16.dp.roundToPx()
        val textWidth = width - side - if (growPlace.width > 0) growPlace.width else side
        val above = PADDING.roundToPx()
        val below = 6.dp.roundToPx()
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

            plusPlace.placeRelative(edge, middle - plusPlace.height / 2)
            var x = edge + Buttons.PLUS_OPEN.roundToPx()
            var topOfButton = middle - rowHeight / 2
            for (part in listOfNotNull(agentPlace, modePlace)) {
                val buttonY = if (stack) topOfButton else middle - part.height / 2
                part.placeRelativeWithLayer(x, buttonY) { alpha = late }
                if (stack) topOfButton += part.height else x += part.width
            }
            placeEnd(middle, if (isSendAtRest) 1f else late)
        }
    }
}

/** How wide the buttons are on the way. They stand a little closer when the field is open. */
private class Buttons(
    private val scope: MeasureScope,
    private val open: Float,
    hasStop: Boolean,
    isSendAtRest: Boolean,
) {
    val plus = between(PLUS_AT_REST, PLUS_OPEN)
    val microphone = between(44.dp, 40.dp)
    val stop = if (hasStop) between(44.dp, 42.dp) else 0
    val send = between(if (isSendAtRest) SEND else 0.dp, SEND)

    /** The microphone alone leaves 2 more. */
    val behind = between(if (isSendAtRest) 0.dp else 2.dp, 0.dp)
    val end = microphone + stop + send + behind

    fun of(width: Int) = Constraints(minWidth = width, maxWidth = width)

    private fun between(
        atRest: Dp,
        whenOpen: Dp,
    ) = with(scope) { lerp(atRest, whenOpen, open).roundToPx() }

    companion object {
        val PLUS_AT_REST = 46.dp
        val PLUS_OPEN = 44.dp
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

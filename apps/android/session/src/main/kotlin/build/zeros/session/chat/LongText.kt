package build.zeros.session.chat

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.LayoutDirection
import kotlin.math.roundToInt

/**
 * Where the lines of a text begin and end, so that a list can take out only those on screen. The empty lines at its end
 * are left out, and a line of unusual length counts as several.
 */
internal fun linesOf(text: CharSequence): List<TextRange> {
    var end = text.length
    while (end > 0 && text[end - 1] == '\n') end--
    if (end == 0) return emptyList()
    val lines = mutableListOf<TextRange>()
    var start = 0
    for (index in 0..end) {
        if (index == end || text[index] == '\n') {
            lines += TextRange(start, index)
            start = index + 1
        } else if (index - start >= LONGEST_LINE && !text[index].isLowSurrogate()) {
            lines += TextRange(start, index)
            start = index
        }
    }
    return lines
}

/** A tab would be drawn as wide as one narrow letter. */
internal fun String.withoutTabs(): String {
    if ('\t' !in this) return this
    var column = 0
    return buildString(length + 16) {
        for (char in this@withoutTabs) {
            if (char == '\t') {
                val spaces = TAB - column % TAB
                repeat(spaces) { append(' ') }
                column += spaces
            } else {
                append(char)
                column = if (char == '\n') 0 else column + 1
            }
        }
    }
}

/** Code reads from the left everywhere. */
@Composable
internal fun LeftToRight(content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr, content)
}

/** How many letters of the typeface for code a line takes. The signs of East Asia are twice as wide. */
internal fun CharSequence.columns(range: TextRange = TextRange(0, length)): Int =
    range.length + (range.start until range.end).count { this[it] >= WIDE }

/**
 * For the text at [index] in a list of lines. A text is rounded up to whole pixels, so after a hundred of them the next
 * one would stand far too low. Here every line begins where it does in one long text.
 */
internal fun Modifier.lineAt(
    index: Int,
    style: TextStyle,
): Modifier =
    layout { measurable, constraints ->
        val text = measurable.measure(constraints)
        val line = style.lineHeight.toPx()
        // One that needs more lines, or higher ones, keeps its height.
        val isRounded = text.height - line in 0f..<1f
        val height = if (isRounded) ((index + 1) * line).roundToInt() - (index * line).roundToInt() else text.height
        layout(text.width, height) { text.place(0, height - text.height) }
    }

/** Keeps the end of a list in sight while [content] grows, as long as the person is there and holds it still. */
@Composable
internal fun FollowEnd(
    state: LazyListState,
    count: Int,
    content: Any,
) {
    val seen = remember(state) { LastSeen(content) }
    // It runs before the list is laid out again, so the state still says where the person was before.
    SideEffect {
        if (seen.content === content) return@SideEffect
        seen.content = content
        if (count > 0 && !state.canScrollForward && !state.isScrollInProgress) {
            state.requestScrollToItem(count - 1, scrollOffset = BEYOND)
        }
    }
}

private class LastSeen(
    var content: Any,
)

/** Longer than any line, in pixels, so the list stops at its end. */
private const val BEYOND = 1_000_000

internal const val LONGEST_LINE: Int = 1_000
private const val TAB = 4
private const val WIDE = '\u1100'

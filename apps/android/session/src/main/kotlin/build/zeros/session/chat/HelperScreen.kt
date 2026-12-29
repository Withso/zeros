package build.zeros.session.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.layout.layout
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.Helper
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/**
 * One helper agent on its own page: what it was told to do, and below it what it did and wrote, as in a chat. The page
 * is one place of the chat's `ZerosBack`.
 */
@Composable
public fun HelperScreen(
    helper: Helper,
    /** The title of the chat that sent it out. */
    chat: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    state: LazyListState = rememberLazyListState(),
    /** Draws one item from one side of the screen to the other, as the chat does. */
    draw: @Composable (ChatItem) -> Unit,
) {
    val lines =
        remember(helper.items) { helper.items.flatMap { it.lines(it.id, Gap.Blocks) }.keyed(ShownLine::key) }
    val task =
        remember(helper.task) {
            helper.task
                ?.takeIf { it.isNotBlank() }
                ?.let(::piecesOf)
                .orEmpty()
        }
    FollowEnd(state, task.size + lines.size, helper.items)
    Column(modifier.fillMaxSize().background(ZerosColors.bg1)) {
        PageBar(
            title = helper.name,
            onLeave = onBack,
            details = { PageDetails(stringResource(R.string.chat_helper_of, chat)) },
        )
        LazyColumn(
            Modifier
                .weight(1f)
                .align(Alignment.CenterHorizontally)
                .widthIn(max = READABLE)
                .fillMaxWidth(),
            state,
            PaddingValues(
                top = 4.dp,
                bottom = 12.dp + WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding(),
            ),
        ) {
            items(task.size, contentType = { "task" }) { TaskPiece(task[it], it == 0, it == task.lastIndex) }
            itemsIndexed(lines, { _, (key) -> "item $key" }, { _, (_, line) -> line.kind }) { index, (_, line) ->
                val isFirst = index == 0 && task.isEmpty()
                Box(Modifier.padding(top = if (isFirst) 0.dp else gap(line.gap))) {
                    CompositionLocalProvider(LocalCutLists provides line.part?.cutLists.orEmpty()) {
                        draw(line.part?.said ?: line.item)
                    }
                }
            }
        }
    }
}

/** What the helper was told to do. Its pieces stand below each other without a space and look like one box. */
@Composable
private fun TaskPiece(
    text: String,
    isFirst: Boolean,
    isLast: Boolean,
) {
    val shape = RoundedCornerShape(CORNER)
    // Each piece is a whole box, of which the ends that belong to no end of the task are cut away.
    val above = if (isFirst) 0.dp else CORNER
    val below = if (isLast) 0.dp else CORNER
    Text(
        text.withShortWords(),
        Modifier
            .padding(horizontal = 16.dp)
            .fillMaxWidth()
            .clipToBounds()
            .without(above, below)
            .background(ZerosColors.bg3, shape)
            .border(1.dp, ZerosColors.border2, shape)
            .padding(horizontal = 15.dp)
            .padding(top = if (isFirst) 13.dp else above, bottom = if (isLast) 13.dp else below),
        ZerosColors.fg2,
        style = ZerosType.text.copy(lineHeight = 22.sp),
    )
}

/** Takes less room than it needs, so [above] and [below] it something stands out. */
private fun Modifier.without(
    above: Dp,
    below: Dp,
): Modifier =
    layout { measurable, constraints ->
        val box = measurable.measure(constraints)
        layout(box.width, box.height - above.roundToPx() - below.roundToPx()) { box.place(0, -above.roundToPx()) }
    }

/**
 * A long text in pieces, so that a list lays out only those near the screen. A piece ends where a line does once it has
 * [ENOUGH] letters, and in a line of unusual length after a word.
 */
private fun piecesOf(text: String): List<String> {
    val pieces = mutableListOf<String>()
    var start = 0
    while (start <= text.length) {
        val line = text.indexOf('\n', start + ENOUGH).let { if (it < 0) text.length else it }
        val most = start + MOST
        val end =
            when {
                line <= most -> line
                text.lastIndexOf(' ', most) > start -> text.lastIndexOf(' ', most)
                text[most].isLowSurrogate() -> most - 1
                else -> most
            }
        pieces += text.substring(start, end)
        // What stood between the two pieces is seen as the end of a line.
        start = if (end == text.length || text[end] == '\n' || text[end] == ' ') end + 1 else end
    }
    return pieces
}

private val CORNER = 16.dp
private const val ENOUGH = 2_000
private const val MOST = 8_000

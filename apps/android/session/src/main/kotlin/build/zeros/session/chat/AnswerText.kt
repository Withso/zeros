package build.zeros.session.chat

import android.content.ClipData
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.text.selection.SelectionState
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Item
import build.zeros.core.markdown.Target
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.session.R

/** What a tap on a part of an answer does, and where its pictures come from. */
@Immutable
public class AnswerActions(
    internal val open: (Target) -> Unit,
    /** Shows a table, code or the numbers of a chart alone on the screen. */
    internal val openWide: (Block) -> Unit,
    internal val openPicture: (Block.Picture) -> Unit,
    internal val pictures: Pictures,
)

/** What the agent wrote, from top to bottom. */
@Composable
public fun AnswerText(
    blocks: List<Block>,
    actions: AnswerActions,
    modifier: Modifier = Modifier,
    /** Set while the person selects words. The selection never leaves this answer. */
    selection: SelectionState? = null,
) {
    // Code stays where it was moved to when the selection begins or ends.
    val content =
        remember {
            movableContentOf<List<Block>, AnswerActions> { shown, tapped ->
                Column(verticalArrangement = Arrangement.spacedBy(gap(Gap.Blocks))) {
                    for (block in shown) AnswerBlock(block, tapped, Look(style = BODY.closer()))
                }
            }
        }
    Box(modifier) {
        if (selection == null) {
            content(blocks, actions)
        } else {
            Selectable(selection) { content(blocks, actions) }
        }
    }
}

/** How plain words look inside a block. */
@Immutable
private data class Look(
    val style: TextStyle,
    val color: Color = ZerosColors.fg1,
    /** How many lists this stands in. */
    val depth: Int = 0,
)

@Composable
private fun AnswerBlock(
    block: Block,
    actions: AnswerActions,
    look: Look,
    modifier: Modifier = Modifier,
) {
    when (block) {
        is Block.Paragraph -> {
            AnswerWords(block.words, look.style, look.color, actions.open, modifier)
        }

        is Block.Heading -> {
            val style = if (block.level <= 2) HEADING else SMALL_HEADING
            AnswerWords(block.words, style.closer(), look.color, actions.open, modifier.semantics { heading() })
        }

        is Block.Items -> {
            AnswerItems(block, actions, look, modifier)
        }

        is Block.Quote -> {
            Column(modifier.quoteBar().padding(start = 14.dp), Arrangement.spacedBy(14.dp)) {
                for (inside in block.blocks) AnswerBlock(inside, actions, look.copy(color = ZerosColors.fg2))
            }
        }

        is Block.Code -> {
            CodeBox(block, { actions.openWide(block) }, modifier)
        }

        is Block.Table -> {
            TableBox(block, actions.open, { actions.openWide(block) }, modifier)
        }

        is Block.Chart -> {
            ChartBox(block, { actions.openWide(block) }, modifier)
        }

        is Block.Picture -> {
            PictureBox(block, actions.pictures, { actions.openPicture(block) }, modifier)
        }

        Block.Line -> {
            HorizontalDivider(modifier, 1.dp, ZerosColors.border2)
        }
    }
}

private fun Modifier.quoteBar(): Modifier =
    drawBehind {
        val width = 2.dp.toPx()
        val left = if (layoutDirection == LayoutDirection.Ltr) 0f else size.width - width
        drawRect(ZerosColors.border4, Offset(left, 0f), Size(width, size.height))
    }

@Composable
private fun AnswerItems(
    list: Block.Items,
    actions: AnswerActions,
    look: Look,
    modifier: Modifier,
) {
    // All parts of a list that is cut look like one.
    val cut = LocalCutLists.current.firstOrNull { it.here == list }
    val hasBoxes = cut?.hasBoxes ?: list.hasBoxes
    val first = list.first
    val em = look.style.fontSize.asDp()
    val longest = if (first == null) null else cut?.longest ?: (first + list.items.size - 1L)
    val lead = if (longest == null) dotPlace(em) else numberPlace(longest, look.style, em)
    Column(modifier, Arrangement.spacedBy(gap(if (hasBoxes) Gap.TickedEntries else Gap.Entries))) {
        list.items.forEachIndexed { index, item ->
            val isDone = item.isDone
            when {
                isDone != null -> {
                    val color = if (isDone) ZerosColors.fg2 else look.color
                    AnswerItem(item, 30.dp, actions, look.copy(color = color, style = TICKED)) { Tick(isDone) }
                }

                first != null -> {
                    AnswerItem(item, lead, actions, look) { Number(first + index.toLong(), look, em) }
                }

                else -> {
                    AnswerItem(item, lead, actions, look) { Dot(look, em) }
                }
            }
        }
    }
}

/** The mark, the words beside it, and everything else that belongs to the item below them. */
@Composable
private fun AnswerItem(
    item: Item,
    lead: Dp,
    actions: AnswerActions,
    look: Look,
    /** The mark. */
    content: @Composable () -> Unit,
) {
    val words = item.blocks.firstOrNull() as? Block.Paragraph
    val state =
        item.isDone?.let { stringResource(if (it) R.string.chat_done else R.string.chat_not_done) }
    Column {
        Row(Modifier.semantics(mergeDescendants = true) { if (state != null) stateDescription = state }) {
            Box(Modifier.width(lead)) { DisableSelection(content) }
            if (words != null) AnswerBlock(words, actions, look, Modifier.weight(1f))
        }
        val inside = look.copy(depth = look.depth + 1)
        for (block in if (words == null) item.blocks else item.blocks.drop(1)) {
            val start = if (look.depth < DEEPEST) lead else 0.dp
            val top = if (block is Block.Items) 4.dp else 8.dp
            AnswerBlock(block, actions, inside, Modifier.padding(start = start, top = top))
        }
    }
}

@Composable
private fun Dot(
    look: Look,
    em: Dp,
) {
    Box(
        Modifier.fillMaxWidth().height(look.style.lineHeight.asDp()).padding(end = 2.dp + em * DOT_GAP),
        Alignment.CenterEnd,
    ) {
        Box(Modifier.size(em * DOT).background(look.color, CircleShape))
    }
}

/** Grows with the text, so that the dot never leaves its place. */
private fun dotPlace(em: Dp): Dp = (2.dp + em * (DOT_GAP + DOT)).coerceAtLeast(LEAD)

@Composable
private fun Number(
    number: Long,
    look: Look,
    em: Dp,
) {
    Text(
        "$number.",
        Modifier.fillMaxWidth().padding(end = 2.dp + em * SPACE),
        look.color,
        textAlign = TextAlign.End,
        softWrap = false,
        style = look.style,
    )
}

/** Room for the longest number of a list, so the words of all its items begin at the same place. */
@Composable
private fun numberPlace(
    longest: Long,
    style: TextStyle,
    em: Dp,
): Dp {
    val measurer = rememberTextMeasurer(cacheSize = 1)
    val width = measurer.measure("$longest.", style).size.width
    return (with(LocalDensity.current) { width.toDp() } + 2.dp + em * SPACE).coerceAtLeast(LEAD)
}

/** Shows only what the agent ticked, so it takes no touch. */
@Composable
private fun Tick(isDone: Boolean) {
    // In the middle of the first line at every text size.
    val top = ((TICKED.lineHeight.asDp() - 18.dp) / 2).coerceAtLeast(2.dp)
    val shape = RoundedCornerShape(3.dp)
    Box(
        Modifier
            .padding(start = 1.dp, top = top)
            .size(18.dp)
            .then(
                if (isDone) {
                    Modifier.background(ZerosColors.fg1, shape)
                } else {
                    Modifier.border(2.dp, ZerosColors.fg3, shape)
                },
            ),
        Alignment.Center,
    ) {
        if (isDone) {
            Icon(painterResource(R.drawable.ic_chat_ticked), null, Modifier.size(14.dp), ZerosColors.primaryButtonFg)
        }
    }
}

/** Android's own selection with its handles and its bar, in the app's colors. */
@Composable
private fun Selectable(
    selection: SelectionState,
    content: @Composable () -> Unit,
) {
    val clipboard = LocalClipboard.current
    val forSelection = remember(clipboard) { ClipboardWithoutGaps(clipboard) }
    CompositionLocalProvider(
        LocalTextSelectionColors provides ChatSelection,
        LocalClipboard provides forSelection,
    ) {
        SelectionContainer(selection) { CompositionLocalProvider(LocalClipboard provides clipboard, content) }
    }
}

/** Takes the letters out that only hold a place beside code. */
private class ClipboardWithoutGaps(
    private val clipboard: Clipboard,
) : Clipboard by clipboard {
    override suspend fun setClipEntry(clipEntry: ClipEntry?) {
        val words = clipEntry?.clipData?.getItemAt(0)?.text
        clipboard.setClipEntry(
            words?.let { ClipEntry(ClipData.newPlainText("", it.toString().replace(GAP, ""))) } ?: clipEntry,
        )
    }
}

/** Very large letters need less space between their lines. */
@Composable
@ReadOnlyComposable
private fun TextStyle.closer(): TextStyle =
    if (LocalDensity.current.fontScale >= 1.5f) copy(lineHeight = fontSize * CLOSE) else this

@Composable
@ReadOnlyComposable
private fun TextUnit.asDp(): Dp = with(LocalDensity.current) { toDp() }

/** A line with a sign or with letters of another script may need more than its height, and then gets it. */
private val PerLine =
    LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None, LineHeightStyle.Mode.PerLine)
private val BODY = ZerosType.body.copy(lineHeightStyle = PerLine, textDirection = TextDirection.Content)
private val TICKED = BODY.copy(lineHeight = 22.sp)
private val SMALL_HEADING = BODY.copy(fontWeight = FontWeight.Medium)
private val HEADING = SMALL_HEADING.copy(fontSize = 18.sp, lineHeight = 26.sp)

/** Selected words in the colors of the app. */
internal val ChatSelection = TextSelectionColors(ZerosColors.fg1, ZerosColors.fg1.copy(alpha = .24f))

private const val CLOSE = 1.375f

/** Where the words of an item begin. */
private val LEAD = 22.dp

/** In ems: the dot, the space between it and the words, and the space after a number. */
private const val DOT = .28f
private const val DOT_GAP = .77f
private const val SPACE = .25f

/** Lists inside each other move to the right this often, so there is always room for words. */
private const val DEEPEST = 6

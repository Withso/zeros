package build.zeros.session.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.substring
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import build.zeros.core.markdown.Block
import build.zeros.core.turns.Answer
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.Box
import build.zeros.core.turns.ChangedLine
import build.zeros.core.turns.Step
import build.zeros.core.turns.Task
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** How the chat draws what a step can unfold. The first value is the id of the step. */
@Immutable
public class StepLook(
    public val words: @Composable (String, List<Block>) -> Unit,
    public val picture: @Composable (String, Attachment) -> Unit,
    public val openChange: ((String, Int) -> Unit)? = null,
)

/**
 * One part of an opened step: its title with its own Copy, and what it holds in a box. A box grows only to a height
 * that fits into the half open sheet and then scrolls by itself. So the end of a long output is seen at once, the next
 * step is never far away, and only the lines in sight are laid out. At the end of the box the finger moves the sheet's
 * list.
 */
@Composable
internal fun StepBox(
    box: Box,
    /** It holds the box. */
    step: Step,
    look: StepLook,
    modifier: Modifier = Modifier,
) {
    val title = stringResource(box.title(step.kind))
    Column(modifier.padding(bottom = 8.dp)) {
        val open = look.openChange
        val wide =
            if (box is Box.Change && open != null) {
                { open(step.id, step.boxes.indexOfFirst { it === box }) }
            } else {
                null
            }
        BoxTitle(title, box is Box.Error, box.copy(), wide)
        when (box) {
            is Box.Command -> LeftToRight { PlainCode(box.text, "sh") }
            is Box.Input -> LeftToRight { PlainCode(box.text, "json") }
            is Box.Output -> LeftToRight { OutputBox(box.text, isGrowing = step.state == Step.State.Running) }
            is Box.Error -> LeftToRight { OutputBox(box.text, isGrowing = false) }
            is Box.Change -> LeftToRight { ChangeBox(box) }
            is Box.Words -> WordsBox(box) { look.words(step.id, it) }
            is Box.Tasks -> Frame(spacing = 6.dp) { items(box.tasks) { TaskLine(it) } }
            is Box.Answers -> Frame(spacing = 12.dp) { items(box.answers) { AnswerLines(it) } }
            is Box.Picture -> Box(Modifier.frame()) { look.picture(step.id, box.picture) }
        }
    }
}

private fun Box.title(kind: Step.Kind): Int =
    when (this) {
        is Box.Command -> R.string.chat_box_command
        is Box.Output -> R.string.chat_box_output
        is Box.Change -> R.string.chat_box_change
        is Box.Error -> R.string.chat_box_error
        is Box.Input -> R.string.chat_box_input
        is Box.Words -> if (kind == Step.Kind.Thought) R.string.chat_box_thought else R.string.chat_box_words
        is Box.Tasks -> R.string.chat_box_tasks
        is Box.Answers -> R.string.chat_box_answers
        is Box.Picture -> R.string.chat_picture
    }

/** What Copy takes along. A picture has no words. */
private fun Box.copy(): String? =
    when (this) {
        is Box.Command -> text
        is Box.Output -> text
        is Box.Error -> text
        is Box.Input -> text
        is Box.Words -> text
        is Box.Change -> lines.joinToString("\n") { it.asPatch }
        is Box.Tasks -> tasks.joinToString("\n") { "- [${if (it.state == Task.State.Done) "x" else " "}] ${it.text}" }
        is Box.Answers -> answers.joinToString("\n\n") { listOfNotNull(it.question, it.answer).joinToString("\n") }
        is Box.Picture -> null
    }

/** As every tool for changes writes it, without the number of the line. */
private val ChangedLine.asPatch: String
    get() =
        when (kind) {
            ChangedLine.Kind.Same -> " $text"
            ChangedLine.Kind.Added -> "+$text"
            ChangedLine.Kind.Removed -> "-$text"
            ChangedLine.Kind.Gap -> "…"
        }

@Composable
internal fun BoxTitle(
    title: String,
    isError: Boolean,
    /** What Copy takes along, if there is anything to copy. */
    text: String?,
    onOpenWide: (() -> Unit)? = null,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(start = 14.dp),
        Arrangement.spacedBy(8.dp),
        Alignment.CenterVertically,
    ) {
        val color = if (isError) ZerosColors.redText else ZerosColors.fg2
        if (isError) Icon(painterResource(R.drawable.ic_chat_warning), null, Modifier.size(15.dp), color)
        Text(title, Modifier.weight(1f).semantics { heading() }, color, style = SheetType.box)
        if (onOpenWide != null) {
            SmallButton(R.drawable.ic_chat_expand, stringResource(R.string.chat_text_open_wide), onOpenWide)
        }
        if (text != null) {
            val copying = rememberCopying(stringResource(R.string.chat_box_copy, title)) { text }
            SmallButton(copying.icon, copying.label, copying::start, Modifier.offset(x = 7.dp))
        }
    }
}

private fun Modifier.frame(): Modifier =
    fillMaxWidth()
        .clip(FRAME)
        .background(ZerosColors.bg2)
        .border(1.dp, ZerosColors.border2, FRAME)
        .padding(1.dp)

@Composable
private fun Frame(
    modifier: Modifier = Modifier,
    state: LazyListState = rememberLazyListState(),
    padding: PaddingValues = PaddingValues(horizontal = 14.dp, vertical = 11.dp),
    spacing: Dp = 0.dp,
    content: LazyListScope.() -> Unit,
) {
    LazyColumn(
        Modifier.frame().heightIn(max = HIGHEST).then(modifier),
        state,
        padding,
        verticalArrangement = Arrangement.spacedBy(spacing),
        content = content,
    )
}

@Composable
private fun PlainCode(
    text: String,
    language: String,
) {
    val code =
        remember(text, language) {
            val even = text.withoutTabs()
            if (even.length <= MOST_COLORED) codeText(even, language) else AnnotatedString(even)
        }
    val lines = remember(code) { linesOf(code.text) }
    Frame { itemsIndexed(lines) { index, line -> OutputLine(code.subSequence(line), index) } }
}

@Composable
private fun OutputBox(
    text: String,
    /** The last line is what goes on right now. */
    isGrowing: Boolean,
) {
    val lines = remember(text) { linesOf(text) }
    val state = rememberLazyListState(initialFirstVisibleItemIndex = lines.size)
    FollowEnd(state, lines.size, text)
    Frame(state = state) {
        itemsIndexed(lines) { index, line ->
            val color = if (isGrowing && index == lines.lastIndex) ZerosColors.fg3 else ZerosColors.fg1
            OutputLine(outputLine(text.substring(line)), index, color)
        }
    }
}

@Composable
private fun OutputLine(
    text: AnnotatedString,
    index: Int,
    color: Color = ZerosColors.fg1,
): Unit = Text(text, Modifier.lineAt(index, SheetType.output), color, style = SheetType.output)

/** Colors the signs that most tools put before what went well and what didn't. The tool's own colors are lost. */
private fun outputLine(line: String): AnnotatedString =
    buildAnnotatedString {
        val even = line.withoutTabs()
        append(even)
        val sign = even.indexOfFirst { it != ' ' }
        val color =
            when (even.getOrNull(sign)) {
                '✓', '✔' -> ZerosColors.greenText
                '✗', '✘', '✕', '✖' -> ZerosColors.redText
                else -> null
            }
        if (color != null) addStyle(SpanStyle(color, fontSize = SIGN), sign, sign + 1)
    }

@Composable
private fun WordsBox(
    box: Box.Words,
    draw: @Composable (List<Block>) -> Unit,
) {
    val state = rememberLazyListState()
    val lines = remember(box) { if (box.blocks.isEmpty()) linesOf(box.text) else emptyList() }
    FollowEnd(state, box.blocks.size + lines.size, box)
    // One by one, so that a long thought is laid out only as far as it is read.
    Frame(state = state, spacing = if (lines.isEmpty()) 14.dp else 0.dp) {
        items(box.blocks) { draw(listOf(it)) }
        items(lines) { Text(box.text.substring(it), color = ZerosColors.fg1, style = ZerosType.body) }
    }
}

/** The lines of a changed file. Long ones move sideways, all together. */
@Composable
private fun ChangeBox(change: Box.Change) {
    val lines = change.lines
    val digits = remember(lines) { lines.maxOfOrNull { it.number?.toString()?.length ?: 0 } ?: 0 }
    // Its number, a space, its sign and a space.
    val before = if (digits > 0) maxOf(digits, FEWEST_DIGITS) + 3 else 2
    val width = longestLine(remember(lines) { lines.map { it.shown } }, before) + LINE_PADDING * 2
    Frame(
        Modifier.horizontalScroll(rememberScrollState()).width(width),
        padding = PaddingValues(vertical = 8.dp),
    ) {
        itemsIndexed(lines) { index, line ->
            if (line.kind == ChangedLine.Kind.Gap) {
                // Nothing is left out before the first line that anybody needs to know. After the last one the rest is.
                when (index) {
                    0 -> Unit
                    lines.lastIndex -> CutLine()
                    else -> GapLine()
                }
            } else {
                Text(
                    text = remember(line, digits) { changedLine(line, digits) },
                    modifier =
                        Modifier
                            .fillMaxWidth()
                            .background(line.kind.ground)
                            .padding(horizontal = LINE_PADDING)
                            .lineAt(index, ZerosType.code),
                    color = if (line.kind == ChangedLine.Kind.Same) ZerosColors.fg2 else ZerosColors.fg1,
                    overflow = TextOverflow.Visible,
                    softWrap = false,
                    maxLines = 1,
                    style = ZerosType.code,
                )
            }
        }
    }
}

private val ChangedLine.Kind.ground: Color
    get() =
        when (this) {
            ChangedLine.Kind.Added -> ZerosColors.diffAdditionBg
            ChangedLine.Kind.Removed -> ZerosColors.diffDeletionBg
            ChangedLine.Kind.Same, ChangedLine.Kind.Gap -> Color.Transparent
        }

/** A line of a file that a tool wrote can be as long as the file. */
private val ChangedLine.shown: String
    get() = if (text.length > LONGEST_LINE) text.take(LONGEST_LINE).withoutTabs() + "…" else text.withoutTabs()

private fun changedLine(
    line: ChangedLine,
    digits: Int,
): AnnotatedString =
    buildAnnotatedString {
        if (digits > 0) {
            val number =
                line.number
                    ?.toString()
                    .orEmpty()
                    .padStart(maxOf(digits, FEWEST_DIGITS))
            withStyle(SpanStyle(ZerosColors.fg3)) { append(number) }
            append(' ')
        }
        when (line.kind) {
            ChangedLine.Kind.Added -> withStyle(SpanStyle(ZerosColors.greenText)) { append('+') }
            ChangedLine.Kind.Removed -> withStyle(SpanStyle(ZerosColors.redText)) { append('−') }
            ChangedLine.Kind.Same, ChangedLine.Kind.Gap -> append(' ')
        }
        append(' ')
        append(line.shown)
    }

@Composable
private fun GapLine() {
    Box(
        Modifier
            .padding(vertical = 6.dp)
            .fillMaxWidth()
            .height(1.dp)
            .background(ZerosColors.border3),
    )
}

/** The change is longer than what is shown of it. */
@Composable
private fun CutLine(): Unit =
    Text("…", Modifier.padding(horizontal = LINE_PADDING), ZerosColors.fg3, style = ZerosType.code)

@Composable
private fun TaskLine(task: Task) {
    val state =
        stringResource(
            when (task.state) {
                Task.State.Open -> R.string.chat_not_done
                Task.State.Running -> R.string.chat_box_task_running
                Task.State.Done -> R.string.chat_done
            },
        )
    Row(
        Modifier.semantics(mergeDescendants = true) { stateDescription = state },
        Arrangement.spacedBy(10.dp),
    ) {
        Tick(task.state)
        val color = if (task.state == Task.State.Done) ZerosColors.fg2 else ZerosColors.fg1
        Text(task.text.withShortWords(), color = color, style = SheetType.step)
    }
}

@Composable
private fun Tick(state: Task.State) {
    val isDone = state == Task.State.Done
    // As high as the first line, so both stand in one row at every text size.
    val height = with(LocalDensity.current) { SheetType.step.lineHeight.toDp() }
    Box(Modifier.height(height).padding(horizontal = 1.dp).clearAndSetSemantics {}, Alignment.Center) {
        Box(
            Modifier
                .size(18.dp)
                .then(
                    if (isDone) {
                        Modifier.background(ZerosColors.fg1, TICK)
                    } else {
                        Modifier.border(2.dp, if (state == Task.State.Open) ZerosColors.fg3 else ZerosColors.fg1, TICK)
                    },
                ),
            Alignment.Center,
        ) {
            when (state) {
                Task.State.Done -> {
                    Icon(
                        painterResource(R.drawable.ic_chat_ticked),
                        contentDescription = null,
                        modifier = Modifier.size(14.dp),
                        tint = ZerosColors.primaryButtonFg,
                    )
                }

                Task.State.Running -> {
                    Box(Modifier.size(8.dp, 2.dp).background(ZerosColors.fg1))
                }

                Task.State.Open -> {}
            }
        }
    }
}

@Composable
private fun AnswerLines(answer: Answer) {
    Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(2.dp)) {
        Text(answer.question.withShortWords(), color = ZerosColors.fg2, style = SheetType.name)
        Text(
            answer.answer?.withShortWords() ?: stringResource(R.string.chat_box_no_answer),
            color = if (answer.answer == null) ZerosColors.fg3 else ZerosColors.fg1,
            style = SheetType.step,
        )
    }
}

/** The phone draws such a sign in another typeface. In this size it is as wide as a letter, so columns stay in line. */
private val SIGN = .72.em

private val FRAME = RoundedCornerShape(16.dp)
private val TICK = RoundedCornerShape(3.dp)
private val LINE_PADDING = 12.dp

/** With its title it just fits below the title of the half open sheet. */
private val HIGHEST = 320.dp

/** So short changes stand under each other as well. */
private const val FEWEST_DIGITS = 3

/** Colors for more than this take longer than a tap may. */
private const val MOST_COLORED = 20_000

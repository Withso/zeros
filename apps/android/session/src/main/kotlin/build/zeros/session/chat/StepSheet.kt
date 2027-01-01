package build.zeros.session.chat

import androidx.annotation.DrawableRes
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredHeight
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import build.zeros.core.changes.ChangedFile
import build.zeros.core.changes.TurnChanges
import build.zeros.core.turns.Group
import build.zeros.core.turns.Step
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosSheet
import build.zeros.design.ZerosWorkingMark
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.session.workspace.ChangedFileRow
import build.zeros.session.workspace.ChangedFolderRow
import build.zeros.design.R as DesignR

/**
 * What the agent did, as a sheet over the chat: one row for each step, and below a row that was tapped what the step
 * did. New rows come in at the end while the agent works, and the list follows them as long as the person is there.
 */
@Composable
public fun StepSheet(
    /** Null closes the sheet. */
    group: Group?,
    onClose: () -> Unit,
    look: StepLook,
    now: () -> Long = System::currentTimeMillis,
    turn: TurnChanges? = null,
    onFile: ((TurnChanges, ChangedFile) -> Unit)? = null,
) {
    // While the sheet closes, what it showed stays.
    var last by remember { mutableStateOf(group) }
    if (group != null) last = group
    val shown = last
    var previous by remember { mutableStateOf(turn) }
    if (group != null) previous = turn
    val filesOf = previous
    val rows = remember(shown?.steps) { shown?.steps.orEmpty().keyed(Step::id) }
    key(shown?.id) {
        val list = rememberLazyListState()
        var opened by rememberSaveable { mutableStateOf(emptySet<String>()) }
        var tapped by remember { mutableStateOf<String?>(null) }
        var raises by rememberSaveable { mutableIntStateOf(0) }
        LaunchedEffect(opened) {
            val row = rows.firstOrNull { it.first == tapped } ?: return@LaunchedEffect
            tapped = null
            // What unfolds is laid out first.
            withFrameNanos {}
            list.showUnfolded(row.first, row.second.boxes.size)
        }
        val count = rows.sumOf { (key, step) -> if (key in opened) 1 + step.boxes.size else 1 }
        if (shown?.changedTurn == null) FollowEnd(list, count, rows)
        // Once each time it is open, so a sheet that the person pulled down stays there.
        var wasFull by rememberSaveable(group == null) { mutableStateOf(false) }
        if (group != null && !wasFull && rows.any { it.second.state == Step.State.Running }) {
            RaiseWhenFull(list) {
                wasFull = true
                raises++
            }
        }
        ZerosSheet(group, { words(it, filesOf?.files) }, onClose, list, raises = raises) {
            if (filesOf != null) {
                for (folder in filesOf.files.folders) {
                    if (folder.path.isNotEmpty()) item { ChangedFolderRow(folder.path) }
                    items(folder.files.size) { index ->
                        val file = folder.files[index]
                        ChangedFileRow(
                            file,
                            onFile?.let { open ->
                                { open(filesOf, file) }
                            },
                            Modifier.heightIn(min = 48.dp),
                        )
                    }
                }
            }
            steps(rows, opened, look, now) { key ->
                if (key in opened) {
                    opened -= key
                } else {
                    tapped = key
                    opened += key
                    raises++
                }
            }
        }
    }
}

/** The newest step of a group that works is never below the half open sheet. */
@Composable
private fun RaiseWhenFull(
    list: LazyListState,
    onFull: () -> Unit,
) {
    val isFull by remember(list) {
        derivedStateOf {
            val layout = list.layoutInfo
            val end = layout.visibleItemsInfo.lastOrNull()?.let { it.offset + it.size } ?: 0
            end > layout.viewportSize.height * HALF
        }
    }
    val current by rememberUpdatedState(onFull)
    LaunchedEffect(isFull) { if (isFull) current() }
}

private fun LazyListScope.steps(
    rows: List<Pair<String, Step>>,
    opened: Set<String>,
    look: StepLook,
    now: () -> Long,
    onToggle: (String) -> Unit,
) {
    rows.forEachIndexed { index, (key, step) ->
        val isOpen = key in opened
        item(key, "step") {
            Column(Modifier.animateItem()) {
                if (index > 0) Joint()
                StepRow(step, isOpen, now) { onToggle(key) }
            }
        }
        if (isOpen) {
            step.boxes.forEachIndexed { number, box ->
                item(boxKey(key, number), box::class) {
                    Column(Modifier.animateItem()) {
                        if (number == 0) Joint()
                        StepBox(box, step, look)
                    }
                }
            }
        }
    }
}

private fun boxKey(
    row: String,
    number: Int,
) = "$row/$number"

/** Moves the list so far that what just unfolded is in sight, but never so far that its row is gone. */
private suspend fun LazyListState.showUnfolded(
    row: String,
    boxes: Int,
) {
    val items = layoutInfo.visibleItemsInfo
    val top = items.firstOrNull { it.key == row }?.offset ?: return
    val last = items.firstOrNull { it.key == boxKey(row, boxes - 1) }
    val end = layoutInfo.viewportEndOffset - layoutInfo.afterContentPadding
    val hidden = if (last == null) top else last.offset + last.size - end
    if (hidden > 0) animateScrollBy(minOf(hidden, top).toFloat())
}

/** A short line that joins the signs of two rows. */
@Composable
private fun Joint() {
    Box(
        Modifier
            .padding(start = 13.25.dp)
            .height(10.dp)
            .requiredHeight(18.dp)
            .width(1.5.dp)
            .background(ZerosColors.border3, RoundedCornerShape(2.dp)),
    )
}

/** A step without anything to unfold is a line that can't be tapped, and has no arrow. */
@Composable
private fun StepRow(
    step: Step,
    isOpen: Boolean,
    now: () -> Long,
    onToggle: () -> Unit,
) {
    val isLarge = isLargeText()
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .then(if (step.boxes.isEmpty()) Modifier else Modifier.unfolds(isOpen, onToggle))
            .semantics(mergeDescendants = true) {}
            .heightIn(min = 38.dp)
            .padding(start = 4.dp, top = 4.dp, end = 2.dp, bottom = 4.dp),
        Arrangement.spacedBy(14.dp),
        Alignment.CenterVertically,
    ) {
        Row(Modifier.weight(1f), Arrangement.spacedBy(14.dp)) {
            Sign(step)
            Column(Modifier.weight(1f)) {
                Text(
                    LocalResources.current.words(step).withShortWords(),
                    color = ZerosColors.fg1,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = nameLines(),
                    style = SheetType.step,
                )
                if (isLarge) StepResult(step, now)
            }
        }
        if (!isLarge) StepResult(step, now)
        if (step.state == Step.State.Failed) {
            Icon(
                painterResource(R.drawable.ic_chat_warning),
                stringResource(R.string.chat_failed),
                Modifier.size(16.dp),
                ZerosColors.fg2,
            )
        }
        // Without an arrow its place stays empty, so all results stand under each other.
        if (step.boxes.isEmpty()) Spacer(Modifier.width(ARROW)) else Arrow(isOpen)
    }
}

/** A tap opens or closes what is below, and a screen reader says which of the two it is now. */
@Composable
internal fun Modifier.unfolds(
    isOpen: Boolean,
    onToggle: () -> Unit,
): Modifier =
    clickable(role = Role.Button, onClick = onToggle).semantics {
        val turn = {
            onToggle()
            true
        }
        if (isOpen) collapse(action = turn) else expand(action = turn)
    }

@Composable
private fun Sign(step: Step) {
    // As high as the first line of the name, so both stand on one line at every text size.
    val height = with(LocalDensity.current) { SheetType.step.lineHeight.toDp() }
    Box(Modifier.size(20.dp, height), Alignment.Center) {
        if (step.state == Step.State.Running) {
            ZerosWorkingMark(step.id)
        } else {
            Icon(painterResource(step.kind.sign), null, Modifier.size(18.dp), ZerosColors.fg2)
        }
    }
}

@Composable
private fun Arrow(isOpen: Boolean) {
    val quarter = if (LocalLayoutDirection.current == LayoutDirection.Rtl) -90f else 90f
    val turn by animateFloatAsState(if (isOpen) quarter else 0f)
    Icon(
        painterResource(DesignR.drawable.ic_chevron_right),
        contentDescription = null,
        modifier = Modifier.size(ARROW).graphicsLayer { rotationZ = turn },
        tint = ZerosColors.fg3,
    )
}

/** The time while a step runs, and then what came out of it. */
@Composable
private fun StepResult(
    step: Step,
    now: () -> Long,
) {
    val result = step.result
    when {
        result is Step.Result.Reply -> ResultText(result.words)
        step.state == Step.State.Running -> ElapsedTime(step.startedAt, null, now, SheetType.result)
        result is Step.Result.Lines -> ChangedLines(result)
        result != null -> ResultText(result.words)
        step.state == Step.State.Stopped -> ResultText(stringResource(R.string.chat_stopped))
    }
}

@Composable
private fun ResultText(text: String) {
    Text(text, color = ZerosColors.fg3, softWrap = false, maxLines = 1, style = SheetType.result)
}

private val Step.Result.words: String
    @Composable
    get() =
        when (this) {
            is Step.Result.Lines -> {
                spoken
            }

            is Step.Result.Progress -> {
                stringResource(R.string.chat_number_of, done, of)
            }

            is Step.Result.Number -> {
                text
            }

            is Step.Result.Reply -> {
                stringResource(
                    when (how) {
                        Step.Result.How.Answered -> R.string.chat_step_answered
                        Step.Result.How.Skipped -> R.string.chat_step_skipped
                        Step.Result.How.Allowed -> R.string.chat_step_allowed
                        Step.Result.How.Denied -> R.string.chat_step_denied
                    },
                )
            }
        }

@Composable
private fun ChangedLines(lines: Step.Result.Lines) {
    if (lines.added == 0 && lines.removed == 0) return
    val spoken = lines.spoken
    Text(
        buildAnnotatedString {
            if (lines.added != 0) withStyle(SpanStyle(ZerosColors.greenText)) { append("+${lines.added}") }
            if (lines.added != 0 && lines.removed != 0) append(' ')
            if (lines.removed != 0) withStyle(SpanStyle(ZerosColors.redText)) { append("−${lines.removed}") }
        },
        Modifier.semantics { contentDescription = spoken },
        softWrap = false,
        maxLines = 1,
        style = SheetType.lines,
    )
}

private val Step.Result.Lines.spoken: String
    @Composable
    get() =
        listOfNotNull(
            if (added == 0) null else pluralStringResource(R.plurals.chat_step_added, added, added),
            if (removed == 0) null else pluralStringResource(R.plurals.chat_step_removed, removed, removed),
        ).joinToString()

@get:DrawableRes
private val Step.Kind.sign: Int
    get() =
        when (this) {
            Step.Kind.Thought -> R.drawable.ic_chat_thought
            Step.Kind.Read -> R.drawable.ic_chat_file
            Step.Kind.Picture -> R.drawable.ic_chat_picture
            Step.Kind.Search -> R.drawable.ic_chat_search
            Step.Kind.List -> R.drawable.ic_chat_folder
            Step.Kind.Edit, Step.Kind.Move -> R.drawable.ic_chat_edit
            Step.Kind.Write -> R.drawable.ic_chat_write
            Step.Kind.Delete -> R.drawable.ic_chat_delete
            Step.Kind.Command -> R.drawable.ic_chat_command
            Step.Kind.WebSearch -> R.drawable.ic_chat_web
            Step.Kind.WebPage -> R.drawable.ic_chat_page
            Step.Kind.Tool -> R.drawable.ic_chat_tool
            Step.Kind.Skill -> R.drawable.ic_chat_skill
            Step.Kind.Tasks -> R.drawable.ic_chat_tasks
            Step.Kind.Question -> R.drawable.ic_chat_question
            Step.Kind.Approval -> R.drawable.ic_chat_approval
            Step.Kind.MadeRoom -> R.drawable.ic_chat_made_room
            Step.Kind.PullRequest -> R.drawable.ic_chat_pull_request
            Step.Kind.Wait -> R.drawable.ic_chat_wait
            Step.Kind.Said -> R.drawable.ic_chat_said
            Step.Kind.Other -> R.drawable.ic_chat_other
        }

private val ARROW: Dp = 17.dp

/** So much of the list is seen in the half open sheet. */
private const val HALF = .5f

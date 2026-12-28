package build.zeros.session.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.substring
import androidx.compose.ui.unit.dp
import build.zeros.composer.above.SleepingLine
import build.zeros.core.changes.WorkspaceSleep
import build.zeros.core.turns.BackgroundTask
import build.zeros.core.turns.Step
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosQuiet
import build.zeros.design.ZerosType
import build.zeros.session.R

/** What is known of the output of a task. */
public sealed interface TaskOutput {
    public data object Loading : TaskOutput

    public data class Printed(
        /** Colors and cursor movements are taken out. */
        val text: String,
        /** The server kept only the end. */
        val isCut: Boolean = false,
    ) : TaskOutput

    /** The computer that ran the task doesn't have it any more. */
    public data object Gone : TaskOutput
}

/** What a task in the background printed, the newest at the bottom. The page is one place of the chat's `ZerosBack`. */
@Composable
public fun TaskScreen(
    task: BackgroundTask,
    output: TaskOutput,
    onBack: () -> Unit,
    onStop: () -> Unit,
    modifier: Modifier = Modifier,
    isStopping: Boolean = false,
    sleep: WorkspaceSleep? = null,
    now: () -> Long = System::currentTimeMillis,
) {
    Column(
        modifier
            .fillMaxSize()
            .background(ZerosColors.bg1)
            .navigationBarsPadding(),
    ) {
        PageBar(task.name, onBack, details = { TaskTime(task, now) }) {
            if (output is TaskOutput.Printed && output.text.isNotEmpty()) {
                val copying = rememberCopying(stringResource(R.string.chat_copy)) { output.text }
                ZerosIconButton(copying.icon, copying.label, copying::start, size = 19.dp)
            }
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(ZerosColors.border1))
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when (output) {
                TaskOutput.Loading -> {
                    PageLoader(stringResource(R.string.chat_busy))
                }

                is TaskOutput.Printed -> {
                    PrintedLines(task.command, output)
                }

                TaskOutput.Gone -> {
                    ZerosQuiet(stringResource(R.string.chat_task_gone), above = pageTop)
                }
            }
        }
        if (sleep != null) {
            SleepingLine(sleep)
        } else if (task.state == Step.State.Running) {
            StopButton(task.name, isStopping, onStop, Modifier.align(Alignment.CenterHorizontally))
        }
    }
}

@Composable
private fun TaskTime(
    task: BackgroundTask,
    now: () -> Long,
) {
    val state = stringResource(task.state.taskWord)
    val end = if (task.state == Step.State.Running) null else task.endedAt ?: task.startedAt
    val elapsed by rememberElapsed(task.startedAt, end, now)
    val time = duration(elapsed)
    PageDetails(if (time == null) state else stringResource(R.string.chat_task_for, state, time))
}

internal val Step.State.taskWord: Int
    get() =
        when (this) {
            Step.State.Running -> R.string.chat_task_running
            Step.State.Done -> R.string.chat_task_ended
            Step.State.Failed -> R.string.chat_failed
            Step.State.Stopped -> R.string.chat_stopped
        }

/** The command and what it printed, as in a terminal: a long line moves sideways, together with all others. */
@Composable
private fun PrintedLines(
    command: String?,
    output: TaskOutput.Printed,
) {
    val head = remember(command, output.isCut) { head(command, output.isCut) }
    val lines = remember(output.text) { linesOf(output.text) }
    val drawn = remember(head, lines) { (head + lines.map(output.text::substring)).map(String::withoutTabs) }
    val state: LazyListState = rememberLazyListState(initialFirstVisibleItemIndex = drawn.size)
    FollowEnd(state, drawn.size, output.text)
    LeftToRight {
        LazyColumn(
            Modifier.fillMaxSize().horizontalScroll(rememberScrollState()).width(longestLine(drawn) + 24.dp),
            state,
            PaddingValues(12.dp),
        ) { itemsIndexed(drawn) { index, line -> PrintedLine(line, index, isCommand = index < head.size) } }
    }
}

/** The command as it was typed, and a sign for what is missing between it and the rest. */
private fun head(
    command: String?,
    isCut: Boolean,
): List<String> {
    val lines = mutableListOf<String>()
    if (!command.isNullOrBlank()) {
        val typed = "$ $command"
        linesOf(typed).mapTo(lines, typed::substring)
        lines += ""
    }
    if (isCut) lines += "…"
    return lines
}

@Composable
private fun PrintedLine(
    line: String,
    index: Int,
    isCommand: Boolean,
) {
    Text(
        line,
        Modifier.lineAt(index, ZerosType.code),
        color = if (isCommand) ZerosColors.fg1 else ZerosColors.fg2,
        softWrap = false,
        maxLines = 1,
        style = ZerosType.code,
    )
}

/** It asks nothing, because the agent can start the task again. */
@Composable
private fun StopButton(
    name: String,
    isStopping: Boolean,
    onStop: () -> Unit,
    modifier: Modifier,
) {
    val label = stringResource(R.string.chat_task_stop_this)
    val stopping = stringResource(R.string.chat_task_stopping, name)
    Button(
        onClick = onStop,
        modifier =
            modifier
                // The button itself adds 4 dp above and below for the finger.
                .padding(start = 16.dp, top = 4.dp, end = 16.dp)
                .widthIn(max = READABLE)
                .fillMaxWidth()
                .heightIn(min = 40.dp)
                .semantics { contentDescription = if (isStopping) stopping else label },
        enabled = !isStopping,
        shape = CircleShape,
        colors =
            ButtonDefaults.buttonColors(
                containerColor = ZerosColors.bg4,
                contentColor = ZerosColors.fg1,
                disabledContainerColor = ZerosColors.selectedBg,
                disabledContentColor = ZerosColors.fg2,
            ),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
    ) {
        if (isStopping) ZerosLoader() else Text(label, fontWeight = FontWeight.Medium, style = ZerosType.text)
    }
}

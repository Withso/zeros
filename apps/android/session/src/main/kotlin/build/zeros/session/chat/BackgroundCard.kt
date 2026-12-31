package build.zeros.session.chat

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.composer.above.SleepingLine
import build.zeros.composer.above.sleepingWorkspace
import build.zeros.core.turns.Background
import build.zeros.core.turns.BackgroundTask
import build.zeros.core.turns.Step
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType
import build.zeros.design.ZerosWorkingMark
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.design.R as DesignR

/**
 * What goes on after the answer, in a card above the message field: first the helpers, which open on their own page,
 * and below them the tasks, each with its own Stop. Folded, the card is one line.
 */
@Composable
public fun BackgroundCard(
    background: Background,
    isOpen: Boolean,
    onToggle: () -> Unit,
    onHelper: (String) -> Unit,
    onTask: (String) -> Unit,
    onStop: (String) -> Unit,
    modifier: Modifier = Modifier,
    /** The tasks that were told to stop and haven't yet. */
    stopping: Set<String> = emptySet(),
    now: () -> Long = System::currentTimeMillis,
) {
    if (background.isEmpty) return
    val shape = RoundedCornerShape(20.dp)
    Column(
        modifier
            .fillMaxWidth()
            .clip(shape)
            .background(ZerosColors.bg2)
            .border(1.dp, ZerosColors.composerBorder, shape)
            .padding(1.dp),
    ) {
        val sleep = sleepingWorkspace()
        BackgroundHeading(background, isOpen, onToggle)
        if (isOpen) {
            // The open list occupies the place of the wake button.
            if (sleep != null) SleepingLine(sleep)
            Box(Modifier.fillMaxWidth().height(1.dp).background(ZerosColors.border2))
            Column(
                // More than this would push the chat away.
                Modifier.heightIn(max = 230.dp).verticalScroll(rememberScrollState()).padding(vertical = 6.dp),
            ) {
                if (sleep != null) {
                    for (name in background.helpers.map { it.name } + background.tasks.map { it.name }) {
                        Text(
                            name.withShortWords(),
                            Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                            ZerosColors.fg2,
                            style = ZerosType.text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                } else {
                    for (helper in background.helpers) {
                        key("helper", helper.id) { HelperRow(helper, now) { onHelper(helper.id) } }
                    }
                    for (task in background.tasks) {
                        key("task", task.id) {
                            TaskRow(task, task.id in stopping, now, { onTask(task.id) }, { onStop(task.id) })
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BackgroundHeading(
    background: Background,
    isOpen: Boolean,
    onToggle: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .unfolds(isOpen, onToggle)
            .heightIn(min = 48.dp)
            .padding(horizontal = 14.dp, vertical = 6.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.width(18.dp), Alignment.Center) {
            val states = background.helpers.map { it.state } + background.tasks.map { it.state }
            if (Step.State.Running in states) {
                ZerosWorkingMark("background")
            } else {
                Icon(painterResource(DesignR.drawable.ic_check), null, Modifier.size(17.dp), ZerosColors.fg3)
            }
        }
        Text(
            background.words,
            Modifier.weight(1f),
            ZerosColors.fg1,
            overflow = TextOverflow.Ellipsis,
            maxLines = nameLines(),
            style = SheetType.name,
        )
        val turn by animateFloatAsState(if (isOpen) 0f else 180f)
        Icon(
            painterResource(DesignR.drawable.ic_chevron_down),
            contentDescription = null,
            modifier = Modifier.size(16.dp).graphicsLayer { rotationZ = turn },
            tint = ZerosColors.fg3,
        )
    }
}

/** "2 background agents", "2 background tasks", or "2 background agents, 1 task". */
private val Background.words: String
    @Composable
    get() {
        if (helpers.isEmpty()) return pluralStringResource(R.plurals.chat_background_tasks, tasks.size, tasks.size)
        val agents = pluralStringResource(R.plurals.chat_background_agents, helpers.size, helpers.size)
        if (tasks.isEmpty()) return agents
        return pluralStringResource(R.plurals.chat_background_and_tasks, tasks.size, agents, tasks.size)
    }

@Composable
private fun TaskRow(
    task: BackgroundTask,
    isStopping: Boolean,
    now: () -> Long,
    onOpen: () -> Unit,
    onStop: () -> Unit,
) {
    val isLarge = isLargeText()
    Row(Modifier.fillMaxWidth().padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier
                .weight(1f)
                .then(if (task.hasOutput) Modifier.clickable(role = Role.Button, onClick = onOpen) else Modifier)
                .semantics(mergeDescendants = true) {}
                .heightIn(min = 48.dp)
                .padding(start = 14.dp, top = 6.dp, end = 12.dp, bottom = 6.dp),
            Arrangement.spacedBy(12.dp),
            Alignment.CenterVertically,
        ) {
            Box(Modifier.width(18.dp), Alignment.Center) {
                Icon(painterResource(R.drawable.ic_chat_command), null, Modifier.size(16.dp), ZerosColors.fg3)
            }
            Column(Modifier.weight(1f)) {
                Text(
                    task.name.withShortWords(),
                    color = ZerosColors.fg1,
                    overflow = TextOverflow.Ellipsis,
                    // It may be a whole script.
                    maxLines = minOf(nameLines(), MOST_LINES),
                    style = ZerosType.text,
                )
                if (isLarge) TaskState(task, now)
            }
            if (!isLarge) TaskState(task, now)
        }
        StopTask(task, isStopping, onStop)
    }
}

/** The time while the task runs, and how it ended after that. */
@Composable
private fun TaskState(
    task: BackgroundTask,
    now: () -> Long,
) {
    if (task.state == Step.State.Running) {
        ElapsedTime(task.startedAt, null, now, SheetType.pageState)
    } else {
        Text(stringResource(task.state.taskWord), color = ZerosColors.fg3, maxLines = 1, style = SheetType.pageState)
    }
}

/** It never stops the agent. The place stays when there is nothing to stop, so all times stand under each other. */
@Composable
private fun StopTask(
    task: BackgroundTask,
    isStopping: Boolean,
    onStop: () -> Unit,
) {
    val size = Modifier.size(40.dp, 44.dp)
    when {
        task.state != Step.State.Running -> {
            Box(size)
        }

        isStopping -> {
            val label = stringResource(R.string.chat_task_stopping, task.shortName)
            Box(size.semantics { contentDescription = label }, Alignment.Center) { ZerosLoader(size = 16.dp) }
        }

        else -> {
            ZerosIconButton(
                R.drawable.ic_chat_stop_task,
                stringResource(R.string.chat_task_stop, task.shortName),
                onStop,
                size,
                18.dp,
                ZerosColors.fg2,
            )
        }
    }
}

/** What a screen reader says of it. */
private val BackgroundTask.shortName: String
    get() = if (name.length > MOST_SPOKEN) name.take(MOST_SPOKEN).trimEnd() + "…" else name

private const val MOST_LINES = 4
private const val MOST_SPOKEN = 80

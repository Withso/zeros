package build.zeros.session.workspace

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import build.zeros.core.rooms.SetupRun
import build.zeros.core.rooms.SetupState
import build.zeros.design.withShortWords
import build.zeros.session.R
import java.time.Clock

/** Where the setup itself is the subject, above the message field and over its output. */
@get:StringRes
internal val SetupRun.State.title: Int
    get() =
        when (this) {
            SetupRun.State.Running -> R.string.workspace_setup_running
            SetupRun.State.Succeeded -> R.string.workspace_setup_was_finished
            SetupRun.State.Failed -> R.string.workspace_setup_failed
            SetupRun.State.Interrupted -> R.string.workspace_setup_stopped
        }

/** One line of the details. */
@get:StringRes
internal val SetupRun.State.entry: Int
    get() =
        when (this) {
            SetupRun.State.Running, SetupRun.State.Succeeded -> title
            SetupRun.State.Failed -> R.string.workspace_setup_was_failed
            SetupRun.State.Interrupted -> R.string.workspace_setup_was_stopped
        }

/** The command with how it is going or how it ended: "pnpm install · 0:48". When it is too long, its middle is cut. */
@Composable
internal fun SetupNote(
    run: SetupRun,
    /** Null while nobody said it. The line then has only the rest. */
    command: String?,
    clock: Clock,
    color: Color,
    style: TextStyle,
) {
    SetupCaption(run, run.caption(command, clock), color, style)
}

@Composable
internal fun SetupRun.caption(
    command: String?,
    clock: Clock,
): String? {
    val run = this
    val name =
        command
            ?.lineSequence()
            ?.map(String::trim)
            ?.filter(String::isNotEmpty)
            ?.joinToString(" ")
    val time = run.startedAt?.takeIf { run.state == SetupRun.State.Running }?.let { counting(it, clock) }
    val code = run.exitCode
    val isTimedOut = run.reason == SetupRun.Reason.TimedOut
    return when {
        name.isNullOrEmpty() -> time ?: run.why()
        time != null -> stringResource(R.string.chat_task_for, name, time)
        isTimedOut -> stringResource(R.string.workspace_setup_timed_out_command, name)
        run.reason != null -> run.why()
        code == null || run.state != SetupRun.State.Failed -> name
        else -> stringResource(R.string.workspace_setup_exit_command, name, code)
    }
}

/** The exit code must not take the place of a distinguishing repository suffix. */
@Composable
internal fun SetupCaption(
    run: SetupRun,
    words: String?,
    color: Color,
    style: TextStyle,
) {
    val repository = run.repositoryName
    if (repository == null) {
        if (words != null) Caption(words, color, style)
        return
    }
    BoxWithConstraints {
        val name = repository.withShortWords()
        val width = rememberTextMeasurer().measure(name, style, maxLines = 1).size.width
        if (width > constraints.maxWidth / 2) {
            Column {
                Text(name, color = color, overflow = TextOverflow.MiddleEllipsis, maxLines = 1, style = style)
                if (words != null) Caption(words, color, style)
            }
        } else {
            val note = if (words == null) name else stringResource(R.string.chat_task_for, name, words)
            Caption(note, color, style)
        }
    }
}

@Composable
private fun Caption(
    words: String,
    color: Color,
    style: TextStyle,
) {
    Text(
        words.withShortWords(),
        color = color,
        overflow = TextOverflow.MiddleEllipsis,
        maxLines = if (isLargeType()) Int.MAX_VALUE else 1,
        style = style,
    )
}

@Composable
internal fun SetupRun.action(label: String): String =
    repository?.let { stringResource(R.string.workspace_setup_action, label, it) } ?: label

@Composable
internal fun Modifier.setupAction(
    run: SetupRun,
    label: String,
): Modifier {
    if (run.repository == null) return this
    val description = run.action(label)
    return semantics { contentDescription = description }
}

internal val SetupState.repairFailure: Int?
    get() =
        when (repair) {
            SetupState.Repair.ChatClosed -> R.string.workspace_notice_closed
            SetupState.Repair.ChatGone -> R.string.above_queue_chat_deleted
            SetupState.Repair.Failed -> R.string.workspace_setup_not_given
            else -> null
        }

/** What went wrong, without the command. */
@Composable
@ReadOnlyComposable
internal fun SetupRun.why(): String? =
    when (reason) {
        SetupRun.Reason.TimedOut -> {
            stringResource(R.string.workspace_setup_timed_out)
        }

        SetupRun.Reason.ScriptRefused -> {
            stringResource(R.string.workspace_setup_refused)
        }

        SetupRun.Reason.SourceChanged -> {
            stringResource(R.string.workspace_setup_source_changed)
        }

        null -> {
            exitCode
                ?.takeIf { state == SetupRun.State.Failed }
                ?.let { stringResource(R.string.workspace_setup_exit, it) }
        }
    }

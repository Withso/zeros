package build.zeros.session.workspace

import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import build.zeros.core.known
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.CheckPermission
import build.zeros.core.pulls.MissingChecks
import build.zeros.core.pulls.PullRequestCheck
import build.zeros.core.pulls.PullRequestChecks
import build.zeros.core.pulls.PullRequestDetails
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.delay
import java.time.Duration
import java.time.Instant

private enum class Group(
    val label: Int,
) {
    Failed(R.string.chat_failed),
    Running(R.string.chat_task_running),
    Passed(R.string.workspace_pull_check_passed),
    Skipped(R.string.chat_step_skipped),
}

private val PullRequestCheck.group get() =
    when {
        isSkipped -> Group.Skipped
        outcome == CheckOutcome.Passed -> Group.Passed
        outcome == CheckOutcome.Failed -> Group.Failed
        else -> Group.Running
    }

@Composable
internal fun CheckList(
    pull: PullRequestDetails,
    actions: PullRequestActions,
    now: () -> Instant,
) {
    val checks = pull.checks
    val time = rememberTime(now, checks.hasRunning)
    if (checks == null) {
        StatusNote(stringResource(R.string.workspace_pull_missed_part))
        return
    }
    val groups =
        Group.entries.associateWith { group ->
            rememberSaveable(group) { mutableStateOf(group != Group.Skipped) }
        }
    var opened by rememberSaveable(pull.number, pull.revision?.head) { mutableStateOf<String?>(null) }
    LazyColumn(Modifier.fillMaxWidth()) {
        if (checks.all.isEmpty() &&
            checks.missing == null
        ) {
            item { StatusNote(stringResource(R.string.status_empty_checks)) }
        }
        for ((group, expanded) in groups) {
            val entries = checks.all.filter { it.group == group }
            if (entries.isEmpty()) continue
            item(group.name) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clickable(
                            role = Role.Button,
                        ) { expanded.value = !expanded.value }
                        .semantics {
                            if (expanded.value) {
                                collapse {
                                    expanded.value = false
                                    true
                                }
                            } else {
                                expand {
                                    expanded.value = true
                                    true
                                }
                            }
                        }
                        .heightIn(min = 48.dp)
                        .padding(horizontal = 16.dp),
                    Arrangement.spacedBy(8.dp),
                    Alignment.CenterVertically,
                ) {
                    Text(stringResource(group.label), color = ZerosColors.fg2, style = ZerosType.smallLabel)
                    Text(entries.size.toString(), color = ZerosColors.fg3, style = ZerosType.small)
                    Icon(
                        painterResource(R.drawable.ic_workspace_unfold),
                        null,
                        Modifier.size(14.dp).rotate(if (expanded.value) 90f else 0f),
                        ZerosColors.fg3,
                    )
                }
            }
            if (expanded.value) {
                items(entries) { check ->
                    val id = check.runId?.toString() ?: check.name + check.startedAt
                    val inline = check.hasLog || (check.url == null && check.reason != null)
                    val showing = opened == id && inline
                    Check(check, time, showing, inline) {
                        if (inline) opened = if (showing) null else id else check.url?.let(actions::open)
                    }
                    if (showing) CheckLogPanel(check, actions)
                }
            }
        }
        checks.missing?.let { item { MissingChecksNote(it) } }
    }
}

/** Why there can be more checks than these, as on the Mac. */
@Composable
private fun MissingChecksNote(missing: MissingChecks) {
    val words =
        if (missing.hasTrouble) R.string.workspace_pull_checks_trouble else R.string.workspace_pull_checks_missing
    val permissions = missing.permissions.mapNotNull { it.known }
    val access =
        when {
            permissions.size == CheckPermission.entries.size -> R.string.workspace_pull_checks_access
            CheckPermission.Actions in permissions -> R.string.workspace_pull_checks_access_actions
            CheckPermission.CommitStatuses in permissions -> R.string.workspace_pull_checks_access_statuses
            else -> null
        }
    val sentences =
        listOfNotNull(
            stringResource(words),
            access?.let { stringResource(it) },
            if (missing.required.isEmpty()) null else requiredWords(missing.required),
        )
    Text(
        sentences.joinToString(" ").withShortWords(),
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
        ZerosColors.fg3,
        style = ZerosType.small,
    )
}

@Composable
private fun requiredWords(names: List<String>): String {
    // Three of them all have their names.
    val more = if (names.size > 3) names.size - 2 else 0
    val named = names.dropLast(more).joinToString()
    return if (more == 0) {
        stringResource(R.string.workspace_pull_checks_required, named)
    } else {
        stringResource(R.string.workspace_pull_checks_required_more, named, more)
    }
}

internal val PullRequestChecks?.hasRunning: Boolean
    get() = this != null && all.any { it.outcome == CheckOutcome.Running && it.startedAt != null }

/** The time to the second, as long as something counts up with it. */
@Composable
internal fun rememberTime(
    now: () -> Instant,
    isRunning: Boolean,
): State<Instant> =
    produceState(now(), isRunning) {
        while (isRunning) {
            value = now()
            delay(SECOND - value.toEpochMilli() % SECOND)
        }
    }

@Composable
private fun Check(
    check: PullRequestCheck,
    time: State<Instant>,
    showing: Boolean,
    inline: Boolean,
    onClick: () -> Unit,
) {
    val duration = check.duration(check.endedAt ?: time.value)
    val words = check.words(duration)
    val state =
        when (check.outcome) {
            CheckOutcome.Failed, CheckOutcome.Waiting, CheckOutcome.Expected -> words
            else -> null
        } ?: stringResource(check.group.label)
    val label = if (inline) null else stringResource(R.string.workspace_open_on_github)
    val clickable = inline || check.url != null
    Row(
        Modifier
            .fillMaxWidth()
            .then(
                if (clickable) {
                    Modifier.clickable(
                        role = Role.Button,
                        onClickLabel = label,
                        onClick = onClick,
                    )
                } else {
                    Modifier
                },
            ).semantics(mergeDescendants = true) {
                stateDescription = state
                if (inline) {
                    if (showing) {
                        collapse {
                            onClick()
                            true
                        }
                    } else {
                        expand {
                            onClick()
                            true
                        }
                    }
                }
            }
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.size(20.dp), Alignment.Center) {
            when (check.outcome) {
                CheckOutcome.Failed -> {
                    CheckIcon(R.drawable.ic_workspace_failed, ZerosColors.redText)
                }

                CheckOutcome.Passed -> {
                    if (check.isSkipped) {
                        Text(
                            "–",
                            color = ZerosColors.fg3,
                        )
                    } else {
                        CheckIcon(R.drawable.ic_workspace_passed, ZerosColors.greenText)
                    }
                }

                CheckOutcome.Running -> {
                    ZerosLoader(size = 15.dp)
                }

                CheckOutcome.Waiting -> {
                    CheckIcon(R.drawable.ic_workspace_person, ZerosColors.yellowText)
                }

                CheckOutcome.Expected -> {
                    Box(Modifier.size(13.dp).border(1.5.dp, ZerosColors.fg3, CircleShape))
                }
            }
        }
        Column(Modifier.weight(1f)) {
            Text(check.name.withShortWords(), style = ZerosType.body)
            if (check.isOptional && check.outcome == CheckOutcome.Failed) {
                Text(stringResource(R.string.status_optional), color = ZerosColors.fg3, style = ZerosType.small)
            }
        }
        val timeLabel =
            when (check.outcome) {
                CheckOutcome.Expected, CheckOutcome.Waiting -> words
                else -> duration?.takeIf { check.endedAt == null || it.seconds > 0 }?.inWords()
            }
        timeLabel?.let {
            Text(it, Modifier.widthIn(max = 120.dp), color = ZerosColors.fg3, style = ZerosType.note)
        }
        if (clickable) {
            Icon(
                painterResource(if (inline) R.drawable.ic_workspace_unfold else R.drawable.ic_workspace_browser),
                null,
                Modifier.size(16.dp).rotate(if (showing) 90f else 0f),
                ZerosColors.fg3,
            )
        }
    }
}

@Composable
private fun CheckIcon(
    icon: Int,
    color: Color,
) {
    Icon(painterResource(icon), null, Modifier.size(17.dp), color)
}

@Composable
private fun PullRequestCheck.words(duration: Duration?): String? {
    // What took no time was only skipped or turned down.
    val time = duration?.takeIf { endedAt == null || it >= Duration.ofSeconds(1) }?.inWords()
    return when (outcome) {
        CheckOutcome.Passed, CheckOutcome.Running -> {
            time
        }

        CheckOutcome.Failed -> {
            val reason =
                when {
                    time == null && isCancelled -> stringResource(R.string.workspace_pull_check_cancelled)
                    time == null -> stringResource(R.string.workspace_pull_check_failed)
                    isCancelled -> stringResource(R.string.workspace_pull_check_cancelled_after, time)
                    else -> stringResource(R.string.workspace_pull_check_failed_after, time)
                }
            if (isOptional) stringResource(R.string.workspace_pull_check_optional, reason) else reason
        }

        CheckOutcome.Waiting -> {
            stringResource(R.string.workspace_pull_check_waiting)
        }

        CheckOutcome.Expected -> {
            stringResource(R.string.workspace_pull_check_expected)
        }
    }
}

private const val SECOND = 1_000L

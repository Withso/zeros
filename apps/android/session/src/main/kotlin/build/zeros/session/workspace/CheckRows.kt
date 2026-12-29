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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.known
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.CheckPermission
import build.zeros.core.pulls.MissingChecks
import build.zeros.core.pulls.PullRequestCheck
import build.zeros.core.pulls.PullRequestChecks
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.delay
import java.time.Duration
import java.time.Instant

/** One row for each check, or only one when nothing about them is open any more. */
internal fun LazyListScope.checks(
    checks: PullRequestChecks,
    time: State<Instant>,
    onOpen: (String) -> Unit,
    onFailed: (PullRequestCheck) -> Unit,
) {
    val missing = checks.missing
    if (checks.all.isEmpty() && missing == null) return
    item {
        WorkspaceHeading(
            stringResource(R.string.workspace_pull_checks),
            note =
                if (checks.all.isEmpty()) {
                    null
                } else {
                    stringResource(R.string.chat_number_of, checks.passed, checks.all.size)
                },
        )
    }
    if (checks.areAllPassed) {
        item { AllPassed(checks.longest) }
        return
    }
    items(checks.all) { check ->
        val url = check.url
        when {
            check.outcome == CheckOutcome.Failed && (check.hasLog || check.reason != null) -> {
                Check(check, time, stringResource(R.string.workspace_pull_log_show)) { onFailed(check) }
            }

            url != null -> {
                Check(check, time, stringResource(R.string.workspace_open_on_github)) { onOpen(url) }
            }

            else -> {
                Check(check, time)
            }
        }
    }
    if (missing != null) item { MissingChecksNote(missing) }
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
    /** What a tap does. */
    label: String? = null,
    onClick: (() -> Unit)? = null,
) {
    // Only a check that runs is drawn again every second.
    val duration = check.duration(check.endedAt ?: time.value)
    CheckRow(
        name = check.name,
        words = check.words(duration),
        state =
            when (check.outcome) {
                CheckOutcome.Passed -> stringResource(R.string.workspace_pull_check_passed)
                CheckOutcome.Running -> stringResource(R.string.chat_task_running)
                CheckOutcome.Failed, CheckOutcome.Waiting, CheckOutcome.Expected -> null
            },
        modifier =
            if (onClick == null) {
                Modifier
            } else {
                Modifier.clickable(onClickLabel = label, role = Role.Button, onClick = onClick)
            },
    ) {
        when (check.outcome) {
            CheckOutcome.Failed -> CheckIcon(R.drawable.ic_workspace_failed, ZerosColors.redText)
            CheckOutcome.Passed -> CheckIcon(R.drawable.ic_workspace_passed, ZerosColors.greenText)
            CheckOutcome.Running -> ZerosLoader(size = 15.dp)
            CheckOutcome.Waiting -> CheckIcon(R.drawable.ic_workspace_person, ZerosColors.yellowText)
            CheckOutcome.Expected -> Box(Modifier.size(13.dp).border(1.5.dp, ZerosColors.fg3, CircleShape))
        }
    }
}

@Composable
private fun AllPassed(longest: Duration?) {
    CheckRow(
        name = stringResource(R.string.workspace_pull_all_passed),
        words = longest?.inWords(),
        state = null,
    ) { CheckIcon(R.drawable.ic_workspace_passed, ZerosColors.greenText) }
}

@Composable
private fun CheckRow(
    name: String,
    words: String?,
    /** For a screen reader, where only the icon tells it. */
    state: String?,
    modifier: Modifier = Modifier,
    /** The icon. */
    content: @Composable () -> Unit,
) {
    val isLarge = isLargeType()
    val end = @Composable {
        if (words != null) Text(words, color = ZerosColors.fg3, style = CheckTime)
    }
    Row(
        modifier
            .fillMaxWidth()
            .semantics(mergeDescendants = true) { if (state != null) stateDescription = state }
            .heightIn(min = 40.dp)
            .padding(horizontal = 16.dp, vertical = 4.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.width(18.dp), Alignment.Center) { content() }
        Column(Modifier.weight(1f)) {
            Text(
                name.withShortWords(),
                color = ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = if (isLarge) Int.MAX_VALUE else 2,
                style = CheckName,
            )
            if (isLarge) end()
        }
        if (!isLarge) end()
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
private val CheckName = ZerosType.text.copy(lineHeight = 22.sp)
private val CheckTime = ZerosType.small.copy(fontSize = 13.5.sp, lineHeight = 18.sp, fontFeatureSettings = "tnum")

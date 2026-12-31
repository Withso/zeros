package build.zeros.session.workspace

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.unit.dp
import build.zeros.core.changes.ChangesState
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.PullRequestDetails
import build.zeros.core.pulls.PullStatus
import build.zeros.core.pulls.status
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

@Composable
internal fun StatusRow(
    label: String,
    value: String? = null,
    color: Color = ZerosColors.fg2,
    onClick: (() -> Unit)? = null,
    external: Boolean = false,
    content: @Composable () -> Unit = {},
) {
    val end = @Composable {
        content()
        if (value != null) Text(value.withShortWords(), color = color, style = ZerosType.body)
    }
    val action = if (external) stringResource(R.string.workspace_open_on_github) else null
    Row(
        Modifier
            .fillMaxWidth()
            .then(
                if (onClick ==
                    null
                ) {
                    Modifier
                } else {
                    Modifier.clickable(role = Role.Button, onClickLabel = action, onClick = onClick)
                },
            ).heightIn(min = 48.dp)
            .padding(horizontal = 16.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (isLargeType()) {
            Column(Modifier.weight(1f)) {
                Text(label, style = ZerosType.body)
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) { end() }
            }
        } else {
            Text(label, Modifier.weight(1f), style = ZerosType.body)
            Row(
                Modifier.widthIn(max = 210.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                end()
            }
        }
        if (external) {
            Icon(painterResource(R.drawable.ic_workspace_browser), null, Modifier.size(18.dp), ZerosColors.fg3)
        } else if (onClick != null) {
            Opens()
        }
    }
}

@Composable
internal fun StatusLine() {
    HorizontalDivider(Modifier.padding(horizontal = 16.dp, vertical = 6.dp), color = ZerosColors.border2)
}

@Composable
internal fun StatusNote(text: String) {
    Text(
        text.withShortWords(),
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        ZerosColors.fg3,
        style = ZerosType.small,
    )
}

@Composable
internal fun StateRow(
    pull: PullRequestDetails?,
    changes: ChangesState?,
    several: Boolean = false,
) {
    val status = pull?.status
    val checks = pull?.checks?.all.orEmpty()
    val failed = checks.count { it.outcome == CheckOutcome.Failed }
    val running = checks.count { it.outcome == CheckOutcome.Running }
    val count = changes?.files?.files?.size
    val words =
        when (status) {
            PullStatus.Conflicts -> {
                stringResource(R.string.status_conflicts)
            }

            PullStatus.Failed -> {
                pluralStringResource(R.plurals.workspace_failed_checks, failed, failed)
            }

            PullStatus.CannotMerge -> {
                stringResource(R.string.status_unstable)
            }

            PullStatus.Ready -> {
                stringResource(R.string.workspace_pull_ready)
            }

            PullStatus.Draft -> {
                stringResource(R.string.workspace_pull_draft)
            }

            PullStatus.Queued -> {
                pull.queuePosition?.let { stringResource(R.string.status_position, it) }
                    ?: stringResource(R.string.status_queue)
            }

            PullStatus.Automatic -> {
                stringResource(R.string.status_auto)
            }

            PullStatus.Approval -> {
                stringResource(R.string.status_approval)
            }

            PullStatus.Running -> {
                pluralStringResource(R.plurals.status_running, running, running)
            }

            PullStatus.Review -> {
                stringResource(R.string.status_review)
            }

            PullStatus.Behind -> {
                stringResource(R.string.status_behind, pull.base.orEmpty())
            }

            PullStatus.Blocked -> {
                stringResource(
                    if (pull.reviewDecision ==
                        "changes_requested"
                    ) {
                        R.string.workspace_pull_review_changes
                    } else {
                        R.string.status_blocked
                    },
                )
            }

            PullStatus.Open -> {
                stringResource(R.string.chat_text_open_picture)
            }

            PullStatus.Merged -> {
                stringResource(
                    if (changes?.hasNewWork ==
                        true
                    ) {
                        R.string.status_changes_after_merge
                    } else {
                        R.string.workspace_pull_merged
                    },
                )
            }

            PullStatus.Closed -> {
                stringResource(R.string.workspace_pull_closed)
            }

            null -> {
                if (count != null &&
                    !several
                ) {
                    pluralStringResource(R.plurals.workspace_pull_files, count, count)
                } else {
                    stringResource(R.string.status_no_pull)
                }
            }
        }
    val color =
        when (status) {
            PullStatus.Merged -> ZerosColors.violetText
            PullStatus.Ready -> ZerosColors.greenText
            PullStatus.Closed, PullStatus.Failed, PullStatus.Conflicts, PullStatus.CannotMerge -> ZerosColors.redText
            else -> ZerosColors.fg2
        }
    StatusRow(stringResource(R.string.status_state), words, color)
}

@Composable
internal fun FileRows(
    pull: PullRequestDetails?,
    changes: ChangesState?,
    onFiles: (() -> Unit)?,
    several: Boolean = false,
) {
    val useWorkspace = pull == null || changes?.hasNewWork == true
    val files = if (changes?.hasNewWork == true) changes.newWorkFiles else changes?.files
    val count = if (useWorkspace) files?.files?.size else pull.changedFiles
    StatusRow(stringResource(R.string.status_files), count?.toString(), onClick = onFiles)
    if (several) return
    val added = if (useWorkspace) files?.additions else pull.additions
    val removed = if (useWorkspace) files?.deletions else pull.deletions
    val lines = changedLines(added?.takeIf { it > 0 }, removed?.takeIf { it > 0 })
    if (lines.isNotEmpty()) StatusRow(stringResource(R.string.status_lines)) { Text(lines, style = ZerosType.body) }
}

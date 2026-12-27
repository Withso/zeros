package build.zeros.session.workspace

import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import build.zeros.core.changes.ChangedFiles
import build.zeros.core.changes.TurnPullRequest
import build.zeros.core.home.PullRequestState
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** Stands at the end of a turn, and only of one that changed something. */
@Composable
public fun TurnChangesBox(
    files: ChangedFiles,
    pullRequest: TurnPullRequest?,
    onChanges: () -> Unit,
    onPullRequest: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (files.files.isEmpty()) return
    WorkspaceBox(modifier) {
        val count = files.files.size
        WorkspaceBoxRow(
            text = AnnotatedString(pluralStringResource(R.plurals.workspace_changes_files_changed, count, count)),
            icon = R.drawable.ic_workspace_changes,
            onClick = onChanges,
        ) { ChangedLines(files.additions, files.deletions) }
        if (pullRequest != null) {
            WorkspaceBoxLine()
            PullRequestRow(pullRequest, onPullRequest)
        }
    }
}

@Composable
private fun PullRequestRow(
    pullRequest: TurnPullRequest,
    onClick: () -> Unit,
) {
    val number = stringResource(R.string.workspace_turn_pull_request, pullRequest.number)
    val (word, color) =
        when (pullRequest.state) {
            null -> null to ZerosColors.fg2
            PullRequestState.Open -> R.string.chat_text_open_picture to ZerosColors.fg2
            PullRequestState.Draft -> R.string.workspace_pull_draft to ZerosColors.fg2
            PullRequestState.Merged -> R.string.workspace_pull_merged to ZerosColors.violetText
            PullRequestState.Closed -> R.string.workspace_pull_closed to ZerosColors.redText
        }
    WorkspaceBoxRow(
        text =
            buildAnnotatedString {
                append(number)
                val title = pullRequest.title?.withShortWords()
                if (title != null) withStyle(SpanStyle(ZerosColors.fg3)) { append(" $title") }
            },
        icon = R.drawable.ic_workspace_pull_request,
        onClick = onClick,
        iconColor = color,
    ) { if (word != null) Text(stringResource(word), color = color, maxLines = 1, style = ZerosType.note) }
}

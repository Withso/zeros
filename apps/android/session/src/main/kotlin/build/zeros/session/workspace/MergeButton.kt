package build.zeros.session.workspace

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalMinimumInteractiveComponentSize
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.pulls.BranchGap
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.MergeFailure
import build.zeros.core.pulls.MergeMethod
import build.zeros.core.pulls.MergeOffer
import build.zeros.core.pulls.PullRequestDetails
import build.zeros.core.pulls.PullRequestFix
import build.zeros.core.pulls.PullRequestRevision
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.design.zerosMenuButton
import build.zeros.session.R

/** The next step for [pull], and what is to say about the last one. Nothing where nothing can be done. */
@Composable
internal fun PullBottom(
    pull: PullRequestDetails,
    isMerging: Boolean,
    failure: MergeFailure?,
    isAgentWorking: Boolean,
    checking: Boolean,
    anchor: ZerosMenuAnchor,
    /** Null where nothing can be sent. */
    onFix: ((PullRequestFix) -> Unit)?,
    onMerge: (MergeMethod) -> Unit,
    onMore: () -> Unit,
) {
    val fix = pull.fix.takeIf { onFix != null }
    val merge = pull.merge
    val hasButton = fix != null || merge is MergeOffer.Ways || isMerging
    if (failure != null) BottomLine(stringResource(failure.words), ZerosColors.redText, isNews = true)
    // An agent that works will still change what lies in the workspace.
    val gap = pull.gap.takeIf { merge is MergeOffer.Ways && !isMerging }
    when {
        isAgentWorking && hasButton -> BottomLine(stringResource(R.string.workspace_pull_agent_working))
        gap != null -> BottomLine(stringResource(gap.words))
    }
    when {
        fix != null && !isMerging && !isAgentWorking -> {
            BottomRow {
                WorkspaceButton(
                    text = stringResource(if (pull.hasConflicts) R.string.status_resolve else R.string.status_fix),
                    onClick = { onFix?.invoke(fix) },
                    modifier = Modifier.weight(1f),
                    isEnabled = !isAgentWorking && !checking,
                )
            }
        }

        (merge is MergeOffer.Ways && !isAgentWorking && gap == null) || isMerging -> {
            val isEnabled = !checking && !isMerging && !isAgentWorking && gap == null
            MergeButton(merge as? MergeOffer.Ways, pull, isMerging, isEnabled, anchor, onMerge, onMore)
        }

        merge == MergeOffer.NoPermission -> {
            BottomLine(stringResource(R.string.workspace_pull_merge_not_allowed, pull.repository).withShortWords())
        }

        merge == MergeOffer.NoMethod -> {
            BottomLine(stringResource(R.string.workspace_pull_merge_no_method))
        }
    }
}

/** Merges in the usual way, and has the others behind its arrow. */
@Composable
internal fun MergeButton(
    /** Null while GitHub looks at it again in the middle of a merge. */
    ways: MergeOffer.Ways?,
    pull: PullRequestDetails,
    isMerging: Boolean,
    isEnabled: Boolean,
    anchor: ZerosMenuAnchor,
    onMerge: (MergeMethod) -> Unit,
    onMore: () -> Unit,
) {
    val hasMore = ways != null && ways.others.isNotEmpty()
    val merging = stringResource(R.string.workspace_pull_merging)
    val way = ways?.let { stringResource(it.usual.words) }
    val failed =
        pull.checks
            ?.all
            .orEmpty()
            .filter { it.outcome == CheckOutcome.Failed }
    BottomRow {
        if (failed.isNotEmpty()) {
            val words =
                if (failed.all {
                        it.isCancelled
                    }
                ) {
                    R.plurals.workspace_cancelled_checks
                } else {
                    R.plurals.workspace_failed_checks
                }
            Text(
                pluralStringResource(words, failed.size, failed.size),
                Modifier
                    .align(Alignment.CenterVertically)
                    .weight(0.65f)
                    .padding(end = 6.dp)
                    .clip(CircleShape)
                    .background(ZerosColors.yellowBg)
                    .padding(horizontal = 10.dp, vertical = 4.dp),
                color = ZerosColors.yellowText,
                style = ZerosType.smallLabel,
                textAlign = TextAlign.Center,
            )
        }
        WorkspaceButton(
            text = stringResource(R.string.workspace_pull_merge),
            onClick = { ways?.let { onMerge(it.usual) } },
            modifier =
                Modifier.weight(1f).fillMaxHeight().semantics {
                    if (isMerging) stateDescription = merging
                    // The button is short for one of the ways.
                    if (way != null) onClick(way, action = null)
                },
            isEnabled = isEnabled,
            busy = isMerging,
            shape = if (hasMore) StartShape else CircleShape,
        )
        if (hasMore) {
            val more = stringResource(R.string.workspace_pull_merge_more)
            Box(
                Modifier
                    .zerosMenuButton(anchor)
                    .width(48.dp)
                    .fillMaxHeight()
                    .clip(EndShape)
                    .background(if (isEnabled) ZerosColors.fg1 else ZerosColors.selectedBg)
                    .clickable(isEnabled, role = Role.DropdownList, onClick = onMore)
                    .semantics { contentDescription = more },
                Alignment.Center,
            ) {
                Icon(
                    painterResource(R.drawable.ic_workspace_fold),
                    null,
                    Modifier.size(17.dp),
                    if (isEnabled) ZerosColors.primaryButtonFg else ZerosColors.fg2,
                )
            }
        }
    }
}

@Composable
private fun BottomRow(content: @Composable RowScope.() -> Unit) {
    // The halves of a button touch, so the room that a finger needs lies around them and not between them.
    CompositionLocalProvider(LocalMinimumInteractiveComponentSize provides Dp.Unspecified) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 6.dp)
                .height(IntrinsicSize.Min),
            Arrangement.spacedBy(2.dp),
            content = content,
        )
    }
}

@Composable
private fun BottomLine(
    text: String,
    color: Color = ZerosColors.fg3,
    isNews: Boolean = false,
) {
    Text(
        text,
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 24.dp, vertical = 8.dp)
            .then(if (isNews) Modifier.semantics { liveRegion = LiveRegionMode.Polite } else Modifier),
        color,
        textAlign = TextAlign.Center,
        style = ZerosType.small,
    )
}

/** What the person is asked before a merge. It keeps what the page showed then, whatever comes in meanwhile. */
internal class MergeQuestion private constructor(
    val title: String,
    val method: MergeMethod,
    val revision: PullRequestRevision,
    /** The person chose this way, so the button says it. */
    val isNamed: Boolean,
) {
    constructor(
        pull: PullRequestDetails,
        method: MergeMethod,
        revision: PullRequestRevision,
        isNamed: Boolean = false,
    ) :
        this(pull.title.orEmpty().trim(), method, revision, isNamed)

    companion object {
        // Leave room for the rest of the activity state. An oversized question must be asked
        // again after recreation because a shortened revision cannot identify what was shown.
        private const val MAX_SAVED_CHARS = 8_192

        val Saver: Saver<MergeQuestion?, Any> =
            listSaver(
                save = { asks ->
                    if (asks == null) {
                        emptyList()
                    } else {
                        with(asks.revision) {
                            val choice = listOf(asks.title, asks.method.name, asks.isNamed)
                            val commits = listOf(number, head, baseBranch, base)
                            val saved = choice + commits + listOf(connection, contextRevision, headBranch, repositoryId)
                            val characters = saved.sumOf { (it as? String)?.length ?: 0 }
                            if (characters <= MAX_SAVED_CHARS) saved else emptyList()
                        }
                    }
                },
                restore = { saved ->
                    val (title, method, isNamed) = saved
                    val (number, head, baseBranch, base, connection) = saved.drop(3)
                    MergeQuestion(
                        title = title as String,
                        method = MergeMethod.valueOf(method as String),
                        revision =
                            PullRequestRevision(
                                number = number as Int,
                                head = head as String,
                                baseBranch = baseBranch as String,
                                base = base as String,
                                connection = connection as String?,
                                contextRevision = saved.getOrNull(8) as String?,
                                headBranch = saved.getOrNull(9) as String?,
                                repositoryId = saved.getOrNull(10) as String?,
                            ),
                        isNamed = isNamed as Boolean,
                    )
                },
            )
    }
}

/** The one step that can't be taken back is asked for once more. */
@Composable
internal fun MergeDialog(
    question: MergeQuestion,
    onMerge: () -> Unit,
    onCancel: () -> Unit,
    canConfirm: Boolean = true,
) {
    val title = question.title
    val (number, _, branch) = question.revision
    WorkspaceDialog(
        title = stringResource(R.string.workspace_pull_merge_question, number.toString(), branch).withShortWords(),
        confirm = stringResource(if (question.isNamed) question.method.words else R.string.workspace_pull_merge),
        onConfirm = onMerge,
        canConfirm = canConfirm,
        onCancel = onCancel,
    ) {
        Text(
            stringResource(
                R.string.workspace_pull_merge_warning,
                if (title.isEmpty() || title.last() in SENTENCE_ENDS) title else "$title.",
            ).withShortWords(),
            color = ZerosColors.fg2,
            style = DialogText,
        )
    }
}

/** GitHub's own names, as on the Mac. */
@get:StringRes
internal val MergeMethod.words: Int
    get() =
        when (this) {
            MergeMethod.Squash -> R.string.workspace_pull_merge_squash
            MergeMethod.Rebase -> R.string.workspace_pull_merge_rebase
            MergeMethod.Commit -> R.string.workspace_pull_merge_commit
        }

internal val MergeFailure.words: Int
    get() =
        when (this) {
            MergeFailure.Changed -> R.string.workspace_pull_failure_changed
            MergeFailure.OtherConnection -> R.string.workspace_pull_failure_connection
            MergeFailure.Blocked -> R.string.workspace_pull_failure_blocked
            MergeFailure.NoPermission -> R.string.workspace_pull_failure_permission
            MergeFailure.NoConnection -> R.string.workspace_pull_failure_no_connection
            MergeFailure.NotMerged -> R.string.workspace_pull_failure_not_merged
            MergeFailure.Unknown -> R.string.workspace_pull_failure_unknown
        }

/** As the Mac says why it can't be merged yet. */
private val BranchGap.words: Int
    get() =
        when (this) {
            BranchGap.Conflicts -> R.string.workspace_pull_gap_conflicts
            BranchGap.Uncommitted -> R.string.workspace_pull_gap_uncommitted
            BranchGap.Diverged -> R.string.workspace_pull_gap_diverged
            BranchGap.Ahead -> R.string.workspace_pull_gap_ahead
            BranchGap.Behind -> R.string.workspace_pull_gap_behind
        }

private const val SENTENCE_ENDS = ".!?…"
private val DialogText = ZerosType.text.copy(lineHeight = 22.sp)
private val StartShape = RoundedCornerShape(topStartPercent = 50, bottomStartPercent = 50)
private val EndShape = RoundedCornerShape(topEndPercent = 50, bottomEndPercent = 50)

package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.changes.ChangesState
import build.zeros.core.pulls.CheckLog
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.ConflictFiles
import build.zeros.core.pulls.MergeMethod
import build.zeros.core.pulls.MergeOffer
import build.zeros.core.pulls.PullRequestCheck
import build.zeros.core.pulls.PullRequestDetails
import build.zeros.core.pulls.PullRequestFailure
import build.zeros.core.pulls.PullRequestFix
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.core.pulls.PullRequestRevision
import build.zeros.core.pulls.PullRequestStanding
import build.zeros.design.ZerosBack
import build.zeros.design.ZerosButton
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosRefresh
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.launch
import java.time.Instant

/** What a person can do on the page of a pull request. */
public interface PullRequestActions {
    public fun back()

    /** Opens a page of GitHub, or of whoever runs a check, in the browser. */
    public fun open(url: String)

    public fun openChanges()

    /** Goes on until the read is done. */
    public suspend fun refresh()

    public suspend fun log(check: PullRequestCheck): CheckLog

    public fun merge(
        method: MergeMethod,
        saw: PullRequestRevision,
    )

    /** Gives the job to the agent, and leads to the chat in which it works. */
    public fun fix(fix: PullRequestFix)

    /** The merge that was asked for here is done, so the page can close and show it in the chat. */
    public fun merged()
}

/** A pull request to read, and the one thing that comes next for it. */
@Composable
public fun PullRequestPage(
    state: PullRequestPageState,
    actions: PullRequestActions,
    modifier: Modifier = Modifier,
    /** The names of the files that were changed on both sides. Null where nobody knows them. */
    conflictingFiles: List<String>? = null,
    /** While an agent works in the workspace or waits for an answer, nothing is merged and no other job begins. */
    isAgentWorking: Boolean = false,
    /** Nothing can be sent from here, so no agent can be asked to fix anything. */
    isFixHidden: Boolean = false,
    conflictsTruncated: Boolean = false,
    now: () -> Instant = Instant::now,
    comments: PullCommentActions? = null,
    changes: ChangesState? = null,
    offline: Boolean = false,
    nested: Boolean = false,
    onCreate: (() -> Unit)? = null,
    onReady: ((PullRequestRevision) -> Unit)? = null,
    onArchive: (() -> Unit)? = null,
) {
    val reading = comments?.reading ?: remember { CommentReading() }
    val active = reading.active.takeUnless { state.isViewOnly }
    val shown = active?.page ?: state
    val pull = shown.pull
    val commentRows = commentRows(state, reading, comments, actions)
    val ways = pull?.merge as? MergeOffer.Ways
    val anchor = remember { ZerosMenuAnchor() }
    var isMenuOpen by remember { mutableStateOf(false) }
    var question by rememberSaveable(stateSaver = MergeQuestion.Saver) { mutableStateOf(null) }
    var isAsked by rememberSaveable { mutableStateOf(false) }
    val initial = if (comments?.opensComment == true) StatusSection.Activity else StatusSection.Overview
    var section by rememberSaveable { mutableStateOf(initial) }
    val canMerge =
        !offline && state.failure == null && !state.isMissed && ways != null && !isAgentWorking && pull.gap == null
    val isMenuShown = isMenuOpen && canMerge

    val isMerged = isAsked && pull?.standing == PullRequestStanding.Merged
    LaunchedEffect(isMerged, state.mergeFailure) {
        if (isMerged) actions.merged()
        if (isMerged || state.mergeFailure != null) isAsked = false
    }
    LaunchedEffect(canMerge, ways?.revision, question) {
        // Nothing that was asked before comes back when it is ready again.
        if (!canMerge || (question != null && question?.revision != ways.revision)) {
            isMenuOpen = false
            question = null
        }
    }
    Box(modifier.fillMaxWidth()) {
        val back = { section = StatusSection.Overview }
        val known = pull != null && !state.isViewOnly && !state.hasReason
        val available =
            !offline && !state.isViewOnly && !state.isMissed &&
                (state.failure == null || state.failure == PullRequestFailure.NotFound)
        val overview = StatusSection.Overview
        val current = if (known) section else overview
        val scope = rememberCoroutineScope()
        var refreshing by remember { mutableStateOf(false) }
        val retry = {
            if (!refreshing && !state.isViewOnly) {
                scope.launch {
                    refreshing = true
                    try {
                        actions.refresh()
                    } finally {
                        refreshing = false
                    }
                }
            }
            Unit
        }
        val list = rememberLazyListState()
        val conflicts = conflictingFiles?.let { ConflictFiles(it, conflictsTruncated) }
        ZerosBack(
            current = current,
            behind = overview.takeIf { current != it },
            onBack = back,
            isEnabled = active == null && !isMenuShown,
        ) { page ->
            Column(
                Modifier.fillMaxWidth().then(
                    if (isMenuShown ||
                        active != null
                    ) {
                        Modifier.clearAndSetSemantics {}
                    } else {
                        Modifier
                    },
                ),
            ) {
                val items = pull?.comments?.items.orEmpty()
                StatusTitle(
                    stringResource(page.title),
                    if (page ==
                        overview
                    ) {
                        actions::back
                    } else {
                        back
                    },
                    close = page == overview && !nested,
                ) {
                    if (page == StatusSection.Activity && items.isNotEmpty() && comments?.canAdd == true) {
                        ZerosIconButton(
                            R.drawable.ic_status_comment,
                            stringResource(
                                if (pull?.comments?.threadsTruncated == true || pull?.comments?.inlineKnown == false) {
                                    R.string.status_add_loaded
                                } else {
                                    R.string.status_add_all
                                },
                            ),
                            { comments.addAll(items) },
                        )
                    }
                }
                if (offline) {
                    StatusNote(stringResource(shown.mergeFailure?.words ?: R.string.chat_offline))
                } else if (shown.isMissed && !shown.hasReason) {
                    ZerosPill(stringResource(R.string.workspace_not_up_to_date), onClick = retry)
                }
                when (page) {
                    StatusSection.Overview -> {
                        val create =
                            onCreate?.takeIf {
                                available && !state.isLoading && !isAgentWorking &&
                                    (
                                        (pull == null && shown.failure == PullRequestFailure.NotFound) ||
                                            pull?.standing == PullRequestStanding.Merged
                                    )
                            }
                        val offer = changes?.offersPullRequest == true && create != null
                        val noPull = pull == null && shown.failure == PullRequestFailure.NotFound
                        ZerosRefresh(
                            refreshing,
                            retry,
                            stringResource(R.string.workspace_refreshing),
                            Modifier.weight(1f, fill = !noPull),
                        ) {
                            Overview(shown, changes, conflicts, list, actions, offline, refreshing, retry) {
                                section =
                                    it
                            }
                        }
                        if (changes != null && create != null &&
                            (offer || changes.isAskingForPullRequest || changes.refusal != null)
                        ) {
                            PullRequestAction(changes, create)
                        }
                        if (onArchive != null && !offline && !isAgentWorking &&
                            (
                                pull?.standing == PullRequestStanding.Merged ||
                                    pull?.standing == PullRequestStanding.Closed
                            )
                        ) {
                            StatusButton(
                                stringResource(R.string.workspace_details_archive),
                                onArchive,
                                quiet = offer || changes?.isAskingForPullRequest == true,
                            )
                        }
                        if (available && pull != null) {
                            if (shown.readyFailed) StatusNote(stringResource(R.string.status_ready_failed))
                            val revision = pull.revision
                            if (pull.canMarkReady && onReady != null && revision != null && !isAgentWorking) {
                                StatusButton(
                                    stringResource(R.string.status_mark_ready),
                                    { onReady(revision) },
                                    busy = shown.markingReady,
                                    enabled = !state.isLoading,
                                )
                            }
                            if (pull.standing != PullRequestStanding.Draft) {
                                PullBottom(
                                    pull,
                                    state.isMerging,
                                    state.mergeFailure,
                                    isAgentWorking,
                                    state.isLoading,
                                    anchor,
                                    if (isFixHidden || pull.inMergeQueue) null else actions::fix,
                                    { method ->
                                        if (ways != null) {
                                            question = MergeQuestion(pull, method, ways.revision)
                                        }
                                    },
                                    { isMenuOpen = true },
                                )
                            }
                        }
                    }

                    StatusSection.Activity -> {
                        if (pull?.comments?.threadsTruncated == true || pull?.comments?.inlineKnown == false) {
                            StatusNote(stringResource(R.string.status_comments_partial))
                        }
                        if (pull != null) ActivityRows(pull, commentRows, now)
                    }

                    StatusSection.Description -> {
                        if (pull != null) Description(pull, actions::open)
                    }

                    StatusSection.Checks -> {
                        if (pull != null) CheckList(pull, actions, now)
                    }
                }
            }
        }
        if (ways != null) {
            ZerosMenu(
                page = if (isMenuShown) Unit else null,
                name = { stringResource(R.string.workspace_pull_merge_more) },
                onPage = { isMenuOpen = it != null },
                anchor = anchor,
                hasChecks = { false },
            ) {
                for (method in ways.others) {
                    ZerosMenuItem(
                        text = stringResource(method.words),
                        onClick = {
                            isMenuOpen = false
                            question = MergeQuestion(pull, method, ways.revision, isNamed = true)
                        },
                    )
                }
            }
        }
    }
    question?.let { asks ->
        val canConfirm = canMerge && !state.isLoading && ways.revision == asks.revision
        MergeDialog(
            question = asks,
            canConfirm = canConfirm,
            onMerge = {
                // A second tap can come before the question is gone from the screen.
                if (question === asks && canConfirm) {
                    question = null
                    isAsked = true
                    actions.merge(asks.method, asks.revision)
                }
            },
            onCancel = { question = null },
        )
    }
}

private enum class StatusSection(
    val title: Int,
) {
    Overview(R.string.workspace_status),
    Activity(R.string.status_activity),
    Description(R.string.status_description),
    Checks(R.string.workspace_pull_checks),
}

@Composable
internal fun StatusButton(
    text: String,
    onClick: () -> Unit,
    quiet: Boolean = false,
    busy: Boolean = false,
    enabled: Boolean = true,
) {
    val modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 6.dp)
    if (quiet) {
        ZerosSmallButton(
            text,
            onClick,
            modifier,
            busy = busy,
            isEnabled = enabled,
            height = 40.dp,
        )
    } else {
        ZerosButton(text, onClick, modifier, height = 40.dp, busy = busy, isEnabled = enabled)
    }
}

private val PullRequestDetails.isIncomplete: Boolean
    get() = !isKnown || checks == null || reviews == null || comments?.inlineKnown == false

/** The workspace itself knows only the title and the state. */
private val PullRequestDetails.isKnown: Boolean get() = changedFiles != null || merge != null || checks != null

/** There is more to say than that something is old. */
private val PullRequestPageState.hasReason: Boolean
    get() = failure == PullRequestFailure.NoConnection || failure == PullRequestFailure.NoAccess

/** Why something isn't here. Null while it can still come, and when nothing is missing. */
private val PullRequestPageState.missing: Int?
    get() {
        val pull = pull
        return when {
            isViewOnly -> R.string.workspace_pull_view_only
            failure == PullRequestFailure.NoConnection -> R.string.workspace_pull_no_connection
            failure == PullRequestFailure.NoAccess -> R.string.workspace_pull_no_access
            failure == PullRequestFailure.NotFound -> R.string.workspace_pull_not_found
            failure != null && (pull == null || !pull.isKnown) -> R.string.workspace_pull_missed
            pull != null && pull.isIncomplete && !isLoading -> R.string.workspace_pull_missed_part
            else -> null
        }
    }

@Composable
private fun MissingLine(
    text: String,
    tryAgain: String?,
    isTrying: Boolean,
    onTryAgain: () -> Unit,
) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.Start,
    ) {
        Text(text, color = ZerosColors.fg2, style = ZerosType.small)
        if (tryAgain != null) ZerosSmallButton(tryAgain, onTryAgain, Modifier.padding(top = 4.dp), busy = isTrying)
    }
}

@Composable
private fun Conflicts(
    pull: PullRequestDetails,
    files: ConflictFiles?,
) {
    Column(
        Modifier
            .padding(start = 16.dp, end = 16.dp, bottom = 8.dp)
            .fillMaxWidth()
            .clip(ConflictShape)
            .background(ZerosColors.bg3)
            .border(1.dp, ZerosColors.border2, ConflictShape)
            .padding(horizontal = 15.dp, vertical = 11.dp)
            .semantics(mergeDescendants = true) { },
        Arrangement.spacedBy(2.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(
                painterResource(R.drawable.ic_workspace_warning),
                null,
                Modifier.size(16.dp),
                ZerosColors.yellowText,
            )
            Text(
                stringResource(R.string.workspace_pull_conflicts, pull.base.orEmpty()).withShortWords(),
                color = ZerosColors.fg1,
                style = ConflictTitle,
            )
        }
        if (files != null && files.paths.isNotEmpty()) {
            Text(conflictWords(files).withShortWords(), color = ZerosColors.fg2, style = ZerosType.small)
        }
    }
}

@Composable
private fun conflictWords(files: ConflictFiles): String {
    val names = files.paths.map { it.substringAfterLast('/') }
    if (files.truncated) return stringResource(R.string.workspace_pull_conflict_truncated, names.first())
    return when (names.size) {
        1 -> {
            stringResource(R.string.workspace_pull_conflict_one, names[0])
        }

        2 -> {
            stringResource(R.string.workspace_pull_conflict_two, names[0], names[1])
        }

        else -> {
            val more = names.size - 1
            pluralStringResource(R.plurals.workspace_pull_conflict_more, more, names[0], more)
        }
    }
}

private val ConflictTitle = ZerosType.text.copy(lineHeight = 22.sp, fontWeight = FontWeight.Medium)
private val ConflictShape = RoundedCornerShape(14.dp)

@Composable
private fun Overview(
    state: PullRequestPageState,
    changes: ChangesState?,
    conflicts: ConflictFiles?,
    list: LazyListState,
    actions: PullRequestActions,
    offline: Boolean,
    refreshing: Boolean,
    retry: () -> Unit,
    show: (StatusSection) -> Unit,
) {
    val refresh = stringResource(R.string.workspace_refresh)
    val pull = state.pull
    val noPull = pull == null && state.failure == PullRequestFailure.NotFound
    val missing = state.missing?.takeUnless { noPull || offline }
    val modifier =
        if (state.isViewOnly) {
            Modifier
        } else {
            Modifier.semantics {
                customActions =
                    listOf(
                        CustomAccessibilityAction(refresh) {
                            retry()
                            true
                        },
                    )
            }
        }
    LazyColumn(modifier, list) {
        if (missing != null) {
            item {
                MissingLine(
                    stringResource(missing),
                    if (state.isViewOnly) null else stringResource(R.string.chat_try_again),
                    state.isLoading || refreshing,
                    retry,
                )
            }
        }
        if (pull != null || noPull) {
            item { StateRow(pull, changes) }
            if (pull != null) {
                item {
                    pull.title?.let {
                        Text(
                            it.withShortWords(),
                            Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 8.dp)
                                .semantics { heading() },
                            style = ZerosType.body,
                        )
                    }
                    pull.author?.let {
                        StatusRow(stringResource(R.string.status_author), it) { FirstLetter(it) }
                    }
                    StatusRow(
                        stringResource(R.string.workspace_pull),
                        "#${pull.number}",
                        onClick = pull.url?.let { { actions.open(it) } },
                        external = pull.url != null,
                    )
                }
                if (!state.isViewOnly && !state.hasReason) {
                    item { StatusLine() }
                    item { StatusLinks(pull, show) }
                }
            }
            item { StatusLine() }
            item { FileRows(pull, changes, if (state.isViewOnly) null else actions::openChanges) }
            if (pull?.hasConflicts == true) item { Conflicts(pull, conflicts) }
            if (noPull) item { Box(Modifier.size(16.dp)) }
        }
        if (state.isLoading && (pull == null || pull.isIncomplete)) {
            item {
                val label = stringResource(R.string.workspace_pull_loading)
                Box(Modifier.fillMaxWidth().padding(16.dp), Alignment.Center) {
                    ZerosLoader(Modifier.semantics { contentDescription = label })
                }
            }
        }
    }
}

@Composable
private fun StatusLinks(
    pull: PullRequestDetails,
    show: (StatusSection) -> Unit,
) {
    val comments = pull.comments
    val commits = pull.commits
    val count =
        if (comments?.inlineKnown == true && pull.reviews != null && commits != null) {
            (comments.items.size + commits.size).toString() + if (comments.threadsTruncated) "+" else ""
        } else {
            null
        }
    StatusRow(stringResource(R.string.status_activity), count, onClick = { show(StatusSection.Activity) })
    StatusRow(stringResource(R.string.status_description), onClick = { show(StatusSection.Description) })
    val checks = pull.checks
    val counted = checks?.all?.filterNot { it.isSkipped }
    val passed = counted?.count { it.outcome == CheckOutcome.Passed }
    val failed = counted?.any { it.outcome == CheckOutcome.Failed } == true
    StatusRow(
        stringResource(R.string.workspace_pull_checks),
        if (counted != null && checks.missing == null) "$passed/${counted.size}" else null,
        if (failed) ZerosColors.redText else ZerosColors.fg2,
        onClick = { show(StatusSection.Checks) },
    )
}

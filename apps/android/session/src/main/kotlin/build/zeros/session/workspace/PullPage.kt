package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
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
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.pulls.CheckLog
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
    var opened by rememberSaveable(stateSaver = checkSaver(pull)) { mutableStateOf(null) }
    val canMerge = ways != null && !isAgentWorking && pull.gap == null
    val isMenuShown = isMenuOpen && canMerge
    val github = stringResource(R.string.workspace_open_on_github)

    val isMerged = isAsked && pull?.standing == PullRequestStanding.Merged
    LaunchedEffect(isMerged, state.mergeFailure) {
        if (isMerged) actions.merged()
        if (isMerged || state.mergeFailure != null) isAsked = false
    }
    LaunchedEffect(canMerge) {
        // Nothing that was asked before comes back when it is ready again.
        if (!canMerge) {
            isMenuOpen = false
            question = null
        }
    }
    Box(modifier.fillMaxSize()) {
        WorkspacePage(
            title = stringResource(R.string.workspace_pull),
            onBack = actions::back,
            modifier =
                Modifier
                    .fillMaxSize()
                    .then(
                        if (isMenuShown || opened != null ||
                            active != null
                        ) {
                            Modifier.clearAndSetSemantics { }
                        } else {
                            Modifier
                        },
                    ),
            note =
                pull?.let {
                    val repository = it.repository.substringAfterLast('/')
                    AnnotatedString(
                        stringResource(R.string.workspace_pull_place, repository, it.number).withShortWords(),
                    )
                },
            buttons = {
                pull?.url?.let { url ->
                    ZerosIconButton(R.drawable.ic_workspace_browser, github, { actions.open(url) }, size = 20.dp)
                }
            },
        ) {
            val conflicts = conflictingFiles?.let { ConflictFiles(it, conflictsTruncated) }
            PullBody(
                shown,
                conflicts,
                now,
                actions,
                commentRows,
                onFailed = { opened = it },
                modifier = Modifier.weight(1f),
            )
            if (pull != null) {
                PullBottom(
                    pull = pull,
                    isMerging = state.isMerging,
                    failure = state.mergeFailure,
                    isAgentWorking = isAgentWorking,
                    anchor = anchor,
                    onFix = if (isFixHidden) null else actions::fix,
                    onMerge = { method -> if (ways != null) question = MergeQuestion(pull, method, ways.revision) },
                    onMore = { isMenuOpen = true },
                )
            }
        }
        ZerosMenu(
            page = if (isMenuShown) Unit else null,
            name = { stringResource(R.string.workspace_pull_merge_more) },
            onPage = { isMenuOpen = it != null },
            anchor = anchor,
            hasChecks = { false },
        ) {
            for (method in ways?.others.orEmpty()) {
                ZerosMenuItem(
                    text = stringResource(method.words),
                    onClick = {
                        isMenuOpen = false
                        if (ways != null) question = MergeQuestion(pull, method, ways.revision, isNamed = true)
                    },
                )
            }
        }
        CheckLogSheet(opened, actions::log, actions::open, onClose = { opened = null })
        CommentOver(active, reading, commentRows, actions::open)
    }
    question?.let { asks ->
        MergeDialog(
            question = asks,
            onMerge = {
                // A second tap can come before the question is gone from the screen.
                if (question === asks) {
                    question = null
                    isAsked = true
                    actions.merge(asks.method, asks.revision)
                }
            },
            onCancel = { question = null },
        )
    }
}

/** Finds the check again among those of [pull], which are still known after the phone was turned. */
private fun checkSaver(pull: PullRequestDetails?) =
    listSaver<PullRequestCheck?, Any?>(
        save = { listOf(it?.name, it?.startedAt?.toEpochMilli()) },
        restore = { (name, startedAt) ->
            pull?.checks?.all?.find { it.name == name && it.startedAt?.toEpochMilli() == startedAt }
        },
    )

/** Everything between the bar and the button. */
@Composable
private fun PullBody(
    state: PullRequestPageState,
    conflictingFiles: ConflictFiles?,
    now: () -> Instant,
    actions: PullRequestActions,
    commentRows: CommentRows,
    onFailed: (PullRequestCheck) -> Unit,
    modifier: Modifier = Modifier,
) {
    val scope = rememberCoroutineScope()
    var isPulled by remember { mutableStateOf(false) }
    var isTrying by remember { mutableStateOf(false) }
    val list = rememberLazyListState()
    val pull = {
        scope.launch {
            isPulled = true
            try {
                actions.refresh()
            } finally {
                isPulled = false
            }
        }
        Unit
    }
    val tryAgain = {
        scope.launch {
            isTrying = true
            try {
                actions.refresh()
            } finally {
                isTrying = false
            }
        }
        Unit
    }
    val time = rememberTime(now, isRunning = state.pull?.checks.hasRunning)
    val content = @Composable {
        if (state.isMissed && !state.hasReason && !isPulled) {
            Box(Modifier.fillMaxWidth(), Alignment.Center) {
                ZerosPill(stringResource(R.string.workspace_not_up_to_date), onClick = pull)
            }
        }
        PullList(list, state, isTrying, tryAgain) { details ->
            item { PullHead(details) }
            if (details.hasConflicts) item { Conflicts(details, conflictingFiles) }
            details.changedFiles?.let { item { ChangedFiles(it, details, actions::openChanges) } }
            details.checks?.let { checks(it, time, onOpen = actions::open, onFailed) }
            details.reviews?.let(::reviews)
            details.comments?.let { comments(it, commentRows) }
        }
    }
    if (state.isViewOnly) {
        // There is nothing to read again.
        Column(modifier) { content() }
        return
    }
    val refresh = stringResource(R.string.workspace_refresh)
    ZerosRefresh(
        isRefreshing = isPulled,
        onRefresh = pull,
        label = stringResource(R.string.workspace_refreshing),
        modifier =
            modifier.fillMaxSize().semantics {
                customActions =
                    listOf(
                        CustomAccessibilityAction(refresh) {
                            pull()
                            true
                        },
                    )
            },
        content = content,
    )
}

/** The pull request with a last line about what is missing, or only that line. */
@Composable
private fun PullList(
    list: LazyListState,
    state: PullRequestPageState,
    isTrying: Boolean,
    onTryAgain: () -> Unit,
    rows: LazyListScope.(PullRequestDetails) -> Unit,
) {
    val details = state.pull
    val missing = state.missing?.let { stringResource(it) }
    val tryAgain = if (state.isViewOnly) null else stringResource(R.string.chat_try_again)
    LazyColumn(Modifier.fillMaxSize(), list) {
        if (details != null) rows(details)
        when {
            missing != null && details != null -> {
                item { MissingLine(missing, tryAgain, isTrying, onTryAgain) }
            }

            missing != null -> {
                // It doesn't scroll, but as a list it can be pulled down.
                item {
                    PageQuiet(
                        text = missing,
                        modifier = Modifier.fillParentMaxSize(),
                        action = tryAgain,
                        busy = isTrying,
                        onAction = onTryAgain,
                    )
                }
            }

            details == null || details.isIncomplete -> {
                item {
                    val loading = stringResource(R.string.workspace_pull_loading)
                    Box(
                        if (details == null) Modifier.fillParentMaxSize() else Modifier.fillMaxWidth().padding(24.dp),
                        Alignment.Center,
                    ) { ZerosLoader(Modifier.semantics { contentDescription = loading }) }
                }
            }
        }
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

/** What it is, how it stands and where it goes. */
@Composable
private fun PullHead(pull: PullRequestDetails) {
    Column(
        Modifier.fillMaxWidth().padding(start = 16.dp, top = 6.dp, end = 16.dp, bottom = 12.dp),
        Arrangement.spacedBy(10.dp),
    ) {
        pull.title?.let {
            Text(
                it.withShortWords(),
                Modifier.semantics { heading() },
                ZerosColors.fg1,
                style = PullTitle,
            )
        }
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            StandingChip(pull.standing)
            val branch = pull.branch
            val base = pull.base
            if (branch != null && base != null) {
                Text(
                    stringResource(R.string.workspace_pull_branches, branch, base).withShortWords(),
                    color = ZerosColors.fg3,
                    style = ZerosType.small,
                )
            }
        }
    }
}

@Composable
private fun StandingChip(standing: PullRequestStanding) {
    val (words, ground, color) =
        when (standing) {
            PullRequestStanding.Open -> {
                Triple(R.string.chat_text_open_picture, ZerosColors.bg2, ZerosColors.fg2)
            }

            PullRequestStanding.Draft -> {
                Triple(R.string.workspace_pull_draft, ZerosColors.bg2, ZerosColors.fg3)
            }

            PullRequestStanding.NeedsAttention -> {
                Triple(R.string.workspace_pull_needs_attention, ZerosColors.yellowBg, ZerosColors.yellowText)
            }

            PullRequestStanding.ReadyToMerge -> {
                Triple(R.string.workspace_pull_ready, ZerosColors.greenBg, ZerosColors.greenText)
            }

            PullRequestStanding.Merged -> {
                Triple(R.string.workspace_pull_merged, ZerosColors.violetBg, ZerosColors.violetText)
            }

            PullRequestStanding.Closed -> {
                Triple(R.string.workspace_pull_closed, ZerosColors.redBg, ZerosColors.redText)
            }
        }
    Row(
        Modifier
            .clip(CircleShape)
            .background(ground)
            .heightIn(min = 26.dp)
            .padding(start = 8.dp, end = 10.dp),
        Arrangement.spacedBy(5.dp),
        Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_workspace_pull_request), null, Modifier.size(14.dp), color)
        Text(stringResource(words), color = color, style = ChipText)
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

@Composable
private fun ChangedFiles(
    count: Int,
    pull: PullRequestDetails,
    onOpen: () -> Unit,
) {
    WorkspaceBox(Modifier.padding(start = 16.dp, end = 16.dp, bottom = 8.dp)) {
        WorkspaceBoxRow(
            text = AnnotatedString(pluralStringResource(R.plurals.workspace_pull_files, count, count)),
            icon = R.drawable.ic_workspace_changes,
            onClick = onOpen,
        ) { ChangedLines(pull.additions, pull.deletions) }
    }
}

private val PullTitle = ZerosType.title.copy(lineHeight = 25.sp)
private val ChipText = ZerosType.small.copy(fontSize = 13.5.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
private val ConflictTitle = ZerosType.text.copy(lineHeight = 22.sp, fontWeight = FontWeight.Medium)
private val ConflictShape = RoundedCornerShape(14.dp)

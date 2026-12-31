package build.zeros.session.workspace

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import build.zeros.core.changes.WorkspaceChanges
import build.zeros.core.home.Connection
import build.zeros.core.home.OpenWorkspace
import build.zeros.core.pulls.MergeMethod
import build.zeros.core.pulls.MergeOffer
import build.zeros.core.pulls.PullRequestFailure
import build.zeros.core.pulls.PullRequestPage
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.core.pulls.PullStatus
import build.zeros.core.pulls.details
import build.zeros.core.pulls.pullRequestPlace
import build.zeros.core.pulls.status
import build.zeros.core.rooms.DetailsChange
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosMenuItem
import build.zeros.session.R
import build.zeros.session.WhileStarted

private data class Repository(
    val name: String,
    val page: PullRequestPage,
    val state: PullRequestPageState,
    val reader: WorkspaceChanges,
)

private class MergeOptions(
    val page: PullRequestPage,
    val ways: MergeOffer.Ways,
    val anchor: ZerosMenuAnchor,
    val choose: (MergeMethod) -> Unit,
)

@Composable
internal fun WorkspaceDesk.Repositories(
    around: OpenWorkspace,
    pages: Map<String, PullRequestPage>,
) {
    val names = workspace?.repositories.orEmpty().map { it.repository }
    val rows =
        names
            .mapNotNull { name ->
                val page = pages[name.lowercase()] ?: return@mapNotNull null
                key(page) {
                    val snapshot by page.state.collectAsState()
                    val state =
                        if (snapshot.isViewOnly) {
                            snapshot.copy(pull = workspace?.pullRequestPlace(name)?.details())
                        } else {
                            snapshot
                        }
                    WhileStarted(page) { page.stayCurrent() }
                    val reader = remember(around, name) { around.changes.forRepository(name) }
                    if (!state.isViewOnly) {
                        DisposableEffect(reader) {
                            reader.open(repository = name)
                            onDispose { reader.close() }
                        }
                    }
                    Repository(name, page, state, reader)
                }
            }.sortedBy {
                it.state.pull
                    ?.status
                    ?.priority ?: PullStatus.Open.priority
            }
    var menu by remember { mutableStateOf<MergeOptions?>(null) }
    Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize()) {
            StatusTitle(stringResource(R.string.workspace_status), ::closeAll, close = true)
            if (connection == Connection.Offline) StatusNote(stringResource(R.string.chat_offline))
            LazyColumn {
                items(rows, key = { it.name }) { row ->
                    if (row != rows.first()) StatusLine()
                    RepositoryRows(row, around) { menu = it }
                }
            }
        }
        menu?.let { options ->
            val row = rows.find { it.page === options.page }
            if (row?.state?.pull?.merge != options.ways || isAgentWorking || connection == Connection.Offline) {
                LaunchedEffect(options) { menu = null }
            } else {
                ZerosMenu(
                    page = Unit,
                    name = { stringResource(R.string.workspace_pull_merge_more) },
                    onPage = { menu = null },
                    anchor = options.anchor,
                    hasChecks = { false },
                ) {
                    for (method in options.ways.others) {
                        ZerosMenuItem(stringResource(method.words), {
                            menu = null
                            options.choose(method)
                        })
                    }
                }
            }
        }
    }
}

@Composable
private fun WorkspaceDesk.RepositoryRows(
    row: Repository,
    around: OpenWorkspace,
    showMenu: (MergeOptions) -> Unit,
) {
    val state = row.state
    val pull = state.pull
    val changes by row.reader.state.collectAsState()
    var asked by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(asked, state.mergeFailure, pull?.standing) {
        if (asked && pull?.status == PullStatus.Merged) closeAll()
        if (state.mergeFailure != null) asked = false
    }
    val current = changes.takeIf { it.checkout?.repository.equals(row.name, true) }
    val detail = {
        visit.repository = row.name
        visit.fromOverview = true
    }
    StatusNote(row.name.substringAfterLast('/'))
    if (pull != null || state.failure == PullRequestFailure.NotFound) {
        StateRow(pull, current, true)
    } else if (!state.isLoading) {
        StatusNote(stringResource(R.string.workspace_pull_missed))
    }
    if (pull != null) StatusRow(stringResource(R.string.workspace_pull), "#${pull.number}", onClick = detail)
    val details by around.details.state.collectAsState()
    val archive =
        (pull?.status == PullStatus.Merged || pull?.status == PullStatus.Closed) &&
            rights?.mayArchive == true && details.running == null && !isAgentWorking && connection != Connection.Offline
    val restricted = state.isViewOnly || (state.failure != null && state.failure != PullRequestFailure.NotFound)
    if (restricted) {
        if (archive) Archive(around)
        return
    }
    FileRows(pull, current, {
        visit.repository = row.name
        visit.filesFromOverview = true
        openChanges()
    }, true)
    if (connection == Connection.Offline || isAgentWorking || state.isMerging || state.markingReady) return
    if (state.isMissed) {
        StatusNote(stringResource(R.string.workspace_not_up_to_date))
        if (archive) Archive(around)
        return
    }
    if (state.readyFailed) StatusNote(stringResource(R.string.status_ready_failed))
    state.mergeFailure?.let { StatusNote(stringResource(it.words)) }
    val ways = pull?.merge as? MergeOffer.Ways
    val fix = pull?.fix
    val revision = pull?.revision
    val create = createFor(row.reader)
    when {
        pull?.canMarkReady == true && revision != null -> {
            StatusButton(
                stringResource(R.string.status_mark_ready),
                { row.page.markReady(revision) },
                quiet = true,
                enabled = !state.isLoading,
            )
        }

        fix != null && !pull.inMergeQueue && canFix -> {
            StatusButton(stringResource(if (pull.hasConflicts) R.string.status_resolve else R.string.status_fix), {
                this@RepositoryRows.fix(row.page, fix)
            }, quiet = true, enabled = !state.isLoading)
        }

        ways != null && pull.gap == null -> {
            var question by rememberSaveable(ways.revision, stateSaver = MergeQuestion.Saver) { mutableStateOf(null) }
            val anchor = remember { ZerosMenuAnchor() }
            MergeButton(ways, pull, false, !state.isLoading, anchor, {
                question = MergeQuestion(pull, it, ways.revision)
            }) {
                showMenu(
                    MergeOptions(row.page, ways, anchor) {
                        question = MergeQuestion(pull, it, ways.revision, isNamed = true)
                    },
                )
            }
            question?.let { shown ->
                MergeDialog(shown, {
                    if (question === shown && shown.revision == ways.revision) {
                        question = null
                        asked = true
                        row.page.merge(shown.method, shown.revision)
                    }
                }, { question = null }, canConfirm = !state.isLoading)
            }
        }

        current?.offersPullRequest == true && create != null && rights?.mayWrite == true &&
            (state.failure == PullRequestFailure.NotFound || pull?.status == PullStatus.Merged) -> {
            StatusButton(
                stringResource(R.string.workspace_changes_create_pr),
                create,
                quiet = true,
                busy = changes.isAskingForPullRequest,
                enabled = !state.isLoading,
            )
        }

        archive -> {
            Archive(around)
        }
    }
    current?.refusal?.let { StatusNote(it.words) }
}

@Composable
private fun WorkspaceDesk.Archive(around: OpenWorkspace) {
    StatusButton(stringResource(R.string.workspace_details_archive), {
        workspace?.let { around.details.ask(DetailsChange.Archive, it) }
        closeAll()
    }, quiet = true)
}

package build.zeros.session.workspace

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
import build.zeros.core.pulls.MergeOffer
import build.zeros.core.pulls.PullRequestFailure
import build.zeros.core.pulls.PullRequestPage
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.core.pulls.PullStatus
import build.zeros.core.pulls.status
import build.zeros.core.rooms.DetailsChange
import build.zeros.session.R
import build.zeros.session.WhileStarted

private data class Repository(
    val name: String,
    val page: PullRequestPage,
    val state: PullRequestPageState,
    val reader: WorkspaceChanges,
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
                    val state by page.state.collectAsState()
                    WhileStarted(page) { page.stayCurrent() }
                    val reader = remember(around, name) { around.changes.forRepository(name) }
                    DisposableEffect(reader, state.isViewOnly) {
                        if (!state.isViewOnly) reader.open(repository = name)
                        onDispose { reader.close() }
                    }
                    Repository(name, page, state, reader)
                }
            }.sortedBy {
                it.state.pull
                    ?.status
                    ?.priority ?: PullStatus.Open.priority
            }
    Column(Modifier.fillMaxSize()) {
        StatusTitle(stringResource(R.string.workspace_status), ::closeAll, close = true)
        if (connection == Connection.Offline) StatusNote(stringResource(R.string.chat_offline))
        LazyColumn {
            items(rows, key = { it.name }) { row ->
                if (row != rows.first()) StatusLine()
                RepositoryRows(row, around)
            }
        }
    }
}

@Composable
private fun WorkspaceDesk.RepositoryRows(
    row: Repository,
    around: OpenWorkspace,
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
    if (state.isViewOnly) return
    FileRows(pull, current, {
        visit.repository = row.name
        visit.filesFromOverview = true
        openChanges()
    }, true)
    if (connection == Connection.Offline || isAgentWorking || state.isMerging || state.markingReady ||
        (state.failure != null && state.failure != PullRequestFailure.NotFound)
    ) {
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
            StatusButton(stringResource(R.string.status_mark_ready), { row.page.markReady(revision) }, quiet = true)
        }

        fix != null && !pull.inMergeQueue && requests.send != null && rights?.mayWrite == true -> {
            StatusButton(stringResource(if (pull.hasConflicts) R.string.status_resolve else R.string.status_fix), {
                give {
                    val instructions = around.instructions.forRepository(row.name)
                    val job = fix.job(instructions.resolveConflicts(), instructions.fixErrors())
                    job.copy(text = "Repository: ${row.name}\n\n${job.text}")
                }
            }, quiet = true)
        }

        ways != null && pull.gap == null -> {
            var question by rememberSaveable(stateSaver = MergeQuestion.Saver) { mutableStateOf(null) }
            StatusButton(stringResource(R.string.workspace_pull_merge), {
                question = MergeQuestion(pull, ways.usual, ways.revision)
            }, quiet = true)
            question?.let { shown ->
                MergeDialog(shown, {
                    if (question === shown) {
                        question = null
                        asked = true
                        row.page.merge(shown.method, shown.revision)
                    }
                }, { question = null })
            }
        }

        current?.offersPullRequest == true && create != null && rights?.mayWrite == true &&
            (state.failure == PullRequestFailure.NotFound || pull?.status == PullStatus.Merged) -> {
            StatusButton(
                stringResource(R.string.workspace_changes_create_pr),
                create,
                quiet = true,
                busy = changes.isAskingForPullRequest,
            )
        }

        (pull?.status == PullStatus.Merged || pull?.status == PullStatus.Closed) && rights?.mayArchive == true -> {
            StatusButton(stringResource(R.string.workspace_details_archive), {
                workspace?.let { around.details.ask(DetailsChange.Archive, it) }
                closeAll()
            }, quiet = true)
        }
    }
    current?.refusal?.let { StatusNote(it.words) }
}

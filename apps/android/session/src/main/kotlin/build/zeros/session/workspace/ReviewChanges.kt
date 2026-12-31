package build.zeros.session.workspace

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.core.changes.OpenFile
import build.zeros.core.changes.ReviewFiles
import build.zeros.core.changes.Wakefulness
import build.zeros.core.pulls.PullRequestPage
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.session.WhileStarted
import androidx.compose.runtime.LaunchedEffect
import build.zeros.design.ZerosBack
import build.zeros.design.ZerosSmallButton
import build.zeros.session.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
internal fun ReviewChanges(
    page: PullRequestPage,
    state: PullRequestPageState,
    online: Boolean,
    path: String?,
    select: (String?) -> Unit,
    cached: (() -> Unit)?,
    textSize: FileTextSize,
    start: (() -> Unit)?,
    back: () -> Unit,
) {
    val revision = state.pull?.revision
    val version = state.filesVersion
    var retry by remember(page) { mutableIntStateOf(0) }
    var files by remember(page, revision, version) { mutableStateOf<ReviewFiles?>(null) }
    var failed by remember(page, revision, version) { mutableStateOf(false) }
    val reading = rememberChangesReading(page::refresh)
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    var file by remember(page, revision, version) { mutableStateOf<OpenFile?>(null) }
    WhileStarted(page, revision, version, retry, online) {
        if (revision != null) {
            files = page.reviewFiles(revision)
            failed = files == null
        }
    }
    LaunchedEffect(path, files) {
        val current = path
        file = if (current != null) withContext(Dispatchers.Default) { files?.open(current) } else null
        if (current != null && files != null && file == null) select(null)
    }
    val close = { select(null) }
    val open = file
    ZerosBack(current = open != null, behind = false.takeIf { open != null }, onBack = close) { detail ->
        if (detail && open != null) {
            Column {
                if (!online) StatusNote(stringResource(R.string.chat_offline))
                FilePage(open, Wakefulness.Asleep, textSize, reading, { select(it.path) }, start ?: {}, close)
            }
        } else {
            Column(Modifier.fillMaxSize()) {
                StatusTitle(stringResource(R.string.above_changes), back)
                StatusNote(
                    stringResource(
                        if (failed ||
                            (revision == null && !state.isLoading)
                        ) {
                            R.string.status_review_unavailable
                        } else if (start == null) {
                            R.string.status_review_only
                        } else {
                            R.string.status_review_files
                        },
                    ),
                )
                if (!online) {
                    StatusNote(stringResource(R.string.chat_offline))
                } else if ((failed || revision == null) && !state.isLoading) {
                    ZerosSmallButton(
                        stringResource(R.string.chat_try_again),
                        {
                            scope.launch {
                                page.refresh()
                                retry++
                            }
                        },
                        Modifier.padding(horizontal = 16.dp),
                    )
                }
                if (cached != null) {
                    ZerosSmallButton(
                        stringResource(R.string.status_cached_files),
                        cached,
                        Modifier.padding(horizontal = 16.dp),
                    )
                }
                if (start != null) {
                    ZerosSmallButton(
                        stringResource(R.string.workspace_start),
                        start,
                        Modifier.padding(horizontal = 16.dp),
                    )
                }
                LazyColumn(state = list) {
                    for (folder in files?.files?.folders.orEmpty()) {
                        if (folder.path.isNotEmpty()) item { ChangedFolderRow(folder.path) }
                        items(folder.files, key = { it.path }) { row -> ChangedFileRow(row, { select(row.path) }) }
                    }
                }
            }
        }
    }
}

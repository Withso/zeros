package build.zeros.session.workspace

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import build.zeros.core.pulls.PullRequestRevision
import build.zeros.design.ZerosBack
import build.zeros.design.ZerosSmallButton
import build.zeros.session.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
internal fun ReviewChanges(
    page: PullRequestPage,
    revision: PullRequestRevision?,
    loading: Boolean,
    textSize: FileTextSize,
    start: (() -> Unit)?,
    back: () -> Unit,
) {
    var files by remember(page, revision) { mutableStateOf<ReviewFiles?>(null) }
    var failed by remember(page, revision) { mutableStateOf(false) }
    val reading = rememberChangesReading(page::refresh)
    val list = rememberLazyListState()
    var path by remember(page, revision) { mutableStateOf<String?>(null) }
    var file by remember(page, revision) { mutableStateOf<OpenFile?>(null) }
    LaunchedEffect(page, revision) {
        if (revision == null) {
            page.refresh()
        } else {
            files = page.reviewFiles(revision)
            failed = files == null
        }
    }
    LaunchedEffect(path, files) {
        val current = path
        file = if (current != null) withContext(Dispatchers.Default) { files?.open(current) } else null
    }
    val close = { path = null }
    val open = file
    ZerosBack(current = open != null, behind = false.takeIf { open != null }, onBack = close) { detail ->
        if (detail && open != null) {
            FilePage(open, Wakefulness.Asleep, textSize, reading, { path = it.path }, start ?: {}, close)
        } else {
            Column(Modifier.fillMaxSize()) {
                StatusTitle(stringResource(R.string.above_changes), back)
                StatusNote(
                    stringResource(
                        if (failed ||
                            (revision == null && !loading)
                        ) {
                            R.string.status_review_unavailable
                        } else if (start == null) {
                            R.string.status_review_only
                        } else {
                            R.string.status_review_files
                        },
                    ),
                )
                if (start !=
                    null
                ) {
                    ZerosSmallButton(
                        stringResource(R.string.workspace_start),
                        start,
                        Modifier.padding(horizontal = 16.dp),
                    )
                }
                LazyColumn(state = list) {
                    for (folder in files?.files?.folders.orEmpty()) {
                        if (folder.path.isNotEmpty()) item { ChangedFolderRow(folder.path) }
                        items(folder.files, key = { it.path }) { row -> ChangedFileRow(row, { path = row.path }) }
                    }
                }
            }
        }
    }
}

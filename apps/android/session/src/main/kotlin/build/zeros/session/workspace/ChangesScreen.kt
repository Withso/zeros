package build.zeros.session.workspace

import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import build.zeros.core.Workspace
import build.zeros.core.changes.ChangedFile
import build.zeros.core.changes.ChangesState
import build.zeros.core.changes.Comparison
import build.zeros.core.home.OpenWorkspace
import kotlinx.coroutines.launch

/**
 * What changed in a workspace, and each file of it. Whoever shows it opens the changes of [opened] before that and
 * closes them when it is left.
 */
@Composable
public fun ChangesScreen(
    opened: OpenWorkspace,
    workspace: Workspace,
    textSize: FileTextSize,
    /** Gives the agent the job that the changes write for it. Null where nothing can be sent to it. */
    onCreatePullRequest: (() -> Unit)?,
    onCopy: (String) -> Unit,
    onLink: (String) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    fromReview: Boolean = false,
) {
    val state by opened.changes.state.collectAsState()
    val currentCreate by rememberUpdatedState(onCreatePullRequest)
    val scope = rememberCoroutineScope()
    val currentCopy by rememberUpdatedState(onCopy)
    val currentLink by rememberUpdatedState(onLink)
    val actions =
        remember(opened) {
            object : ChangesActions {
                override fun compare(comparison: Comparison) = opened.changes.compare(comparison)

                override fun openFile(file: ChangedFile) = opened.changes.openFile(file)

                override fun closeFile() = opened.changes.closeFile()

                override suspend fun refresh() = opened.changes.refresh()

                override fun start() = opened.sleep.start()

                override fun createPullRequest() {
                    currentCreate?.invoke()
                }

                override fun copy(text: String) {
                    val expected = state.checkout ?: return
                    if (expected.branch != text) return
                    scope.launch { opened.changes.copyBranch(expected, currentCopy) }
                }

                override fun openLink(url: String) = currentLink(url)
            }
        }
    ChangesPages(
        state = if (onCreatePullRequest == null) state.withoutPullRequest() else state,
        place = ChangesPlace.of(workspace, state),
        textSize = textSize,
        actions = actions,
        onBack = onBack,
        modifier = modifier,
        fromReview = fromReview,
    )
}

private fun ChangesState.withoutPullRequest() = copy(offersPullRequest = false, isAskingForPullRequest = false)

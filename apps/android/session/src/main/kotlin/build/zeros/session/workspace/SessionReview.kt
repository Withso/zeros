package build.zeros.session.workspace

import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.lifecycle.compose.LifecycleStartEffect
import build.zeros.core.Workspace
import build.zeros.core.changes.ReviewSummary
import build.zeros.core.changes.Wakefulness
import build.zeros.core.changes.reviewCheckout
import build.zeros.core.changes.reviewSummary
import build.zeros.core.home.Connection
import build.zeros.core.home.OpenWorkspace
import build.zeros.core.pulls.PullRequestPage
import build.zeros.core.pulls.PullStatus
import build.zeros.core.pulls.pullRequestPlace
import build.zeros.session.WhileStarted

@Composable
internal fun WorkspaceDesk.review(active: Boolean): ReviewSummary? {
    val owner = around ?: return null
    val workspace = workspace ?: return null
    val pages by owner.pullRequests.collectAsState()
    val names =
        workspace.repositories
            .orEmpty()
            .map { it.repository }
            .ifEmpty { listOf(workspace.repository) }
    val online = active && connection != Connection.Offline
    val canExecute = rights?.isViewOnly == false
    var best: ReviewSummary? = null
    for (name in names) {
        val page = pages[name.lowercase()] ?: continue
        val item = key(owner, page, name) { owner.review(workspace, name, page, online, canExecute) } ?: continue
        if (best == null || item.priority < best.priority) best = item
    }
    return best
}

@Composable
private fun OpenWorkspace.review(
    workspace: Workspace,
    name: String,
    page: PullRequestPage,
    online: Boolean,
    canExecute: Boolean,
): ReviewSummary? {
    val place = workspace.pullRequestPlace(name) ?: return null
    val checkout = workspace.reviewCheckout(name)
    val state by page.state.collectAsState()
    if (!canExecute || state.isViewOnly) return workspace.reviewSummary(name, null, null)
    if (online && place.known?.number != null) {
        WhileStarted(page, place, checkout) { page.followSummary(place, checkout) }
    }
    val details by page.summary.collectAsState()
    val summary = workspace.reviewSummary(name, details, null)
    if (summary != null && summary.status != PullStatus.Merged) return summary
    val awake by sleep.state.collectAsState()
    if (!online ||
        awake != Wakefulness.Awake
    ) {
        return workspace.reviewSummary(name, details, changes.cachedComparison(name))
    }

    // The files page owns its comparison and any explicitly selected turn.
    val reader =
        remember(this, page, checkout) {
            try {
                changes.forRepository(name)
            } catch (_: IllegalArgumentException) {
                // Registration changed before the list of pages caught up.
                null
            }
        } ?: return summary
    LifecycleStartEffect(reader, name) {
        reader.open(repository = name)
        onStopOrDispose { reader.close() }
    }
    val comparison by reader.state.collectAsState()
    return workspace.reviewSummary(name, details, comparison)
}

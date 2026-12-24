package build.zeros.core.home

import build.zeros.core.Workspace
import build.zeros.core.WorkspacePullRequest
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** In the order of the Mac's sidebar: the first one that a workspace has decides its group. */
@Serializable
public enum class PullRequestState {
    @SerialName("open")
    Open,

    @SerialName("draft")
    Draft,

    @SerialName("merged")
    Merged,

    @SerialName("closed")
    Closed,
}

/** All pull requests of a row that are in one state. */
public data class PullRequestMark(
    val state: PullRequestState,
    val count: Int,
)

/** Those of the workspace's repositories if it lists any, else its own. */
internal val Workspace.pullRequestMarks: List<PullRequestMark>
    get() {
        val sources = repositories?.takeIf { it.isNotEmpty() }?.map { it.github } ?: listOf(github)
        val counts = sources.mapNotNull { it?.known }.groupingBy { it }.eachCount()
        return PullRequestState.entries.mapNotNull { state -> counts[state]?.let { PullRequestMark(state, it) } }
    }

/** As on the Mac, one with a number and any other state is open. */
private val WorkspacePullRequest.known: PullRequestState?
    get() =
        when {
            number == null -> null
            state == "draft" -> PullRequestState.Draft
            state == "merged" -> PullRequestState.Merged
            state == "closed" -> PullRequestState.Closed
            else -> PullRequestState.Open
        }

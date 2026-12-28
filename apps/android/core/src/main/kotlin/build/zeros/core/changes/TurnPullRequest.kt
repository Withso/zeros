package build.zeros.core.changes

import build.zeros.core.Workspace
import build.zeros.core.home.PullRequestState
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.core.pulls.PullRequestStanding

/** What the end of a turn says about the pull request of the branch. */
public data class TurnPullRequest(
    val number: Int,
    val title: String?,
    /** Null where nobody knows it, or where this version doesn't know the word for it. */
    val state: PullRequestState?,
)

/**
 * The pull request of the workspace's branch, or null if it has none. The workspace says which one it is. The [page] of
 * the same one can know more about it, because it asks GitHub itself.
 */
public fun Workspace.turnPullRequest(page: PullRequestPageState? = null): TurnPullRequest? {
    val known = mainPullRequest ?: return null
    val number = known.number ?: return null
    val read =
        page?.pull?.takeIf {
            it.number == number && it.repository.equals(repository, ignoreCase = true) && page.isFromGithub &&
                (it.branch == null || known.branch == null || it.branch == known.branch) &&
                (it.base == null || known.baseBranch == null || it.base == known.baseBranch)
        }
    val state = known.state?.let(::pullRequestState)
    // A merge is final, and the page knows of the one that was made on it before the workspace does.
    val isMerged = read?.standing == PullRequestStanding.Merged
    return TurnPullRequest(
        number = number,
        title = known.title ?: read?.title,
        state = if (isMerged) PullRequestState.Merged else state ?: read?.standing?.state,
    )
}

/** Before GitHub answered, the page only repeats what the workspace says. */
private val PullRequestPageState.isFromGithub: Boolean
    get() = pull?.run { checks != null || reviews != null || changedFiles != null || mergedAt != null } == true

/** The server's `ready` only says that it is no draft. */
private fun pullRequestState(word: String): PullRequestState? =
    when (word) {
        "ready", "open" -> PullRequestState.Open
        "draft" -> PullRequestState.Draft
        "merged" -> PullRequestState.Merged
        "closed" -> PullRequestState.Closed
        else -> null
    }

private val PullRequestStanding.state: PullRequestState
    get() =
        when (this) {
            PullRequestStanding.Draft -> {
                PullRequestState.Draft
            }

            PullRequestStanding.Merged -> {
                PullRequestState.Merged
            }

            PullRequestStanding.Closed -> {
                PullRequestState.Closed
            }

            PullRequestStanding.Open, PullRequestStanding.NeedsAttention, PullRequestStanding.ReadyToMerge -> {
                PullRequestState.Open
            }
        }

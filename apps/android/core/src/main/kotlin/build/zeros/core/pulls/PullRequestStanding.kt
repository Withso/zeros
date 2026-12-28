package build.zeros.core.pulls

import build.zeros.core.known

/** Where a pull request stands, as the Mac's sidebar calls it. */
public enum class PullRequestStanding { Open, Draft, NeedsAttention, ReadyToMerge, Merged, Closed }

internal val GithubPull.isMerged: Boolean get() = state.known == GithubPullState.Merged || mergedAt != null

internal val GithubPull.isOver: Boolean get() = isMerged || state.known == GithubPullState.Closed

internal val GithubPull.hasConflicts: Boolean get() = mergeability == "dirty"

/** A check hasn't passed. GitHub allows the merge all the same if the branch doesn't require it. */
internal val GithubPull.isUnstable: Boolean get() = mergeability == "unstable"

private val GithubPull.mergeability: String? get() = mergeableState?.lowercase()

/**
 * The first rule that fits wins, in the order of the Mac. Null while that can't be said: GitHub is still working it out,
 * or the [checks] aren't known.
 */
internal fun standing(
    pull: GithubPull,
    checks: GithubChecks?,
): PullRequestStanding? =
    when {
        pull.isMerged -> PullRequestStanding.Merged

        pull.state.known == GithubPullState.Closed -> PullRequestStanding.Closed

        pull.state.known == GithubPullState.Draft || pull.mergeability == "draft" -> PullRequestStanding.Draft

        // GitHub merges it by itself.
        pull.mergeQueue != null || pull.autoMerge != null -> PullRequestStanding.Open

        else -> checks?.let { standing(pull, CheckTally(it)) } ?: standing(pull.mergeability)
    }

private fun standing(
    pull: GithubPull,
    checks: CheckTally,
): PullRequestStanding? {
    val isClear = pull.mergeability == "clean" || pull.mergeability == "has_hooks"
    val isPassing =
        isClear && pull.isMergeable != false && checks.failed == 0 && checks.running == 0 && checks.waiting == 0
    val allowsOutstandingChecks =
        pull.isMergeable == true && (pull.isUnstable || (isClear && checks.onlyOptionalChecksRemain))
    return when {
        !checks.isRequiredFailed && !checks.isRequiredOpen && (isPassing || allowsOutstandingChecks) -> {
            PullRequestStanding.ReadyToMerge
        }

        // One can fail while others still run.
        checks.failed > 0 || (pull.isUnstable && !checks.isRequiredOpen) -> {
            PullRequestStanding.NeedsAttention
        }

        checks.waiting > 0 || checks.running > 0 -> {
            PullRequestStanding.Open
        }

        else -> {
            null
        }
    }
}

private fun standing(mergeability: String?): PullRequestStanding? =
    when (mergeability) {
        "dirty" -> PullRequestStanding.NeedsAttention
        "behind", "blocked" -> PullRequestStanding.Open
        else -> null
    }

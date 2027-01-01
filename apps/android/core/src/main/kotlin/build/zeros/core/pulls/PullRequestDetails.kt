package build.zeros.core.pulls

import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.WorkspacePullRequest
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import java.time.Instant

/** Which pull request a page is about. */
public data class PullRequestPlace(
    val workspace: WorkspaceAddress,
    /** `owner/name`. */
    val repository: String,
    /** The workspace has more than one repository, so every request names the one it means. */
    val isOneOfSeveral: Boolean = false,
    /** What the workspace itself tells, for a page that opens at once. */
    val known: WorkspacePullRequest? = null,
)

/** Names the repository in a request. Null where the workspace has no other one. */
internal val PullRequestPlace.askedRepository: String? get() = repository.takeIf { isOneOfSeveral }

/**
 * The pull request of the workspace, or of one [repository] where it has several. Null for a workspace that can't be
 * opened, or a repository that isn't in it.
 */
public fun Workspace.pullRequestPlace(repository: String? = null): PullRequestPlace? {
    val address = address ?: return null
    val all = repositories?.takeIf { it.isNotEmpty() }
    if (all == null) {
        if (repository != null && !repository.equals(this.repository, true)) return null
        return PullRequestPlace(address, this.repository, known = github)
    }
    val one =
        (if (repository == null) all.first() else all.find { it.repository.equals(repository, ignoreCase = true) })
            ?: return null
    return PullRequestPlace(address, one.repository, isOneOfSeveral = all.size > 1, known = one.github)
}

public data class PullRequestDetails(
    val number: Int,
    /** `owner/name`. */
    val repository: String,
    val standing: PullRequestStanding,
    val title: String?,
    val url: String?,
    val branch: String?,
    val base: String?,
    val changedFiles: Int? = null,
    val additions: Int? = null,
    val deletions: Int? = null,
    /** It changes the same lines as what came into [base] since. */
    val hasConflicts: Boolean = false,
    /** Null while they aren't known, which is never the same as none. */
    val checks: PullRequestChecks? = null,
    val reviews: List<PullRequestReview>? = null,
    /** Null as long as GitHub isn't ready to merge it. */
    val merge: MergeOffer? = null,
    /** Why the person shouldn't [merge] it yet, which only a workspace that is awake tells. */
    val gap: BranchGap? = null,
    /** Null where nothing is wrong that an agent could put right. */
    val fix: PullRequestFix? = null,
    val mergedAt: Instant? = null,
    val revision: PullRequestRevision? = null,
    val comments: PullComments? = null,
    val commits: List<PullCommit>? = null,
    val description: String? = null,
    val author: String? = null,
    val inMergeQueue: Boolean = false,
    val blocked: Boolean = false,
    val queuePosition: Int? = null,
    val autoMerge: Boolean = false,
    val behind: Boolean = false,
    val reviewDecision: String? = null,
    val canMarkReady: Boolean = false,
)

public data class MergedPullRequest(
    val number: Int,
    /** In the time of GitHub. */
    val at: Instant,
)

/** Null as long as it isn't merged, or nobody knows when it was. */
public val PullRequestDetails.merged: MergedPullRequest?
    get() = mergedAt?.takeIf { standing == PullRequestStanding.Merged }?.let { MergedPullRequest(number, it) }

/** What the workspace knows is enough for the title and the state. */
public fun PullRequestPlace.details(): PullRequestDetails? {
    val known = known ?: return null
    return PullRequestDetails(
        number = known.number ?: return null,
        repository = repository,
        standing =
            when (known.state) {
                "draft" -> PullRequestStanding.Draft
                "merged" -> PullRequestStanding.Merged
                "closed" -> PullRequestStanding.Closed
                else -> PullRequestStanding.Open
            },
        title = known.title,
        url = known.url?.takeIf { it.isWebAddress },
        branch = known.branch,
        base = known.baseBranch,
    )
}

internal fun PullRequestPlace.details(
    reply: GithubReply<GithubPull>,
    checks: GithubChecks?,
    reviews: List<GithubReview>?,
    standing: PullRequestStanding,
    preferred: MergeMethod?,
    gap: BranchGap?,
): PullRequestDetails {
    val pull = reply.result
    val shown = checks?.shown(pull)
    val hasConflicts = pull.hasConflicts && !pull.isOver
    val failed = shown?.all.orEmpty().filter { it.outcome == CheckOutcome.Failed }
    val canBeFixed =
        pull.canMerge != false && pull.mergeQueue == null &&
            (standing == PullRequestStanding.NeedsAttention || standing == PullRequestStanding.Open)
    val isReady = standing == PullRequestStanding.ReadyToMerge
    return PullRequestDetails(
        number = pull.number,
        repository = repository,
        // It isn't called ready while a merge would leave work behind.
        standing = if (isReady && gap != null) PullRequestStanding.Open else standing,
        title = pull.title,
        author = pull.authorLogin,
        description = pull.body,
        inMergeQueue = pull.mergeQueue != null,
        blocked = pull.mergeableState == "blocked",
        queuePosition = (pull.mergeQueue?.get("position") as? JsonPrimitive)?.intOrNull?.takeIf { it > 0 },
        autoMerge = pull.autoMerge != null,
        behind = pull.mergeableState == "behind",
        reviewDecision = pull.reviewDecision,
        canMarkReady = standing == PullRequestStanding.Draft && pull.canMerge == true,
        url = pull.url.takeIf { it.isWebAddress },
        branch = pull.headBranch,
        base = pull.baseBranch,
        changedFiles = pull.changedFiles,
        additions = pull.additions,
        deletions = pull.deletions,
        hasConflicts = hasConflicts,
        checks = shown,
        reviews = reviews?.let { reviews(pull, it) },
        merge = if (isReady) mergeOffer(reply, preferred) else null,
        gap = gap.takeIf { isReady },
        fix =
            if (canBeFixed && (hasConflicts || failed.isNotEmpty())) {
                PullRequestFix(pull.number, pull.headBranch, pull.baseBranch, hasConflicts, failed)
            } else {
                null
            },
        revision = reply.revision,
        mergedAt = pull.mergedAt?.let(Instant::ofEpochMilli),
    )
}

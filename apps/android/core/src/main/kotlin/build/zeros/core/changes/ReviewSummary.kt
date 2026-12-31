package build.zeros.core.changes

import build.zeros.core.Placement
import build.zeros.core.Workspace
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.PullRequestDetails
import build.zeros.core.pulls.PullStatus
import build.zeros.core.pulls.pullRequestPlace
import build.zeros.core.pulls.status

/** GitHub's number and branches alone do not identify the checkout that requested them. */
public data class ReviewSnapshot(
    val checkout: Checkout,
    val details: PullRequestDetails,
)

public data class ReviewSummary(
    val number: Int?,
    val status: PullStatus?,
    val base: String?,
    val files: Int?,
    val additions: Int?,
    val deletions: Int?,
    val isDanger: Boolean = false,
) {
    public val priority: Int
        get() =
            when {
                status == PullStatus.Closed -> 1
                isDanger -> 0
                else -> (status?.priority ?: PullStatus.Open.priority) + 1
            }
}

public fun Workspace.reviewCheckout(name: String): Checkout {
    if (repository.equals(name, true)) return checkout
    val selected = repositories?.find { it.repository.equals(name, true) } ?: return checkout
    return copy(
        repository = selected.repository,
        checkoutPath = selected.checkoutPath,
        github = selected.github,
    ).checkout
}

public fun Workspace.reviewSummary(
    name: String,
    read: ReviewSnapshot?,
    comparison: ChangesState?,
): ReviewSummary? {
    val place =
        pullRequestPlace(name)?.takeIf { it.workspace.placement == Placement.Cloud && it.repository.equals(name, true) }
            ?: return null
    val report = place.known
    val checkout = reviewCheckout(place.repository)
    val changes = comparison?.takeIf { it.checkout == checkout && it.comparison == Comparison.WholeBranch }
    val number = report?.number
    if (number == null) {
        val files = changes?.files?.takeIf { it.files.isNotEmpty() } ?: return null
        return ReviewSummary(null, null, null, files.files.size, files.additions, files.deletions)
    }
    val review =
        read?.takeIf { it.checkout == checkout }?.details?.takeIf {
            it.number == number && it.repository.equals(name, true) &&
                (it.branch == null || it.branch == checkout.branch) &&
                (it.base == null || it.base == checkout.baseBranch) &&
                (it.revision != null || it.checks != null || it.changedFiles != null || it.mergedAt != null)
        }
    val status =
        when {
            review?.status == PullStatus.Merged || report.state == "merged" -> PullStatus.Merged
            report.state == "closed" -> PullStatus.Closed
            review != null -> review.summaryStatus
            report.state == "draft" -> PullStatus.Draft
            report.state == "ready" || report.state == "open" -> PullStatus.Open
            else -> null
        }
    val fresh = changes?.takeIf { it.hasNewWork }?.newWorkFiles
    val published = review.takeUnless { status == PullStatus.Merged || status == PullStatus.Closed }
    return ReviewSummary(
        number,
        status,
        checkout.baseBranch,
        null,
        if (status == PullStatus.Merged) fresh?.additions else published?.additions,
        if (status == PullStatus.Merged) fresh?.deletions else published?.deletions,
        when (status) {
            PullStatus.Closed, PullStatus.Failed, PullStatus.Conflicts, PullStatus.CannotMerge -> true
            PullStatus.Automatic -> review?.checks?.all?.any { it.outcome == CheckOutcome.Failed } == true
            else -> false
        },
    )
}

/** Auto-merge keeps its name while checks run or fail. The color still reports a failure. */
private val PullRequestDetails.summaryStatus: PullStatus
    get() =
        when (val current = status) {
            PullStatus.Draft, PullStatus.Closed, PullStatus.Merged, PullStatus.Queued, PullStatus.Conflicts -> current
            else -> if (autoMerge) PullStatus.Automatic else current
        }

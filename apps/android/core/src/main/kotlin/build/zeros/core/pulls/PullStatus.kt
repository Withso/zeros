package build.zeros.core.pulls

public enum class PullStatus(
    public val priority: Int,
) {
    Conflicts(0),
    Failed(0),
    CannotMerge(0),
    Ready(1),
    Draft(2),
    Queued(2),
    Automatic(2),
    Approval(2),
    Running(2),
    Review(2),
    Behind(2),
    Blocked(2),
    Open(2),
    Merged(3),
    Closed(3),
}

public val PullRequestDetails.status: PullStatus
    get() =
        when {
            standing == PullRequestStanding.Merged -> PullStatus.Merged
            standing == PullRequestStanding.Closed -> PullStatus.Closed
            standing == PullRequestStanding.Draft -> PullStatus.Draft
            inMergeQueue -> PullStatus.Queued
            hasConflicts -> PullStatus.Conflicts
            standing == PullRequestStanding.ReadyToMerge -> PullStatus.Ready
            checks?.all?.any { it.outcome == CheckOutcome.Failed } == true -> PullStatus.Failed
            standing == PullRequestStanding.NeedsAttention -> PullStatus.CannotMerge
            autoMerge -> PullStatus.Automatic
            checks?.all?.any { it.outcome == CheckOutcome.Waiting } == true -> PullStatus.Approval
            checks?.all?.any { it.outcome == CheckOutcome.Running } == true -> PullStatus.Running
            behind -> PullStatus.Behind
            reviewDecision == "review_required" -> PullStatus.Review
            blocked -> PullStatus.Blocked
            else -> PullStatus.Open
        }

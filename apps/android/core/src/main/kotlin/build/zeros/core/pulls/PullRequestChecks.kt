package build.zeros.core.pulls

import build.zeros.core.ServerValue
import build.zeros.core.known
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Duration
import java.time.Instant

/** In the order in which a page lists them: what needs a look comes first. */
public enum class CheckOutcome {
    Failed,

    /** Somebody has to approve it on GitHub before it runs. */
    Waiting,
    Passed,
    Running,

    /** The branch requires it, and it hasn't started. */
    Expected,
}

public data class PullRequestCheck(
    val name: String,
    val outcome: CheckOutcome,
    /** It failed only because somebody or something stopped it. */
    val isCancelled: Boolean = false,
    val startedAt: Instant? = null,
    val endedAt: Instant? = null,
    /** Its page. Null where it has none that a browser can open. */
    val url: String? = null,
    /** Why it failed, in plain text. */
    val reason: String? = null,
    /** Names its log. Null where it has none. */
    internal val logId: Long? = null,
    val isOptional: Boolean = false,
    val isSkipped: Boolean = false,
) {
    public val runId: Long? get() = logId
    public val hasLog: Boolean get() = logId != null

    /** How long it took, or how long it has been running at [now]. */
    public fun duration(now: Instant): Duration? {
        // The clock of the phone can be behind the server's.
        val time = Duration.between(startedAt ?: return null, endedAt ?: now)
        return if (time.isNegative) Duration.ZERO else time
    }
}

/** The person's GitHub token may not read every check. */
public data class MissingChecks(
    /** GitHub says that a check hasn't passed, and it is none of those that are here. */
    val hasTrouble: Boolean,
    /** The names of those that the branch requires. */
    val required: List<String>,
    /** What the token would have to read as well, so that there are more of them. */
    val permissions: List<ServerValue<CheckPermission>>,
)

@Serializable
public enum class CheckPermission {
    @SerialName("actions")
    Actions,

    @SerialName("statuses")
    CommitStatuses,
}

public data class PullRequestChecks(
    val all: List<PullRequestCheck>,
    /** Null where [all] are really all. */
    val missing: MissingChecks? = null,
) {
    public val passed: Int get() = all.count { it.outcome == CheckOutcome.Passed }

    public val areAllPassed: Boolean get() = missing == null && all.isNotEmpty() && passed == all.size

    /** How long the slowest of those that ended took. */
    public val longest: Duration?
        get() = all.mapNotNull { check -> check.endedAt?.let { check.duration(it) } }.maxOrNull()
}

/** As on the Mac. A conclusion that this version doesn't know is never taken for a passed one. */
internal val GithubCheck.outcome: CheckOutcome
    get() =
        when (conclusion?.known) {
            GithubConclusion.Success, GithubConclusion.Neutral, GithubConclusion.Skipped -> {
                CheckOutcome.Passed
            }

            GithubConclusion.ActionRequired -> {
                CheckOutcome.Waiting
            }

            GithubConclusion.Failure,
            GithubConclusion.Cancelled,
            GithubConclusion.TimedOut,
            GithubConclusion.StartupFailure,
            GithubConclusion.Stale,
            GithubConclusion.Error,
            -> {
                CheckOutcome.Failed
            }

            null if conclusion == null && status.known == GithubCheckStatus.Waiting -> {
                CheckOutcome.Waiting
            }

            null if status.known == GithubCheckStatus.Failure -> {
                CheckOutcome.Failed
            }

            null -> {
                CheckOutcome.Running
            }
        }

/** How many checks aren't done, as the Mac counts them. */
internal class CheckTally(
    checks: GithubChecks,
) {
    private val outcomes = checks.checks.map { it to it.outcome }
    private val isComplete = checks.checks.size == checks.total
    private val requiredRunning = countRequired(CheckOutcome.Running) + checks.expected.orEmpty().size
    private val requiredWaiting = countRequired(CheckOutcome.Waiting)
    private val failures = outcomes.filter { it.second == CheckOutcome.Failed }.map { it.first }

    /** The server's own numbers count only where it left out some of the checks. */
    val running: Int = maxOf(if (isComplete) count(CheckOutcome.Running) else checks.pending, requiredRunning)
    val failed: Int = maxOf(if (isComplete) 0 else checks.failed, failures.size)
    val waiting: Int = if (isComplete) count(CheckOutcome.Waiting) else 0

    /** Those that the branch doesn't require can't stop a merge. */
    val isRequiredFailed: Boolean = failures.any { it.required == true }
    val onlyOptionalChecksRemain: Boolean =
        isComplete && outcomes.all { (check, outcome) -> outcome == CheckOutcome.Passed || check.required == false }
    val isRequiredOpen: Boolean = requiredRunning > 0 || requiredWaiting > 0

    /** Only for how often to look: what is only expected can take hours to start. */
    val hasRunning: Boolean = (if (isComplete) count(CheckOutcome.Running) else checks.pending) > 0

    private fun count(outcome: CheckOutcome) = outcomes.count { it.second == outcome }

    private fun countRequired(outcome: CheckOutcome) =
        outcomes.count { (check, its) -> check.required == true && its == outcome }
}

/** For [pull], because only GitHub's word about it says whether the missing ones passed. */
internal fun GithubChecks.shown(pull: GithubPull): PullRequestChecks {
    val started =
        checks.map { check ->
            val outcome = check.outcome
            PullRequestCheck(
                name = check.name,
                outcome = outcome,
                isOptional = check.required == false,
                isSkipped = check.conclusion?.known == GithubConclusion.Skipped,
                isCancelled = check.conclusion?.known == GithubConclusion.Cancelled,
                startedAt = check.startedAt?.let(Instant::ofEpochMilli),
                endedAt = check.completedAt?.let(Instant::ofEpochMilli),
                url = check.detailsUrl?.takeIf { it.isWebAddress },
                reason = check.reason?.trim()?.ifEmpty { null },
                logId =
                    check.checkRunId?.takeIf {
                        check.rerunnable == true && check.status.known == GithubCheckStatus.Completed
                    },
            )
        }
    val expected = expected.orEmpty().map { PullRequestCheck(it.name, CheckOutcome.Expected) }
    val missing = partial?.let { MissingChecks(hasUnseenTrouble(pull), it.unseen, it.refused) }
    return PullRequestChecks((started + expected).sortedBy { it.outcome }, missing)
}

private fun GithubChecks.hasUnseenTrouble(pull: GithubPull): Boolean {
    val tally = CheckTally(this)
    return pull.isUnstable && tally.failed + tally.running + tally.waiting == 0
}

/** Whoever runs the checks sets their addresses, and one of another kind could open any app of the phone. */
internal val String.isWebAddress: Boolean
    get() = startsWith("https://", ignoreCase = true) || startsWith("http://", ignoreCase = true)

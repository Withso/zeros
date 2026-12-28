package build.zeros.core.pulls

import build.zeros.core.ServerValue
import build.zeros.core.known
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
public enum class ReviewVerdict {
    @SerialName("approved")
    Approved,

    @SerialName("changes_requested")
    ChangesRequested,

    @SerialName("commented")
    Commented,

    @SerialName("dismissed")
    Dismissed,
}

/** What one person thinks of a pull request. */
public data class PullRequestReview(
    val name: String,
    /** Null for somebody who was asked and said nothing yet. */
    val verdict: ServerValue<ReviewVerdict>?,
)

/**
 * Whoever was asked comes first, then who answered last. Each person is there once, with what they decided last: a
 * comment after that doesn't take it back.
 */
internal fun reviews(
    pull: GithubPull,
    all: List<GithubReview>,
): List<PullRequestReview> {
    val latest =
        all
            .filter { it.kind.known == GithubReviewKind.Review && it.author != pull.authorLogin }
            .sortedByDescending { it.createdAt }
            .groupBy { it.author }
            .mapValues { (_, own) -> own.firstOrNull { it.decides } ?: own.first() }
    val asked = pull.requestedReviewers.orEmpty().filter { it.login !in latest }
    return asked.map { PullRequestReview(it.login.personName, verdict = null) } +
        latest.values.sortedByDescending { it.createdAt }.map { PullRequestReview(it.author.personName, it.state) }
}

private val GithubReview.decides: Boolean
    get() =
        when (state.known) {
            ReviewVerdict.Approved, ReviewVerdict.ChangesRequested, ReviewVerdict.Dismissed -> true
            ReviewVerdict.Commented, null -> false
        }

/** GitHub adds this to the name of an app. */
private val String.personName: String get() = removeSuffix("[bot]")

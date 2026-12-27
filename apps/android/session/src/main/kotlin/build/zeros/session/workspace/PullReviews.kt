package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import build.zeros.core.ServerValue
import build.zeros.core.pulls.PullRequestReview
import build.zeros.core.pulls.ReviewVerdict
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** Who was asked and what they said. Nothing where nobody was. */
internal fun LazyListScope.reviews(reviews: List<PullRequestReview>) {
    if (reviews.isEmpty()) return
    item { WorkspaceHeading(stringResource(R.string.workspace_pull_reviews)) }
    items(reviews) { Review(it) }
}

@Composable
private fun Review(review: PullRequestReview) {
    val (words, color) =
        when (val verdict = review.verdict) {
            null -> R.string.workspace_pull_review_asked to ZerosColors.fg3

            is ServerValue.Known -> verdict.value.words

            // The name alone is right in any case.
            is ServerValue.Unknown -> null to ZerosColors.fg3
        }
    WorkspaceRow(
        text = review.name.withShortWords(),
        modifier = Modifier.semantics(mergeDescendants = true) { },
        start = { FirstLetter(review.name) },
    ) {
        if (words != null) Text(stringResource(words), color = color, style = ZerosType.small)
    }
}

private val ReviewVerdict.words
    get() =
        when (this) {
            ReviewVerdict.Approved -> R.string.workspace_pull_review_approved to ZerosColors.greenText
            ReviewVerdict.ChangesRequested -> R.string.workspace_pull_review_changes to ZerosColors.redText
            ReviewVerdict.Commented -> R.string.workspace_pull_review_commented to ZerosColors.fg3
            ReviewVerdict.Dismissed -> R.string.workspace_pull_review_dismissed to ZerosColors.fg3
        }

/** Stands for a person. It has the size of a picture, so it doesn't grow with the text. */
@Composable
internal fun FirstLetter(name: String) {
    if (name.isEmpty()) return
    val size = with(LocalDensity.current) { 10.dp.toSp() }
    Box(
        Modifier.size(20.dp).background(ZerosColors.bg4, CircleShape).clearAndSetSemantics { },
        Alignment.Center,
    ) {
        Text(
            name.substring(0, name.offsetByCodePoints(0, 1)).uppercase(),
            color = ZerosColors.fg2,
            style = TextStyle(fontSize = size, lineHeight = size, fontWeight = FontWeight.Medium),
        )
    }
}

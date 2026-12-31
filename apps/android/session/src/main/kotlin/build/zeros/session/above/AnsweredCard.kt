package build.zeros.session.above

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.core.asks.Answered
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** Each answer stands in its own bubble where the question was. */
@Composable
public fun AnsweredCard(
    answered: Answered.Questions,
    modifier: Modifier = Modifier,
) {
    val ending = answered.outcome.ending
    if (ending == null && answered.items.isEmpty()) return
    val large = isLargeType()
    Column(
        modifier.fillMaxWidth().padding(start = if (large) 24.dp else 48.dp),
        Arrangement.spacedBy(14.dp),
        Alignment.End,
    ) {
        if (ending != null) {
            Text(stringResource(ending), color = ZerosColors.fg3, style = ZerosType.small)
        } else {
            for (item in answered.items) {
                val words =
                    when {
                        item.isSecret -> stringResource(R.string.chat_step_answered)
                        item.answer.isNullOrBlank() -> stringResource(R.string.chat_box_no_answer)
                        else -> AttachmentPolicy.withNames(checkNotNull(item.answer))
                    }
                Text(
                    words.withShortWords(),
                    Modifier
                        .background(ZerosColors.bg2, RoundedCornerShape(if (large) 22.dp else 18.dp))
                        .padding(horizontal = if (large) 16.dp else 14.dp, vertical = if (large) 10.dp else 9.dp),
                    color = ZerosColors.fg1,
                    style = ZerosType.body,
                )
            }
        }
    }
}

/** How it ended without an answer. */
private val Answered.Outcome.ending: Int?
    get() =
        when (this) {
            Answered.Outcome.Yes -> null
            Answered.Outcome.No -> R.string.above_answered_declined
            Answered.Outcome.Dismissed -> R.string.chat_step_skipped
            Answered.Outcome.NoTime -> R.string.above_answered_late
            Answered.Outcome.Stopped -> R.string.above_answered_stopped
        }

package build.zeros.session.above

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import build.zeros.core.asks.Answered
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** What was asked and what the person said. It stands in the chat, where the question was. */
@Composable
public fun AnsweredCard(
    answered: Answered.Questions,
    modifier: Modifier = Modifier,
) {
    val ending = answered.outcome.ending
    if (ending == null && answered.items.isEmpty()) return
    Column(
        modifier
            .fillMaxWidth()
            .clip(BoxShape)
            .background(ZerosColors.bg3)
            .border(1.dp, ZerosColors.border2, BoxShape)
            .padding(1.dp),
    ) {
        if (ending != null) {
            // One word for all of them.
            Said(answered.items.map { it.question }, stringResource(ending), isAnswer = false)
        } else {
            answered.items.forEachIndexed { index, item ->
                if (index > 0) HorizontalDivider(color = ZerosColors.border2)
                val answer = item.answer?.takeIf { it.isNotBlank() }?.let(AttachmentPolicy::withNames)
                val said =
                    when {
                        item.isSecret -> stringResource(R.string.above_answered_secret)
                        answer == null -> stringResource(R.string.chat_box_no_answer)
                        else -> answer
                    }
                Said(listOf(item.question), said, isAnswer = item.isSecret || answer != null)
            }
        }
    }
}

@Composable
private fun Said(
    questions: List<String>,
    answer: String,
    isAnswer: Boolean,
) {
    Column(
        Modifier.semantics(mergeDescendants = true) {}.padding(horizontal = 16.dp, vertical = 11.dp),
        Arrangement.spacedBy(2.dp),
    ) {
        for (question in questions.filter { it.isNotBlank() }) {
            Text(question.withShortWords(), color = ZerosColors.fg3, style = ZerosType.small)
        }
        Text(
            answer.withShortWords(),
            color = if (isAnswer) ZerosColors.fg1 else ZerosColors.fg2,
            style = AboveType.choice,
        )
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

private val BoxShape = RoundedCornerShape(16.dp)

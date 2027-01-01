package build.zeros.session.chat

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.core.asks.Answered
import build.zeros.core.trouble.Stopped
import build.zeros.core.turns.Decided
import build.zeros.session.R
import build.zeros.session.above.AnsweredCard
import build.zeros.session.above.DecidedPlanCard

/** What the person said to the agent's questions, or to its plan. */
@Composable
internal fun Decision(
    decided: Decided,
    onOpen: (String) -> Unit,
) {
    when (val answered = decided.answered) {
        is Answered.Questions -> {
            AnsweredCard(answered, Modifier.padding(horizontal = 16.dp))
        }

        is Answered.PlanReview -> {
            DecidedPlanCard(answered.outcome == Answered.Outcome.Yes, { onOpen(decided.id) })
        }

        is Answered.Permission -> {}
    }
}

/** The words of the line below a turn that somebody stopped. */
internal val Stopped.words: String
    @Composable
    @ReadOnlyComposable
    get() =
        when (this) {
            Stopped.Here -> {
                stringResource(R.string.above_stopped_here)
            }

            Stopped.Elsewhere -> {
                stringResource(R.string.above_stopped_elsewhere)
            }

            Stopped.Unknown -> {
                stringResource(R.string.chat_stopped)
            }

            is Stopped.By -> {
                val person = writer
                if (person == null) {
                    stringResource(R.string.above_stopped_elsewhere)
                } else {
                    stringResource(
                        R.string.above_stopped_by,
                        person.name ?: stringResource(R.string.session_former_member),
                    )
                }
            }
        }

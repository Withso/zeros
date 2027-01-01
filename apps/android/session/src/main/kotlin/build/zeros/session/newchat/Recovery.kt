package build.zeros.session.newchat

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.core.above.DeskState
import build.zeros.core.trouble.Trouble
import build.zeros.session.R
import build.zeros.session.SessionCards
import build.zeros.session.above.AboveCard
import build.zeros.session.above.WaitingButton
import build.zeros.session.above.WaitingCard
import build.zeros.session.above.cards

internal val DeskState.recovery: Trouble.OfTurn?
    get() {
        val problem = trouble as? Trouble.OfTurn ?: return null
        if (problem !is Trouble.ChatLost && problem !is Trouble.TooLong) return null
        return problem.takeIf { Trouble.Action.NewChat in it.actions }
    }

@Composable
internal fun DeskState.withRecovery(
    actions: SessionCards,
    hidden: Boolean,
    wake: Boolean,
): DeskState {
    val problem = recovery ?: return this
    if (hidden || AboveCard.Trouble !in cards(actions.above.isNotSaved, wake)) return this
    WaitingCard(
        words = "",
        line = stringResource(R.string.chat_cannot_continue),
        running = false,
        modifier = Modifier.padding(bottom = 6.dp),
        isError = true,
        button =
            WaitingButton(
                stringResource(R.string.session_new_chat),
            ) { actions.act(problem, Trouble.Action.NewChat) },
    )
    return copy(trouble = null)
}

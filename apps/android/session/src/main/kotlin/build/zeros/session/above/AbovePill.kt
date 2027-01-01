package build.zeros.session.above

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.res.stringResource
import build.zeros.core.above.DeskState
import build.zeros.core.asks.AskNotice
import build.zeros.core.send.StopNotice
import build.zeros.core.send.StopState
import build.zeros.core.trouble.Trouble
import build.zeros.design.ZerosPill
import build.zeros.session.R
import kotlinx.coroutines.delay

/** What a person can do with the notices, and what ends them. */
public interface NoticeActions {
    public fun undoDelete()

    /** The notice is gone, and with it the way back. */
    public fun forgetDeleted()

    public fun stopAgain()

    public fun dismiss(notice: AskNotice)
}

/**
 * The one short line below the title that these cards have to say, or null. Only one stands there at a time, and what a
 * person can still do something about comes before what only tells.
 */
public fun abovePill(
    state: DeskState,
    above: AboveState,
    actions: NoticeActions,
): (@Composable () -> Unit)? {
    val send = state.send
    val deleted = send.deleted
    val asked = state.asks.notice
    val stopped = send.stopNotice?.let { send.stopNumber to it }?.takeUnless { it == above.shownStop }
    val said = above.said
    return when {
        state.isCloudOff -> {
            { ZerosPill(AboveNotice.CloudIsOff.words) }
        }

        deleted != null -> {
            {
                Passing(deleted, UNDO, actions::forgetDeleted)
                ZerosPill(DeletedMessage.words, action = DeletedMessage.undo, onClick = actions::undoDelete)
            }
        }

        send.stop == StopState.Failed -> {
            {
                val again = stringResource(R.string.chat_try_again)
                ZerosPill(AboveNotice.NotStopped.words, action = again, onClick = actions::stopAgain)
            }
        }

        // A failed cancellation leaves the plan selected. Its button must stay available to cancel it.
        send.isPhoneFull && !above.isNotSaved && (state.trouble as? Trouble.UsageLimit)?.planned == true -> {
            { ZerosPill(stringResource(R.string.above_not_saved)) }
        }

        said != null -> {
            { Passing(said, said.notice) { if (above.said === said) above.said = null } }
        }

        asked != null -> {
            { Passing(asked.id, asked.kind.notice) { actions.dismiss(asked) } }
        }

        stopped != null -> {
            { Passing(stopped, stopped.second.notice) { above.shownStop = stopped } }
        }

        send.isUpdating -> {
            { ZerosPill(AboveNotice.IsUpdating.words) }
        }

        else -> {
            null
        }
    }
}

@Composable
private fun Passing(
    which: Any,
    notice: AboveNotice,
    onEnd: () -> Unit,
) {
    Passing(which, READ, onEnd)
    ZerosPill(notice.words)
}

@Composable
private fun Passing(
    which: Any,
    millis: Long,
    onEnd: () -> Unit,
) {
    val end = rememberUpdatedState(onEnd)
    key(which) {
        LaunchedEffect(Unit) {
            delay(millis)
            end.value()
        }
    }
}

private val AskNotice.Kind.notice: AboveNotice
    get() =
        when (this) {
            AskNotice.Kind.AnsweredElsewhere -> AboveNotice.AnsweredElsewhere
            AskNotice.Kind.Rule -> AboveNotice.Rule
            AskNotice.Kind.TooLate -> AboveNotice.TooLate
        }

private val StopNotice.notice: AboveNotice
    get() =
        when (this) {
            StopNotice.AlreadyFinished -> AboveNotice.AlreadyFinished
            StopNotice.NewerTurn -> AboveNotice.NewerTurnRuns
        }

// As the other notices of the app.
private const val READ = 2_500L

/** It takes longer to read and to reach. */
private const val UNDO = 5_000L

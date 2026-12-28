package build.zeros.session.above

import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import build.zeros.session.R

/** Short words for the pill at the top of the chat. */
public enum class AboveNotice(
    @param:StringRes private val word: Int,
) {
    /** The agent was done before the Stop came. */
    AlreadyFinished(R.string.above_notice_finished),

    /** The Stop was for the turn before, so it left this one alone. */
    NewerTurnRuns(R.string.above_notice_newer_turn),

    /** It stays, and there is no message field below it. */
    CloudIsOff(R.string.above_notice_cloud_off),

    /** The question, the approval or the plan went without an answer from this phone. */
    AnsweredElsewhere(R.string.above_notice_answered),
    TooLate(R.string.above_notice_too_late),
    Rule(R.string.above_notice_rule),
    ChatGone(R.string.chat_gone),
    QuoteMissing(R.string.above_notice_quote_missing),

    /** The Stop never reached the server. */
    NotStopped(R.string.above_notice_not_stopped),

    /** It stays as long as nothing can be sent. */
    IsUpdating(R.string.above_notice_updating),

    /** The server takes no message of this size, so it is in the field again. */
    TooLarge(R.string.above_queue_too_large),

    /** The button of a card did nothing. */
    NotDone(R.string.above_notice_not_done),
    AttachAgain(R.string.above_notice_attach_again),
    ;

    public val words: String
        @Composable @ReadOnlyComposable
        get() = stringResource(word)
}

/** No answer came to the Stop, so the agent may still work. [onCheck] only asks and stops nothing. */
@Composable
public fun NotSureIfStoppedCard(
    onCheck: () -> Unit,
    modifier: Modifier = Modifier,
) {
    WrongCard(R.string.above_not_sure_stopped, R.string.above_trouble_check, onCheck, modifier)
}

/** The message couldn't be kept, so it wasn't sent either. Its words are still in the field. */
@Composable
public fun NotSavedCard(
    onTryAgain: () -> Unit,
    modifier: Modifier = Modifier,
) {
    WrongCard(R.string.above_not_saved, R.string.chat_try_again, onTryAgain, modifier)
}

@Composable
private fun WrongCard(
    @StringRes title: Int,
    @StringRes action: Int,
    onAction: () -> Unit,
    modifier: Modifier,
) {
    val words = stringResource(title)
    AboveLines(title, modifier, announcement = words) {
        CardLine(words, red = RedPart.Title, action = stringResource(action), onAction = onAction)
    }
}

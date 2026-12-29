package build.zeros.session.above

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import build.zeros.core.above.DeskState
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Form
import build.zeros.core.asks.Plan
import build.zeros.core.asks.Question
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.changes.Wakefulness
import build.zeros.core.send.SendProblem
import build.zeros.core.send.SendState
import build.zeros.core.send.StopNotice
import build.zeros.core.send.StopState
import build.zeros.core.send.WaitReason
import build.zeros.core.trouble.Trouble
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf

/** What a person has open and half done above the message field of one session. It lives as long as that is kept. */
@Stable
public class AboveState(
    saved: (Form) -> Map<String, String> = { emptyMap() },
    giveBack: (String) -> Unit = {},
) {
    public val menu: AboveMenu = AboveMenu()
    public val drafts: AskDrafts = AskDrafts(saved, giveBack)

    /** The list of the messages that wait. */
    public var isQueueOpen: Boolean by mutableStateOf(false)

    /** The phone had no room for the message that is in the field again. */
    public var isNotSaved: Boolean by mutableStateOf(false)

    /** The message of the session that is in the field again. */
    public var changing: String? by mutableStateOf(null)

    /** The ask whose card stood long enough to be seen. Before that nobody writes an answer to it. */
    internal var seen: String? by mutableStateOf(null)

    /** Something short that was just tried and didn't go as the person wanted. */
    internal var said: Said? by mutableStateOf(null)

    /** The one that was shown. It stays true in the queue until the next message or the next Stop. */
    internal var shownStop: Pair<Int, StopNotice>? by mutableStateOf(null)

    internal fun say(notice: AboveNotice) {
        said = Said(notice)
    }

    /** Whether the words in the message field are the answer to [front], so the empty field can ask for them. */
    public fun asksForWords(front: WaitingAsk?): Flow<Boolean> {
        val draft = drafts.of(front?.ask as? Question ?: return flowOf(false))
        return snapshotFlow { draft.takesFieldWords && (draft.isWriting || draft.item.options.isEmpty()) }
    }

    /** The person writes something in the card of [front] that belongs nowhere else. */
    internal fun isTypingSecret(front: WaitingAsk?): Boolean =
        (front?.ask as? Question)?.let { drafts.of(it).isTypingSecret } == true

    /**
     * Takes [words] from the message field as what the person says to [front]. [onAnswer] gets the whole answer, once
     * there is one. False for words that are a message, as all are that were sent just when the card came.
     */
    public fun take(
        words: String,
        front: WaitingAsk?,
        onAnswer: (Answer) -> Unit,
    ): Boolean =
        when (val ask = front?.ask?.takeIf { it.id == seen }) {
            is Question -> {
                val draft = drafts.of(ask)
                val page = draft.page
                val answer = draft.write(words)
                if (answer != null) {
                    draft.submitted()
                    onAnswer(answer)
                }
                answer != null || draft.page != page
            }

            // A no with words: the agent goes on planning with them.
            is Plan -> {
                words.isNotBlank().also { if (it) onAnswer(Answer.Reject(words.trim())) }
            }

            else -> {
                false
            }
        }
}

/** Saying the same twice says it twice. */
internal class Said(
    val notice: AboveNotice,
)

/** The places above the message field, from top to bottom. */
internal enum class AboveCard {
    Asks,
    NotSaved,
    NotSureIfStopped,
    Trouble,
    Queue,
}

/** The rest of the screen belongs to the chat. */
internal const val MOST_CARDS = 2

/** The cards for this. When there are more than [MOST_CARDS], what the person has to do something about comes first. */
internal fun DeskState.cards(
    isNotSaved: Boolean,
    hasWakeRow: Boolean,
): Set<AboveCard> {
    val urgency =
        buildMap {
            if (isNotSaved ||
                (send.isPhoneFull && (trouble as? Trouble.UsageLimit)?.planned == true)
            ) {
                put(AboveCard.NotSaved, 0)
            }
            if (asks.cards.isNotEmpty()) put(AboveCard.Asks, 1)
            if (send.stop == StopState.Unsure) put(AboveCard.NotSureIfStopped, 2)
            val trouble = trouble
            val isInRow = hasWakeRow && trouble is Trouble.DidNotStart
            if (trouble != null && trouble != Trouble.CloudIsOff && !isInRow && !send.says(trouble)) {
                put(AboveCard.Trouble, trouble.urgency)
            }
            if (send.rows.isNotEmpty()) put(AboveCard.Queue, if (send.rows.any { it.reason.isWrong }) 4 else 6)
        }
    return urgency.keys
        .sortedBy { urgency.getValue(it) }
        .take(MOST_CARDS)
        .toSet()
}

/**
 * Whether the row with [button] stands below the cards. A message that waits for the workspace says so itself, and its
 * button wakes the workspace and sends it. So there is only ever one button, and one place that says what went wrong.
 */
internal fun DeskState.hasWakeRow(button: Wakefulness?): Boolean {
    if (button == null || isCloudOff || send.rows.any { it.reason.isOfWorkspace }) return false
    val trouble = trouble as? Trouble.DidNotStart ?: return true
    return trouble.unsentId == null && (button == Wakefulness.Failed || button == Wakefulness.Closed)
}

private val WaitReason.isOfWorkspace: Boolean
    get() =
        this == WaitReason.Workspace ||
            (this as? WaitReason.Problem)?.problem == SendProblem.WorkspaceDidNotStart

private val Trouble.urgency: Int
    get() =
        when (this) {
            is Trouble.DidNotStart -> if (canRecover) 5 else 3
            is Trouble.ToolSignIn -> 7
            else -> 5
        }

/** The message that waits says it already, with the button that helps. */
private fun SendState.says(trouble: Trouble): Boolean =
    trouble is Trouble.DidNotStart && trouble.canRecover &&
        rows.any { (it.reason as? WaitReason.Problem)?.problem == SendProblem.WorkspaceDidNotStart }

package build.zeros.session.above

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import build.zeros.core.above.DeskState
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Form
import build.zeros.core.asks.Pick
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
    restored: (Question) -> Map<String, Pick> = { emptyMap() },
    remember: (Question, Map<String, Pick>) -> Unit = { _, _ -> },
) {
    public val menu: AboveMenu = AboveMenu()
    public val drafts: AskDrafts = AskDrafts(saved, restored, remember)

    /** The list of the messages that wait. */
    public var isQueueOpen: Boolean by mutableStateOf(false)

    /** The last message saved by Send here. Only a new id can move into a visible queue. */
    internal var sent: String? by mutableStateOf(null)

    /** The phone had no room for the message that is in the field again. */
    public var isNotSaved: Boolean by mutableStateOf(false)

    /** The message of the session that is in the field again. */
    public var changing: String? by mutableStateOf(null)

    /** The ask whose card stood long enough to be seen. Before that nobody writes an answer to it. */
    internal var seen: WaitingAsk? by mutableStateOf(null)

    /** Something short that was just tried and didn't go as the person wanted. */
    internal var said: Said? by mutableStateOf(null)

    /** The one that was shown. It stays true in the queue until the next message or the next Stop. */
    internal var shownStop: Pair<Int, StopNotice>? by mutableStateOf(null)

    internal fun say(notice: AboveNotice) {
        said = Said(notice)
    }

    /** Whether the words in the message field are the answer to [front], so the empty field can ask for them. */
    public fun asksForWords(front: WaitingAsk?): Flow<Boolean> {
        if (front == null || !front.mayAnswer || front.delivery is Delivery.Answering) return flowOf(false)
        if (front.ask is Plan) return snapshotFlow { front == seen }
        val draft = drafts.of(front.ask as? Question ?: return flowOf(false))
        return snapshotFlow {
            front == seen && draft.takesFieldWords &&
                (draft.isWriting || draft.item.options.isEmpty())
        }
    }

    /** The person writes something in the card of [front] that belongs nowhere else. */
    internal fun isTypingSecret(front: WaitingAsk?): Boolean =
        (front?.ask as? Question)?.let { drafts.of(it).isTypingSecret } == true

    /** The field at Send. A menu or rotation may hide it while an earlier save finishes. */
    internal fun answerAtTap(id: String?): FieldAnswer? {
        val waiting =
            seen?.takeIf { it.ask.id == id && it.mayAnswer && it.delivery !is Delivery.Answering }
                ?: return null
        return when (val ask = waiting.ask) {
            is Plan -> FieldAnswer(waiting, null)
            is Question -> drafts.of(ask).takeIf { it.takesFieldWords }?.let { FieldAnswer(waiting, it) }
            else -> null
        }
    }

    /** Takes words from the field immediately, while [front] is still visible. */
    public fun take(
        words: String,
        front: WaitingAsk?,
        onAnswer: (Answer) -> Unit,
    ): Boolean = answerAtTap(front?.ask?.id)?.take(words, front, onAnswer) == true
}

/** The intended recipient of a field answer, including its page in a multi-part question. */
internal class FieldAnswer(
    private val waiting: WaitingAsk,
    private val draft: QuestionDraft?,
) {
    private val revision = draft?.revision

    fun take(
        words: String,
        front: WaitingAsk?,
        onAnswer: (Answer) -> Unit,
    ): Boolean {
        if (front != waiting || draft?.revision != revision) return false
        // A no with words: the agent goes on planning with them.
        if (draft == null) return words.isNotBlank().also { if (it) onAnswer(Answer.Reject(words.trim())) }
        val page = draft.page
        val answer = draft.write(words)
        if (answer != null) {
            draft.submitted()
            onAnswer(answer)
        }
        return answer != null || draft.page != page
    }
}

/** Saying the same twice says it twice. */
internal class Said(
    val notice: AboveNotice,
)

internal enum class AboveCard {
    Asks,
    Viewer,
    Composer,
    NotSaved,
    NotSureIfStopped,
    Trouble,
    Setup,
    Wake,
    Queue,
    Background,
}

internal enum class SessionPill { Background, Queue, Setup, Limit, Wake, Review }

internal data class AboveLayout(
    val card: AboveCard? = null,
    val pills: List<SessionPill> = emptyList(),
)

internal fun DeskState.layoutAbove(
    isNotSaved: Boolean = false,
    viewer: Boolean = false,
    list: Boolean = false,
    problem: Boolean = false,
    failedSetup: Boolean = false,
    setup: Boolean = false,
    background: Boolean = false,
    expanded: Boolean = false,
    queueOpen: Boolean = false,
    wake: Wakefulness? = null,
    limit: Boolean = false,
    typing: Boolean = false,
    review: Boolean = false,
): AboveLayout {
    val queued = send.rows.isNotEmpty()
    val automatic =
        queued && !send.isFull && send.editing == null &&
            send.rows.all { it.reason == WaitReason.Agent || it.reason == WaitReason.Nothing }
    val trouble = trouble
    val showTrouble =
        trouble != null && trouble != Trouble.CloudIsOff &&
            !(wake != null && trouble is Trouble.DidNotStart) && !send.says(trouble)
    val card =
        when {
            // A picker belongs to the active edit. Its field must never answer an obscured question.
            list -> AboveCard.Composer

            viewer -> AboveCard.Viewer

            asks.cards.isNotEmpty() -> AboveCard.Asks

            isNotSaved -> AboveCard.NotSaved

            send.stop == StopState.Unsure -> AboveCard.NotSureIfStopped

            problem -> AboveCard.Composer

            // A person can inspect or change the waiting messages from the error itself.
            queueOpen && queued -> AboveCard.Queue

            // While a refused edit is back in the field, explain why it could not replace the earlier turn.
            send.editing != null &&
                send.rows.any {
                    it.message.id == send.editing && it.message.problem == SendProblem.HistoryChanged
                }
            -> AboveCard.Queue

            showTrouble && trouble !is Trouble.ToolSignIn -> AboveCard.Trouble

            failedSetup -> AboveCard.Setup

            wake == Wakefulness.Failed || wake == Wakefulness.Closed -> AboveCard.Wake

            queued && !automatic -> AboveCard.Queue

            showTrouble -> AboveCard.Trouble

            expanded && background && !typing -> AboveCard.Background

            wake == Wakefulness.Starting -> AboveCard.Wake

            else -> null
        }
    if (card != null) return AboveLayout(card)
    return AboveLayout(
        pills =
            buildList {
                if (!typing && background) add(SessionPill.Background)
                if (automatic) add(SessionPill.Queue)
                if (!typing && setup) add(SessionPill.Setup)
                if (!typing && limit) add(SessionPill.Limit)
                if (!typing && wake == Wakefulness.Asleep) add(SessionPill.Wake)
                if (!typing && review) add(SessionPill.Review)
            }.take(2),
    )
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

/** The message that waits says it already, with the button that helps. */
private fun SendState.says(trouble: Trouble): Boolean =
    trouble is Trouble.DidNotStart && trouble.canRecover &&
        rows.any { (it.reason as? WaitReason.Problem)?.problem == SendProblem.WorkspaceDidNotStart }

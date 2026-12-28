package build.zeros.core.above

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import build.zeros.core.asks.AskSession
import build.zeros.core.chat.Chat
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.home.isAtRest
import build.zeros.core.home.machineFailed
import build.zeros.core.known
import build.zeros.core.live.LiveState
import build.zeros.core.send.ChatSender
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendProblem
import build.zeros.core.send.SendState
import build.zeros.core.send.WaitReason
import build.zeros.core.trouble.Reconnecting
import build.zeros.core.trouble.Row
import build.zeros.core.trouble.Stopped
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.TroubleFacts
import build.zeros.core.trouble.TurnEnd
import build.zeros.core.trouble.TurnRecord
import build.zeros.core.trouble.TurnStatus
import build.zeros.core.trouble.trouble
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Clock
import java.time.Instant
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** What the facts of a session come to. */
internal data class Judgement(
    val trouble: Trouble? = null,
    val reconnecting: Reconnecting? = null,
    val stopped: Map<String, Stopped> = emptyMap(),
)

/**
 * What is known of a session while it is on screen, and a little longer, so that coming back shows it as it was.
 * Nothing is judged before all that decides it was heard once.
 */
internal class Visit(
    val asks: AskSession,
    private val viewerId: String,
    private val sender: ChatSender,
    private val signs: DeskSigns,
    private val clock: Clock,
    private val dismissed: (turnId: String?) -> Set<String>,
    /** The session has these messages. */
    private val onShown: suspend (messageIds: Set<String>) -> Unit,
    private val onNews: () -> Unit,
) {
    /** How many screens show it. */
    var screens = 0
    private var transcript: Transcript? = null
    var turn: TurnRecord? = null
        private set

    /** What the newest turn that had an agent runs with. */
    var options: SendOptions? = null
        private set

    /** The transcript was read once, or can't be now. */
    private var isRead = false

    /** The live connection and the list of workspaces had their moment. */
    private var hasListened = false
    private var ends = TurnEnds(sender.state.value.ends)
    private var isAsking = false

    /** How long the transcript has to say it by itself. */
    private var settling = Duration.ZERO
    private val question = MutableStateFlow<Question?>(null)
    private var facts: TroubleFacts? = null

    /** The agents that have a login again. The server is asked for them only while one lacks it. */
    private var logins = emptySet<AgentId>()
    private val lacksLogin = MutableStateFlow(false)
    private var judged = Judgement()
    private var shown = Judgement()

    /** The messages that this phone sent. */
    private val own = mutableSetOf<String>()

    /** Something about a turn that only the server's list can say. It is asked again when any of this changes. */
    private data class Question(
        val turnId: String,
        val status: ServerValue<TurnStatus>?,
        val live: LiveState?,
        val workspace: WorkspaceState?,
    )

    fun message(id: String): Message? {
        val opening = transcript?.opening?.takeIf { it.id == id }
        return transcript?.messages?.find { it.id == id }
            ?: opening?.let { Message(0, it.id, it.kind, it.payload, it.createdAt, contextFull = it.contextFull) }
    }

    // Sources

    /** Until [chat] was read again, all stays as it was. */
    suspend fun follow(chat: Chat): Unit =
        coroutineScope {
            var isCurrent = false
            launch {
                val readAt = chat.state.value.readAt
                if (readAt == null || readAt.isPast(RECENT)) chat.refresh()
                isCurrent = true
                read(chat.state.value.transcript)
            }
            chat.state.collect { state ->
                // What a saved copy has the session still has.
                state.transcript?.let { onShown(it.textIds) }
                if (isCurrent) read(state.transcript)
            }
        }

    private fun Instant.isPast(time: Duration) = plusMillis(time.inWholeMilliseconds) < clock.instant()

    private fun read(next: Transcript?) {
        if (isRead && next === transcript) return
        isRead = true
        transcript = next
        turn = next?.let(TurnRecord::latest)
        options = next?.let(::options)
        asks.read(next?.messages.orEmpty(), next?.opening?.id)
        onNews()
    }

    private fun options(transcript: Transcript): SendOptions? =
        transcript.messages
            .asReversed()
            .asSequence()
            .filter { "\"turnSummary\"" in it.payload }
            .firstNotNullOfOrNull { SentBefore(it).options }
            ?: transcript.opening?.let { message(it.id) }?.let { SentBefore(it).options }

    private val Transcript.textIds: Set<String>
        get() = (listOfNotNull(opening?.id) + messages.filter { it.kind == "text" }.map { it.id }).toSet()

    /** Without a word from them after this time, they are as good as unknown. */
    suspend fun listen() {
        withTimeoutOrNull(LISTENING) {
            combine(
                signs.live,
                signs.workspace,
                signs.isListed,
                signs.isOnline,
            ) { live, workspace, isListed, isOnline ->
                !isOnline || (isListed && (live != null || workspace?.machineFailed == true))
            }.first { it }
        }
        hasListened = true
        onNews()
    }

    /** Asks what the transcript doesn't say. */
    suspend fun askForEnds(chat: Chat) {
        question.collectLatest { asked ->
            if (asked == null) return@collectLatest
            delay(settling)
            for (wait in WAITS) {
                ask(chat)
                delay(wait)
            }
        }
    }

    private suspend fun ask(chat: Chat) {
        isAsking = true
        try {
            sender.readEnds()
            // It can say more about the same end, so both show at once.
            chat.refresh()
        } finally {
            isAsking = false
            note(sender.state.value)
            onNews()
        }
    }

    /** The person signs in on another device, and can then try again here. */
    suspend fun askForLogins(read: suspend () -> Set<AgentId>?) {
        lacksLogin.collectLatest { lacksLogin ->
            while (lacksLogin) {
                read()?.let {
                    logins = it
                    onNews()
                }
                delay(LOGINS)
            }
        }
    }

    /** What the sender heard from the server. */
    fun note(sending: SendState) {
        for (row in sending.rows) own += row.message.earlierIds + row.message.id
        own += sending.outgoing.map { it.id }
        if (!isAsking && sending.ends !== ends.statuses) ends = TurnEnds(sending.ends, turn?.id)
    }

    // What they come to

    fun judge(sending: SendState): Judgement {
        // Nobody follows the session while it isn't on screen.
        if (screens == 0 || !isRead || !hasListened) return shown
        // What an earlier start of the app saved says nothing about now.
        val workspace = signs.workspace.value.takeIf { signs.isListed.value }
        val next =
            TroubleFacts(
                viewerId = viewerId,
                transcript = transcript,
                live = signs.live.value,
                workspace = workspace,
                isRecoverable = workspace?.recoverable == true,
                lostWork = workspace?.lostWork,
                ends = ends.of(transcript, turn?.id, own),
                availableAgents = logins,
                stoppedHere = sending.stoppedTurns,
                dismissed = dismissed(turn?.id),
                canCompact = asks.state.value.canCompact,
            )
        if (next != facts) judged = next.judgement
        // Usually it says so a moment after the agent ended.
        if (facts != null) settling = SETTLING
        facts = next
        question.value = next.question.takeIf { signs.isOnline.value }
        val signedOut = judged.trouble as? Trouble.SignedOut
        lacksLogin.value = signs.isOnline.value && signedOut?.agent?.known != null && signedOut.actions.isEmpty()
        shown = judged.copy(trouble = judged.trouble?.takeIf { it.canBeHelped && !it.isOvertaken(sending) })
        return shown
    }

    private val TroubleFacts.judgement: Judgement
        get() = Judgement(trouble(this), transcript?.let { Reconnecting.of(it, live) }, stopped())

    private fun TroubleFacts.stopped(): Map<String, Stopped> {
        val byId = ends.associateBy { it.messageId }
        val cancelled = ends.filter { it.state.known == TurnEnd.State.Cancelled }.map { it.messageId }.toSet()
        val opening = transcript?.opening?.let { message(it.id) }
        return (listOfNotNull(opening) + transcript?.messages.orEmpty())
            // Few are, and this spares parsing the others.
            .filter { it.kind == "text" && ("\"cancelled\"" in it.payload || it.id in cancelled) }
            .filter { Row(it).beginsTurn }
            .mapNotNull { TurnRecord.of(it, emptyList()) }
            .mapNotNull { turn -> Stopped.of(turn, byId[turn.id], stoppedHere)?.let { turn.id to it } }
            .toMap()
    }

    private val TroubleFacts.question: Question?
        get() {
            val turn = turn ?: return null
            val hasStopped = workspace?.isAtRest == true || workspace?.machineFailed == true
            val isOver =
                when (live) {
                    LiveState.Idle, LiveState.Failed -> true
                    LiveState.Stopping, null -> hasStopped
                    LiveState.Queued, LiveState.Working, LiveState.Waiting -> false
                }
            val end = ends.find { it.messageId == turn.id }
            val isSaid =
                when {
                    turn.status?.known == TurnStatus.Failed && judged.trouble is Trouble.StoppedWorking -> {
                        end?.isOver ==
                            true
                    }

                    // A local tap can lose to someone else's Stop. Ask who reached it first.
                    turn.isStopped -> {
                        end?.isOver == true
                    }

                    else -> {
                        turn.hasEnded || end?.isOver == true
                    }
                }
            return if (isOver && !isSaid) Question(turn.id, turn.status, live, workspace?.state?.known) else null
        }

    private val TurnEnd.isOver: Boolean get() = state is ServerValue.Known && !isWaiting && !isRunning

    /** A newer message of this phone is on its way, or the queue offers the same help. */
    private fun Trouble.isOvertaken(sending: SendState): Boolean {
        if (this !is Trouble.DidNotStart && this !is Trouble.OfTurn) return false
        val isInQueue = this is Trouble.DidNotStart && canRecover
        return sending.outgoing.any { it.id != messageId } ||
            sending.rows.any {
                when (val reason = it.reason) {
                    is WaitReason.Problem -> isInQueue && reason.problem == SendProblem.WorkspaceDidNotStart
                    WaitReason.Paused, WaitReason.Editing -> false
                    else -> true
                }
            }
    }

    /** Sending a message again is no help when neither this phone nor the session has it. */
    private val Trouble.canBeHelped: Boolean
        get() {
            if (actions != listOf(Trouble.Action.TryAgain)) return true
            val request = messageId?.let(::message) ?: return false
            if (request.id == transcript?.opening?.id && turn?.id != request.id) return false
            return Row(request).beginsTurn
        }

    companion object {
        /** How long it is kept without a screen. */
        val AWAY: Duration = 1.minutes
        private val RECENT: Duration = 10.seconds
        private val LISTENING: Duration = 5.seconds
        private val SETTLING: Duration = 2.seconds
        private val LOGINS: Duration = 30.seconds
        private val WAITS: List<Duration> = listOf(5.seconds, 20.seconds, 60.seconds)
    }
}

/** The message that it is about. */
internal val Trouble.messageId: String?
    get() =
        when (this) {
            is Trouble.OfTurn -> turnId
            is Trouble.DidNotStart -> unsentId
            else -> null
        }

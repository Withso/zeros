package build.zeros.core.send

import build.zeros.core.AgentId
import build.zeros.core.WorkspaceState
import build.zeros.core.composer.AgentChoice
import build.zeros.core.known
import build.zeros.core.live.LiveState
import build.zeros.core.send.QueuedMessage.State

/** What came of a tap on Send. */
public sealed interface SendResult {
    /** It is on this phone, and goes as soon as it can. */
    public data class Saved(
        val id: String,
    ) : SendResult

    /** [SendQueue.LIMIT] messages wait already. */
    public data object TooMany : SendResult

    /** The server takes no message of this size. */
    public data object TooLarge : SendResult

    /** The phone has no room, so nothing was sent. Or the message that was being changed isn't there any more. */
    public data object NotSaved : SendResult

    public data object Empty : SendResult
}

/** What became of everything that waited in a session that was closed. */
public enum class Cleared {
    All,

    /** The server has one already, or may have it, and closing the session has to end that. */
    NotAll,

    /** The phone couldn't save it, so everything is still there. */
    NotSaved,
}

public enum class StopState {
    Idle,

    /** The tap was heard, and the agent hasn't ended yet. */
    Stopping,

    /** It never reached the server. */
    Failed,

    /** The answer was lost. */
    Unsure,
}

/** What a Stop came upon. */
public enum class StopNotice {
    AlreadyFinished,

    /** Someone else had stopped the turn that this Stop was for, and the next one goes on. */
    NewerTurn,
}

/** Why a message still stands in the queue. */
public sealed interface WaitReason {
    /** It goes any moment. */
    public data object Nothing : WaitReason

    /** The agent is at work, or a message before it is. */
    public data object Agent : WaitReason

    /** The workspace starts. */
    public data object Workspace : WaitReason

    public data object Connection : WaitReason

    /** The server is being updated. */
    public data object Update : WaitReason

    public data object Paused : WaitReason

    /** The person changes it. */
    public data object Editing : WaitReason

    /** Its answer was lost, and the server couldn't be asked yet. */
    public data object Unsure : WaitReason

    public data class Problem(
        val problem: SendProblem,
        val agent: AgentId?,
    ) : WaitReason
}

/** One message in the card above the message field. */
public data class QueueRow(
    val message: QueuedMessage,
    val reason: WaitReason,
    /** The server has it, so changing or deleting it means taking it back first. */
    val isOnServer: Boolean,
)

/** A message that stands in the session before the session itself has it. */
public data class OutgoingMessage(
    val id: String,
    val content: MessageContent,
    /** False while it is on its way. */
    val hasArrived: Boolean,
    /** When the person sent it, in milliseconds. */
    val at: Long = 0,
    /** The message that it is said instead of. That one and all after it are out of the session. */
    val replaces: String? = null,
    /** It went into the turn that runs. */
    val joinsTurn: Boolean = false,
)

/** Everything a screen shows about sending in one session. */
public data class SendState(
    /** False until what the phone kept is read. */
    val isReady: Boolean = false,
    internal val canPlan: Boolean = false,
    internal val planned: QueuedMessage? = null,
    val pendingChoice: AgentChoice? = null,
    val rows: List<QueueRow> = emptyList(),
    val outgoing: List<OutgoingMessage> = emptyList(),
    val sentNames: Map<String, SentNames> = emptyMap(),
    /** A Stop holds what waits. */
    val isPaused: Boolean = false,
    /** Nothing more can wait. */
    val isFull: Boolean = false,
    /** The server is being updated. */
    val isUpdating: Boolean = false,
    /** A change couldn't be saved. */
    val isPhoneFull: Boolean = false,
    val editing: String? = null,
    /** The message that was deleted last, while it can come back. */
    val deleted: String? = null,
    val stop: StopState = StopState.Idle,
    val stopNotice: StopNotice? = null,
    val stopNumber: Int = 0,
    /** The agent works. While a message is only on its way, there is no Stop yet. */
    val canStop: Boolean = false,
    /** The turns that were stopped on this phone. */
    val stoppedTurns: Set<String> = emptySet(),
    /** How the last messages of the session ended that the server was asked about. */
    val ends: List<PromptStatus> = emptyList(),
    /** The phone keeps messages of this session that only another version of the app can read. */
    val hasUnreadable: Boolean = false,
    /** Local requests only. The history of a run is authoritative when it names a speed. */
    val sentSpeeds: Map<String, PromptSpeed> = emptyMap(),
    /** A receipt can arrive before the workspace publishes the chat's new speed. */
    val lastAcceptedSpeed: PromptSpeed? = null,
    val acceptedAt: Long? = null,
    val waitingSpeed: PromptSpeed? = null,
) {
    public fun speedSoFar(
        recorded: PromptSpeed?,
        recordedAt: Long?,
    ): PromptSpeed? = waitingSpeed ?: confirmedSpeed(recorded, recordedAt)

    /** Only a receipt or the workspace may retire a choice made in the composer. */
    public fun confirmedSpeed(
        recorded: PromptSpeed?,
        recordedAt: Long?,
    ): PromptSpeed? {
        if (recorded != null && recordedAt != null && acceptedAt != null && recordedAt > acceptedAt) return recorded
        return lastAcceptedSpeed ?: recorded
    }
}

/** Something waits here that the server doesn't have. */
internal val SendState.isUnsent: Boolean get() = unsent > 0 || pendingChoice != null

internal val SendState.unsent: Int get() = rows.count { !it.isOnServer } + outgoing.count { !it.hasArrived }

internal val LiveState?.isBusy: Boolean
    get() =
        when (this) {
            LiveState.Queued, LiveState.Working, LiveState.Waiting, LiveState.Stopping -> true
            LiveState.Idle, LiveState.Failed, null -> false
        }

internal val LiveState?.isRunning: Boolean get() = isBusy && this != LiveState.Stopping

/** What decides where a message stands, besides the queue. */
internal data class SendFacts(
    val live: LiveState? = null,
    /** Null when the workspace isn't known. */
    val isAwake: Boolean? = null,
    val isArchived: Boolean = false,
    /** The workspace failed, or sleeps although a message waits in it. */
    val hasNotStarted: Boolean = false,
    val hold: Hold? = null,
    val isOnline: Boolean = true,
    /** It is being found out whether a message arrived. */
    val isChecking: Boolean = false,
    /** Why that can't be found out. */
    val hasNoAccess: Boolean = false,
    val isStopping: Boolean = false,
    /** The messages that the session shows. */
    val inChat: Set<String> = emptySet(),
)

/**
 * Where each message stands: in the session as soon as it is on its way to an agent that can take it, and in the card
 * while it waits for something.
 */
internal fun SendQueue.places(facts: SendFacts): Pair<List<QueueRow>, List<OutgoingMessage>> {
    val next = next(facts.live.isBusy)?.id.takeUnless { facts.isStopping || facts.waits != null }
    val rows = mutableListOf<QueueRow>()
    val outgoing = mutableListOf<OutgoingMessage>()
    for (message in messages) {
        if (message.isPlanned) continue
        val reason =
            when {
                message.state == State.Delivered && (message.hasBegun || message.id in facts.inChat) -> null
                facts.isArchived -> WaitReason.Problem(SendProblem.Archived, null)
                else -> reason(message, message.id == next, facts)
            }
        when {
            reason != null -> {
                rows += QueueRow(message, reason, isOnServer = message.state == State.Delivered)
            }

            message.id !in facts.inChat -> {
                val hasArrived = message.state == State.Delivered
                outgoing +=
                    OutgoingMessage(
                        id = message.id,
                        content = message.content,
                        hasArrived = hasArrived,
                        at = message.createdAt,
                        replaces = message.replaces,
                        joinsTurn = message.joinsTurn,
                    )
            }
        }
    }
    return rows to outgoing
}

/** What everything here waits for. */
private val SendFacts.waits: WaitReason?
    get() =
        when {
            !isOnline || hold == Hold.Connection || hold == Hold.SignIn -> WaitReason.Connection
            hold == Hold.Update -> WaitReason.Update
            else -> null
        }

/** Null for a message that belongs into the session by now. */
private fun SendQueue.reason(
    message: QueuedMessage,
    isNext: Boolean,
    facts: SendFacts,
): WaitReason? =
    when (message.state) {
        State.Delivered -> {
            val wasAwake = message.receipt?.isAwake == true
            when {
                facts.hasNotStarted -> WaitReason.Problem(SendProblem.WorkspaceDidNotStart, null)
                facts.isAwake ?: wasAwake -> null
                facts.live == LiveState.Working || facts.live == LiveState.Waiting -> null
                else -> WaitReason.Workspace
            }
        }

        State.Sending -> {
            if (facts.hold == Hold.Update) WaitReason.Update else WaitReason.Workspace.takeIf { facts.isAwake == false }
        }

        State.Unsure -> {
            when {
                facts.hasNoAccess -> WaitReason.Problem(SendProblem.NoAccess, null)
                facts.isChecking -> null
                else -> WaitReason.Unsure
            }
        }

        State.NotSent -> {
            WaitReason.Problem(message.problem ?: SendProblem.Refused, message.agent)
        }

        State.Waiting -> {
            when {
                message.id == editing -> WaitReason.Editing

                isPaused && !message.isFirst && !message.joinsTurn -> WaitReason.Paused

                facts.waits != null -> facts.waits

                isNext && message.content.waitsForFiles && message.content.bubble?.attachments != null &&
                    facts.isAwake == true -> WaitReason.Nothing

                isNext && facts.isAwake != false -> null

                facts.isAwake == false -> WaitReason.Workspace

                else -> WaitReason.Agent
            }
        }
    }

private val PromptReceipt.isAwake get() = workspaceState.known == WorkspaceState.Running

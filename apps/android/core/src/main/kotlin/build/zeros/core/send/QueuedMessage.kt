package build.zeros.core.send

import build.zeros.core.AgentId
import build.zeros.core.CloudFailure
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.CutHistory
import build.zeros.core.transcripts.Handoff
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient

/** What one message says. The composer makes it, and gets it back as it was when the message is changed. */
@Serializable
public data class MessageContent(
    /** What the person wrote. */
    val text: String,
    val parts: List<PromptPart> = listOf(PromptPart.Text(text)),
    val bubble: PromptBubble? = null,
    /** The composer's own copy, which means nothing here. */
    val draft: String? = null,
    /** Its files have to be in the workspace before it can go. [MessageFiles] brings them there. */
    val waitsForFiles: Boolean = false,
    val handoff: Handoff? = null,
    val expectedRevision: Long? = null,
    val isContinuation: Boolean = false,
) {
    public val isEmpty: Boolean
        get() = text.isBlank() && !waitsForFiles && parts.all { it is PromptPart.Text && it.text.isBlank() }

    internal val sentNames: SentNames? by lazy { names(inHistory = true) }

    /** Without the content, which is the person's. */
    override fun toString(): String = "message with ${parts.size} parts"
}

/** Brings the files of a message into a workspace that runs. */
public fun interface MessageFiles {
    /** The same message, ready to go. Throws [CloudFailure]. */
    public suspend fun prepare(
        chat: ChatAddress,
        content: MessageContent,
    ): MessageContent
}

/** Why a message didn't go, where only the person can go on. */
@Serializable
public enum class SendProblem {
    /** Its answer was lost, and the server doesn't have it. */
    NotReceived,

    /** The server had it, but no agent ever got it. */
    NotDelivered,
    WorkspaceDidNotStart,

    /** This person has to connect the agent first. */
    AgentNotSetUp,

    /** The creator of the workspace has to. */
    CreatorNotSetUp,

    /** The workspace has no creator who could run agents. */
    CreatorMissing,

    /** The session belongs to another agent. */
    OtherAgent,
    SessionDeleted,
    NoAccess,

    /** This person has no seat in the organization at the moment. */
    OnHold,
    Archived,
    TooLarge,
    FilesFailed,

    /** What it said before it was changed had arrived after all. */
    EarlierVersionArrived,
    HistoryChanged,
    FastUnavailable,
    Refused,
}

/** One message of this phone, from the moment it was sent until its turn is over. */
@Serializable
public data class QueuedMessage(
    val id: String,
    val content: MessageContent,
    val options: SendOptions,
    /** In milliseconds. */
    val createdAt: Long,
    val state: State = State.Waiting,
    val problem: SendProblem? = null,
    /** Whom [problem] is about. */
    val agent: AgentId? = null,
    /** It goes at once, into the turn that runs. */
    val joinsTurn: Boolean = false,
    /** It goes before all others, also while they are paused. */
    val isFirst: Boolean = false,
    val planReview: PlanReview? = null,
    /** The message of the session that this one is said instead of. That one and all after it leave the session first. */
    val replaces: String? = null,
    /** They have left it. */
    internal val hasReplaced: Boolean = false,
    /** Saved before dispatch. An unanswered cut must be repeated with exactly this guard. */
    internal val frozenCut: CutHistory? = null,
    /** The exact request, once one may have arrived. Each try sends the same bytes, so the server takes it at most once. */
    internal val body: String? = null,
    /** It was changed after that, so what the server has under this ID can be the version before. */
    internal val hasEarlierVersion: Boolean = false,
    /** What the server had before it was sent, so a check needs to read only what came later. */
    internal val after: Long = 0,
    internal val receipt: PromptReceipt? = null,
    /** In milliseconds. */
    internal val deliveredAt: Long? = null,
    internal val hasBegun: Boolean = false,
    /** Up to where this phone stopped the session while the message was on its way or on the server. */
    internal val stoppedThrough: Long? = null,
    /**
     * The session was to go on from an earlier message, which ends this one. After that nobody can say whether an agent
     * had begun with it.
     */
    internal val isCut: Boolean = false,
    /** What it was called when the server ended it before an agent had it. */
    internal val earlierIds: List<String> = emptyList(),
    /** Older timed retries didn't name a turn, so they still require a tap. */
    internal val notBefore: Long? = null,
    /** The original user message for an automatic continuation, timed or after Compact. */
    internal val continueTurn: String? = null,
    internal val isRetry: Boolean = false,
    /** The comparison belongs to the tap, even across a restart. */
    internal val stopCount: String? = null,
    internal val lastStop: String? = null,
    internal val hasWoken: Boolean = false,
    internal val refreshWake: Boolean = false,
    /** Last confirmed prompt before the tap, for servers without a stop count. Zero means a confirmed empty list. */
    internal val observedThrough: Long? = null,
    /** A mirrored opening can identify the last seen sequence even if the first prompt read failed. */
    internal val observedTurn: String? = null,
    /** A cancellation of this same turn may have been visible before Send. */
    internal val observedStopped: Boolean = false,
    /** Only an explicit Send in an already closed chat may reopen it, never a restored queue. */
    @Transient internal val reopen: Boolean = false,
) {
    @Serializable
    public enum class State {
        /** The server doesn't have it. */
        Waiting,

        /** It is on its way. */
        Sending,

        /** It was sent, and the answer was lost. Only the server can say whether it arrived. */
        Unsure,

        /** It isn't on the server, and doesn't go again by itself. */
        NotSent,

        /** The server has it. */
        Delivered,
    }

    internal val isPlanned: Boolean get() = state == State.Waiting && notBefore != null && continueTurn != null

    /** Only what the server doesn't have can be changed here. */
    public val isHere: Boolean get() = state == State.Waiting || state == State.NotSent

    /** The session still has what this is said instead of. */
    internal val mustReplace: Boolean get() = replaces != null && !hasReplaced

    internal val isStopped: Boolean get() = stoppedThrough != null

    /** It arrived only after the Stop that it belonged to. */
    internal val hasSlipped: Boolean
        get() = state == State.Delivered && receipt != null && stoppedThrough != null && receipt.epoch > stoppedThrough

    /** It waits in its place, like any other. */
    internal val plain: QueuedMessage get() = copy(joinsTurn = false, isFirst = false)

    /** Without the content, which is the person's. */
    override fun toString(): String = "$id $state ${problem ?: ""}".trim()
}

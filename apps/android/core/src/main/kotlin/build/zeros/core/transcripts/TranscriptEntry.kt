package build.zeros.core.transcripts

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** One saved message of a session with what copying it needs. */
internal sealed interface TranscriptEntry {
    val origin: Origin

    val id: String get() = origin.id
    val turnId: String? get() = origin.turnId
    val parentToolId: String? get() = origin.parentToolId

    data class Origin(
        val id: String,
        /** What the person wrote to begin its turn, where the message says so itself. */
        val turnId: String? = null,
        /** The step of the agent that a helper agent did this in. */
        val parentToolId: String? = null,
        val isMarkedQuiet: Boolean = false,
    )

    enum class Role { User, Agent, Thought, System }

    data class Text(
        override val origin: Origin,
        val role: Role,
        val text: String,
        /** From agents that tell an answer from what they say on the way. */
        val phase: String? = null,
        val messageId: String? = null,
        /** The model keeps this thought to itself. */
        val isRedacted: Boolean = false,
        val attachments: List<String> = emptyList(),
        /** What the agent got, where [text] is a short form of it. */
        val request: String? = null,
        /** The button, or the event, that Zeros sent this for. */
        val action: String? = null,
        /** The turn that this was sent into while it ran. */
        val steeredTurnId: String? = null,
        /** The agent's sign-in stopped it. */
        val hasMissedSignIn: Boolean = false,
        val fallback: TranscriptFallback? = null,
        val wakeup: Wakeup? = null,
    ) : TranscriptEntry {
        /** Agents give the parts of one message the same name. */
        val sourceId: String get() = messageId ?: id
    }

    data class Wakeup(
        val source: String?,
        val reason: String?,
        /** In milliseconds. */
        val dueAt: Double?,
    )

    data class Thinking(
        override val origin: Origin,
        val text: String,
        val isRedacted: Boolean,
    ) : TranscriptEntry

    data class Tool(
        override val origin: Origin,
        val callId: String,
        /** The agent's own name for this call. */
        val nativeCallId: String?,
        val title: String,
        val kind: String?,
        val status: ToolStatus,
        val content: List<JsonObject>,
        val links: List<JsonObject>,
        val input: JsonElement?,
        val output: JsonElement?,
        val hasOwnSession: Boolean,
    ) : TranscriptEntry {
        val isUnderWay: Boolean get() = status == ToolStatus.Pending || status == ToolStatus.InProgress

        /** The agent never said how it ended. */
        val hasUnknownEnd: Boolean get() = output.fields.textOf("_zerosToolCompletion") == "unreported"
    }

    enum class ToolStatus(
        val wireName: String,
        val words: String?,
    ) {
        Pending("pending", "pending"),
        InProgress("in_progress", "in progress"),
        Completed("completed", null),
        Failed("failed", "failed"),
    }

    data class Question(
        override val origin: Origin,
        val asked: List<Asked>,
    ) : TranscriptEntry

    data class Asked(
        val prompt: String,
        /** Empty without one. */
        val answer: String,
    )

    data class Notice(
        override val origin: Origin,
        val isError: Boolean,
        val message: String,
        val code: String? = null,
        /** The agent tries again by itself. */
        val isRecoverable: Boolean = false,
        val failure: Failure? = null,
        val failureKind: String? = null,
        /** Why it failed, where the cloud computer knows that. */
        val cloud: JsonElement? = null,
        /** What the agent said, where [message] is no longer that. */
        val rawMessage: String? = null,
    ) : TranscriptEntry

    /** How a turn failed. */
    data class Failure(
        val turnId: String?,
        val kind: String?,
    )

    /** Where a helper agent starts or ends. */
    data class HelperMark(
        override val origin: Origin,
    ) : TranscriptEntry

    /** Nothing of it is copied, but it can begin a turn. */
    data class Unknown(
        override val origin: Origin,
        val isPrompt: Boolean,
        val steeredTurnId: String?,
    ) : TranscriptEntry
}

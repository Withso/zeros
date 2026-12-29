package build.zeros.core.trouble

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.known
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant

@Serializable
public enum class TurnStatus {
    @SerialName("running")
    Running,

    @SerialName("completed")
    Completed,

    @SerialName("failed")
    Failed,

    @SerialName("cancelled")
    Cancelled,
}

/** Why the agent ended its answer. A turn can be [TurnStatus.Completed] and still not have finished it. */
@Serializable
public enum class StopReason {
    @SerialName("end_turn")
    EndTurn,

    @SerialName("max_tokens")
    MaxTokens,

    @SerialName("max_turn_requests")
    MaxTurnRequests,

    @SerialName("refusal")
    Refusal,

    @SerialName("cancelled")
    Cancelled,

    @SerialName("budget_exhausted")
    BudgetExhausted,

    @SerialName("blocking_limit")
    BlockingLimit,

    @SerialName("prompt_too_long")
    PromptTooLong,
}

/** What a transcript says about one turn. What is missing or can't be read is null, or not in a list. */
public data class TurnRecord(
    /** The message that began it. */
    val id: String,
    val sentAt: Instant,
    /** Stays [TurnStatus.Running] when the machine went down in the middle, until it runs again. */
    val status: ServerValue<TurnStatus>?,
    val stopReason: ServerValue<StopReason>?,
    val endedAt: Instant?,
    val agent: ServerValue<AgentId>?,
    val model: String?,
    /** The Mac sent it to go on with an interrupted turn. A message that was only sent again carries no mark. */
    val isContinuation: Boolean,
    /** An agent of another chat wrote the message, so nobody can send it again from here. As on the Mac. */
    val isFromOtherChat: Boolean,
    /** The oldest first, without those of helper agents and those that are only for the logs. */
    val notices: List<TurnNotice>,
    val compactions: List<Compaction>,
    val worked: Boolean = false,
    val roomFailed: Boolean = false,
    val contextFull: Boolean = false,
    val joined: Set<String> = emptySet(),
) {
    internal val hasFollowUp: Boolean get() = joined.isNotEmpty()

    internal val needsReply: Boolean
        get() =
            contextFull || status?.known == TurnStatus.Failed || stopReason?.known == StopReason.PromptTooLong ||
                notices.any { it.isFailure && !it.isPast && it.code == "contextWindowExceeded" }

    internal val hasEnded: Boolean
        get() = status?.known.let { it != null && it != TurnStatus.Running }

    internal val isStopped: Boolean
        get() = status?.known == TurnStatus.Cancelled || stopReason?.known == StopReason.Cancelled

    public companion object {
        /** `TURN_CONTINUATION_PREAMBLE` of the protocol. */
        internal const val CONTINUATION =
            "Continue the interrupted request below. Check the current state and preserve completed work; " +
                "do not repeat completed actions.\n\nOriginal request:\n"

        /** Null when the messages here don't say which one it is. */
        public fun latest(transcript: Transcript): TurnRecord? {
            val messages = transcript.messages
            val start = messages.indexOfLast { Row(it).beginsTurn }
            if (start >= 0) return of(messages[start], messages.subList(start + 1, messages.size))
            return transcript.opening?.let { opening ->
                // The server can fall back to an older user row when the actual opening is missing.
                for (message in messages) {
                    val row = Row(message)
                    if (row.isPersons && row.fields?.text("steeredTurnId") != opening.id) return null
                }
                // A detached opening does not prove that the missing interval contains no work.
                of(
                    Message(
                        0,
                        opening.id,
                        opening.kind,
                        opening.payload,
                        opening.createdAt,
                        contextFull = opening.contextFull,
                    ),
                    messages,
                )?.copy(worked = true)
            }
        }

        /** Of the turn that [opening] began, with the messages from there to the next turn. */
        public fun of(
            opening: Message,
            after: List<Message>,
        ): TurnRecord? {
            val first = Row(opening).takeIf { it.isPersons } ?: return null
            val fields = first.fields ?: return null
            if (!first.beginsTurn) return null
            val summary = fields.part("turnSummary")
            val rows = after.map(::Row)
            return TurnRecord(
                id = opening.id,
                joined =
                    rows
                        .filter {
                            it.isPersons && it.fields?.text("steeredTurnId") == opening.id
                        }.mapTo(mutableSetOf()) { it.message.id },
                sentAt = first.at,
                status = summary?.value("status"),
                stopReason = summary?.value("stopReason"),
                endedAt = summary?.time("endedAt"),
                agent = summary?.value("agentId"),
                model = summary?.part("run")?.text("model")?.ifBlank { null },
                isContinuation = listOf("text", "retryText").any { CONTINUATION in fields.text(it).orEmpty() },
                isFromOtherChat = fields.part("localFrom") != null,
                notices = TurnNotice.of(opening.id, rows),
                contextFull =
                    opening.contextFull == true ||
                        rows.any {
                            it.message.contextFull == true && it.message.kind == "error_notice" &&
                                it.fields?.part("turnFailure")?.text("turnId") == opening.id && !it.isAside
                        },
                worked = rows.any { it.isOf(opening.id) && it.isWork },
                roomFailed =
                    rows
                        .lastOrNull { it.isOf(opening.id) && (it.isWork || it.compaction != null) }
                        ?.compaction
                        ?.state == Compaction.State.Failed,
                compactions = rows.mapNotNull { row -> row.compaction?.takeIf { row.isOf(opening.id) } },
            )
        }
    }
}

/** The agent makes room in a chat that got long. */
public data class Compaction(
    val id: String,
    val startedAt: Instant,
    val state: State,
    /** The agent's own words, with [State.Failed]. */
    val error: String?,
) {
    public enum class State {
        Running,
        Done,
        Failed,
    }

    public companion object {
        /** Null for any other message. */
        public fun of(message: Message): Compaction? = Row(message).compaction
    }
}

/** The title in the row is for people and changes, so it says nothing here. */
private val Row.compaction: Compaction?
    get() {
        // Tool rows can be large, and this spares parsing the others.
        if (message.kind != "tool" || "\"compaction\"" !in message.payload || isAside) return null
        val fields = fields?.takeIf { it.text("toolKind") == "compaction" } ?: return null
        val state =
            when (fields.text("status")) {
                "pending", "in_progress" -> Compaction.State.Running
                "completed" -> Compaction.State.Done
                "failed" -> Compaction.State.Failed
                else -> return null
            }
        val error =
            fields
                .part("rawOutput")
                ?.text("error")
                ?.trim()
                ?.ifEmpty { null }
        return Compaction(message.id, at, state, error.takeIf { state == Compaction.State.Failed })
    }

package build.zeros.core.above

import build.zeros.core.WireJson
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Plan
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.send.MessageContent
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendState
import build.zeros.core.send.WaitReason
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException

/**
 * The answer to a plan that went as a message. It is saved inside that message, so both are on the disk or neither, and
 * an app that was closed in between knows what is left to do.
 */
@Serializable
internal data class Decision(
    /** Of the follow-up. The queue can give its message another one. */
    val id: String,
    val askId: String,
    val isApproved: Boolean,
    val words: String? = null,
    /** Goes once the server took the message. */
    val note: Note? = null,
    /** Older queues had just the plan id. No queued decision belongs to a live permission. */
    val request: String? = null,
) {
    fun matches(row: WaitingAsk): Boolean {
        val plan = row.ask as? Plan ?: return false
        return plan.source != Plan.Source.Live && plan.id == askId && (request == null || request == plan.identity())
    }

    @Serializable
    data class Note(
        val id: String,
        val text: String,
        val options: SendOptions,
    ) {
        /** Without the text, which is the person's. */
        override fun toString(): String = id
    }

    val answer: Answer get() = if (isApproved) Answer.Approve(words) else Answer.Reject(words)

    /** In the place where the composer keeps its own copy. No composer made this message. */
    fun mark(content: MessageContent): MessageContent = content.copy(draft = MARK + WireJson.encodeToString(this))

    /** Without the words, which are the person's. */
    override fun toString(): String = "$id $askId"

    companion object {
        private const val MARK = "decision:"

        fun of(content: MessageContent): Decision? {
            val mark = content.draft?.takeIf { it.startsWith(MARK) } ?: return null
            return try {
                WireJson.decodeFromString<Decision>(mark.removePrefix(MARK))
            } catch (_: SerializationException) {
                null
            }
        }
    }
}

/** A [decision] whose message is still in the queue. */
internal data class QueuedDecision(
    val decision: Decision,
    val messageId: String,
    /** The server took it. */
    val hasArrived: Boolean,
    /** It doesn't go by itself any more. */
    val isStuck: Boolean,
) {
    val delivery: Delivery
        get() = with(decision.answer) { if (isStuck) Delivery.NotDelivered(this) else Delivery.Answering(this) }
}

internal val SendState.decisions: List<QueuedDecision>
    get() =
        rows.mapNotNull { row ->
            Decision.of(row.message.content)?.let {
                val isStuck = row.reason is WaitReason.Problem
                QueuedDecision(it, row.message.id, hasArrived = row.isOnServer && !isStuck, isStuck)
            }
        } +
            outgoing.mapNotNull { message ->
                val decision = Decision.of(message.content)
                decision?.let { QueuedDecision(it, message.id, message.hasArrived, isStuck = false) }
            }

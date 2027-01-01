package build.zeros.core.asks

import java.time.Instant

public data class AsksState(
    /** The oldest one first, and what the live link knows before what only the transcript shows. */
    val waiting: List<WaitingAsk> = emptyList(),
    /** Why the card in front went without an answer from here. */
    val notice: AskNotice? = null,
    /** The Codex plans that were put aside here. Nothing else remembers that, so the app gives them back next time. */
    val hiddenPlans: Set<String> = emptySet(),
    /** Nothing else waits. Until the workspace has told all of it, what isn't in [waiting] can still wait. */
    val isComplete: Boolean = false,
    val canCompact: Boolean? = null,
    internal val readOnly: List<WaitingAsk> = emptyList(),
    /** Words to recover even if the person can no longer answer the request. */
    internal val unconfirmed: Map<String, String> = emptyMap(),
) {
    /** A different writer can read the question without getting an answer action. */
    public val cards: List<WaitingAsk> get() = waiting.ifEmpty { readOnly }
}

public data class WaitingAsk(
    val ask: Ask,
    val delivery: Delivery,
    /** Since when it is the one in front. A tap right after that was meant for the card before. Null behind another. */
    val shownAt: Instant?,
    val mayAnswer: Boolean = true,
    internal val planToolCallId: String? = null,
)

/** How far the answer to an ask is. */
public sealed interface Delivery {
    public data object Waiting : Delivery

    public data class Answering(
        val answer: Answer,
    ) : Delivery

    /** Nobody confirmed it. It can be sent again as it is, or another answer instead. */
    public data class NotDelivered(
        val answer: Answer,
    ) : Delivery
}

public data class AskNotice(
    val id: Long,
    val askId: String,
    val kind: Kind,
    /** How it ended. */
    val ending: Ending,
) {
    public enum class Kind {
        AnsweredElsewhere,
        Rule,
        TooLate,
    }
}

package build.zeros.core.turns

import build.zeros.core.asks.Answered
import build.zeros.core.asks.Answered.Outcome
import build.zeros.core.asks.AnsweredQuestions
import build.zeros.core.asks.PlanResult
import build.zeros.core.chat.Message

/**
 * What the person said to the question or the plan in [message], which is [entry]. Null while it waits, and for all else.
 * [reply] is what the person wrote next.
 */
internal fun decisionOf(
    message: Message,
    entry: Entry,
    reply: Message?,
    result: PlanResult?,
): Answered? {
    // Everything else is not read a second time.
    if (!entry.asksPerson) return null
    return when (val answered = AnsweredQuestions.read(message, reply, result)) {
        is Answered.Questions -> answered.takeIf { it.items.isNotEmpty() }

        // Without a yes or a no nobody decided it, so it is a step like others.
        is Answered.PlanReview -> answered.takeIf { it.outcome == Outcome.Yes || it.outcome == Outcome.No }

        is Answered.Permission, null -> null
    }
}

private val Entry.asksPerson: Boolean
    get() =
        when (this) {
            is Entry.Call -> kind == PLAN || kind == "question" || rawOutput.fields?.contains("zerosQuestion") == true
            is Entry.Words -> isPlan
            else -> false
        }

/** The kind of a call that ends the planning. */
internal const val PLAN = "switch_mode"

package build.zeros.core.turns

import build.zeros.core.asks.AskFrame
import build.zeros.core.asks.Plan
import build.zeros.core.asks.PlanResult
import build.zeros.core.asks.ViewerAsk
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.chat.TurnOpening
import build.zeros.core.markdown.blocksOf

/**
 * Makes what the screen shows from the saved messages of one session. It keeps what it read, so that a new page costs
 * little when only a few messages changed, and the ids of the last page, so that they stay the same.
 *
 * Use one for each session, and only from one thread at a time.
 */
public class ChatReader {
    private class Kept<T>(
        val source: T,
        val row: Row,
        private val reply: Message? = null,
        private val result: PlanResult? = null,
    ) {
        fun holds(
            reply: Message?,
            result: PlanResult?,
        ): Boolean = this.result == result && (result?.replyId == null || this.reply?.id == reply?.id)
    }

    private var kept = HashMap<String, Kept<Message>>()
    private var keptOpening: Kept<TurnOpening>? = null
    private val pages = PageReader()

    private class Reading(
        val source: Transcript,
        val state: LiveState,
        val page: ChatPage,
    )

    private var last: Reading? = null

    public fun read(
        transcript: Transcript,
        state: LiveState = LiveState(),
    ): ChatPage {
        val page = last?.writing(transcript, state) ?: whole(transcript, state)
        last = Reading(transcript, state, page)
        return page
    }

    /** While the last answer grows, neither the grouping nor the mark below it changes. */
    private fun Reading.writing(
        transcript: Transcript,
        live: LiveState,
    ): ChatPage? {
        if (state != live || source.opening != transcript.opening ||
            source.messageCount != transcript.messageCount
        ) {
            return null
        }
        val rows = transcript.messages
        val end = rows.lastIndex
        if (end < 0 || source.messages.size != rows.size) return null
        if ((page.items.lastOrNull() as? Working)?.now != Now.Writing) return null
        val place = page.items.lastIndex - 1
        val said = page.items.getOrNull(place) as? Said ?: return null
        val message = rows[end]
        if (message.id != said.id || source.messages[end].id != message.id || !said.isBeingWritten) return null
        for (index in 0 until end) if (source.messages[index] != rows[index]) return null
        if (source.messages[end] == message) return page
        val before = kept[message.id]?.row?.entry as? Entry.Words ?: return null
        val row = Row(entryOf(message))
        val words = row.entry as? Entry.Words ?: return null
        if (words.isPlan || !words.isShown ||
            before.copy(text = words.text, updatedAt = words.updatedAt) != words
        ) {
            return null
        }
        kept[message.id] = Kept(message, row)
        val items = page.items.toMutableList()
        items[place] = said.copy(text = words.text, blocks = row.growingBlocks)
        return page.copy(items = items)
    }

    private fun whole(
        transcript: Transcript,
        state: LiveState,
    ): ChatPage {
        val next = HashMap<String, Kept<Message>>()
        // From the end, so that what the person wrote after a message is known already.
        var reply: Message? = null
        val plan = state.pendingPlan?.ask as? Plan
        val callId = state.pendingPlan?.planToolCallId
        var pending = state.viewerPlan
        for (message in transcript.messages.asReversed()) {
            val previous = kept[message.id]?.takeIf { it.source == message }
            val entry = previous?.row?.entry ?: entryOf(message)
            val review = (entry as? Entry.Call)?.rawOutput.fields?.words(AskFrame.PLAN_REVIEW)
            val key = if (review == null) message.id else AskFrame.PERMISSION + review
            if (plan != null && pending == null && plan.matches(entry, review, callId)) {
                pending = ViewerAsk.Review(message.id, plan.text)
            }
            val result = state.planResults[key]
            val current =
                previous?.takeIf { it.holds(reply, result) }
                    ?: Kept(message, Row(entry, decisionOf(message, entry, reply, result)), reply, result)
            next[message.id] = current
            // What Zeros or another chat wrote next decides nothing, but the plan is over with it.
            (current.row.entry as? Entry.Person)?.let { person -> reply = message.takeIf { person.isOwn } }
        }
        kept = next
        keptOpening =
            transcript.opening?.let { opening ->
                keptOpening?.takeIf { it.source == opening } ?: Kept(opening, Row(entryOf(opening)))
            }
        val rows = transcript.messages.map { next.getValue(it.id).row }
        val live = if (pending == state.viewerPlan) state else state.copy(viewerPlan = pending)
        val page = pages.read(rows, keptOpening?.row, transcript.isComplete, live)
        // The link can request and even park a plan before its tool row arrives.
        if (pending != null || plan == null || plan.text.isBlank()) return page
        if (plan.source != Plan.Source.Live && callId == null) return page
        val id = callId?.let { "tool-$it" } ?: plan.id
        if (id in next) return page
        val body = Said(id, plan.text, blocksOf(plan.text), rows.lastOrNull()?.entry?.at ?: 0L)
        return page.copy(items = page.items + body)
    }

    private fun Plan.matches(
        entry: Entry,
        review: String?,
        callId: String?,
    ): Boolean =
        when {
            source == Plan.Source.Codex -> entry is Entry.Words && entry.isPlan && entry.id == messageId
            entry !is Entry.Call -> false
            review != null -> AskFrame.PERMISSION + review == id
            else -> entry.callId == callId
        }
}

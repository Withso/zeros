package build.zeros.core.turns

import build.zeros.core.asks.PlanResult
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.chat.TurnOpening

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
            source: T,
            reply: Message?,
            result: PlanResult? = null,
        ): Boolean =
            this.source == source && this.result == result &&
                (this.reply == reply || (row.entry as? Entry.Words)?.isPlan != true)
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
        val row = rowOf(message, null)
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
        for (message in transcript.messages.asReversed()) {
            val result = state.planResults[message.id]
            val current =
                kept[message.id]?.takeIf { it.holds(message, reply, result) }
                    ?: Kept(message, rowOf(message, reply, result), reply, result)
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
        return pages.read(rows, keptOpening?.row, transcript.isComplete, state)
    }

    private fun rowOf(
        message: Message,
        reply: Message?,
        result: PlanResult? = null,
    ): Row = entryOf(message).let { Row(it, decisionOf(message, it, reply, result)) }
}

package build.zeros.core.turns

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
    ) {
        /** What became of a plan of Codex stands only in what the person wrote next, and they may write that anew. */
        fun holds(
            source: T,
            reply: Message?,
        ): Boolean = this.source == source && (this.reply == reply || (row.entry as? Entry.Words)?.isPlan != true)
    }

    private var kept = emptyMap<String, Kept<Message>>()
    private var keptOpening: Kept<TurnOpening>? = null
    private val pages = PageReader()

    public fun read(
        transcript: Transcript,
        state: LiveState = LiveState(),
    ): ChatPage {
        val next = HashMap<String, Kept<Message>>()
        // From the end, so that what the person wrote after a message is known already.
        var reply: Message? = null
        for (message in transcript.messages.asReversed()) {
            val current =
                kept[message.id]?.takeIf { it.holds(message, reply) } ?: Kept(message, rowOf(message, reply), reply)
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
    ): Row = entryOf(message).let { Row(it, decisionOf(message, it, reply)) }
}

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
    ) {
        /** Codex learns what became of its plan from the next message of the person. */
        val awaitsReply: Boolean get() = row.answered == null && (row.entry as? Entry.Words)?.isPlan == true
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
            val known = kept[message.id]?.takeIf { it.source == message && !(it.awaitsReply && reply != null) }
            val current = known ?: Kept(message, rowOf(message, reply))
            next[message.id] = current
            if (current.row.entry is Entry.Person) reply = message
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

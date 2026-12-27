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
    )

    private var kept = emptyMap<String, Kept<Message>>()
    private var keptOpening: Kept<TurnOpening>? = null
    private val pages = PageReader()

    public fun read(
        transcript: Transcript,
        state: LiveState = LiveState(),
    ): ChatPage {
        val next = HashMap<String, Kept<Message>>()
        for (message in transcript.messages) {
            val known = kept[message.id]?.takeIf { it.source == message }
            next[message.id] = known ?: Kept(message, Row(entryOf(message)))
        }
        kept = next
        keptOpening =
            transcript.opening?.let { opening ->
                keptOpening?.takeIf { it.source == opening } ?: Kept(opening, Row(entryOf(opening)))
            }
        val rows = transcript.messages.map { next.getValue(it.id).row }
        return pages.read(rows, keptOpening?.row, transcript.isComplete, state)
    }
}

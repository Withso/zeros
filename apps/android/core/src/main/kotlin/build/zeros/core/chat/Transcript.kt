package build.zeros.core.chat

/** The newest part of a session without gaps, in the state of [revision]. */
public data class Transcript(
    val revision: Long,
    /** Of the whole session. */
    val messageCount: Int,
    val messages: List<Message>,
    /** What began the turn that [messages] starts in the middle of. */
    val opening: TurnOpening?,
    val historyState: HistoryState?,
    val userRevision: Long? = null,
) {
    val isComplete: Boolean get() = messages.size == messageCount

    /** A message sent into a running turn does not replace its opening. */
    internal fun latestOpening(): Message? = openings().firstOrNull()

    internal fun openings(): Sequence<Message> =
        sequence {
            yieldAll(messages.asReversed().asSequence().filter { it.beginsTurn })
            opening?.let { yield(Message(0, it.id, it.kind, it.payload, it.createdAt)) }
        }

    /** Where [messages] begins in the session. */
    internal val first: Int get() = messageCount - messages.size

    /** In characters, which is what it takes of the phone's memory. */
    internal val size: Long get() = messages.sumOf { it.payload.length.toLong() }

    /** Without the messages before the place [from]. */
    internal fun from(from: Int): Transcript {
        val gone = from - first
        if (gone <= 0 || gone >= messages.size) return this
        val before = messages.subList(0, gone).lastOrNull { it.beginsTurn }
        return copy(
            messages = messages.drop(gone),
            opening =
                when {
                    messages[gone].beginsTurn -> null
                    before == null -> opening
                    else -> TurnOpening(before.id, before.kind, before.payload, before.createdAt, before.contextFull)
                },
        )
    }

    /** Where the newest messages begin that have no more than [size] together. There is always one. */
    internal fun placeOf(size: Long): Int {
        var left = size
        var place = messageCount
        for (message in messages.asReversed()) {
            left -= message.payload.length
            if (left < 0 && place < messageCount) break
            place = message.index
        }
        return place
    }

    /** The next older messages, at most one page. Null without any. */
    internal val older: IntRange?
        get() {
            return (maxOf(0, first - HistoryRequest.PAGE) until first).takeUnless { it.isEmpty() }
        }

    /**
     * With a page that ends where this part starts. The page may be newer than this part. Then the result is right only
     * after the changes since [revision], which bring everything that differs. Null if the page doesn't fit.
     */
    internal fun with(page: MessagePage): Transcript? {
        val fits = page.isWhole && page.toIndex == first && page.revision >= revision
        if (!fits) return null
        return copy(messages = page.rows + messages, opening = page.turnOpening).takeIf { it.hasOwnIds }
    }

    /** With what changed since. Null if that can't be told from [changes], so the session has to be read again. */
    internal fun with(changes: MessageChanges): Transcript? {
        val rows = changes.rows
        if (changes.resync || rows == null || changes.fromRevision != revision) return null
        if (changes.revision < revision || changes.messageCount < messageCount) return null
        val next = messages.toMutableList()
        var opening = opening
        for (row in rows.sortedBy { it.index }) {
            val place = row.index - first
            when {
                // Any other one is read later, together with its page.
                place < 0 -> {
                    if (row.id == opening?.id) {
                        opening = TurnOpening(row.id, row.kind, row.payload, row.createdAt, row.contextFull)
                    }
                }

                place < next.size -> {
                    if (next[place].id == row.id) next[place] = row else return null
                }

                place == next.size -> {
                    next += row
                }

                else -> {
                    return null
                }
            }
        }
        return Transcript(changes.revision, changes.messageCount, next, opening, changes.historyState)
            .takeIf { first + next.size == changes.messageCount && (next.size == messages.size || it.hasOwnIds) }
    }

    private val hasOwnIds: Boolean get() = messages.mapTo(HashSet()) { it.id }.size == messages.size

    internal companion object {
        /** From the newest page. Null if it isn't that. */
        fun of(page: MessagePage): Transcript? {
            val isNewest =
                page.isWhole && page.toIndex == page.messageCount && (page.rows.any() || page.messageCount == 0)
            if (!isNewest) return null
            return Transcript(page.revision, page.messageCount, page.rows, page.turnOpening, page.historyState)
        }
    }
}

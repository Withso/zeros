package build.zeros.core.changes

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext

/**
 * Reads what turns changed for a list that shows their ends, and keeps it. An ordinary turn is there at once, so that
 * nothing in the list moves. One with thousands of files would stop the list for that, so it comes a moment later. Has to
 * be used on one thread.
 */
public class TurnChangesReader(
    private val parsing: CoroutineContext = Dispatchers.Default,
) {
    private class Kept(
        val payload: String,
        val changes: TurnChanges?,
    )

    private val turns = LinkedHashMap<Pair<String, String>, Kept>()

    /** What [turnChanges] says. Null as well as long as it has to be [read]. */
    public fun known(
        chatId: String,
        messageId: String,
        payload: String,
    ): TurnChanges? {
        val kept = turns[chatId to messageId]?.takeIf { it.payload == payload }
        return when {
            kept != null -> kept.changes
            payload.length > MOST_AT_ONCE -> null
            else -> turnChanges(chatId, messageId, payload).also { keep(chatId, messageId, payload, it) }
        }
    }

    /** What [turnChanges] says, however long it takes. */
    public suspend fun read(
        chatId: String,
        messageId: String,
        payload: String,
    ): TurnChanges? {
        val kept = turns[chatId to messageId]?.takeIf { it.payload == payload }
        if (kept != null) return kept.changes
        val changes = withContext(parsing) { turnChanges(chatId, messageId, payload) }
        keep(chatId, messageId, payload, changes)
        return changes
    }

    private fun keep(
        chatId: String,
        messageId: String,
        payload: String,
        changes: TurnChanges?,
    ) {
        turns[chatId to messageId] = Kept(payload, changes)
        if (turns.size > MAX_KEPT) turns -= turns.keys.first()
    }

    private companion object {
        /** In letters, which is about a hundred files. */
        const val MOST_AT_ONCE = 10_000
        const val MAX_KEPT = 100
    }
}

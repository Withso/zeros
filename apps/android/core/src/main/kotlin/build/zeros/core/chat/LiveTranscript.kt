package build.zeros.core.chat

import build.zeros.core.WireJson
import build.zeros.core.link.child
import build.zeros.core.link.text
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject

/** The two revisions count different things: every mirror write, and only replacements of the transcript. */
private val HistoryState?.cuts: Long get() = this?.revision ?: 0

internal class LiveTranscript(
    private val askAgain: () -> Unit,
) {
    private var history: Transcript? = null
    private var visible: Transcript? = null
    private var window: MessageWindow? = null
    private var removed: String? = null
    private var askedAt: Long? = null

    val size: Long get() = (visible?.size ?: 0) + (window?.size ?: 0)

    fun clear() {
        history = null
        visible = null
        window = null
        removed = null
        askedAt = null
    }

    fun removed(id: String) {
        removed = id
        if (window?.contains(id) == true) window = null
        visible = visible?.before(id)
    }

    fun take(next: MessageWindow) {
        if (removed?.let { next.contains(it) } == true) return
        window = next
        join()
    }

    fun over(next: Transcript?): Transcript? {
        if (next == null) return null
        if (history !== next) {
            if (next.historyState.cuts > history?.historyState.cuts) removed = null
            val base = removed?.let { next.before(it) } ?: next
            visible = base.keeping(visible)
            history = next
            join()
        }
        return visible
    }

    private fun join() {
        val base = visible ?: return
        val live = window ?: return
        if (live.historyState.cuts < base.historyState.cuts) {
            window = null
            return
        }
        val joined = base.with(live)
        if (joined == null) {
            if (askedAt != base.revision) {
                askedAt = base.revision
                askAgain()
            }
        } else {
            visible = joined
            askedAt = null
        }
    }

    private fun MessageWindow.contains(id: String) = opening?.id == id || rows.any { it.id == id }

    private fun Transcript.before(id: String): Transcript {
        val at = messages.indexOfFirst { it.id == id }
        return if (at < 0) this else copy(messageCount = first + at, messages = messages.take(at))
    }

    /** A moving window can pass the mirror before the mirror catches up. Keep the already joined rows between them. */
    private fun Transcript.keeping(last: Transcript?): Transcript {
        if (last == null || historyState.cuts > last.historyState.cuts) return this
        if (historyState.cuts < last.historyState.cuts) return last
        val overlap = maxOf(first, last.first)
        if (overlap > minOf(messageCount, last.messageCount)) return this
        val start = minOf(first, last.first)
        val end = maxOf(messageCount, last.messageCount)
        val joined = ArrayList<Message>(end - start)
        for (index in start until end) {
            val old = last.messages.getOrNull(index - last.first)
            val row = messages.getOrNull(index - first)
            joined +=
                when {
                    old == null -> row ?: return this
                    row == null -> old
                    old.id != row.id -> return this
                    old === row || old.keeps(row.kind, row.payload, row.createdAt) -> old
                    else -> row
                }
        }
        return copy(messageCount = end, messages = joined, opening = if (start == first) opening else last.opening)
    }
}

private fun Transcript.with(live: MessageWindow): Transcript? {
    val replacing = live.historyState.cuts > historyState.cuts
    val positions = live.rows.withIndex().associate { it.value.id to it.index }
    val anchor = messages.lastOrNull { it.id in positions }
    val complete = live.opening == null && live.rows.size < live.limit
    val start =
        when {
            anchor != null -> anchor.index - positions.getValue(anchor.id)
            complete && (messageCount == 0 || replacing) -> 0
            else -> return null
        }
    if (start < 0 || start > messageCount) return null
    val end = start + live.rows.size
    if (!replacing && end < messageCount) return this
    val prefix = (start - first).coerceAtLeast(0)
    val joined = ArrayList<Message>(prefix + live.rows.size)
    for (place in 0 until prefix) {
        val row = messages[place]
        if (row.id in positions) return null
        val opening = live.opening
        joined += if (opening != null && row.id == opening.id) row.updated(opening) else row
    }
    for ((offset, row) in live.rows.withIndex()) {
        val index = start + offset
        val old = messages.getOrNull(index - first)
        if (!replacing && old != null && old.id != row.id) return null
        joined +=
            if (old?.id == row.id) old.updated(row) else Message(index, row.id, row.kind, row.payload, row.createdAt)
    }
    val turn =
        when {
            prefix > 0 -> opening
            start == 0 -> null
            else -> live.opening?.asOpening() ?: opening?.takeIf { start == first }
        }
    return copy(messageCount = end, messages = joined, opening = turn, historyState = live.historyState ?: historyState)
}

private fun Message.updated(row: WindowRow): Message {
    if (keeps(row.kind, row.payload, row.createdAt)) return this
    return Message(index, row.id, row.kind, row.payload, row.createdAt)
}

/** An earlier answer can arrive after a newer mirror read, even with more JSON around fewer words. */
private fun Message.keeps(
    nextKind: String,
    nextPayload: String,
    nextAt: Long,
): Boolean {
    if (kind == nextKind && payload == nextPayload && createdAt == nextAt) return true
    val old = payload.fields() ?: return nextPayload.length < payload.length
    val fresh = nextPayload.fields() ?: return false

    fun shortens(field: String): Boolean {
        val before = old.text(field) ?: return false
        val after = fresh.text(field) ?: return false
        return before.length > after.length && before.startsWith(after)
    }
    if (shortens("text") || shortens("rawOutput")) return true
    if (old.finished && !fresh.finished) return true
    val updated = old.text("updatedAt")?.toLongOrNull() ?: return false
    return updated > (fresh.text("updatedAt")?.toLongOrNull() ?: nextAt)
}

private val JsonObject.finished: Boolean get() =
    child("turnSummary")?.text("status") in setOf("cancelled", "completed", "failed") || text("settledAt") != null

private fun String.fields(): JsonObject? =
    try {
        WireJson.parseToJsonElement(this) as? JsonObject
    } catch (_: SerializationException) {
        null
    }

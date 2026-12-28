package build.zeros.core.chat

import build.zeros.core.WireJson
import build.zeros.core.link.text
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject

/** The two revisions count different things: every mirror write, and only replacements of the transcript. */
private val HistoryState?.cuts: Long get() = this?.revision ?: 0

internal class LiveTranscript(
    private val askAgain: () -> Unit,
    private val recheck: () -> Unit,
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

    fun take(
        next: MessageWindow,
        checked: Boolean,
    ) {
        if (removed?.let { next.contains(it) } == true) return
        val prior = window
        window = next
        join(prior, checked)
    }

    fun over(
        next: Transcript?,
        connected: Boolean,
    ): Transcript? {
        if (next == null) return null
        if (history !== next) {
            if (next.historyState.cuts > history?.historyState.cuts) removed = null
            val base = removed?.let { next.before(it) } ?: next
            visible = base.keeping(visible, connected)
            history = next
            join()
        }
        return visible
    }

    private fun join(
        prior: MessageWindow? = null,
        checked: Boolean = false,
    ) {
        val base = visible ?: return
        val live = window ?: return
        if (live.historyState.cuts < base.historyState.cuts) {
            window = null
            return
        }
        val advanced = prior != null && prior.feed.epoch == live.feed.epoch && live.feed.sequence > prior.feed.sequence
        val replacing = live.historyState.cuts > base.historyState.cuts
        val joined =
            base.with(live) { old, row ->
                if (old.matches(row)) return@with old
                val incoming = row.message(old.index)
                if (replacing) return@with incoming
                // A feed number orders edits within this worker, never relative to a different mirror version.
                val previous = if (advanced) prior.row(old.id) else null
                val changed = previous != null && !previous.same(row)
                if (changed && old.matches(previous)) return@with incoming
                old.newer(incoming, changed = changed)?.let { return@with it }
                if (checked) return@with incoming
                // A rewrite can blank one fragment and put its words in another row in the same window.
                recheck()
                return
            }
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
        if (opening?.id == id) return copy(messageCount = first, messages = emptyList(), opening = null)
        val at = messages.indexOfFirst { it.id == id }
        return if (at < 0) this else copy(messageCount = first + at, messages = messages.take(at))
    }

    /** A moving window can pass the mirror before the mirror catches up. Keep the already joined rows between them. */
    private fun Transcript.keeping(
        last: Transcript?,
        connected: Boolean,
    ): Transcript {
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
            val confirmed = history?.let { it.messages.getOrNull(index - it.first) }
            joined +=
                when {
                    old == null -> {
                        row ?: return this
                    }

                    row == null -> {
                        old
                    }

                    old.id != row.id -> {
                        return this
                    }

                    old == row || row == confirmed -> {
                        old
                    }

                    else -> {
                        old.newer(row, preferMirrorIdentity = connected)
                            ?: if (old == confirmed) row else old.also { recheck() }
                    }
                }
        }
        return copy(messageCount = end, messages = joined, opening = if (start == first) opening else last.opening)
    }
}

private fun MessageWindow.row(id: String): WindowRow? = opening?.takeIf { it.id == id } ?: rows.find { it.id == id }

private inline fun Transcript.with(
    live: MessageWindow,
    update: (Message, WindowRow) -> Message,
): Transcript? {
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
        joined += if (opening != null && row.id == opening.id) update(row, opening) else row
    }
    for ((offset, row) in live.rows.withIndex()) {
        val index = start + offset
        val old = messages.getOrNull(index - first)
        if (!replacing && old != null && old.id != row.id) return null
        joined +=
            if (old?.id == row.id) update(old, row) else row.message(index)
    }
    val turn =
        when {
            prefix > 0 -> opening
            start == 0 -> null
            else -> live.opening?.asOpening() ?: opening?.takeIf { start == first }
        }
    return copy(
        messageCount = end,
        messages = joined,
        opening = turn,
        historyState = live.historyState ?: historyState,
        userRevision = live.userRevision,
    )
}

private fun WindowRow.same(row: WindowRow) =
    this === row ||
        (
            kind == row.kind && payload == row.payload && createdAt == row.createdAt && permission == row.permission &&
                result == row.result && contextFull == row.contextFull
        )

private fun Message.matches(row: WindowRow): Boolean =
    kind == row.kind && payload == row.payload && createdAt == row.createdAt && permission == row.permission &&
        result == row.result && contextFull == row.contextFull

/** The feed and the mirror have independent cursors. Only versions inside the same row cross that boundary. */
private fun Message.newer(
    next: Message,
    preferMirrorIdentity: Boolean = false,
    changed: Boolean = false,
): Message? {
    // Settlement can change only the projection. A stale mirror cannot reopen the same request.
    if (payload == next.payload && createdAt == next.createdAt) {
        if (result != null && next.result == null) return this
        if (next.result != null && result == null) return next
        if (contextFull != next.contextFull) return if (next.contextFull != null) next else this
    }
    val before = payload.fields()
    val after = next.payload.fields()
    if (after?.text("retracted") == "true") return next
    if (before?.text("retracted") == "true") return this

    fun JsonObject?.number(key: String) = this?.text(key)?.toLongOrNull()
    val result = (after.number("resultRevision") ?: 0).compareTo(before.number("resultRevision") ?: 0)
    if (result != 0) return if (result > 0) next else this
    val a = before.number("updatedAt")
    val b = after.number("updatedAt")
    if (a == null && b == null) {
        // Different creation times do not describe the same row. Retain the confirmed identity.
        if (createdAt != next.createdAt) return if (preferMirrorIdentity || changed) next else this
        return null
    }
    val order = (b ?: next.createdAt).compareTo(a ?: createdAt)
    return when {
        order > 0 -> next
        order < 0 -> this
        else -> null
    }
}

private fun String.fields(): JsonObject? =
    try {
        WireJson.parseToJsonElement(this) as? JsonObject
    } catch (_: SerializationException) {
        null
    }

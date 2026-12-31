package build.zeros.session.chat

import androidx.compose.runtime.Immutable
import build.zeros.core.asks.Answered
import build.zeros.core.turns.Asked
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Decided
import build.zeros.core.turns.Group
import build.zeros.core.turns.Helpers
import build.zeros.core.turns.Said
import build.zeros.core.turns.TurnEnd
import build.zeros.core.turns.Turning
import build.zeros.core.turns.Working

/**
 * A page of a chat, made ready for the list. This takes longer the longer the chat is, so it is made away from the main
 * thread and once for each page.
 */
@Immutable
public class ShownChat internal constructor(
    public val page: ChatPage,
    previous: ShownChat?,
) {
    public constructor(page: ChatPage) : this(page, null)

    internal val lines: List<ShownLine>
    private val places: Map<String, Int>

    init {
        val updated = previous?.writing(page.items)
        if (updated != null) {
            lines = updated
            places = previous.places
        } else {
            lines = lines(page.items)
            places = lines.withIndex().associateTo(HashMap(lines.size * 2)) { (place, line) -> line.key to place }
        }
    }

    /** The index stays valid until another part of a long answer needs its own line. */
    private fun writing(next: List<ChatItem>): List<ShownLine>? {
        if (next === page.items) return lines
        if (next.size != page.items.size || next.lastOrNull() !is Working) return null
        val place = next.lastIndex - 1
        val said = next.getOrNull(place) as? Said ?: return null
        if (!said.isBeingWritten || said.id != page.items[place].id) return null
        for (index in next.indices) if (index != place && next[index] !== page.items[index]) return null
        val first = place(said.id)
        if (first < 0 || lines[first].item !== page.items[place]) return null
        val parts = said.lines(said.id, lines[first].gap)
        if (parts.size != message(first).count()) return null
        val updated = lines.toMutableList()
        parts.forEachIndexed { index, line ->
            if (line.key != updated[first + index].key) return null
            updated[first + index] = line
        }
        return updated
    }

    internal val size: Int get() = lines.size

    /** Where the line with this [key] is, or -1. */
    internal fun place(key: String?): Int = places[key] ?: -1

    /** The line that has the message with this [id] in it, or -1. */
    internal fun placeOf(id: String): Int {
        val place = place(id)
        if (place >= 0) return place
        return lines.indexOfFirst { line ->
            when (val item = line.item) {
                is Group -> item.has(id)
                is Helpers -> item.helpers.any { it.id == id }
                else -> false
            }
        }
    }

    /** The next line goes on with the long answer that this one shows. */
    internal fun goesOn(place: Int): Boolean = lines.getOrNull(place + 1)?.isFurther == true

    /** All lines of the message that the line at [place] belongs to. Only a long answer has several. */
    internal fun message(place: Int): IntRange {
        val first = place - (lines.getOrNull(place)?.part?.number ?: 0)
        var last = place
        while (goesOn(last)) last++
        return first..last
    }

    /**
     * The keys of what came at the end since [last]. A lot at once is another part of the chat, not something new. What
     * an answer gets while it grows isn't either.
     */
    internal fun newSince(last: ShownChat): Set<String> {
        val isNew = { place: Int -> last.place(lines[place].key) < 0 }
        return lines.indices
            .reversed()
            .asSequence()
            .filterNot { lines[it].isFurther }
            .take(MOST_NEW)
            .toList()
            .asReversed()
            .dropWhile(isNew)
            .filter(isNew)
            .flatMapTo(HashSet()) { first -> message(first).map { lines[it].key } }
    }

    /** The id of the end of the turn that the answer at [place] ends, if there is small print to it. */
    internal fun turn(place: Int): String? {
        val item = lines.getOrNull(place)?.item ?: return null
        return page.items
            .asSequence()
            .dropWhile { it !== item }
            .drop(1)
            .takeWhile { it !is Asked && it !is Said && (it as? Turning)?.what != Turning.Change.ChatFinished }
            .firstNotNullOfOrNull { it as? TurnEnd }
            ?.takeIf { it.details != null }
            ?.id
    }

    private companion object {
        const val MOST_NEW = 20

        fun lines(items: List<ChatItem>): List<ShownLine> {
            // How often each key is there already.
            val times = HashMap<String, Int>(items.size * 2)
            var last: ChatItem? = null
            val newest = items.lastOrNull { it is TurnEnd && it.answer.isNotBlank() }
            val result = mutableListOf<ShownLine>()
            val notes = mutableListOf<Turning.Change>()

            fun flush() {
                if (notes.isNotEmpty()) {
                    result[result.lastIndex] = result.last().copy(notes = notes.toList())
                    notes.clear()
                }
            }
            for (item in items) {
                if (item is TurnEnd && item !== newest) continue
                if (item is Turning) {
                    val plan = (last as? Decided)?.answered as? Answered.PlanReview
                    val fullAccess = item.what == Turning.Change.ToMode(Turning.Mode.FullAccess)
                    if (plan?.outcome == Answered.Outcome.Yes && fullAccess) continue
                    notes += item.what
                    if (notes.size > 1) continue
                } else {
                    flush()
                }
                // The line of the group that works now becomes the line of that group, so it stays the same one.
                val name = (item as? Working)?.opens ?: item.id
                val lines = item.lines(name, gap(last, item))
                last = item
                result +=
                    lines.map { line ->
                        // A list with the same key twice would crash.
                        var key = line.key
                        while (key in times) key = "${line.key} ${times.merge(line.key, 1, Int::plus)}"
                        times[key] = 1
                        line.copy(key = key)
                    }
            }
            flush()
            return result
        }

        fun gap(
            last: ChatItem?,
            item: ChatItem,
        ): Gap =
            when {
                last == null -> Gap.None
                item is TurnEnd -> Gap.BeforeEnd
                last is TurnEnd -> Gap.AfterEnd
                else -> Gap.Normal
            }
    }
}

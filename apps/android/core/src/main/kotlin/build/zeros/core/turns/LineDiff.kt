package build.zeros.core.turns

import build.zeros.core.turns.ChangedLine.Kind

/**
 * Compares two texts line by line, by Myers' algorithm. Texts with too many differences count as replaced from the
 * first one to the last: still true, only not the shortest way to say it.
 */
internal class LineDiff(
    private val before: List<String>,
    private val after: List<String>,
) {
    /** One line of the two texts, with its place in each, from 0. Null where the other text alone has it. */
    class Line(
        val kind: Kind,
        val text: String,
        val before: Int?,
        val after: Int?,
    )

    private val shorter = minOf(before.size, after.size)

    /** How many lines are the same at the beginning, and how many at the end. */
    private val start = (0 until shorter).firstOrNull { before[it] != after[it] } ?: shorter
    private val end =
        (0 until shorter - start).firstOrNull { before[before.size - 1 - it] != after[after.size - 1 - it] }
            ?: (shorter - start)

    /** The part between the first and the last difference. */
    private val oldSize = before.size - start - end
    private val newSize = after.size - start - end

    val lines: List<Line> =
        List(start) { Line(Kind.Same, after[it], it, it) } + middle() + List(end) { same(oldSize + it, newSize + it) }

    private fun middle(): List<Line> {
        if (oldSize == 0 || newSize == 0) return replaced()
        val rounds = rounds() ?: return replaced()
        val lines = ArrayDeque<Line>()
        var old = oldSize
        var new = newSize
        for (round in rounds.indices.reversed()) {
            val reach = rounds[round]
            val diagonal = old - new
            val isAdded = isAdded(reach, diagonal, round)
            val from = if (isAdded) diagonal + 1 else diagonal - 1
            val oldBefore = if (round == 0) 0 else reach[from + round]
            val newBefore = if (round == 0) 0 else oldBefore - from
            while (old > oldBefore && new > newBefore) {
                old--
                new--
                lines.addFirst(same(old, new))
            }
            if (round > 0) lines.addFirst(if (isAdded) added(--new) else removed(--old))
        }
        return removedFirst(lines)
    }

    /** How far the old text can be read on each diagonal, for each number of differences. Null for too many. */
    private fun rounds(): List<IntArray>? {
        val rounds = mutableListOf<IntArray>()
        // Wider than the round itself on both sides, so that a neighbor always exists.
        var reach = IntArray(3)
        for (round in 0..minOf(oldSize + newSize, MOST_DIFFERENCES)) {
            rounds += reach
            val next = IntArray(2 * round + 5)
            for (diagonal in -round..round step 2) {
                var old =
                    when {
                        round == 0 -> 0
                        isAdded(reach, diagonal, round) -> reach[diagonal + 1 + round]
                        else -> reach[diagonal - 1 + round] + 1
                    }
                while (old < oldSize && old - diagonal < newSize && isSame(old, old - diagonal)) old++
                next[diagonal + round + 1] = old
                if (old >= oldSize && old - diagonal >= newSize) return rounds
            }
            reach = next
        }
        return null
    }

    /** If the best way to [diagonal] adds a line, and doesn't take one away. */
    private fun isAdded(
        reach: IntArray,
        diagonal: Int,
        round: Int,
    ): Boolean = diagonal == -round || (diagonal != round && reach[diagonal - 1 + round] < reach[diagonal + 1 + round])

    private fun isSame(
        old: Int,
        new: Int,
    ) = before[start + old] == after[start + new]

    private fun replaced() = List(oldSize, ::removed) + List(newSize, ::added)

    private fun same(
        old: Int,
        new: Int,
    ) = Line(Kind.Same, after[start + new], start + old, start + new)

    private fun removed(old: Int) = Line(Kind.Removed, before[start + old], start + old, null)

    private fun added(new: Int) = Line(Kind.Added, after[start + new], null, start + new)

    /** What went stands above what came in its place. */
    private fun removedFirst(lines: List<Line>): List<Line> {
        val sorted = ArrayList<Line>(lines.size)
        var index = 0
        while (index < lines.size) {
            val change = lines.subList(index, lines.size).takeWhile { it.kind != Kind.Same }
            sorted += change.sortedBy { it.kind == Kind.Added }
            index += change.size
            if (index < lines.size) sorted += lines[index++]
        }
        return sorted
    }

    private companion object {
        const val MOST_DIFFERENCES = 1000
    }
}

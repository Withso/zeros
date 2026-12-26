package build.zeros.design

import kotlin.random.Random

/** The Mac's random numbers for one seed, so a workspace starts with the same shape on every device. */
internal class SeededRandom(
    seed: String,
) {
    private var a = 0u
    private var b = 0u
    private var c = 0u
    private var d = 0u

    init {
        val h = arrayOf(1_779_033_703u, 3_144_134_277u, 1_013_904_242u, 2_773_480_762u)
        for (char in seed) {
            for (i in h.indices) h[i] = h[(i + 1) % 4] xor ((h[i] xor char.code.toUInt()) * FACTORS[i])
        }
        for (i in h.indices) h[i] = (h[(i + 2) % 4] xor (h[i] shr SHIFTS[i])) * FACTORS[i]
        a = h[0] xor h[1] xor h[2] xor h[3]
        b = h[1] xor a
        c = h[2] xor a
        d = h[3] xor a
    }

    fun next(): Double {
        val t = a + b + d
        d++
        a = b xor (b shr 9)
        b = c + (c shl 3)
        c = c.rotateLeft(21) + t
        return t.toDouble() / RANGE
    }

    private companion object {
        val FACTORS = arrayOf(597_399_067u, 2_869_860_233u, 951_274_213u, 2_716_044_179u)
        val SHIFTS = intArrayOf(18, 22, 17, 19)
        const val RANGE = 4_294_967_296.0
    }
}

/**
 * Ten tiles on a 4 by 4 grid whose corners never move. While an agent works, three hands slide the others into the
 * holes. The steps are the Mac's, `puzzle-motion.ts`.
 */
internal class PuzzleBoard(
    seed: String,
    handSeed: String = Random.nextLong().toString(),
) {
    data class Move(
        val tile: Int,
        val from: Int,
        val to: Int,
        val hand: Int,
    )

    private class Hand(
        var next: Double,
    ) {
        var hole: Int? = null
        var left = 0

        /** The step that would undo its last one. */
        var back: Pair<Int, Int>? = null
    }

    private val mutableCells: IntArray

    /** Where each tile is. */
    val cells: List<Int> get() = mutableCells.toList()

    private val tileAt = IntArray(CELLS) { NONE }
    private val busyUntil = DoubleArray(CELLS)

    /** The one that opened last stands last. */
    private val holes: MutableList<Int>
    private val hands = mutableListOf<Hand>()
    private val random = SeededRandom(handSeed)

    init {
        val start = SeededRandom(seed)
        val inner = (0 until CELLS).filter { it !in CORNERS }.toMutableList()
        for (i in inner.lastIndex downTo 1) {
            val other = (start.next() * (i + 1)).toInt()
            inner[i] = inner[other].also { inner[other] = inner[i] }
        }
        holes = inner.take(HOLES).toMutableList()
        mutableCells = (0 until CELLS).filter { it !in holes }.toIntArray()
        mutableCells.forEachIndexed { tile, cell -> tileAt[cell] = tile }
    }

    fun start(now: Double) {
        hands.clear()
        repeat(HANDS) { hands += Hand(now + 20 + if (it == 0) 0.0 else it * 120 + random.next() * 60) }
    }

    /** What begins to move at [now]. */
    fun step(now: Double): List<Move> =
        buildList {
            hands.forEachIndexed { index, hand ->
                if (now >= hand.next) {
                    addAll(slide(index, hand, now))
                    hand.next = now + 300 + random.next() * 160
                }
            }
        }

    private fun slide(
        index: Int,
        hand: Hand,
        now: Double,
    ): List<Move> {
        repeat(TRIES) {
            val hole = holeFor(hand, now) ?: return emptyList()
            val line = lineInto(hole, hand, now)
            if (line == null) hand.left = 0 else return move(line, hole, index, hand, now)
        }
        return emptyList()
    }

    /** The hole this hand is at, or another free one when it is done there. */
    private fun holeFor(
        hand: Hand,
        now: Double,
    ): Int? {
        val hole = hand.hole
        if (hole != null && hole in holes && busyUntil[hole] <= now && hand.left > 0) return hole
        val free = holes.filter { cell -> busyUntil[cell] <= now && hands.none { it !== hand && it.hole == cell } }
        if (free.isEmpty()) return null
        return free[(random.next() * free.size).toInt()].also {
            hand.hole = it
            hand.left = 2 + (random.next() * 3).toInt()
        }
    }

    /** One tile beside the hole, or two in a line. */
    private fun lineInto(
        hole: Int,
        hand: Hand,
        now: Double,
    ): List<Int>? {
        val lines =
            DIRECTIONS.mapNotNull { (dx, dy) ->
                val first = neighbor(hole, dx, dy)?.takeIf { canMove(it, now) && hand.back != hole to it }
                val second = first?.let { neighbor(it, dx, dy) }?.takeIf { canMove(it, now) }
                when {
                    first == null -> null
                    second != null && random.next() < .3 -> listOf(first, second)
                    else -> listOf(first)
                }
            }
        return if (lines.isEmpty()) null else lines[(random.next() * lines.size).toInt()]
    }

    private fun move(
        line: List<Int>,
        hole: Int,
        index: Int,
        hand: Hand,
        now: Double,
    ): List<Move> {
        val targets = listOf(hole) + line.dropLast(1)
        val tiles = line.map { tileAt[it] }
        for (cell in line + hole) busyUntil[cell] = now + 320
        for (cell in line) tileAt[cell] = NONE
        val moves = tiles.zip(targets) { tile, to -> Move(tile, mutableCells[tile], to, index) }
        for (move in moves) {
            tileAt[move.to] = move.tile
            mutableCells[move.tile] = move.to
        }
        holes -= hole
        holes += line.last()
        hand.hole = line.last()
        hand.back = line.last() to targets.last()
        hand.left--
        return moves
    }

    private fun neighbor(
        cell: Int,
        dx: Int,
        dy: Int,
    ): Int? {
        val x = cell % SIDE + dx
        val y = cell / SIDE + dy
        return if (x in 0 until SIDE && y in 0 until SIDE) y * SIDE + x else null
    }

    private fun canMove(
        cell: Int,
        now: Double,
    ) = tileAt[cell] != NONE && cell !in CORNERS && busyUntil[cell] <= now

    companion object {
        const val SIDE = 4
        private const val CELLS = SIDE * SIDE
        private const val HOLES = 6
        private const val HANDS = 3
        private const val TRIES = 4
        private const val NONE = -1
        private val CORNERS = setOf(0, 3, 12, 15)
        private val DIRECTIONS = listOf(1 to 0, -1 to 0, 0 to 1, 0 to -1)
    }
}

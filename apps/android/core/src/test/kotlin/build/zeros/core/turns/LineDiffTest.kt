package build.zeros.core.turns

import build.zeros.core.turns.ChangedLine.Kind
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class LineDiffTest {
    private fun compared(
        before: String,
        after: String,
    ) = LineDiff(linesOf(before), linesOf(after)).lines

    private fun List<LineDiff.Line>.drawn() =
        map {
            when (it.kind) {
                Kind.Added -> "+${it.text}"
                Kind.Removed -> "-${it.text}"
                else -> " ${it.text}"
            }
        }

    @Test
    fun `a changed line stands between the ones that stayed`() {
        val lines = compared("a\nb\nc", "a\nB\nc")

        assertEquals(listOf(" a", "-b", "+B", " c"), lines.drawn())
        assertEquals(listOf(0, 1, null, 2), lines.map { it.before })
        assertEquals(listOf(0, null, 1, 2), lines.map { it.after })
    }

    @Test
    fun `what went stands above what came in its place`() {
        assertEquals(listOf("-a", "+a2", " b", "-c", "+c2"), compared("a\nb\nc", "a2\nb\nc2").drawn())
        assertEquals(listOf("-a", "-b", "-c", "+d", "+e"), compared("a\nb\nc", "d\ne").drawn())
    }

    @Test
    fun `nothing before means that all is new`() {
        assertEquals(listOf("+a", "+b"), compared("", "a\nb\n").drawn())
        assertEquals(listOf("-a"), compared("a", "").drawn())
        assertEquals(emptyList(), compared("", "").drawn())
        assertEquals(listOf(" a"), compared("a\n", "a").drawn())
    }

    @Test
    fun `both texts come out again, with no more changes than needed`() {
        val random = Random(7)
        repeat(500) {
            val before = List(random.nextInt(9)) { "${random.nextInt(4)}" }
            val after = List(random.nextInt(9)) { "${random.nextInt(4)}" }

            val lines = LineDiff(before, after).lines

            assertEquals(before, lines.filter { it.kind != Kind.Added }.map { it.text })
            assertEquals(after, lines.filter { it.kind != Kind.Removed }.map { it.text })
            lines.forEach { line ->
                line.before?.let { assertEquals(before[it], line.text) }
                line.after?.let { assertEquals(after[it], line.text) }
            }
            assertEquals(mostInCommon(before, after), lines.count { it.kind == Kind.Same }, "$before $after")
        }
    }

    /** The usual slow way to count it. */
    private fun mostInCommon(
        before: List<String>,
        after: List<String>,
    ): Int {
        val counts = Array(before.size + 1) { IntArray(after.size + 1) }
        for (old in before.indices) {
            for (new in after.indices) {
                counts[old + 1][new + 1] =
                    if (before[old] == after[new]) {
                        counts[old][new] + 1
                    } else {
                        maxOf(counts[old][new + 1], counts[old + 1][new])
                    }
            }
        }
        return counts[before.size][after.size]
    }

    @Test
    fun `texts with too many differences count as replaced`() {
        val before = listOf("first") + List(30_000) { "a$it" } + "last"
        val after = listOf("first") + List(30_000) { "b$it" } + "last"

        val lines = LineDiff(before, after).lines

        assertEquals(60_002, lines.size)
        assertTrue(lines.subList(1, 30_001).all { it.kind == Kind.Removed })
        assertTrue(lines.subList(30_001, 60_001).all { it.kind == Kind.Added })
    }
}

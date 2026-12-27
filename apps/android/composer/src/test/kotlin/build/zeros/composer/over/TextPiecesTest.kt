package build.zeros.composer.over

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class TextPiecesTest {
    @Test
    fun `forty lines stand together`() {
        val text = (1..90).joinToString("\n") { "line $it" }
        val pieces = text.pieces()
        assertEquals(listOf(40, 40, 10), pieces.map { it.lines().size })
        assertEquals(text, pieces.joinToString("\n"))
    }

    @Test
    fun `empty lines stay`() {
        assertEquals(listOf("a\n\nb\n"), "a\n\nb\n".pieces())
    }

    @Test
    fun `a word without an end stands in pieces, and all of it is there`() {
        val word = "x".repeat(999) + "\uD83D\uDE80" + "y".repeat(100_000)
        val pieces = "before\n$word\nafter".pieces()
        assertEquals("before", pieces.first())
        assertEquals("after", pieces.last())
        assertEquals(word, pieces.drop(1).dropLast(1).joinToString(""))
        assertTrue(pieces.all { it.length <= 1_001 && !it.last().isHighSurrogate() })
    }

    @Test
    fun `a long line of short words stays as it is`() {
        val line = "word ".repeat(1_000)
        assertEquals(listOf(line), line.pieces())
    }
}
